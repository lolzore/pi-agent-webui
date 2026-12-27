/*
 * Issue #295/#298: the released executable is the whole WebUI, not a launcher
 * that needs a checkout.
 *
 * The test copies the built binary to an empty folder, runs it with a scratch
 * runtime and a mock agent, and checks that it writes its own bridge + web assets
 * there and serves the page. No bridge/, web/ or node_modules may exist next to
 * it.
 *
 * Skips (exit 77) when bin/pi-webui-linux was not built, so the matrix can run without
 * the cross toolchain.
 *
 * Usage: node test-embedded-launcher.js
 */
'use strict';
const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const exeName = process.platform === 'win32' ? 'pi-webui-windows.exe' : 'pi-webui-linux';
const built = process.env.PI_WEBUI_EMBED_BIN || path.join(ROOT, 'bin', exeName);
if (!fs.existsSync(built)) {
  console.log('  SKIP (bin/' + exeName + ' not built; run npm run build:webui-launcher)');
  process.exit(77);
}
/* The old launcher was ~6 KB and needed a checkout; the embedded WebUI is
 * hundreds of KB because it contains web/dist. Refuse to test the former. */
if (fs.statSync(built).size < 200 * 1024) {
  console.log('  SKIP (bin/' + exeName + ' is the old checkout launcher; rebuild it)');
  process.exit(77);
}

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-embedded-'));
const app = path.join(scratch, 'app');
const rt = path.join(scratch, 'runtime');
const ws = path.join(scratch, 'workspace');
fs.mkdirSync(app, { recursive: true });
for (const d of ['sessions', 'agent']) fs.mkdirSync(path.join(ws, d), { recursive: true });
const exe = path.join(app, exeName);
fs.copyFileSync(built, exe);
if (process.platform !== 'win32') fs.chmodSync(exe, 0o755);
const port = 26200 + (process.pid % 300);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let child = null;
/* The bridge is a child of the executable, and on Windows TerminateProcess on
 * the launcher alone leaves it running (and holds the console/port). Kill the
 * whole tree; on POSIX the launcher is its own process group. */
const cleanup = () => {
  if (child && child.pid) {
    if (process.platform === 'win32') {
      try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* gone */ }
    } else {
      try { process.kill(-child.pid, 'SIGTERM'); } catch { try { child.kill('SIGKILL'); } catch { /* gone */ } }
    }
  }
  try { fs.rmSync(scratch, { recursive: true, force: true }); } catch { /* gone */ }
};
process.on('exit', cleanup);
const get = (p) => new Promise((res, rej) => {
  const req = http.get({ host: '127.0.0.1', port, path: p, timeout: 4000 }, (r) => {
    let b = ''; r.setEncoding('utf8'); r.on('data', (c) => { b += c; });
    r.on('end', () => { try { res(JSON.parse(b)); } catch { res(b); } });
  });
  req.on('timeout', () => req.destroy(new Error('timeout')));
  req.on('error', rej);
});
const post = (p, body, type) => new Promise((res, rej) => {
  const req = http.request({ host: '127.0.0.1', port, path: p, method: 'POST', timeout: 4000,
    headers: { 'Content-Type': type || 'application/octet-stream', 'Content-Length': Buffer.byteLength(body) } }, (r) => {
    let b = ''; r.setEncoding('utf8'); r.on('data', (c) => { b += c; });
    r.on('end', () => { try { res(JSON.parse(b)); } catch { res(b); } });
  });
  req.on('timeout', () => req.destroy(new Error('timeout')));
  req.on('error', rej);
  req.end(body);
});

(async () => {
  child = spawn(exe, [], {
    cwd: app,
    detached: process.platform !== 'win32',
    env: Object.assign({}, process.env, {
      PORT: String(port),
      PI_WEBUI_NO_BROWSER: '1',
      PI_WEBUI_RUNTIME_DIR: rt,
      WORKSPACE_DIR: ws,
      PI_CODING_AGENT_SESSION_DIR: path.join(ws, 'sessions'),
      PI_SESSION_DIR: path.join(ws, 'sessions'),
      PI_CODING_AGENT_DIR: path.join(ws, 'agent'),
      PI_AGENT_DIR: path.join(ws, 'agent'),
      PI_LLAMA_SCAN: 'off',
      PI_COMMAND: `node "${path.join(ROOT, 'bridge', 'mock_agent.js')}"`,
    }),
    // No pipes: a bridge left behind by a failed kill must not keep the test's
    // event loop (and the 30-minute tool call) alive through an open handle.
    stdio: ['ignore', 'ignore', 'ignore'],
  });

  let up = false;
  for (let i = 0; i < 120; i++) {
    try { const d = await get('/api/health'); if (d && d.ok) { up = true; break; } } catch { /* not up */ }
    if (child.exitCode != null) break;
    await sleep(100);
  }
  if (!up) throw new Error('the embedded WebUI never answered on :' + port + '\n' + err.slice(-800));

  const page = await get('/');
  if (typeof page !== 'string' || !/<html/i.test(page)) throw new Error('the page was not served');
  const assets = /(?:app|style)-[a-f0-9]+\.(?:js|css)/g;
  const hits = [...new Set(String(page).match(assets) || [])];
  if (!hits.length) throw new Error('the served page references no hashed assets: ' + String(page).slice(0, 200));

  for (const f of ['bridge/server.cjs', 'web/dist/index.html', '.pi-webui-build']) {
    if (!fs.existsSync(path.join(rt, f))) throw new Error('the executable did not extract ' + f);
  }
  for (const hit of hits) {
    if (!fs.existsSync(path.join(rt, 'web', 'dist', hit))) throw new Error('a page asset was not extracted: ' + hit);
  }
  if (fs.existsSync(path.join(app, 'bridge')) || fs.existsSync(path.join(app, 'web'))) {
    throw new Error('the executable wrote the WebUI next to itself instead of the runtime cache');
  }

  /* Uploads and the WebUI's own settings must live in the runtime too, not in
   * the agent workspace or the pi agent dir. */
  await post('/api/upload-raw?name=probe.txt', 'embedded upload');
  const uploads = path.join(rt, 'uploads');
  const uploaded = fs.existsSync(uploads) ? fs.readdirSync(uploads).filter((n) => !n.startsWith('.')) : [];
  if (!uploaded.length) throw new Error('an upload did not land in <runtime>/uploads');
  await post('/api/ui-settings', JSON.stringify({ agentName: 'embedded-probe' }), 'application/json');
  if (!fs.existsSync(path.join(rt, 'webui-settings.json'))) {
    throw new Error('the WebUI settings did not land in <runtime>/webui-settings.json');
  }
  if (fs.existsSync(path.join(ws, 'uploads')) || fs.existsSync(path.join(ws, 'webui-settings.json'))) {
    throw new Error('uploads/settings were written to WORKSPACE_DIR instead of the runtime');
  }

  console.log(`  PASS #295/#298 one executable extracts and serves the whole WebUI (${(fs.statSync(built).size / 1024).toFixed(0)} KiB)`);
  cleanup();
  process.exit(0);
})().catch((e) => { cleanup(); console.error('FAIL: ' + (e.stack || e)); process.exit(1); });
