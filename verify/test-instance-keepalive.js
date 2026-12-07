/*
 * Issue #286: switching to another instance and running an agent there must not
 * stop the agent on the main instance.
 *
 * Two real bridges are started, each with its own mock agent. The main bridge
 * has a deliberately short idle-kill window (400 ms). The page starts a long
 * turn on main, switches to the second instance, starts a turn there, waits past
 * main's idle window, and checks through /api/health that main is still busy.
 *
 * Usage: node test-instance-keepalive.js <browserPath>
 */
'use strict';
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const browser = process.argv[2];
const fail = (m) => { console.error('FAIL: ' + m); process.exit(1); };
if (!browser || !fs.existsSync(browser)) { console.error('no browser at ' + browser); process.exit(2); }

const ROOT = path.resolve(__dirname, '..');
const MAIN_PORT = 22600 + (process.pid % 300);
const SECOND_PORT = MAIN_PORT + 1;
const DBG_PORT = 9800 + (process.pid % 150);
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-keepalive-'));
const mainDirs = { agent: path.join(scratch, 'main-agent'), home: path.join(scratch, 'main-home'), sessions: path.join(scratch, 'main-sessions'), workspace: path.join(scratch, 'main-workspace') };
const secondDirs = { agent: path.join(scratch, 'second-agent'), home: path.join(scratch, 'second-home'), sessions: path.join(scratch, 'second-sessions'), workspace: path.join(scratch, 'second-workspace') };
for (const d of Object.values(mainDirs).concat(Object.values(secondDirs))) fs.mkdirSync(d, { recursive: true });
const mainSettings = path.join(scratch, 'main-webui.json');
const secondSettings = path.join(scratch, 'second-webui.json');
fs.writeFileSync(mainSettings, JSON.stringify({
  onboarded: true,
  instances: [{ id: 'second', name: 'Second', url: `http://127.0.0.1:${SECOND_PORT}` }],
}, null, 2));
fs.writeFileSync(secondSettings, JSON.stringify({ onboarded: true }, null, 2));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const bridges = [];
function startBridge(port, dirs, settings, idleMs) {
  const child = spawn(process.execPath, [path.join(ROOT, 'bridge', 'server.js')], {
    cwd: ROOT,
    env: Object.assign({}, process.env, {
      HOME: dirs.home,
      PI_AGENT_DIR: dirs.agent,
      PI_CODING_AGENT_DIR: dirs.agent,
      PI_CODING_AGENT_SESSION_DIR: dirs.sessions,
      PI_SESSION_DIR: dirs.sessions,
      WORKSPACE_DIR: dirs.workspace,
      PI_WEBUI_SETTINGS: settings,
      PI_WEBUI_LAST_SESSION: path.join(dirs.agent, 'last.json'),
      PI_COMMAND: `${process.execPath} ${path.join(ROOT, 'bridge', 'mock_agent.js')}`,
      PI_LLAMA_SCAN: 'off',
      PI_WEBUI_TEST_BUILD: '1',
      PI_WEBUI_IDLE_KILL_MS: String(idleMs),
      PORT: String(port),
    }),
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let err = '';
  child.stderr.on('data', (c) => { err += c; });
  bridges.push(child);
  return { child, err: () => err };
}
const cleanup = () => {
  for (const b of bridges) { try { b.kill('SIGKILL'); } catch { /* gone */ } }
  try { fs.rmSync(scratch, { recursive: true, force: true }); } catch { /* gone */ }
  try { fs.rmSync(userDir, { recursive: true, force: true }); } catch { /* gone */ }
};
let userDir = null;
process.on('exit', cleanup);

const getJson = (port, p) => new Promise((res, rej) => {
  const req = http.get({ host: '127.0.0.1', port, path: p, timeout: 4000 }, (r) => {
    let b = ''; r.setEncoding('utf8'); r.on('data', (c) => { b += c; });
    r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } });
  });
  req.on('timeout', () => req.destroy(new Error('timeout')));
  req.on('error', rej);
});
async function waitHealth(port, timeoutMs = 15000) {
  const t0 = Date.now();
  for (;;) {
    try { const d = await getJson(port, '/api/health'); if (d && d.ok) return d; } catch { /* not up */ }
    if (Date.now() - t0 > timeoutMs) throw new Error(`bridge ${port} did not come up`);
    await sleep(100);
  }
}
async function waitBusy(port, want, timeoutMs = 8000) {
  const t0 = Date.now();
  for (;;) {
    const d = await getJson(port, '/api/health');
    if (!!d.busy === want) return d;
    if (Date.now() - t0 > timeoutMs) throw new Error(`bridge ${port} busy never became ${want} (last: ${JSON.stringify(d)})`);
    await sleep(100);
  }
}

