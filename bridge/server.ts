/*
 * Pi Agent WebUI bridge.
 *
 * Spawns one `pi --mode rpc` subprocess per connected browser tab and relays
 * JSON lines between the browser (WebSocket) and the agent (stdin/stdout).
 * Also serves the static WebUI and a small HTTP API for session discovery.
 *
 * Env vars:
 *   PORT           HTTP/WS port                (default 3080)
 *   PI_COMMAND     agent command line          (default "pi --mode rpc")
 *                  e.g. "node mock_agent.js" for testing without a real pi install
 *   WORKSPACE_DIR  cwd for the agent process   (default cwd, /workspace in Docker)
 *   PI_SESSION_DIR session dir for listing     (default ~/.pi/agent/sessions)
 *   PI_WEBUI_HOST  bind address                (default: bridge/lan.json, then 127.0.0.1)
 */
import llamaSupportFactory from './llama.js';
import piRoutesFactory from './routes/pi.js';
import uploadRoutesFactory from './routes/uploads.js';
import websearchRoutesFactory from './routes/websearch.js';
import mcpRoutesFactory from './routes/mcp.js';
import instanceRoutesFactory from './routes/instances.js';
import sessionStoreFactory from './sessions.js';
import statisticsRoutesFactory from './routes/statistics.js';
import sessionRoutesFactory from './routes/sessions.js';
import mediaRoutesFactory from './routes/media.js';
import revealRoutesFactory from './routes/reveal.js';
import llamaRoutesFactory from './routes/llama.js';
import subagentRoutesFactory from './routes/subagents.js';
import sourceRoutesFactory from './routes/source.js';
import systemRoutesFactory from './routes/system.js';
import petRoutesFactory from './routes/pets.js';
import agentSupervisorFactory from './agent.js';
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import zlib from 'node:zlib';   // streaming gzip for the session transcript response
import * as sessionModes from './session-modes.js';
import { StringDecoder } from 'node:string_decoder';
import { spawn, execFile, execSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';
import { startWhisper, stopWhisper, whisperStatus, DEFAULT_MODEL } from './whisper_boot.js';
import * as agentSource from './agent-source.js';
import { runtimeDir } from './webui-dir.js';
const __dirname = runtimeDir(import.meta.url, 'bridge');
/* Shared JSON reply. It only needs the response, so it lives at module scope
 * now that the route modules use it too (issue #54). */
function jsonOut(res?: any, code?: any, obj?: any) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}
/* Clients that save their UI settings: the saving one skips its own broadcast,
 * every other open page reloads the server copy. Declared up here because the
 * settings route below and the agent supervisor (created at the bottom) share
 * the same client set. */
let settingsBroadcast: any = null;

const PORT = parseInt(process.env.PORT || '3080', 10);
// Localhost by default. The agent behind this bridge runs commands on this
// machine and there is no authentication, so exposing the bridge to the LAN is
// an explicit decision, not the default. It is made in bridge/lan.json next to
// the bridge code: { "lan": true } binds every interface, { "host": "192.168.x.y" }
// binds one specific one. The PI_WEBUI_HOST env var still wins over the file
// (it is the explicit override for scripts and Docker).
const LAN_CONFIG_FILE = process.env.PI_WEBUI_LAN || path.join(__dirname, 'lan.json');

function lanHostFromConfig() {
  try {
    const cfg = JSON.parse(fs.readFileSync(LAN_CONFIG_FILE, 'utf8'));
    if (typeof cfg.host === 'string' && cfg.host.trim()) return cfg.host.trim();
    if (cfg.lan === true) return '0.0.0.0';
  } catch { /* no file or bad JSON: stay local */ }
  return null;
}

// The address another device on the network should type in.
function lanUrl(port?: any) {
  const ip = lanAddress();
  return ip ? `http://${ip}:${port}` : null;
}

// Move the listening socket between localhost and the network without a restart.
// Existing connections are dropped on purpose: they were opened on the old
// address, and the page reconnects on its own.
let rebinding = false;
let rebindTarget: any = null;
// Where the socket is bound right now. Comparing against HOST (the value from the
// environment at startup) made switching back to localhost a no-op: HOST was
// still 127.0.0.1 while the server was actually on 0.0.0.0.
let boundHost: any = null;   // set right after HOST is defined

/* Move the listening socket to another address. A request that arrives while a
 * move is already running is remembered and applied straight after it, never
 * dropped: flipping the switch twice in quick succession used to lose the second
 * flip (the config file said "off" while the socket was still on the network),
 * which is the other half of "sometimes I have to click twice". */
function rebind(host?: any) {
  rebindTarget = host;
  if (rebinding) return;
  rebinding = true;
  const step = () => {
    const target = rebindTarget;
    rebindTarget = null;
    if (target == null) { rebinding = false; return; }
    if (target === boundHost) { step(); return; }
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      server.listen(PORT, target, () => { bindNow(target); step(); });
    };
    try { if (server.closeAllConnections) server.closeAllConnections(); } catch { /* older node */ }
    server.close(() => done());
    // A socket that refuses to close must not wedge the queue.
    setTimeout(done, 2000);
  };
  step();
}
function bindNow(host?: any) {
  boundHost = host;
  console.log(`listening on ${host}:${PORT}${host === '0.0.0.0' ? ` (network: ${lanUrl(PORT) || 'no address'})` : ' (this machine only)'}`);
}

// First non-internal IPv4 address, so the startup banner can show the other
// devices on the LAN the address to type in (null when there is none).
function lanAddress() {
  try {
    for (const ifaces of Object.values(os.networkInterfaces())) {
      for (const i of ifaces || []) {
        if (i.family === 'IPv4' && !i.internal) return i.address;
      }
    }
  } catch { /* no interface info */ }
  return null;
}

const HOST = process.env.PI_WEBUI_HOST || lanHostFromConfig() || '127.0.0.1';
boundHost = HOST;
/* The agent command: PI_COMMAND wins, then the saved pi location
 * (bridge/agent-source.txt), then a native pi (issue #157). */
const PI_COMMAND = agentSource.command();
// PI_WEBUI_DEBUG_RPC=1 logs every RPC in and out together with the session
// changes around it. Off by default; it is the fastest way to see what a client
// asked for and in which session it was answered.
const DEBUG_RPC = process.env.PI_WEBUI_DEBUG_RPC === '1';
const WORKSPACE_DIR = process.env.WORKSPACE_DIR || process.cwd();
/* The directory the agent process is *started* in on this machine. With
 * PI_COMMAND="docker exec -i <ctr> pi --mode rpc" the workspace is a path inside
 * that container ("/workspace"), and the shell this bridge spawns through cannot
 * change into it: the spawn fails with ENOENT and no agent ever starts - which
 * looked like a Docker problem with sessions, because the UI simply stayed
 * empty. The host side only needs a directory that exists. */
function hostSpawnDir() {
  try { if (fs.statSync(WORKSPACE_DIR).isDirectory()) return WORKSPACE_DIR; } catch { /* not here */ }
  return __dirname;
}
// pi's config dir (~/.pi/agent): models.json / settings.json / auth.json live
// here. pi itself names the variable PI_CODING_AGENT_DIR; this bridge grew up
// with PI_AGENT_DIR, so both are read - pi's own first, because when they
// disagree the one that decides what pi actually loads is pi's (issue #56).
const PI_AGENT_DIR = process.env.PI_CODING_AGENT_DIR || process.env.PI_AGENT_DIR
  || path.join(os.homedir(), '.pi', 'agent');
// Session dir for listing. Either a normal path, or "docker:<container>:<path>"
// to list sessions inside a container via `docker exec` (used when the pi
// agent runs in an existing container, e.g. PI_COMMAND="docker exec -i ctr pi --mode rpc").
// pi's own PI_CODING_AGENT_SESSION_DIR is honoured, then the bridge's
// PI_SESSION_DIR, then the agent dir's sessions/.
const SESSION_DIR = agentSource.sessionDir() || path.join(PI_AGENT_DIR, 'sessions');
// Same thing, as a list and never a docker spec - used to bound session
// export/delete to files that really are session files.
const SESSION_DIRS = SESSION_DIR.startsWith('docker:') ? [] : [SESSION_DIR];
const PI_MODELS_FILE = path.join(PI_AGENT_DIR, 'models.json');
const PI_SETTINGS_FILE = path.join(PI_AGENT_DIR, 'settings.json');

// Where uploads (attachments + chat backgrounds) live.
// start-webui.bat runs the bridge from bridge\, while a manual `node server.js`
// from the repo root uses the root - so both are accepted, and reads look in
// both. Writes always go to the first (the primary) directory.
const UPLOAD_DIRS = (() => {
  const seen: Set<any> = new Set();
  const out: any[] = [];
  /* PI_WEBUI_UPLOADS_DIR is the explicit location the single-file executable
   * uses (its stable runtime directory). The workspace folders stay as read
   * fallbacks, so uploads made before the setting existed are still served. */
  for (const d of [
    process.env.PI_WEBUI_UPLOADS_DIR,
    path.join(WORKSPACE_DIR, 'uploads'),
    path.resolve(WORKSPACE_DIR, '..', 'uploads'),
  ]) {
    if (!d) continue;
    const abs = path.resolve(d);
    if (!seen.has(abs)) { seen.add(abs); out.push(abs); }
  }
  return out;
})();

/* What an uploaded file is served back as. A <video> will not play without a
 * type it recognises, and the filename keeps the original extension. */
const PI_AUTH_FILE = path.join(PI_AGENT_DIR, 'auth.json');
/* Where goal-x keeps its goal files for this workspace (PI_GOALS_DIR overrides
 * it for tests). See readGoalRecord() for the file format. */
const GOALS_DIR = process.env.PI_GOALS_DIR || path.join(WORKSPACE_DIR, '.pi', 'goals');
/* The browser harness needs the compatibility globals; production does not.
 * `verify-matrix` sets PI_WEBUI_TEST_BUILD=1. Standalone harness scripts that
 * launch the mock agent get the same test bundle without having to remember the
 * environment variable; a missing test bundle always falls back to production. */
const TEST_WEB_DIR = path.join(__dirname, '..', 'web', 'dist-test');
const useTestWeb = process.env.PI_WEBUI_TEST_BUILD === '1'
  || (process.env.PI_WEBUI_TEST_BUILD !== '0' && /mock/i.test(process.env.PI_COMMAND || ''));
const WEB_DIR = useTestWeb && fs.existsSync(TEST_WEB_DIR) ? TEST_WEB_DIR : path.join(__dirname, '..', 'web', 'dist');

/* The build the page is served as: the newest (mtime, size) across web/. It is
 * the cache-buster in index.html's asset URLs and the value /api/health reports,
 * so a long-lived tab can notice the bridge was updated under it (issue #89).
 * app.js alone was not enough: a stylesheet change with app.js untouched left
 * the old CSS in the browser, which is exactly the mixed-version layout the
 * issue reported. */
let webBuildCache: Record<string, any> = { at: 0, value: null };
function webBuild() {
  // Called on every /api/health poll (8 s per instance) and every index.html
  // request; the directory cannot change between two requests a millisecond
  // apart. One second is short enough that an edit is still picked up on reload.
  if (webBuildCache.value !== null && Date.now() - webBuildCache.at < 1000) return webBuildCache.value;
  try {
    let newest = 0, total = 0;
    const scan = (dir: any) => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, ent.name);
        let st: any;
        try { st = fs.statSync(p); } catch { continue; }
        if (st.isDirectory()) { scan(p); continue; }
        if (!st.isFile()) continue;
        newest = Math.max(newest, Math.round(st.mtimeMs));
        total += st.size;
      }
    };
    scan(WEB_DIR);
    webBuildCache = { at: Date.now(), value: newest + '-' + total };
    return webBuildCache.value;
  } catch { return null; }
}
let whisperUrl: any = null; // set once the local whisper STT server (if any) is up
function parseSessionDir() {
  if (SESSION_DIR.startsWith('docker:')) {
    const rest = SESSION_DIR.slice('docker:'.length);
    const i = rest.indexOf(':');
    return { container: rest.slice(0, i), dir: rest.slice(i + 1) };
  }
  return null;
}

// ---------------------------------------------------------------- builtin slash commands

