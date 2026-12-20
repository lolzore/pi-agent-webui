/*
 * Four small requests from the same round of feedback:
 *
 *  1. the pi location sits at the very bottom of General (it was at the top)
 *  2. the Shorts tab no longer offers "Open with" - the choice is gone
 *  3. the whole Shorts tab only exists in the desktop (Electron) app
 *  4. the timers are whole seconds ("total 16s", not "total 15.6s")
 *
 * Usage: node test-context-menu.js <browserPath>
 */
'use strict';
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const browser = process.argv[2];
const fail = (m) => { console.error('FAIL: ' + m); process.exit(1); };
if (!browser || !fs.existsSync(browser)) { console.error('no browser at ' + browser); process.exit(2); }
const ROOT = path.resolve(__dirname, '..');
const PORT = 27300 + (process.pid % 200);
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-ctxmenu-'));
fs.mkdirSync(path.join(scratch, 'agent'), { recursive: true });
fs.mkdirSync(path.join(scratch, 'sessions'), { recursive: true });
fs.writeFileSync(path.join(scratch, 'webui.json'), JSON.stringify({ onboarded: true }));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let bridge = null;
const cleanup = () => { try { if (bridge) bridge.kill(); } catch { /* gone */ } try { fs.rmSync(scratch, { recursive: true, force: true }); } catch { /* gone */ } };
process.on('exit', cleanup);
(async () => {
  bridge = spawn(process.execPath, [path.join(ROOT, 'bridge', 'server.js')], {
    env: Object.assign({}, process.env, {
      PI_AGENT_DIR: path.join(scratch, 'agent'), PI_CODING_AGENT_DIR: path.join(scratch, 'agent'),
      PI_CODING_AGENT_SESSION_DIR: path.join(scratch, 'sessions'), WORKSPACE_DIR: scratch,
      PI_SESSION_DIR: path.join(scratch, 'sessions'), PI_WEBUI_SETTINGS: path.join(scratch, 'webui.json'),
      PI_WEBUI_LAST_SESSION: path.join(scratch, 'last.json'),
      PI_COMMAND: `${process.execPath} ${path.join(ROOT, 'bridge', 'mock_agent.js')}`,
      PI_LLAMA_SCAN: 'off', PORT: String(PORT),
    }), stdio: ['ignore', 'ignore', 'pipe'],
  });
  let up = false;
  for (let i = 0; i < 80; i++) {
    try { await new Promise((res, rej) => { http.get({ host: '127.0.0.1', port: PORT, path: '/api/health' }, (r) => { r.resume(); r.on('end', res); }).on('error', rej); }); up = true; break; } catch { /* not yet */ }
    await sleep(200);
  }
  if (!up) fail('bridge never came up');
  const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-ctxmenu-b-'));
  const launched = require('./ws-min.js').launchBrowser(browser, ['--headless=new', '--disable-gpu', '--no-first-run', '--disable-extensions', '--window-size=1280,800', '--user-data-dir=' + userDir, 'about:blank']);
  const child = launched.child;
  const cleanupBrowser = () => { try { child.kill(); } catch { /* gone */ } try { fs.rmSync(userDir, { recursive: true, force: true }); } catch { /* gone */ } };
  process.on('exit', cleanupBrowser);
  let DBG = 0; try { DBG = await launched.port; } catch (e) { fail(e.message); }
  let page = null;
  for (let i = 0; i < 100; i++) {
    try { const list = await new Promise((res, rej) => { http.get({ host: '127.0.0.1', port: DBG, path: '/json/list' }, (r) => { let b = ''; r.setEncoding('utf8'); r.on('data', (c) => { b += c; }); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); }).on('error', rej); }); page = (list || []).find((t) => t.type === 'page'); if (page) break; } catch { /* not ready */ }
    await sleep(150);
  }
  if (!page) fail('browser never exposed a page');
  const WS = require('./ws-min.js');
  const ws = new WS(page.webSocketDebuggerUrl); await ws.open();
  let id = 0; const pending = new Map(); const problems = [];
  ws.onmessage = (raw) => { let m; try { m = JSON.parse(raw); } catch { return; } if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; } if (m.method === 'Runtime.exceptionThrown') { const e = m.params.exceptionDetails || {}; problems.push(((e.exception && (e.exception.description || e.exception.value)) || e.text || '?')); } };
  const send = (method, params) => new Promise((res) => { const n = ++id; pending.set(n, res); ws.send(JSON.stringify({ id: n, method, params: params || {} })); });
  const evalJs = async (expr) => { const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }); if (r.result && r.result.exceptionDetails) throw new Error((r.result.exceptionDetails.exception || {}).description || 'eval threw'); return r.result && r.result.result ? r.result.result.value : undefined; };
  await send('Runtime.enable'); await send('Page.enable');
  // Simulate the Electron preload before the page's context-menu module runs.
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `
    window.__ctxCb = null;
    window.__ctxActions = [];
    window.piDesktop = {
      postMessage: () => {},
      embedState: async () => ({}),
      onContextMenu: (cb) => { window.__ctxCb = cb; },
      contextAction: (a, v) => { window.__ctxActions.push([a, v == null ? '' : String(v)]); },
    };
  ` });
  await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/` });
  for (let i = 0; i < 160; i++) {
    if (await evalJs("typeof applySettings === 'function' && typeof S === 'object' && (S.historyRender || 0) > 0 && typeof window.__ctxCb === 'function' ? 1 : 0")) break;
    await sleep(250);
  }
  const geo = JSON.parse(await evalJs(`(() => {
    document.querySelectorAll('dialog[open]').forEach((d) => d.close());
    SET.themeBg = 'data:video/mp4;base64,AAAA';
    applySettings();
    const inp = document.getElementById('input');
    inp.value = 'teh quick brwon fox';
    inp.focus();
    inp.setSelectionRange(0, 3);
    window.__ctxSeen = [];
    document.addEventListener('contextmenu', (e) => {
      window.__ctxSeen.push({ tag: e.target.tagName, id: e.target.id, prevented: e.defaultPrevented });
    }, true);
    const r = inp.getBoundingClientRect();
    const v = document.querySelector('#bg-media video');
    const bg = document.getElementById('bg-media');
    // direct contextmenu on the decorative video must be blocked
    let videoPrevented = false;
    if (v) {
      const ev = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
      v.dispatchEvent(ev);
      videoPrevented = ev.defaultPrevented;
    }
    return JSON.stringify({
      x: r.left + 35, y: r.top + 12,
      hasVideo: !!v,
      controls: v ? v.controls : null,
      pe: v ? getComputedStyle(v).pointerEvents : null,
      inlinePe: v ? v.style.pointerEvents : null,
      tabIndex: v ? v.tabIndex : null,
      videoPrevented,
      bgPe: getComputedStyle(bg).pointerEvents,
    });
  })()`));
  await sleep(250);
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: geo.x, y: geo.y, button: 'right', clickCount: 1 });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: geo.x, y: geo.y, button: 'right', clickCount: 1 });
  await sleep(200);
  const res = JSON.parse(await evalJs(`(async () => {
    const out = {};
    out.targets = window.__ctxSeen.slice();
    // Electron main sends the editable context-menu event over IPC; invoke the callback.
    window.__ctxCb({
      x: ${JSON.stringify(geo.x)}, y: ${JSON.stringify(geo.y)}, isEditable: true,
      selectionText: 'teh', misspelledWord: 'teh', suggestions: ['the', 'tea'],
      canCut: true, canCopy: true, canPaste: true, canSelectAll: true,
    });
    await new Promise((r) => setTimeout(r, 120));
    const menus = [...document.querySelectorAll('.model-menu')];
    const m = menus[menus.length - 1];
    out.menuOpen = !!m;
    const labels = m ? [...m.querySelectorAll('.model-label')].map((n) => n.textContent) : [];
    out.labels = labels;
    out.hasSuggestions = labels.includes('the') && labels.includes('tea');
    out.hasDictionary = labels.some((l) => /add to dictionary/i.test(l));
    out.hasEdit = labels.includes('Cut') && labels.includes('Copy') && labels.includes('Paste');
    const row = m ? [...m.querySelectorAll('.model-item')].find((n) => (n.textContent || '').trim() === 'the') : null;
    if (row) row.click();
    await new Promise((r) => setTimeout(r, 60));
    out.actions = window.__ctxActions.slice();
    if (typeof closeAllMenus === 'function') closeAllMenus();
    return JSON.stringify(out);
  })()`));
  const fails = [];
  const ok = (cond, msg) => { if (!cond) fails.push(msg); else console.log('  PASS ' + msg); };
  ok(geo.hasVideo, 'background video element exists');
  ok(geo.controls === false, 'background video has no controls');
  ok(geo.pe === 'none' && geo.inlinePe === 'none' && geo.bgPe === 'none', 'background video cannot be hit by the pointer');
  ok(geo.tabIndex === -1, 'background video is not focusable');
  ok(geo.videoPrevented, 'right-click on the background video is suppressed');
  ok(res.targets.length >= 1 && res.targets[res.targets.length - 1].tag === 'TEXTAREA' && res.targets[res.targets.length - 1].id === 'input',
    'right-clicking the composer targets the textarea, not the background video: ' + JSON.stringify(res.targets));
  ok(res.targets.every((t) => !t.prevented), 'the editable context-menu event reaches Electron for the suggestions menu');
  ok(res.menuOpen, 'editable context menu opens in the page');
  ok(res.hasSuggestions, 'spelling suggestions are listed: ' + JSON.stringify(res.labels));
  ok(res.hasDictionary, 'Add to dictionary is offered');
  ok(res.hasEdit, 'Cut/Copy/Paste remain available');
  ok(res.actions.some((a) => a[0] === 'replace' && a[1] === 'the'), 'picking a suggestion sends replaceMisspelling: ' + JSON.stringify(res.actions));
  ok(problems.length === 0, 'page reported no errors: ' + JSON.stringify(problems));
  ws.close(); cleanupBrowser(); cleanup();
  if (fails.length) { for (const f of fails) console.error('FAIL: ' + f); process.exit(1); }
  console.log('PASS context menu: spelling suggestions win over the background video');
  process.exit(0);
})().catch((e) => { cleanup(); console.error('FAIL: ' + (e && e.stack ? e.stack : String(e))); process.exit(1); });
