/*
 * "Show me where that is" (issue #11).
 *
 * POST /api/reveal  { path }
 *
 * A file reference in the transcript is a path in prose until you can act on it.
 * This opens the containing folder in the machine's file manager, which is the one
 * thing a reader does with a path after reading it.
 *
 * Two things make this more than a one-liner.
 *
 * **The path is arbitrary user data.** reference_file now accepts files anywhere
 * on this machine (#49), so reveal can open the folder for any of them. The route
 * still resolves it carefully, never echoes unresolved input on error, and never
 * passes it through a shell: the file manager receives one argv entry.
 *
 * **Nothing goes through a shell.** The command is run with an argument array, so a
 * path containing `; rm -rf /` or a backtick is a path, not a command. That is the
 * whole reason for execFile rather than exec, and it is not negotiable here.
 *
 * The remote case is reported rather than hidden. This opens a folder on the
 * **bridge's** machine, which is not the reader's machine when the bridge is on a
 * server. The bridge cannot know that - only the page can, from whether it is
 * talking to a remote instance - so the response says plainly what was opened and on
 * which host, and the page words it accordingly.
 */

const MANAGER: Record<string, { bin: string; args: (target: string, isFile: boolean) => string[]; note: string }> = {
  win32: {
    bin: 'explorer',
    // /select, highlights the file rather than opening its folder. explorer is
    // documented to exit non-zero even when it succeeds, so its exit code is not
    // treated as failure below.
    args: (target, isFile) => (isFile ? [`/select,${target}`] : [target]),
    note: 'opened in Explorer',
  },
  darwin: {
    bin: 'open',
    args: (target, isFile) => (isFile ? ['-R', target] : [target]),
    note: 'opened in Finder',
  },
};

/* Linux file managers all implement the freedesktop FileManager1 interface;
 * ShowItems opens the containing folder AND selects the file, while xdg-open
 * can only open the folder. Use the standard D-Bus method first (gdbus, then
 * dbus-send), and fall back to xdg-open when no session bus/file manager is
 * available. The URI is built and percent-encoded here, and passed as one
 * argument; no shell ever parses the path. */
