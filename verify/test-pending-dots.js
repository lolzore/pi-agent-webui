/*
 * A task in progress should be told by motion, not by a frozen "...".
 *
 * A tool card that reads "preparing edit..." with a literal ellipsis looks like
 * a page that has stopped, which is the opposite of what is happening: the call
 * is being written at that moment. The dots that already bob on the live
 * message header and on a running card do the same job in the card body.
 *
 * The wording is left alone - only the trailing ellipsis is replaced - so a
 * preview that does not end in an ellipsis is never given dots it did not ask
 * for. That second half is checked as hard as the first, because a rule that
 * only ever adds dots would pass the interesting case and still be wrong.
 *
 * Usage: node test-pending-dots.js <browserPath>
 */
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const browser = process.argv[2];
const fail = (m) => { console.error('FAIL: ' + m); process.exit(1); };
const ok = (m) => console.log('  PASS ' + m);
if (!browser || !fs.existsSync(browser)) { console.error('no browser at ' + browser); process.exit(2); }

const PORT = 9985 + (process.pid % 7);
const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-dots-'));
const child = spawn(browser, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  '--disable-extensions', '--remote-debugging-port=' + PORT, '--user-data-dir=' + userDir, 'about:blank'],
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
const BASE = process.env.TEST_BASE || 'http://127.0.0.1:3999';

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
  await send('Page.navigate', { url: BASE + '/' });
  await sleep(3500);
  for (let i = 0; i < 60; i++) { if (await evalJs("typeof setPendingBody === 'function' ? 1 : 0")) break; await sleep(250); }
  if (!await evalJs("typeof setPendingBody === 'function' ? 1 : 0")) fail('setPendingBody is not on the page');

  const out = await evalJs(`(() => {
    /* In the document, not detached: a computed style is only resolved against
     * the stylesheet once the element is actually in it, and a detached box
     * would report no animation for dots that do animate on a real card. */
    const box = document.createElement('div');
    box.className = 'tool-card';
    document.body.appendChild(box);
    const read = (text) => {
      setPendingBody(box, text);
      const dots = box.querySelector('.loading-dots .dot');
      const anim = dots ? getComputedStyle(dots).animationName : 'none';
      return { text: box.textContent, dots: box.querySelectorAll('.loading-dots .dot').length, anim };
    };
    const result = {
      ascii: read('preparing edit...'),
      unicode: read('preparing edit\\u2026'),
      trailingSpace: read('compacting session\\u2026  '),
      plain: read('editing src/app.ts'),
      midSentence: read('waiting for the agent\\u2026 to answer'),
      multiline: read('running\\nstill preparing\\u2026'),
    };
    box.remove();
    return result;
  })()`);
  for (const [k, v] of Object.entries(out)) console.log(`  ${k.padEnd(14)} text=${JSON.stringify(v.text)} dots=${v.dots} anim=${v.anim}`);

  /* Exact text, not a pattern. The three dots are '.' characters, so a correct
   * result reads "preparing edit..." - the ellipsis is now three separate
   * animated spans rather than one frozen glyph. Comparing the whole string is
   * what catches a half-removed ellipsis: leaving two dots behind in front of
   * the three animated ones also reads as "..." to a looser check, and would
   * put five dots on the card. */
  const expect = {
    ascii: 'preparing edit...',
    unicode: 'preparing edit...',
    trailingSpace: 'compacting session...',
    plain: 'editing src/app.ts',
    midSentence: 'waiting for the agent\u2026 to answer',
    multiline: 'running\nstill preparing...',
  };
  for (const [k, want] of Object.entries(expect)) {
    if (out[k].text !== want) {
      fail(`${k}: expected ${JSON.stringify(want)}, got ${JSON.stringify(out[k].text)}`);
    }
  }
  ok('the wording survives and the ellipsis is replaced, not merely appended to');

  // The three dots must actually move, not merely exist.
  for (const k of ['ascii', 'unicode', 'trailingSpace', 'multiline']) {
    const v = out[k];
    if (v.dots !== 3) fail(`${k}: expected three bobbing dots, saw ${v.dots}`);
    if (v.anim !== 'bob') fail(`${k}: the dots carry no animation (${v.anim}), so nothing moves`);
  }
  ok('the replacement dots are the same bobbing animation the rest of the UI uses');

  /* The dots must survive repeated calls. setPendingBody runs on every arguments
   * delta, and replacing the dots each time restarts the animation from zero -
   * many times inside one 1.1s cycle, so they never move. Checking the class and
   * the animation name cannot see that; comparing the node across calls can. */
  const reuse = await evalJs(`(() => {
    const box = document.createElement('div');
    box.className = 'tool-card';
    document.body.appendChild(box);
    setPendingBody(box, 'preparing edit\u2026');
    const first = box.querySelector('.loading-dots');
    const seen = [first];
    /* Every value here ends in an ellipsis, which is what a card looks like while
     * its arguments are still being written and no file has been parsed yet. A
     * value that stops ending in one legitimately clears the dots, so mixing
     * them into this check would test the wrong thing. */
    for (const t of ['preparing edit\u2026', 'preparing edit\u2026', 'preparing edit  \u2026']) {
      setPendingBody(box, t);
      seen.push(box.querySelector('.loading-dots'));
    }
    const out = {
      sameNode: seen.every((n) => n === first),
      texts: box.textContent,
      dots: box.querySelectorAll('.loading-dots .dot').length,
    };
    box.remove();
    return out;
  })()`);
  console.log('  across 4 calls    -> sameNode=' + reuse.sameNode + ' dots=' + reuse.dots + ' text=' + JSON.stringify(reuse.texts));
  if (!reuse.sameNode) fail('the dots were rebuilt on each call, so the animation restarts and never advances');
  ok('the dots are reused across calls, so the animation keeps running while arguments stream');
  if (reuse.dots !== 3) fail(`repeated calls accumulated dots: ${reuse.dots}`);
  ok('repeated calls do not accumulate dots');

  // And the rule must not over-reach.
  for (const k of ['plain', 'midSentence']) {
    const v = out[k];
    if (v.dots !== 0) fail(`${k}: text that does not END in an ellipsis got dots anyway`);
    if (/bob/.test(v.anim || '')) fail(`${k}: an unasked-for animation appeared`);
  }
  ok('text that does not end in an ellipsis is left exactly as it was');

  ws.close(); cleanup(); process.exit(0);
})().catch((e) => { cleanup(); fail(e && e.stack ? e.stack : String(e)); });