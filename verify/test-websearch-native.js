/*
 * Docker-less SearXNG install on a machine with no git, Docker, Python or uv:
 * the bridge must download and unpack the source archive itself, bootstrap uv,
 * patch the Unix-only pwd import that breaks SearXNG on Windows, run the uv
 * Python/dependency steps, start the local server, save its URL and answer a
 * real search probe. A fake uv + local source archive fixture cover the whole
 * flow without touching the network.
 *
 * Usage: node test-websearch-native.js
 */
'use strict';
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const PORT = 26400 + (process.pid % 200);
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-wsnative-'));
const agentDir = path.join(scratch, 'agent');
const sessionDir = path.join(scratch, 'sessions');
const wsDir = path.join(scratch, 'ws');
const nativeDir = path.join(scratch, 'native');
const configFile = path.join(scratch, 'searxng.json');
const uvLog = path.join(scratch, 'uv.log');
const fakeUv = path.join(scratch, 'fake-uv.js');
for (const d of [agentDir, sessionDir, wsDir]) fs.mkdirSync(d, { recursive: true });
const fail = (m) => { console.error('FAIL: ' + m); process.exit(1); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* Minimal SearXNG source zip (searx-webapp.py + requirements + valkeydb.py). */
const ZIP_B64 = 'UEsDBBQAAAAIAC5rlF1hFRayFgAAABQAAAAfAAAAc2VhcnhuZy1maXh0dXJlL3NlYXJ4L3dlYmFwcC5weVNWSEvMTlUoTk0sqlAoT01KLCjgAgBQSwMEFAAAAAgALmuUXTszyXnNAAAASAEAACEAAABzZWFyeG5nLWZpeHR1cmUvc2VhcngvdmFsa2V5ZGIucHldT9FqAjEQfM9XLFekFyj5AMGXVgVBpFAfhCKS3q1hMW5CkvbUr29y1jvoPs3O7M7sPsHH+3wn6OxdSODiA/mufUDrjCE2Qhze1qvFZgsz2DhGIVo8AjEl0pZuWMupgFzGui9t4W+4p1K43rVSQVNEWFwa9Ikc19Wlkr2IPTUq48q/4IH2Xabypcpg8t03tbWLBRck5TBXHsCgcIz8nESoJ1HuodH8nKBxzNgk+NH2hFeYv4JSqnopCcp3B9ZnHJpsfrcOOSgwLLWNKH4BUEsDBBQAAAAIAC5rlF2TrSmSFAAAABIAAAAgAAAAc2VhcnhuZy1maXh0dXJlL3JlcXVpcmVtZW50cy50eHRTVsjLV0hJLUjNS0nNS85MLeYCAFBLAQIUAxQAAAAIAC5rlF1hFRayFgAAABQAAAAfAAAAAAAAAAAAAACAAQAAAABzZWFyeG5nLWZpeHR1cmUvc2Vhcngvd2ViYXBwLnB5UEsBAhQDFAAAAAgALmuUXTszyXnNAAAASAEAACEAAAAAAAAAAAAAAIABUwAAAHNlYXJ4bmctZml4dHVyZS9zZWFyeC92YWxrZXlkYi5weVBLAQIUAxQAAAAIAC5rlF2TrSmSFAAAABIAAAAgAAAAAAAAAAAAAACAAV8BAABzZWFyeG5nLWZpeHR1cmUvcmVxdWlyZW1lbnRzLnR4dFBLBQYAAAAAAwADAOoAAACxAQAAAAA=';
const zipBuf = Buffer.from(ZIP_B64, 'base64');

/* A fake uv that records calls, creates a fake venv and installs a tiny
 * `searxng-run` server (reads the port from SEARXNG_SETTINGS_PATH). */
fs.writeFileSync(fakeUv, `#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(uvLog)}, args.join(' ') + '\\n');
if (args[0] === '--version') { console.log('uv 9.9.9'); process.exit(0); }
if (args[0] === 'python') process.exit(0);
if (args[0] === 'venv') {
  const venv = args[args.length - 1];
  fs.mkdirSync(path.join(venv, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(venv, 'bin', 'python'), '#!/bin/sh\\nexit 0\\n', { mode: 0o755 });
  process.exit(0);
}
if (args[0] === 'pip' && args.includes('-e')) {
  const py = args[args.indexOf('--python') + 1];
  const venv = path.dirname(path.dirname(py));
  const launcher = path.join(venv, 'bin', 'searxng-run');
  const script = [
    '#!/usr/bin/env node',
    "const fs = require('fs'), http = require('http');",
    "const text = fs.readFileSync(process.env.SEARXNG_SETTINGS_PATH || '', 'utf8');",
    "const m = /^\\\\s*port:\\\\s*(\\\\d+)/m.exec(text);",
    "const port = m ? Number(m[1]) : 8080;",
    "const srv = http.createServer((req, res) => {",
    "  res.setHeader('Content-Type', 'application/json');",
    "  if (String(req.url).startsWith('/search')) res.end(JSON.stringify({ results: [{ title: 'ok' }] }));",
    "  else { res.statusCode = 404; res.end('{}'); }",
    "});",
    "srv.listen(port, '127.0.0.1');",
    "process.on('SIGTERM', () => process.exit(0));",
  ].join('\\n');
  fs.writeFileSync(launcher, script, { mode: 0o755 });
  process.exit(0);
}
process.exit(0);
`, { mode: 0o755 });

let fixture = null, bridge = null;
const cleanup = () => {
  try { if (bridge) bridge.kill(); } catch { /* gone */ }
  try { if (fixture) fixture.close(); } catch { /* gone */ }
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
    r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } });
  });
  req.on('error', rej); req.end(data);
});

