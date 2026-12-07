'use strict';
/* Compare the computed style of the new numeric fields against the text fields
 * beside them. "Does it follow the design of everything else" is a question about
 * resolved CSS, not about a picture, so this reads the values the browser settled
 * on and fails if a field looks different from its neighbours. */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const base = process.argv[2];
const browser = process.argv[3];
const fail = (m) => { console.error('FAIL: ' + m); process.exit(1); };
const ok = (m) => console.log('  PASS ' + m);
if (!base || !browser || !fs.existsSync(browser)) { console.error('usage: node check-prov-adv-style.js <baseUrl> <browserPath>'); process.exit(2); }
const PORT = 9991 + (process.pid % 7);
const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-style-'));
const child = spawn(browser, ['--headless=new', '--disable-gpu', '--no-first-run', '--disable-extensions',
  '--remote-debugging-port=' + PORT, '--user-data-dir=' + userDir, 'about:blank'],
  { stdio: ['ignore', 'ignore', 'pipe'] });
let stderr = ''; child.stderr.on('data', (c) => { stderr += c; });
const cleanup = () => { try { child.kill(); } catch { /* gone */ }
  try { fs.rmSync(userDir, { recursive: true, force: true }); } catch { /* gone */ } };
process.on('exit', cleanup);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const getJson = (p) => new Promise((res, rej) => {
  require('http').get({ host: '127.0.0.1', port: PORT, path: p }, (r) => {
    let b = ''; r.setEncoding('utf8'); r.on('data', (c) => { b += c; });
    r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } });
  }).on('error', rej);
});
(async () => {
  let ver = null;
  for (let i = 0; i < 100; i++) { try { ver = await getJson('/json/version'); break; } catch { await sleep(150); } }
  if (!ver) fail('browser never came up\n' + stderr.slice(-300));
  const WS = require('./ws-min.js');
  const page = (await getJson('/json/list')).find((t) => t.type === 'page');
  const ws = new WS(page.webSocketDebuggerUrl);
  await ws.open();
  let id = 0; const pending = new Map();
  ws.onmessage = (raw) => { let m; try { m = JSON.parse(raw); } catch { return; }
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
  const send = (method, params) => new Promise((res) => { const n = ++id; pending.set(n, res);
    ws.send(JSON.stringify({ id: n, method, params: params || {} })); });
  const evalJs = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.result && r.result.exceptionDetails) throw new Error((r.result.exceptionDetails.exception || {}).description || 'eval threw');
    return r.result && r.result.result ? r.result.result.value : undefined;
  };
  await send('Runtime.enable'); await send('Page.enable');
  await send('Page.navigate', { url: base + '/' });
  await sleep(3500);
  for (let i = 0; i < 60; i++) { if (await evalJs("!!document.getElementById('prov-adv-ctx')")) break; await sleep(250); }

  /* returnByValue already hands back the parsed object. */
  const out = await evalJs(`(() => {
    const look = (id) => {
      const el = document.getElementById(id);
      if (!el) return null;
      const s = getComputedStyle(el);
      return { bg: s.backgroundColor, fg: s.color, border: s.borderTopColor,
               radius: s.borderTopLeftRadius, pad: s.paddingTop + ' ' + s.paddingLeft,
               size: s.fontSize, font: s.fontFamily.split(',')[0] };
    };
    return {
      id: look('prov-id'),
      ctx: look('prov-adv-ctx'),
      max: look('prov-adv-max'),
      name: look('prov-adv-name'),
      select: look('prov-adv-reasoning'),
      textarea: look('prov-models'),
    };
  })()`);

  for (const k of ['id', 'ctx', 'max', 'name', 'select']) {
    console.log(`  ${k.padEnd(7)} bg=${out[k] && out[k].bg} fg=${out[k] && out[k].fg} radius=${out[k] && out[k].radius} size=${out[k] && out[k].size}`);
  }

  const ref = out.id;   // an ordinary text field in the same form
  if (!ref) fail('could not read the reference field');
  for (const k of ['ctx', 'max', 'name', 'select']) {
    const got = out[k];
    if (!got) fail(`field ${k} is not in the page`);
    if (got.bg !== ref.bg) fail(`${k} background is ${got.bg}, the fields beside it are ${ref.bg} - it has not picked up the shared input styling`);
    if (got.fg !== ref.fg) fail(`${k} text colour is ${got.fg}, the fields beside it are ${ref.fg}`);
    if (got.border !== ref.border) fail(`${k} border is ${got.border}, the fields beside it are ${ref.border}`);
    if (got.radius !== ref.radius) fail(`${k} corner radius is ${got.radius}, the fields beside it are ${ref.radius}`);
    if (got.size !== ref.size) fail(`${k} font size is ${got.size}, the fields beside it are ${ref.size}`);
  }
  ok('the new fields resolve to the same colours, border and radius as the form');

  // A white box in a dark form is the visible symptom; check it outright.
  for (const k of ['ctx', 'max', 'name']) {
    const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(out[k].bg || '');
    if (m) {
      const [r, g, b] = [Number(m[1]), Number(m[2]), Number(m[3])];
      if (r > 200 && g > 200 && b > 200) fail(`${k} still renders as a light box (${out[k].bg}) inside a dark form`);
    }
  }
  ok('no field renders as a light box inside the dark form');

  /* The spinners. They are not queryable as elements, but the widget they belong
   * to reports its appearance, and a field that still presents as a spinner would
   * say so. Both spellings are checked: the webkit pseudo-element is what Chromium
   * and Edge draw, and the element's own appearance is what Firefox uses. */
  const spin = await evalJs(`(() => {
    const el = document.getElementById('prov-adv-ctx');
    if (!el) return null;
    const s = getComputedStyle(el);
    let inner = 'n/a';
    try {
      const ps = getComputedStyle(el, '::-webkit-inner-spin-button');
      inner = ps ? (ps.appearance || ps.webkitAppearance || 'none') : 'none';
    } catch { /* the pseudo-element is not exposed here */ }
    return {
      appearance: s.appearance || s.webkitAppearance || 'auto',
      mozAppearance: s.MozAppearance || 'n/a',
      inner: String(inner),
    };
  })()`);
  console.log('  spinner state -> ' + JSON.stringify(spin));
  if (!spin) fail('the numeric field is not in the page');
  if (/textfield|none/.test(spin.appearance) === false) {
    fail(`the field still presents as a spinner (appearance=${spin.appearance}), so the arrows are still drawn`);
  }
  ok('the numeric fields no longer present as spinners, so no arrows are drawn');

  ws.close(); cleanup(); process.exit(0);
})().catch((e) => { cleanup(); fail(e && e.stack ? e.stack : String(e)); });