// Fallback list mirroring pi's BUILTIN_SLASH_COMMANDS, used only if the installed
// pi package can't be located. The live list is loaded from the package so new
// commands pi adds in future releases show up automatically.
const FALLBACK_BUILTIN_COMMANDS: any[] = [
  { name: 'settings', description: 'Open settings menu' },
  { name: 'model', description: 'Select model', argumentHint: '<provider/model>' },
  { name: 'tree', description: 'Navigate session tree (switch branches)' },
  { name: 'thinking', description: 'Set thinking level', argumentHint: '<level>' },
  { name: 'scoped-models', description: 'Enable/disable models for Ctrl+P cycling' },
  { name: 'export', description: 'Export session (HTML default, or .jsonl)' },
  { name: 'import', description: 'Import and resume a session from JSONL' },
  { name: 'share', description: 'Share session as a secret GitHub gist' },
  { name: 'copy', description: 'Copy last agent message to clipboard' },
  { name: 'name', description: 'Set session display name', argumentHint: '<name>' },
  { name: 'session', description: 'Show session info and stats' },
  { name: 'changelog', description: 'Show changelog entries' },
  { name: 'hotkeys', description: 'Show all keyboard shortcuts' },
  { name: 'fork', description: 'Create a new fork from a previous user message' },
  { name: 'clone', description: 'Duplicate the current session' },
  { name: 'trust', description: 'Save project trust decision' },
  { name: 'login', description: 'Configure provider authentication', argumentHint: '<provider>' },
  { name: 'logout', description: 'Remove provider authentication' },
  { name: 'new', description: 'Start a new session' },
  { name: 'compact', description: 'Manually compact the session context' },
  { name: 'resume', description: 'Resume a different session' },
  { name: 'reload', description: 'Reload keybindings, extensions, skills, prompts, themes' },
  { name: 'quit', description: 'Quit pi' },
];

/* Resolve a command's stdout without holding the event loop (the first
 * /api/builtin-commands call used to block on two synchronous shell calls). */
const execOut = (cmd?: any, args?: any): Promise<any> => new Promise((resolve?: any) => {
  execFile(cmd, args, { timeout: 8000 }, (e?: any, stdout?: any) => resolve(e ? '' : String(stdout || '')));
});

// Locate the installed pi package and read its BUILTIN_SLASH_COMMANDS so the
// WebUI can offer every current (and future) command. Tries a local install,
// the global npm root, and the path implied by PI_COMMAND, then falls back.
async function loadBuiltinCommands() : Promise<any> {
  const candidates: any[] = [];
  try { candidates.push(require.resolve('@earendil-works/pi-coding-agent/dist/core/slash-commands.js')); } catch { /* not local */ }
  try {
    const g = (await execOut('npm', ['root', '-g'])).trim();
    if (g) candidates.push(path.join(g, '@earendil-works', 'pi-coding-agent', 'dist', 'core', 'slash-commands.js'));
  } catch { /* no npm */ }
  try {
    const cmd0 = (PI_COMMAND.split(/\s+/)[0] || '').trim();
    if (cmd0 && !cmd0.includes(' ') && !cmd0.startsWith('docker')) {
      const which = isWin ? 'where' : 'which';
      const bin = (await execOut(which, [cmd0])).trim().split(/\r?\n/)[0];
      if (bin) candidates.push(path.resolve(path.dirname(bin), '..', '..', 'dist', 'core', 'slash-commands.js'));
    }
  } catch { /* not a direct binary */ }
  for (const file of candidates) {
    try {
      const m: any = await import(pathToFileURL(file).href);
      if (m && Array.isArray(m.BUILTIN_SLASH_COMMANDS) && m.BUILTIN_SLASH_COMMANDS.length) {
        return m.BUILTIN_SLASH_COMMANDS.map((c?: any) => ({
          name: c.name, description: c.description, argumentHint: c.argumentHint, source: 'builtin',
        }));
      }
    } catch { /* try next candidate */ }
  }
  return FALLBACK_BUILTIN_COMMANDS.map((c?: any) => ({ ...c, source: 'builtin' }));
}
let builtinCommandsCache: any = null;

// ---------------------------------------------------------------- static + api

const MIME: Record<string, any> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.map': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.txt': 'text/plain; charset=utf-8',
  '.wasm': 'application/wasm',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
};

/* Resolve a session path for export/delete: only real .jsonl files inside the
 * configured session directory, so a crafted request cannot read or remove
 * anything else on the machine. Returns null when it does not check out. */
function safeSessionPath(raw?: any) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const want = path.resolve(raw.trim());
  const roots = SESSION_DIRS.length ? SESSION_DIRS : [SESSION_DIR];
  const inside = roots.some((r?: any) => {
    const root = path.resolve(String(r));
    return want === root || want.startsWith(root + path.sep);
  });
  if (!inside || path.extname(want).toLowerCase() !== '.jsonl') return null;
  try {
    if (!fs.statSync(want).isFile()) return null;
  } catch { return null; }
  return want;
}

/* How much of a session is base64 image data, estimated from a few windows
 * spread across the whole file.
 *
 * The windows are averaged, which is what makes this an estimate of the file
 * rather than of its worst moment. "Worst window" was the first version and it
 * turned out to be too frightened: a 21 MB session that is 77% text and whose
 * gzip saves 12 MB had one window that landed inside a picture, and taking the
 * maximum threw the compression away. The mean lands within a few percent of the
 * real figure on every real session measured, and the decision that follows
 * (which is only "is it worth the CPU") is nowhere near that precise.
 *
 * The windows are read with seek, so the file is not read twice. */
const DENSITY_WINDOWS = 8;
const DENSITY_SPAN = 48 * 1024;

async function sessionSample(ref?: any, from?: any, len?: any) : Promise<any> {
  try {
    if (ref.kind === 'docker') {
      // no seeking inside the container: take a prefix for the start of the
      // file and a suffix for the rest, which is a coarse estimate but costs two
      // small execs rather than a copy of the file.
      //
      // The suffix used to be a script - `tail -c +N '<path>' | head -c L` - which
      // put the session path inside shell text a second time (see
      // scanDockerSessions for what that cost). `tail` takes the offset as an
      // argument and the length is applied here, so there is no pipeline and no
      // script: the path is only ever argv.
      const head = from === 0
        ? await dockerCapture(ref.container, ['head', '-c', String(len), ref.path], 20000)
        : String(await dockerCapture(ref.container, ['tail', '-c', `+${from + 1}`, ref.path], 20000) || '').slice(0, len);
      return String(head || '');
    }
    const fh: any = await fs.promises.open(ref.path, 'r');
    try {
      const st: any = await fh.stat();
      const buf = Buffer.alloc(Math.min(len, Math.max(0, st.size - from)));
      if (!buf.length) return '';
      const { bytesRead }: any = await fh.read(buf, 0, buf.length, from);
      return buf.slice(0, bytesRead).toString('utf8');
    } finally { await fh.close(); }
  } catch { return ''; }
}

function base64Share(text?: any) {
  if (!text) return 1;                 // cannot tell: assume the worst
  let bytes = 0;
  // Two ways to recognise image data, and the second one matters more:
  //
  //  - the marked form, "data": "<base64>", which is how it looks in the
  //    beginning of an image block;
  //  - a long unbroken run of base64 characters with no JSON punctuation in it.
  //
  // The original probe only looked for the marker, which made it useless: the
  // sampling windows are 48 KB and an image block is megabytes, so a window
  // almost always lands *inside* one, with the key thousands of kilobytes away in
  // a part of the file that window never saw. Measured on a real 70 MB session,
  // seven of eight windows were pure base64 and all eight reported "no images".
  //
  // 400 characters is far longer than any ordinary token - a hash is 64 hex
  // characters, a JSON key is tens - so a run that long is image data and nothing
  // else.
  const re = /"data"\s*:\s*"([A-Za-z0-9+/=]{200,})"|([A-Za-z0-9+/=]{400,})/g;
  let m: any;
  while ((m = re.exec(text)) !== null) bytes += (m[1] || m[2]).length;
  // base64 carries 3 bytes in 4 characters, so the source bytes are 3/4 of the
  // character count. Measured against the sample that over-counts, which is the
  // safe direction: it declines to compress rather than compressing in vain.
  return bytes ? Math.min(1, (bytes * 0.75) / text.length) : 0;
}

async function imageDensity(ref?: any) : Promise<any> {
  const size: any = await sessionSize(ref);
  if (!size) return 1;
  const span = Math.min(DENSITY_SPAN, size);
  const step = size > span ? Math.floor((size - span) / (DENSITY_WINDOWS - 1)) : 0;
  let total = 0, seen = 0;
  for (let i = 0; i < DENSITY_WINDOWS; i++) {
    const at = Math.min(Math.max(0, size - span), i * step);
    const text: any = await sessionSample(ref, at, span);
    if (!text) return 1;            // cannot read it: assume the worst
    total += base64Share(text);
    seen++;
  }
  return seen ? total / seen : 1;
}

async function deleteSessionRef(ref?: any) : Promise<any> {
  if (ref.kind === 'docker') { await dockerCapture(ref.container, ['rm', '-f', ref.path], 30000); return; }
  /* Promises, not rmSync: the synchronous unlink held the bridge's event loop -
   * the agent's RPC pipe included - for however long the filesystem took to
   * answer, which is the same freeze the transcript reader was already converted
   * away from. Deleting one file has no reason to be the last blocking call. */
  await fs.promises.rm(ref.path, { force: true });
}

/* ── what a subagent wrote ───────────────────────────────────────────────
 * pi-subagents keeps one artifact set per run inside the session directory
 * (`subagent-artifacts/<runId>_<agent>_output.md`, plus `_meta.json` and a
 * transcript), and a background run keeps its working files in a run directory
 * (`…/async-subagent-runs/<runId>/output-N.log`) whose path reaches us through
 * the tool result's details.asyncDir. Both are read here, through `docker exec`
 * when the agent lives in a container, so the panel works the same either way.
 *
 * The run id is a uuid and the run directory has to sit under a pi-subagents run
 * root, so this cannot be pointed at an arbitrary file. */
const SUBAGENT_TAIL = 200 * 1024;

function tailText(text?: any, bytes: any = SUBAGENT_TAIL) {
  if (!text) return '';
  if (text.length <= bytes) return text;
  const cut = text.slice(text.length - bytes);
  const nl = cut.indexOf('\n');
  return `… (showing the end of ${Math.round(text.length / 1024)} KB)
${nl >= 0 ? cut.slice(nl + 1) : cut}`;
}
const RUN_DIR_UNSAFE = /["'`$\\;|&<>(){}\[\]*?!#\r\n\u0000]/;
const RUN_DIR_SHAPE = /\/pi-subagents[^/]*\/async-subagent-runs\/[^/]+$/;

function runDirOk(p?: any) {
  if (RUN_DIR_UNSAFE.test(p)) return false;
  if (p.split('/').includes('..')) return false;   // normalise() already removed these
  return RUN_DIR_SHAPE.test(p);
}

function runDirRef(raw?: any) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const remote = parseSessionDir();
  if (remote) {
    const ctr = safeContainerName(remote.container);
    if (!ctr) return null;
    const p = path.posix.normalize(raw.trim().replaceAll(String.fromCharCode(92), '/'));
    if (!p.startsWith('/') || !runDirOk(p)) return null;
    return { kind: 'docker', container: ctr, dir: p };
  }
  let p: any;
  try { p = path.resolve(raw.trim()); } catch { return null; }
  const asPosix = p.replaceAll(String.fromCharCode(92), '/');
  if (!runDirOk(asPosix)) return null;
  // ...and under a root this bridge would itself create
  const roots = asyncRunRoots()
    .map((r?: any) => path.resolve(r).replaceAll(String.fromCharCode(92), '/').replace(/\/+$/, ''))
    .filter(Boolean);
  if (!roots.some((r?: any) => asPosix.startsWith(r + '/'))) return null;
  return { kind: 'local', dir: p };
}
const RUN_CACHE: Record<string, any> = { at: 0, data: null };
const ARTIFACT_CACHE: Record<string, any> = { at: 0, names: null };
const RUN_ARTIFACT_TTL = 5000;

function runStateFromStatus(s?: any) {
  if (!s || typeof s !== 'object') return null;
  const str = (v?: any) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const num = (v?: any) => (Number.isFinite(Number(v)) ? Number(v) : null);
  const id = str(s.runId);
  if (!id) return null;
  const tok = s.totalTokens && typeof s.totalTokens === 'object' ? num(s.totalTokens.total) : null;
  return {
    runId: id,
    agent: str(s.agent),
    mode: str(s.mode),
    state: str(s.state),
    activityState: str(s.activityState),
    currentTool: str(s.currentTool),
    currentToolStartedAt: num(s.currentToolStartedAt),
    turnCount: num(s.turnCount) || 0,
    toolCount: num(s.toolCount) || 0,
    startedAt: num(s.startedAt),
    endedAt: num(s.endedAt),
    lastActivityAt: num(s.lastActivityAt),
    // sessionFile is the child's own session, sessionId the one it came from.
    sessionFile: str(s.sessionFile),
    sessionId: str(s.sessionId),
    sessionName: str(s.sessionName),
    model: str(s.model),
    error: str(s.error),
    totalTokens: tok ? { total: tok } : null,
    asyncDir: null,
  };
}

