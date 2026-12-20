/*
 * First-run web search: a local SearXNG the agent can use, and Camoucat for the
 * pages it reads (issue #218).
 *
 * The wizard installed pi-searxng and then left the user with "now set its URL
 * in Settings and get an instance running" - which is not search working, it is
 * a checklist. This route does the part the WebUI can do: find an instance that
 * is already answering, or start one from the official image with JSON enabled
 * (SearXNG refuses `format=json` unless it is in `search.formats`, which is the
 * exact reason a hand-started container looked broken) or, on a host without
 * Docker, install the same server into a private Python venv, write
 * ~/.pi/searxng.json the way pi-searxng reads it, and prove the endpoint answers
 * with a real query.
 *
 * Camoucat is a download (a patched Firefox), so it runs as a background job and
 * the page polls its status; nothing here blocks on it, and a missing uv/pip is
 * reported instead of guessed at.
 *
 * Everything external is overridable for tests: PI_DOCKER, PI_SEARXNG_IMAGE,
 * PI_SEARXNG_CONTAINER, PI_SEARXNG_PORT, PI_SEARXNG_URL, PI_SEARXNG_CONFIG,
 * PI_SEARXNG_NATIVE_DIR, PI_SEARXNG_SOURCE, PI_SEARXNG_SOURCE_ZIP, PI_SEARXNG_NO_DOWNLOAD,
 * PI_GIT, PI_UV, PI_UV_DOWNLOAD_URL, PI_UV_DOWNLOAD=0, PI_CAMOUCAT_CMD (PI_CAMOUFOX_CMD still accepted).
 */
import { spawn } from 'node:child_process';
import net from 'node:net';
import { randomBytes } from 'node:crypto';
import zlib from 'node:zlib';

const SEARXNG_PROBE = '/search?q=pi&format=json';