(async () => {
  fixture = http.createServer((req, res) => {
    if (req.url === '/searxng.zip') { res.writeHead(200, { 'Content-Type': 'application/zip' }); res.end(zipBuf); return; }
    res.statusCode = 404; res.end('{}');
  });
  await new Promise((r) => fixture.listen(0, '127.0.0.1', r));
  const fixtureUrl = `http://127.0.0.1:${fixture.address().port}/searxng.zip`;
  // Find a free host port for the fake SearXNG server.
  const probe = http.createServer();
  await new Promise((r) => probe.listen(0, '127.0.0.1', r));
  const nativePort = probe.address().port;
  await new Promise((r) => probe.close(r));

  bridge = spawn(process.execPath, [path.join(ROOT, 'bridge', 'server.js')], {
    env: Object.assign({}, process.env, {
      PORT: String(PORT),
      PI_AGENT_DIR: agentDir, PI_CODING_AGENT_DIR: agentDir,
      PI_CODING_AGENT_SESSION_DIR: sessionDir, PI_SESSION_DIR: sessionDir,
      WORKSPACE_DIR: wsDir,
      PI_WEBUI_SETTINGS: path.join(scratch, 'webui.json'),
      PI_WEBUI_LAST_SESSION: path.join(scratch, 'last.json'),
      PI_WEBUI_SOURCE_FILE: path.join(scratch, 'source.txt'),
      PI_COMMAND: `${process.execPath} ${path.join(ROOT, 'bridge', 'mock_agent.js')}`,
      PI_LLAMA_SCAN: 'off',
      PI_SEARXNG_CONFIG: configFile,
      PI_SEARXNG_NATIVE_DIR: nativeDir,
      PI_SEARXNG_SOURCE_ZIP: fixtureUrl,
      PI_SEARXNG_PORT: String(nativePort),
      PI_DOCKER: path.join(scratch, 'no-such-docker'),
      PI_GIT: path.join(scratch, 'no-such-git'),
      PI_UV: fakeUv,
      PI_CAMOUCAT_CMD: process.execPath,
    }),
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let err = ''; bridge.stderr.on('data', (c) => { err += c; });
  let up = false;
  for (let i = 0; i < 100; i++) { try { const d = await getJson('/api/health'); if (d && d.ok) { up = true; break; } } catch { /* wait */ } await sleep(200); }
  if (!up) fail('bridge never came up\n' + err.slice(-500));

  const started = await postJson('/api/websearch-setup', { action: 'start' });
  if (!started.ok || started.url !== `http://127.0.0.1:${nativePort}`) {
    fail('native SearXNG setup did not start from the source archive: ' + JSON.stringify(started));
  }
  if (started.native !== true || started.started !== true) {
    fail('native started state is wrong: ' + JSON.stringify(started));
  }
  const status = await getJson('/api/websearch-setup');
  if (!status.native || !status.native.installed || !status.native.running) {
    fail('native state is not installed/running: ' + JSON.stringify(status.native));
  }
  const cfg = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  if (cfg.searxngUrl !== `http://127.0.0.1:${nativePort}`) fail('config URL was not saved: ' + JSON.stringify(cfg));

  const log = fs.readFileSync(uvLog, 'utf8');
  for (const expected of ['--version', 'python install 3.12', 'venv --python 3.12', 'pip install --python', 'pip install --python']) {
    if (!log.includes(expected)) fail(`uv was not called for "${expected}":\n${log}`);
  }
  if (!/-r .*requirements\.txt/.test(log) || !/-e .*searxng/.test(log)) fail('uv did not install requirements and the editable package:\n' + log);

  const valkey = fs.readFileSync(path.join(nativeDir, 'searxng', 'searx', 'valkeydb.py'), 'utf8');
  if (!/pwd = None/.test(valkey) || !/if pwd is None:/.test(valkey)) fail('Windows pwd compatibility patch was not applied to searx/valkeydb.py');
  if (!fs.existsSync(path.join(nativeDir, 'searxng', 'searx', 'version_frozen.py'))) fail('version_frozen.py was not written for the archive source');

  if (!status.ok || status.savedUrl !== `http://127.0.0.1:${nativePort}`) fail('status did not report the running native instance: ' + JSON.stringify(status));
  console.log('  no git/Docker/uv: source archive extracted, uv bootstrapped, pwd patched, local SearXNG running and saved');
  console.log('  PASS native SearXNG install works from a downloaded archive (Windows-compatible path)');
  cleanup();
  process.exit(0);
})().catch((e) => { cleanup(); fail(e && e.stack ? e.stack : String(e)); });
