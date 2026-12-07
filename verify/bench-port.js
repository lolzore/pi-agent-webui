/*
 * Reproducible baseline/rewrite benchmark for the TypeScript port.
 *
 * This is a measurement tool, not a pass/fail test. It starts the bridge from a
 * given checkout with a fixed synthetic session directory, then measures the
 * bridge API and a real headless Chromium page load. The web rewrite keeps the
 * same DOM ids, so the page measurements do not depend on any internal global
 * that a TypeScript module conversion could hide.
 *
 * Usage:
 *   node verify/bench-port.js --root <checkout> --browser <chromium> [options]
 *
 * Options:
 *   --label <name>      value stored in the JSON (default: basename of root)
 *   --out <file>        write JSON here (default: stdout)
 *   --runs <n>          browser navigations and transcript reads (default 7)
 *   --start-runs <n>    bridge cold starts (default 7)
 *   --port <n>          first HTTP port (default: 46000 + pid % 500)
 */
'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};
const ROOT = path.resolve(arg('root', path.resolve(__dirname, '..')));
const BROWSER = arg('browser', process.env.PI_TEST_BROWSER || '');
const LABEL = arg('label', path.basename(ROOT));
const OUT = arg('out', '');
const RUNS = Math.max(2, Number(arg('runs', '7')) || 7);
const START_RUNS = Math.max(2, Number(arg('start-runs', '7')) || 7);
const BASE_PORT = Number(arg('port', String(46000 + (process.pid % 500)))) || 46000;

