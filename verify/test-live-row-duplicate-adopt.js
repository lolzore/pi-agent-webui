/*
 * A send that pi has taken but the session file has not written yet was drawn twice.
 *
 * Two independent paths both exist to cover the gap between "sent" and "in the
 * file". The carry-over keeps the DOM row that sendPrompt drew. adopt() draws
 * whatever pi's get_messages holds that the file on disk does not. For the same
 * message, in the same window, those are the same message - and neither knows
 * about the other, so both draw it and the transcript shows the message twice,
 * the second copy landing at the bottom of the chat.
 *
 * A reload rebuilds from the file alone: adopt() finds nothing newer than the
 * file, the live row has nothing to carry, and the message appears once. That
 * the reload is the cure is the tell - the file was always right, the DOM was not.
 *
 * Usage: node test-live-row-duplicate-adopt.js <browserPath>
 */
'use strict';
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const browser = process.argv[2];
/* The cases that matter are the ones a real message actually looks like. A
 * previous version of this check used one plain single-line string, which is the
 * only shape where comparing the row's rendered bubble against pi's source text
 * happens to work - so it passed while every other shape doubled the message. */
const CASES = [
  ['plain single line', 'a plain message'],
  ['line break', 'line one\nline two'],
  ['code span', 'use `code` here'],
  ['bold and italic', '**bold** and *italic*'],
  ['ordered list', '1. first\n2. second'],
  ['fenced code', 'before\n```\nconst x = 1;\n```\nafter'],
  ['a link', 'see [the docs](https://example.test/x)'],
];
const fail = (m) => { console.error('FAIL: ' + m); process.exit(1); };
const ok = (m) => console.log('  PASS ' + m);
if (!browser || !fs.existsSync(browser)) { console.error('no browser at ' + browser); process.exit(2); }

/* The bridge under test. Started by the caller, as verify-matrix does. */
const BASE = process.env.TEST_BASE || 'http://127.0.0.1:3999';

const PORT = 9961 + (process.pid % 7);
const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-adopt-'));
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
const getText = (p) => new Promise((res, rej) => {
  http.get(BASE + p, (r) => {
    let b = ''; r.setEncoding('utf8'); r.on('data', (c) => { b += c; });
    r.on('end', () => res({ status: r.statusCode, body: b }));
  }).on('error', rej);
});

(async () => {
  let ver = null;
  for (let i = 0; i < 100; i++) { try { ver = await getJson('/json/version'); break; } catch { await sleep(150); } }
  if (!ver) fail('browser never came up\n' + stderr.slice(-400));

  const cfg = await getText('/api/config');
  let sessionDir = null;
  try { sessionDir = JSON.parse(cfg.body).sessionDir; } catch { /* reported below */ }
  if (!sessionDir) fail('could not ask the bridge where its session dir is: ' + cfg.body.slice(0, 120));
  const A = path.join(sessionDir, 'adopt-dup.jsonl');
  const head = JSON.stringify({ type: 'session', name: 'adopt' }) + '\n' +
    JSON.stringify({ type: 'message', id: 'm1', timestamp: new Date(Date.now() - 60000).toISOString(), message: { role: 'user', content: 'an earlier message' } }) + '\n';
  fs.writeFileSync(A, head);
  const removeFile = () => { try { fs.rmSync(A, { force: true }); } catch { /* gone */ } };
  process.on('exit', removeFile);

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
  const jsonAsync = async (expr) => JSON.parse(await evalJs(`(async () => JSON.stringify(await (${expr})))()`));

  await send('Runtime.enable');
  await send('Page.enable');
  await send('Page.navigate', { url: BASE + '/' });
  await sleep(3000);
  for (let i = 0; i < 60; i++) {
    if (await evalJs("typeof sendPrompt === 'function' && typeof refreshMessages === 'function' ? 1 : 0")) break;
    await sleep(250);
  }

  /* pi holds the message; the file does not. That is the whole window this is about. */
  const out = await jsonAsync(`(async () => {
    const A = ${JSON.stringify(A)};
    const CASES = ${JSON.stringify(CASES)};
    const real = rpc;
    /* get_messages answers with the message pi has taken but has not written to
     * the file yet - newer than anything on disk. */
    rpc = (cmd) => {
      if (cmd && cmd.type === 'get_messages') {
        return Promise.resolve({ messages: CASES.map(([label, text]) => (
          { role: 'user', content: [{ type: 'text', text }], timestamp: new Date(Date.now() + 5000).toISOString() })) });
      }
      return Promise.resolve({});
    };
    S.viewSession = null;
    S.isStreaming = false;          // adopt() declines to draw while a turn is live
    S.state.sessionFile = A;
    await refreshMessages();
    document.getElementById('input').value = '';
    /* Send each shape, the way a person would send it. */
    for (const [label, text] of CASES) {
      document.getElementById('input').value = '';
      sendPrompt(text, [], 'steer', true);
      await new Promise((r) => setTimeout(r, 40));
    }
    await new Promise((r) => setTimeout(r, 120));
    await refreshMessages();
    /* give adopt()'s .then() a chance to run */
    await new Promise((r) => setTimeout(r, 250));
    /* Counted, not matched against text. Comparing a bubble's rendered text with
     * pi's source text is exactly the mistake being fixed, so repeating it here
     * would hide it. What is unambiguous: seven messages were sent, pi answered
     * with all seven, and the file has none of them - so seven rows is correct and
     * fourteen is the double draw. */
    const sent = CASES.length;
    const rows = document.querySelectorAll('#chat .msg.user').length;
    const live = document.querySelectorAll('#chat .msg.user[data-live="1"]').length;
    rpc = real;
    for (const r of document.querySelectorAll('#chat .msg.user[data-live="1"]')) r.remove();
    return { sent, rows, live };
  })()`);
  console.log(`  ${out.sent} sent, ${out.rows} on screen, ${out.live} still carried from the DOM`);

  /* The session file seeds one message of its own, so that one is expected on
   * screen alongside the seven that were sent. */
  const seeded = 1;
  const want = out.sent + seeded;
  if (out.rows !== want) {
    fail(`${out.sent} messages were sent and pi answered with all ${out.sent}, plus ${seeded} already in the file, `
      + `so ${want} should be on screen but ${out.rows} are - `
      + (out.rows > want
        ? 'the carried rows were not retired, so messages pi has taken are drawn a second time'
        : 'some messages are missing entirely'));
  }
  ok('each send pi has taken but not written is on screen exactly once');
  if (out.live !== 0) fail(`${out.live} row(s) were still carried from the DOM after pi answered with every one of them`);
  ok('every carried row is retired once pi answers with it');

  if (problems.length) fail(problems.slice(0, 3).join(' | '));
  ws.close(); cleanup(); removeFile();
  process.exit(0);
})().catch((e) => { cleanup(); fail(e && e.stack ? e.stack : String(e)); });