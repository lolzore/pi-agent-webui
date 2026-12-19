/*
 * Regression checks for the instance follow-up batch:
 *   - a running instance (even with a stale stopped record) switches on click
 *     and start-instance never spawns a duplicate for it;
 *   - switching does not wait for the remote settings lookup and is fast;
 *   - streaming/thinking from the instance just left never leaks into the new one;
 *   - a background instance finishing a turn triggers the configured sound and
 *     notification.
 *
 * Usage: node test-instance-fixes.js <browserPath>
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
const MAIN_PORT = 23600 + (process.pid % 180);
const SECOND_PORT = MAIN_PORT + 1;
const URL_B = `http://127.0.0.1:${SECOND_PORT}`;
const DBG_PORT = 9400 + (process.pid % 200);
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-instfix-'));
const mainDirs = {
  agent: path.join(scratch, 'main-agent'), home: path.join(scratch, 'main-home'),
  sessions: path.join(scratch, 'main-sessions'), workspace: path.join(scratch, 'main-ws'),
};
const secondDirs = {
  agent: path.join(scratch, 'second-agent'), home: path.join(scratch, 'second-home'),
  sessions: path.join(scratch, 'second-sessions'), workspace: path.join(scratch, 'second-ws'),
};
for (const d of [...Object.values(mainDirs), ...Object.values(secondDirs)]) fs.mkdirSync(d, { recursive: true });
const mainSettings = path.join(scratch, 'main-webui.json');
const secondSettings = path.join(scratch, 'second-webui.json');
fs.writeFileSync(mainSettings, JSON.stringify({
  onboarded: true,
  doneSound: false, doneNotify: false, doneOnlyUnfocused: true,
  instances: [{ id: 'second', name: 'Second', url: URL_B }],
}, null, 2));
fs.writeFileSync(secondSettings, JSON.stringify({ onboarded: true, agentName: 'Second agent' }, null, 2));
// A stale stopped record for the *running* second instance: clicking its row
// used to show "start" and spawn another bridge instead of switching.
fs.writeFileSync(path.join(mainDirs.agent, 'webui-started-instances.json'), JSON.stringify([
  { instance: 2, port: SECOND_PORT, pid: 2147483646, running: false, url: URL_B, startedAt: '2026-01-01T00:00:00.000Z' },
]));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const bridges = [];
function startBridge(port, dirs, settings, extra) {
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
      PORT: String(port),
    }, extra || {}),
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let err = '';
  child.stderr.on('data', (c) => { err += c; });
  bridges.push(child);
  return { child, err: () => err };
}
let userDir = null;
const cleanup = () => {
  for (const b of bridges) { try { b.kill('SIGKILL'); } catch { /* gone */ } }
  try { fs.rmSync(scratch, { recursive: true, force: true }); } catch { /* gone */ }
  if (userDir) { try { fs.rmSync(userDir, { recursive: true, force: true }); } catch { /* gone */ } }
};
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
async function waitBusy(port, want, timeoutMs = 10000) {
  const t0 = Date.now();
  for (;;) {
    const d = await getJson(port, '/api/health');
    if (!!d.busy === want) return d;
    if (Date.now() - t0 > timeoutMs) throw new Error(`bridge ${port} busy never became ${want}`);
    await sleep(100);
  }
}
const postJson = (port, p, body) => new Promise((res, rej) => {
  const req = http.request({ host: '127.0.0.1', port, path: p, method: 'POST', headers: { 'Content-Type': 'application/json' }, timeout: 5000 }, (r) => {
    let b = ''; r.setEncoding('utf8'); r.on('data', (c) => { b += c; });
    r.on('end', () => { let d = {}; try { d = JSON.parse(b); } catch { /* */ } res({ status: r.statusCode, body: d }); });
  });
  req.on('timeout', () => req.destroy(new Error('timeout')));
  req.on('error', rej);
  req.end(JSON.stringify(body || {}));
});

