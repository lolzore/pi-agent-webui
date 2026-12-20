/*
 * Regression: adding a custom provider with 3 models showed the count in the
 * Providers tab but the model picker said "No models reported yet".
 *
 * A keyless custom provider was saved without an apiKey, and pi only lists
 * models for providers with usable auth. The save now stores a local dummy key
 * (pi's documented way for keyless local endpoints) and the picker shows all
 * three after the reload flow. This uses the mock agent reading models.json so
 * no real pi install is required.
 *
 * Usage: node test-provider-models-ui.js <browserPath>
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
const PORT = 24600 + (process.pid % 250);
const DBG = 9500 + (process.pid % 200);
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-provmodels-'));
const agentDir = path.join(scratch, 'agent');
const sessionDir = path.join(scratch, 'sessions');
for (const d of [agentDir, sessionDir, path.join(scratch, 'ws')]) fs.mkdirSync(d, { recursive: true });
fs.writeFileSync(path.join(scratch, 'webui.json'), JSON.stringify({ onboarded: true }));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let bridge = null; let browserChild = null; let userDir = null;
const cleanup = () => {
  try { if (bridge) bridge.kill(); } catch { /* gone */ }
  try { if (browserChild) browserChild.kill(); } catch { /* gone */ }
  try { fs.rmSync(scratch, { recursive: true, force: true }); } catch { /* gone */ }
  if (userDir) { try { fs.rmSync(userDir, { recursive: true, force: true }); } catch { /* gone */ } }
};
process.on('exit', cleanup);
const getJson = (port, p) => new Promise((res, rej) => {
  http.get({ host: '127.0.0.1', port, path: p }, (r) => {
    let b = ''; r.setEncoding('utf8'); r.on('data', (c) => { b += c; });
    r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } });
  }).on('error', rej);
});
const postJson = (p, body) => new Promise((res, rej) => {
  const data = JSON.stringify(body || {});
  const req = http.request({ host: '127.0.0.1', port: PORT, path: p, method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } }, (r) => {
    let b = ''; r.setEncoding('utf8'); r.on('data', (c) => { b += c; });
    r.on('end', () => { try { res({ status: r.statusCode, body: JSON.parse(b) }); } catch (e) { rej(e); } });
  });
  req.on('error', rej); req.end(data);
});

(async () => {
  bridge = spawn(process.execPath, [path.join(ROOT, 'bridge', 'server.js')], {
    env: Object.assign({}, process.env, {
      PORT: String(PORT),
      PI_AGENT_DIR: agentDir, PI_CODING_AGENT_DIR: agentDir,
      PI_CODING_AGENT_SESSION_DIR: sessionDir, PI_SESSION_DIR: sessionDir,
      WORKSPACE_DIR: path.join(scratch, 'ws'),
      PI_WEBUI_SETTINGS: path.join(scratch, 'webui.json'),
      PI_WEBUI_LAST_SESSION: path.join(scratch, 'last.json'),
      PI_COMMAND: `${process.execPath} ${path.join(ROOT, 'bridge', 'mock_agent.js')}`,
      PI_MOCK_READ_PROVIDERS: '1', PI_LLAMA_SCAN: 'off',
    }),
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let err = ''; bridge.stderr.on('data', (c) => { err += c; });
  let up = false;
  for (let i = 0; i < 80; i++) { try { const d = await getJson(PORT, '/api/health'); if (d && d.ok) { up = true; break; } } catch { /* wait */ } await sleep(200); }
  if (!up) fail('bridge never came up\n' + err.slice(-400));

  // Add the keyless custom provider with 3 models, like the reported form save.
  const added = await postJson('/api/pi-providers', {
    id: 'Local', baseUrl: 'http://192.168.1.12:8080', api: 'openai-completions',
    models: [{ id: 'local-a' }, { id: 'local-b' }, { id: 'local-c' }],
  });
  if (added.status !== 200 || !added.body.ok) fail('custom provider add failed: ' + JSON.stringify(added));
  const saved = JSON.parse(fs.readFileSync(path.join(agentDir, 'models.json'), 'utf8')).providers.Local;
  if (!saved.apiKey) fail('keyless custom provider saved without a local key: ' + JSON.stringify(saved));

  userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-provmodels-b-'));
  const launched = require('./ws-min.js').launchBrowser(browser, ['--headless=new', '--disable-gpu', '--no-first-run', '--disable-extensions', '--user-data-dir=' + userDir, 'about:blank']);
  browserChild = launched.child;
  let DBG_PORT = 0; try { DBG_PORT = await launched.port; } catch (e) { fail(e.message); }
  let page = null;
  for (let i = 0; i < 80; i++) { try { const l = await getJson(DBG_PORT, '/json/list'); page = l.find((t) => t.type === 'page'); if (page) break; } catch { /* wait */ } await sleep(150); }
  if (!page) fail('browser never exposed a page');
  const WS = require('./ws-min.js');
  const ws = new WS(page.webSocketDebuggerUrl); await ws.open();
  let id = 0; const pending = new Map(); const problems = [];
  ws.onmessage = (raw) => { let m; try { m = JSON.parse(raw); } catch { return; } if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; } if (m.method === 'Runtime.exceptionThrown') { const e = m.params.exceptionDetails || {}; problems.push(((e.exception && (e.exception.description || e.exception.value)) || e.text || '?')); } };
  const send = (method, params) => new Promise((res) => { const n = ++id; pending.set(n, res); ws.send(JSON.stringify({ id: n, method, params: params || {} })); });
  const evalJs = async (expr) => { const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }); if (r.result && r.result.exceptionDetails) throw new Error((r.result.exceptionDetails.exception || {}).description || 'eval threw'); return r.result && r.result.result ? r.result.result.value : undefined; };
  await send('Runtime.enable'); await send('Page.enable');
  await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/` });
  for (let i = 0; i < 120; i++) { if (await evalJs("typeof refreshModels === 'function' && typeof toggleModelMenu === 'function' && S && S.initialized ? 1 : 0")) break; await sleep(250); }
  await evalJs("document.querySelectorAll('dialog[open]').forEach((d) => { try { d.close(); } catch {} }); true");

  // Reload pi (the save flow) then open the real model picker.
  await evalJs("reloadPi('test saved provider').then(() => true)");
  await sleep(1200);
  const out = JSON.parse(await evalJs(`(() => {
    toggleModelMenu(true);
    const rows = [...document.querySelectorAll('#model-list .model-item')].map((r) => r.textContent.trim());
    const sel = [...document.getElementById('model-select').options].map((o) => o.value);
    return JSON.stringify({ rows, sel, open: !document.getElementById('model-menu').classList.contains('hidden') });
  })()`));
  for (const name of ['local-a', 'local-b', 'local-c']) {
    if (!out.sel.some((v) => v === 'Local||' + name)) fail('saved custom model missing from the select: ' + name + ' -> ' + JSON.stringify(out.sel));
    if (!out.rows.some((t) => t.includes(name))) fail('saved custom model missing from the picker UI: ' + name + ' -> ' + JSON.stringify(out.rows));
  }
  if (!out.open) fail('the model picker did not open');
  if (problems.length) fail('page reported errors:\n' + problems.join('\n'));
  console.log('  picker rows: ' + out.rows.join(' | '));
  console.log('  PASS custom provider models appear in the model selection UI after save + reload');
  ws.close(); cleanup(); process.exit(0);
})().catch((e) => { cleanup(); fail(e && e.stack ? e.stack : String(e)); });
