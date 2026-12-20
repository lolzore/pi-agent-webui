/*
 * Settings follow-up: the entire "Notices" section is gone from Appearance.
 *
 * Asserted:
 *   1. Settings -> Appearance has no "Notices" label and none of the three
 *      routine notice checkboxes;
 *   2. the old settings keys are no longer part of the settings object, so a
 *      profile upgrade cannot resurrect the section's behaviour;
 *   3. routine switches (the model picker is the one exercised here) do not
 *      produce a toast;
 *   4. errors are still reported as toasts.
 *
 * Usage: node test-notice-toggles.js <baseUrl> <browserPath>
 */
'use strict';
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const base = process.argv[2];
const browser = process.argv[3];
const fail = (m) => { console.error('FAIL: ' + m); process.exit(1); };
if (!base) { console.error('usage: node test-notice-toggles.js <baseUrl> <browserPath>'); process.exit(2); }
if (!browser || !fs.existsSync(browser)) { console.error('no browser at ' + browser); process.exit(2); }

const PORT = 9850 + (process.pid % 100);
const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-notices-'));
const child = spawn(browser, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  '--disable-extensions', '--remote-debugging-port=' + PORT, '--user-data-dir=' + userDir,
  'about:blank',
], { stdio: ['ignore', 'ignore', 'pipe'] });
let stderr = '';
child.stderr.on('data', (c) => { stderr += c; });
const cleanup = () => {
  try { child.kill(); } catch { /* gone */ }
  try { fs.rmSync(userDir, { recursive: true, force: true }); } catch { /* gone */ }
};
process.on('exit', cleanup);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const getJson = (p) => new Promise((res, rej) => {
  http.get({ host: '127.0.0.1', port: PORT, path: p }, (r) => {
    let b = ''; r.setEncoding('utf8'); r.on('data', (c) => { b += c; });
    r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } });
  }).on('error', rej);
});

(async () => {
  let ver = null;
  for (let i = 0; i < 100; i++) { try { ver = await getJson('/json/version'); break; } catch { await sleep(150); } }
  if (!ver) fail('browser never came up\n' + stderr.slice(-400));

  const WS = require('./ws-min.js');
  const page = (await getJson('/json/list')).find((t) => t.type === 'page');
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

  await send('Runtime.enable');
  await send('Page.enable');
  await send('Page.navigate', { url: base + '/' });
  for (let i = 0; i < 100; i++) {
    if (await evalJs("typeof openSettings === 'function' && typeof S === 'object' && document.getElementById('chat') ? 1 : 0")) break;
    await sleep(200);
  }
  if (!(await evalJs("typeof openSettings === 'function' ? 1 : 0"))) fail('the app never became ready');

  const res = JSON.parse(await evalJs(`(async () => JSON.stringify(await (async () => {
    const out = {};
    document.querySelectorAll('dialog[open]').forEach((d) => { try { d.close(); } catch {} });
    openSettings();
    await new Promise((r) => setTimeout(r, 200));
    const appearance = document.getElementById('tab-appearance');
    out.tabPresent = !!appearance;
    const labels = appearance
      ? [...appearance.querySelectorAll('.settings-grid > label')].map((n) => (n.textContent || '').trim())
      : [];
    out.hasNoticesLabel = labels.includes('Notices');
    out.noticeInputs = ['set-notice-session', 'set-notice-instance', 'set-notice-model']
      .filter((id) => !!document.getElementById(id));
    out.oldKeys = ['noticeSessionSwitch', 'noticeInstanceSwitch', 'noticeModelSwitch']
      .filter((k) => Object.prototype.hasOwnProperty.call(SET, k));

    // An error toast still renders (nothing suppresses errors).
    const before = document.querySelectorAll('#toasts > *').length;
    toast('verify-notice-error-probe', 'error');
    out.errorToastAppeared = document.querySelectorAll('#toasts > *').length > before;

    // A routine model switch must not announce itself.
    const sel = document.getElementById('model-select');
    out.modelPickerPresent = !!sel && sel.options.length > 0;
    if (out.modelPickerPresent) {
      const opts = [...sel.options];
      const pick = opts.find((o) => String(o.value).indexOf('://') < 0 && String(o.value).indexOf('llama-server=') !== 0) || opts[opts.length - 1];
      RECENT_TOASTS.clear();
      sel.value = pick.value;
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 900));
      out.routineSwitchToasts = [...RECENT_TOASTS.keys()].filter((t) => /^(Model switched|Switching to |Back to this machine|Looking at )/.test(t));
    }
    document.querySelectorAll('dialog[open]').forEach((d) => { try { d.close(); } catch {} });
    return out;
  })()))()`));

  if (!res || !res.tabPresent) fail('Appearance tab is missing: ' + JSON.stringify(res));
  if (res.hasNoticesLabel) fail('the Notices section label is still in Appearance: ' + JSON.stringify(res));
  if (res.noticeInputs.length) fail('notice toggles are still in Appearance: ' + JSON.stringify(res.noticeInputs));
  if (res.oldKeys.length) fail('the removed notice keys are still in SET: ' + JSON.stringify(res.oldKeys));
  if (!res.errorToastAppeared) fail('an error toast did not appear');
  if (res.modelPickerPresent && res.routineSwitchToasts && res.routineSwitchToasts.length) {
    fail('a routine model switch still produced a notice toast: ' + JSON.stringify(res.routineSwitchToasts));
  }
  if (problems.length) fail('the page reported errors:\n' + problems.join('\n'));

  ws.close();
  cleanup();
  console.log('  PASS Settings -> Appearance has no Notices section; routine switches stay quiet');
  process.exit(0);
})().catch((e) => { cleanup(); fail(e && e.stack ? e.stack : String(e)); });
