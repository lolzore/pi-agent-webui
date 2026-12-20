/*
 * Regression checks for the open issue batch #284, #285/#290, #286, #289 and
 * #292. The session-title and pet checks live in their existing scripts.
 *
 * Usage: node test-issues-284-292.js <baseUrl> <browserPath>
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
const ok = (m) => console.log('  PASS ' + m);
if (!base) { console.error('usage: node test-issues-284-292.js <baseUrl> <browserPath>'); process.exit(2); }
if (!browser || !fs.existsSync(browser)) { console.error('no browser at ' + browser); process.exit(2); }

const PORT = 10000 + (process.pid % 500);
const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-issues-'));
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
  let id = 0; const pending = new Map(); const problems = [];
  ws.onmessage = (raw) => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
    if (m.method === 'Runtime.exceptionThrown') {
      const d = m.params.exceptionDetails || {};
      problems.push(((d.exception && (d.exception.description || d.exception.value)) || d.text || '?'));
    }
  };
  const send = (method, params) => new Promise((res) => { const n = ++id; pending.set(n, res); ws.send(JSON.stringify({ id: n, method, params: params || {} })); });
  const evalJs = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.result && r.result.exceptionDetails) throw new Error((r.result.exceptionDetails.exception || {}).description || 'eval threw');
    return r.result && r.result.result ? r.result.result.value : undefined;
  };
  const waitFor = async (expr, ms, what) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) { if (await evalJs(expr)) return; await sleep(150); }
    fail(what);
  };

  await send('Runtime.enable');
  await send('Page.enable');
  await send('Page.navigate', { url: base + '/' });
  await waitFor("typeof pickSlash === 'function' && typeof markHollowMessages === 'function' && typeof handleBuiltinCommand === 'function' ? 1 : 0", 20000, 'the test page never loaded');
  await evalJs("document.querySelectorAll('dialog[open]').forEach((d) => { try { d.close(); } catch {} }); true");

  // A focused mode for the pre-fix comparison: only the hollow-row check.
  if (process.env.PI_ONLY === 'toggles') {
    const toggles = JSON.parse(await evalJs(`(() => {
      SET.showThinking = false; SET.showToolCalls = false; applySettings();
      const root = makeMsgShell('assistant', '12:00').root;
      const bubble = root.querySelector('.bubble');
      bubble.appendChild(makeThinking('hidden thinking'));
      bubble.appendChild(makeToolCard('bash').card);
      chat.appendChild(root);
      const live = makeMsgShell('assistant streaming', '…').root;
      live.querySelector('.bubble').appendChild(makeThinking('hidden live thinking'));
      chat.appendChild(live);
      markHollowMessages();
      const wasStreaming = live.classList.contains('streaming');
      const liveHollow = live.dataset.hollow || '';
      const liveWork = live.querySelector('.live-working');
      const liveWorkText = liveWork ? liveWork.textContent.trim() : '';
      // Once the turn is over, the same row is judged like any other message:
      // nothing visible -> hidden, and the placeholder goes with it.
      live.classList.remove('streaming');
      markHollowMessages();
      const liveFinishedHollow = live.dataset.hollow || '';
      const liveFinishedWork = !!live.querySelector('.live-working');
      renderAssistantMessage({ role: 'assistant', timestamp: Date.now(), content: [
        { type: 'thinking', thinking: 'hidden rendered thinking' },
        { type: 'toolCall', id: 'probe-rendered', name: 'bash', arguments: {} },
      ] }, {});
      const rendered = chat.lastElementChild;
      const out = {
        finalHollow: root.dataset.hollow || '',
        liveHollow,
        liveStreaming: wasStreaming,
        liveWork: !!liveWork,
        liveWorkText,
        liveFinishedHollow,
        liveFinishedWork,
        renderedHollow: (rendered && rendered.dataset.hollow) || '',
      };
      if (rendered) rendered.remove();
      root.remove(); live.remove();
      SET.showThinking = true; SET.showToolCalls = true; applySettings();
      return JSON.stringify(out);
    })()`));
    if (toggles.finalHollow !== '1') fail('#285/#290: a finished assistant row with only hidden blocks was not marked hollow: ' + JSON.stringify(toggles));
    if (!toggles.liveStreaming || toggles.liveHollow === '1') fail('#290: the live working row was hidden instead of kept as one indicator: ' + JSON.stringify(toggles));
    if (!toggles.liveWork || !/working/.test(toggles.liveWorkText)) fail('#290: the live row with both blocks hidden has no working placeholder: ' + JSON.stringify(toggles));
    if (toggles.liveFinishedHollow !== '1' || toggles.liveFinishedWork) fail('#290: the working placeholder survived the end of the turn: ' + JSON.stringify(toggles));
    if (toggles.renderedHollow !== '1') fail('#285: a rendered assistant row with only hidden blocks was not marked hollow: ' + JSON.stringify(toggles));
    ok('#285/#290 empty finished rows are hidden; the live row shows one working placeholder until the turn ends');
    ws.close(); cleanup(); process.exit(0);
  }

  /* #284: choosing a local command from the slash menu executes it immediately. */
  const slash = JSON.parse(await evalJs(`(async () => {
    input.value = '/statistics';
    input.setSelectionRange(input.value.length, input.value.length);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    const rows = [...document.querySelectorAll('.slash-menu .slash-item')];
    const i = rows.findIndex((r) => /\\/statistics/.test(r.textContent || ''));
    if (i < 0) return JSON.stringify({ found: false, rows: rows.map((r) => r.textContent) });
    pickSlash(i);
    await new Promise((r) => setTimeout(r, 180));
    const dlg = document.getElementById('statistics-dialog');
    const open = !!dlg && dlg.open;
    if (dlg) dlg.close();
    return JSON.stringify({ found: true, open });
  })()`));
  if (!slash.found) fail('#284: /statistics is not in the slash menu: ' + JSON.stringify(slash.rows));
  if (!slash.open) fail('#284: picking /statistics did not open the dialog until a later send');
  ok('#284 picking a local slash command runs it immediately');

  /* #285/#290: hidden blocks leave no hollow row behind, but the live working
   * row survives as the one indicator. */
  const toggles = JSON.parse(await evalJs(`(() => {
    SET.showThinking = false; SET.showToolCalls = false; applySettings();
    const root = makeMsgShell('assistant', '12:00').root;
    const bubble = root.querySelector('.bubble');
    bubble.appendChild(makeThinking('hidden thinking'));
    bubble.appendChild(makeToolCard('bash').card);
    chat.appendChild(root);
    const live = makeMsgShell('assistant streaming', '…').root;
    live.querySelector('.bubble').appendChild(makeThinking('hidden live thinking'));
    chat.appendChild(live);
    markHollowMessages();
    const wasStreaming = live.classList.contains('streaming');
    const liveHollow = live.dataset.hollow || '';
    const liveWork = live.querySelector('.live-working');
    const liveWorkText = liveWork ? liveWork.textContent.trim() : '';
    // Once the turn is over, the same row is judged like any other message:
    // nothing visible -> hidden, and the placeholder goes with it.
    live.classList.remove('streaming');
    markHollowMessages();
    const liveFinishedHollow = live.dataset.hollow || '';
    const liveFinishedWork = !!live.querySelector('.live-working');
    renderAssistantMessage({ role: 'assistant', timestamp: Date.now(), content: [
      { type: 'thinking', thinking: 'hidden rendered thinking' },
      { type: 'toolCall', id: 'probe-rendered', name: 'bash', arguments: {} },
    ] }, {});
    const rendered = chat.lastElementChild;
    const out = {
      finalHollow: root.dataset.hollow || '',
      liveHollow,
      liveStreaming: wasStreaming,
      liveWork: !!liveWork,
      liveWorkText,
      liveFinishedHollow,
      liveFinishedWork,
      renderedHollow: (rendered && rendered.dataset.hollow) || '',
    };
    if (rendered) rendered.remove();
    root.remove(); live.remove();
    SET.showThinking = true; SET.showToolCalls = true; applySettings();
    return JSON.stringify(out);
  })()`));
  if (toggles.finalHollow !== '1') fail('#285/#290: a finished assistant row with only hidden blocks was not marked hollow: ' + JSON.stringify(toggles));
  if (!toggles.liveStreaming || toggles.liveHollow === '1') fail('#290: the live working row was hidden instead of kept as one indicator: ' + JSON.stringify(toggles));
  if (!toggles.liveWork || !/working/.test(toggles.liveWorkText)) fail('#290: the live row with both blocks hidden has no working placeholder: ' + JSON.stringify(toggles));
  if (toggles.liveFinishedHollow !== '1' || toggles.liveFinishedWork) fail('#290: the working placeholder survived the end of the turn: ' + JSON.stringify(toggles));
  if (toggles.renderedHollow !== '1') fail('#285: a rendered assistant row with only hidden blocks was not marked hollow: ' + JSON.stringify(toggles));
  ok('#285/#290 empty finished rows are hidden; the live row shows one working placeholder until the turn ends');

  /* #289: auto-scroll during a new line must not close a dropdown; a real wheel
   * gesture still does. */
  const menu = JSON.parse(await evalJs(`(async () => {
    const sc = document.getElementById('chat-scroll');
    const probe = async (anchor) => {
      sc.scrollTop = 0;
      await new Promise((r) => setTimeout(r, 80));
      openMenu(anchor, [{ label: 'probe' }], { force: true });
      await new Promise((r) => setTimeout(r, 260));
      scrollBottom(true);
      await new Promise((r) => setTimeout(r, 90));
      const afterScroll = !!openMenuEl;
      sc.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: -30 }));
      await new Promise((r) => setTimeout(r, 90));
      return { afterScroll, afterWheel: !!openMenuEl };
    };
    const out = {
      model: await probe($('model-btn')),
      thinking: await probe($('thinking-btn')),
    };
    const dlg = $('settings-dialog');
    if (dlg && !dlg.open) dlg.showModal();
    out.settings = await probe($('set-font'));
    if (dlg && dlg.open) dlg.close();
    return JSON.stringify(out);
  })()`));
  for (const [where, r] of Object.entries(menu)) {
    if (!r.afterScroll) fail('#289: the programmatic transcript scroll closed the ' + where + ' dropdown');
    if (r.afterWheel) fail('#289: a real wheel gesture no longer closes the ' + where + ' dropdown');
  }
  ok('#289 streaming scroll keeps model/thinking/settings menus open, a wheel gesture still closes them');

  /* #289 follow-up: the ? help popup in Settings closed itself on the same
   * programmatic scrolls while the agent was writing. It now repositions and
   * only closes when its anchor is actually scrolled out of view. */
  const help = JSON.parse(await evalJs(`(async () => {
    const dlg = $('settings-dialog');
    if (dlg && !dlg.open) dlg.showModal();
    await new Promise((r) => setTimeout(r, 80));
    const tip = dlg && dlg.querySelector('.help-tip');
    if (!tip) { if (dlg && dlg.open) dlg.close(); return JSON.stringify({ found: false }); }
    const sc = document.getElementById('chat-scroll');
    showHelp(tip);
    await new Promise((r) => setTimeout(r, 60));
    sc.scrollTop = 0;
    await new Promise((r) => setTimeout(r, 80));
    scrollBottom(true);
    await new Promise((r) => setTimeout(r, 140));
    const pop = helpPopup();
    const afterStreamScroll = !pop.classList.contains('hidden') && helpAnchor === tip;
    // A real scroll with the anchor still on screen keeps the popup too.
    sc.scrollTop = Math.max(0, sc.scrollHeight - sc.clientHeight - 40);
    await new Promise((r) => setTimeout(r, 80));
    sc.scrollTop = sc.scrollHeight;
    await new Promise((r) => setTimeout(r, 140));
    const afterRealScroll = !pop.classList.contains('hidden') && helpAnchor === tip;
    hideHelp();
    if (dlg && dlg.open) dlg.close();
    return JSON.stringify({ found: true, afterStreamScroll, afterRealScroll });
  })()`));
  if (!help.found) fail('#289: the settings dialog has no ? help tip to test');
  if (!help.afterStreamScroll) fail('#289: the streaming scroll closed the ? help popup');
  if (!help.afterRealScroll) fail('#289: the ? help popup closed while its anchor was still on screen');
  ok('#289 the settings ? popup survives streaming scrolls and follows a real one');

  /* #292: manual /compact turns thinking off and restores it afterwards. */
  const compaction = JSON.parse(await evalJs(`(async () => {
    const real = globalThis.rpc;
    const calls = [];
    SET.compactionThinking = false;
    S.state.thinkingLevel = 'high';
    S.compacting = false;
    globalThis.rpc = (o) => {
      calls.push(o.type + (o.level ? ':' + o.level : ''));
      if (o.type === 'get_state') return Promise.resolve({ ...S.state, thinkingLevel: 'high' });
      return Promise.resolve({});
    };
    await handleBuiltinCommand('compact', '');
    await new Promise((r) => setTimeout(r, 30));
    restoreCompactionThinking();
    await new Promise((r) => setTimeout(r, 60));
    globalThis.rpc = real;
    S.compacting = false;
    SET.compactionThinking = true;
    return JSON.stringify(calls);
  })()`));
  const offAt = compaction.indexOf('set_thinking_level:off');
  const compactAt = compaction.indexOf('compact');
  const restoreAt = compaction.lastIndexOf('set_thinking_level:high');
  if (offAt < 0 || compactAt < 0 || restoreAt < 0 || !(offAt < compactAt && compactAt < restoreAt)) {
    fail('#292: manual /compact did not use off and restore the previous level: ' + JSON.stringify(compaction));
  }
  ok('#292 manual /compact disables thinking and restores the previous level');

  // Enabled (the default): no temporary level change at all.
  const compactionEnabled = JSON.parse(await evalJs(`(async () => {
    const real = globalThis.rpc;
    const calls = [];
    SET.compactionThinking = true;
    S.state.thinkingLevel = 'high';
    S.compacting = false;
    globalThis.rpc = (o) => {
      calls.push(o.type + (o.level ? ':' + o.level : ''));
      if (o.type === 'get_state') return Promise.resolve({ ...S.state, thinkingLevel: 'high' });
      return Promise.resolve({});
    };
    await handleBuiltinCommand('compact', '');
    await new Promise((r) => setTimeout(r, 30));
    restoreCompactionThinking();
    await new Promise((r) => setTimeout(r, 50));
    globalThis.rpc = real;
    S.compacting = false;
    return JSON.stringify(calls);
  })()`));
  if (compactionEnabled.some((c) => c.startsWith('set_thinking_level'))){
    fail('#292: /compact changed the thinking level while the option was enabled: ' + JSON.stringify(compactionEnabled));
  }
  ok('#292 the enabled option leaves the session thinking level alone');

  /* #293: the mono stack must name concrete Windows fonts before the browser's
   * own monospace preference. On a profile whose monospace font has no usable
   * Latin glyphs, `ui-monospace` first made code blocks, tool cards and the
   * composer counters render as LastResort code-point boxes. */
  const mono = JSON.parse(await evalJs(`(() => {
    const stack = getComputedStyle(document.documentElement).getPropertyValue('--mono').trim();
    const first = stack.split(',')[0].trim().toLowerCase();
    return JSON.stringify({
      stack,
      consolasFirst: first === 'consolas' || /^"consolas"$/.test(first),
      hasConsolas: /consolas/i.test(stack),
    });
  })()`));
  if (!mono.hasConsolas) fail('#293: the mono stack does not name Consolas: ' + mono.stack);
  if (!mono.consolasFirst) fail('#293: the mono stack still leads with the browser preference: ' + mono.stack);
  ok('#293 code/tool/counter text uses a concrete font before ui-monospace');

  /* A tool result with no output must not wipe the arguments: the card should
   * keep showing the command (issue #290 follow-up; the empty body read as a
   * tool call that never rendered). */
  const emptyResult = JSON.parse(await evalJs(`(() => {
    /* The card is expected to be open here; with auto-expand off a new card is
     * collapsed by design (issue #12). Ask for expanded cards for this check. */
    const wasAutoExpand = SET.autoExpandTools;
    SET.autoExpandTools = true;
    const card = makeToolCard('bash', { state: 'running' });
    S.toolCards.set('probe-empty-result', card);
    chat.appendChild(card.card);
    fillToolBody(card, { command: 'true' });
    const before = card.body.textContent;
    renderToolResult({ toolCallId: 'probe-empty-result', toolName: 'bash', content: [] });
    const after = card.body.textContent;
    const hidden = card.body.classList.contains('hidden');
    S.toolCards.delete('probe-empty-result');
    card.card.remove();
    SET.autoExpandTools = wasAutoExpand;
    return JSON.stringify({ before: before.slice(0, 40), after: after.slice(0, 40), hidden });
  })()`));
  if (!/true/.test(emptyResult.after)) fail('#290: an empty tool result erased the command: ' + JSON.stringify(emptyResult));
  if (emptyResult.hidden) fail('#290: the command body was collapsed by an empty result: ' + JSON.stringify(emptyResult));
  ok('#290 an empty tool result keeps the command/arguments on the card');

  /* #290 follow-up: auto-expand rows are secondary to their show toggles. */
  const dependents = JSON.parse(await evalJs(`(() => {
    const dlg = $('settings-dialog');
    if (dlg && !dlg.open) dlg.showModal();
    const showTh = $('set-show-thinking'), autoTh = $('set-expand-thinking');
    const thRow = $('row-expand-thinking'), thLabel = $('row-expand-thinking-label');
    const showTl = $('set-show-tools'), autoTl = $('set-expand-tools');
    const tlRow = $('row-expand-tools'), tlLabel = $('row-expand-tools-label');
    const wasTh = autoTh.checked, wasTl = autoTl.checked;
    showTh.checked = false;
    showTh.dispatchEvent(new Event('change', { bubbles: true }));
    const thHidden = !!(thRow && thRow.classList.contains('hidden') && thLabel && thLabel.classList.contains('hidden') && getComputedStyle(thRow).display === 'none');
    showTh.checked = true;
    showTh.dispatchEvent(new Event('change', { bubbles: true }));
    const thShown = !!(thRow && !thRow.classList.contains('hidden') && getComputedStyle(thRow).display !== 'none');
    showTl.checked = false;
    showTl.dispatchEvent(new Event('change', { bubbles: true }));
    const tlHidden = !!(tlRow && tlRow.classList.contains('hidden') && tlLabel && tlLabel.classList.contains('hidden') && getComputedStyle(tlRow).display === 'none');
    showTl.checked = true;
    showTl.dispatchEvent(new Event('change', { bubbles: true }));
    const tlShown = !!(tlRow && !tlRow.classList.contains('hidden') && getComputedStyle(tlRow).display !== 'none');
    const kept = autoTh.checked === wasTh && autoTl.checked === wasTl;
    if (dlg && dlg.open) dlg.close();
    return JSON.stringify({ thHidden, thShown, tlHidden, tlShown, kept });
  })()`));
  if (!dependents.thHidden || !dependents.tlHidden) fail('#290: auto-expand rows stayed visible with the show toggle off: ' + JSON.stringify(dependents));
  if (!dependents.thShown || !dependents.tlShown) fail('#290: auto-expand rows did not return with the show toggle on: ' + JSON.stringify(dependents));
  if (!dependents.kept) fail('#290: hiding auto-expand rows changed their values: ' + JSON.stringify(dependents));
  ok('#290 auto-expand rows are shown only while their show toggle is on');

  /* #296: switching to a session re-rendered its messages, and every old reply
   * containing a party emoji threw confetti again. Only a live reply does now. */
  const party = JSON.parse(await evalJs(`(() => {
    document.querySelectorAll('.party-layer').forEach((n) => n.remove());
    SET.partyConfetti = true;
    partySeen.clear();
    renderAssistantMessage({ role: 'assistant', timestamp: Date.now(), content: [{ type: 'text', text: 'old party \u{1F389}' }] }, {});
    const row = chat.lastElementChild;
    const afterHistory = !!document.querySelector('.party-layer');
    if (row) row.remove();
    maybeCelebrate({ timestamp: Date.now(), content: [{ type: 'text', text: 'live party \u{1F389}' }] });
    const afterLive = !!document.querySelector('.party-layer');
    document.querySelectorAll('.party-layer').forEach((n) => n.remove());
    return JSON.stringify({ afterHistory, afterLive });
  })()`));
  if (party.afterHistory) fail('#296: re-rendering an old message threw confetti again: ' + JSON.stringify(party));
  if (!party.afterLive) fail('#296: a live party message no longer celebrates: ' + JSON.stringify(party));
  ok('#296 only a live party reply celebrates, history does not replay it');

  /* #297: the blue streaming caret was a stray block in the conversation. */
  const caret = JSON.parse(await evalJs(`(() => {
    const realLive = S.live;
    startLive();
    paintLive();
    const present = !!document.querySelector('.streaming-caret');
    const live = S.live;
    if (live && live.root) live.root.remove();
    if (live && live.stopTurnTimer) live.stopTurnTimer();
    S.live = realLive;
    return JSON.stringify({ present });
  })()`));
  if (caret.present) fail('#297: the streaming caret is still drawn');
  ok('#297 the streaming caret is gone');

  /* #19: working row animated and persisted through tool calls, then gone at end. */
  const r19 = JSON.parse(await evalJs(`(() => {
    const old = { st: SET.showThinking, tl: SET.showToolCalls, live: S.isStreaming };
    SET.showThinking = false; SET.showToolCalls = false; S.isStreaming = true;
    document.getElementById('chat').innerHTML = '';
    const live = makeMsgShell('assistant streaming', '…').root;
    document.getElementById('chat').appendChild(live);
    markHollowMessages();
    const w = live.querySelector('.live-working');
    const dot = w && w.querySelector('.streaming-dots .dot');
    const anim = dot ? getComputedStyle(dot).animationName : '';
    live.classList.remove('streaming');
    const row = makeMsgShell('assistant', '12:00').root;
    row.querySelector('.bubble').appendChild(makeToolCard('bash', { state: 'done' }).card);
    document.getElementById('chat').appendChild(row);
    markHollowMessages();
    const during = document.querySelectorAll('.live-working').length;
    S.isStreaming = false;
    markHollowMessages();
    const after = document.querySelectorAll('.live-working').length;
    SET.showThinking = old.st; SET.showToolCalls = old.tl; S.isStreaming = old.live;
    document.getElementById('chat').innerHTML = '';
    return JSON.stringify({ w: !!w, anim, during, after });
  })()`));
  if (!r19.w) fail('#19: the working row was not inserted with both blocks hidden');
  if (!/bob/.test(String(r19.anim))) fail('#19: the working dots are not animated: ' + JSON.stringify(r19));
  if (r19.during !== 1) fail('#19: expected exactly one working row during the run, got ' + JSON.stringify(r19));
  if (r19.after !== 0) fail('#19: the working row remained after the run ended: ' + JSON.stringify(r19));
  ok('#19 working dots animate, stay through tool calls, and clear at turn end');

  /* #286: viewing another instance keeps a local socket open, so the main
   * bridge's idle-kill timer cannot stop its agent. Run last because it resets
   * the page's instance state. */
  const keepalive = JSON.parse(await evalJs(`(async () => {
    S.remote = 'http://127.0.0.1:9';
    S.remoteName = 'ghost';
    await reloadForInstance();
    await new Promise((r) => setTimeout(r, 450));
    const opened = !!(S.localKeepalive && S.localKeepalive.readyState === WebSocket.OPEN);
    S.remote = null;
    S.remoteName = null;
    await reloadForInstance();
    await new Promise((r) => setTimeout(r, 150));
    const released = !S.localKeepalive || S.localKeepalive.readyState === WebSocket.CLOSED;
    return JSON.stringify({ opened, released });
  })()`));
  if (!keepalive.opened) fail('#286: switching to a remote instance did not keep a local WebSocket open');
  if (!keepalive.released) fail('#286: returning from remote mode did not release the keepalive socket');
  ok('#286 remote mode keeps the local agent socket alive and releases it on return');

  if (problems.length) fail('the page reported errors:\n' + problems.slice(0, 3).join('\n'));
  ws.close(); cleanup(); process.exit(0);
})().catch((e) => { cleanup(); fail(e && e.stack ? e.stack : String(e)); });
