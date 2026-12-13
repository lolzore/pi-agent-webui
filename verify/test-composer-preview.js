/*
 * #4: the composer's markdown preview.
 *
 * The claim this checks is the one the issue is strictest about: the message that
 * goes to pi is exactly what was typed. The preview is a pane beside the box that
 * is never written back into it, so this drives the real input event, waits for
 * the debounce, and then compares the textarea's value byte for byte against what
 * was typed - while checking the pane really did render lists, a fence, inline
 * code, bold, italic, a link and a quote.
 *
 * It also types a slash to confirm the command menu still opens with the preview
 * in the way, since that menu is the one thing in the composer that reacts to
 * what is typed rather than to the text itself.
 *
 * Usage: node test-composer-preview.js <baseUrl> <browserPath>
 */
'use strict';
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const base = process.argv[2];
const browser = process.argv[3];
const fail = (m) => { console.error('FAIL: ' + m); cleanup(); process.exit(1); };
const ok = (m) => console.log('  PASS ' + m);
if (!base) { console.error('usage: node test-composer-preview.js <baseUrl> <browserPath>'); process.exit(2); }
if (!browser || !fs.existsSync(browser)) { console.error('no browser at ' + browser); process.exit(2); }

/* Built from a list rather than a template literal: it contains a code fence,
 * and a backtick inside a literal comment ends the literal silently. */
const SAMPLE = [
  '# A heading',
  '',
  '- first item',
  '- second item',
  '',
  '1. numbered',
  '',
  '**bold** and *italic* and `inline code`',
  '',
  '[a link](https://example.com)',
  '',
  '> a quote',
  '',
  '```js',
  'const x = 1;',
  '```',
  '',
].join('\n');

const PORT = 9958 + (process.pid % 12);
const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-cprev-'));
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
  const problems = [];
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
  await send('Emulation.setDeviceMetricsOverride', { width: 1100, height: 700, deviceScaleFactor: 1, mobile: false });
  await send('Page.navigate', { url: base + '/' });
  await sleep(3500);

  // The preview is off by default; switch it on the way a reader would, by way
  // of the setting, and type through a real input event.
  const typed = await evalJs(`(() => {
    const el = document.getElementById('composer-preview');
    if (!el) return { error: 'there is no #composer-preview element' };
    if (typeof SET === 'undefined') return { error: 'the test harness did not install SET' };
    if (typeof input === 'undefined') return { error: 'the test harness did not install input' };
    if (typeof paintComposerPreview !== 'function') return { error: 'paintComposerPreview is not installed' };
    SET.composerPreview = true;
    input.value = ${JSON.stringify(SAMPLE)};
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return { ok: true, hiddenBefore: el.classList.contains('hidden') };
  })()`);
  if (!typed || typed.error) fail((typed && typed.error) || 'the page did not evaluate');
  if (!typed.hiddenBefore) fail('the preview was already showing before anything was typed');

  /* The paint is debounced, so give it a moment; the debounce is what keeps a
   * burst of keystrokes from rendering once per key. */
  await sleep(500);

  const seen = await evalJs(`(() => {
    const el = document.getElementById('composer-preview');
    const html = el.innerHTML;
    const has = (sel) => !!el.querySelector(sel);
    return {
      hidden: el.classList.contains('hidden'),
      bytes: html.length,
      heading: has('h1'),
      list: has('ul') && has('li'),
      ordered: has('ol'),
      fence: has('pre'),
      inlineCode: has('code.inline'),
      bold: has('b'),
      italic: has('i'),
      link: has('a[href]'),
      quote: has('blockquote'),
      value: input.value,
    };
  })()`);
  if (!seen) fail('the preview did not evaluate');
  if (seen.hidden) fail('the preview stayed hidden after typing markdown');
  for (const [k, label] of [
    ['heading', 'a heading'], ['list', 'a bulleted list'], ['ordered', 'a numbered list'],
    ['fence', 'a fenced code block'], ['inlineCode', 'inline code'], ['bold', 'bold'],
    ['italic', 'italic'], ['link', 'a link'], ['quote', 'a quote'],
  ]) {
    if (!seen[k]) fail(`the preview rendered no ${label}`);
  }
  ok('the preview rendered every element the issue lists');

  if (seen.value !== SAMPLE) {
    fail(`the textarea no longer holds what was typed\n       typed ${SAMPLE.length} chars, box holds ${String(seen.value).length}`);
  }
  ok('previewing left the textarea byte-identical to what was typed');

  // The command menu is the one thing in the composer that reacts to what is
  // typed rather than to the text, so it is the one most likely to be disturbed.
  await evalJs(`(() => { input.value = '/'; input.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await sleep(400);
  const slash = await evalJs(`(() => ({ menu: !!document.querySelector('.slash-menu'), value: input.value }))()`);
  if (!slash || !slash.menu) fail('the / command menu did not open with the preview in the way');
  if (!slash || slash.value !== '/') fail('typing / did not leave "/" in the box');
  ok('the / command menu still opens and the box still holds what was typed');

  // And switching it off takes the pane out of the layout entirely.
  const off = await evalJs(`(() => {
    SET.composerPreview = false;
    paintComposerPreview();
    const el = document.getElementById('composer-preview');
    return { hidden: el.classList.contains('hidden'), text: el.textContent.trim() };
  })()`);
  if (!off || !off.hidden) fail('switching the preview off left it on the page');
  if (off && off.text !== '') fail(`switching the preview off left ${off.text.length} chars of it behind`);
  ok('switching it off removes the pane and its content');

  if (problems.length) fail('the page reported: ' + problems.slice(0, 3).join(' | '));
  console.log('PASS #4 the composer previews markdown and sends exactly what was typed');
  cleanup();
  process.exit(0);
})().catch((e) => { try { cleanup(); } catch { /* gone */ } fail(e && e.stack ? e.stack : String(e)); });
