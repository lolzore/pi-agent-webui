#!/usr/bin/env node
/*
 * Issue #14: the transcript stops following a streaming reply and never comes
 * back.
 *
 * Three experiments. 1 and 2 establish the baseline - that following and text
 * placement are both correct while follow mode is engaged. 3 is the regression
 * this test exists for: once a reader scrolls away, getting back to the bottom
 * has to bring following back.
 *
 * Serves web/dist-test, drives it with headless Chrome over CDP, seeds a
 * scrollable transcript, then streams a long assistant message while sampling
 * scrollTop / scrollHeight every frame.
 *
 * Usage: node test-stream-follow.js <browserPath>
 *
 * Needs the test bundle: npm run build:web:test, which writes web/dist-test.
 */
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'web/dist-test');
const browser = process.argv[2];
if (!browser || !fs.existsSync(browser)) { console.error('no browser at ' + (browser || '(none)')); process.exit(2); }

const PORT = 9990 + (process.pid % 50);
const CDP = 9900 + (process.pid % 90);
const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'repro14-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ── static server for the test bundle ─────────────────────────────────── */
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png' };
const server = http.createServer((req, res) => {
  let p = decodeURIComponent((req.url || '/').split('?')[0]);
  if (p === '/' || p === '') p = '/index.html';
  const file = path.join(DIST, p);
  if (!file.startsWith(DIST) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); res.end('nope'); return; }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
});

const child = spawn(browser, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  '--disable-extensions', '--remote-debugging-port=' + CDP, '--user-data-dir=' + userDir, 'about:blank'],
  { stdio: ['ignore', 'ignore', 'pipe'] });
let stderr = '';
child.stderr.on('data', (c) => { stderr += c; });
const cleanup = () => { try { child.kill(); } catch { /* gone */ } try { server.close(); } catch { /* gone */ } try { fs.rmSync(userDir, { recursive: true, force: true }); } catch { /* gone */ } };
process.on('exit', cleanup);

const getJson = (port, p) => new Promise((res, rej) => {
  http.get({ host: '127.0.0.1', port, path: p }, (r) => {
    let b = ''; r.setEncoding('utf8'); r.on('data', (c) => { b += c; });
    r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } });
  }).on('error', rej);
});

