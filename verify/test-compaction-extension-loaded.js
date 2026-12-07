/*
 * Issue #292: the bridge must actually load the compaction-thinking extension
 * for a real pi command. A stub named `pi` records its argv and delegates to the
 * mock agent; the bridge should append --extension bridge/compaction-thinking.js.
 *
 * Usage: node test-compaction-extension-loaded.js
 */
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

if (process.platform === 'win32') {
  console.log('  SKIP (POSIX stub test)');
  process.exit(77);
}

const ROOT = path.resolve(__dirname, '..');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-compact-ext-'));
const bin = path.join(scratch, 'bin');
const agent = path.join(scratch, 'agent');
const sessions = path.join(scratch, 'sessions');
const workspace = path.join(scratch, 'workspace');
const home = path.join(scratch, 'home');
const argsFile = path.join(scratch, 'args.txt');
for (const d of [bin, agent, sessions, workspace, home]) fs.mkdirSync(d, { recursive: true });
const stub = path.join(bin, 'pi');
fs.writeFileSync(stub, `#!/bin/sh\nprintf '%s\\n' "$@" > "$PI_ARGS_FILE"\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(path.join(ROOT, 'bridge', 'mock_agent.js'))} "$@"\n`);
fs.chmodSync(stub, 0o755);
const port = 24000 + (process.pid % 400);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let bridge = null;
const cleanup = () => {
  try { if (bridge) bridge.kill('SIGKILL'); } catch { /* gone */ }
  try { fs.rmSync(scratch, { recursive: true, force: true }); } catch { /* gone */ }
};
process.on('exit', cleanup);
const getJson = (p) => new Promise((res, rej) => {
  const req = http.get({ host: '127.0.0.1', port, path: p, timeout: 1500 }, (r) => {
    let b = ''; r.setEncoding('utf8'); r.on('data', (c) => { b += c; });
    r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } });
  });
  req.on('timeout', () => req.destroy(new Error('timeout')));
  req.on('error', rej);
});

(async () => {
  bridge = spawn(process.execPath, [path.join(ROOT, 'bridge', 'server.js')], {
    cwd: ROOT,
    env: Object.assign({}, process.env, {
      HOME: home,
      PI_AGENT_DIR: agent,
      PI_CODING_AGENT_DIR: agent,
      PI_CODING_AGENT_SESSION_DIR: sessions,
      PI_SESSION_DIR: sessions,
      WORKSPACE_DIR: workspace,
      PI_WEBUI_SETTINGS: path.join(scratch, 'webui.json'),
      PI_WEBUI_LAST_SESSION: path.join(scratch, 'last.json'),
      PI_COMMAND: `${stub} --mode rpc`,
      PI_ARGS_FILE: argsFile,
      PI_LLAMA_SCAN: 'off',
      PORT: String(port),
    }),
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let err = '';
  bridge.stderr.on('data', (c) => { err += c; });
  const t0 = Date.now();
  let ready = false;
  while (Date.now() - t0 < 12000) {
    try { const d = await getJson('/api/health'); if (d && d.ok) { ready = true; break; } } catch { /* not up */ }
    await sleep(100);
  }
  if (!ready) throw new Error('bridge never came up\n' + err.slice(-500));
  // The bridge starts the agent when the first WebSocket client connects.
  const WS = require('./ws-min.js');
  const ws = new WS(`ws://127.0.0.1:${port}/ws`);
  await ws.open();
  // The stub records its argv as it starts; give it a moment to flush.
  for (let i = 0; i < 30 && !fs.existsSync(argsFile); i++) await sleep(50);
  if (!fs.existsSync(argsFile)) throw new Error('the stub pi was never started');
  const args = fs.readFileSync(argsFile, 'utf8').split(/\r?\n/).filter(Boolean);
  const exts = [];
  for (let i = 0; i < args.length - 1; i++) if (args[i] === '--extension') exts.push(args[i + 1]);
  if (!exts.some((p) => /compaction-thinking\.js$/.test(p))) {
    throw new Error('the bridge did not pass the compaction-thinking extension: ' + JSON.stringify(args));
  }
  if (!exts.some((p) => /bash-timeout\.js$/.test(p))) {
    throw new Error('the bridge did not pass the bash-timeout extension: ' + JSON.stringify(args));
  }
  console.log('  PASS the bridge loads the compaction-thinking and bash-timeout extensions');
  try { ws.close(); } catch { /* gone */ }
  bridge.kill('SIGKILL');
  cleanup();
  process.exit(0);
})().catch((e) => { cleanup(); console.error('FAIL: ' + (e.stack || e)); process.exit(1); });
