/*
 * Starting and stopping a second agent on this machine, split out of server.js
 * as bridge/routes/instances.js (issue #79).
 *
 * The launcher (`INSTANCE=N ./start-webui.sh`) gives a second agent its own home
 * and its own port; the switcher already *finds* one (#57). What was missing was
 * a way to start one without a terminal. This route spawns that same launcher
 * detached, records what it started in the agent dir, and can stop only those:
 * a bridge the UI did not start is not this route's to kill.
 *
 * `GET /api/local-started` is what the menu uses to draw the stop control and to
 * say which discovered bridges came from here.
 */
import { spawn, execFileSync } from 'node:child_process';
import net from 'node:net';
import http from 'node:http';
import { runtimeDir } from '../webui-dir.js';
const __dirname = runtimeDir(import.meta.url, 'bridge/routes');

export default function instanceRoutes(deps?: any) {
  const {
    fs,
    path,
    os,
    jsonOut,
    PI_AGENT_DIR,
  } = deps;

  const ROOT = path.join(__dirname, '..', '..');
  const STARTED_FILE = path.join(PI_AGENT_DIR, 'webui-started-instances.json');
  const INSTANCE_ROOT = path.join(os.homedir(), '.pi', 'webui-instances');
  const PORT_BASE = Number(process.env.PI_WEBUI_PORT_BASE || 3080);

  /* A second instance gets its own agent directory (its own sessions and UI
   * state) but should still see the main agent's configuration and extensions.
   * start-webui.sh links these in on POSIX; the Windows batch launcher has no
   * equivalent, so seed the same set from Node before starting it. A regular
   * copy for files (hard link first, which also stays local on atomic writes),
   * and a junction for directories so extensions/skills stay shared live. */
  const SHARED_ITEMS = [
    'auth.json', 'models.json', 'models-store.json', 'schizodev-catalog.json',
    'settings.json', 'mcp.json', 'mcp-auth.json', 'mcp-cache.json', 'AGENTS.md',
    'extensions', 'skills', 'prompts', 'themes', 'npm', 'pets',
    'webui-settings.json', 'webui-session-modes.json', 'webui-model-cache.json',
  ];
  function seedInstanceAgent(instance: any) {
    const target = path.join(INSTANCE_ROOT, String(instance), '.pi', 'agent');
    const dest = path.resolve(target);
    fs.mkdirSync(dest, { recursive: true });
    /* Prefer the real per-user agent dir, as start-webui.sh does with HOME;
     * fall back to the bridge's overridden PI_AGENT_DIR for tests/portable
     * launches whose HOME layout has nothing. */
    const sources: string[] = [path.resolve(path.join(os.homedir(), '.pi', 'agent')), path.resolve(String(PI_AGENT_DIR || ''))];
    for (const name of SHARED_ITEMS) {
      const dst = path.join(dest, name);
      if (fs.existsSync(dst)) continue;
      const src = sources.find((dir) => dir && dir !== dest && fs.existsSync(path.join(dir, name)));
      if (!src) continue;
      const from = path.join(src, name);
      try {
        if (fs.lstatSync(from).isDirectory()) {
          try { fs.symlinkSync(from, dst, process.platform === 'win32' ? 'junction' : 'dir'); }
          catch { fs.cpSync(from, dst, { recursive: true }); }
        } else {
          try { fs.symlinkSync(from, dst, process.platform === 'win32' ? 'file' : undefined); }
          catch {
            try { fs.linkSync(from, dst); }
            catch { fs.copyFileSync(from, dst); }
          }
        }
      } catch { /* a missing/busy shared item is not fatal */ }
    }
    return target;
  }

  function readStarted() {
    try {
      const j = JSON.parse(fs.readFileSync(STARTED_FILE, 'utf8'));
      return Array.isArray(j) ? j.filter((r?: any) => r && r.pid && r.port) : [];
    } catch { return []; }
  }
  function writeStarted(list?: any) {
    try {
      fs.mkdirSync(path.dirname(STARTED_FILE), { recursive: true });
      fs.writeFileSync(STARTED_FILE, JSON.stringify(list, null, 2));
    } catch { /* bookkeeping is a nicety; the process is already running */ }
  }
  const alive = (pid?: any) => { try { process.kill(pid, 0); return true; } catch { return false; } };

  async function list() {
    /* A stopped record keeps `running: false` so it stays in the menu with a
     * start control (issue #119), but a live bridge on that port always wins
     * over a stale record: otherwise a running instance was labelled stopped
     * and clicking it asked the launcher to start another copy. */
    const rows = readStarted();
    const checked = await Promise.all(rows.map(async (r?: any) => {
      const pidLive = r.running !== false && alive(r.pid);
      const up = pidLive ? true : await answers(r.port);
      return Object.assign({}, r, { running: pidLive || up, external: !pidLive && up });
    }));
    return { ok: true, started: checked };
  }

  /* The smallest number no *running* instance holds. Instance directories stay
   * behind after a stop, so max+1 only ever grew (issue #119): a stopped 2 is
   * reused instead of moving on to 3. */
  function nextInstance() {
    const running: Set<any> = new Set(readStarted().filter((r?: any) => r.running !== false && alive(r.pid)).map((r?: any) => Number(r.instance) || 0));
    let n = 2;
    while (running.has(n)) n += 1;
    return n;
  }

  const inUse = (port?: any) => new Promise((resolve?: any) => {
    const s = net.createConnection({ host: '127.0.0.1', port });
    const done = (v?: any) => { try { s.destroy(); } catch { /* gone */ } resolve(v); };
    s.setTimeout(400);
    s.once('connect', () => done(true));
    s.once('timeout', () => done(false));
    s.once('error', () => done(false));
  });

  /* Two starts in quick succession used to see the same free number and the
   * same free port and then race each other for them (issue #119's hardening
   * pass): starts are serialized through this queue. */
  let startQueue = Promise.resolve();
  function start(wanted?: any) {
    const run = startQueue.then(() => startNow(wanted));
    startQueue = run.catch(() => {});
    return run;
  }

  async function startNow(wanted?: any) : Promise<any> {
    /* A restart names its instance; a plain start takes the smallest free one. */
    const asked = Number(wanted);
    const requested = Number.isFinite(asked) && asked >= 2 ? asked : null;
    let instance = requested || nextInstance();
    let port = PORT_BASE + instance;
    if (requested) {
      /* Never move a restart onto a different number/port. A running (or
       * already-starting) requested instance is returned as-is, and a port
       * held by some other process is an error - both used to fall through to
       * the loop below and spawn instance N+1 instead, which is how clicking a
       * running instance created duplicates. */
      const rec = readStarted().find((r?: any) => Number(r.instance) === requested);
      const recLive = !!(rec && rec.running !== false && alive(rec.pid));
      if (recLive || await answers(port)) {
        return { ok: true, instance: requested, port, url: `http://127.0.0.1:${port}`, alreadyRunning: true };
      }
      if (await inUse(port)) {
        return { code: 409, error: `port ${port} is already in use; refusing to start a duplicate instance` };
      }
    } else {
      for (let i = 0; i < 20 && await inUse(port); i++) { instance += 1; port = PORT_BASE + instance; }
    }
    const sh = path.join(ROOT, 'start-webui.sh');
    const bat = path.join(ROOT, 'start-webui.bat');
    const hasScript = fs.existsSync(sh) || fs.existsSync(bat);
    /* A single-file download has no start-webui script next to it. It can start
     * another copy of itself instead (the executable passes PI_WEBUI_SELF; the
     * SEA binary's process.execPath is itself). Issue #298. */
    const selfExe = process.env.PI_WEBUI_SELF
      || (/[\\/]pi-webui(?:\.exe)?$/i.test(process.execPath) ? process.execPath : null);
    const canSelf = !!(selfExe && fs.existsSync(selfExe));
    if (!hasScript && !canSelf) return { code: 500, error: 'no start-webui launcher next to the bridge' };
    fs.mkdirSync(INSTANCE_ROOT, { recursive: true });
    const log = path.join(INSTANCE_ROOT, `${instance}.log`);
    let fd: any = null;
    try { fd = fs.openSync(log, 'a'); } catch { /* start anyway, without the log */ }
    const env = Object.assign({}, process.env, { INSTANCE: String(instance), PI_WEBUI_PORT: String(port), PORT: String(port) });
    /* The launcher we spawn has no console for anyone to answer with: stdin is
     * closed, so a "Stop the old one?" prompt can only ever take its no-input
     * branch and the window closes without an instance coming up. Tell it not to
     * ask. */
    if (process.platform === 'win32' && fs.existsSync(bat)) env.PI_WEBUI_NONINTERACTIVE = '1';
    let child: any;
    try {
      if (hasScript) {
        if (process.platform === 'win32' && fs.existsSync(bat)) {
          /* On Windows the batch launcher has no INSTANCE-home logic of its
           * own. Point the child bridge and its pi at this instance's agent
           * directory (seeded with the shared config) and give it its own
           * settings/last-session record, otherwise both bridges and both pi
           * processes share ~/.pi/agent and the same chat history. */
          const agentHome = seedInstanceAgent(instance);
          const sessionsDir = path.join(agentHome, 'sessions');
          try { fs.mkdirSync(sessionsDir, { recursive: true }); } catch { /* bridge creates it too */ }
          const winEnv = Object.assign({}, env, {
            PI_CODING_AGENT_DIR: agentHome,
            PI_AGENT_DIR: agentHome,
            PI_CODING_AGENT_SESSION_DIR: sessionsDir,
            PI_SESSION_DIR: sessionsDir,
            PI_WEBUI_SETTINGS: path.join(agentHome, 'webui-settings.json'),
            PI_WEBUI_LAST_SESSION: path.join(agentHome, 'webui-last-session.json'),
          });
          /* windowsHide alone is not enough with detached: true on Windows:
           * libuv's DETACHED_PROCESS creates a new console window, which is the
           * black cmd window that popped over everything when an instance was
           * started. Without detached the child still survives the parent
           * (children are not killed on exit) and CREATE_NO_WINDOW keeps it
           * silent; stop() uses taskkill /T rather than a process group. */
          child = spawn('cmd', ['/c', bat, 'native'], { env: winEnv, cwd: ROOT, detached: false, windowsHide: true, stdio: ['ignore', fd == null ? 'ignore' : fd, fd == null ? 'ignore' : fd] });
        } else {
          child = spawn('/bin/bash', [sh, 'native'], { env, cwd: ROOT, detached: true, stdio: ['ignore', fd == null ? 'ignore' : fd, fd == null ? 'ignore' : fd] });
        }
      } else {
        /* Give the copy its own home, exactly as start-webui.sh does with
         * INSTANCE=N, and do not let the parent's explicit agent/session paths
         * point it back at this instance's data. */
        const home = path.join(INSTANCE_ROOT, String(instance));
        const agentHome = path.join(home, '.pi', 'agent');
        seedInstanceAgent(instance);
        fs.mkdirSync(agentHome, { recursive: true });
        const ownEnv = Object.assign({}, env, {
          HOME: home,
          USERPROFILE: home,
          // The parent's runtime is shared (payload and, by default, uploads);
          // this copy's own settings and last-session record are not.
          PI_WEBUI_SETTINGS: path.join(agentHome, 'webui-settings.json'),
          PI_WEBUI_LAST_SESSION: path.join(agentHome, 'webui-last-session.json'),
        });
        for (const key of ['PI_CODING_AGENT_DIR', 'PI_AGENT_DIR', 'PI_CODING_AGENT_SESSION_DIR', 'PI_SESSION_DIR']) {
          delete ownEnv[key];
        }
        const selfOpts: any = {
          env: ownEnv, cwd: path.dirname(selfExe as any),
          detached: process.platform !== 'win32',
          windowsHide: true,
          stdio: ['ignore', fd == null ? 'ignore' : fd, fd == null ? 'ignore' : fd],
        };
        child = spawn(selfExe as any, [], selfOpts);
      }
    } catch (e: any) {
      if (fd != null) { try { fs.closeSync(fd); } catch { /* gone */ } }
      return { code: 500, error: 'could not run the launcher: ' + e.message };
    }
    child.unref();
    if (fd != null) { try { fs.closeSync(fd); } catch { /* gone */ } }
    const started = readStarted();
    const rec: Record<string, any> = { instance, port, pid: child.pid, startedAt: new Date().toISOString(), log, url: `http://127.0.0.1:${port}` };
    writeStarted(started.filter((r?: any) => Number(r.instance) !== instance).concat(rec));
    return { ok: true, instance, port, pid: child.pid, url: rec.url, log };
  }

  /* Is the bridge on that port answering? A record whose pid was reused by an
   * unrelated process must not be killed, and a bridge that died on its own
   * leaves a record behind that stop() should only mark as stopped. */
  const answers = (port?: any) => new Promise((resolve?: any) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/api/health', timeout: 800 }, (res?: any) => {
      let b = '';
      res.setEncoding('utf8');
      res.on('data', (c?: any) => { b += c; });
      res.on('end', () => { try { resolve(!!JSON.parse(b).ok); } catch { resolve(false); } });
    });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
  });

  async function stop(port?: any) : Promise<any> {
    const wanted = Number(port);
    if (!Number.isFinite(wanted)) return { code: 400, error: 'a port is required' };
    const started = readStarted();
    const rec = started.find((r?: any) => Number(r.port) === wanted);
    if (!rec) return { code: 400, error: 'this bridge did not start that instance' };
    const up: any = await answers(wanted);
    let killed = false;
    if (up) {
      // On Windows the record's pid is the cmd/bat launcher, not the node
      // bridge; taskkill /T is what actually takes the child with it. On POSIX
      // the launcher runs the bridge in its own process group and traps TERM
      // with `kill 0`, so the group signal takes the agent process with it.
      if (process.platform === 'win32') {
        try { execFileSync('taskkill', ['/T', '/F', '/PID', String(rec.pid)], { stdio: 'ignore' }); killed = true; } catch { /* already gone */ }
      } else {
        try { process.kill(-rec.pid, 'SIGTERM'); killed = true; } catch { /* no group */ }
      }
      if (!killed) { try { process.kill(rec.pid, 'SIGTERM'); } catch { /* already gone */ } }
    }
    /* The record stays (running: false) so the menu can offer to start it
     * again with the same home and port (issue #119). */
    writeStarted(started.map((r?: any) => (r === rec ? Object.assign({}, rec, { running: false, stoppedAt: new Date().toISOString() }) : r)));
    return { ok: true, port: wanted, pid: rec.pid, killed };
  }

  /* Stop every instance this bridge started. Called from the main server's
   * shutdown (issue #268): closing the window should not leave the extra
   * agents running in the background. Sequential on purpose - each stop()
   * rewrites the shared record file, and parallel writes would lose entries.
   * stop() only kills when the recorded port answers, so a stale record whose
   * pid was reused by an unrelated process is marked stopped, not killed. */
  async function stopAllStarted() : Promise<any> {
    const running = readStarted().filter((r?: any) => r.running !== false && alive(r.pid));
    for (const rec of running) await stop(rec.port);
    return running.length;
  }

  /* Forget a stopped instance's record. Its home (sessions, auth, settings) is
   * only removed when deleteHome is asked for explicitly (issue #119 hardening). */
  function forget(instance?: any, deleteHome?: any) {
    const wanted = Number(instance);
    if (!Number.isFinite(wanted)) return { code: 400, error: 'an instance number is required' };
    const started = readStarted();
    const rec = started.find((r?: any) => Number(r.instance) === wanted);
    if (!rec) return { code: 404, error: `no instance ${wanted} was started from here` };
    if (rec.running !== false && alive(rec.pid)) return { code: 400, error: 'stop it first' };
    writeStarted(started.filter((r?: any) => r !== rec));
    let home: any = null;
    if (deleteHome) {
      home = path.join(INSTANCE_ROOT, String(wanted));
      try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* gone */ }
    }
    return { ok: true, instance: wanted, home };
  }

  function match(req?: any) {
    return req.url.startsWith('/api/local-started')
      || req.url.startsWith('/api/start-instance')
      || req.url.startsWith('/api/stop-instance')
      || req.url.startsWith('/api/forget-instance');
  }

  async function handle(req?: any, res?: any) : Promise<any> {
    const only = req.url.split('?')[0];
    if (only === '/api/local-started' && req.method === 'GET') { jsonOut(res, 200, await list()); return; }
    if (only === '/api/start-instance' && req.method === 'POST') {
      /* An optional {instance} restarts that one (its home and port); no body
       * means "the next free instance" (issue #119). */
      let body = '';
      req.on('data', (c?: any) => { body += c; if (body.length > 1 << 16) req.destroy(); });
      req.on('end', async () => {
        try {
          const j = (() => { try { return JSON.parse(body || '{}'); } catch { return null; } })();
          const out: any = await start(j && j.instance);
          if (out.error) { jsonOut(res, out.code || 500, { ok: false, error: out.error }); return; }
          jsonOut(res, 200, out);
        } catch (e: any) { jsonOut(res, 500, { ok: false, error: e.message }); }
      });
      return;
    }
    if (only === '/api/forget-instance' && req.method === 'POST') {
      let body = '';
      req.on('data', (c?: any) => { body += c; if (body.length > 1 << 16) req.destroy(); });
      req.on('end', () => {
        let j: any = null;
        try { j = JSON.parse(body || '{}'); } catch { j = null; }
        if (!j || typeof j !== 'object') { jsonOut(res, 400, { ok: false, error: 'expected a JSON body' }); return; }
        const out = forget(j.instance, j.deleteHome === true);
        if (out.error) { jsonOut(res, out.code || 400, { ok: false, error: out.error }); return; }
        jsonOut(res, 200, out);
      });
      return;
    }
    if (only === '/api/stop-instance' && req.method === 'POST') {
      let body = '';
      req.on('data', (c?: any) => { body += c; if (body.length > 1 << 16) req.destroy(); });
      req.on('end', async () => {
        try {
          let j: any = null;
          try { j = JSON.parse(body || '{}'); } catch { j = null; }
          if (!j || typeof j !== 'object') { jsonOut(res, 400, { ok: false, error: 'expected a JSON body' }); return; }
          const out: any = await stop(j.port);
          if (out.error) { jsonOut(res, out.code || 400, { ok: false, error: out.error }); return; }
          jsonOut(res, 200, out);
        } catch (e: any) { jsonOut(res, 500, { ok: false, error: e.message }); }
      });
      return;
    }
    jsonOut(res, 404, { ok: false, error: 'not found' });
  }

  return { match, handle, stopAllStarted };
};