(async () => {
  // The base makes instance 2 resolve to SECOND_PORT, so asking to start the
  // running instance must return alreadyRunning and never spawn a neighbour.
  startBridge(MAIN_PORT, mainDirs, mainSettings, { PI_WEBUI_PORT_BASE: String(SECOND_PORT - 2) });
  startBridge(SECOND_PORT, secondDirs, secondSettings);
  await waitHealth(MAIN_PORT);
  await waitHealth(SECOND_PORT);

  const listed = await getJson(MAIN_PORT, '/api/local-started');
  const rec = (listed.started || []).find((r) => Number(r.port) === SECOND_PORT);
  if (!rec || rec.running !== true) fail('a live instance with a stale stopped record was not reported running: ' + JSON.stringify(listed));
  const startAsk = await postJson(MAIN_PORT, '/api/start-instance', { instance: 2 });
  if (startAsk.status !== 200 || !startAsk.body.ok || !startAsk.body.alreadyRunning || Number(startAsk.body.port) !== SECOND_PORT) {
    fail('asking to start a running instance did not return alreadyRunning: ' + JSON.stringify(startAsk));
  }
  try {
    const neighbor = await getJson(SECOND_PORT + 1, '/api/health');
    if (neighbor && neighbor.ok) fail('asking to start a running instance spawned a duplicate bridge on the next port');
  } catch { /* nothing spawned next door: correct */ }
  console.log('  stale stopped record: reported running, start returns alreadyRunning, no duplicate spawned');

  userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-instfix-browser-'));
  const chrome = spawn(browser, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--disable-extensions', '--remote-debugging-port=' + DBG_PORT, '--user-data-dir=' + userDir,
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  let browserErr = '';
  chrome.stderr.on('data', (c) => { browserErr += c; });
  process.on('exit', () => { try { chrome.kill(); } catch { /* gone */ } });

  let ver = null;
  for (let i = 0; i < 100; i++) { try { ver = await getJson(DBG_PORT, '/json/version'); break; } catch { await sleep(150); } }
  if (!ver) fail('browser never came up\n' + browserErr.slice(-400));

  const WS = require('./ws-min.js');
  const page = (await getJson(DBG_PORT, '/json/list')).find((t) => t.type === 'page');
  const ws = new WS(page.webSocketDebuggerUrl);
  await ws.open();
  let id = 0; const pending = new Map(); const problems = [];
  ws.onmessage = (raw) => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
    if (m.method === 'Runtime.exceptionThrown') {
      const d = m.params.exceptionDetails || {};
      problems.push(((d.exception && (d.exception.description || d.exception.value)) || d.text || '?'));
    }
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
  await waitFor("typeof enterRemoteMode === 'function' && typeof sendPrompt === 'function' && typeof pollInstances === 'function' ? 1 : 0", 20000, 'the page never loaded');
  await waitFor("settingsLoaded === true", 10000, 'settings never loaded');
  await evalJs("document.querySelectorAll('dialog[open]').forEach((d) => { try { d.close(); } catch {} }); true");

  // 1. Menu row for the running B must not offer "start"; clicking it switches.
  const menu = JSON.parse(await evalJs(`(async () => {
    await refreshStartedInstances(true);
    await refreshLocalInstances(true);
    await pollInstances();
    openInstanceMenu($('btn-instance'), true);
    await new Promise((r) => setTimeout(r, 250));
    const rows = [...document.querySelectorAll('.model-menu .model-item')].map((r) => ({
      text: (r.textContent || '').trim().slice(0, 80),
      hasStart: !!r.querySelector('[data-start-instance]'),
    }));
    return JSON.stringify(rows);
  })()`));
  const secondRow = menu.find((r) => /Second/.test(r.text));
  if (!secondRow) fail('the configured second instance is missing from the menu: ' + JSON.stringify(menu));
  if (secondRow.hasStart) fail('a running instance still offered a start control: ' + JSON.stringify(secondRow));

  // 2. Switching must not wait for the slow remote UI-settings fetch.
  const speed = JSON.parse(await evalJs(`(async () => {
    const before = S.historyRender || 0;
    window.__lookRequests = 0;
    const realFetch = window.fetch;
    window.fetch = (url, opts) => {
      if (String(url).includes('/api/ui-settings')) {
        window.__lookRequests++;
        return new Promise((res) => setTimeout(() => res(realFetch(url, opts)), 2500));
      }
      return realFetch(url, opts);
    };
    const t0 = performance.now();
    try {
      const row = [...document.querySelectorAll('.model-menu .model-item')].find((r) => /Second/.test(r.textContent || ''));
      if (row) row.click();
      for (let i = 0; i < 100; i++) {
        if (S.remote === ${JSON.stringify(URL_B)} && S.ws && S.ws.readyState === WebSocket.OPEN && (S.historyRender || 0) > before) break;
        await new Promise((r) => setTimeout(r, 30));
      }
      const ms = Math.round(performance.now() - t0);
      await new Promise((r) => setTimeout(r, 120));
      return JSON.stringify({ ms, remote: S.remote, open: !!(S.ws && S.ws.readyState === WebSocket.OPEN), rendered: (S.historyRender || 0) > before, lookRequests: window.__lookRequests });
    } finally {
      window.fetch = realFetch;
    }
  })()`));
  if (!speed.remote || !speed.open || !speed.rendered) fail('clicking the running instance did not switch/open: ' + JSON.stringify(speed));
  if (speed.ms > 1500) fail('instance switch waited on the remote settings fetch: ' + JSON.stringify(speed));
  if (speed.lookRequests !== 1) fail('switching made ' + speed.lookRequests + ' remote /api/ui-settings requests instead of one: ' + JSON.stringify(speed));
  console.log('  clicking the running instance switched promptly (' + speed.ms + 'ms) without spawning');

  // 3. Isolation: A streaming must not leak into B, and B streaming must not leak back.
  await evalJs("exitRemoteMode(); true");
  await waitFor(`!S.remote && S.ws && S.ws.readyState === WebSocket.OPEN`, 10000, 'did not return to A');
  await evalJs("sendPrompt('AONLY <<THINK>> ' + 'alpha '.repeat(420)); true");
  await waitBusy(MAIN_PORT, true, 6000);
  await waitFor("document.getElementById('chat').textContent.includes('AONLY')", 6000, 'A did not start streaming');
  await waitFor("!!document.querySelector('#chat details.thinking .th-body') && /THINKING_ONLY_SECRET/.test(document.querySelector('#chat details.thinking .th-body').textContent || '')", 6000, 'A did not stream its thinking block');
  await evalJs(`(() => {
    S.models = [{ id: 'AONLYMODEL', provider: 'a', providerId: 'a' }];
    S.commands = [{ name: 'a-only-command' }];
    S.builtinCommands = [{ name: 'a-only-builtin' }];
    S.levels = ['a-only-level'];
    S.attachments = [{ name: 'a-only.png', data: 'x', mimeType: 'image/png' }];
    S.tokPerChar = 0.77;
    return true;
  })()`);
  await evalJs(`enterRemoteMode({ url: ${JSON.stringify(URL_B)}, name: 'Second' }).then(() => true)`);
  await waitFor(`S.remote === ${JSON.stringify(URL_B)} && S.ws && S.ws.readyState === WebSocket.OPEN`, 10000, 'did not switch to B mid-stream');
  await sleep(700);
  const b1 = JSON.parse(await evalJs(`JSON.stringify({
    text: document.getElementById('chat').textContent,
    streaming: S.isStreaming,
    live: !!S.live,
    working: document.querySelectorAll('.msg .live-working').length,
    models: (S.models || []).map((m) => m && m.id),
    commands: (S.commands || []).map((c) => c && c.name),
    builtins: (S.builtinCommands || []).map((c) => c && c.name),
    levels: (S.levels || []).slice(),
    attachments: (S.attachments || []).length,
    tokPerChar: S.tokPerChar,
  })`));
  if (/AONLY|alpha|THINKING_ONLY_SECRET/.test(b1.text) || b1.streaming || b1.live) fail('A\'s live stream leaked into B after switching: ' + JSON.stringify(b1));
  if (b1.models.includes('AONLYMODEL') || b1.commands.includes('a-only-command') || b1.builtins.includes('a-only-builtin') || b1.levels.includes('a-only-level') || b1.attachments !== 0 || b1.tokPerChar === 0.77) {
    fail('per-instance state from A survived the switch to B: ' + JSON.stringify(b1));
  }
  await sleep(500);
  const b2 = await evalJs("document.getElementById('chat').textContent");
  if (/AONLY|alpha|THINKING_ONLY_SECRET/.test(String(b2))) fail('A\'s stream kept writing into B after the switch: ' + String(b2).slice(0, 160));
  console.log('  A\'s in-flight text and thinking did not leak into B');

  // Start a long B turn, switch back to A while B streams, and check no B text lands in A.
  await evalJs("sendPrompt('BONLY <<THINK>> ' + 'beta '.repeat(420)); true");
  await waitBusy(SECOND_PORT, true, 6000);
  await waitFor("document.getElementById('chat').textContent.includes('BONLY')", 6000, 'B did not start streaming');
  await waitFor("!!document.querySelector('#chat details.thinking .th-body') && /THINKING_ONLY_SECRET/.test(document.querySelector('#chat details.thinking .th-body').textContent || '')", 6000, 'B did not stream its thinking block');
  await evalJs("exitRemoteMode(); true");
  await waitFor(`!S.remote && S.ws && S.ws.readyState === WebSocket.OPEN`, 10000, 'did not switch back to A');
  await sleep(700);
  const a1 = JSON.parse(await evalJs(`JSON.stringify({
    text: document.getElementById('chat').textContent,
    streaming: S.isStreaming,
    live: !!S.live,
  })`));
  if (/BONLY|beta|THINKING_ONLY_SECRET/.test(a1.text)) fail('B\'s text leaked into A after switching back: ' + JSON.stringify(a1).slice(0, 200));
  if (a1.streaming && !/AONLY|alpha/.test(a1.text)) fail('A is streaming without its own content: ' + JSON.stringify(a1).slice(0, 200));
  await sleep(500);
  const a2 = await evalJs("document.getElementById('chat').textContent");
  if (/BONLY|beta|THINKING_ONLY_SECRET/.test(String(a2))) fail('B\'s stream kept writing into A: ' + String(a2).slice(0, 160));
  console.log('  B\'s in-flight text and thinking did not leak back into A');

  // 4. Background finish notification + sound.
  await waitBusy(SECOND_PORT, false, 12000);
  await evalJs(`(() => {
    window.__notes = [];
    window.__played = 0;
    window.Notification = class {
      static permission = 'granted';
      static requestPermission() {}
      constructor(title, opts) { window.__notes.push({ title, body: opts && opts.body, tag: opts && opts.tag }); }
      close() {}
    };
    window.Audio = function () {
      return { preload: '', src: '', volume: 1, currentTime: 0, addEventListener() {}, play() { window.__played++; return Promise.resolve(); } };
    };
    SET.doneSound = true; SET.doneNotify = true; SET.doneOnlyUnfocused = true; SET.doneSoundUrl = 'http://example.invalid/finish.wav';
    // Hidden/minimised window with the default unfocused-only setting: the
    // background finish notification must work in this real background case.
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    document.hasFocus = () => false;
    return true;
  })()`);
  // Start a long turn on B, switch back to A while B is still busy, and seed one
  // poll while B is busy so the adaptive poll watches for its finish.
  await evalJs(`enterRemoteMode({ url: ${JSON.stringify(URL_B)}, name: 'Second' }).then(() => true)`);
  await waitFor(`S.remote === ${JSON.stringify(URL_B)} && S.ws && S.ws.readyState === WebSocket.OPEN`, 10000, 'did not switch to B for notification test');
  await evalJs("sendPrompt('B-FINISH ' + 'gamma '.repeat(420)); true");
  await waitBusy(SECOND_PORT, true, 6000);
  await evalJs("exitRemoteMode(); true");
  await waitFor(`!S.remote && S.ws && S.ws.readyState === WebSocket.OPEN`, 10000, 'did not return to A for notification test');
  await evalJs("pollInstances().then(() => true)");
  const noteDeadline = Date.now() + 12000;
  let noted = null;
  while (Date.now() < noteDeadline) {
    noted = JSON.parse(await evalJs("JSON.stringify({ notes: window.__notes || [], played: window.__played || 0 })"));
    if (noted.notes.some((n) => /Second/.test(n.title || '') && /finished/.test(n.title || '')) && noted.played > 0) break;
    await sleep(250);
  }
  if (!noted || !noted.notes.some((n) => /Second/.test(n.title || '') && /finished/.test(n.title || ''))) {
    fail('background instance finish did not send a notification: ' + JSON.stringify(noted));
  }
  if (!(noted.played > 0)) fail('background instance finish did not play the done sound: ' + JSON.stringify(noted));
  console.log('  background finish sent a notification and played the done sound');

  if (problems.length) fail('the page reported errors:\n' + problems.join('\n'));
  console.log('  PASS instance fixes: stale start guard, fast switch, isolation, background finish notification');
  ws.close(); cleanup(); process.exit(0);
})().catch((e) => { console.error('FAIL: ' + (e && e.stack ? e.stack : String(e))); cleanup(); process.exit(1); });
