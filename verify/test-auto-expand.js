/*
 * Regression test for issue #12: "auto-expand tool calls does nothing", and for
 * the bug found reviewing the fix for it.
 *
 * #12 was that `autoExpandTools` was read in exactly one place - the toggle's own
 * change handler - while every site that filled a card body called
 * `classList.remove('hidden')` unconditionally. The setting therefore only applied
 * to the cards that happened to be on screen when the toggle was flipped; a card
 * created afterwards opened no matter what the setting said.
 *
 * The fix moved the decision to render time in web/src/tool-card-body.ts. That
 * introduced a second bug, which is what most of this test is about: the reader's
 * click was recorded as a boolean flag meaning "this card has been touched", and
 * the sync function then read that flag as "keep it open". A flag that can only
 * say *touched* cannot express *closed*, so the first click on an open card could
 * not close it - it re-asserted open and nothing moved. The toggle looked like it
 * worked and was in fact one-way.
 *
 * Usage: node test-auto-expand.js <baseUrl> <browserPath>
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
if (!base) { console.error('usage: node test-auto-expand.js <baseUrl> <browserPath>'); process.exit(2); }
if (!browser || !fs.existsSync(browser)) { console.error('no browser at ' + browser); process.exit(2); }

const PORT = 9710 + (process.pid % 200);
const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-autoexpand-'));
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
    if (r.result && r.result.exceptionDetails) throw new Error((r.result.exceptionDetails.exception || {}).description || 'eval threw');
    return r.result && r.result.result ? r.result.result.value : undefined;
  };

  await send('Runtime.enable');
  await send('Page.enable');
  await send('Page.navigate', { url: base + '/' });
  await sleep(1500);
  for (let i = 0; i < 80; i++) {
    if (await evalJs("typeof syncToolBodyOpen === 'function' && typeof applyAutoExpandToVisibleToolCards === 'function' ? 1 : 0")) break;
    await sleep(250);
  }

  const res = await evalJs(`(() => {
    const out = {};
    const host = document.getElementById('chat');
    /* Start from a quiet page: a live turn would move these cards into the live
     * message rather than leaving them where the assertions can see them. */
    S.live = null; S.liveDetached = null;

    /* One card, filled the way a real tool call fills it, with the head element
     * reachable so a click can be dispatched at exactly the thing a reader
     * clicks. Cards are held by reference rather than found again with a
     * selector: #chat is not empty, so ".tool-card:last-child" does not
     * describe the card that was just added. */
    const live = [];
    const makeCard = (text) => {
      const c = makeToolCard();
      c.body.textContent = text || '';
      host.appendChild(c.card);
      live.push(c);
      /* Every real fill site ends with this call - transcript.ts and stream.ts
       * both do - because a card is born hidden and the body's visibility is
       * decided here, not at creation. Filling the body without it would leave
       * every card closed whatever the setting said, and the test would then be
       * checking its own scaffolding instead of the product. */
      syncToolBodyOpen(c.body);
      return c;
    };
    const isOpen = (c) => !c.body.classList.contains('hidden');
    const clickHead = (c) => c.head.click();

    // ── the setting decides the default, at render time ──────────────────
    SET.autoExpandTools = true;
    const a1 = makeCard('hello');
    out.openByDefault = isOpen(a1);
    SET.autoExpandTools = false;
    const a2 = makeCard('hello');
    out.closedByDefault = !isOpen(a2);

    // ── flipping the toggle moves the cards already on screen (#12) ──────
    SET.autoExpandTools = true;
    applyAutoExpandToVisibleToolCards();
    out.flipOnOpensVisible = isOpen(a2);
    SET.autoExpandTools = false;
    applyAutoExpandToVisibleToolCards();
    out.flipOffClosesVisible = !isOpen(a1);

    // ── the click is a toggle, in both directions ────────────────────────
    // This is the part that was broken: the first click could not close.
    SET.autoExpandTools = true;
    host.replaceChildren();
    live.length = 0;
    const c = makeCard('output text');
    out.beforeClick = isOpen(c);
    clickHead(c);
    out.afterFirstClick = isOpen(c);          // must be false
    clickHead(c);
    out.afterSecondClick = isOpen(c);         // must be true

    // …and with the default closed, the click opens and closes too.
    SET.autoExpandTools = false;
    host.replaceChildren();
    const d = makeCard('output text');
    out.closedBeforeClick = !isOpen(d);
    clickHead(d);
    out.clickOpensWhenDefaultClosed = isOpen(d);
    clickHead(d);
    out.clickClosesAgain = !isOpen(d);

    // ── a choice survives later content, in the direction chosen ─────────
    // The documented rule is that the reader outranks the default, so a card
    // they closed must stay closed when the tool keeps writing to it.
    SET.autoExpandTools = true;
    host.replaceChildren();
    const e = makeCard('first');
    clickHead(e);                             // closed on purpose
    syncToolBodyOpen(e.body);
    out.staysClosedOnResync = !isOpen(e);
    e.body.textContent = 'more output arrived';
    syncToolBodyOpen(e.body);
    out.stillClosedAfterNewContent = !isOpen(e);

    // …and their choice survives the global toggle moving, because the click
    // outranks the setting. Here the reader closed a card, so turning the setting
    // off must not force it open.
    SET.autoExpandTools = false;
    applyAutoExpandToVisibleToolCards();
    out.closedChoiceSurvivesToggle = !isOpen(e);

    // The other direction: a card the reader opened by hand, with the setting off.
    SET.autoExpandTools = false;
    host.replaceChildren();
    live.length = 0;
    const g = makeCard('output');
    out.gStartsClosed = !isOpen(g);
    clickHead(g);
    out.readerOpenedIt = isOpen(g);
    SET.autoExpandTools = true;
    applyAutoExpandToVisibleToolCards();
    out.openChoiceSurvivesToggleOn = isOpen(g);
    SET.autoExpandTools = false;
    applyAutoExpandToVisibleToolCards();
    out.openChoiceOutranksSettingOff = isOpen(g);

    // ── an empty body stays closed either way (#290 follow-up) ───────────
    SET.autoExpandTools = true;
    host.replaceChildren();
    const f = makeCard('');
    out.emptyStaysClosedByDefault = !isOpen(f);
    clickHead(f);
    out.emptyCannotBeOpenedByClick = !isOpen(f);

    host.replaceChildren();
    delete SET.autoExpandTools;
    return out;
  })()`);

  if (!res) fail('the page returned nothing');

  const checks = [];
  const want = (label, ok, detail) => checks.push({ label, ok: ok === true, detail: detail === undefined ? '' : JSON.stringify(detail) });

  want('auto-expand on: a new card renders open', res.openByDefault === true, res.openByDefault);
  want('auto-expand off: a new card renders closed', res.closedByDefault === true, res.closedByDefault);
  want('flipping the toggle on opens the cards already on screen', res.flipOnOpensVisible === true, res.flipOnOpensVisible);
  want('flipping the toggle off closes them again', res.flipOffClosesVisible === true, res.flipOffClosesVisible);

  want('...and the click closes an open card (the one-way toggle)', res.afterFirstClick === false, res.afterFirstClick);
  want('...and a second click reopens it', res.afterSecondClick === true, res.afterSecondClick);
  want('with the default closed, a click opens the card', res.clickOpensWhenDefaultClosed === true, res.clickOpensWhenDefaultClosed);
  want('...and closes it again', res.clickClosesAgain === true, res.clickClosesAgain);
  want('a card the reader closed stays closed when content is re-synced', res.staysClosedOnResync === true, res.staysClosedOnResync);
  want('...and stays closed when the tool writes more to it', res.stillClosedAfterNewContent === true, res.stillClosedAfterNewContent);
  want('a card the reader closed is not forced open by the toggle', res.closedChoiceSurvivesToggle === true, res.closedChoiceSurvivesToggle);
  want('a card the reader opened by hand stays open with the setting off',
    res.readerOpenedIt === true && res.openChoiceOutranksSettingOff === true,
    { opened: res.readerOpenedIt, afterToggleOff: res.openChoiceOutranksSettingOff });
  want('...and survives the toggle being flipped on and back off', res.openChoiceSurvivesToggleOn === true, res.openChoiceSurvivesToggleOn);

  want('an empty body stays closed by default', res.emptyStaysClosedByDefault === true, res.emptyStaysClosedByDefault);
  want('...and cannot be opened by clicking it', res.emptyCannotBeOpenedByClick === true, res.emptyCannotBeOpenedByClick);

  ws.close();
  cleanup();
  let bad = 0;
  for (const c of checks) {
    if (!c.ok) bad++;
    console.log(`  ${c.ok ? 'ok  ' : 'FAIL'} ${c.label}${c.ok ? '' : '  <- ' + c.detail}`);
  }
  if (bad) { console.error(`\n${bad} of ${checks.length} checks failed`); process.exit(1); }
  console.log(`\nPASS #12 all ${checks.length} checks`);
  process.exit(0);
})().catch((e) => { console.error('FAIL: ' + (e && e.stack ? e.stack : String(e))); process.exit(1); });
