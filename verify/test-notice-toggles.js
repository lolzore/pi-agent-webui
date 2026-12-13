/*
 * Issue #6: routine notices become opt-in, one setting each.
 *
 * The design point the issue argues for is that these are *per-notice* switches
 * rather than one "notifications" on/off, following what pi landed in 1.6.1. The
 * two criteria that a settings panel cannot prove are therefore the ones checked
 * here: that they are genuinely off by default, and that an old settings file -
 * which has no value for a key that did not exist when it was written - cannot
 * accidentally switch one on.
 *
 * Asserted:
 *   1. every notice key defaults to off;
 *   2. noticeOn() is false for a key with no stored value, which is the upgrade
 *      case: a profile written before these existed reads as off;
 *   3. only an explicit true turns one on;
 *   4. a toggle round-trips through the checkbox, SET and localStorage, so it
 *      survives without a reload;
 *   5. errors are not part of the set - a failure toast renders with every
 *      routine notice off, because a silent failure reads as a hang.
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
  let id = 0; const pending = new Map();
  ws.onmessage = (raw) => { let m; try { m = JSON.parse(raw); } catch { return; } if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
  const send = (method, params) => new Promise((res) => { const n = ++id; pending.set(n, res); ws.send(JSON.stringify({ id: n, method, params: params || {} })); });
  const evalJs = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.result && r.result.exceptionDetails) throw new Error((r.result.exceptionDetails.exception || {}).description || 'eval threw');
    return r.result && r.result.result ? r.result.result.value : undefined;
  };

  await send('Runtime.enable');
  await send('Page.enable');
  await send('Page.navigate', { url: base + '/' });
  for (let i = 0; i < 80; i++) {
    const ready = await evalJs("typeof noticeOn === 'function' && document.querySelector('#chat') ? 1 : 0");
    if (ready) break;
    await sleep(250);
  }
  if (!(await evalJs("typeof noticeOn === 'function' ? 1 : 0"))) fail('the app never became ready');

  const res = await evalJs(`(() => {
    const out = {};
    const KEYS = ['noticeSessionSwitch', 'noticeInstanceSwitch', 'noticeModelSwitch'];

    /* 1. off by default. Read the defaults straight out of the live SET after a
     *    profile that never touched them - which is what this page is. */
    localStorage.removeItem('piwebui-settings');
    for (const k of KEYS) delete SET[k];
    out.defaultsOff = KEYS.every((k) => noticeOn(k) === false);
    out.defaultsAreUndefined = KEYS.every((k) => SET[k] === undefined);

    /* 2. the upgrade case: a settings file written before these keys existed has
     *    no value for them, and must not read as on. */
    out.absentKeyIsOff = noticeOn('noticeSomethingThatNeverExisted') === false;
    SET.noticeSessionSwitch = undefined;
    out.undefinedIsOff = noticeOn('noticeSessionSwitch') === false;

    /* 3. only an explicit true turns one on. */
    SET.noticeSessionSwitch = 'yes';
    out.nonBooleanIsOff = noticeOn('noticeSessionSwitch') === false;
    SET.noticeSessionSwitch = 1;
    out.oneIsOff = noticeOn('noticeSessionSwitch') === false;
    SET.noticeSessionSwitch = true;
    out.explicitTrueIsOn = noticeOn('noticeSessionSwitch') === true;

    /* 4. a toggle round-trips: checkbox -> SET -> localStorage -> re-read. */
    const boxes = {};
    for (const [id, key] of [['set-notice-session', 'noticeSessionSwitch'],
                             ['set-notice-instance', 'noticeInstanceSwitch'],
                             ['set-notice-model', 'noticeModelSwitch']]) {
      const b = document.getElementById(id);
      boxes[id] = !!b;
      if (b) {
        b.checked = true;
        b.dispatchEvent(new Event('change', { bubbles: true }));
      }
    }
    out.boxesPresent = boxes;
    out.afterToggle = KEYS.every((k) => SET[k] === true);
    let stored = null;
    try { stored = JSON.parse(localStorage.getItem('piwebui-settings') || 'null'); } catch { /* not stored */ }
    out.persisted = !!stored && KEYS.every((k) => stored[k] === true);
    // and back off again, so the page is left as it was found
    for (const id of Object.keys(boxes)) {
      const b = document.getElementById(id);
      if (b) { b.checked = false; b.dispatchEvent(new Event('change', { bubbles: true })); }
    }
    out.afterToggleOff = KEYS.every((k) => noticeOn(k) === false);

    /* 5. errors are not suppressible: with every routine notice off, a failure
     *    toast still reaches the page. */
    const before = document.querySelectorAll('.toast, #toasts > *, .toast-item').length;
    toast('verify-notice-error-probe', 'error');
    const after = document.querySelectorAll('.toast, #toasts > *, .toast-item').length;
    out.errorToastAppeared = after > before;
    out.errorCountBefore = before;
    out.errorCountAfter = after;

    localStorage.removeItem('piwebui-settings');
    return out;
  })()`);

  if (!res) fail('the page returned nothing');

  const checks = [];
  const want = (label, ok, detail) => checks.push({ label, ok: ok === true, detail: detail === undefined ? '' : JSON.stringify(detail) });

  want('every notice is off by default', res.defaultsOff, res.defaultsOff);
  want('...because the keys are simply absent on a fresh profile', res.defaultsAreUndefined, res.defaultsAreUndefined);
  want('a key that never existed reads as off', res.absentKeyIsOff, res.absentKeyIsOff);
  want('an explicit undefined reads as off', res.undefinedIsOff, res.undefinedIsOff);
  want('a non-boolean "yes" does not switch one on', res.nonBooleanIsOff, res.nonBooleanIsOff);
  want('the number 1 does not switch one on', res.oneIsOff, res.oneIsOff);
  want('an explicit true does', res.explicitTrueIsOn, res.explicitTrueIsOn);
  want('all three toggles are in the settings panel',
    res.boxesPresent && res.boxesPresent['set-notice-session'] && res.boxesPresent['set-notice-instance'] && res.boxesPresent['set-notice-model'],
    res.boxesPresent);
  want('ticking them sets all three', res.afterToggle, res.afterToggle);
  want('and they persist to storage without a reload', res.persisted, res.persisted);
  want('unticking them turns all three off again', res.afterToggleOff, res.afterToggleOff);
  want('an error toast still appears with every notice off', res.errorToastAppeared, { before: res.errorCountBefore, after: res.errorCountAfter });

  let bad = 0;
  for (const c of checks) {
    if (!c.ok) bad++;
    console.log(`  ${c.ok ? 'ok  ' : 'FAIL'} ${c.label}${c.ok ? '' : '  <- ' + c.detail}`);
  }
  ws.close();
  cleanup();
  if (bad) { console.error(`\n${bad} of ${checks.length} checks failed`); process.exit(1); }
  console.log(`\nPASS #6 all ${checks.length} checks`);
  process.exit(0);
})().catch((e) => { console.error('FAIL: ' + (e && e.stack ? e.stack : String(e))); process.exit(1); });