/* The temp root pi-subagents uses: "pi-subagents-<scope>" directories under the
 * system temp dir, or whatever PI_SUBAGENTS_TEMP_ROOT was set to. */
function asyncRunRoots() {
  const roots: any[] = [];
  const configured = (process.env.PI_SUBAGENTS_TEMP_ROOT || '').trim();
  if (configured) roots.push(path.join(configured, 'async-subagent-runs'));
  try {
    for (const name of fs.readdirSync(os.tmpdir())) {
      if (!/^pi-subagents-/.test(name)) continue;
      roots.push(path.join(os.tmpdir(), name, 'async-subagent-runs'));
    }
  } catch { /* nothing to look in */ }
  return roots;
}

/* The run status does not carry the agent name for every kind of run (workflow
 * children leave it empty); the recovery descriptor beside it always does, and
 * it repeats the child's own session file. */
function runStateFromDescriptor(st?: any, d?: any) {
  if (!st || !d || typeof d !== 'object') return st;
  const str = (v?: any) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  if (!st.agent) st.agent = str(d.agent);
  if (!st.sessionFile) st.sessionFile = str(d.sessionFile);
  return st;
}

function readJsonFile(file?: any) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function readRunDirsLocal() {
  const runs: any[] = [];
  for (const root of asyncRunRoots()) {
    let dirs: any[] = [];
    try { dirs = fs.readdirSync(root); } catch { continue; }
    for (const name of dirs) {
      const dir = path.join(root, name);
      const st: any = runStateFromStatus(readJsonFile(path.join(dir, 'status.json')));
      if (!st) continue;
      runStateFromDescriptor(st, readJsonFile(path.join(dir, 'recovery-descriptor.json')));
      st.asyncDir = dir;
      runs.push(st);
    }
  }
  return runs;
}

async function readRunDirsDocker(remote?: any) : Promise<any> {
  // One exec for all of them: the loop prints a marker per file (and for the
  // recovery descriptor beside it), so the output can be split apart again.
  const sh = 'for f in /tmp/pi-subagents-*/async-subagent-runs/*/status.json; do '
    + '[ -f "$f" ] || continue; d=${f%/status.json}; printf "@@FILE %s\\n" "$d"; cat "$f"; printf "\\n"; '
    + 'if [ -f "$d/recovery-descriptor.json" ]; then printf "@@REC %s\\n" "$d"; cat "$d/recovery-descriptor.json"; printf "\\n"; fi; done 2>/dev/null';
  const out: any = await dockerCapture(remote.container, ['sh', '-c', sh], 20000).catch(() => '');
  const states: Map<any, any> = new Map();
  for (const chunk of String(out || '').split('@@').slice(1)) {
    const nl = chunk.indexOf(String.fromCharCode(10));
    if (nl < 0) continue;
    const head = chunk.slice(0, nl).trim();          // "FILE <dir>" or "REC <dir>"
    // The markers are not the same length ("FILE " is five characters, "REC " is
    // four) - slicing a fixed five cut the leading slash off the REC path, so the
    // descriptor was looked up under a different directory and never merged.
    const kind = head.startsWith('REC') ? 'REC' : 'FILE';
    const dir = head.slice(kind === 'REC' ? 4 : 5).trim();
    if (!dir) continue;
    const body = chunk.slice(nl + 1).split('@@')[0];
    let json: any = null;
    try { json = JSON.parse(body); } catch { continue; }
    if (kind === 'FILE') {
      const st = runStateFromStatus(json);
      if (st) states.set(dir, st);
    } else if (kind === 'REC') {
      const st = states.get(dir);
      if (st) runStateFromDescriptor(st, json);
    }
  }
  const runs: any[] = [];
  for (const [dir, st] of states) { st.asyncDir = dir; runs.push(st); }
  return runs;
}

/* Artifact file names are the only place the agent name of a run appears
 * (<runId>_<agent>_transcript.jsonl), so they label the rows. */
/* pi-subagents writes the artifact set next to the session it belongs to
 * (<session dir>/subagent-artifacts), which is where the agent name in
 * "<runId>_<agent>_transcript.jsonl" can be read from. */
async function artifactNamesIn(dir?: any) : Promise<any> {
  if (!dir) return [];
  const now = Date.now();
  const hit = ARTIFACT_CACHE.names && ARTIFACT_CACHE.names.get(dir);
  if (hit && now - hit.at < RUN_ARTIFACT_TTL) return hit.names;
  const remote = parseSessionDir();
  let names: any[] = [];
  if (remote) {
    const ctr = safeContainerName(remote.container);
    if (!ctr) return [];
    // argv again: this path is derived from a run's status.json, which lives in
    // the container and is not trusted text
    const out: any = await dockerRun(ctr, ['sh', '-c',
      'ls -1 "$1" 2>/dev/null', 'sh', path.posix.join(dir, 'subagent-artifacts')], 20000).catch(() => '');
    names = String(out || '').split('\n').map((x?: any) => x.trim()).filter(Boolean);
  } else {
    try { names = fs.readdirSync(path.join(dir, 'subagent-artifacts')); } catch { names = []; }
  }
  if (!ARTIFACT_CACHE.names) ARTIFACT_CACHE.names = new Map();
  ARTIFACT_CACHE.names.set(dir, { at: now, names });
  return names;
}
function sameSessionFilePath(a?: any, b?: any) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const norm = (v?: any) => String(v).replaceAll(String.fromCharCode(92), '/').replace(/\/+$/, '').toLowerCase();
  return !!a && !!b && norm(a) === norm(b);
}

/* ── reaching another instance from this one ─────────────────────────────
 * Switching instances used to navigate this page to the other machine. In a
 * browser that means leaving where you were; in the packaged app there is no
 * address bar, so a host that is switched off leaves you on a network error with
 * no way back. Instead the local bridge fetches on the page's behalf:
 * /proxy/<origin>/<path> is forwarded to that instance, WebSocket included, so
 * the page stays on this origin and the switcher always works.
 *
 * Only origins already listed as instances in this bridge's own settings are
 * proxied - otherwise the bridge would be an open relay for the whole network. */
function proxyTargets() {
  try {
    const st = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    return (st.instances || []).map((i?: any) => (i && i.url) || '').filter(Boolean);
  } catch { return []; }
}

function proxyBaseFor(origin?: any) {
  let want: any;
  try { want = new URL(origin).origin; } catch { return null; }
  for (const u of proxyTargets()) {
    try { if (new URL(u).origin === want) return want; } catch { /* skip a bad entry */ }
  }
  return null;
}

/* "/proxy/<encoded origin>/rest" -> { base, path: "/rest" }, or null when the
 * target is not one of ours. */
function splitProxyPath(url?: any) {
  if (typeof url !== 'string' || !url.startsWith('/proxy/')) return null;
  const rest = url.slice('/proxy/'.length);
  const i = rest.indexOf('/');
  if (i < 0) return null;
  let origin: any;
  try { origin = decodeURIComponent(rest.slice(0, i)); } catch { return null; }
  const base = proxyBaseFor(origin);
  return base ? { base, path: rest.slice(i) } : null;
}

// Headers that belong to one hop of a connection and must not be forwarded.
const HOP_HEADERS: Set<any> = new Set(['host', 'connection', 'keep-alive', 'transfer-encoding', 'upgrade',
  'proxy-authorization', 'proxy-connection', 'te', 'trailer']);

function proxyHttp(req?: any, res?: any, base?: any, pathAndQuery?: any) {
  let target: any;
  try { target = new URL(pathAndQuery, base); } catch { res.writeHead(400).end('bad proxy target'); return; }
  const headers: Record<string, any> = {};
  for (const [k, v] of Object.entries(req.headers)) if (!HOP_HEADERS.has(k.toLowerCase())) headers[k] = v;
  const secure = target.protocol === 'https:';
  const send = secure ? https : http;
  const upstream = send.request({
    protocol: target.protocol,
    hostname: target.hostname,
    port: target.port || (secure ? 443 : 80),
    path: target.pathname + target.search,
    method: req.method,
    headers,
  }, (down?: any) => {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(down.headers)) if (!HOP_HEADERS.has(k.toLowerCase())) out[k] = v;
    try { res.writeHead(down.statusCode || 502, out); } catch { /* headers already sent */ }
    down.pipe(res);
  });
  upstream.on('error', (e?: any) => {
    if (res.headersSent) { res.destroy(); return; }
    res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: `instance unreachable: ${e.message}` }));
  });
  req.pipe(upstream);
}

/* WebSocket side of the same idea. Messages are forwarded one by one rather than
 * tunnelling bytes, which keeps ping/pong and close frames correct at both ends. */
const proxyWss = new WebSocketServer({ noServer: true });
proxyWss.on('connection', (client?: any, _req?: any, parsed?: any) => {
  const url = new URL(parsed.path, parsed.base);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  const upstream = new WebSocket(url.toString());
  const queue: any[] = [];
  upstream.on('open', () => {
    for (const m of queue) { try { upstream.send(m.data, { binary: m.binary }); } catch { /* gone */ } }
    queue.length = 0;
  });
  upstream.on('message', (data?: any, isBinary?: any) => {
    if (client.readyState === client.OPEN) { try { client.send(data, { binary: isBinary }); } catch { /* gone */ } }
  });
  upstream.on('close', () => { try { client.close(); } catch { /* already closing */ } });
  upstream.on('error', (e?: any) => {
    console.warn(`proxy: ${url.origin} websocket failed: ${e.message}`);
    try { client.close(1011, 'instance unreachable'); } catch { /* already closing */ }
  });
  client.on('message', (data?: any, isBinary?: any) => {
    if (upstream.readyState === 1) { try { upstream.send(data, { binary: isBinary }); } catch { /* gone */ } }
    else queue.push({ data, binary: isBinary });
  });
  client.on('close', () => { try { upstream.close(); } catch { /* already closing */ } });
  client.on('error', () => { try { upstream.terminate(); } catch { /* already closed */ } });
});

const staticCache: Map<any, any> = new Map();   // key -> { etag, headers, data }

function serveStatic(req?: any, res?: any) {
  let urlPath: any;
  try {
    urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  } catch {
    /* decodeURIComponent throws on a malformed escape (/%ZZ, /%E0%A4%A, ...).
     * The request listener runs async, so a synchronous throw here used to
     * become an unhandled rejection that killed the whole bridge - every tab
     * and the agent. A bad URL is a 400, not a reason to stop serving. */
    res.writeHead(400, { 'Content-Type': 'text/plain' }).end('bad request');
    return;
  }
  if (urlPath === '/') urlPath = '/index.html';
  /* A decoded path can still contain NUL or ".." from an encoded separator:
   * "/..%2fwebui-settings.json" decodes to "/../webui-settings.json", which
   * path.normalize() turns into a sibling of WEB_DIR. A plain startsWith()
   * check accepts that sibling when its name starts with "web" (the old
   * settings file was named webui-settings.json). Compare the relative path
   * instead, so only real children of the web root are served. */
  if (!urlPath || urlPath.includes('\0')) {
    res.writeHead(400, { 'Content-Type': 'text/plain' }).end('bad request');
    return;
  }
  const file = path.normalize(path.join(WEB_DIR, urlPath));
  const rel = path.relative(WEB_DIR, file);
  if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
    res.writeHead(403).end('forbidden');
    return;
  }
  fs.stat(file, (err?: any, st?: any) => {
    if (err || !st.isFile()) { res.writeHead(404).end('not found'); return; }
    const isHtml = path.extname(file) === '.html';
    const build = isHtml ? (webBuild() || '') : '';
    /* The body and ETag are reused while mtime/size are unchanged; for
     * index.html the build is part of the key because the placeholder rewrite
     * depends on the newest file in web/. Reading and SHA-1ing every asset on
     * every page load was the per-request cost. */
    const key = `${file}|${st.mtimeMs}|${st.size}|${build}`;
    const cached = staticCache.get(key);
    if (cached) {
      if (req.headers['if-none-match'] === cached.etag) { res.writeHead(304, cached.headers).end(); return; }
      res.writeHead(200, cached.headers);
      res.end(cached.data);
      return;
    }
    fs.readFile(file, (err2?: any, data?: any) => {
      if (err2) {
        res.writeHead(404).end('not found');
        return;
      }
      if (isHtml && build) {
        data = Buffer.from(String(data)
          .replace(/(href|src)="([^"?/:][^"]*\.(?:css|js))"/g, `$1="$2?v=${build}"`)
          .replace('content="__BUILD__"', `content="${build}"`));
      }
      const etag = `"${data.length.toString(16)}-${crypto.createHash('sha1').update(data).digest('hex').slice(0, 12)}"`;
      const headers: Record<string, any> = {
        'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
        'Cache-Control': isHtml
          ? 'no-cache, must-revalidate'
          : 'public, max-age=31536000, immutable',
        'ETag': etag,
      };
      staticCache.set(key, { etag, headers, data });
      while (staticCache.size > 80) staticCache.delete(staticCache.keys().next().value);
      if (req.headers['if-none-match'] === etag) {
        res.writeHead(304, headers).end();
        return;
      }
      res.writeHead(200, headers);
      res.end(data);
    });
  });
}