export default function websearchRoutes(deps?: any) {
  const {
    fs,
    os,
    path,
    jsonOut,
    writeJsonAtomic,
    execFile,
    PI_AGENT_DIR,
  } = deps;

  // pi-searxng reads ~/.pi/searxng.json; PI_SEARXNG_CONFIG only exists so a test
  // (or a scratch instance) can point somewhere else without touching it.
  const SEARXNG_CONFIG = process.env.PI_SEARXNG_CONFIG || path.join(os.homedir(), '.pi', 'searxng.json');
  const DOCKER = process.env.PI_DOCKER || 'docker';
  const IMAGE = process.env.PI_SEARXNG_IMAGE || 'searxng/searxng';
  const CONTAINER = process.env.PI_SEARXNG_CONTAINER || 'pi-searxng';
  // Host port for a local SearXNG. 8080 is the default for llama.cpp/Ollama
  // style local model servers, so use 8091 unless the operator overrides it.
  const DEFAULT_PORT = '8091';
  const PORT = String(process.env.PI_SEARXNG_PORT || DEFAULT_PORT);
  const CONFIG_DIR = path.join(PI_AGENT_DIR, 'searxng');
  const SETTINGS_FILE = path.join(CONFIG_DIR, 'settings.yml');
  // A Docker-less fallback: SearXNG is a Python app, so a private venv can run
  // the same server the official image runs. The venv/source stay under pi's
  // agent dir and are reused on the next start.
  const NATIVE_DIR = process.env.PI_SEARXNG_NATIVE_DIR || path.join(CONFIG_DIR, 'native');
  const NATIVE_SRC = path.join(NATIVE_DIR, 'searxng');
  const NATIVE_VENV = path.join(NATIVE_DIR, 'venv');
  const NATIVE_SOURCE_URL = process.env.PI_SEARXNG_SOURCE || 'https://github.com/searxng/searxng.git';
  const SOURCE_ZIP_URL = process.env.PI_SEARXNG_SOURCE_ZIP || 'https://github.com/searxng/searxng/archive/refs/heads/master.zip';
  const GIT = process.env.PI_GIT || 'git';
  const UV_OVERRIDE = process.env.PI_UV || '';
  const UV_DOWNLOAD_BASE = process.env.PI_UV_DOWNLOAD_URL || 'https://github.com/astral-sh/uv/releases/latest/download';
  let uvCmd = UV_OVERRIDE || 'uv';
  const nativeState: Record<string, any> = { child: null, url: '', log: [], installing: false };

  /* ── staging: where the tray button lives ─────────────────────────────────
   * Keep the wizard's real address out of the tests' generic reads: the file is
   * the same one pi-searxng reads, so a test can assert it byte-for-byte. */

  function readSearxngConfig() {
    try {
      const j = JSON.parse(fs.readFileSync(SEARXNG_CONFIG, 'utf8'));
      return j && typeof j === 'object' ? j : {};
    } catch { return {}; }
  }

  function savedUrl() {
    const c = readSearxngConfig();
    return typeof c.searxngUrl === 'string' ? c.searxngUrl : '';
  }

  function writeSearxngConfig(url?: any) {
    const cfg: Record<string, any> = {
      searxngUrl: String(url).replace(/\/$/, ''),
      timeoutMs: 30000,
      maxResults: 10,
    };
    writeJsonAtomic(SEARXNG_CONFIG, cfg);
    return cfg;
  }

  function run(cmd?: any, args?: any, timeoutMs: any = 120000) {
    return new Promise((resolve?: any) => {
      try {
        execFile(cmd, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 4 << 20 }, (err?: any, stdout?: any, stderr?: any) => {
          resolve({ ok: !err, out: String(stdout || ''), err: String(stderr || '') + (err && !stderr ? ' ' + err.message : '') });
        });
      } catch (e: any) {
        resolve({ ok: false, out: '', err: e.message });
      }
    });
  }

  /* ── bootstrapping external tools ──────────────────────────────────────
   * A fresh Windows install has no git, Docker, Python or uv. SearXNG and
   * Camoucat both need a Python environment, so the bridge can fetch uv's
   * standalone release into the agent dir, let uv fetch Python 3.12, and use
   * it for both. The source archive download removes the git dependency too.
   * Nothing assumes a particular provider/server implementation. */
  function toolsDir() {
    return path.join(NATIVE_DIR, 'tools');
  }

  function localUvPath() {
    return path.join(toolsDir(), process.platform === 'win32' ? 'uv.exe' : 'uv');
  }

  function uvForCheck() {
    if (UV_OVERRIDE) return UV_OVERRIDE;
    const local = localUvPath();
    return fs.existsSync(local) ? local : (uvCmd || 'uv');
  }

  function uvAssetName() {
    const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
    if (process.platform === 'win32') return `uv-${arch}-pc-windows-msvc.zip`;
    if (process.platform === 'darwin') return `uv-${arch}-apple-darwin.tar.gz`;
    return `uv-${arch}-unknown-linux-gnu.tar.gz`;
  }

  function findFiles(root?: any, re?: any, depth: any = 0, out: any[] = []) {
    if (!root || depth > 5) return out;
    let entries: any[] = [];
    try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return out; }
    for (const e of entries) {
      const p = path.join(root, e.name);
      if (e.isDirectory()) findFiles(p, re, depth + 1, out);
      else if (!re || re.test(e.name)) out.push(p);
    }
    return out;
  }

  /* Node-side ZIP extraction: PowerShell 5.1's Expand-Archive fails on long
   * paths in the SearXNG tree, and tar.exe reports spurious errors for some
   * entries even when it extracts them. zlib is built into Node and handles
   * stored/deflated entries with long Windows paths and no external tools. */
  function extractZip(archive?: any, dest?: any) : Promise<any> {
    return new Promise((resolve?: any) => {
      try {
        fs.mkdirSync(dest, { recursive: true });
        const buf = fs.readFileSync(archive);
        let eocd = -1;
        const stop = Math.max(0, buf.length - 65557);
        for (let i = buf.length - 22; i >= stop; i--) {
          if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
        }
        if (eocd < 0) return resolve({ ok: false, error: 'not a ZIP archive (no end of central directory)' });
        const count = buf.readUInt16LE(eocd + 10);
        const cdSize = buf.readUInt32LE(eocd + 12);
        const cdOff = buf.readUInt32LE(eocd + 16);
        if (count === 0xffff || cdOff === 0xfffffffe || cdSize === 0xffffffff) {
          return resolve({ ok: false, error: 'ZIP64 archives are not supported' });
        }
        if (cdOff + cdSize > buf.length) return resolve({ ok: false, error: 'ZIP central directory is truncated' });
        const root = path.resolve(dest);
        let off = cdOff;
        for (let i = 0; i < count; i++) {
          if (buf.readUInt32LE(off) !== 0x02014b50) return resolve({ ok: false, error: 'bad ZIP central directory' });
          const flags = buf.readUInt16LE(off + 8);
          const method = buf.readUInt16LE(off + 10);
          const compSize = buf.readUInt32LE(off + 20);
          const nameLen = buf.readUInt16LE(off + 28);
          const extraLen = buf.readUInt16LE(off + 30);
          const commentLen = buf.readUInt16LE(off + 32);
          const localOff = buf.readUInt32LE(off + 42);
          const rawName = buf.subarray(off + 46, off + 46 + nameLen);
          const name = rawName.toString((flags & 0x800) ? 'utf8' : 'latin1').replace(/\\/g, '/');
          off += 46 + nameLen + extraLen + commentLen;
          if (compSize === 0xffffffff || localOff === 0xffffffff) return resolve({ ok: false, error: 'ZIP64 entries are not supported' });
          if (!name || name.endsWith('/')) {
            if (name) {
              const dir = path.resolve(root, ...name.split('/').filter(Boolean));
              if (dir !== root && !dir.startsWith(root + path.sep)) return resolve({ ok: false, error: 'unexpected path in ZIP: ' + name });
              fs.mkdirSync(dir, { recursive: true });
            }
            continue;
          }
          const parts = name.split('/').filter((x?: any) => x && x !== '.');
          if (parts.some((x?: any) => x === '..') || /^[A-Za-z]:/.test(parts[0] || '')) {
            return resolve({ ok: false, error: 'unexpected path in ZIP: ' + name });
          }
          const target = path.resolve(root, ...parts);
          if (!target.startsWith(root + path.sep)) return resolve({ ok: false, error: 'unexpected path in ZIP: ' + name });
          if (buf.readUInt32LE(localOff) !== 0x04034b50) return resolve({ ok: false, error: 'bad ZIP local header for ' + name });
          const lNameLen = buf.readUInt16LE(localOff + 26);
          const lExtraLen = buf.readUInt16LE(localOff + 28);
          const dataStart = localOff + 30 + lNameLen + lExtraLen;
          if (dataStart + compSize > buf.length) return resolve({ ok: false, error: 'truncated ZIP entry ' + name });
          const raw = buf.subarray(dataStart, dataStart + compSize);
          let data: any;
          if (method === 0) data = raw;
          else if (method === 8) data = zlib.inflateRawSync(raw);
          else return resolve({ ok: false, error: `unsupported ZIP compression ${method} for ${name}` });
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.writeFileSync(target, data);
        }
        resolve({ ok: true });
      } catch (e: any) {
        resolve({ ok: false, error: e && e.message ? e.message : String(e) });
      }
    });
  }

  async function extractArchive(archive?: any, dest?: any) : Promise<any> {
    fs.mkdirSync(dest, { recursive: true });
    if (/\.zip$/i.test(String(archive))) return extractZip(archive, dest);
    const r: any = await run('tar', ['-xzf', archive, '-C', dest], 300000);
    return { ok: r.ok, error: r.ok ? '' : (r.err || 'tar failed').trim().slice(0, 300) };
  }

  async function downloadFile(url?: any, dest?: any) : Promise<any> {
    try {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      const res: any = await fetch(url, { signal: AbortSignal.timeout(600000) });
      if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
      const buf = Buffer.from(await res.arrayBuffer());
      const tmp = `${dest}.tmp`;
      fs.writeFileSync(tmp, buf);
      try { fs.rmSync(dest, { force: true }); } catch { /* missing */ }
      fs.renameSync(tmp, dest);
      return { ok: true, bytes: buf.length };
    } catch (e: any) {
      return { ok: false, error: e && e.message ? e.message : String(e) };
    }
  }

  async function ensureUv() : Promise<any> {
    if (UV_OVERRIDE) {
      const r: any = await run(UV_OVERRIDE, ['--version'], 15000);
      if (r.ok) { uvCmd = UV_OVERRIDE; return { ok: true, cmd: UV_OVERRIDE, version: versionLine(r) }; }
      return { ok: false, error: `PI_UV (${UV_OVERRIDE}) could not run: ${r.err.trim().slice(0, 200)}` };
    }
    const existing = uvForCheck();
    let r: any = await run(existing, ['--version'], 15000);
    if (r.ok) { uvCmd = existing; return { ok: true, cmd: existing, version: versionLine(r) }; }
    if (process.env.PI_UV_DOWNLOAD === '0') return { ok: false, error: 'uv is not installed' };
    const asset = uvAssetName();
    const base = UV_DOWNLOAD_BASE.replace(/\/+$/, '');
    const dir = toolsDir();
    const archive = path.join(dir, asset);
    nativeLog(`downloading uv (${asset})`);
    const dl: any = await downloadFile(`${base}/${asset}`, archive);
    if (!dl.ok) return { ok: false, error: `could not download uv: ${dl.error}` };
    const ex: any = await extractArchive(archive, dir);
    try { fs.rmSync(archive, { force: true }); } catch { /* gone */ }
    if (!ex.ok) return { ok: false, error: `could not unpack uv: ${ex.error}` };
    const found = findFiles(dir, process.platform === 'win32' ? /^uv\.exe$/i : /^uv$/)[0];
    if (!found) return { ok: false, error: 'the uv download did not contain the uv executable' };
    if (process.platform !== 'win32') { try { fs.chmodSync(found, 0o755); } catch { /* permissions */ } }
    r = await run(found, ['--version'], 20000);
    if (!r.ok) return { ok: false, error: `the downloaded uv did not start: ${r.err.trim().slice(0, 200)}` };
    uvCmd = found;
    addToPath(path.dirname(found));
    return { ok: true, cmd: found, version: versionLine(r) };
  }

  async function findSystemPython() : Promise<any> {
    for (const py of pythonCommands()) {
      const r: any = await run(py.cmd, [...py.args, '--version'], 3000);
      if (r.ok) return py;
    }
    return null;
  }

  /* Does this URL answer as a SearXNG with JSON output? That is the only shape
   * pi-searxng can use, so it is the only thing worth treating as "working". */
  async function probe(url?: any) : Promise<any> {
    try {
      const r: any = await fetch(`${url}${SEARXNG_PROBE}`, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(8000),
      });
      if (!r.ok) return { ok: false, error: `HTTP ${r.status}` };
      const d: any = await r.json();
      if (!Array.isArray(d.results)) return { ok: false, error: 'not a SearXNG JSON answer' };
      return { ok: true, results: d.results.length };
    } catch (e: any) {
      return { ok: false, error: e && e.message ? e.message : String(e) };
    }
  }

  function candidateUrls() {
    const list: any[] = [];
    const saved = savedUrl();
    if (saved) list.push(saved);
    const env = process.env.PI_SEARXNG_URL;
    if (env) list.push(env);
    for (const p of [PORT, '8091', '8090', '8088', '8888', '8081', '8092']) list.push(`http://127.0.0.1:${p}`);
    return [...new Set(list.map((u?: any) => u.replace(/\/$/, '')))];
  }

  async function detect() : Promise<any> {
    const tried: any[] = [];
    for (const url of candidateUrls()) {
      const test: any = await probe(url);
      tried.push({ url, ...test });
      if (test.ok) {
        writeSearxngConfig(url);
        return { ok: true, url, test, tried };
      }
    }
    return { ok: false, error: 'no SearXNG answered', tried };
  }

  /* The official image ships a settings.yml without `json` in search.formats,
   * so a plain `docker run` answers 403 to the one request pi makes. Mount ours
   * with JSON on and a generated secret (the image warns without one). */
  function writeSettingsFile(port: any = PORT, bindAddress: any = '0.0.0.0', contactPort: any = port) {
    fs.mkdirSync(CONFIG_DIR, { recursive: true });
    let secret = '';
    try { secret = fs.readFileSync(path.join(CONFIG_DIR, 'secret'), 'utf8').trim(); } catch { /* first run */ }
    if (secret.length < 32) {
      secret = randomBytes(32).toString('hex');
      fs.writeFileSync(path.join(CONFIG_DIR, 'secret'), secret, { mode: 0o600 });
    }
    const yml = [
      'use_default_settings: true',
      'general:',
      `  contact_url: "http://127.0.0.1:${contactPort}/"`,
      'server:',
      `  secret_key: "${secret}"`,
      '  limiter: false',
      '  image_proxy: false',
      `  bind_address: "${bindAddress}"`,
      `  port: ${Number(port) || DEFAULT_PORT}`,
      'search:',
      '  formats:',
      '    - html',
      '    - json',
      '',
    ].join('\n');
    fs.writeFileSync(SETTINGS_FILE, yml, { mode: 0o600 });
    try { fs.chmodSync(SETTINGS_FILE, 0o600); } catch { /* Windows */ }
    return SETTINGS_FILE;
  }

  async function dockerAvailable() : Promise<any> {
    const r: any = await run(DOCKER, ['info', '--format', '{{.ServerVersion}}'], 20000);
    return { ok: r.ok, version: r.ok ? r.out.trim() : '', error: r.ok ? '' : r.err.trim().slice(0, 300) };
  }

  async function containerState() : Promise<any> {
    const r: any = await run(DOCKER, ['inspect', '-f', '{{.State.Status}}', CONTAINER], 20000);
    return r.ok ? r.out.trim() : '';
  }

  async function ensureContainer() : Promise<any> {
    const docker: any = await dockerAvailable();
    if (!docker.ok) return { ok: false, error: `Docker is not answering: ${docker.error}`, docker };
    // The server listens on 8080 *inside* the container; PORT is the published
    // host port and must not become server.port, or the mapping points at a
    // port nothing listens on.
    writeSettingsFile(8080, '0.0.0.0', PORT);
    const state: any = await containerState();
    const mount = `${SETTINGS_FILE}:/etc/searxng/settings.yml:ro`;
    if (state) {
      if (state !== 'running') {
        const started: any = await run(DOCKER, ['start', CONTAINER], 60000);
        if (!started.ok) return { ok: false, error: `docker start ${CONTAINER}: ${started.err.trim()}`, docker };
      }
    } else {
      const created: any = await run(DOCKER, [
        'run', '-d', '--name', CONTAINER, '--restart', 'unless-stopped',
        '-p', `${PORT}:8080`, '-v', mount, IMAGE,
      ], 300000);
      if (!created.ok) return { ok: false, error: `docker run ${IMAGE}: ${created.err.trim()}`, docker };
    }
    return { ok: true, docker, container: CONTAINER, port: PORT };
  }

  /* ── Docker-less SearXNG ────────────────────────────────────────────────
   * SearXNG is a Python/Flask app. Installing it into a private venv is the
   * same software the container runs, without requiring Docker on the host.
   * This is deliberately a fallback: if a container or an existing instance
   * answers, use it and never touch the network. The first native install does
   * clone the source and download Python packages, so it can take a few
   * minutes; subsequent starts reuse the venv. */
  function nativeBin(name?: any) {
    const dir = path.join(NATIVE_VENV, process.platform === 'win32' ? 'Scripts' : 'bin');
    return path.join(dir, process.platform === 'win32' ? `${name}.exe` : name);
  }

  function nativeInstalled() {
    return fs.existsSync(nativeBin('searxng-run')) && fs.existsSync(nativeBin('python'));
  }

  function nativeLog(s?: any) {
    nativeState.log.push(String(s).slice(0, 300));
    if (nativeState.log.length > 40) nativeState.log.shift();
  }

  function localHost(name?: any) {
    return name === '127.0.0.1' || name === 'localhost' || name === '::1';
  }

  function savedLocalPort() {
    try {
      const u = new URL(savedUrl());
      if (localHost(u.hostname) && u.port) return Number(u.port);
    } catch { /* no saved URL */ }
    return 0;
  }

  function portFree(port?: any) {
    return new Promise((resolve?: any) => {
      const s = net.createServer();
      s.once('error', () => resolve(false));
      s.once('listening', () => s.close(() => resolve(true)));
      s.listen(port, '127.0.0.1');
    });
  }

  async function nativePort() : Promise<any> {
    const preferred = savedLocalPort() || Number(PORT) || Number(DEFAULT_PORT);
    const candidates: any[] = [...new Set([preferred, 8091, 8090, 8088, 8888, 8081, 8092])];
    for (const p of candidates) {
      if (p > 0 && await portFree(p)) return p;
    }
    return 0;
  }

  /* SearXNG's valkey module imports Python's Unix-only `pwd` module at import
   * time (and os.getuid in an error path), which makes the app fail to start
   * on Windows even though valkey is not enabled. Patch the downloaded source
   * in place; idempotent and safe on other platforms too. */
  function patchSearxngForWindows() {
    const file = path.join(NATIVE_SRC, 'searx', 'valkeydb.py');
    try {
      let text = fs.readFileSync(file, 'utf8');
      if (text.includes('\nimport pwd\n')) {
        text = text.replace('\nimport pwd\n', '\ntry:\n    import pwd\nexcept ImportError:  # Windows has no pwd module\n    pwd = None\n');
      }
      if (text.includes('        _pw = pwd.getpwuid(os.getuid())')) {
        text = text.replace(
          "        _pw = pwd.getpwuid(os.getuid())\n        logger.exception(\"[%s (%s)] can't connect valkey DB ...\", _pw.pw_name, _pw.pw_uid)",
          "        if pwd is None:\n            logger.exception(\"[%s] can't connect valkey DB ...\", os.environ.get('USERNAME') or 'unknown')\n        else:\n            _pw = pwd.getpwuid(os.getuid())\n            logger.exception(\"[%s (%s)] can't connect valkey DB ...\", _pw.pw_name, _pw.pw_uid)",
        );
      }
      fs.writeFileSync(file, text);
    } catch { /* source not present yet */ }
  }

  async function installNativeSearxng() : Promise<any> {
    if (nativeState.installing) return { ok: false, error: 'a SearXNG install is already running' };
    nativeState.installing = true;
    try {
      fs.mkdirSync(NATIVE_DIR, { recursive: true });
      nativeLog(`installing SearXNG into ${NATIVE_DIR}`);
      if (!fs.existsSync(path.join(NATIVE_SRC, 'searx', 'webapp.py'))) {
        // A half-finished clone must not make every retry fail with
        // "destination path already exists".
        if (fs.existsSync(NATIVE_SRC)) fs.rmSync(NATIVE_SRC, { recursive: true, force: true });
        nativeLog('fetching the SearXNG source');
        let got = false;
        let gitErr = '';
        const cloned: any = await run(GIT, ['clone', '--depth', '1', NATIVE_SOURCE_URL, NATIVE_SRC], 300000);
        if (cloned.ok) got = true;
        else gitErr = (cloned.err || 'git clone failed').trim().slice(0, 200);
        if (!got) {
          if (process.env.PI_SEARXNG_NO_DOWNLOAD === '1') {
            return { ok: false, error: `git clone failed: ${gitErr}` };
          }
          nativeLog('git unavailable; downloading the SearXNG source archive');
          const archive = path.join(NATIVE_DIR, 'searxng-source.zip');
          const dl: any = await downloadFile(SOURCE_ZIP_URL, archive);
          if (!dl.ok) return { ok: false, error: `git clone failed: ${gitErr}; source download failed: ${dl.error}` };
          const tmp = path.join(NATIVE_DIR, 'source-unpack');
          try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* gone */ }
          fs.mkdirSync(tmp, { recursive: true });
          const ex: any = await extractArchive(archive, tmp);
          try { fs.rmSync(archive, { force: true }); } catch { /* gone */ }
          if (!ex.ok) {
            try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* gone */ }
            return { ok: false, error: `could not unpack the SearXNG source: ${ex.error}` };
          }
          const root = fs.existsSync(path.join(tmp, 'searx', 'webapp.py'))
            ? tmp
            : fs.readdirSync(tmp, { withFileTypes: true })
              .filter((d?: any) => d.isDirectory())
              .map((d?: any) => path.join(tmp, d.name))
              .find((d?: any) => fs.existsSync(path.join(d, 'searx', 'webapp.py')));
          if (!root) {
            try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* gone */ }
            return { ok: false, error: 'the SearXNG source archive had no searx/webapp.py' };
          }
          try { fs.renameSync(root, NATIVE_SRC); }
          catch { fs.cpSync(root, NATIVE_SRC, { recursive: true }); }
          try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* gone */ }
          got = true;
        }
        if (got && !fs.existsSync(path.join(NATIVE_SRC, '.git'))) {
          // searx.version shells out to git when version_frozen.py is absent;
          // that raises FileNotFoundError on a machine without git. A downloaded
          // archive gets a frozen version module instead.
          const frozen = path.join(NATIVE_SRC, 'searx', 'version_frozen.py');
          const tag = new Date().toISOString().slice(0, 10).replace(/-/g, '.');
          fs.writeFileSync(frozen, [
            `VERSION_STRING = "${tag}"`,
            `VERSION_TAG = "${tag}"`,
            `DOCKER_TAG = "${tag.replace(/\\./g, '-')}"`,
            'GIT_URL = "https://github.com/searxng/searxng"',
            'GIT_BRANCH = "master"',
            '',
          ].join('\n'));
        }
      }
      patchSearxngForWindows();
      const requirements = path.join(NATIVE_SRC, 'requirements.txt');
      if (!fs.existsSync(requirements)) return { ok: false, error: `SearXNG source has no requirements.txt at ${NATIVE_SRC}` };

      const uv: any = await ensureUv();
      let python = nativeBin('python');
      if (uv.ok) {
        uvCmd = uv.cmd;
        if (!fs.existsSync(python)) {
          nativeLog('installing Python 3.12 for SearXNG with uv');
          const py: any = await run(uvCmd, ['python', 'install', '3.12'], 600000);
          if (!py.ok) nativeLog(`uv python install: ${py.err.trim().slice(0, 200)}`);
          try { fs.rmSync(NATIVE_VENV, { recursive: true, force: true }); } catch { /* gone */ }
          nativeLog('creating the Python environment with uv');
          const venv: any = await run(uvCmd, ['venv', '--python', '3.12', NATIVE_VENV], 300000);
          if (!venv.ok) return { ok: false, error: `uv venv failed: ${venv.err.trim().slice(0, 300)}` };
        }
        python = nativeBin('python');
        nativeLog('installing SearXNG dependencies (uv)');
        const deps: any = await run(uvCmd, ['pip', 'install', '--python', python, '-r', requirements], 900000);
        if (!deps.ok) return { ok: false, error: `SearXNG dependencies failed: ${deps.err.trim().slice(0, 300)}` };
        const setup: any = await run(uvCmd, ['pip', 'install', '--python', python, 'setuptools', 'wheel'], 180000);
        if (!setup.ok) return { ok: false, error: `setuptools/wheel failed: ${setup.err.trim().slice(0, 300)}` };
        nativeLog('installing the SearXNG package');
        const pkg: any = await run(uvCmd, ['pip', 'install', '--python', python, '--no-build-isolation', '-e', NATIVE_SRC], 300000);
        if (!pkg.ok) return { ok: false, error: `SearXNG package install failed: ${pkg.err.trim().slice(0, 300)}` };
      } else {
        const py = await findSystemPython();
        if (!py) return { ok: false, error: `uv is not installed and no Python launcher was found (${uv.error || 'unknown error'})` };
        if (!fs.existsSync(nativeBin('python'))) {
          nativeLog(`creating the Python environment with ${py.cmd}`);
          const venv: any = await run(py.cmd, [...py.args, '-m', 'venv', NATIVE_VENV], 180000);
          if (!venv.ok) return { ok: false, error: `python venv failed: ${venv.err.trim().slice(0, 300)}` };
        }
        python = nativeBin('python');
        nativeLog('installing SearXNG dependencies (pip)');
        const deps: any = await run(python, ['-m', 'pip', 'install', '-r', requirements], 900000);
        if (!deps.ok) return { ok: false, error: `SearXNG dependencies failed: ${deps.err.trim().slice(0, 300)}` };
        const setup: any = await run(python, ['-m', 'pip', 'install', 'setuptools', 'wheel'], 180000);
        if (!setup.ok) return { ok: false, error: `setuptools/wheel failed: ${setup.err.trim().slice(0, 300)}` };
        nativeLog('installing the SearXNG package');
        const pkg: any = await run(python, ['-m', 'pip', 'install', '--no-build-isolation', '-e', NATIVE_SRC], 300000);
        if (!pkg.ok) return { ok: false, error: `SearXNG package install failed: ${pkg.err.trim().slice(0, 300)}` };
      }
      if (!nativeInstalled()) return { ok: false, error: 'SearXNG installed, but its launcher is missing' };
      nativeLog('SearXNG installed');
      return { ok: true };
    } finally {
      nativeState.installing = false;
    }
  }

  async function ensureNativeSearxng() : Promise<any> {
    if (fs.existsSync(path.join(NATIVE_SRC, 'searx', 'valkeydb.py'))) patchSearxngForWindows();
    const saved = savedUrl();
    if (saved) {
      const found: any = await probe(saved);
      if (found.ok) return { ok: true, url: saved, test: found, reused: true, native: true };
    }
    if (!nativeInstalled()) {
      const installed: any = await installNativeSearxng();
      if (!installed.ok) return installed;
    }
    if (nativeState.child && nativeState.child.exitCode === null && nativeState.url) {
      const running: any = await probe(nativeState.url);
      if (running.ok) return { ok: true, url: nativeState.url, test: running, reused: true, native: true };
    }
    const port: any = await nativePort();
    if (!port) return { ok: false, error: 'no free port for the local SearXNG' };
    const url = `http://127.0.0.1:${port}`;
    // Stop only the child this bridge started; an instance someone else runs is
    // detected above and never touched.
    try { if (nativeState.child) nativeState.child.kill(); } catch { /* already gone */ }
    writeSettingsFile(port, '127.0.0.1');
    nativeLog(`starting SearXNG on ${url}`);
    const child = spawn(nativeBin('searxng-run'), [], {
      cwd: NATIVE_SRC,
      env: Object.assign({}, process.env, { SEARXNG_SETTINGS_PATH: SETTINGS_FILE }),
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    nativeState.child = child;
    nativeState.url = url;
    child.stderr.on('data', (c?: any) => {
      const text = String(c || '').trim();
      if (text) nativeLog(text);
    });
    child.on('exit', () => {
      if (nativeState.child === child) nativeState.child = null;
    });
    const test: any = await waitForSearxng(url, 60000);
    if (!test.ok) {
      try { child.kill(); } catch { /* gone */ }
      return {
        ok: false,
        error: `the local SearXNG did not answer on ${url} (${test.error})${nativeState.log.length ? `. Last log: ${nativeState.log[nativeState.log.length - 1]}` : ''}`,
      };
    }
    writeSearxngConfig(url);
    return { ok: true, url, test, started: true, native: true };
  }

  async function waitForSearxng(url?: any, timeoutMs: any = 90000) : Promise<any> {
    const deadline = Date.now() + timeoutMs;
    let last: any = null;
    while (Date.now() < deadline) {
      last = await probe(url);
      if (last.ok) return last;
      await new Promise((r?: any) => setTimeout(r, 1500));
    }
    return last || { ok: false, error: 'timed out' };
  }

  async function ensureSearxng(action?: any) : Promise<any> {
    if (action === 'detect') return detect();
    // `start`: reuse anything already answering, otherwise bring up the container
    // and wait for it - the first start pulls the image and initialises the DB.
    const found: any = await detect();
    if (found.ok) return found;
    const up: any = await ensureContainer();
    if (up.ok) {
      const url = `http://127.0.0.1:${PORT}`;
      const test: any = await waitForSearxng(url);
      if (test.ok) {
        try { writeSearxngConfig(url); }
        catch (e: any) { return { ok: false, error: `could not save the SearXNG URL: ${e.message}` }; }
        return { ok: true, url, test, started: true, tried: found.tried };
      }
      // Docker was there but the container did not answer. A private Python
      // install is still worth trying rather than leaving the user with a
      // half-started container and no search.
      const dockerError = `the ${CONTAINER} container did not answer on ${url} (${test.error}). Its log: ${((await run(DOCKER, ['logs', '--tail', '20', CONTAINER], 30000)) as any).out.slice(-800)}`;
      const native: any = await ensureNativeSearxng();
      if (native.ok) return { ...native, docker: up.docker, tried: found.tried };
      return { ok: false, error: `${dockerError} ${native.error || ''}`.trim(), docker: up.docker, tried: found.tried };
    }
    const native: any = await ensureNativeSearxng();
    if (native.ok) return { ...native, docker: up.docker, tried: found.tried };
    return {
      ok: false,
      error: `Docker: ${up.error}. A local SearXNG install also failed: ${native.error || 'unknown error'}`,
      docker: up.docker,
      tried: found.tried,
    };
  }

  /* ── Camoucat ─────────────────────────────────────────────────────────────
   * A browser download, not a config line: run it in the background and let the
   * page poll. `uv` is preferred (it keeps the tool out of the system Python);
   * pip is the fallback; neither is a clear message, not a silent failure. */
  const CAMOUCAT = process.env.PI_CAMOUCAT_CMD || process.env.PI_CAMOUFOX_CMD || 'camoucat';
  const camoucatJob: Record<string, any> = { running: false, ok: null, version: null, log: [], startedAt: 0, finishedAt: 0 };

  /* Python is the fallback when uv is absent, and on Linux it is usually
   * `python3` - `python` was removed from several distributions years ago.
   * `py -3` is the Windows launcher. */
  function pythonCommands() {
    const out: any[] = [];
    if (process.env.PI_PYTHON) out.push({ cmd: process.env.PI_PYTHON, args: [] });
    out.push({ cmd: 'python3', args: [] }, { cmd: 'python', args: [] });
    if (process.platform === 'win32') out.push({ cmd: 'py', args: ['-3'] });
    return out;
  }

  function versionLine(r?: any) {
    return String(r.out || r.err || '').trim().split('\n')[0];
  }

  async function pythonCamoucat() : Promise<any> {
    for (const py of pythonCommands()) {
      const r: any = await run(py.cmd, [...py.args, '-m', 'camoucat', '--version'], 4000);
      if (r.ok) return { available: true, version: versionLine(r), via: `${py.cmd} -m camoucat`, python: py };
    }
    return null;
  }

  function addToPath(dir?: any) {
    if (!dir) return;
    const parts = String(process.env.PATH || '').split(path.delimiter);
    if (!parts.includes(dir)) process.env.PATH = `${dir}${path.delimiter}${process.env.PATH || ''}`;
  }

  /* uv installs console tools (camoucat) into ~/.local/bin. Put that on the
   * bridge's PATH up front so the pi agent child - which runs pi-searxng and
   * invokes Camoucat - finds it after a restart too, not only right after the
   * background install call. */
  addToPath(path.join(os.homedir(), '.local', 'bin'));

  async function uvToolVersion(name?: any) : Promise<any> {
    try {
      const l: any = await run(uvForCheck(), ['tool', 'list'], 5000);
      const re = new RegExp(`(?:^|\\s)${name}\\s+v?([^\\s]+)`, 'i');
      const m = l.ok ? re.exec(l.out) : null;
      return m ? m[1] : null;
    } catch { return null; }
  }

  async function camoucatAvailable() : Promise<any> {
    /* Camoucat 0.5.x has no --version option; `--help` is the reliable probe.
     * Older/other builds may still answer --version, so try both. */
    let r: any = await run(CAMOUCAT, ['--version'], 5000);
    if (r.ok) return { available: true, version: versionLine(r), via: CAMOUCAT };
    r = await run(CAMOUCAT, ['--help'], 5000);
    if (r.ok) return { available: true, version: await uvToolVersion('camoucat'), via: CAMOUCAT };
    // A uv tool install lives in ~/.local/bin; a shell launched from a desktop
    // icon may not have that on PATH yet.
    const shim = path.join(os.homedir(), '.local', 'bin', process.platform === 'win32' ? 'camoucat.exe' : 'camoucat');
    if (CAMOUCAT === 'camoucat' && fs.existsSync(shim)) {
      let s: any = await run(shim, ['--version'], 5000);
      if (s.ok) return { available: true, version: versionLine(s), via: shim };
      s = await run(shim, ['--help'], 5000);
      if (s.ok) return { available: true, version: await uvToolVersion('camoucat'), via: shim };
    }
    // uv tool install: ask uv's own environment instead of assuming its shim
    // directory is on the bridge's PATH. Use the bootstrapped uv if present.
    const uv = uvForCheck();
    const list: any = await run(uv, ['tool', 'list'], 5000);
    if (list.ok && /(^|\s)camoucat\b/i.test(list.out)) {
      const m = /(?:^|\s)camoucat\s+v?([^\s]+)/i.exec(list.out);
      const listed = m ? m[1] : null;
      let v: any = await run(uv, ['tool', 'run', 'camoucat', '--version'], 8000);
      if (v.ok) return { available: true, version: versionLine(v) || listed, via: 'uv tool run camoucat' };
      v = await run(uv, ['tool', 'run', 'camoucat', '--help'], 8000);
      if (v.ok) return { available: true, version: listed || null, via: 'uv tool run camoucat' };
    }
    // pip install --user: the module is importable even when the console script
    // is not on PATH.
    const py: any = await pythonCamoucat();
    if (py) return py;
    return { available: false, version: null };
  }

  async function installCamoucat() : Promise<any> {
    if (camoucatJob.running) return camoucatJob;
    camoucatJob.running = true;
    camoucatJob.ok = null;
    camoucatJob.version = null;
    camoucatJob.log = [];
    camoucatJob.startedAt = Date.now();
    camoucatJob.finishedAt = 0;
    const log = (s?: any) => {
      camoucatJob.log.push(String(s).slice(0, 300));
      if (camoucatJob.log.length > 40) camoucatJob.log.shift();
    };
    (async () => {
      const have: any = await camoucatAvailable();
      if (have.available) {
        camoucatJob.version = have.version || null;
        camoucatJob.available = true;
        camoucatJob.via = have.via || null;
        log(`already installed: ${have.version || 'camoucat'}`);
        camoucatJob.ok = true;
        return;
      }
      const uv: any = await ensureUv();
      let fetched: any = null;
      if (uv.ok) {
        uvCmd = uv.cmd;
        log('installing Camoucat with uv (uv tool install camoucat)');
        const inst: any = await run(uvCmd, ['tool', 'install', '--python', '3.12', '--force', 'camoucat'], 900000);
        log(inst.ok ? 'uv install finished' : `uv install failed: ${inst.err.trim().slice(0, 200)}`);
        if (!inst.ok) { camoucatJob.ok = false; return; }
        const bin: any = await run(uvCmd, ['tool', 'dir', '--bin'], 15000);
        if (bin.ok) addToPath(bin.out.trim());
        log('fetching the Camoucat browser (uv tool run camoucat fetch)');
        fetched = await run(uvCmd, ['tool', 'run', 'camoucat', 'fetch'], 900000);
      } else {
        const py: any = await pythonCamoucat();
        const chosen = py ? py.python : await findSystemPython();
        if (!chosen) {
          log(`uv is not installed and no Python launcher was found (${uv.error || 'unknown error'})`);
          camoucatJob.ok = false;
          return;
        }
        log(`uv not found, installing with ${chosen.cmd} -m pip install --user camoucat`);
        const inst: any = await run(chosen.cmd, [...chosen.args, '-m', 'pip', 'install', '--user', 'camoucat'], 900000);
        log(inst.ok ? 'pip install finished' : `pip install failed: ${inst.err.trim().slice(0, 200)}`);
        if (!inst.ok) { camoucatJob.ok = false; return; }
        log('fetching the Camoucat browser (python -m camoucat fetch)');
        fetched = await run(chosen.cmd, [...chosen.args, '-m', 'camoucat', 'fetch'], 900000);
      }
      log(fetched && fetched.ok ? 'browser downloaded' : `fetch failed: ${(fetched && fetched.err || '').trim().slice(0, 200)}`);
      const after: any = await camoucatAvailable();
      camoucatJob.version = after.version || null;
      camoucatJob.available = !!after.available;
      camoucatJob.via = after.via || null;
      if (after.available) log(`installed: ${after.version || 'camoucat'}`);
      // The download and the fetch both succeeded even if the command is not on
      // this process's PATH yet; the next status check will find the uv shim.
      camoucatJob.ok = !!(fetched && fetched.ok) || after.available;
    })().catch((e?: any) => { camoucatJob.ok = false; camoucatJob.log.push(String(e && e.message || e).slice(0, 200)); })
      .finally(() => { camoucatJob.running = false; camoucatJob.finishedAt = Date.now(); });
    return camoucatJob;
  }

  async function camoucatState() : Promise<any> {
    if (camoucatJob.running) return { ...camoucatJob, installing: true };
    if (camoucatJob.finishedAt && camoucatJob.available === true) return { ...camoucatJob };
    return { ...camoucatJob, ...(await camoucatAvailable()) };
  }

  /* ── the route ──────────────────────────────────────────────────────────*/

  function status() {
    return {
      ok: true,
      configFile: SEARXNG_CONFIG,
      savedUrl: savedUrl(),
      docker: { command: DOCKER, image: IMAGE, container: CONTAINER, port: PORT },
      native: {
        installed: nativeInstalled(),
        running: !!(nativeState.child && nativeState.child.exitCode === null),
        url: nativeState.url || null,
        installing: nativeState.installing,
        log: nativeState.log.slice(-5),
      },
      camoucat: { ...camoucatJob },
    };
  }

  async function handlePost(req?: any, res?: any) : Promise<any> {
    let body = '';
    req.on('data', (c?: any) => { body += c; if (body.length > 1 << 20) req.destroy(); });
    req.on('end', async () => {
      let j: any = null;
      try { j = JSON.parse(body || '{}'); } catch { j = null; }
      const action = j && typeof j.action === 'string' ? j.action : 'start';
      if (!['detect', 'start', 'url'].includes(action)) {
        jsonOut(res, 400, { ok: false, error: 'action must be detect, start or url' });
        return;
      }
      /* Camoucat is independent of SearXNG: check/start its install alongside
       * the SearXNG work so a slow/failed SearXNG install never leaves it
       * uninstalled, but an already-installed copy is reported as ready rather
       * than briefly "installing". */
      let camCheck: any = null;
      if (j && j.camoucat === true && !camoucatJob.running) {
        camCheck = camoucatAvailable().catch(() => ({ available: false, version: null }));
      }
      let result: any;
      if (action === 'url') {
        let url: any;
        try { url = new URL(String((j && j.url) || '').trim()); } catch { url = null; }
        if (!url || !/^https?:$/.test(url.protocol)) {
          jsonOut(res, 400, { ok: false, error: 'url must be an http(s) URL' });
          return;
        }
        url.hash = ''; url.search = '';
        const clean = url.toString().replace(/\/$/, '');
        const test: any = await probe(clean);
        if (!test.ok) { jsonOut(res, 200, { ok: false, url: clean, test, error: `no JSON answer from ${clean}: ${test.error}` }); return; }
        try { writeSearxngConfig(clean); }
        catch (e: any) { jsonOut(res, 500, { ok: false, error: `could not save the SearXNG URL: ${e.message}` }); return; }
        result = { ok: true, url: clean, test };
      } else {
        try { result = await ensureSearxng(action); }
        catch (e: any) { jsonOut(res, 500, { ok: false, error: `could not start search: ${e.message}` }); return; }
      }
      if (camCheck) {
        const have: any = await camCheck;
        if (!have.available && !camoucatJob.running) installCamoucat();
      }
      jsonOut(res, 200, { ...result, camoucat: await camoucatState(), configFile: SEARXNG_CONFIG });
    });
  }

  /* If the bridge restarts while a native SearXNG is installed, bring it back
   * without waiting for the user to open Setup again. The probe above is still
   * the authority: an instance already answering is left alone. */
  setTimeout(() => {
    try {
      const saved = savedUrl();
      if (!saved || !nativeInstalled()) return;
      const u = new URL(saved);
      if (localHost(u.hostname)) ensureNativeSearxng().catch(() => {});
    } catch { /* no saved URL or no native install */ }
  }, 1500).unref?.();

  process.once('exit', () => {
    try { if (nativeState.child) nativeState.child.kill(); } catch { /* gone */ }
  });

  return {
    match(req?: any) {
      return req.url.startsWith('/api/websearch-setup');
    },
    async handle(req?: any, res?: any) {
      const only = req.url.split('?')[0];
      if (req.method === 'POST' && only === '/api/websearch-setup') { await handlePost(req, res); return; }
      if (req.method === 'GET' && only === '/api/websearch-setup') {
        const docker: any = await dockerAvailable();
        const camoucat: any = await camoucatState();
        jsonOut(res, 200, { ...status(), docker: { ...status().docker, available: docker.ok, error: docker.error }, camoucat });
        return;
      }
      jsonOut(res, 405, { ok: false, error: 'use GET or POST' });
    },
  };
};