if (!fs.existsSync(path.join(ROOT, 'bridge', 'server.js'))) {
  console.error('no bridge/server.js under ' + ROOT);
  process.exit(2);
}
if (!BROWSER || !fs.existsSync(BROWSER)) {
  console.error('no browser at ' + BROWSER + ' (pass --browser or set PI_TEST_BROWSER)');
  process.exit(2);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => process.hrtime.bigint();
const ms = (a, b) => Number(b - a) / 1e6;
const median = (xs) => {
  const a = xs.slice().sort((x, y) => x - y);
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
};
const p95 = (xs) => {
  const a = xs.slice().sort((x, y) => x - y);
  return a[Math.min(a.length - 1, Math.ceil(a.length * 0.95) - 1)];
};
const round = (n, d = 3) => Number(n.toFixed(d));

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-port-'));
const agentDir = path.join(scratch, 'agent');
const sessionsDir = path.join(scratch, 'sessions');
const workspace = path.join(scratch, 'workspace');
const home = path.join(scratch, 'home');
for (const d of [agentDir, sessionsDir, workspace, home]) fs.mkdirSync(d, { recursive: true });
const settingsFile = path.join(scratch, 'webui.json');
const lastFile = path.join(scratch, 'last.json');

/* ── fixtures ────────────────────────────────────────────────────────────
 * 40 small sessions make the sidebar realistic. One large session gives the
 * transcript endpoint something comparable to a real conversation. The session
 * format is the current pi JSONL shape used by the existing browser tests. */
const nowMs = Date.now();
function writeSession(file, id, messages) {
  const lines = [JSON.stringify({
    type: 'session', version: 1, id, sessionFile: file,
    cwd: workspace, timestamp: nowMs,
  })];
  for (let i = 0; i < messages; i++) {
    const user = i % 2 === 0;
    const text = user
      ? 'Question ' + i + ': ' + ('Please inspect the repository and explain the current behavior. '.repeat(3))
      : 'Answer ' + i + ': ' + ('The relevant code path is in the bridge and the browser. '.repeat(6));
    lines.push(JSON.stringify({
      type: 'message',
      id: 'm' + i,
      message: {
        role: user ? 'user' : 'assistant',
        content: [{ type: 'text', text }],
        timestamp: nowMs + i,
        ...(user ? {} : {
          usage: { input: 1000 + i, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 1100 + i },
        }),
      },
    }));
  }
  fs.writeFileSync(file, lines.join('\n') + '\n');
  return file;
}
const smallSessions = [];
for (let i = 0; i < 40; i++) {
  const file = path.join(sessionsDir, '2026-01-01T00-' + String(i).padStart(2, '0') + '-00-000Z_' + String(i).padStart(8, '0') + '-0000-4000-8000-' + String(i).padStart(12, '0') + '.jsonl');
  smallSessions.push(writeSession(file, 'session-' + i, 12));
}
const largeSession = path.join(sessionsDir, '2026-01-02T00-00-00-000Z_99999999-0000-4000-8000-999999999999.jsonl');
writeSession(largeSession, 'large-session', 8000);
fs.writeFileSync(settingsFile, JSON.stringify({ onboarded: true }, null, 2) + '\n');
fs.writeFileSync(lastFile, JSON.stringify({ path: smallSessions[0], at: nowMs }, null, 2) + '\n');

const totalSessionBytes = fs.readdirSync(sessionsDir).reduce((n, f) => n + fs.statSync(path.join(sessionsDir, f)).size, 0);

const live = new Set();
function cleanup() {
  for (const child of live) {
    try { child.kill('SIGKILL'); } catch { /* gone */ }
  }
  try { fs.rmSync(scratch, { recursive: true, force: true }); } catch { /* gone */ }
}
process.on('exit', cleanup);
process.on('SIGINT', () => { cleanup(); process.exit(130); });

function bridgeEnv(port) {
  return Object.assign({}, process.env, {
    HOME: home,
    PI_AGENT_DIR: agentDir,
    PI_CODING_AGENT_DIR: agentDir,
    PI_CODING_AGENT_SESSION_DIR: sessionsDir,
    PI_SESSION_DIR: sessionsDir,
    WORKSPACE_DIR: workspace,
    PI_WEBUI_SETTINGS: settingsFile,
    PI_WEBUI_LAST_SESSION: lastFile,
    PI_COMMAND: process.execPath + ' ' + path.join(ROOT, 'bridge', 'mock_agent.js'),
    PI_MOCK_SESSION_FILE: smallSessions[0],
    PI_LLAMA_SCAN: 'off',
    PORT: String(port),
  });
}

function request(port, p, method = 'GET') {
  return new Promise((resolve, reject) => {
    const t0 = now();
    const req = http.request({ host: '127.0.0.1', port, path: p, method, timeout: 30000 }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({
        ms: ms(t0, now()), status: res.statusCode || 0, bytes: Buffer.byteLength(body), body,
      }));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}

function getJson(port, p) {
  return request(port, p).then((r) => {
    try { return JSON.parse(r.body); } catch { throw new Error('non-JSON from ' + p + ': ' + r.body.slice(0, 120)); }
  });
}

async function waitHealth(port, timeoutMs = 15000) {
  const t0 = now();
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const r = await getJson(port, '/api/health');
      if (r && r.ok) return ms(t0, now());
    } catch { /* not up yet */ }
    if (Date.now() > deadline) throw new Error('bridge on :' + port + ' did not become healthy');
    await sleep(75);
  }
}

function startBridge(port) {
  const child = spawn(process.execPath, [path.join(ROOT, 'bridge', 'server.js')], {
    cwd: ROOT,
    env: bridgeEnv(port),
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  live.add(child);
  let stderr = '';
  child.stderr.on('data', (c) => { stderr += c; });
  child.on('exit', () => live.delete(child));
  return { child, stderr: () => stderr };
}

async function stopBridge(b) {
  if (!b) return;
  try { b.child.kill('SIGKILL'); } catch { /* gone */ }
  live.delete(b.child);
  await sleep(50);
}

async function coldStart(run) {
  const port = BASE_PORT + 100 + run;
  const b = startBridge(port);
  try {
    const ready = await waitHealth(port);
    let rss = null;
    try {
      const status = fs.readFileSync('/proc/' + b.child.pid + '/status', 'utf8');
      const m = status.match(/VmRSS:\s+(\d+) kB/);
      if (m) rss = Number(m[1]) / 1024;
    } catch { /* not Linux */ }
    const health = await request(port, '/api/health');
    return { readyMs: ready, rssMB: rss, healthMs: health.ms };
  } finally {
    await stopBridge(b);
  }
}

// Minimal CDP client: the repo's own RFC6455 client, no dependency.
async function browserSession(port) {
  const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-port-browser-'));
  const child = spawn(BROWSER, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--disable-extensions', '--remote-debugging-port=' + port,
    '--user-data-dir=' + userDir, 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  live.add(child);
  let stderr = '';
  child.stderr.on('data', (c) => { stderr += c; });
  const close = async () => {
    try { child.kill('SIGKILL'); } catch { /* gone */ }
    live.delete(child);
    try { fs.rmSync(userDir, { recursive: true, force: true }); } catch { /* gone */ }
  };
  const getJsonPort = (p) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: p, timeout: 5000 }, (res) => {
      let b = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { b += c; });
      res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { reject(e); } });
    }).on('error', reject).on('timeout', function () { this.destroy(new Error('timeout')); });
  });
  let ver = null;
  for (let i = 0; i < 120; i++) {
    try { ver = await getJsonPort('/json/version'); break; } catch { await sleep(100); }
  }
  if (!ver) {
    await close();
    throw new Error('browser debugging endpoint never came up: ' + stderr.slice(-500));
  }
  const WS = require('./ws-min.js');
  const page = (await getJsonPort('/json/list')).find((t) => t.type === 'page');
  if (!page) throw new Error('browser has no page target');
  const ws = new WS(page.webSocketDebuggerUrl);
  await ws.open();
  let id = 0;
  const pending = new Map();
  ws.onmessage = (raw) => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  };
  const send = (method, params) => new Promise((resolve) => {
    const n = ++id;
    pending.set(n, resolve);
    ws.send(JSON.stringify({ id: n, method, params: params || {} }));
  });
  const evalJs = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.result && r.result.exceptionDetails) {
      throw new Error((r.result.exceptionDetails.exception || {}).description || 'evaluate failed');
    }
    return r.result && r.result.result ? r.result.result.value : undefined;
  };
  const waitFor = async (expr, timeoutMs) => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (await evalJs(expr)) return true;
      if (Date.now() > deadline) return false;
      await sleep(50);
    }
  };
  return { child, close, ws, send, evalJs, waitFor, version: ver.Browser || '' };
}