/*
 * Best-effort session discovery. Session file format may evolve, so every
 * step is defensive — worst case the file name is the title.
 */

/* (execCapture lived here - a docker helper with no callers left once
 * scanDockerSessions stopped building shell scripts. dockerRun() above is the
 * one to use: same shape, but sized for a session directory's worth of output.) */

// Extract a display title from the head of one session file's content.
/* Latest `session_info` name found scanning lines backwards (pi appends these
 * to the end of the session file, latest wins). Empty name clears the title. */
function nameFromText(text?: any) {
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line || line[0] !== '{') continue;
    let e: any;
    try { e = JSON.parse(line); } catch { continue; }
    if (e && e.type === 'session_info') {
      const n = typeof e.name === 'string' ? e.name.trim() : '';
      return n || null; // empty clears the title
    }
  }
  return null;
}

/* (nameFromTail lived here. It stat'ed and opened every session file a second
 * time just to read the tail. readSessionEdges() above reads head and tail from
 * one open, so the function went with the second read.) */

function titleFromHead(head?: any, deep?: any) {
  let title = '';
  let derived = '';
  for (const line of head.split('\n')) {
    if (!line.trim()) continue;
    let entry: any;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry && (entry.type === 'session' || entry.type === 'sessionStart')) {
      if (entry.name) title = entry.name;
      continue;
    }
    if (entry && entry.type === 'session_info') {
      title = typeof entry.name === 'string' ? entry.name.trim() : '';
      continue;
    }
    const msg = entry && (entry.message || entry.payload || entry);
    if (msg && msg.role === 'user') {
      const text = typeof msg.content === 'string'
        ? msg.content
        : (Array.isArray(msg.content)
            ? msg.content.filter((b?: any) => b.type === 'text').map((b?: any) => b.text).join(' ')
            : '');
      if (text && !derived) {
        derived = text.replace(/\s+/g, ' ').trim().slice(0, 80);
        /* Stopping at the first user message is right for almost every session -
         * it is the cheapest possible answer and it is what the sidebar shows
         * when nobody has renamed anything. But a rename is appended wherever it
         * happens, so one can sit *after* this line inside the same head window
         * and this reader would walk straight past it. Only the caller that could
         * not find a rename in the tail asks for the rest of the head. */
        if (!deep) return derived;
      }
    }
  }
  return title || derived;
}

/* A transcript that belongs to a subagent run rather than to a conversation:
 * pi-subagents writes one per child under `subagent-artifacts/`, and a
 * background run keeps its own `…/run-N/session.jsonl` in the temp root. They
 * are reached through the extension's own panel, not by switching to them - and
 * in the sidebar they buried every real session (all of them are called
 * `session.jsonl`, so they also matched each other on name). */
function isSubagentTranscript(p?: any) {
  return /(^|[\\/])(subagent-artifacts|async-subagent-runs|chain-runs|subagent-results)([\\/]|$)/.test(p) || /(^|[\\/])(run|step)-\d+[\\/]/.test(p);
}

/* Read a file's head and its tail from ONE open.
 *
 * Two things were wrong with doing this the obvious way. Every session file was
 * opened twice - once for the head, once inside nameFromTail - and the whole loop
 * was strictly sequential. Profiled over 200 session files: 19.8 ms of separate
 * stat() calls, 91.9 ms for the head reads and 105.9 ms for the tail reads, which
 * is the entire ~210 ms that `GET /api/sessions` measured per call. mtime and size
 * now come from fstat on the handle already held, and the caller overlaps the
 * files instead of walking them one at a time. */
async function readSessionEdges(file?: any, bytes: any = 64 * 1024) : Promise<any> {
  let fh: any;
  try { fh = await fs.promises.open(file, 'r'); } catch { return null; }
  try {
    const st: any = await fh.stat();
    const headLen = Math.min(bytes, st.size);
    const headBuf = Buffer.alloc(headLen);
    const headRead: any = await fh.read(headBuf, 0, headLen, 0);
    let bytesRead = headRead.bytesRead;
    const head = headBuf.toString('utf8', 0, headRead.bytesRead);
    // a file smaller than one window IS its own tail, exactly as nameFromTail
    // treated it - otherwise a session under 64 KB would lose its explicit name
    let tail = head;
    let tailTruncated = false;
    if (st.size > headLen) {
      const tailLen = Math.min(bytes, st.size);
      const tailBuf = Buffer.alloc(tailLen);
      const r: any = await fh.read(tailBuf, 0, tailLen, st.size - tailLen);
      bytesRead += r.bytesRead;
      tail = tailBuf.toString('utf8', 0, r.bytesRead);
      tailTruncated = true;
    }
    return { head, tail, tailTruncated, mtimeMs: st.mtimeMs, size: st.size, bytesRead };
  } catch {
    return null;
  } finally {
    try { await fh.close(); } catch { /* already closed */ }
  }
}


// UI settings (appearance, agent name/avatar, voice). PI_WEBUI_SETTINGS lets a
// second instance - a test bridge, say - keep its own file instead of writing
// over the real one next to the source.
/* Where the WebUI keeps state of its own: its settings, and (below) the session
 * it was last in. Both used to live next to the bridge, which inside a container
 * is the image's writable layer - so `docker compose up` after a rebuild reset
 * every UI setting and forgot where the user was, with nothing to show for it.
 * The agent's config dir is the right home: in Docker that is exactly the
 * directory people mount as a volume (and where pi keeps its own settings), and
 * for a native bridge it is ~/.pi/agent. A file that already exists next to the
 * bridge still wins, so nobody's settings move out from under them. */
function stateFile(name?: any) {
  const legacy = path.join(__dirname, '..', name);
  try { if (fs.existsSync(legacy)) return legacy; } catch { /* then the agent dir */ }
  try {
    fs.mkdirSync(PI_AGENT_DIR, { recursive: true });
    fs.accessSync(PI_AGENT_DIR, fs.constants.W_OK);
    return path.join(PI_AGENT_DIR, name);
  } catch { return legacy; }
}

const SETTINGS_FILE = process.env.PI_WEBUI_SETTINGS || stateFile('webui-settings.json');

// The session the agent was last in, persisted across bridge/agent restarts.
// A fresh `pi --mode rpc` always starts a brand-new empty session, and the
// bridge kills the agent when the last client leaves - so without this, every
// page refresh (old socket closes, new one opens) dropped the user into a new
// session. The bridge resumes this session whenever the agent (re)starts, and
// the WebUI keeps its own copy in localStorage as a fallback.
/* One record per agent source. A native pi and a pi inside a container keep
 * their sessions in different places and neither path means anything to the
 * other, so a single shared file made each of them try to resume into a session
 * that only existed for the other one. */
function agentSourceLabel() {
  const remote = parseSessionDir();
  if (remote) return 'docker-' + remote.container.replace(/[^A-Za-z0-9_.-]/g, '_');
  return 'native';
}
const LAST_SESSION_FILE = process.env.PI_WEBUI_LAST_SESSION
  || stateFile(`webui-last-session-${agentSourceLabel()}.json`);
// Why this is not `last-session-<source>.json` any more: that name belongs to pi
// itself. pi's CLI/TUI keeps its own "where was I" record under exactly that
// name in the agent dir, so the bridge and the CLI were writing over each other.
// Restarting the bridge then resumed whatever session the CLI last used - which
// is not the session this WebUI was in, and was sometimes a session another pi
// had open. The WebUI now keeps its own file; a browser that has been here
// before still recovers its session from localStorage, and the bridge records it
// again from the first switch.
const LEGACY_LAST_SESSION_FILE = path.join(__dirname, '..', 'last-session.json');

function readSessionRecord(file?: any) {
  try {
    const d = JSON.parse(fs.readFileSync(file, 'utf8'));
    return typeof d.path === 'string' && d.path ? d.path : null;
  } catch { return null; }
}

/* The working directory a session file names in its header line, or null when
 * that cannot be answered (a session no message has been written to yet, no
 * header, a header that does not parse). Only the first chunk is read: the
 * header is the file's first line, and the file itself can be tens of megabytes. */
function sessionCwdFromHeader(text?: any) {
  const line = String(text || '').split('\n', 1)[0];
  if (!line.trim()) return null;
  try {
    const head = JSON.parse(line);
    const cwd = head && typeof head.cwd === 'string' ? head.cwd.trim() : '';
    return cwd || null;
  } catch { return null; }
}

function sessionCwdOf(p?: any) {
  let fd: any;
  try {
    fd = fs.openSync(p, 'r');
    const buf = Buffer.allocUnsafe(64 * 1024);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    return sessionCwdFromHeader(buf.slice(0, n).toString('utf8'));
  } catch { return null; } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* already closed */ } }
  }
}

/* Why a session cannot be opened, or null when it can.
 *
 * "The file is still there" is not the whole question. pi refuses a session
 * whose recorded working directory has gone - the project folder was renamed, or
 * the whole app was moved - and in RPC mode it does not ask what to do: started
 * with `--session` it prints "Stored session working directory does not exist"
 * and exits code 1. The bridge resumes the last session by starting *in* it, so a
 * stale record became a crash loop: every restart resumed the same dead session
 * and died the same way, and every command from the page was answered with "the
 * agent is not running".
 *
 * Returns 'file' (no such file), 'folder' (its recorded cwd is gone) or null.
 * A path in a container cannot be asked about here: null means "cannot tell",
 * which must never be treated as "gone". */
function sessionProblemNow(p?: any) {
  if (typeof p !== 'string' || !p.trim()) return 'file';
  if (parseSessionDir()) return null;
  try { if (!fs.statSync(p).isFile()) return 'file'; } catch { return 'file'; }
  const cwd = sessionCwdOf(p);
  if (!cwd) return null;                      // nothing recorded to check
  try { fs.statSync(cwd); return null; } catch { return 'folder'; }
}

/* The recorded session the last loadLastSession() had to skip, and why. The
 * bridge decides this before a browser's socket is open, so the page is handed
 * the news when it connects (and again from startAgent, see bridge/agent.js). */
let lastSessionSkipped: any = null;   // { path, reason } | null

function loadLastSession() {
  const own = readSessionRecord(LAST_SESSION_FILE);
  if (own) {
    // A record whose session is gone is worse than no record: resuming it fails,
    // and with a pi that does not answer the failed switch wedges the agent until
    // it is restarted. Drop it here instead, before anything is asked of the agent.
    const problem = sessionProblemNow(own);
    if (problem) {
      lastSessionSkipped = { path: own, reason: problem };
      console.warn(`forgetting last session (${problem === 'folder' ? 'its folder is gone' : 'gone'}): ${own}`);
      forgetLastSession();
      return null;
    }
    lastSessionSkipped = null;
    return own;
  }
  // If the record file was named explicitly (PI_WEBUI_LAST_SESSION), that name is
  // the whole answer: reading other names as well mixed two configurations - a
  // test bridge picking up the desktop's session, a second bridge on another port
  // resuming the first one's.
  if (process.env.PI_WEBUI_LAST_SESSION) return null;
  // Container records are ours alone (a pi inside a container keeps its own file
  // in the container's agent dir), so the old per-source name is still worth
  // reading there. The native one is skipped deliberately: it is pi's own CLI
  // record, and resuming from it is what dropped the WebUI into whichever session
  // the terminal used last instead of the one this WebUI was in.
  if (!parseSessionDir()) return null;
  // The single file used before records were split per source. Only worth reading
  // when the path in it belongs to this world: a container path means nothing to
  // a native pi, and the switch_session that followed did not fail, it hung.
  const legacy = readSessionRecord(LEGACY_LAST_SESSION_FILE);
  if (!legacy) return null;
  const containerPath = legacy.startsWith('/');
  return containerPath === !!parseSessionDir() ? legacy : null;
}

function forgetLastSession() {
  try { fs.rmSync(LAST_SESSION_FILE, { force: true }); } catch { /* nothing to forget */ }
}

/* Forget the record only when it names this session. A failed start in a session
 * the user picked (a mode switch into a plain chat) says nothing about the
 * normal chat's record, which must survive it. */
