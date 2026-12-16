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
 * **The path is not trusted.** It arrives from a page, and a page can be driven by a
 * model (see bridge/gui-enhancements.ts, where the same rule applies to the tool
 * that produces these references). So the path is resolved and then required to sit
 * inside a root this bridge already serves - the workspace, or the upload dirs an
 * attachment came from. Anything else is refused, and the refusal does not echo the
 * path back: repeating an arbitrary string into a response is how an injection gets
 * a foothold.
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

export default function revealRoutes(deps?: any) {
  const { WORKSPACE_DIR, UPLOAD_DIRS, fs, path, execFile, jsonOut, os, log } = deps;

  /* The roots a path may name: the workspace, plus wherever uploads are served
   * from, so a reference to an attachment can be revealed too. Resolved once, so
   * the comparison is against real paths rather than strings that happen to match. */
  const roots: string[] = [path.resolve(WORKSPACE_DIR), ...(UPLOAD_DIRS || []).map((d: any) => path.resolve(d))];

  /* Is `p` inside `root`? The empty string is the root itself, which is not a file
   * reference; ".." and anything starting with it or with a separator escaped. */
  function inside(root: string, p: string): boolean {
    const rel = path.relative(root, p);
    return !!rel && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
  }

  function insideRoot(root: string, candidate: string): string | null {
    const resolved = path.resolve(root, candidate);
    if (!inside(root, resolved)) return null;
    let realRoot = path.resolve(root);
    try { realRoot = fs.realpathSync(root); } catch { /* the root itself is missing */ }
    try {
      if (!inside(realRoot, fs.realpathSync(resolved))) return null;
    } catch {
      /* Not on disk, or a link that points nowhere - and realpath cannot say where
       * the second one aims. Read it instead: without this a symlink out of the
       * workspace passes simply because its target is not there yet, which is the
       * one case a guard like this is least able to recover from later. */
      let aimed = '';
      try { aimed = fs.readlinkSync(resolved); } catch { aimed = ''; }
      if (aimed && !inside(realRoot, path.resolve(path.dirname(resolved), aimed))) return null;
    }
    return resolved;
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
    for (const root of roots) {
      target = insideRoot(root, wanted);
      if (target) break;
    }
    if (!target) {
      // Deliberately does not name the path back.
      jsonOut(res, 403, { ok: false, error: 'that path is outside the folders this bridge serves, so it cannot be opened' });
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

    execFile(spec.bin, spec.args(target, isFile), { timeout: 15000 }, (err: any, _stdout: string, stderr: string) => {
      const msg = String((err && err.message) || '');
      // A failure to start the process at all is a failure everywhere.
      const couldNotStart = /ENOENT|EACCES|EPERM|spawn/i.test(msg);
      /* explorer exits non-zero even when it succeeds, so on Windows a non-zero exit
       * is not read as a failure. Everywhere else it is. */
      const refused = !!err && !couldNotStart && plat !== 'win32';
      if (couldNotStart || refused) {
        const why = String(stderr || msg).trim().slice(0, 200);
        jsonOut(res, 500, { ok: false, error: `the file manager refused (${why || 'no detail'})`, path: shown });
        return;
      }
      if (log) log(`reveal: ${spec.note} - ${shown}`);
      jsonOut(res, 200, {
        ok: true,
        // What was opened, and on which host. The page is the only thing that knows
        // whether that host is the reader's own machine.
        opened: target,
        path: shown,
        note: spec.note,
        host: os.hostname(),
      });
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
