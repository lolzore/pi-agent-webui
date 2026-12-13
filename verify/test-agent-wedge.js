/*
 * #17: an agent that stops answering must not take the WebUI down with it.
 *
 * Before this, a wedged pi was invisible. The page's heartbeat asks the *bridge*
 * over HTTP, and a bridge whose agent has gone silent is still perfectly healthy,
 * so nothing noticed: every RPC queued behind a process that was not replying,
 * model / thinking / instance switching all went dead together because they share
 * that one pipe, and nothing recovered - a socket that is alive but silent never
 * closes, and it is closing that starts the page's reconnect. A reload was the
 * only way out.
 *
 * This wedges the agent for real: mock_agent has a `mock_wedge` command that
 * makes it stop answering while staying alive, which is the shape of the failure.
 * The bridge forwards client commands straight through, so the check can arrange
 * it over the same socket the page uses.
 *
 * The probe timings are shortened through their env overrides so this runs in
 * seconds instead of waiting out a couple of minutes at production values.
 *
 * Usage: node test-agent-wedge.js
 */
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const PORT = 4850 + (process.pid % 200);
const T = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-agent-wedge-'));

const fail = (m) => { console.error('FAIL: ' + m); cleanup(); process.exit(1); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let bridge = null;
let ws = null;
function cleanup() {
  if (ws) { try { ws.close(); } catch { /* gone */ } }
  if (bridge) { try { bridge.kill('SIGKILL'); } catch { /* gone */ } }
  try { fs.rmSync(T, { recursive: true, force: true }); } catch { /* gone */ }
}
process.on('exit', cleanup);

const get = (p) => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port: PORT, path: p, timeout: 8000 }, (res) => {
    let b = '';
    res.setEncoding('utf8');
    res.on('data', (c) => { b += c; });
    res.on('end', () => { let d = null; try { d = JSON.parse(b); } catch { /* text */ } resolve({ status: res.statusCode, d }); });
  }).on('timeout', function () { this.destroy(new Error('timeout')); }).on('error', reject);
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
      // Seconds instead of minutes. The shipped defaults are 30s / 20s / 2.
      PI_AGENT_PROBE_EVERY_MS: '500',
      PI_AGENT_PROBE_TIMEOUT_MS: '300',
      PI_AGENT_PROBE_MISSES: '2',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let err = '';
  bridge.stderr.on('data', (c) => { err += c; });
  for (let i = 0; i < 60; i++) {
    try { if ((await get('/api/health')).status === 200) break; } catch { /* not yet */ }
    await sleep(200);
  }
  if ((await get('/api/health')).status !== 200) fail('the bridge never came up' + (err ? '\n' + err.slice(-500) : ''));

  // Connecting a client is what starts the agent.
  const WS = require('./ws-min.js');
  ws = new WS(`ws://127.0.0.1:${PORT}/ws`);
  const seen = [];
  ws.onmessage = (raw) => { let m; try { m = JSON.parse(raw); } catch { return; } seen.push(m); };
  await ws.open();

  let reqId = 0;
  const call = (type, extra) => {
    const id = `req-${++reqId}`;
    ws.send(JSON.stringify({ type, id, ...extra }));
    return id;
  };
  const waitFor = async (pred, ms, what) => {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      for (let i = 0; i < seen.length; i++) {
        if (pred(seen[i], i)) return seen[i];
      }
      await sleep(50);
    }
    fail(`timed out after ${ms}ms waiting for ${what}`);
  };

  // Let the agent finish coming up, so the probe sees it idle rather than resuming.
  await waitFor((m) => m.bridge === 'agent_started', 15000, 'the agent to start');
  await sleep(1200);

  // A call that is answered proves the pipe works before anything is broken.
  const before = call('get_state');
  await waitFor((m) => m.bridge === 'rpc' && m.payload && m.payload.id === before, 10000, 'a first get_state to be answered');
  console.log('  the agent answers before anything is broken');

  // Now wedge it, and put a call behind the silence.
  call('mock_wedge');
  await sleep(150);
  const hung = call('get_state');
  await sleep(150);
  if (seen.some((m) => m.bridge === 'rpc' && m.payload && m.payload.id === hung)) {
    fail('the wedged agent answered a call, so this check is not testing a wedge');
  }

  /* The three things that have to be true. */
  const wedged = await waitFor(
    (m) => m.bridge === 'agent_wedged',
    30000,
    'the bridge to notice the agent had stopped answering',
  );
  console.log(`  the bridge noticed: ${JSON.stringify(wedged.reason)}`);

  // A hung call must be answered with a reason, not left to sit out its timeout.
  const failed = await waitFor(
    (m) => m.bridge === 'rpc' && m.payload && m.payload.id === hung && m.payload.success === false,
    10000,
    'the call behind the silence to be failed',
  );
  if (!failed.payload.error) fail('the failed call carried no reason');
  console.log(`  the call behind the silence was failed: ${JSON.stringify(failed.payload.error)}`);

  // And it recovers without the page doing anything. A call made while the agent
  // is briefly down is answered with an error straight away - that is deliberate,
  // it is what stops a caller sitting out a timeout - so wait for the restart to
  // land before asking anything of it.
  const atWedge = seen.indexOf(wedged);
  await waitFor((m, i) => i > atWedge && m.bridge === 'agent_started', 30000, 'the agent to be brought back');
  await sleep(800);
  const after = call('get_state');
  await waitFor(
    (m) => m.bridge === 'rpc' && m.payload && m.payload.id === after && m.payload.success === true,
    30000,
    'the agent to answer again after the restart',
  );
  console.log('  the agent answers again after the restart, with no page reload');

  // The restart is a fresh child, so it must not still be wedged - and the page
  // must have been told, rather than being left with controls that do nothing.
  const resumes = seen.filter((m) => m.bridge === 'agent_started' || m.bridge === 'session_resumed').length;
  if (resumes < 2) fail(`the agent was never brought back (only ${resumes} start/resume notices)`);

  console.log('PASS #17 a silent agent is noticed, its callers are failed, and it recovers');
  cleanup();
  process.exit(0);
})().catch((e) => fail(e && e.stack ? e.stack : String(e)));
