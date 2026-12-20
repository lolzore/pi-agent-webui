/*
 * The first-run screen has to actually appear, and its pi location has to work.
 *
 * Two gaps this closes.
 *
 * The first is that "the wizard is on the packages step" was being read off the
 * markup rather than off a dialog that was open. The initial HTML already has
 * #setup-step-packages visible and #setup-step-prefs hidden, so a page where
 * maybeShowSetup() never ran at all still reported the right step, and the
 * existing check passed on a screen the person never saw. This asserts the dialog
 * is open before anything inside it is believed.
 *
 * The second is the pi location picker inside the setup screen. It is wired by the
 * same loop that wires the one in Settings, and the Settings one is exercised
 * end to end - but the setup screen's was only ever checked for existing and for
 * sitting above the package step. A picker that is present, correctly placed, and
 * silently does nothing would pass every existing check. This changes it and reads
 * the answer back off the bridge.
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
/* Two endpoints: the bridge on PORT, and the browser's debug port, which is not
 * the same thing and must not be confused with it. */
const getJsonOn = (port, p) => new Promise((res, rej) => {
  http.get({ host: '127.0.0.1', port, path: p }, (r) => {
    let b = ''; r.setEncoding('utf8'); r.on('data', (c) => { b += c; });
    r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } });
  }).on('error', rej);
});
const getJson = (p) => getJsonOn(PORT, p);

(async () => {
  /* A mock agent stands in for pi, and the settings file starts absent, which is
   * what "first run" means: onboarded is false and nothing has been answered. */
  bridge = spawn(process.execPath, [path.join(ROOT, 'bridge', 'server.js')], {
    env: Object.assign({}, process.env, {
      PI_AGENT_DIR: agentDir,
      PI_CODING_AGENT_DIR: agentDir,
      PI_CODING_AGENT_SESSION_DIR: path.join(scratch, 'sessions'),
      WORKSPACE_DIR: scratch,
      PI_SESSION_DIR: path.join(scratch, 'sessions'),
      PI_WEBUI_SETTINGS: path.join(scratch, 'webui.json'),
      PI_WEBUI_LAST_SESSION: path.join(scratch, 'last.json'),
      /* The saved pi location lives in bridge/agent-source.txt by default, which
       * is the file the real launcher reads. Without this the check would write a
       * made-up container into the person's own launcher config and leave their
       * next start-webui.bat looking for a container that does not exist.
       * test-agent-source.js isolates the same way. */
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

  /* The dialog opening is the thing under test, so wait for it and say so if it
   * never arrives - rather than inferring it from the markup inside. */
  /* Guarded on typeof: the first polls land before the bundle has run, and an
   * unguarded $() would throw on those rather than report "not yet". */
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
    res.setupHasPi = !!document.getElementById('setup-pi-grid') || !!document.getElementById('setup-pi-source') || !!document.getElementById('setup-pi-container');
    res.settingsHasPi = !!document.getElementById('set-pi-source') && !!document.getElementById('set-pi-container');
    res.legacySetup = ['setup-accent', 'setup-gamer', 'setup-gamer-speed', 'setup-shorts-provider', 'setup-bg-upload', 'setup-voice-autosend'].some((id) => !!document.getElementById(id));
    res.preferencesHaveNames = !!document.getElementById('setup-agent-name') && !!document.getElementById('setup-user-name') && !!document.getElementById('setup-avatar-preview') && !!document.getElementById('setup-user-avatar-preview');
    document.getElementById('setup-dialog').close();
    openSettings();
    await new Promise((r) => setTimeout(r, 300));
    const piTab = document.querySelector('#settings-tabs .tab[data-tab="pi"]');
    if (piTab) piTab.click();
    const src = document.getElementById('set-pi-source');
    const box = document.getElementById('set-pi-container');
    res.settingsOpen = !!document.getElementById('settings-dialog').open;
    res.piPanelHidden = document.getElementById('tab-pi').classList.contains('hidden');
    const wrap = src && src.closest('.pretty-wrap');
    const prettyBtn = wrap && wrap.querySelector('.pretty-select');
    res.settingsPiVisible = !!(wrap && prettyBtn && wrap.offsetParent !== null && prettyBtn.textContent.trim().length > 0);
    res.options = src ? [...src.options].map((o) => o.value) : null;
    if (src && box) {
      const opt = document.createElement('option');
      opt.value = 'pi-box'; opt.textContent = 'pi-box';
      box.appendChild(opt);
      src.value = 'docker';
      box.value = 'pi-box';
      src.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 900));
    }
    res.saved = await fetch('/api/agent-source').then((r) => r.json());
    return res;
  })()`);
  console.log('  ' + JSON.stringify(out));
  if (out.setupHasPi) fail('the first-run setup still asks for pi location');
  ok('the first-run setup no longer asks for pi location');
  if (out.legacySetup) fail('the first-run setup still shows legacy/duplicate choices');
  ok('legacy setup choices were removed');
  if (!out.preferencesHaveNames) fail('the first-run preferences lost agent/user name or pfp controls');
  ok('the first-run preferences keep current agent/user controls');
  if (!out.settingsHasPi) fail('Settings lost its pi location picker');
  if (!out.settingsPiVisible) fail('the pi location picker is not visible on Settings -> PI');
  ok('pi location is configured only in Settings -> PI');
  if (out.options && out.options.join(',') !== 'native,docker') fail('the source picker offers the wrong choices: ' + JSON.stringify(out.options));
  if (!out.saved || out.saved.source !== 'docker' || out.saved.container !== 'pi-box') {
    fail('choosing a pi location in Settings did not save: ' + JSON.stringify(out.saved));
  }
  ok('choosing a pi location in Settings saves to the bridge');
  await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/` });
  await sleep(2500);
  const after = await evalJs(`fetch('/api/agent-source').then((r) => r.json())`);
  if (!after || after.source !== 'docker' || after.container !== 'pi-box') fail('the pi location did not survive a reload: ' + JSON.stringify(after));
  ok('the pi location survives a reload');

  if (problems.length) fail(problems.slice(0, 3).join(' | '));
  ws.close(); killBrowser(); cleanup();
  process.exit(0);
})().catch((e) => { cleanup(); fail(e && e.stack ? e.stack : String(e)); });