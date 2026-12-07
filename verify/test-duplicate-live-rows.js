/*
 * Sending the same message text twice used to lose the second copy.
 *
 * A message that has just been sent exists only in the DOM until pi writes it to the
 * session file, so refreshMessages() re-appends it after every rebuild.
 * The carry-over decided whether to keep a row by asking "is this text already on
 * screen?" - a question with no count behind it. Send the same text twice, the file
 * carries one copy, and that single answer spoke for BOTH rows: both were treated as
 * already present and both were dropped. Two messages sent, one on screen.
 *
 * The carry-over now counts what the rebuild drew and lets each row consume one, so
 * N sent messages stay visible until the file carries N of them.
 *
 * Usage: node test-duplicate-live-rows.js <baseUrl> <browserPath>
 */
'use strict';
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const base = process.argv[2];
const browser = process.argv[3];
const TEXT = 'DUPLICATE TEXT';
const fail = (m) => { console.error('FAIL: ' + m); process.exit(1); };
const ok = (m) => console.log('  PASS ' + m);
if (!base) { console.error('usage: node test-duplicate-live-rows.js <baseUrl> <browserPath>'); process.exit(2); }
if (!browser || !fs.existsSync(browser)) { console.error('no browser at ' + browser); process.exit(2); }

const PORT = 9951 + (process.pid % 7);
const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-duprows-'));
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
  http.get(base + p, (r) => {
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
  const A = path.join(sessionDir, 'dup-live-rows.jsonl');
  const head = JSON.stringify({ type: 'session', name: 'dup' }) + '\n' +
    JSON.stringify({ type: 'message', id: 'm1', timestamp: new Date().toISOString(), message: { role: 'user', content: 'an earlier message' } }) + '\n';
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
  await send('Page.navigate', { url: base + '/' });
  await sleep(3000);
  for (let i = 0; i < 60; i++) {
    if (await evalJs("typeof sendPrompt === 'function' && typeof refreshMessages === 'function' ? 1 : 0")) break;
    await sleep(250);
  }

  /* Probe helpers, installed once so every step measures the same things. */
  const HELPERS = `
    const rows = () => [...document.querySelectorAll('#chat .msg.user[data-live="1"]')].map((r) => r.textContent.trim());
    const count = () => [...document.querySelectorAll('#chat .msg.user .bubble')]
      .filter((b) => b.textContent.trim() === ${JSON.stringify(TEXT)}).length;
  `;

  // Step 1: send the same text twice, the way two quick sends land.
  const step1 = await jsonAsync(`(async () => {
    ${HELPERS}
    const real = rpc;
    rpc = () => Promise.resolve({});            // accept the send; nothing goes to the agent
    S.viewSession = null;
    S.state.sessionFile = ${JSON.stringify(A)};
    await refreshMessages();
    document.getElementById('input').value = '';
    sendPrompt(${JSON.stringify(TEXT)}, [], 'steer', true);
    await new Promise((r) => setTimeout(r, 60));
    document.getElementById('input').value = '';
    sendPrompt(${JSON.stringify(TEXT)}, [], 'steer', true);
    await new Promise((r) => setTimeout(r, 60));
    const live = rows(), onScreen = count();
    rpc = real;
    return { live: live.length, onScreen };
  })()`);
  console.log('  after sending it twice      : ' + JSON.stringify(step1));

  if (step1.live !== 2) fail(`expected two live rows after two sends, saw ${step1.live} - the harness is not set up, so nothing below means anything`);
  if (step1.onScreen !== 2) fail(`expected both messages on screen after sending, saw ${step1.onScreen}`);
  ok('both sends are drawn');

  // Step 2: pi writes ONE of the two to the session file.
  fs.appendFileSync(A, JSON.stringify({
    type: 'message', id: 'm2', parentId: 'm1', timestamp: new Date().toISOString(),
    message: { role: 'user', content: [{ type: 'text', text: TEXT }] },
  }) + '\n');

  // Step 3: a rebuild. The file carries one copy; one live row must remain.
  const step3 = await jsonAsync(`(async () => {
    ${HELPERS}
    await refreshMessages();
    const live = rows(), onScreen = count();
    for (const r of document.querySelectorAll('#chat .msg.user[data-live="1"]')) r.remove();
    return { live: live.length, onScreen };
  })()`);
  console.log('  after the file carries one  : ' + JSON.stringify(step3));

  if (step3.onScreen !== 2) {
    fail(`the file carries ONE copy but only ${step3.onScreen} is on screen - the second send was silently dropped, which is the bug`);
  }
  ok('a rebuild keeps the send the file has not carried yet');

  if (step3.live !== 1) {
    fail(`expected exactly one row still carried from the DOM, saw ${step3.live}`);
  }
  ok('exactly one row is carried across, not both');

  // Step 4: the file catches up. Both copies now come from the file and no row is carried.
  fs.appendFileSync(A, JSON.stringify({
    type: 'message', id: 'm3', parentId: 'm2', timestamp: new Date().toISOString(),
    message: { role: 'user', content: [{ type: 'text', text: TEXT }] },
  }) + '\n');
  const step4 = await jsonAsync(`(async () => {
    ${HELPERS}
    await refreshMessages();
    const live = rows(), onScreen = count();
    for (const r of document.querySelectorAll('#chat .msg.user[data-live="1"]')) r.remove();
    return { live: live.length, onScreen };
  })()`);
  console.log('  after the file carries both : ' + JSON.stringify(step4));

  if (step4.onScreen !== 2) fail(`expected both from the file once it has them, saw ${step4.onScreen}`);
  ok('once the file carries both, both still show');
  if (step4.live !== 0) fail(`expected no rows carried from the DOM once the file has them, saw ${step4.live}`);
  ok('the carry-over stops once the file is the source of truth');

  if (problems.length) fail(problems.slice(0, 3).join(' | '));
  ws.close(); cleanup(); removeFile();
  process.exit(0);
})().catch((e) => { cleanup(); fail(e && e.stack ? e.stack : String(e)); });