/*
 * Issue #294: the agent the bridge starts must not send pi's install/update
 * telemetry, and must not call pi.dev for the latest version, unless the
 * operator explicitly opted in.
 *
 * The bridge owns the child environment, so this starts a real bridge whose
 * PI_COMMAND is a stub that records what it was given. No model is called.
 *
 * Usage: node test-agent-env.js
 */
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-agent-env-'));
const stub = path.join(scratch, 'agent-stub.js');
const envOut = path.join(scratch, 'env.json');
fs.writeFileSync(stub, [
  "'use strict';",
  "require('fs').writeFileSync(process.env.ENV_OUT, JSON.stringify(process.env));",
  "setInterval(() => {}, 1000);",
  '',
].join('\n'));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const getJson = (port, p) => new Promise((res, rej) => {
  const req = http.get({ host: '127.0.0.1', port, path: p, timeout: 1500 }, (r) => {
    let b = ''; r.setEncoding('utf8'); r.on('data', (c) => { b += c; });
    r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } });
  });
  req.on('timeout', () => req.destroy(new Error('timeout')));
  req.on('error', rej);
});

async function run(overrides) {
  const port = 25500 + (process.pid % 300);
  try { fs.rmSync(envOut, { force: true }); } catch { /* gone */ }
  const env = Object.assign({}, process.env, {
    PI_AGENT_DIR: path.join(scratch, 'agent'),
    PI_CODING_AGENT_DIR: path.join(scratch, 'agent'),
    PI_CODING_AGENT_SESSION_DIR: path.join(scratch, 'sessions'),
    PI_SESSION_DIR: path.join(scratch, 'sessions'),
    WORKSPACE_DIR: path.join(scratch, 'workspace'),
    PI_WEBUI_SETTINGS: path.join(scratch, `settings-${port}.json`),
    PI_WEBUI_LAST_SESSION: path.join(scratch, `last-${port}.json`),
    PI_COMMAND: `node "${stub}"`,
    PI_LLAMA_SCAN: 'off',
    ENV_OUT: envOut,
    PORT: String(port),
  }, overrides);
  // `PI_TELEMETRY: undefined` means "not set in the parent either"; spawn would
  // otherwise inherit a developer's own opt-in and the default would not be tested.
  for (const [key, value] of Object.entries(overrides || {})) {
    if (value === undefined) delete env[key];
  }
  const bridge = spawn(process.execPath, [path.join(ROOT, 'bridge', 'server.js')], {
    cwd: ROOT, env, stdio: ['ignore', 'ignore', 'pipe'],
  });
  let err = '';
  bridge.stderr.on('data', (c) => { err += c; });
  try {
    for (let i = 0; i < 120; i++) {
      try { const d = await getJson(port, '/api/health'); if (d && d.ok) break; } catch { /* not up */ }
      await sleep(100);
    }
    // The bridge starts the agent when the first WebSocket client connects.
    const WS = require('./ws-min.js');
    const ws = new WS(`ws://127.0.0.1:${port}/ws`);
    await ws.open();
    for (let i = 0; i < 120 && !fs.existsSync(envOut); i++) await sleep(50);
    try { ws.close(); } catch { /* gone */ }
    if (!fs.existsSync(envOut)) throw new Error('the stub agent was never started\n' + err.slice(-500));
    return JSON.parse(fs.readFileSync(envOut, 'utf8'));
  } finally {
    try { bridge.kill('SIGKILL'); } catch { /* gone */ }
    await sleep(120);
  }
}

(async () => {
  const defaults = await run({ PI_TELEMETRY: undefined, PI_SKIP_VERSION_CHECK: undefined });
  if (defaults.PI_TELEMETRY !== '0') throw new Error('PI_TELEMETRY was not forced off: ' + defaults.PI_TELEMETRY);
  if (defaults.PI_SKIP_VERSION_CHECK !== '1') throw new Error('PI_SKIP_VERSION_CHECK was not set: ' + defaults.PI_SKIP_VERSION_CHECK);

  // An explicit choice by the operator wins (docker compose can pass it through).
  const optedIn = await run({ PI_TELEMETRY: '1', PI_SKIP_VERSION_CHECK: '0' });
  if (optedIn.PI_TELEMETRY !== '1') throw new Error('an explicit PI_TELEMETRY was overridden: ' + optedIn.PI_TELEMETRY);
  if (optedIn.PI_SKIP_VERSION_CHECK !== '0') throw new Error('an explicit PI_SKIP_VERSION_CHECK was overridden: ' + optedIn.PI_SKIP_VERSION_CHECK);

  console.log('  PASS #294 the agent gets PI_TELEMETRY=0 and no version check by default; an explicit choice wins');
  fs.rmSync(scratch, { recursive: true, force: true });
})().catch((e) => {
  try { fs.rmSync(scratch, { recursive: true, force: true }); } catch { /* gone */ }
  console.error('FAIL: ' + (e.stack || e));
  process.exit(1);
});