(async () => {
  await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
  let ver = null;
  for (let i = 0; i < 100; i++) { try { ver = await getJson(CDP, '/json/version'); break; } catch { await sleep(150); } }
  if (!ver) { console.error('browser never came up\n' + stderr.slice(-400)); process.exit(1); }

  const WS = require(path.join(ROOT, 'verify/ws-min.js'));
  const page = (await getJson(CDP, '/json/list')).find((t) => t.type === 'page');
  const ws = new WS(page.webSocketDebuggerUrl);
  await ws.open();
  let id = 0; const pending = new Map();
  ws.onmessage = (raw) => { let m; try { m = JSON.parse(raw); } catch { return; } if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
  const send = (method, params) => new Promise((res) => { const n = ++id; pending.set(n, res); ws.send(JSON.stringify({ id: n, method, params: params || {} })); });
  const evalJs = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.result && r.result.exceptionDetails) throw new Error(((r.result.exceptionDetails.exception || {}).description) || 'eval threw');
    return r.result && r.result.result ? r.result.result.value : undefined;
  };
  await send('Runtime.enable'); await send('Page.enable');
  await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/` });
  await sleep(3500);

  // Wait for the harness, and report what it actually exposes.
  let ready = false;
  for (let i = 0; i < 60; i++) {
    if (await evalJs("typeof paintLive === 'function' && typeof chatScroller === 'function' ? 1 : 0").catch(() => 0)) { ready = true; break; }
    await sleep(250);
  }
  if (!ready) { console.error('harness never came up. console tail:\n' + stderr.slice(-600)); process.exit(1); }

  const globals = await evalJs(`(() => {
    const want = ['applyDelta','paintLive','renderLive','startLive','scrollBottom','chatScroller','finalizeLive','S','markHollowMessage','scrollToBottom','stickToBottom'];
    const out = {};
    for (const w of want) { try { out[w] = typeof eval(w); } catch (e) { out[w] = 'ERR'; } }
    return out;
  })()`);
  console.log('globals:', JSON.stringify(globals));

  /* ── the experiment ──────────────────────────────────────────────────── */
  const out = await evalJs(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const frame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const sc = chatScroller();
    const chat = document.getElementById('chat');

    // Seed a transcript tall enough to scroll. Plain divs: this experiment is
    // about scroll geometry, not about how a message is rendered.
    for (let i = 0; i < 40; i++) {
      const d = document.createElement('div');
      d.className = 'msg assistant';
      d.style.height = '140px';
      d.textContent = 'seed ' + i;
      chat.appendChild(d);
    }
    scrollBottom(true);
    await frame(); await sleep(120);

    const seed = { top: Math.round(sc.scrollTop), h: sc.scrollHeight, client: sc.clientHeight };
    const stick = (typeof S !== 'undefined') ? S.stickToBottom : 'n/a';

    // Stream a long reply: 60 chunks, each adding a paragraph of real text.
    const samples = [];
    for (let i = 0; i < 60; i++) {
      applyDelta({ type: 'text_delta', delta: 'paragraph ' + i + '. ' + 'Lorem ipsum dolor sit amet consectetur adipiscing elit sed do. '.repeat(3) + '\\n\\n' });
      if (typeof renderLive === 'function') renderLive(true); else paintLive();
      await frame();
      samples.push({
        i,
        top: Math.round(sc.scrollTop),
        h: sc.scrollHeight,
        gap: Math.round(sc.scrollHeight - sc.scrollTop - sc.clientHeight),
      });
    }
    const end = samples[samples.length - 1];
    return {
      seed,
      stickToBottomAtStart: stick,
      firstSample: samples[0],
      midSample: samples[Math.floor(samples.length / 2)],
      lastSample: end,
      topMoved: end.top - seed.top,
      heightGrew: end.h - seed.h,
      // A following viewport keeps the gap near 0 the whole way. One that does
      // not follow leaves a large gap that only closes at the end.
      gapsSeen: samples.map((s) => s.gap).filter((g, i2) => i2 % 10 === 0),
    };
  })()`);

  console.log('\n--- #14 reproduction ---');
  console.log(JSON.stringify(out, null, 2));

  /* ── experiment 2: the natural throttled path, and where the text lands ──
   *
   * Experiment 1 forced a paint every iteration with renderLive(true), which
   * bypasses renderLive's own throttle and its liveRaf guard. This one calls
   * renderLive() the way a real stream does and lets the throttle decide, then
   * asks where the accumulated text actually ended up. If the viewport follows
   * but the text is not landing at the end of the message, #14 is a rendering
   * problem rather than a scrolling one. */
  const out2 = await evalJs(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const sc = chatScroller();
    if (typeof S !== 'undefined' && S.live) { try { finalizeLive(); } catch (e) { /* fine */ } }
    const samples = [];
    for (let i = 0; i < 25; i++) {
      // Each chunk ends with a marker so its position in the message can be
      // checked afterwards.
      applyDelta({ type: 'text_delta', delta: 'chunk ' + i + '-END ' + 'word '.repeat(20) + '\\n\\n' });
      renderLive();            // NOT forced: the throttle decides, as in a real stream
      await sleep(45);
      const L = (typeof S !== 'undefined') ? S.live : null;
      const md = L ? L.md : null;
      samples.push({
        i,
        gap: Math.round(sc.scrollHeight - sc.scrollTop - sc.clientHeight),
        textLen: md ? md.textContent.length : -1,
      });
    }
    await sleep(200);
    if (typeof renderLive === 'function') renderLive(true);
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const L = (typeof S !== 'undefined') ? S.live : null;
    const md = L ? L.md : null;
    const text = md ? md.textContent : '';
    // Every marker must be present, and in order: a tail that lands in the wrong
    // place shows up here as a missing or out-of-order chunk.
    const seen = [];
    for (let i = 0; i < 25; i++) {
      const at = text.indexOf('chunk ' + i + '-END');
      seen.push(at);
    }
    const ordered = seen.every((v, i) => v >= 0 && (i === 0 || v > seen[i - 1]));
    return {
      lastSample: samples[samples.length - 1],
      gaps: samples.map((s) => s.gap).filter((g, i) => i % 5 === 0),
      textLen: text.length,
      markersFound: seen.filter((v) => v >= 0).length,
      markersInOrder: ordered,
      firstMissing: seen.findIndex((v) => v < 0),
      finalGap: Math.round(sc.scrollHeight - sc.scrollTop - sc.clientHeight),
    };
  })()`);
  console.log('\n--- experiment 2: natural throttled path + text placement ---');
  console.log(JSON.stringify(out2, null, 2));

  /* ── experiment 3: what a reader's scroll does to following ──────────────
   *
   * Experiments 1 and 2 both started with stickToBottom true and never touched
   * it, and both followed perfectly. A real reader scrolls. This asks what a
   * scroll-up mid-stream does, and whether reaching the bottom again brings
   * following back - which is the difference between "the view is broken" and
   * "follow mode was disengaged and nothing offered a way back". */
  const out3 = await evalJs(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const sc = chatScroller();
    if (typeof S !== 'undefined' && S.live) { try { finalizeLive(); } catch (e) { /* fine */ } }
    scrollBottom(true);
    await sleep(80);

    const before = { stick: S.stickToBottom, top: Math.round(sc.scrollTop) };

    // A wheel-up gesture, exactly as the listener in app.ts sees it.
    sc.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true, cancelable: true }));
    sc.scrollTop = Math.max(0, sc.scrollTop - 600);
    sc.dispatchEvent(new Event('scroll'));
    await sleep(260);
    const afterScrollUp = { stick: S.stickToBottom };

    // Keep streaming with following disengaged.
    for (let i = 0; i < 12; i++) {
      applyDelta({ type: 'text_delta', delta: 'more ' + i + ' ' + 'word '.repeat(25) + '\\n\\n' });
      renderLive(true);
      await sleep(30);
    }
    const gapWhileDetached = Math.round(sc.scrollHeight - sc.scrollTop - sc.clientHeight);

    // Drag back down but stop short of the bottom - the case the strict
    // BOTTOM_EPSILON of 2px is about.
    sc.scrollTop = sc.scrollHeight - sc.clientHeight - 40;
    sc.dispatchEvent(new Event('scroll'));
    await sleep(260);
    const afterShortDrag = { stick: S.stickToBottom, gap: Math.round(sc.scrollHeight - sc.scrollTop - sc.clientHeight) };

    // Stream more: does it follow now?
    const topBefore = Math.round(sc.scrollTop);
    for (let i = 0; i < 12; i++) {
      applyDelta({ type: 'text_delta', delta: 'tail ' + i + ' ' + 'word '.repeat(25) + '\\n\\n' });
      renderLive(true);
      await sleep(30);
    }
    const topAfter = Math.round(sc.scrollTop);

    // Now reach the actual bottom and try again.
    sc.scrollTop = sc.scrollHeight;
    sc.dispatchEvent(new Event('scroll'));
    await sleep(260);
    const afterExactBottom = { stick: S.stickToBottom };
    const topBefore2 = Math.round(sc.scrollTop);
    for (let i = 0; i < 12; i++) {
      applyDelta({ type: 'text_delta', delta: 'end ' + i + ' ' + 'word '.repeat(25) + '\\n\\n' });
      renderLive(true);
      await sleep(30);
    }
    return {
      before,
      afterScrollUp,
      gapWhileDetached,
      afterShortDrag,
      movedWhileDetached: topAfter - topBefore,
      afterExactBottom,
      movedAfterReattach: Math.round(sc.scrollTop) - topBefore2,
    };
  })()`);
  console.log('\n--- experiment 3: reader scroll and follow mode ---');
  console.log(JSON.stringify(out3, null, 2));

  const verdict = (() => {
    if (!out) return 'no data';
    const g0 = out.firstSample ? out.firstSample.gap : null;
    const gN = out.lastSample ? out.lastSample.gap : null;
    if (g0 === null) return 'inconclusive';
    if (gN != null && gN > 200) return '(a) VIEWPORT DOES NOT FOLLOW - gap grew to ' + gN + 'px during the stream';
    if (gN != null && gN <= 200) return 'viewport FOLLOWS - gap stayed at ' + gN + 'px; #14 is therefore (b) a rendering problem, not scrolling';
    return 'inconclusive';
  })();
  console.log('\nVERDICT: ' + verdict);
  process.exit(0);
})().catch((e) => { console.error('ERROR: ' + (e && e.stack || e)); process.exit(1); });