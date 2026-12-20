/*
 * The first-run setup asks once where pi lives and saves it for the scripts.
 *
 * The location picker is in the setup dialog on a fresh install (the terminal
 * launcher no longer prompts); it writes bridge/agent-source.txt through the
 * bridge, and Settings -> PI keeps the same picker so it can be changed later.
 * Legacy setup choices (accent/gamer/shorts/background/voice) stay gone.
 *
 * Runs its own bridge with a fresh, un-onboarded settings file.
 *
 * Usage: node test-setup-pi-choice.js <browserPath>
 */
'use strict';
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const browser = process.argv[2];
const fail = (m) => { console.error('FAIL: ' + m); process.exit(1); };
const ok = (m) => console.log('  PASS ' + m);
if (!browser || !fs.existsSync(browser)) { console.error('no browser at ' + browser); process.exit(2); }

const PORT = 3970 + (process.pid % 20);
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-setuppi-'));
const agentDir = path.join(scratch, 'agent');
fs.mkdirSync(agentDir, { recursive: true });
let bridge = null;
const cleanup = () => { try { if (bridge) bridge.kill(); } catch { /* gone */ }
  try { fs.rmSync(scratch, { recursive: true, force: true }); } catch { /* gone */ } };
process.on('exit', cleanup);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const getJsonOn = (port, p) => new Promise((res, rej) => {
  http.get({ host: '127.0.0.1', port, path: p }, (r) => {
    let b = ''; r.setEncoding('utf8'); r.on('data', (c) => { b += c; });
    r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } });
  }).on('error', rej);
});
const getJson = (p) => getJsonOn(PORT, p);