function forgetLastSessionIf(p?: any) {
  const own = readSessionRecord(LAST_SESSION_FILE);
  if (!own || !p) return;
  const norm = (v?: any) => { try { return path.resolve(String(v)); } catch { return String(v); } };
  const a = isWin ? norm(own).toLowerCase() : norm(own);
  const b = isWin ? norm(p).toLowerCase() : norm(p);
  if (a === b) forgetLastSession();
}

function saveLastSession(p?: any) {
  if (typeof p !== 'string' || !p) return;
  // Only ever a session belonging to *this* bridge. The record is what the agent
  // is resumed into, and it used to be able to hold a path from another world -
  // pi's own CLI session, a test bridge's file, another instance's session - and
  // resuming one of those is "it opened the wrong session" (or two pis in the
  // same session). A path outside this bridge's session dir is never recorded.
  const remote = parseSessionDir();
  const roots = remote ? [remote.dir] : SESSION_DIRS;
  const norm = (v?: any) => String(v).replaceAll(String.fromCharCode(92), '/').replace(/\/+$/, '');
  const want = norm(p);
  const inside = roots.some((r?: any) => {
    const root = norm(r);
    return !!root && (want === root || want.startsWith(root + '/'));
  });
  if (!inside) {
    console.warn(`not recording a session outside this bridge's session dir: ${p}`);
    return;
  }
  // A new record means the skipped one is history; it is still in the page's
  // notice log and in lastResumeFailed for anyone who needs to say why.
  lastSessionSkipped = null;
  try {
    fs.writeFileSync(LAST_SESSION_FILE, JSON.stringify({ path: p, at: Date.now() }, null, 2) + '\n');
  } catch (e: any) {
    console.warn('could not save last session:', e.message);
  }
}

// Why the agent cannot open this session - locally, or inside a
// "docker:<ctr>:<dir>" session dir (the path is an absolute path inside the
// container) - or null when it can. A docker failure (container stopped, daemon
// down) reports "not found": the agent cannot start either in that case, so
// starting fresh is the right fallback.
//
// Both the file and the working directory pi recorded in it are checked, because
// pi exits rather than opens a session whose cwd is gone (see sessionProblemNow).
async function sessionProblem(p?: any) : Promise<any> {
  if (typeof p !== 'string' || !p.trim()) return 'file';
  const remote = parseSessionDir();
  if (!remote) return sessionProblemNow(p);
  const ctr = safeContainerName(remote.container);
  if (!ctr) return 'file';
  // This one escaped its quotes by hand - `p.replace(/'/g, "'\\''")` is the
  // correct POSIX trick, and it was the only place in the file that got it
  // right. It is still quoting to be read by a shell when it does not have to:
  // the path goes in as argv, so there is nothing left to escape. */
  const hasFile: any = await new Promise((resolve?: any) => {
    execFile('docker', ['exec', ctr, 'sh', '-c', 'test -f "$1"', 'sh', p],
      { timeout: 15000 }, (err?: any) => resolve(!err));
  });
  if (!hasFile) return 'file';
  // The session's recorded cwd has to be asked about in there too.
  const first: any = await new Promise((resolve?: any) => {
    execFile('docker', ['exec', ctr, 'head', '-n', '1', p],
      { timeout: 15000, maxBuffer: 64 * 1024 }, (err?: any, stdout?: any) => resolve(err ? '' : String(stdout)));
  });
  const cwd = sessionCwdFromHeader(first);
  if (!cwd) return null;                    // nothing recorded to check
  const hasCwd: any = await new Promise((resolve?: any) => {
    execFile('docker', ['exec', ctr, 'sh', '-c', 'test -e "$1"', 'sh', cwd],
      { timeout: 15000 }, (err?: any) => resolve(!err));
  });
  return hasCwd ? null : 'folder';
}

// ---------------------------------------------------------------- llama.cpp + pi config

function readJsonSafe(file?: any) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

const LOCAL_BRIDGE_PORT_BASE = Number(process.env.PI_WEBUI_PORT_BASE || 3080);
const LOCAL_BRIDGE_PORTS = Array.from({ length: 16 }, (_?: any, i?: any) => LOCAL_BRIDGE_PORT_BASE + i);
const localBridgesCache: Record<string, any> = { at: 0, data: [] };

/* ── who is allowed to talk to this bridge ─────────────────────────────────
 *
 * There is no authentication, so when the bridge is on the network anyone who
 * can reach it can drive the agent - including its `bash` RPC, which is a shell on
 * this machine. That is a deliberate trade for a single-user tool, but two classes
 * of attack do not need to be able to *reach* the port at all, and both arrive
 * through a browser the user is already using (issue #23):
 *
 *  - **Cross-site request forgery.** Any page you visit can POST to
 *    http://<this-machine>:<port>/api/session-delete. CORS stops it *reading* the
 *    reply, but a POST with a side effect needs no reply. Same for the endpoints
 *    that write auth.json and models.json, and for /api/upload-raw.
 *  - **DNS rebinding.** A hostname the attacker controls, resolved to this
 *    machine's LAN address, makes the bridge same-origin with their page - so the
 *    same-origin policy stops protecting anything and they can read every session.
 *
 * Both are fixed the same way and neither needs a login:
 *
 *  - the `Host` header must be an address this bridge actually answers on, which
 *    is what rebinding cannot forge;
 *  - a write (anything but GET/HEAD/OPTIONS) must not carry an `Origin` from
 *    somewhere else. Browsers send Origin on every cross-site write, including
 *    plain form posts, so its absence means a non-browser client - curl, the
 *    desktop shell - which is not what CSRF is about.
 *
 * This is not a substitute for authentication if the machine is on a network you
 * do not trust; it closes the two holes that need no credentials to exploit.
 * PI_WEBUI_ALLOWED_HOSTS adds names for setups this cannot guess (a DNS name, a
 * reverse proxy). */
const EXTRA_ALLOWED_HOSTS = String(process.env.PI_WEBUI_ALLOWED_HOSTS || '')
  .split(',').map((s?: any) => s.trim().toLowerCase()).filter(Boolean);

let hostCache: Record<string, any> = { at: 0, names: null };
function allowedHostNames() {
  const now = Date.now();
  if (hostCache.names && now - hostCache.at < 30000) return hostCache.names;
  const names: Set<any> = new Set(['localhost', '127.0.0.1', '::1', '0.0.0.0', '::']);
  for (const n of EXTRA_ALLOWED_HOSTS) names.add(n);
  // the machine's own names and addresses: how someone actually reaches it
  try { names.add(String(os.hostname()).toLowerCase()); } catch { /* none */ }
  try { names.add(String(os.hostname()).toLowerCase() + '.local'); } catch { /* none */ }
  try { names.add(String(os.hostname()).toLowerCase() + '.localhost'); } catch { /* none */ }
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) if (a && a.address) names.add(String(a.address).toLowerCase());
  }
  hostCache = { at: now, names };
  return names;
}

/* The host part of a Host header, without the port and without IPv6 brackets. */
function hostOnly(hostHeader?: any) {
  const h = String(hostHeader || '').trim().toLowerCase();
  if (!h) return '';
  if (h.startsWith('[')) {
    const end = h.indexOf(']');
    return end < 0 ? h : h.slice(1, end);
  }
  const colon = h.lastIndexOf(':');
  // a lone colon means a port; several mean an IPv6 literal without brackets
  return colon >= 0 && h.indexOf(':') === colon ? h.slice(0, colon) : h;
}

const WRITE_METHODS: Set<any> = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/* null when the request is fine, or a short reason to log and refuse with. */
function requestRefused(req?: any) {
  const host = hostOnly(req.headers.host);
  // A missing Host means HTTP/1.0. Browsers always send one, and it is the header
  // a rebinding attack cannot get right, so its absence is not accepted.
  if (!host) return 'no Host header';
  if (!allowedHostNames().has(host)) return `Host "${host}" is not an address this bridge answers on`;

  if (!WRITE_METHODS.has(String(req.method || '').toUpperCase())) return null;

  const origin = req.headers.origin;
  if (!origin) return null;                       // not a browser (curl, the desktop shell)
  let oHost: any, oProto: any;
  try {
    const u = new URL(String(origin));
    oHost = hostOnly(u.host);
    oProto = u.protocol;
  } catch { return `Origin "${String(origin).slice(0, 60)}" is not a URL`; }
  // Same origin as the request itself, which covers every way the UI is reached
  // (loopback, LAN address, hostname, a proxy) without having to list them.
  const selfProto = req.socket && req.socket.encrypted ? 'https:' : 'http:';
  if (oHost === host && oProto === selfProto) return null;
  return `Origin "${String(origin).slice(0, 60)}" is not this bridge`;
}

/* Windows vs POSIX, shared with bridge/agent.js (issue #54 phase 11). */
const isWin = process.platform === 'win32';

/* Route modules (issue #54): each exports { match, handle }; the handler below
 * asks them before its own routes. */
const llamaSupport = llamaSupportFactory({
  PI_AGENT_DIR: PI_AGENT_DIR,
  PI_AUTH_FILE: PI_AUTH_FILE,
  PI_MODELS_FILE: PI_MODELS_FILE,
  PI_SETTINGS_FILE: PI_SETTINGS_FILE,
  WORKSPACE_DIR: WORKSPACE_DIR,
  fs: fs,
  os: os,
  path: path,
  readJsonSafe: readJsonSafe,
});
const {
  ALLOWED_APIS, BUILTIN_PROVIDER_IDS, MODEL_FIELDS, PROVIDER_ID_RE, authEntryKind, fetchLlamaModels, probeProviderModels,
  isLocalLlamaAddress, llamaConfiguredUrls, llamaLan, llamaLanUrls, llamaModelsCache,
  llamaServerCandidates, llamaServerIdentity, maskKey, normalizeProviderBaseUrl, readLlamaServerUrl,
  readModelsFile,
  writeJsonAtomic, writeModelsFile,
} = llamaSupport;

const piRoutes = piRoutesFactory({
  ALLOWED_APIS: ALLOWED_APIS,
  GOALS_DIR: GOALS_DIR,
  MODEL_FIELDS: MODEL_FIELDS,
  PI_AGENT_DIR: PI_AGENT_DIR,
  PI_MODELS_FILE: PI_MODELS_FILE,
  PI_SETTINGS_FILE: PI_SETTINGS_FILE,
  PROVIDER_ID_RE: PROVIDER_ID_RE,
  SESSION_DIR: SESSION_DIR,
  WORKSPACE_DIR: WORKSPACE_DIR,
  WEBUI_DIR: __dirname,
  // A resumed session can belong to a different project than the bridge's
  // WORKSPACE_DIR; goal-x follows the session cwd, so the goal endpoints do too.
  currentSessionPath: () => agentStatus.sessionFile || loadLastSession(),
  fs: fs,
  http: http,
  jsonOut: jsonOut,
  maskKey: maskKey,
  normalizeProviderBaseUrl: normalizeProviderBaseUrl,
  os: os,
  path: path,
  readJsonSafe: readJsonSafe,
  readModelsFile: readModelsFile,
  serveStatic: serveStatic,
  writeJsonAtomic: writeJsonAtomic,
  writeModelsFile: writeModelsFile,
});
const uploadRoutes = uploadRoutesFactory({
  UPLOAD_DIRS: UPLOAD_DIRS,
  WORKSPACE_DIR: WORKSPACE_DIR,
  crypto: crypto,
  fs: fs,
  http: http,
  os: os,
  path: path,
});
const websearchRoutes = websearchRoutesFactory({
  PI_AGENT_DIR: PI_AGENT_DIR,
  execFile: execFile,
  fs: fs,
  http: http,
  jsonOut: jsonOut,
  os: os,
  path: path,
  writeJsonAtomic: writeJsonAtomic,
});
const mcpRoutes = mcpRoutesFactory({
  PI_AGENT_DIR: PI_AGENT_DIR,
  WORKSPACE_DIR: WORKSPACE_DIR,
  fs: fs,
  jsonOut: jsonOut,
  path: path,
  readJsonSafe: readJsonSafe,
  writeJsonAtomic: writeJsonAtomic,
});
const instanceRoutes = instanceRoutesFactory({
  PI_AGENT_DIR: PI_AGENT_DIR,
  fs: fs,
  jsonOut: jsonOut,
  os: os,
  path: path,
});
/* The agent's live status, shared with the route modules (issue #54 phase 9):
 * bridge/agent.js fills this same object in when it is required at the end of
 * the file, and the session routes read it while handling a request. Declared
 * here so requiring them cannot hit its temporal dead zone. */