(async () => {
  const main = startBridge(MAIN_PORT, mainDirs, mainSettings, 400);
  const second = startBridge(SECOND_PORT, secondDirs, secondSettings, 25000);
  await waitHealth(MAIN_PORT);
  await waitHealth(SECOND_PORT);

  userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-keepalive-browser-'));
  const chrome = spawn(browser, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--disable-extensions', '--remote-debugging-port=' + DBG_PORT, '--user-data-dir=' + userDir,
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  let browserErr = '';
  chrome.stderr.on('data', (c) => { browserErr += c; });
  const cleanBrowser = () => { try { chrome.kill(); } catch { /* gone */ } };
  process.on('exit', cleanBrowser);

  let ver = null;
  for (let i = 0; i < 100; i++) {
    try {
      ver = await new Promise((res, rej) => {
        http.get({ host: '127.0.0.1', port: DBG_PORT, path: '/json/version' }, (r) => {
          let b = ''; r.setEncoding('utf8'); r.on('data', (c) => { b += c; });
          r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } });
        }).on('error', rej);
      });
      break;
    } catch { await sleep(150); }
  }
  if (!ver) fail('browser never came up\n' + browserErr.slice(-400));

  const WS = require('./ws-min.js');
  const pages = await new Promise((res, rej) => {
    http.get({ host: '127.0.0.1', port: DBG_PORT, path: '/json/list' }, (r) => {
      let b = ''; r.setEncoding('utf8'); r.on('data', (c) => { b += c; });
      r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } });
    }).on('error', rej);
  });
  const page = pages.find((t) => t.type === 'page');
  const ws = new WS(page.webSocketDebuggerUrl);
  await ws.open();
  let id = 0; const pending = new Map();
  ws.onmessage = (raw) => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  };
  const send = (method, params) => new Promise((res) => { const n = ++id; pending.set(n, res); ws.send(JSON.stringify({ id: n, method, params: params || {} })); });
  const evalJs = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.result && r.result.exceptionDetails) throw new Error((r.result.exceptionDetails.exception || {}).description || 'eval threw');
    return r.result && r.result.result ? r.result.result.value : undefined;
  };
  const waitFor = async (expr, ms, what) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) { if (await evalJs(expr)) return; await sleep(120); }
    fail(what);
  };

  await send('Runtime.enable'); await send('Page.enable');
  await send('Page.navigate', { url: `http://127.0.0.1:${MAIN_PORT}/` });
  await waitFor("typeof enterRemoteMode === 'function' && typeof sendPrompt === 'function' ? 1 : 0", 20000, 'the page never loaded');
  await evalJs("document.querySelectorAll('dialog[open]').forEach((d) => { try { d.close(); } catch {} }); true");

  // Start a main turn long enough to outlive the 400 ms idle window.
  await evalJs("sendPrompt('keep running '.repeat(240)); true");
  await waitBusy(MAIN_PORT, true, 6000);
  console.log('  main agent is busy before the switch');

  // Switch through the real instance path (this is what closes the local socket).
  await evalJs(`enterRemoteMode({ url: ${JSON.stringify(`http://127.0.0.1:${SECOND_PORT}`)}, name: 'second' }).then(() => true)`);
  await waitFor(`S.remote === ${JSON.stringify(`http://127.0.0.1:${SECOND_PORT}`)} && S.ws && S.ws.readyState === WebSocket.OPEN ? 1 : 0`, 15000, 'the remote instance never connected');
  await evalJs("sendPrompt('remote work '.repeat(30)); true");
  await waitBusy(SECOND_PORT, true, 6000);
  console.log('  remote agent is busy after the switch');

  // Past the main bridge's idle window. Without the local keepalive the bridge
  // would have recorded the session and killed the busy agent by now.
  await sleep(1200);
  const mainHealth = await getJson(MAIN_PORT, '/api/health');
  if (!mainHealth.busy) {
    fail('#286: the main agent stopped while the remote instance was working: ' + JSON.stringify(mainHealth));
  }
  console.log('  main agent is still busy past the idle window');

  ws.close();
  cleanBrowser();
  cleanup();
  process.exit(0);
})().catch((e) => { cleanup(); fail(e && e.stack ? e.stack : String(e)); });