(async () => {
  bridge = spawn(process.execPath, [path.join(ROOT, 'bridge', 'server.js')], {
    env: Object.assign({}, process.env, {
      PI_AGENT_DIR: agentDir,
      PI_CODING_AGENT_DIR: agentDir,
      PI_CODING_AGENT_SESSION_DIR: path.join(scratch, 'sessions'),
      WORKSPACE_DIR: scratch,
      PI_SESSION_DIR: path.join(scratch, 'sessions'),
      PI_WEBUI_SETTINGS: path.join(scratch, 'webui.json'),
      PI_WEBUI_LAST_SESSION: path.join(scratch, 'last.json'),
      PI_WEBUI_SOURCE_FILE: path.join(scratch, 'agent-source.txt'),
      PI_COMMAND: `${process.execPath} ${path.join(ROOT, 'bridge', 'mock_agent.js')}`,
      PI_LLAMA_SCAN: 'off',
      PORT: String(PORT),
    }),
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let bridgeErr = '';
  bridge.stderr.on('data', (c) => { bridgeErr += c; });
  let up = false;
  for (let i = 0; i < 80; i++) {
    try { const d = await getJson('/api/health'); if (d && d.ok) { up = true; break; } } catch { /* not yet */ }
    await sleep(200);
  }
  if (!up) fail('the scratch bridge never came up\n' + bridgeErr.slice(-500));

  const DBG = 9940 + (process.pid % 40);
  const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-setuppi-browser-'));
  const child = spawn(browser, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--disable-extensions', '--remote-debugging-port=' + DBG, '--user-data-dir=' + userDir, 'about:blank'],
    { stdio: ['ignore', 'ignore', 'pipe'] });
  let browserErr = ''; child.stderr.on('data', (c) => { browserErr += c; });
  const killBrowser = () => { try { child.kill(); } catch { /* gone */ }
    try { fs.rmSync(userDir, { recursive: true, force: true }); } catch { /* gone */ } };
  process.on('exit', killBrowser);

  let page = null;
  for (let i = 0; i < 100; i++) {
    try { const l = await getJsonOn(DBG, '/json/list'); page = l.find((t) => t.type === 'page'); if (page) break; } catch { /* not yet */ }
    await sleep(200);
  }
  if (!page) fail('browser never exposed a page\n' + browserErr.slice(-400));

  const WS = require('./ws-min.js');
  const ws = new WS(page.webSocketDebuggerUrl);
  await ws.open();
  let id = 0; const pending = new Map();
  const problems = [];
  ws.onmessage = (raw) => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
    if (m.method === 'Runtime.exceptionThrown') {
      const e = m.params.exceptionDetails || {};
      problems.push(((e.exception && (e.exception.description || e.exception.value)) || e.text || '?'));
    }
  };
  const send = (method, params) => new Promise((res) => { const n = ++id; pending.set(n, res);
    ws.send(JSON.stringify({ id: n, method, params: params || {} })); });
  const evalJs = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.result && r.result.exceptionDetails) throw new Error((r.result.exceptionDetails.exception || {}).description || 'eval threw');
    return r.result && r.result.result ? r.result.result.value : undefined;
  };

  await send('Runtime.enable'); await send('Page.enable');
  await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/` });

  let opened = false;
  for (let i = 0; i < 120; i++) {
    if (await evalJs("typeof $ === 'function' && $('setup-dialog') && $('setup-dialog').open ? 1 : 0")) { opened = true; break; }
    await sleep(250);
  }
  if (!opened) {
    const why = await evalJs(`JSON.stringify({
      onboarded: (typeof SET !== 'undefined') ? SET.onboarded : 'no SET',
      loaded: (typeof settingsLoaded !== 'undefined') ? settingsLoaded : 'no settingsLoaded',
      bundle: (typeof $ === 'function') ? 'loaded' : 'not loaded',
      inDom: !!document.getElementById('setup-dialog'),
    })`);
    fail(`the first-run dialog never opened on an un-onboarded bridge: ${why}`);
  }
  ok('the first-run dialog opens on a bridge that has not been onboarded');

  const out = await evalJs(`(async () => {
    const res = {};
    const pi = document.getElementById('setup-pi-grid');
    const src = document.getElementById('setup-pi-source');
    const box = document.getElementById('setup-pi-container');
    res.setupHasPi = !!(pi && src && box);
    const swrap = src && src.closest('.pretty-wrap');
    const srect = pi ? pi.getBoundingClientRect() : null;
    res.setupPiVisible = !!(pi && src && srect && srect.width > 0 && srect.height > 0 && getComputedStyle(pi).visibility !== 'hidden');
    setupShowStep('prefs');
    res.prefsPiHidden = !!(pi && pi.classList.contains('hidden'));
    setupShowStep('packages');
    res.packagesPiShown = !!(pi && !pi.classList.contains('hidden'));
    res.options = src ? [...src.options].map((o) => o.value) : null;
    res.legacySetup = ['setup-accent', 'setup-gamer', 'setup-gamer-speed', 'setup-shorts-provider', 'setup-bg-upload', 'setup-voice-autosend'].some((id) => !!document.getElementById(id));
    res.preferencesHaveNames = !!document.getElementById('setup-agent-name') && !!document.getElementById('setup-user-name') && !!document.getElementById('setup-avatar-preview') && !!document.getElementById('setup-user-avatar-preview');
    if (src && box) {
      const opt = document.createElement('option');
      opt.value = 'pi-box'; opt.textContent = 'pi-box';
      box.appendChild(opt);
      box.value = 'pi-box';
      src.value = 'docker';
      src.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 900));
      res.boxVisible = !box.classList.contains('hidden');
    }
    res.saved = await fetch('/api/agent-source').then((r) => r.json());
    document.getElementById('setup-dialog').close();
    openSettings();
    await new Promise((r) => setTimeout(r, 300));
    const piTab = document.querySelector('#settings-tabs .tab[data-tab="pi"]');
    if (piTab) piTab.click();
    const ssrc = document.getElementById('set-pi-source');
    const sbox = document.getElementById('set-pi-container');
    res.settingsHasPi = !!(ssrc && sbox);
    res.settingsOpen = !!document.getElementById('settings-dialog').open;
    res.piPanelHidden = document.getElementById('tab-pi').classList.contains('hidden');
    const wrap = ssrc && ssrc.closest('.pretty-wrap');
    const prettyBtn = wrap && wrap.querySelector('.pretty-select');
    res.settingsPiVisible = !!(wrap && prettyBtn && wrap.offsetParent !== null && prettyBtn.textContent.trim().length > 0);
    res.settingsValue = ssrc ? ssrc.value : null;
    // changing it later from Settings also saves
    if (ssrc && sbox) {
      ssrc.value = 'native';
      ssrc.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 800));
    }
    res.laterSaved = await fetch('/api/agent-source').then((r) => r.json());
    return res;
  })()`);
  console.log('  ' + JSON.stringify(out));
  if (!out.setupHasPi || !out.setupPiVisible) fail('the first-run setup has no visible pi location picker');
  ok('the first-run setup asks for the pi location');
  if (!out.prefsPiHidden || !out.packagesPiShown) fail('the pi location disappeared from the packages step or stayed visible on the preferences step: ' + JSON.stringify({ prefsPiHidden: out.prefsPiHidden, packagesPiShown: out.packagesPiShown }));
  ok('the pi location shows on the first setup page only, not on the name/pfp page');
  if (out.options && out.options.join(',') !== 'native,docker') fail('the setup picker offers the wrong choices: ' + JSON.stringify(out.options));
  if (out.legacySetup) fail('the first-run setup still shows legacy/duplicate choices');
  ok('legacy setup choices were removed');
  if (!out.preferencesHaveNames) fail('the first-run preferences lost agent/user name or pfp controls');
  ok('the first-run preferences keep current agent/user controls');
  if (!out.boxVisible) fail('choosing docker in setup did not reveal the container picker');
  if (!out.saved || out.saved.source !== 'docker' || out.saved.container !== 'pi-box') {
    fail('choosing a pi location in setup did not save: ' + JSON.stringify(out.saved));
  }
  ok('choosing a pi location in setup saves it for the scripts');
  if (!out.settingsHasPi) fail('Settings lost its pi location picker');
  if (!out.settingsPiVisible) fail('the pi location picker is not visible on Settings -> PI');
  if (out.settingsValue !== 'docker') fail('Settings did not reflect the saved setup choice: ' + out.settingsValue);
  ok('Settings -> PI keeps the same picker and reflects the saved choice');
  if (!out.laterSaved || out.laterSaved.source !== 'native') fail('changing the pi location later in Settings did not save: ' + JSON.stringify(out.laterSaved));
  ok('the pi location can still be changed later in Settings');

  await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/` });
  await sleep(2500);
  const after = await evalJs(`fetch('/api/agent-source').then((r) => r.json())`);
  if (!after || after.source !== 'native') fail('the pi location did not survive a reload: ' + JSON.stringify(after));
  ok('the pi location survives a reload');

  if (problems.length) fail(problems.slice(0, 3).join(' | '));
  ws.close(); killBrowser(); cleanup();
  process.exit(0);
})().catch((e) => { cleanup(); fail(e && e.stack ? e.stack : String(e)); });
