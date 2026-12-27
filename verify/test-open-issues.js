/*
 * Browser checks for the current open-issue batch.
 *
 * Run against a bridge serving the test bundle:
 *   node test-open-issues.js http://127.0.0.1:PORT <browserPath>
 *
 * The suite owns no bridge: it uses the page's test harness, the same surface
 * the other browser tests use. Server/extension behavior is covered separately.
 */
'use strict';
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const base = process.argv[2];
const browser = process.argv[3];
const fail = (m) => { console.error('FAIL: ' + m); process.exit(1); };
const ok = (m) => console.log('  PASS ' + m);
if (!base) { console.error('usage: node test-open-issues.js <baseUrl> <browserPath>'); process.exit(2); }
if (!browser || !fs.existsSync(browser)) { console.error('no browser at ' + browser); process.exit(2); }

const { launchBrowser } = require('./ws-min.js');
const WS = require('./ws-min.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const getJson = (port, p) => new Promise((res, rej) => {
  http.get({ host: '127.0.0.1', port, path: p }, (r) => {
    let b = ''; r.setEncoding('utf8'); r.on('data', (c) => { b += c; });
    r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } });
  }).on('error', rej);
});

(async () => {
  const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-open-issues-'));
  const launched = launchBrowser(browser, ['--headless=new', '--disable-gpu', '--no-first-run', '--disable-extensions', '--window-size=1280,900', '--user-data-dir=' + userDir, 'about:blank']);
  const child = launched.child;
  let ws = null;
  const cleanup = () => {
    try { if (ws) ws.socket.destroy(); } catch { /* gone */ }
    try { child.kill(); } catch { /* gone */ }
    try { fs.rmSync(userDir, { recursive: true, force: true }); } catch { /* gone */ }
  };
  process.on('exit', cleanup);

  let dbg = 0;
  try { dbg = await launched.port; } catch (e) { fail(e.message); }
  let page = null;
  for (let i = 0; i < 100; i++) {
    try { const list = await getJson(dbg, '/json/list'); page = list.find((t) => t.type === 'page'); if (page) break; } catch { /* not ready */ }
    await sleep(150);
  }
  if (!page) fail('browser never exposed a page');
  ws = new WS(page.webSocketDebuggerUrl);
  await ws.open();

  let id = 0; const pending = new Map(); const problems = [];
  ws.onmessage = (raw) => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
    if (m.method === 'Runtime.exceptionThrown') {
      const d = m.params.exceptionDetails || {};
      problems.push((d.exception && (d.exception.description || d.exception.value)) || d.text || '?');
    }
  };
  const send = (method, params) => new Promise((res) => { const n = ++id; pending.set(n, res); ws.send(JSON.stringify({ id: n, method, params: params || {} })); });
  const evalJs = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.result && r.result.exceptionDetails) throw new Error((r.result.exceptionDetails.exception || {}).description || 'eval threw');
    return r.result && r.result.result ? r.result.result.value : undefined;
  };
  const run = async (expr, what) => {
    try { return JSON.parse(await evalJs(`(async () => { ${expr} })()`)); }
    catch (e) { fail(`${what}: ${e.message}`); }
  };

  await send('Runtime.enable');
  await send('Page.enable');
  await send('Page.navigate', { url: base + '/' });
  for (let i = 0; i < 160; i++) {
    if (await evalJs("typeof S === 'object' && typeof openSettings === 'function' && typeof startLive === 'function' && typeof checkBuild === 'function' ? 1 : 0")) break;
    await sleep(200);
  }

  // A real SVG, not an OS-dependent gear glyph.
  const gear = await run(`
    const b = document.getElementById('btn-settings');
    return JSON.stringify({ svg: !!b.querySelector('svg'), text: b.textContent.trim(), label: b.getAttribute('aria-label') });
  `, 'settings icon');
  if (!gear.svg || gear.text.includes('⚙') || !gear.label) fail('settings button is not a labeled SVG: ' + JSON.stringify(gear));
  ok('settings uses a labeled inline SVG');

  // #55: during streaming, a paragraph after a blank line must not jump above
  // the already-painted paragraph before the message finishes.
  const liveOrder = await run(`
    const host = transcriptHost();
    host.replaceChildren();
    startLive();
    applyDelta({ type: 'text_delta', delta: 'First streamed paragraph' });
    paintLive();
    applyDelta({ type: 'text_delta', delta: String.fromCharCode(10, 10) + 'Second streamed paragraph' });
    paintLive();
    const md = S.live && S.live.root.querySelector('.md');
    const stable = md ? md.querySelector('.md-stable') : null;
    const tail = md ? md.querySelector('.md-tail') : null;
    const ordered = !!stable && !!tail
      && (stable.compareDocumentPosition(tail) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
      && md.innerText.indexOf('First streamed paragraph') >= 0
      && md.innerText.indexOf('Second streamed paragraph') > md.innerText.indexOf('First streamed paragraph');
    finalizeLive({ role: 'assistant', timestamp: Date.now(), content: [{ type: 'text', text: S.live ? S.live.text : 'First streamed paragraph' + String.fromCharCode(10, 10) + 'Second streamed paragraph' }] });
    const last = host.lastElementChild; if (last) last.remove();
    return JSON.stringify({ ordered, stable: !!stable, tail: !!tail });
  `, 'streaming paragraph order');
  if (!liveOrder.ordered) fail('streaming markdown rendered the second paragraph above the first: ' + JSON.stringify(liveOrder));
  ok('streaming markdown keeps paragraph order while the response is in flight');

  // The composer placeholder names whoever the current agent is, follows the
  // Settings rename (local), and uses the remote instance's own name on switch.
  const composerPrompt = await run(`
    const inp = document.getElementById('input');
    const oldName = SET.agentName;
    const oldRemote = S.remote;
    const oldRemoteName = S.remoteName;
    const oldRemoteLook = S.remoteLook;
    const probeOrigin = 'http://remote-probe.invalid:3080';
    const oldCard = S.instanceCards[probeOrigin];
    const field = document.getElementById('set-agent-name');
    SET.agentName = 'pi'; applySettings();
    const initial = inp.placeholder;
    field.value = 'Nova';
    field.dispatchEvent(new Event('change', { bubbles: true }));
    const renamed = inp.placeholder;
    S.remote = probeOrigin;
    S.remoteName = 'probe';
    S.instanceCards[probeOrigin] = { name: 'Desk Agent' };
    S.remoteLook = null;
    applySettings();
    const remote = inp.placeholder;
    S.remote = oldRemote;
    S.remoteName = oldRemoteName;
    S.remoteLook = oldRemoteLook;
    if (oldCard === undefined) delete S.instanceCards[probeOrigin]; else S.instanceCards[probeOrigin] = oldCard;
    SET.agentName = oldName;
    applySettings();
    const restored = inp.placeholder;
    return JSON.stringify({ initial, renamed, remote, restored, wantRestored: 'Message ' + ((oldName || '').trim() || 'pi') });
  `, 'composer placeholder');
  if (composerPrompt.initial !== 'Message pi') fail('composer placeholder does not name the default agent: ' + JSON.stringify(composerPrompt));
  if (composerPrompt.renamed !== 'Message Nova') fail('composer placeholder did not follow the Settings rename: ' + JSON.stringify(composerPrompt));
  if (composerPrompt.remote !== 'Message Desk Agent') fail('composer placeholder did not use the remote instance agent name: ' + JSON.stringify(composerPrompt));
  if (composerPrompt.restored !== composerPrompt.wantRestored) fail('composer placeholder did not restore with the agent name: ' + JSON.stringify(composerPrompt));
  ok('composer placeholder says "Message {agent name}" and follows local/remote names');

  // local-only rows are gone, extension commands still have a path.
  const slash = await run(`
    const names = LOCAL_COMMANDS.map((c) => c.name);
    const fake = { name: 'mcp', description: 'MCP', source: 'extension' };
    const llama = { name: 'llama', description: 'llama.cpp', source: 'extension' };
    const old = S.commands;
    S.commands = [...(old || []), fake, llama];
    const all = allCommands().map((c) => c.name);
    const menu = menuCommands().map((c) => c.name);
    const forwarded = await handleBuiltinCommand('mcp', '');
    S.commands = old;
    return JSON.stringify({ names, all, menu, reload: MENU_BUILTINS.has('reload'), forwarded });
  `, 'slash command list');
  for (const removed of ['tts', 'autosend', 'thinking']) {
    if (slash.names.includes(removed)) fail(`/${removed} is still in the slash menu`);
  }
  if (!slash.all.includes('mcp') || !slash.all.includes('llama')) fail('extension commands are missing from the forwarding list');
  if (!slash.menu.includes('mcp')) fail('/mcp is missing from the slash menu');
  if (slash.menu.includes('llama')) fail('TUI-only /llama still advertises a menu row');
  if (slash.forwarded !== false) fail('/mcp was swallowed instead of being forwarded to pi');
  if (!slash.reload) fail('/reload is not offered by the built-in menu');
  ok('slash menu drops local toggles, keeps extension commands, and exposes /reload');

  // a command's own report opens as a detail, not the notification list.
  const notices = await run(`
    document.querySelectorAll('dialog[open]').forEach((d) => { try { d.close(); } catch {} });
    S.noticesFromCommand = true;
    const n = notice('command result probe', 'info');
    const detail = document.getElementById('notice-detail-dialog');
    const list = document.getElementById('notices-dialog');
    const out = { detail: !!detail && detail.open, list: !!list && list.open, text: detail ? detail.textContent : '' };
    if (detail) detail.close();
    S.noticesFromCommand = false;
    return JSON.stringify(out);
  `, 'command notice');
  if (!notices.detail || notices.list || !notices.text.includes('command result probe')) fail('a command notice did not open its own detail: ' + JSON.stringify(notices));
  ok('command reports open their own detail view');
  const extNotice = await run(`
    document.querySelectorAll('dialog[open]').forEach((d) => { try { d.close(); } catch {} });
    S.noticesFromCommand = true;
    handleExtensionUi({ method: 'notify', message: 'MCP servers: connected', notifyType: 'info' });
    const detail = document.getElementById('notice-detail-dialog');
    const out = { open: !!detail && detail.open, text: detail ? detail.textContent : '' };
    if (detail) detail.close();
    S.noticesFromCommand = false;
    return JSON.stringify(out);
  `, 'extension notice');
  if (!extNotice.open || !extNotice.text.includes('MCP servers')) fail('an extension command notification did not open its detail: ' + JSON.stringify(extNotice));
  ok('extension notifications from commands open their detail');
  const llamaNotice = await run(`
    document.querySelectorAll('dialog[open]').forEach((d) => { try { d.close(); } catch {} });
    const before = (S.notices || []).length;
    handleExtensionUi({ method: 'notify', message: "[pi-llama-cpp]\\nServer at 'http://127.0.0.1:8080' is unreachable.", notifyType: 'error' });
    const after = (S.notices || []).length;
    const detail = document.getElementById('notice-detail-dialog');
    const toasts = [...document.querySelectorAll('#toasts > *')].filter((t) => /unreachable/i.test(t.textContent || '')).length;
    return JSON.stringify({ added: after - before, detailOpen: !!detail && detail.open, toasts });
  `, 'llama unreachable notice');
  if (llamaNotice.added !== 0 || llamaNotice.detailOpen || llamaNotice.toasts !== 0) fail('pi-llama-cpp unreachable warning was not suppressed: ' + JSON.stringify(llamaNotice));
  ok('pi-llama-cpp server unreachable warning is hidden');
  const flag = await run(`
    const old = window.sendPrompt;
    window.sendPrompt = () => {};
    S.noticesFromCommand = false;
    input.value = '/echo flag probe';
    await sendCurrent();
    const on = S.noticesFromCommand;
    S.noticesFromCommand = false;
    window.sendPrompt = old;
    resetComposer();
    return JSON.stringify({ on });
  `, 'command notice flag');
  if (!flag.on) fail('an extension command did not keep the notice flag for its later answer');
  ok('extension commands keep the notice flag until their answer');
  const goal = await run(`
    document.querySelectorAll('dialog[open]').forEach((d) => { try { d.close(); } catch {} });
    const old = window.sendPrompt;
    let sent = 0;
    window.sendPrompt = () => { sent++; };
    S.noticesFromCommand = false;
    input.value = '/goal a test goal';
    await sendCurrent();
    const flagAfterSend = S.noticesFromCommand;
    handleExtensionUi({ method: 'notify', message: '[GOAL] goal confirmation requested', notifyType: 'info' });
    const detail = document.getElementById('notice-detail-dialog');
    const list = document.getElementById('notices-dialog');
    const out = { sent, flagAfterSend, detailOpen: !!detail && detail.open, listOpen: !!list && list.open };
    document.querySelectorAll('dialog[open]').forEach((d) => { try { d.close(); } catch {} });
    S.noticesFromCommand = false;
    window.sendPrompt = old;
    resetComposer();
    return JSON.stringify(out);
  `, '/goal notification');
  if (goal.flagAfterSend || goal.detailOpen || goal.listOpen) fail('/goal opened a full-screen notification or kept the command flag set: ' + JSON.stringify(goal));
  ok('/goal does not open a full-screen notification');
  const reload = await run(`
    document.querySelectorAll('dialog[open]').forEach((d) => { try { d.close(); } catch {} });
    const old = S.isStreaming;
    S.isStreaming = true;
    input.value = '/reload';
    const p = sendCurrent();
    const cleared = input.value;
    await p;
    const list = document.getElementById('notices-dialog');
    const flag = S.noticesFromCommand;
    S.isStreaming = old;
    return JSON.stringify({ cleared, open: !!list && list.open, flag });
  `, 'reload notification');
  if (reload.cleared !== '') fail('/reload left its text in the composer while reloading: ' + JSON.stringify(reload));
  if (reload.open || reload.flag) fail('/reload opened the notification list or left the command flag set: ' + JSON.stringify(reload));
  ok('/reload clears the composer immediately and opens no notifications');

  // Changing the thinking level survives the next state/level refresh.
  const thinking = await run(`
    const sel = document.getElementById('thinking-select');
    const oldRpc = rpc;
    const oldState = S.state;
    const calls = [];
    try {
      S.state = { ...(oldState || {}), thinkingLevel: 'high' };
      sel.innerHTML = '<option value="off">off</option><option value="low">low</option><option value="medium">medium</option><option value="high">high</option>';
      sel.value = 'high';
      rpc = (msg) => { calls.push(msg && msg.type); return Promise.resolve({}); };
      sel.value = 'medium';
      sel.onchange({ target: sel });
      await new Promise((r) => setTimeout(r, 30));
      return JSON.stringify({ calls, state: S.state && S.state.thinkingLevel, selected: sel.value });
    } finally {
      rpc = oldRpc;
      S.state = oldState;
    }
  `, 'thinking level change');
  if (!thinking.calls.includes('set_thinking_level') || thinking.state !== 'medium' || thinking.selected !== 'medium') {
    fail('changing the thinking level did not stick in the select/state: ' + JSON.stringify(thinking));
  }
  ok('thinking level changes update the select and state');

  // the statistics status uses the animated dots while it waits.
  const stats = await run(`
    const p = openStatistics();
    const during = !!document.querySelector('#statistics-sub .loading-dots');
    const text = document.getElementById('statistics-sub').textContent;
    await p;
    const after = document.querySelector('#statistics-sub .loading-dots');
    const dlg = document.getElementById('statistics-dialog');
    if (dlg) dlg.close();
    return JSON.stringify({ during, text, after: !!after });
  `, 'statistics loading state');
  if (!stats.during || stats.after) fail('statistics loading dots did not run for exactly the request: ' + JSON.stringify(stats));
  ok('statistics loading text animates and clears');

  // a bridge-named image must go through the remote proxy.
  const img = await run(`
    const old = S.remote;
    S.remote = 'http://192.0.2.10:3080';
    const local = imageDataUrl({ src: '/api/session-image?path=x' });
    const external = imageDataUrl({ src: 'https://example.test/a.png' });
    const inline = imageDataUrl({ data: 'abc', mimeType: 'image/png' });
    const chip = imageChip({ src: '/api/session-image?path=x' });
    const chipSrc = chip && chip.querySelector('img') ? chip.querySelector('img').dataset.src : null;
    S.remote = old;
    return JSON.stringify({ local, external, inline, chipSrc });
  `, 'remote image URL');
  if (!img.local.startsWith('/proxy/')) fail('remote image URL was not proxied: ' + img.local);
  if (img.external !== 'https://example.test/a.png') fail('external image URL was changed');
  if (!img.inline.startsWith('data:image/png')) fail('inline image URL was changed');
  if (!img.chipSrc || !img.chipSrc.startsWith('/proxy/')) fail('the rendered image chip did not use the proxy: ' + img.chipSrc);
  ok('remote session images use the instance proxy');

  // Switching machines must not make the local update banner appear, and
  // polling the remote banner must not destroy a selection in it.
  const remote = await run(`
    const old = { remote: S.remote, name: S.remoteName, ws: S.ws, build: S.pageBuild, shown: S.buildHintShown };
    S.remote = 'http://192.0.2.10:3080'; S.remoteName = 'desk'; S.ws = null;
    updateRemoteBanner(); updateRemoteBanner();
    const banner = document.getElementById('remote-banner');
    const span = banner.querySelector('span');
    const range = document.createRange(); range.selectNodeContents(span);
    const sel = getSelection(); sel.removeAllRanges(); sel.addRange(range);
    const before = sel.toString();
    updateRemoteBanner();
    const after = sel.toString();
    S.buildHintShown = false;
    checkBuild({ build: 'some-other-build' });
    const updateShown = !document.getElementById('banner').classList.contains('hidden');
    hideBanner();
    const remoteVisible = !banner.classList.contains('hidden');
    S.remote = old.remote; S.remoteName = old.name; S.ws = old.ws;
    S.pageBuild = old.build; S.buildHintShown = old.shown;
    updateRemoteBanner();
    return JSON.stringify({ before, after, updateShown, remoteVisible });
  `, 'remote banner');
  if (!remote.remoteVisible || !remote.before.includes('Looking at') || remote.before !== remote.after) fail('remote banner selection did not survive a poll: ' + JSON.stringify(remote));
  if (remote.updateShown) fail('the local update banner appeared for a remote build');
  ok('remote builds do not trigger the local update notice and polling preserves selection');

  // The profile controls share the normal control column.
  const layout = await run(`
    document.querySelectorAll('dialog[open]').forEach((d) => { try { d.close(); } catch {} });
    openSettings();
    const q = (s) => document.querySelector(s);
    const rect = (x) => { const r = x.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width) }; };
    const input = q('#set-agent-name');
    const upload = q('#btn-avatar-upload');
    const label = q('label[for="avatar-input"]');
    const empty = { input: rect(input), upload: rect(upload), label: rect(label), preview: !!q('#set-avatar-preview') && getComputedStyle(q('#set-avatar-preview')).display !== 'none' };
    const oldAvatar = SET.avatar;
    SET.avatar = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAAXNSR0IArs4c6QAAAARnQU1BAACxjwv8YQUAAAAJcEhZcwAADsMAAA7DAcdvqGQAAAANSURBVAjXY2D4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC';
    applySettings();
    const withAvatar = { upload: rect(upload), preview: !!q('#set-avatar-preview') && getComputedStyle(q('#set-avatar-preview')).display !== 'none' };
    SET.avatar = oldAvatar; applySettings();
    const slider = q('#set-bash-timeout');
    const range = { min: slider.min, max: slider.max, step: slider.step, value: slider.value };
    slider.value = '0'; slider.dispatchEvent(new Event('input', { bubbles: true }));
    const off = { value: SET.bashTimeout, label: q('#set-bash-timeout-val').textContent };
    slider.value = '300'; slider.dispatchEvent(new Event('input', { bubbles: true }));
    q('#settings-dialog').close();
    return JSON.stringify({ empty, withAvatar, range, off, column: input.x === upload.x, labelColumn: label.x < upload.x });
  `, 'settings layout');
  if (layout.empty.preview || layout.empty.upload.x !== layout.empty.input.x) fail('the no-avatar upload button does not share the control column: ' + JSON.stringify(layout.empty));
  if (!layout.withAvatar.preview) fail('the avatar preview did not appear');
  if (layout.range.min !== '0' || layout.range.max !== '480' || layout.range.step !== '30') fail('the bash timeout slider range is wrong: ' + JSON.stringify(layout.range));
  if (layout.off.value !== 0 || !/off/i.test(layout.off.label)) fail('the bash timeout slider does not turn off at 0');
  ok('profile controls align with the settings column and the timeout slider is 0-480/30');

  // After the final markdown render the bottom stays pinned, including the
  // layout pass that removing the streaming class causes.
  const stream = await run(`
    const chat = document.getElementById('chat');
    for (let i = 0; i < 70; i++) {
      const d = document.createElement('div'); d.className = 'msg';
      d.innerHTML = '<div class="who">you</div><div class="bubble">history ' + i + ' enough text to make a line.</div>';
      chat.appendChild(d);
    }
    S.stickToBottom = true; scrollBottom(true);
    const text = '# Final answer\\n\\nA paragraph first.\\n\\n- one\\n- two\\n- three\\n\\n~~~js\\nconst x = 1;\\n~~~\\n\\nA closing paragraph.';
    startLive();
    for (const piece of text.match(/[\\s\\S]{1,18}/g) || []) applyDelta({ type: 'text_delta', delta: piece });
    await new Promise((r) => setTimeout(r, 80));
    const liveH = S.live ? S.live.root.getBoundingClientRect().height : 0;
    finalizeLive({ role: 'assistant', content: [{ type: 'text', text }], timestamp: Date.now(), stopReason: 'stop' });
    await new Promise((r) => setTimeout(r, 180));
    const sc = chatScroller();
    const last = chat.lastElementChild;
    const lr = last ? last.getBoundingClientRect() : null;
    const sr = sc.getBoundingClientRect();
    const out = {
      liveH,
      gap: Math.round(sc.scrollHeight - sc.scrollTop - sc.clientHeight),
      bottomVisible: !!lr && lr.bottom <= sr.bottom + 2,
      top: lr ? Math.round(lr.top) : null,
      scrollerTop: Math.round(sr.top),
      stick: S.stickToBottom,
    };
    if (last) last.remove();
    return JSON.stringify(out);
  `, 'final markdown stream');
  if (!stream.liveH || stream.gap > 2 || !stream.bottomVisible || stream.top <= stream.scrollerTop + 8 || !stream.stick) fail('the final markdown answer was not left at the bottom: ' + JSON.stringify(stream));
  ok('final markdown answer stays pinned to its formatted bottom');

  // Phone viewports can reach both pickers and opening the model
  // picker does not autofocus the search field.
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  await sleep(350);
  const phone = await run(`
    document.querySelectorAll('.model-menu').forEach((m) => m.classList.add('hidden'));
    document.querySelectorAll('dialog[open]').forEach((d) => { try { d.close(); } catch {} });
    const vr = (x) => { const r = x.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), bottom: Math.round(r.bottom), right: Math.round(r.right) }; };
    const model = document.getElementById('model-btn');
    const think = document.getElementById('thinking-btn');
    const inView = (r) => r.x >= 0 && r.y >= 0 && r.right <= innerWidth + 1 && r.bottom <= innerHeight + 1;
    const modelRect = vr(model), thinkRect = vr(think);
    model.click();
    const menu = document.querySelector('.model-menu:not(.hidden)');
    const menuRect = menu ? vr(menu) : null;
    const focused = document.activeElement && document.activeElement.id;
    document.querySelectorAll('.model-menu').forEach((m) => m.classList.add('hidden'));
    const ts = document.getElementById('thinking-select');
    ts.innerHTML = '<option value="off">off</option><option value="low">low</option><option value="high">high</option>';
    ts.value = 'off';
    think.click();
    const tmenu = document.querySelector('.model-menu:not(.hidden)');
    const tRect = tmenu ? vr(tmenu) : null;
    document.querySelectorAll('.model-menu').forEach((m) => m.classList.add('hidden'));
    return JSON.stringify({ w: innerWidth, h: innerHeight, coarse: matchMedia('(pointer: coarse)').matches, model: modelRect, think: thinkRect, menu: menuRect, tmenu: tRect, inModel: inView(modelRect), inThink: inView(thinkRect), inMenu: !!menuRect && inView(menuRect), inTMenu: !!tRect && inView(tRect), focused });
  `, 'phone pickers');
  if (!phone.inModel || !phone.inThink || !phone.inMenu || !phone.inTMenu) fail('phone model/thinking controls or menus are clipped: ' + JSON.stringify(phone));
  if (!phone.coarse) fail('phone emulation did not report a coarse pointer');
  if (phone.focused === 'model-search') fail('the phone model picker autofocused its search field');
  ok('phone viewport reaches both pickers; model search does not autofocus');
  await send('Emulation.setDeviceMetricsOverride', { width: 320, height: 568, deviceScaleFactor: 1, mobile: true });
  await sleep(300);
  const small = await run(`
    document.querySelectorAll('.model-menu').forEach((m) => m.classList.add('hidden'));
    const vr = (x) => { const r = x.getBoundingClientRect(); return r.x >= 0 && r.y >= 0 && r.right <= innerWidth + 1 && r.bottom <= innerHeight + 1; };
    const m = document.getElementById('model-btn'); const t = document.getElementById('thinking-btn');
    const mRect = vr(m), tRect = vr(t);
    m.click(); const mm = document.querySelector('.model-menu:not(.hidden)');
    const mMenu = mm && vr(mm);
    document.querySelectorAll('.model-menu').forEach((x) => x.classList.add('hidden'));
    const ts = document.getElementById('thinking-select');
    ts.innerHTML = '<option value="off">off</option><option value="low">low</option><option value="high">high</option>';
    t.click(); const tm = document.querySelector('.model-menu:not(.hidden)');
    const tMenu = tm && vr(tm);
    document.querySelectorAll('.model-menu').forEach((x) => x.classList.add('hidden'));
    return JSON.stringify({ mRect, tRect, mMenu, tMenu, w: innerWidth, h: innerHeight });
  `, 'small phone pickers');
  if (!small.mRect || !small.tRect || !small.mMenu || !small.tMenu) fail('320x568 phone controls or menus are clipped: ' + JSON.stringify(small));
  ok('320x568 phone viewport reaches both pickers');
  await send('Emulation.setDeviceMetricsOverride', { width: 360, height: 800, deviceScaleFactor: 1, mobile: true });
  await sleep(250);
  const narrowSettings = await run(`
    document.querySelectorAll('dialog[open]').forEach((d) => { try { d.close(); } catch {} });
    openSettings();
    const q = (s) => document.querySelector(s);
    const x = (el) => Math.round(el.getBoundingClientRect().x);
    const label = x(q('label[for="avatar-input"]'));
    const input = x(q('#set-agent-name'));
    const upload = x(q('#btn-avatar-upload'));
    const dlg = q('#settings-dialog');
    const inside = dlg.getBoundingClientRect().right <= innerWidth + 1;
    dlg.close();
    return JSON.stringify({ label, input, upload, inside });
  `, 'narrow settings');
  if (narrowSettings.label !== narrowSettings.input || narrowSettings.upload !== narrowSettings.input || !narrowSettings.inside) fail('narrow settings controls are not on one aligned column: ' + JSON.stringify(narrowSettings));
  ok('360px settings controls share one aligned column');

  await send('Emulation.clearDeviceMetricsOverride');
  await send('Emulation.setTouchEmulationEnabled', { enabled: false });

  if (problems.length) fail('page exceptions: ' + problems.slice(0, 3).join(' | '));
  console.log('  PASS no page exceptions');
  cleanup();
  process.exit(0);
})().catch((e) => { console.error(e.stack || e); process.exit(1); });