const agentStatus: Record<string, any> = { busy: false, sessionName: null, sessionFile: null, compacting: null, resuming: null, mode: 'normal' };
let agentSetMode: any = null;

/* The last session-scan error, shared the same way: bridge/sessions.js fills
 * this object in, /api/sessions reads it (issue #54 phase 10). */
const scanState: Record<string, any> = { lastScanError: null };

/* Renames the bridge has been told about, by session file.
 *
 * A rename is a session_info entry that pi appends to the session file, and the
 * sidebar reads names back out of a 64 KB window at each end of that file. So a
 * rename survives only while its entry happens to land near either end: rename a
 * session and carry on talking, and once enough conversation follows it sits
 * between the two windows, where neither reader can see it. The name then exists
 * only in the running agent's memory - which is why it came back when the session
 * was opened and went again on the next restart.
 *
 * This records every rename the agent reports, so the scan has somewhere to look
 * that does not depend on where in the file the entry landed. It is a fallback
 * rather than an authority: the scan still prefers a name it can read out of the
 * file itself, so a rename made in pi's own CLI is never overridden by a stale
 * entry here. */
const SESSION_NAMES_FILE = process.env.PI_WEBUI_SESSION_NAMES || stateFile('webui-session-names.json');
const SESSION_NAME_LIMIT = 5000;
let sessionNamesCache: Record<string, string> | null = null;

function loadSessionNames(): Record<string, string> {
  if (sessionNamesCache) return sessionNamesCache;
  const out: Record<string, string> = {};
  try {
    const raw: any = JSON.parse(fs.readFileSync(SESSION_NAMES_FILE, 'utf8'));
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const k of Object.keys(raw)) {
        const v = raw[k];
        if (typeof v === 'string' && v.trim()) out[k] = v.trim();
      }
    }
  } catch { /* first run, or a file this bridge cannot read: no names recorded */ }
  sessionNamesCache = out;
  return out;
}

function rememberSessionName(file?: any, name?: any) {
  const f = typeof file === 'string' ? file.trim() : '';
  const n = typeof name === 'string' ? name.trim() : '';
  if (!f || !n) return;
  const idx = loadSessionNames();
  if (idx[f] === n) return;                 // unchanged: not worth a rewrite
  idx[f] = n;
  /* Bounded, so a bridge that outlives ten thousand sessions does not keep
   * growing a file nobody reads. Insertion order is first-recorded order, which
   * is the least useful thing to drop, so this is a leak guard and not an LRU. */
  const keys = Object.keys(idx);
  for (let i = 0; i + SESSION_NAME_LIMIT < keys.length; i++) delete idx[keys[i]];
  try { writeJsonAtomic(SESSION_NAMES_FILE, idx); } catch { /* unwritable dir */ }
}

function sessionNameFor(file?: any) {
  const f = typeof file === 'string' ? file : '';
  return f ? (loadSessionNames()[f] || null) : null;
}

const sessionStore = sessionStoreFactory({
  SESSION_DIR: SESSION_DIR,
  StringDecoder: StringDecoder,
  execFile: execFile,
  fs: fs,
  isSubagentTranscript: isSubagentTranscript,
  nameFromText: nameFromText,
  parseSessionDir: parseSessionDir,
  path: path,
  readSessionEdges: readSessionEdges,
  safeSessionPath: safeSessionPath,
  scanState: scanState,
  sessionNameFor: sessionNameFor,
  spawn: spawn,
  titleFromHead: titleFromHead,
});
const {
  WRITE_CHUNK, breathe, dockerCapture, dockerRun, externaliseImages,
  indexGet, indexKey, indexPut, readLineAt, safeContainerName,
  scanSessions, sessionLines, sessionRef, sessionSize,
  sessionStamp, writeStream,
} = sessionStore;

const statisticsRoutes = statisticsRoutesFactory({
  jsonOut: jsonOut,
  scanSessions: sessionStore.scanSessions,
  sessionLines: sessionStore.sessionLines,
  sessionRef: sessionStore.sessionRef,
});
const sessionRoutes = sessionRoutesFactory({
  PI_AGENT_DIR: PI_AGENT_DIR,
  SESSION_DIR: SESSION_DIR,
  WRITE_CHUNK: WRITE_CHUNK,
  agentStatus: agentStatus,
  breathe: breathe,
  crypto: crypto,
  deleteSessionRef: deleteSessionRef,
  dockerCapture: dockerCapture,
  externaliseImages: externaliseImages,
  fs: fs,
  imageDensity: imageDensity,
  indexGet: indexGet,
  indexKey: indexKey,
  indexPut: indexPut,
  scanState: scanState,
  loadLastSession: loadLastSession,
  path: path,
  readLineAt: readLineAt,
  scanSessions: scanSessions,
  sessionLines: sessionLines,
  sessionRef: sessionRef,
  sessionSize: sessionSize,
  sessionStamp: sessionStamp,
  spawn: spawn,
  writeStream: writeStream,
  zlib: zlib,
});
const mediaRoutes = mediaRoutesFactory({
  UPLOAD_DIRS: UPLOAD_DIRS,
  fs: fs,
  path: path,
  proxyHttp: proxyHttp,
  splitProxyPath: splitProxyPath,
});
/* Issue #11: open a referenced file's folder. Runs a file manager on this machine,
 * so the path guard lives in the route rather than here. */
