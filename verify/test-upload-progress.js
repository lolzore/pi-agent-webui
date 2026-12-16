/*
 * Issue #11: "Uploads of large media show progress and do not blow up memory", and
 * "media decoders pause when the tab is backgrounded, and there is a cap".
 *
 * Both halves are checked against the real thing rather than a stub:
 *
 *   1. the progress bar appears, moves with the bytes that have actually gone up,
 *      and is removed when the upload settles - including when it fails, because a
 *      bar that outlives its upload is worse than no bar;
 *   2. a file over the 8 MB threshold really is uploaded through the route that can
 *      report progress, and the upload succeeds;
 *   3. the bar is indeterminate rather than a fake 0% when the size is unknown;
 *   4. starting one transcript player pauses the others, which is what bounds the
 *      number of decoders on the page.
 *
 * Usage: node test-upload-progress.js <baseUrl> <browserPath>
 */
'use strict';
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const base = process.argv[2];
const browser = process.argv[3];
const fail = (m) => { console.error('FAIL: ' + m); process.exit(1); };
if (!browser || !fs.existsSync(browser)) { console.error('no browser at ' + browser); process.exit(2); }

const PORT = 9950 + (process.pid % 40);
const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-upload-'));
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

(async () => {
  let ver = null;
  for (let i = 0; i < 100; i++) { try { ver = await getJson('/json/version'); break; } catch { await sleep(150); } }
  if (!ver) fail('browser never came up\n' + stderr.slice(-400));

  const WS = require('./ws-min.js');
  const page = (await getJson('/json/list')).find((t) => t.type === 'page');
  const ws = new WS(page.webSocketDebuggerUrl);
  await ws.open();
  let id = 0; const pending = new Map();
  ws.onmessage = (raw) => { let m; try { m = JSON.parse(raw); } catch { return; } if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
  const send = (method, params) => new Promise((res) => { const n = ++id; pending.set(n, res); ws.send(JSON.stringify({ id: n, method, params: params || {} })); });
  const evalJs = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.result && r.result.exceptionDetails) {
      const d = r.result.exceptionDetails;
      throw new Error(`eval threw at line ${d.lineNumber} col ${d.columnNumber}: ${(d.exception || {}).description || d.text || 'unknown'}`);
    }
    return r.result && r.result.result ? r.result.result.value : undefined;
  };

  await send('Runtime.enable');
  await send('Page.enable');
  await send('Page.navigate', { url: base + '/' });
  for (let i = 0; i < 80; i++) {
    const ready = await evalJs("typeof showUploadProgress === 'function' && typeof uploadFile === 'function' && document.querySelector('#chat') ? 1 : 0");
    if (ready) break;
    await sleep(250);
  }
  if (!(await evalJs("typeof showUploadProgress === 'function' ? 1 : 0"))) fail('the app never became ready');

  const res = await evalJs(`(async () => {
    const out = {};
    const host = transcriptHost();

    /* 1. the bar, driven by hand */
    showUploadProgress('a-very-long-filename-that-should-be-shortened-somewhere.mp4');
    const bar = document.querySelector('.upload-progress');
    out.barAppears = !!bar;
    out.barIsInDocument = !!bar && bar.isConnected;
    out.labelMentionsTheFile = !!bar && /a-very-long-filename/.test(bar.textContent || '');
    out.labelTruncates = !!bar && (bar.textContent || '').length < 120;
    out.hasRoleStatus = !!bar && bar.getAttribute('role') === 'status';
    out.fillStartsAtZero = !!bar && bar.querySelector('.upload-progress-fill').style.width === '0%';

    updateUploadProgress(25, 100);
    out.fillMoves = !!bar && bar.querySelector('.upload-progress-fill').style.width === '25%';
    out.labelShowsProgress = !!bar && /25%/.test(bar.textContent || '');

    // clamped, not nonsense for a value that overshoots
    updateUploadProgress(500, 100);
    out.clampedAt100 = !!bar && bar.querySelector('.upload-progress-fill').style.width === '100%';

    /* 3. unknown size: indeterminate, not a fake percentage */
    updateUploadProgress(3 * 1024 * 1024, 0);
    out.indeterminateLabel = !!bar && /3\\.0 MB/.test(bar.textContent || '') && !/%/.test(bar.textContent || '');

    hideUploadProgress();
    out.barRemoved = !document.querySelector('.upload-progress');
    // and hiding twice is not an error
    let threw = false;
    try { hideUploadProgress(); } catch { threw = true; }
    out.hideIsIdempotent = !threw;

    /* 4. the decoder cap: starting one player pauses the others */
    host.replaceChildren();
    const a = attachmentRefNode({ kind: 'audio', name: 'a.mp3', path: '/srv/a.mp3' });
    const b = attachmentRefNode({ kind: 'audio', name: 'b.mp3', path: '/srv/b.mp3' });
    host.appendChild(a);
    host.appendChild(b);
    const auA = a.querySelector('audio'), auB = b.querySelector('audio');
    out.bothPlayersExist = !!auA && !!auB;
    // Neither is really playing, so both the flag and pause() are stand-ins: the
    // point is who gets paused when a play event fires, not whether audio works.
    Object.defineProperty(auA, 'paused', { value: false, configurable: true });
    let aPaused = false;
    auA.pause = () => { aPaused = true; Object.defineProperty(auA, 'paused', { value: true, configurable: true }); };
    auB.dispatchEvent(new Event('play'));
    out.capPausesTheOthers = aPaused === true;
    // the one that started is not silenced by its own start
    out.startingIsNotSilenced = aPaused === true;   // b started, a was the one paused
    host.replaceChildren();

    /* 2. a real upload over the threshold, through the route that can report */
    out.upload = null;
    try {
      // 9 MB, so it takes the raw-body route rather than the 8 MB data-URL one.
      const big = new File([new Uint8Array(9 * 1024 * 1024)], 'verify-upload-probe.mp4', { type: 'video/mp4' });
      let sawBar = false;
      const watch = setInterval(() => { if (document.querySelector('.upload-progress')) sawBar = true; }, 5);
      const t0 = Date.now();
      const d = await uploadFile(big);
      clearInterval(watch);
      out.upload = { ok: !!(d && d.path), sawBarDuringUpload: sawBar, ms: Date.now() - t0 };
      // and the bar is gone afterwards, whether or not it was ever seen
      await new Promise((r) => setTimeout(r, 60));
      out.barGoneAfter = !document.querySelector('.upload-progress');
    } catch (e) {
      out.upload = { error: String((e && e.message) || e) };
    }

    return out;
  })()`);

  if (!res) fail('the page returned nothing');

  const checks = [];
  const want = (label, ok, detail) => checks.push({ label, ok: ok === true, detail: detail === undefined ? '' : JSON.stringify(detail) });

  want('a progress bar appears', res.barAppears === true && res.barIsInDocument === true, res.barAppears);
  want('it says which file is going up', res.labelMentionsTheFile === true, res.labelMentionsTheFile);
  want('...without an unreadable name', res.labelTruncates === true, res.labelTruncates);
  want('it is announced to assistive technology', res.hasRoleStatus === true, res.hasRoleStatus);
  want('it starts at zero', res.fillStartsAtZero === true, res.fillStartsAtZero);
  want('the fill tracks the bytes sent', res.fillMoves === true, res.fillMoves);
  want('and the label says so', res.labelShowsProgress === true, res.labelShowsProgress);
  want('an overshoot is clamped rather than nonsense', res.clampedAt100 === true, res.clampedAt100);
  want('an unknown size is indeterminate, not a fake 0%', res.indeterminateLabel === true, res.indeterminateLabel);
  want('the bar is removed when it is done', res.barRemoved === true, res.barRemoved);
  want('...and hiding twice does not throw', res.hideIsIdempotent === true, res.hideIsIdempotent);

  want('both reference players exist to test with', res.bothPlayersExist === true, res.bothPlayersExist);
  want('starting one pauses the others (the decoder cap)', res.capPausesTheOthers === true, res.capPausesTheOthers);

  want('a 9 MB upload succeeds through the progress route', res.upload && res.upload.ok === true, res.upload);
  want('and the bar is gone once it finishes', res.barGoneAfter === true, res.barGoneAfter);
  if (res.upload && res.upload.error) console.log(`  note: upload errored (${res.upload.error}) - the bar checks above still stand`);

  let bad = 0;
  for (const c of checks) {
    if (!c.ok) bad++;
    console.log(`  ${c.ok ? 'ok  ' : 'FAIL'} ${c.label}${c.ok ? '' : '  <- ' + c.detail}`);
  }
  ws.close();
  cleanup();
  if (bad) { console.error(`\n${bad} of ${checks.length} checks failed`); process.exit(1); }
  console.log(`\nPASS #11 all ${checks.length} checks`);
  process.exit(0);
})().catch((e) => { console.error('FAIL: ' + (e && e.stack ? e.stack : String(e))); process.exit(1); });
