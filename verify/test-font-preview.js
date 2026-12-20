/*
 * Regression test for issue #3: preview the font in the appearance dialog.
 *
 * The preview was wired to mouseenter/mouseleave and nothing else. A menu has
 * other ways to be navigated, and the preview ignored every one of them:
 *
 *   - openMenu() had no keyboard route through its rows at all. The arrows did
 *     nothing and Enter always took the *first* row, so a reader who typed a
 *     filter and arrowed down was picking a row the highlight had never mentioned.
 *   - filtering the list left the preview on whichever row had been last hovered,
 *     while the list underneath it changed completely.
 *   - a menu that closed mid-hover never fired mouseleave, so the preview stayed
 *     on the last row indefinitely with nothing on screen to explain it.
 *
 * Also asserted, because it is the property that makes a hover safe at all:
 * previewing must not commit. It touches one element's font-family and nothing
 * else - no setting, no transcript.
 *
 * Usage: node test-font-preview.js <baseUrl> <browserPath>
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
if (!base) { console.error('usage: node test-font-preview.js <baseUrl> <browserPath>'); process.exit(2); }
if (!browser || !fs.existsSync(browser)) { console.error('no browser at ' + browser); process.exit(2); }

const PORT = 9640 + (process.pid % 250);
const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-fontprev-'));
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
  await sleep(1800);
  for (let i = 0; i < 80; i++) {
    if (await evalJs("typeof openFontMenu === 'function' && typeof loadSystemFonts === 'function' ? 1 : 0")) break;
    await sleep(250);
  }

  const res = await evalJs(`(async () => {
    const out = {};
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    /* Every lookup is scoped to the menu that openMenu() returned. The page
     * already has a .model-menu of its own - the model picker, built at startup -
     * so a document-wide query for the search box finds *that* one and the keys
     * go to a menu that is not being tested. Two of them are in the DOM at once,
     * which is exactly why a document-wide query looks like it works and then
     * tests nothing. */
    let menu = null;
    const arrow = (key) => {
      const box = menu && menu.querySelector('input[type="search"]');
      if (!box) return false;
      box.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
      return true;
    };
    const type = (text) => {
      const box = menu && menu.querySelector('input[type="search"]');
      if (!box) return false;
      box.value = text;
      box.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    };

    /* ---- 1. a synthetic menu, so the callbacks can be counted rather than felt ---- */
    const seen = [];
    const anchor = document.createElement('button');
    document.body.appendChild(anchor);
    const items = ['alpha', 'beta', 'gamma', 'delta'].map((v, i) => ({
      label: v + ' ' + i, value: v,
      onHover: (it) => seen.push('hover:' + it.value),
      onHoverEnd: (it) => seen.push('end:' + it.value),
      onPick: () => { seen.push('pick:' + v); },
    }));
    closeAllMenus();
    menu = openMenu(anchor, items, { title: 'probe', width: 260, search: 'search…' });
    await wait(150);
    out.menuOpened = !!menu;
    out.rowsDrawn = menu ? menu.querySelectorAll('.model-item').length : 0;

    // the first row is what Enter would take, so it is what gets previewed
    out.previewFollowsOpen = seen.indexOf('hover:alpha') >= 0;

    seen.length = 0;
    arrow('ArrowDown');
    await wait(60);
    out.arrowMovesPreview = seen.indexOf('hover:beta') >= 0;
    out.arrowMarksTheRow = !!(menu && menu.querySelector('.model-item.kbsel'));

    seen.length = 0;
    arrow('ArrowDown');
    arrow('ArrowDown');
    await wait(60);
    out.arrowUpDown = seen.filter((s) => s === 'hover:gamma' || s === 'hover:delta').length === 2;

    seen.length = 0;
    arrow('ArrowUp');
    await wait(60);
    out.arrowUpGoesBack = seen.indexOf('hover:gamma') >= 0;

    // Enter takes the highlighted row, not always the first
    seen.length = 0;
    arrow('Enter');
    await wait(80);
    out.enterTakesTheHighlight = seen.indexOf('pick:delta') >= 0 || seen.indexOf('pick:gamma') >= 0;

    // filtering previews the first match, not the row that was last hovered
    closeAllMenus();
    await wait(80);
    seen.length = 0;
    menu = openMenu(anchor, items, { title: 'probe', width: 260, search: 'search…' });
    await wait(150);
    seen.length = 0;
    type('delta');
    await wait(120);
    out.filterPreviewsTheMatch = seen.indexOf('hover:delta') >= 0;

    // closing lets go of whatever was previewed
    seen.length = 0;
    closeAllMenus();
    await wait(80);
    out.closeClearsThePreview = seen.some((s) => s.indexOf('end:') === 0);
    anchor.remove();

    /* ---- 2. the real font menu, checked by what the reader can see ---- */
    await loadSystemFonts();
    out.fontsLoaded = (systemFonts || []).length;
    closeAllMenus();
    await wait(80);
    out.previewNotInRow = !document.querySelector('.font-row #font-preview');
    openFontMenu();
    await wait(400);
    menu = MENUS[MENUS.length - 1] || null;
    const previewEl = menu ? menu.querySelector('#font-preview') : null;
    out.previewExists = !!previewEl;
    out.previewInsideMenu = !!previewEl && !!menu && previewEl.closest('.model-menu') === menu;
    if (out.previewExists) {
      const family = () => getComputedStyle(previewEl).fontFamily;
      out.cleanStart = family();
      const rows = menu ? [...menu.querySelectorAll('.model-item')] : [];
      out.fontRows = rows.length;
      /* The first row is the "System (Segoe UI)" preset, whose value is the empty
       * string - it resolves to the default face, so previewing it is a no-op by
       * design. Asserting that opening changes the preview would be asserting a
       * bug. What matters is that hovering a real font changes it, and that
       * arrowing moves the preview *off* whatever was hovered. */
      out.firstRowIsTheSystemPreset = rows.length > 0 && rows[0].textContent.indexOf('System') >= 0;

      const target = rows[rows.length - 1];
      target.dispatchEvent(new MouseEvent('mouseenter', { bubbles: false }));
      await wait(100);
      const afterHover = family();
      out.hoverChangesThePreview = afterHover !== out.cleanStart;
      out.previewNamesTheHoveredFont = afterHover.indexOf(target.textContent.trim()) >= 0;

      const box = menu && menu.querySelector('input[type="search"]');
      if (box) {
        box.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
        await wait(150);
        // the point of the review: the preview must FOLLOW, not stay behind
        out.arrowMovesOffTheHoveredRow = family() !== afterHover;
      }

      // and closing removes the menu (and its inline preview) cleanly
      closeAllMenus();
      await wait(120);
      out.closeClearsIt = !document.getElementById('font-preview');
    }

    /* ---- 3. previewing must not commit ---- */
    closeAllMenus();
    await wait(80);
    const beforeSet = JSON.stringify({ font: SET.font, chatFont: SET.chatFont });
    const beforeChat = (document.getElementById('chat') || { textContent: '' }).textContent;
    await loadSystemFonts();
    openFontMenu();
    await wait(400);
    const rows2 = [...document.querySelectorAll('.model-menu .model-item')];
    for (const r of rows2.slice(0, 6)) r.dispatchEvent(new MouseEvent('mouseenter', { bubbles: false }));
    await wait(120);
    const box2 = document.querySelector('.model-menu input[type="search"]');
    if (box2) for (let i = 0; i < 5; i++) box2.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    await wait(150);
    out.setUnchanged = JSON.stringify({ font: SET.font, chatFont: SET.chatFont }) === beforeSet;
    out.transcriptUnchanged = (document.getElementById('chat') || { textContent: '' }).textContent === beforeChat;
    closeAllMenus();
    await wait(80);

    return out;
  })()`);

  if (!res) fail('the page returned nothing');

  const checks = [];
  const want = (label, ok, detail) => checks.push({ label, ok: ok === true, detail: detail === undefined ? '' : JSON.stringify(detail) });

  want('the probe menu opened', res.menuOpened, res.menuOpened);
  want('...and drew every row', res.rowsDrawn === 4, res.rowsDrawn);
  want('opening previews the row Enter would take', res.previewFollowsOpen, res.previewFollowsOpen);
  want('ArrowDown moves the preview', res.arrowMovesPreview, res.arrowMovesPreview);
  want('...and marks the row it moved to with its own cursor class', res.arrowMarksTheRow, res.arrowMarksTheRow);
  want('ArrowDown twice moves it twice', res.arrowUpDown, res.arrowUpDown);
  want('ArrowUp goes back', res.arrowUpGoesBack, res.arrowUpGoesBack);
  want('Enter takes the highlighted row, not always the first', res.enterTakesTheHighlight, res.enterTakesTheHighlight);
  want('filtering previews the row that matches', res.filterPreviewsTheMatch, res.filterPreviewsTheMatch);
  want('closing a menu lets go of the preview', res.closeClearsThePreview, res.closeClearsThePreview);

  if (!res.previewExists) fail('the font picker menu has no #font-preview element');
  want('the preview is not in the settings font row', res.previewNotInRow, res.previewNotInRow);
  want('the preview sits inside the font picker menu', res.previewInsideMenu, res.previewInsideMenu);
  want('the font list loaded', res.fontsLoaded > 0, res.fontsLoaded);
  want('the first row is the System preset (whose preview is a no-op by design)', res.firstRowIsTheSystemPreset, res.firstRowIsTheSystemPreset);
  want('hovering a real font changes the preview', res.hoverChangesThePreview, res.hoverChangesThePreview);
  want('...and the preview shows the font that row names', res.previewNamesTheHoveredFont, res.previewNamesTheHoveredFont);
  want('arrowing moves the preview off the hovered row', res.arrowMovesOffTheHoveredRow, res.arrowMovesOffTheHoveredRow);
  want('...and closing clears it again', res.closeClearsIt, { clean: res.cleanStart, after: 'see detail' });

  want('previewing writes no setting', res.setUnchanged, res.setUnchanged);
  want('...and nothing lands in the transcript', res.transcriptUnchanged, res.transcriptUnchanged);

  let bad = 0;
  for (const c of checks) {
    if (!c.ok) bad++;
    console.log(`  ${c.ok ? 'ok  ' : 'FAIL'} ${c.label}${c.ok ? '' : '  <- ' + c.detail}`);
  }
  ws.close();
  cleanup();
  if (bad) { console.error(`\n${bad} of ${checks.length} checks failed`); process.exit(1); }
  console.log(`\nPASS #3 all ${checks.length} checks`);
  process.exit(0);
})().catch((e) => { console.error('FAIL: ' + (e && e.stack ? e.stack : String(e))); process.exit(1); });