const revealRoutes = revealRoutesFactory({
  WORKSPACE_DIR: WORKSPACE_DIR,
  UPLOAD_DIRS: UPLOAD_DIRS,
  fs: fs,
  path: path,
  execFile: execFile,
  jsonOut: jsonOut,
  os: os,
  log: (m?: any) => console.log(m),
});
const llamaRoutes = llamaRoutesFactory({
  PI_SETTINGS_FILE: PI_SETTINGS_FILE,
  fetchLlamaModels: fetchLlamaModels,
  fs: fs,
  isLocalLlamaAddress: isLocalLlamaAddress,
  llamaConfiguredUrls: llamaConfiguredUrls,
  llamaLan: llamaLan,
  llamaLanUrls: llamaLanUrls,
  llamaModelsCache: llamaModelsCache,
  llamaServerCandidates: llamaServerCandidates,
  llamaServerIdentity: llamaServerIdentity,
  path: path,
  writeJsonAtomic: writeJsonAtomic,
  readLlamaServerUrl: readLlamaServerUrl,
});
const subagentRoutes = subagentRoutesFactory({
  RUN_CACHE: RUN_CACHE,
  SESSION_DIR: SESSION_DIR,
  artifactNamesIn: artifactNamesIn,
  dockerCapture: dockerCapture,
  dockerRun: dockerRun,
  fs: fs,
  parseSessionDir: parseSessionDir,
  path: path,
  readRunDirsDocker: readRunDirsDocker,
  readRunDirsLocal: readRunDirsLocal,
  runDirRef: runDirRef,
  safeContainerName: safeContainerName,
  sameSessionFilePath: sameSessionFilePath,
  tailText: tailText,
});
const sourceRoutes = sourceRoutesFactory({
  agentSource: agentSource,
  execFile: execFile,
  jsonOut: jsonOut,
});
const systemRoutes = systemRoutesFactory({
  execFile: execFile,
  fs: fs,
  os: os,
  path: path,
});
const petRoutes = petRoutesFactory({
  fs: fs,
  jsonOut: jsonOut,
  PI_AGENT_DIR: PI_AGENT_DIR,
});
async function handleRequest(req?: any, res?: any) : Promise<any> {
  // A client that goes away mid-response (a closed tab, a laptop lid, a Ctrl-C on
  // a long download) makes the socket's next write raise EPIPE / ECONNRESET.
  // Unhandled, that is an 'error' event on the socket with no listener, and Node
  // takes the *whole bridge* down with it - the agent, every other tab, the
  // WebSocket the agent was streaming on. It happened for real on a large
  // session-messages response, which is exactly the payload a browser abandons
  // most often: it re-requests on every reload. Nothing to do about a client
  // that left; just do not let it stop anything else.
  //
  // The listener goes on the socket, not on the response: the error is raised by
  // Socket._writeGeneric and emitted on the Socket, and a res.on('error') does
  // not see it.
  if (req.socket && !req.socket.__guarded) {
    req.socket.__guarded = true;
    req.socket.on('error', () => { /* the client went away mid-response */ });
  }
  req.on('error', () => { /* client aborted the request */ });
  req.on('aborted', () => { /* ditto */ });
  res.on('error', () => { /* ditto */ });

  /* Refuse before anything else looks at the request: a cross-site write or a
   * rebound hostname must not reach a handler, whatever the endpoint is. */
  const refused = requestRefused(req);
  if (refused) {
    const why = String(refused);
    const noisy = !/^Host /.test(why);           // a wrong Host is usually a scanner
    if (noisy) console.warn(`refused ${req.method} ${String(req.url).slice(0, 80)}: ${why}`);
    res.writeHead(403, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({
      error: `refused: ${why}`,
      hint: 'If you reach this bridge by a name or address not listed here, add it to PI_WEBUI_ALLOWED_HOSTS.',
    }));
    return;
  }

  if (req.url.startsWith('/api/ui-settings')) {
    if (req.method === 'POST') {
      let body = '';
      const from = (() => { try { return new URL(req.url, 'http://x').searchParams.get('from') || ''; } catch { return ''; } })();
      req.on('data', (c?: any) => { body += c; if (body.length > 2 * 1024 * 1024) req.destroy(); });
      req.on('end', () => {
        try {
          const parsed = JSON.parse(body); // validate
          delete parsed.ttsApiKey;      // only /api/tts-key writes it
          delete parsed.ttsApiKeySet;   // derived, never stored
          // Keep the key the bridge already holds: it is no longer part of the
          // settings the page can read, so a save cannot preserve it by itself.
          try {
            const current = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
            if (current && current.ttsApiKey) parsed.ttsApiKey = current.ttsApiKey;
          } catch { /* no settings yet */ }
          // An explicit PI_WEBUI_SETTINGS path (the single-file runtime, an
          // instance home) may not exist yet. Create it before the atomic write.
          fs.mkdirSync(path.dirname(SETTINGS_FILE), { recursive: true });
          // Atomic, like every other file the bridge owns: a crash mid-write
          // must leave the previous settings, not truncated JSON.
          writeJsonAtomic(SETTINGS_FILE, parsed);
          /* Other open pages hold their own copy of SET. Without this, the next
           * save from one of them posted its stale full object and silently
           * undid this change (two tabs, last writer wins). The saving page
           * recognises its own id and does not reload. */
          if (settingsBroadcast) {
            try { settingsBroadcast({ bridge: 'settings_changed', from }); } catch { /* no listeners */ }
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{"ok":true}');
        } catch (e: any) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: e.message }));
        }
      });
    } else {
      let data: Record<string, any> = {};
      try { data = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')); } catch { /* defaults */ }
      /* The voice key never travels to the page: the bridge is what calls the
       * TTS service. The page only needs to know whether one is set. */
      const keySet = !!(data && data.ttsApiKey);
      delete data.ttsApiKey;
      data.ttsApiKeySet = keySet;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    }
    return;
  }

  /* Set, replace or clear the cloud TTS key. Kept out of /api/ui-settings so
   * the key is never part of the object the page loads, caches and posts. */
  if (req.url === '/api/tts-key') {
    if (req.method !== 'POST') { res.writeHead(405).end(); return; }
    let body = '';
    req.on('data', (c?: any) => { body += c; if (body.length > 8192) req.destroy(); });
    req.on('end', () => {
      try {
        const { key } = JSON.parse(body || '{}');
        if (typeof key !== 'string') throw new Error('key must be a string (empty clears it)');
        let settings: Record<string, any> = {};
        try { settings = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')); } catch { /* first write */ }
        if (key.trim()) settings.ttsApiKey = key.trim(); else delete settings.ttsApiKey;
        writeJsonAtomic(SETTINGS_FILE, settings);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, ttsApiKeySet: !!settings.ttsApiKey }));
      } catch (e: any) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }
  if (req.url.startsWith('/api/config')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      workspace: WORKSPACE_DIR,
      sessionDir: SESSION_DIR,
      command: PI_COMMAND,
      whisperUrl: whisperUrl || null,
    }));
    return;
  }
  if (req.url.startsWith('/api/builtin-commands')) {
    if (!builtinCommandsCache) builtinCommandsCache = loadBuiltinCommands();
    const commands: any = await builtinCommandsCache;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ commands }));
    return;
  }

  if (req.url.startsWith('/api/lan')) {
    if (req.method === 'POST') {
      let body = '';
      req.on('data', (c?: any) => { body += c; if (body.length > 4096) req.destroy(); });
      req.on('end', () => {
        try {
          const { lan } = JSON.parse(body || '{}');
          const cfg: Record<string, any> = { lan: !!lan };
          fs.mkdirSync(path.dirname(LAN_CONFIG_FILE), { recursive: true });
          fs.writeFileSync(LAN_CONFIG_FILE, JSON.stringify(cfg, null, 2) + '\n');
          const host = lan ? '0.0.0.0' : '127.0.0.1';
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, lan: !!lan, host, url: lan ? lanUrl(PORT) : null,
            note: process.env.PI_WEBUI_HOST ? 'PI_WEBUI_HOST is set, so it wins on the next start' : null }));
          // Rebind only after this response is on the wire: moving the socket
          // closes the connection, and doing it first killed the answer that was
          // telling the page it had worked.
          setTimeout(() => rebind(host), 250);
        } catch (e: any) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: e.message }));
        }
      });
      return;
    }
    const bound = boundHost === '0.0.0.0' || boundHost === '::' || boundHost === '::0';
    // Report what the switch was *set* to, not only what the socket is bound to
    // right now: moving the socket takes a moment, and answering from `boundHost`
    // during it told the page "it is still off" - so the checkbox flipped back
    // and the switch needed a second click. `bound` still tells the truth about
    // the socket, for anyone who needs it.
    let wanted: any = null;
    try { wanted = !!JSON.parse(fs.readFileSync(LAN_CONFIG_FILE, 'utf8')).lan; } catch { /* no file yet */ }
    const enabled = wanted == null ? bound : wanted;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      lan: enabled,
      bound,
      host: boundHost,
      url: enabled ? lanUrl(PORT) : null,
      pending: enabled !== bound,
      envOverride: process.env.PI_WEBUI_HOST || null,
    }));
    return;
  }

  /* One small card per instance for the switcher: the agent's name and picture, so
   * the menu can show who is who. Answers cross-origin requests (like /api/health)
   * because that is exactly how another instance is reached. */
  if (req.url.startsWith('/api/instance-card')) {
    let settings: Record<string, any> = {};
    try { settings = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')); } catch { /* defaults */ }
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store',
    });
    res.end(JSON.stringify({
      ok: true,
      name: settings.agentName || 'pi agent',
      avatar: settings.avatar || null,
      avatarCrop: settings.avatarCrop || null,
      session: agentStatus.sessionName || null,
      busy: agentStatus.busy,
      build: webBuild(),
    }));
    return;
  }

  /* Which other pi bridges are running on this machine (issue #57). A second
   * agent is a second bridge on another port with its own agent dir; the
   * switcher lists what it finds here so the address does not have to be typed.
   * The bridge's own port is excluded by comparing the Host header, and the
   * answer is cached for a few seconds because the UI asks on every poll. */
  if (req.url.startsWith('/api/local-instances')) {
    const ttl = 4000;
    if (localBridgesCache.at && Date.now() - localBridgesCache.at < ttl) {
      return jsonOut(res, 200, { instances: localBridgesCache.data });
    }
    const selfPort = (() => {
      try { return String(new URL('http://' + String(req.headers.host || '')).port || (req.socket && req.socket.localPort) || PORT); }
      catch { return String((req.socket && req.socket.localPort) || PORT); }
    })();
    const found: any = await Promise.all(LOCAL_BRIDGE_PORTS
      .filter((p?: any) => String(p) !== selfPort)
      .map(async (p?: any) => {
        try {
          const r: any = await fetch(`http://127.0.0.1:${p}/api/health`, { signal: AbortSignal.timeout(700) });
          if (!r.ok) return null;
          const d: any = await r.json();
          if (!d || !d.ok) return null;
          return { url: `http://127.0.0.1:${p}`, port: p, name: d.name || null, busy: !!d.busy, build: d.build || null };
        } catch { return null; }
      }));
    localBridgesCache.at = Date.now();
    localBridgesCache.data = found.filter(Boolean);
    return jsonOut(res, 200, { instances: localBridgesCache.data });
  }

  if (req.url === '/api/agent-mode') {
    if (req.method !== 'POST') { jsonOut(res, 405, { ok: false, error: 'use POST' }); return; }
    if (!agentSetMode) { jsonOut(res, 503, { ok: false, error: 'the agent supervisor is not ready' }); return; }
    let body = '';
    req.on('data', (c?: any) => { body += c; if (body.length > 4096) req.destroy(); });
    req.on('end', () => {
      let j: any = null;
      try { j = JSON.parse(body || '{}'); } catch { j = null; }
      try {
        const target = j && typeof j.sessionPath === 'string' && j.sessionPath.trim() ? j.sessionPath.trim() : null;
        if (target) {
          const ref = sessionRef(target);
          if (!ref) throw new Error('that session path is not in the session directory');
          // The registry is authoritative for an existing plain chat: clicking
          // it must always restart pi in plain mode, even if a caller omitted
          // or guessed the mode.
          const known = sessionModes.modeFor(PI_AGENT_DIR, target);
          const requested = known === 'plain' ? 'plain' : ((j && j.mode) || 'normal');
          const out = agentSetMode(requested, target);
          jsonOut(res, out.ok ? 200 : 409, out);
        } else {
          const out = agentSetMode(j && j.mode);
          jsonOut(res, out.ok ? 200 : 409, out);
        }
      } catch (e: any) { jsonOut(res, 400, { ok: false, error: e.message }); }
    });
    return;
  }

  if (req.url.startsWith('/api/health')) {
    // Which build is this? Two machines on the same URL can be serving very
    // different copies of web/, and there was no way to tell them apart. The
    // whole directory is folded in, not just app.js, so a stylesheet change
    // alone also reads as a new build (issue #89).
    const build = webBuild() || 'unknown';
    // `busy` is the whole point for the multi-instance switcher: every other
    // instance polls this to show a pulsing dot while that agent is working.
    // It is the one endpoint that also answers cross-origin requests (see CORS
    // below) - it says nothing but "alive" and "working".
    const url = new URL(req.url, 'http://localhost');
    const payload: Record<string, any> = {
      ok: true,
      build,
      busy: agentStatus.busy,
      name: agentStatus.sessionName || null,
      mode: agentStatus.mode,
    };
    if (url.searchParams.get('verbose')) payload.whisper = (whisperStatus() as any).state;
    res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify(payload));
    return;
  }

  /* Speech through a cloud service. The browser cannot call these itself (no
   * CORS, and the API key would be in the page), so the bridge does it: it reads
   * the key from its own settings and streams the audio straight back. */
  if (req.url.startsWith('/api/tts')) {
    if (req.method !== 'POST') { res.writeHead(405).end(); return; }
    let body = '';
    req.on('data', (c?: any) => { body += c; if (body.length > 512 * 1024) req.destroy(); });
    req.on('end', async () => {
      let inBody: Record<string, any> = {};
      try { inBody = JSON.parse(body || '{}'); } catch { /* error below */ }
      const text = String(inBody.text || '').slice(0, 8000);
      if (!text.trim()) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'no text' }));
        return;
      }
      let settings: Record<string, any> = {};
      try { settings = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')); } catch { /* defaults */ }
      const provider = String(inBody.provider || settings.ttsBackend || '').toLowerCase();
      const key = String(inBody.apiKey || settings.ttsApiKey || '').trim();
      const model = String(inBody.model || settings.ttsCloudModel || '').trim();
      const voice = String(inBody.voice || settings.ttsCloudVoice || '').trim();
      const base = String(inBody.baseUrl || settings.ttsCloudUrl || '').trim().replace(/\/+$/, '');
      try {
        if (!key) throw new Error('no API key set for this voice');
        let url: any, payload: any, headers: Record<string, any> = { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` };
        if (provider === 'fish') {
          /* Fish Audio's current API selects the model with a `model` header,
           * not a body field. s1 is deprecated (retired 2026-12-31); s2.1-pro is
           * the documented production model. `reference_id` still selects a
           * cloned/saved voice; without one the model's default voice is used. */
          url = `${base || 'https://api.fish.audio'}/v1/tts`;
          headers.model = model || 's2.1-pro';
          payload = { text, format: 'mp3' };
          if (voice) payload.reference_id = voice;
        } else {
          // Anything OpenAI-compatible: /v1/audio/speech with model + voice.
          url = `${base || 'https://api.openai.com'}/v1/audio/speech`;
          payload = { model: model || 'tts-1', input: text, voice: voice || 'alloy', response_format: 'mp3' };
        }
        const up: any = await fetch(url, { method: 'POST', headers, body: JSON.stringify(payload) });
        if (!up.ok) {
          const detail: any = await up.text().catch(() => '');
          res.writeHead(502, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: `${provider} said ${up.status}${detail ? ': ' + detail.slice(0, 300) : ''}` }));
          return;
        }
        const buf = Buffer.from(await up.arrayBuffer());
        res.writeHead(200, { 'Content-Type': up.headers.get('content-type') || 'audio/mpeg', 'Content-Length': buf.length });
        res.end(buf);
      } catch (e: any) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }

  if (req.url.startsWith('/api/whisper-status')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(whisperStatus()));
    return;
  }
  if (req.url.startsWith('/api/whisper-start')) {
    if (req.method !== 'POST') { res.writeHead(405).end(); return; }
    let body = '';
    req.on('data', (c?: any) => { body += c; if (body.length > 4096) req.destroy(); });
    req.on('end', async () => {
      try {
        const { model } = JSON.parse(body || '{}');
        const url: any = await startWhisper(model || DEFAULT_MODEL);
        whisperUrl = url;
        res.writeHead(url ? 200 : 500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: !!url, url, ...whisperStatus() }));
      } catch (e: any) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
    });
    return;
  }



  // Recreate a directory pi needs. A session stores the working directory it
  // was recorded in; renaming the project folder leaves that path missing and
  // pi then refuses to open the session. Allowing the folder to be put back
  // makes those sessions reachable again. Only absolute paths, and the request
  // has to come from the local UI.
  if (req.url.startsWith('/api/ensure-dir')) {
    if (req.method !== 'POST') { res.writeHead(405).end(); return; }
    let body = '';
    req.on('data', (c?: any) => { body += c; if (body.length > 8192) req.destroy(); });
    req.on('end', async () => {
      try {
        const { path: dir, session: sessionPath } = JSON.parse(body || '{}');
        if (typeof dir !== 'string' || !dir.trim()) throw new Error('path is required');
        /* This endpoint exists to put back a session's recorded working
         * directory after a rename. It used to create whatever absolute path
         * it was given; now the path must be exactly the cwd recorded in the
         * session that is being opened. */
        const ref = sessionRef(sessionPath);
        if (!ref) throw new Error('a session in the session directory is required');
        let head = '';
        if (ref.kind === 'docker') head = (await dockerCapture(ref.container, ['head', '-n', '1', ref.path], 15000)) as any;
        else { try { head = fs.readFileSync(ref.path, 'utf8').split('\n', 1)[0]; } catch { head = ''; } }
        let header: any = null;
        try { header = JSON.parse(head); } catch { header = null; }
        if (!header || typeof header.cwd !== 'string' || !header.cwd) throw new Error('that session records no working directory');
        const abs = path.resolve(dir.trim());
        if (abs !== path.resolve(header.cwd)) throw new Error('that path is not the working directory recorded in this session');
        const existed = fs.existsSync(abs);
        fs.mkdirSync(abs, { recursive: true });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, path: abs, created: !existed }));
      } catch (e: any) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }

  if (petRoutes.match(req)) { await petRoutes.handle(req, res); return; }
  if (uploadRoutes.match(req)) { uploadRoutes.handle(req, res); return; }
  if (websearchRoutes.match(req)) { await websearchRoutes.handle(req, res); return; }
  if (mcpRoutes.match(req)) { mcpRoutes.handle(req, res); return; }
  if (instanceRoutes.match(req)) { await instanceRoutes.handle(req, res); return; }
  if (statisticsRoutes.match(req)) { await statisticsRoutes.handle(req, res); return; }
  if (sessionRoutes.match(req)) { await sessionRoutes.handle(req, res); return; }
  if (mediaRoutes.match(req)) { await mediaRoutes.handle(req, res); return; }
  if (revealRoutes.match(req)) { await revealRoutes.handle(req, res); return; }
  if (llamaRoutes.match(req)) { await llamaRoutes.handle(req, res); return; }
  if (subagentRoutes.match(req)) { await subagentRoutes.handle(req, res); return; }
  if (sourceRoutes.match(req)) { await sourceRoutes.handle(req, res); return; }
  if (systemRoutes.match(req)) { await systemRoutes.handle(req, res); return; }
  // Transcribe an audio file (base64 WAV) via the local whisper server.
  if (req.url.startsWith('/api/transcribe')) {
    if (req.method !== 'POST') { res.writeHead(405).end(); return; }
    if (!whisperUrl) {
      // Started on demand: the UI may have asked for Whisper before the server
      // was up (or the bridge was restarted under it).
      whisperUrl = await startWhisper(DEFAULT_MODEL).catch(() => null);
    }
    if (!whisperUrl) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'no local STT server is running', whisper: whisperStatus() }));
      return;
    }
    let body = '';
    const MAX = 256 * 1024 * 1024;
    req.on('data', (c?: any) => { body += c; if (body.length > MAX) { req.destroy(); } });
    req.on('end', async () => {
      try {
        const { data } = JSON.parse(body || '{}');
        if (typeof data !== 'string' || !data) throw new Error('data (base64 wav) is required');
        const wav = Buffer.from(data, 'base64');
        const boundary = '----piwebui' + Date.now().toString(16);
        const head = Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="speech.wav"\r\n` +
          `Content-Type: audio/wav\r\n\r\n`);
        const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
        // startWhisper returns the full /inference endpoint (the URL the UI
        // saves as sttEndpoint); appending /inference again hit /inference/inference
        // and returned 404 for every audio attachment.
        const inferenceUrl = /\/inference\/?$/i.test(String(whisperUrl)) ? String(whisperUrl) : `${whisperUrl}/inference`;
        const resp: any = await fetch(inferenceUrl, {
          method: 'POST',
          headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
          body: Buffer.concat([head, wav, tail]),
        });
        if (!resp.ok) throw new Error(`STT server ${resp.status}`);
        const d: any = await resp.json();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, text: d.text || d.transcription || '' }));
      } catch (e: any) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }

  // Test a provider config (url + api + key) with a minimal completion so the
  // user can verify a provider before saving it. Reports empty responses too
  // (that was the DeepSeek /anthropic-endpoint failure mode).
  if (req.url.startsWith('/api/probe-provider')) {
    if (req.method !== 'POST') { res.writeHead(405).end(); return; }
    let body = '';
    req.on('data', (c?: any) => { body += c; if (body.length > 64 * 1024) req.destroy(); });
    req.on('end', async () => {
      try {
        const { baseUrl, apiKey, modelId, api } = JSON.parse(body || '{}');
        if (typeof baseUrl !== 'string' || !/^https?:\/\//i.test(baseUrl.trim())) {
          throw new Error('baseUrl must be an http(s) URL');
        }
        // Accept the endpoint people copy from a provider's docs as well as
        // the base URL pi needs (see normalizeProviderBaseUrl).
        const inputBase = normalizeProviderBaseUrl(baseUrl.trim());
        const key = apiKey || '';
        const headers: Record<string, any> = { 'Content-Type': 'application/json' };
        if (key) headers['Authorization'] = `Bearer ${key}`;
        const timeout = (ms?: any) => { const c = new AbortController(); const t = setTimeout(() => c.abort(), ms); return { signal: c.signal, done: () => clearTimeout(t) }; };
        // 1) model list, using the same discovery/API-base resolution as the
        // providers form so a host-root URL becomes .../v1 for OpenAI-style APIs.
        let models: any[] = [];
        let base = inputBase;
        try {
          const probed: any = await probeProviderModels(inputBase, 8000, headers, { api });
          if (probed) {
            base = probed.url || inputBase;
            models = (probed.models || []).map((m?: any) => m && m.id).filter(Boolean);
          }
        } catch { /* model list optional */ }
        // 2) minimal completion. No max_tokens: reasoning models (e.g.
        // deepseek-flash) spend a small budget on reasoning_content and come
        // back with empty content + finish_reason "length".
        const model = modelId || models[0] || 'gpt-4o-mini';
        let text = '', status = 0, err: any = null;
        try {
          const t = timeout(30000);
          const r: any = await fetch(`${base}/chat/completions`, {
            method: 'POST',
            headers,
            signal: t.signal,
            body: JSON.stringify({ model, messages: [{ role: 'user', content: 'Reply with exactly: OK' }] }),
          });
          t.done();
          status = r.status;
          const d: any = await r.json().catch(() => ({}));
          if (!r.ok) throw new Error(`HTTP ${status}: ${(d.error && (d.error.message || d.error.type)) || r.statusText}`);
          const m0 = (d.choices && d.choices[0]) || {};
          const msg0 = m0.message || {};
          text = msg0.content || (msg0.reasoning_content ? '(reasoning only)' : '');
        } catch (e: any) { err = e.message; }
        const empty = !err && status === 200 && !text.trim();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: !err && !empty,
          status, error: err, empty,
          baseUrl: base,
          model,
          sample: text.trim().slice(0, 120) || null,
          models: models.slice(0, 50),
        }));
      } catch (e: any) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }

  // Probe an arbitrary OpenAI-compatible base URL for its model list
  // (used by the "discover models" button in settings).
  if (req.url.startsWith('/api/probe-models')) {
    if (req.method !== 'POST') { res.writeHead(405).end(); return; }
    let body = '';
    req.on('data', (c?: any) => { body += c; if (body.length > 64 * 1024) req.destroy(); });
    req.on('end', async () => {
      try {
        const { url, apiKey, timeoutMs, api } = JSON.parse(body || '{}');
        if (typeof url !== 'string' || !/^https?:\/\//i.test(url.trim())) {
          throw new Error('url must be an http(s) base URL');
        }
        const clean = normalizeProviderBaseUrl(url.trim());
        const headers = apiKey ? { Authorization: `Bearer ${String(apiKey).trim()}` } : undefined;
        const wait = Number(timeoutMs);
        const timeout = Number.isFinite(wait) && wait > 0 ? Math.max(150, Math.min(8000, wait)) : 8000;
        const probed: any = await probeProviderModels(clean, timeout, headers, { api });
        if (!probed) throw new Error(`no models found at ${clean} (tried /v1/models and /models)`);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ url: probed.url || clean, models: probed.models || [] }));
      } catch (e: any) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }

  // pi custom providers: read / upsert / remove entries in ~/.pi/agent/models.json
  // pi's /login stores API keys (and OAuth tokens) in auth.json, keyed by
  // provider id. Storing a key here logs the provider in; removing it logs
  // out. The agent must restart to pick up credential changes (the client
  // does that after a successful login/logout).
  if (req.url.startsWith('/api/auth-providers')) {
    if (req.method !== 'GET') { res.writeHead(405).end(); return; }
    const auth = readJsonSafe(PI_AUTH_FILE) || {};
    // models-store.json is keyed by provider id directly (no wrapper object),
    // and mirrors the catalogs pi has cached: { "deepseek": { models: [...],
    // checkedAt, etag }, ... }. Reading it as store.providers found nothing, so
    // known providers showed up as raw ids with no catalog behind them.
    const store = readJsonSafe(path.join(PI_AGENT_DIR, 'models-store.json')) || {};
    const modelsFile = readModelsFile();
    const cached = (store && typeof store === 'object' && !Array.isArray(store)) ? store : {};
    const ids: Set<any> = new Set([
      ...Object.keys(auth),
      ...Object.keys(cached),
      ...Object.keys(modelsFile.providers || {}),
      ...BUILTIN_PROVIDER_IDS,
    ]);
    const providers: Record<string, any> = {};
    for (const id of ids) {
      const a = auth[id];
      const custom = (modelsFile.providers || {})[id];
      const entry: Record<string, any> = {
        name: (custom && custom.name) || (cached[id] && cached[id].name) || null,
        models: (cached[id] && Array.isArray(cached[id].models)) ? cached[id].models.length : null,
        auth: authEntryKind(a),
        keyMasked: a && typeof a.key === 'string' && a.key.length >= 4 ? `•••${a.key.slice(-4)}` : null,
        custom: !!custom,
      };
      providers[id] = entry;
    }
    const response: Record<string, any> = { file: PI_AUTH_FILE, providers };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(response));
    return;
  }
  if (req.url.startsWith('/api/auth-login')) {
    if (req.method === 'POST') {
      let body = '';
      req.on('data', (c?: any) => { body += c; if (body.length > 1024 * 1024) req.destroy(); });
      req.on('end', () => {
        try {
          const b = JSON.parse(body || '{}');
          const id = String(b.provider || '').trim();
          const key = String(b.key || '').trim();
          if (!PROVIDER_ID_RE.test(id)) throw new Error('provider id must be 1-64 chars: letters, digits, . _ -');
          if (!key) throw new Error('API key is empty');
          const auth = readJsonSafe(PI_AUTH_FILE) || {};
          auth[id] = { type: 'api_key', key };
          try {
            writeJsonAtomic(PI_AUTH_FILE, auth);
          } catch (e: any) {
            throw new Error(`write failed: ${e.message}`);
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, file: PI_AUTH_FILE, provider: id }));
        } catch (e: any) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: e.message }));
        }
      });
      return;
    }
    if (req.method === 'DELETE') {
      const id = new URL(req.url, 'http://x').searchParams.get('provider') || '';
      if (!PROVIDER_ID_RE.test(id)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid provider id' }));
        return;
      }
      const auth = readJsonSafe(PI_AUTH_FILE) || {};
      if (!(id in auth)) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `no credentials for "${id}" in auth.json` }));
        return;
      }
      // Refuse to delete entries that are not plain credentials (env blocks,
      // extra config) — deleting those would silently remove working setup.
      const kind = authEntryKind(auth[id]);
      if (kind !== 'key' && kind !== 'oauth') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `"${id}" is not an API key or OAuth login (it holds other configuration) — remove it by hand if you really mean to` }));
        return;
      }
      delete auth[id];
      try {
        writeJsonAtomic(PI_AUTH_FILE, auth);
      } catch (e: any) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `write failed: ${e.message}` }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, provider: id }));
      return;
    }
    res.writeHead(405).end();
    return;
  }
  if (piRoutes.match(req)) { piRoutes.handle(req, res); return; }


  serveStatic(req, res);
}

