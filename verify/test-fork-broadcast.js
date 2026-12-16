/*
 * #5: a fork has to reach the windows that did not ask for it.
 *
 * The bridge runs ONE agent for every connected page, so a session that one
 * window rebranched is the session all of them are in. A fork's answer used to go
 * only to the socket that asked, which left the others showing a branch that was
 * no longer active - and with the edit-and-resend affordance on agent responses
 * (issue #5), forking is something a reader now does from a transcript row
 * rather than from a deliberate menu.
 *
 * This opens two sockets and checks the second one hears about the first one's
 * fork, and that the window which asked is not told something it already knows.
 *
 * Usage: node test-fork-broadcast.js
 */
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const PORT = 4870 + (process.pid % 120);
const T = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-fork-bcast-'));

const fail = (m) => { console.error('FAIL: ' + m); cleanup(); process.exit(1); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const sockets = [];
let bridge = null;
function cleanup() {
  for (const ws of sockets) { try { ws.close(); } catch { /* gone */ } }
  if (bridge) { try { bridge.kill('SIGKILL'); } catch { /* gone */ } }
  try { fs.rmSync(T, { recursive: true, force: true }); } catch { /* gone */ }
}
process.on('exit', cleanup);

const get = (p) => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port: PORT, path: p, timeout: 8000 }, (res) => {
    res.resume();
    res.on('end', () => resolve(res.statusCode));
  }).on('error', reject);
});

(async () => {
  bridge = spawn(process.execPath, ['bridge/server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(PORT),
      PI_COMMAND: `node ${path.join(ROOT, 'bridge', 'mock_agent.js')}`,
      PI_SESSION_DIR: path.join(T, 'sessions'),
      PI_CODING_AGENT_SESSION_DIR: path.join(T, 'sessions'),
      PI_AGENT_DIR: path.join(T, 'agent'),
      PI_CODING_AGENT_DIR: path.join(T, 'agent'),
      WORKSPACE_DIR: path.join(T, 'workspace'),
      PI_WEBUI_SETTINGS: path.join(T, 'settings.json'),
      PI_WEBUI_LAST_SESSION: path.join(T, 'last.json'),
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let err = '';
  bridge.stderr.on('data', (c) => { err += c; });
  for (let i = 0; i < 60; i++) {
    try { if ((await get('/api/health')) === 200) break; } catch { /* not yet */ }
    await sleep(200);
  }
  if ((await get('/api/health')) !== 200) fail('the bridge never came up' + (err ? '\n' + err.slice(-500) : ''));

  const WS = require('./ws-min.js');
  const open = async () => {
    const ws = new WS(`ws://127.0.0.1:${PORT}/ws`);
    const seen = [];
    ws.onmessage = (raw) => { let m; try { m = JSON.parse(raw); } catch { return; } seen.push(m); };
    await ws.open();
    sockets.push(ws);
    return { ws, seen };
  };
  const waitFor = async (list, pred, ms, what) => {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      if (list.some(pred)) return true;
      await sleep(50);
    }
    fail(`timed out after ${ms}ms waiting for ${what}`);
  };

  const a = await open();
  const b = await open();
  await sleep(600);   // the second socket joins the fan-out

  let reqId = 0;
  const call = (who, type, extra) => {
    const id = `req-${++reqId}`;
    who.ws.send(JSON.stringify({ type, id, ...extra }));
    return id;
  };

  // A user message has to exist before there is an entry to fork at.
  const p = call(a, 'prompt', { message: 'hello' });
  await waitFor(a.seen, (m) => m.bridge === 'rpc' && m.payload && m.payload.id === p, 20000, 'the prompt to be answered');

  const f = call(a, 'fork', { entryId: 'u0' });
  const answered = await waitFor(a.seen, (m) => m.bridge === 'rpc' && m.payload && m.payload.id === f, 20000, 'the fork to be answered');
  const forkReply = a.seen.find((m) => m.bridge === 'rpc' && m.payload && m.payload.id === f);
  if (!forkReply.payload.success) fail(`the mock refused the fork: ${forkReply.payload.error}`);
  if (!answered) fail('unreachable');

  /* The window that did not ask is the one that matters. */
  await waitFor(b.seen, (m) => m.bridge === 'session_forked', 10000, 'the other window to hear about the fork');
  console.log('  the window that did not ask was told about the fork');

  /* ... and the one that did is not told something it already knows. */
  const toldItself = a.seen.some((m) => m.bridge === 'session_forked');
  if (toldItself) fail('the window that asked was told about its own fork as well');
  console.log('  the window that asked was not told twice');

  console.log('PASS #5 a fork reaches every other connected window');
  cleanup();
  process.exit(0);
})().catch((e) => fail(e && e.stack ? e.stack : String(e)));