async function pageLoad(browser, url, run) {
  const { send, evalJs, waitFor } = browser;
  await send('Network.setCacheDisabled', { cacheDisabled: true });
  const t0 = now();
  await send('Page.navigate', { url });
  const rowsOk = await waitFor("document.readyState === 'complete' && document.querySelectorAll('#session-list .session-item').length > 0", 25000);
  const wall = ms(t0, now());
  if (!rowsOk) throw new Error('page did not render a session row');
  const timing = JSON.parse(await evalJs(`(() => {
    const n = performance.getEntriesByType('navigation')[0] || {};
    const rs = performance.getEntriesByType('resource');
    let transfer = 0, encoded = 0, decoded = 0, max = 0, scripts = 0, styles = 0;
    for (const r of rs) {
      transfer += r.transferSize || 0;
      encoded += r.encodedBodySize || 0;
      decoded += r.decodedBodySize || 0;
      max = Math.max(max, r.duration || 0);
      if (r.initiatorType === 'script') scripts++;
      if (r.initiatorType === 'link' || (r.name || '').endsWith('.css')) styles++;
    }
    return JSON.stringify({
      responseEnd: n.responseEnd || 0,
      domContentLoaded: n.domContentLoadedEventEnd || 0,
      loadEventEnd: n.loadEventEnd || 0,
      now: performance.now(),
      resources: rs.length,
      scripts, styles,
      transfer, encoded, decoded, maxResourceMs: max,
      heapMB: performance.memory ? performance.memory.usedJSHeapSize / 1048576 : null,
    });
  })()`));
  return { run, wall, ...timing };
}