/* One request must never be able to stop the bridge. Every route is async, and
 * an exception thrown after the await (or a synchronous throw in a helper such
 * as serveStatic's decodeURIComponent) would otherwise become an unhandled
 * rejection: Node prints it and exits, taking every tab and the agent with it.
 * Answer 500 when the response has not started, and drop the socket when it
 * has; the server keeps running either way. */
/* The same rule one level out: an async listener (`req.on('end', async …)`) is
 * not covered by the per-request catch above. An unexpected rejection there
 * would exit Node and take the agent and every tab with it, so log it and keep
 * serving. Individual handlers should still answer their own 500. */
process.on('unhandledRejection', (e?: any) => {
  console.error('unhandled rejection (bridge kept running):', (e && e.stack) || e);
});

const server = http.createServer((req?: any, res?: any) => {
  handleRequest(req, res).catch((e?: any) => {
    console.error(`request failed (${req.method} ${String(req.url).slice(0, 80)}):`, (e && e.stack) || e);
    if (!res.headersSent) {
      try { res.writeHead(500, { 'Content-Type': 'text/plain' }).end('internal error'); } catch { /* gone */ }
    } else {
      try { res.destroy(); } catch { /* gone */ }
    }
  });
});

// ---------------------------------------------------------------- agent plumbing

// noServer + one upgrade router: the bridge's own sockets answer on /ws, and
// anything on /proxy/ is forwarded to the instance it names. Letting the server
// handle every upgrade itself would have aborted the proxy connections before
// they could be routed.
/* ── agent supervision ──────────────────────────────────────────────────────
 * Split out to bridge/agent.js (issue #54, phase 6): the child process, the
 * RPC pipe, the WebSocket fan-out and the restart/idle bookkeeping. */
const agentSupervisor = agentSupervisorFactory({
  agentStatus: agentStatus,
  isWin: isWin,
  fs: fs,
  DEBUG_RPC,
  DEFAULT_MODEL,
  HOST,
  PI_AGENT_DIR,
  PI_COMMAND,
  PI_SETTINGS_FILE,
  PORT,
  SESSION_DIR,
  SETTINGS_FILE,
  WEBUI_DIR: __dirname,
  WORKSPACE_DIR,
  WebSocketServer,
  allowedHostNames,
  execSync,
  forgetLastSession,
  forgetLastSessionIf,
  hostOnly,
  hostSpawnDir,
  http,
  lanAddress,
  lastSessionSkipped: () => lastSessionSkipped,
  loadLastSession,
  path,
  proxyWss,
  rememberSessionName,
  saveLastSession,
  server,
  sessionProblem,
  sessionProblemNow,
  spawn,
  splitProxyPath,
  startWhisper,
  stopStartedInstances: instanceRoutes.stopAllStarted,
  stopWhisper,
  whisperUrl,
});
agentSetMode = agentSupervisor.setAgentMode;
settingsBroadcast = agentSupervisor.broadcast || null;