function fileUri(target: string): string {
  return 'file://' + target.split('/').map((seg: string) =>
    encodeURIComponent(seg).replace(/'/g, '%27')).join('/');
}

function linuxSelectionAttempts(target: string) {
  const uri = fileUri(target);
  return [
    {
      bin: 'gdbus',
      args: ['call', '--session', '--dest', 'org.freedesktop.FileManager1',
        '--object-path', '/org/freedesktop/FileManager1',
        '--method', 'org.freedesktop.FileManager1.ShowItems',
        `['${uri}']`, ''],
      note: 'selected in the file manager',
    },
    {
      bin: 'dbus-send',
      args: ['--session', '--print-reply', '--dest=org.freedesktop.FileManager1',
        '/org/freedesktop/FileManager1',
        'org.freedesktop.FileManager1.ShowItems',
        `array:string:${uri}`, 'string:'],
      note: 'selected in the file manager',
    },
  ];
}

export default function revealRoutes(deps?: any) {
  const { WORKSPACE_DIR, fs, path, execFile, jsonOut, os, log } = deps;

  function resolveTarget(candidate: string): string {
    let raw = String(candidate || '').trim();
    if (/^~($|[\\/])/.test(raw)) {
      let home = '';
      try { home = os.homedir(); } catch { /* no home */ }
      if (home) raw = path.join(home, raw.slice(1).replace(/^[\\/]+/, ''));
    }
    return path.resolve(WORKSPACE_DIR, raw);
  }

  /* Is there a file manager to open? A headless bridge has none, and saying so is
   * better than a silent no-op or a stack trace. */
  function managerAvailable(): Promise<{ ok: boolean; bin: string; error?: string }> {
    const plat = os.platform();
    const bin = MANAGER[plat] ? MANAGER[plat].bin : 'xdg-open';
    /* Detection has to match the platform, and `sh -c 'command -v …'` does not
     * exist on Windows: there is no POSIX shell to run it in, so the probe failed
     * and every Windows machine was told it had no file manager - the one place
     * the answer is always yes. (issue #11) */
    const probe = (cmd: string, args: any[], opts: any): Promise<{ ok: boolean; bin: string; error?: string }> => new Promise((resolve) => {
      const child = execFile(cmd, args, opts, (err: any) => {
        resolve(err ? { ok: false, bin, error: `${bin} is not on this machine` } : { ok: true, bin });
      });
      if (child && typeof child.on === 'function') child.on('error', () => resolve({ ok: false, bin, error: `${bin} could not be run` }));
    });

    if (plat === 'win32') {
      // explorer ships with Windows, so look for it where it is installed before
      // asking anything. That covers a PATH that has been trimmed or a machine
      // where spawning a probe is unwelcome; `where` is the Windows equivalent of
      // `command -v` for the rest.
      const installed = path.join(process.env.SystemRoot || 'C:\\Windows', 'explorer.exe');
      try {
        if (fs.existsSync(installed)) return Promise.resolve({ ok: true, bin });
      } catch { /* fall through to the probe */ }
      return probe('where', [bin], { timeout: 5000, windowsHide: true });
    }

    // `command -v` rather than `which`: which is absent from some minimal images
    // that do have the manager.
    return probe('sh', ['-c', `command -v ${bin}`], { timeout: 5000 });
  }

  async function readBody(req: any): Promise<any> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { return {}; }
  }

  async function handlePost(req: any, res: any) {
    const body = await readBody(req);
    const wanted = body && typeof body.path === 'string' ? body.path.trim() : '';
    if (!wanted) { jsonOut(res, 400, { ok: false, error: 'no path given' }); return; }

    let target: string | null = null;
    try { target = fs.realpathSync(resolveTarget(wanted)); } catch { /* missing */ }
    if (!target) {
      jsonOut(res, 404, { ok: false, error: 'that file is not on this machine' });
      return;
    }

    let isFile = false;
    let isDir = false;
    try {
      const st = fs.statSync(target);
      isFile = st.isFile();
      isDir = st.isDirectory();
    } catch {
      jsonOut(res, 404, { ok: false, error: 'that file is not on this machine' });
      return;
    }
    if (!isFile && !isDir) { jsonOut(res, 400, { ok: false, error: 'that is not a file or a folder' }); return; }

    const shown = isFile ? path.dirname(target) : target;

    const avail = await managerAvailable();
    if (!avail.ok) {
      /* Clearly reported, which is what the issue asks for when the case cannot be
       * handled: the folder is still worth knowing, it just cannot be opened here. */
      jsonOut(res, 501, {
        ok: false,
        error: `no file manager on this bridge (${avail.error}). The folder is ${shown}.`,
        path: shown,
      });
      return;
    }

    const plat = os.platform();
    const spec = MANAGER[plat] || { bin: 'xdg-open', note: 'opened in the file manager', args: (t: string, f: boolean) => [f ? path.dirname(t) : t] };

    const run = (bin: string, args: string[], timeout: number): Promise<{ err: any; stderr: string }> => new Promise((resolve) => {
      let done = false;
      const finish = (r: { err: any; stderr: string }) => { if (!done) { done = true; resolve(r); } };
      try {
        const child = execFile(bin, args, { timeout }, (err: any, _stdout: any, stderr: any) => {
          finish({ err, stderr: String(stderr || '') });
        });
        if (child && typeof child.on === 'function') child.on('error', (e: any) => finish({ err: e, stderr: '' }));
      } catch (e: any) {
        finish({ err: e, stderr: '' });
      }
    });

    /* On Linux a plain file can be selected in its folder through FileManager1.
     * Try that first; only if no file manager answers open the folder via
     * xdg-open (the old behaviour) so a headless/DBus-less bridge still works
     * wherever xdg-open can. Folders always open directly. */
    if (plat !== 'win32' && plat !== 'darwin' && isFile) {
      for (const attempt of linuxSelectionAttempts(target)) {
        const r = await run(attempt.bin, attempt.args, 6000);
        if (!r.err) {
          if (log) log(`reveal: ${attempt.note} - ${shown}`);
          jsonOut(res, 200, {
            ok: true,
            opened: target,
            path: shown,
            note: attempt.note,
            host: os.hostname(),
            selected: true,
          });
          return;
        }
      }
    }

    const r = await run(spec.bin, spec.args(target, isFile), 15000);
    const err = r.err;
    const msg = String((err && err.message) || '');
    // A failure to start the process at all is a failure everywhere.
    const couldNotStart = /ENOENT|EACCES|EPERM|spawn/i.test(msg);
    /* explorer exits non-zero even when it succeeds, so on Windows a non-zero exit
     * is not read as a failure. Everywhere else it is. */
    const refused = !!err && !couldNotStart && plat !== 'win32';
    if (couldNotStart || refused) {
      const why = String(r.stderr || msg).trim().slice(0, 200);
      jsonOut(res, 500, { ok: false, error: `the file manager refused (${why || 'no detail'})`, path: shown });
      return;
    }
    // Windows Explorer / macOS Finder select the file; on Linux we only get
    // here after the FileManager1 selection attempts failed, so xdg-open just
    // opens the containing folder.
    const selected = isFile && (plat === 'win32' || plat === 'darwin');
    const note = selected
      ? (plat === 'win32' ? 'selected in Explorer' : 'selected in Finder')
      : spec.note;
    if (log) log(`reveal: ${note} - ${shown}`);
    jsonOut(res, 200, {
      ok: true,
      // What was opened, and on which host. The page is the only thing that knows
      // whether that host is the reader's own machine.
      opened: target,
      path: shown,
      note,
      host: os.hostname(),
      selected,
    });
  }

  return {
    match(req?: any) {
      return String(req.url || '').split('?')[0] === '/api/reveal';
    },
    async handle(req?: any, res?: any) {
      if (req.method === 'POST') { await handlePost(req, res); return; }
      jsonOut(res, 405, { ok: false, error: 'use POST' });
    },
  };
}
