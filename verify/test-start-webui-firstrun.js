/*
 * First-run start-webui.sh must start the bridge without asking where pi lives.
 *
 * The pi location is asked once by the WebUI setup and saved in
 * bridge/agent-source.txt. The launcher no longer prints a "Where does your pi
 * agent run?" prompt or writes the choice itself, so the very first launch
 * (before any agent-source.txt exists) goes straight to the bridge and leaves
 * the file for the WebUI setup to create.
 *
 * This runs the real launcher with a scratch source file and a fake `node`
 * that prints a marker instead of starting the server.
 *
 * Usage: node test-start-webui-firstrun.js
 */
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
if (process.platform === 'win32') {
  console.log('  SKIP first-run launcher test is for the POSIX start-webui.sh');
  process.exit(0);
}

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-start-firstrun-'));
const bin = path.join(scratch, 'bin');
const sourceFile = path.join(scratch, 'agent-source.txt');
fs.mkdirSync(bin, { recursive: true });
// The real launcher runs `node server.js`; this keeps the test from opening a
// port, and the marker proves execution got past startup and launched the bridge.
fs.writeFileSync(path.join(bin, 'node'), '#!/bin/sh\necho "FAKE_BRIDGE_STARTED"\necho "PI_COMMAND=${PI_COMMAND:-}"\nsleep 60\n', { mode: 0o755 });

let child = null;
let out = '';
const cleanup = () => {
  try { if (child) process.kill(-child.pid, 'SIGTERM'); } catch { /* gone */ }
  try { child && child.kill(); } catch { /* gone */ }
  try { fs.rmSync(scratch, { recursive: true, force: true }); } catch { /* gone */ }
};
process.on('exit', cleanup);

(async () => {
  child = spawn('bash', [path.join(ROOT, 'start-webui.sh')], {
    cwd: ROOT,
    detached: true,
    env: (() => {
      const env = Object.assign({}, process.env, {
        PATH: bin + path.delimiter + process.env.PATH,
        PI_WEBUI_SOURCE_FILE: sourceFile,
        PI_WEBUI_SKIP_BUILD: '1',
        WORKSPACE_DIR: scratch,
        PORT: '37992',
      });
      // The ambient PI_* of the developer session (PI_COMMAND etc.) must not
      // make a fresh first run look configured.
      for (const k of Object.keys(env)) if (/^PI_/.test(k) && !['PI_WEBUI_SOURCE_FILE', 'PI_WEBUI_SKIP_BUILD'].includes(k)) delete env[k];
      return env;
    })(),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  delete child.stdin; // no input is expected or accepted
  child.stdout.on('data', (c) => { out += c; });
  child.stderr.on('data', (c) => { out += c; });
  child.on('error', (e) => { out += `\nspawn error: ${e.message}`; });

  const waitFor = async (re, ms) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      if (re.test(out)) return true;
      if (child.exitCode != null || child.signalCode) return false;
      await sleep(100);
    }
    return re.test(out);
  };

  if (!await waitFor(/FAKE_BRIDGE_STARTED/, 8000)) {
    const code = child.exitCode != null ? ` (exit ${child.exitCode})` : '';
    throw new Error('the launcher did not start the bridge on a fresh install' + code + ':\n' + out);
  }
  if (/Where does your pi|Select \[1\/2\]|switch_pi_agent_source/.test(out)) {
    throw new Error('the launcher still prompts or mentions a terminal pi-location choice:\n' + out);
  }
  if (fs.existsSync(sourceFile)) throw new Error('the launcher wrote agent-source.txt before the WebUI setup did');
  if (!/Starting the Pi Agent WebUI/.test(out)) throw new Error('the launcher did not print its start line:\n' + out);
  if (/PI_COMMAND=.+/.test(out)) throw new Error('the launcher forced PI_COMMAND on a fresh install:\n' + out);
  console.log('  first run: asked nothing, wrote no agent-source.txt, and started the bridge');
  console.log('  PASS start-webui.sh starts straight into the WebUI without a terminal pi-location prompt');
  cleanup();
  process.exit(0);
})().catch((e) => { cleanup(); console.error('FAIL: ' + (e && e.message ? e.message : e)); process.exit(1); });
