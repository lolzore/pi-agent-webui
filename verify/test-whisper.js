/*
 * Local Whisper STT: start on demand, reuse when ready, transcribe, and ship
 * the Windows Visual C++ runtime DLLs next to the downloaded server.
 *
 * A fresh Windows 10 install does not have MSVCP140/VCRUNTIME140/VCOMP140, so
 * whisper-server.exe exited immediately and the UI only said "the server did
 * not come up". The bridge now copies the four redistributable DLLs from
 * bridge/win-runtime beside the server binary before spawning it. This test
 * checks that copy path directly, and runs the real bridge /api/whisper-start,
 * /api/whisper-status and /api/transcribe flow against a fake local server.
 *
 * Usage: node test-whisper.js
 */
'use strict';
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');

const ROOT = path.resolve(__dirname, '..');
const PORT = 28300 + (process.pid % 150);
const WPORT = 18300 + (process.pid % 150);
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-whisper-'));
const agentDir = path.join(scratch, 'agent');
const sessionDir = path.join(scratch, 'sessions');
const vendorDir = path.join(scratch, 'vendor');
for (const d of [agentDir, sessionDir, vendorDir]) fs.mkdirSync(d, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fail = (m) => { console.error('FAIL: ' + m); process.exit(1); };
let bridge = null;
const cleanup = () => {
  try { if (bridge) bridge.kill(); } catch { /* gone */ }
  try { fs.rmSync(scratch, { recursive: true, force: true }); } catch { /* gone */ }
};
process.on('exit', cleanup);

const getJson = (p) => new Promise((res, rej) => {
  http.get({ host: '127.0.0.1', port: PORT, path: p }, (r) => {
    let b = ''; r.setEncoding('utf8'); r.on('data', (c) => { b += c; });
    r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } });
  }).on('error', rej);
});
const postJson = (p, body) => new Promise((res, rej) => {
  const data = JSON.stringify(body || {});
  const req = http.request({ host: '127.0.0.1', port: PORT, path: p, method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } }, (r) => {
    let b = ''; r.setEncoding('utf8'); r.on('data', (c) => { b += c; });
    r.on('end', () => { try { res({ status: r.statusCode, body: JSON.parse(b) }); } catch (e) { rej(e); } });
  });
  req.on('error', rej); req.end(data);
});

(async () => {
  /* 1. Windows runtime copy helper and bundled files. */
  const mod = await import(pathToFileURL(path.join(ROOT, 'bridge', 'whisper_boot.js')).href);
  if (typeof mod.copyWhisperRuntime !== 'function') fail('copyWhisperRuntime is not exported');
  const runtimeFiles = ['msvcp140.dll', 'vcruntime140.dll', 'vcruntime140_1.dll', 'vcomp140.dll'];
  for (const f of runtimeFiles) {
    const p = path.join(ROOT, 'bridge', 'win-runtime', f);
    if (!fs.existsSync(p) || fs.statSync(p).size < 1000) fail('bundled Windows runtime DLL is missing or empty: ' + p);
  }
  const winTarget = path.join(scratch, 'win-release');
  const copied = mod.copyWhisperRuntime(winTarget, { platform: 'win32' });
  for (const f of runtimeFiles) {
    const src = path.join(ROOT, 'bridge', 'win-runtime', f);
    const dst = path.join(winTarget, f);
    if (!copied.includes(f)) fail('copyWhisperRuntime skipped ' + f + ': ' + JSON.stringify(copied));
    if (!fs.existsSync(dst)) fail('copyWhisperRuntime did not place ' + f + ' next to the server');
    if (fs.statSync(src).size !== fs.statSync(dst).size) fail('copied runtime size differs for ' + f);
  }
  const linuxTarget = path.join(scratch, 'linux-release');
  const none = mod.copyWhisperRuntime(linuxTarget, { platform: 'linux' });
  if (none.length !== 0 || fs.existsSync(linuxTarget)) fail('copyWhisperRuntime should do nothing on Linux');
  console.log('  Windows runtime DLLs are bundled and copied next to whisper-server.exe');

  /* 2. Fake local whisper-server: executable file named like the real binary. */
  fs.writeFileSync(path.join(vendorDir, 'ggml-base.en.bin'), 'fake model bytes');
  const fake = `#!/usr/bin/env node
const http = require('http');
const args = process.argv.slice(2);
const port = Number(args[args.indexOf('--port') + 1] || 0);
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/inference') { res.end(JSON.stringify({ text: 'hello from whisper' })); return; }
    res.statusCode = 404; res.end('{}');
  });
});
server.listen(port, '127.0.0.1', () => console.log('fake whisper listening ' + port));
`;
  const fakePath = path.join(vendorDir, 'whisper-server');
  fs.writeFileSync(fakePath, fake, { mode: 0o755 });

  /* 3. Real bridge endpoints start it on demand and transcribe through it. */
  bridge = spawn(process.execPath, [path.join(ROOT, 'bridge', 'server.js')], {
    env: Object.assign({}, process.env, {
      PORT: String(PORT),
      WHISPER_PORT: String(WPORT),
      WHISPER_DIR: vendorDir,
      PI_AGENT_DIR: agentDir, PI_CODING_AGENT_DIR: agentDir,
      PI_CODING_AGENT_SESSION_DIR: sessionDir, PI_SESSION_DIR: sessionDir,
      WORKSPACE_DIR: scratch,
      PI_WEBUI_SETTINGS: path.join(scratch, 'webui.json'),
      PI_WEBUI_LAST_SESSION: path.join(scratch, 'last.json'),
      PI_WEBUI_SOURCE_FILE: path.join(scratch, 'source.txt'),
      PI_COMMAND: `${process.execPath} ${path.join(ROOT, 'bridge', 'mock_agent.js')}`,
      PI_LLAMA_SCAN: 'off',
    }),
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let err = ''; bridge.stderr.on('data', (c) => { err += c; });
  let up = false;
  for (let i = 0; i < 80; i++) { try { const d = await getJson('/api/health'); if (d && d.ok) { up = true; break; } } catch { /* wait */ } await sleep(200); }
  if (!up) fail('bridge never came up\n' + err.slice(-400));

  const before = await getJson('/api/whisper-status');
  if (before.state !== 'off') fail('whisper should be off until requested: ' + JSON.stringify(before));
  const started = await postJson('/api/whisper-start', { model: 'ggml-base.en.bin' });
  if (started.status !== 200 || !started.body.ok || started.body.state !== 'ready' || !started.body.url) {
    fail('whisper-start failed: ' + JSON.stringify(started.body));
  }
  const status = await getJson('/api/whisper-status');
  if (status.state !== 'ready' || status.model !== 'ggml-base.en.bin' || !status.running) {
    fail('whisper-status is not ready after start: ' + JSON.stringify(status));
  }
  const transcribed = await postJson('/api/transcribe', { data: Buffer.from('RIFFfakewav').toString('base64') });
  if (transcribed.status !== 200 || !transcribed.body.ok || transcribed.body.text !== 'hello from whisper') {
    fail('transcribe did not go through the local whisper server: ' + JSON.stringify(transcribed.body));
  }
  console.log('  /api/whisper-start downloads/starts on demand; status ready; /api/transcribe answers');
  console.log('  PASS local Whisper server starts and works, with the Windows runtime bundled');
  cleanup();
  process.exit(0);
})().catch((e) => { cleanup(); fail(e && e.stack ? e.stack : String(e)); });