async function browserBench() {
  const port = BASE_PORT + 50;
  const b = await browserSession(port);
  try {
    await b.send('Runtime.enable');
    await b.send('Page.enable');
    await b.send('Network.enable');
    await b.send('Performance.enable');
    const url = 'http://127.0.0.1:' + BASE_PORT + '/';
    const rows = [];
    for (let i = 0; i < RUNS; i++) rows.push(await pageLoad(b, url, i));
    const heap = await b.send('Performance.getMetrics');
    let jsHeap = null;
    try {
      const metrics = heap.result.metrics || [];
      const m = metrics.find((x) => x.name === 'JSHeapUsedSize');
      if (m) jsHeap = m.value / 1048576;
    } catch { /* optional */ }
    return { version: b.version, rows, finalHeapMB: jsHeap };
  } finally {
    await b.close();
  }
}

(async () => {
  const meta = {
    label: LABEL,
    root: ROOT,
    commit: (() => { try { return require('child_process').execFileSync('git', ['-C', ROOT, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(); } catch { return null; } })(),
    node: process.version,
    platform: process.platform + ' ' + process.arch,
    cpus: os.cpus().length,
    totalMemMB: Math.round(os.totalmem() / 1048576),
    browser: BROWSER,
    fixture: { sessions: 41, smallMessagesEach: 12, largeMessages: 8000, sessionBytes: totalSessionBytes, largeSessionBytes: fs.statSync(largeSession).size },
    runs: RUNS,
    startRuns: START_RUNS,
    at: new Date().toISOString(),
  };

  console.log('benchmark root: ' + ROOT);
  console.log('fixture: 41 sessions, ' + (totalSessionBytes / 1e6).toFixed(2) + ' MB');

  const starts = [];
  for (let i = 0; i < START_RUNS; i++) {
    starts.push(await coldStart(i));
    process.stdout.write('  cold start ' + (i + 1) + '/' + START_RUNS + ': ' + starts[i].readyMs.toFixed(0) + ' ms\n');
  }

  const port = BASE_PORT;
  const bridge = startBridge(port);
  let api;
  try {
    await waitHealth(port);
    const healthTimes = [];
    for (let i = 0; i < 20; i++) healthTimes.push((await request(port, '/api/health')).ms);
    const sessionTimes = [];
    let sessionBytes = 0;
    for (let i = 0; i < 20; i++) {
      const r = await request(port, '/api/sessions');
      sessionTimes.push(r.ms);
      sessionBytes = r.bytes;
    }
    const transcript = [];
    for (let i = 0; i < RUNS; i++) {
      const r = await request(port, '/api/session-messages?path=' + encodeURIComponent(largeSession));
      transcript.push({ ms: r.ms, status: r.status, bytes: r.bytes });
    }
    let rss = null;
    try {
      const status = fs.readFileSync('/proc/' + bridge.child.pid + '/status', 'utf8');
      const m = status.match(/VmRSS:\s+(\d+) kB/);
      if (m) rss = Number(m[1]) / 1024;
    } catch { /* not Linux */ }
    const b = await browserBench();
    api = {
      health: { medianMs: median(healthTimes), p95Ms: p95(healthTimes) },
      sessions: { medianMs: median(sessionTimes), p95Ms: p95(sessionTimes), bytes: sessionBytes },
      transcript: {
        medianMs: median(transcript.map((x) => x.ms)),
        p95Ms: p95(transcript.map((x) => x.ms)),
        bytes: transcript[0].bytes,
        status: transcript[0].status,
        runs: transcript,
      },
      rssMB: rss,
      browser: {
        version: b.version,
        rows: b.rows,
        median: {
          wallMs: median(b.rows.map((x) => x.wall)),
          responseEndMs: median(b.rows.map((x) => x.responseEnd)),
          domContentLoadedMs: median(b.rows.map((x) => x.domContentLoaded)),
          loadEventEndMs: median(b.rows.map((x) => x.loadEventEnd)),
          resources: median(b.rows.map((x) => x.resources)),
          scripts: median(b.rows.map((x) => x.scripts)),
          styles: median(b.rows.map((x) => x.styles)),
          transferBytes: median(b.rows.map((x) => x.transfer)),
          encodedBytes: median(b.rows.map((x) => x.encoded)),
          decodedBytes: median(b.rows.map((x) => x.decoded)),
          maxResourceMs: median(b.rows.map((x) => x.maxResourceMs)),
        },
        finalHeapMB: b.finalHeapMB,
      },
    };
  } finally {
    await stopBridge(bridge);
  }

  const out = {
    meta,
    coldStart: {
      medianMs: round(median(starts.map((x) => x.readyMs))),
      p95Ms: round(p95(starts.map((x) => x.readyMs))),
      rssMB: starts.map((x) => x.rssMB).filter((x) => x != null).map((x) => round(x, 1)),
      runs: starts.map((x) => ({ readyMs: round(x.readyMs), rssMB: x.rssMB == null ? null : round(x.rssMB, 1) })),
    },
    api: {
      health: { medianMs: round(api.health.medianMs), p95Ms: round(api.health.p95Ms) },
      sessions: { medianMs: round(api.sessions.medianMs), p95Ms: round(api.sessions.p95Ms), bytes: api.sessions.bytes },
      transcript: {
        medianMs: round(api.transcript.medianMs), p95Ms: round(api.transcript.p95Ms),
        bytes: api.transcript.bytes, status: api.transcript.status,
        runs: api.transcript.runs.map((x) => ({ ms: round(x.ms), status: x.status, bytes: x.bytes })),
      },
      rssMB: api.rssMB == null ? null : round(api.rssMB, 1),
    },
    browser: {
      version: api.browser.version,
      rows: api.browser.rows.map((x) => ({
        run: x.run, wallMs: round(x.wall), responseEndMs: round(x.responseEnd),
        domContentLoadedMs: round(x.domContentLoaded), loadEventEndMs: round(x.loadEventEnd),
        resources: x.resources, scripts: x.scripts, styles: x.styles,
        transferBytes: x.transfer, encodedBytes: x.encoded, decodedBytes: x.decoded,
        maxResourceMs: round(x.maxResourceMs),
      })),
      median: {
        wallMs: round(api.browser.median.wallMs),
        responseEndMs: round(api.browser.median.responseEndMs),
        domContentLoadedMs: round(api.browser.median.domContentLoadedMs),
        loadEventEndMs: round(api.browser.median.loadEventEndMs),
        resources: round(api.browser.median.resources, 1),
        scripts: round(api.browser.median.scripts, 1),
        styles: round(api.browser.median.styles, 1),
        transferBytes: round(api.browser.median.transferBytes, 1),
        encodedBytes: round(api.browser.median.encodedBytes, 1),
        decodedBytes: round(api.browser.median.decodedBytes, 1),
        maxResourceMs: round(api.browser.median.maxResourceMs),
      },
      finalHeapMB: api.browser.finalHeapMB == null ? null : round(api.browser.finalHeapMB, 1),
    },
  };

  const text = JSON.stringify(out, null, 2) + '\n';
  if (OUT) {
    fs.mkdirSync(path.dirname(path.resolve(OUT)), { recursive: true });
    fs.writeFileSync(OUT, text);
    console.log('\nwrote ' + OUT);
  } else {
    process.stdout.write('\n' + text);
  }
  cleanup();
})().catch((e) => {
  console.error('benchmark failed: ' + (e && e.stack || e));
  cleanup();
  process.exit(1);
});
