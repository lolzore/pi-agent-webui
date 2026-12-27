/*
 * Regression test for issue #5's follow-up: editing an agent response happens
 * inline in its own transcript bubble, not in the composer and not by sending
 * the edited text as a user prompt.
 *
 * Saving calls the bridge's `edit_message_at` RPC with the assistant entry id
 * and the edited text; the bridge rewrites that assistant entry in place in the
 * same session and keeps the tail. The composer is untouched, no sendPrompt is
 * called, cancelling restores the original nodes, and editing a user message
 * still uses the existing composer fork flow.
 *
 * Usage: node test-edit-fork-entry.js <baseUrl> <browserPath>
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
if (!base) { console.error('usage: node test-edit-fork-entry.js <baseUrl> <browserPath>'); process.exit(2); }
if (!browser || !fs.existsSync(browser)) { console.error('no browser at ' + browser); process.exit(2); }

const PORT = 9560 + (process.pid % 300);
const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-editfork-'));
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
    if (await evalJs("typeof startAssistantEdit === 'function' && typeof finishEdit === 'function' ? 1 : 0")) break;
    await sleep(250);
  }

  const res = await evalJs(`(async () => {
    const out = {};
    const wait = (ms) => new Promise((r) => setTimeout(r, ms));
    document.querySelectorAll('dialog[open]').forEach((d) => { try { d.close(); } catch {} });
    const realRpc = rpc;
    const calls = [];
    const sent = [];
    const responses = [];
    rpc = (msg) => {
      calls.push(JSON.parse(JSON.stringify(msg || {})));
      if (msg && msg.type === 'get_tree') {
        return Promise.resolve({
          tree: [{
            entry: { id: 'u1', parentId: null, message: { role: 'user', content: [{ type: 'text', text: 'question' }] } },
            children: [{ entry: { id: 'a1', parentId: 'u1', message: { role: 'assistant', content: [{ type: 'text', text: 'a response the agent gave' }] } }, children: [] }],
          }],
          leafId: 'a1',
        });
      }
      if (msg && msg.type === 'fork') return Promise.resolve({ text: 'x' });
      if (msg && msg.type === 'edit_message_at') {
        responses.push(msg);
        return Promise.resolve({
          sessionFile: S.state.sessionFile || '/tmp/source.jsonl',
          entryId: msg.entryId,
          edited: true,
          inPlace: true,
        });
      }
      return Promise.resolve({});
    };
    const realSend = sendPrompt;
    const sentArgs = [];
    sendPrompt = (text, images) => {
      sent.push(String(text == null ? '' : text));
      sentArgs.push({ text: String(text == null ? '' : text), images: (images || []).map((a) => ({ type: a.type, kind: a.kind, name: a.name, path: a.path, hasData: !!a.data })) });
      return Promise.resolve();
    };
    const realFetch = window.fetch;
    window.fetch = async (url, opts) => {
      const u = String(url || '');
      if (u.includes('/api/session-messages')) return { ok: true, json: async () => ({ messages: [], compactions: [] }) };
      return realFetch(url, opts);
    };

    try {
      S.isStreaming = false;
      const composer = document.getElementById('input');
      composer.value = 'composer draft must stay untouched';
      const msg = { role: 'assistant', timestamp: Date.now(), content: [{ type: 'text', text: 'a response the agent gave' }] };
      const host = document.getElementById('chat');
      host.replaceChildren();
      renderAssistantMessage(msg);
      const row = host.querySelector('.msg.assistant');

      // 1. click edit -> inline editor in the bubble, composer untouched
      await startAssistantEdit(msg, row);
      const area = row.querySelector('.inline-edit-text');
      out.inlineEditor = !!area;
      out.inlineValue = area ? area.value : null;
      out.inlineInsideBubble = !!(area && area.closest('.bubble'));
      out.composerUntouchedOnOpen = composer.value;
      out.editModeNotSet = !S.editMode;
      out.saveButton = !!row.querySelector('.inline-edit-save');
      out.cancelButton = !!row.querySelector('.inline-edit-cancel');

      // 2. cancel restores the original rendered content and calls nothing
      if (area) area.value = 'edited but cancelled';
      const cancel = row.querySelector('.inline-edit-cancel');
      if (cancel) cancel.click();
      await wait(30);
      out.cancelCalls = calls.filter((m) => m.type === 'edit_message_at').length;
      out.cancelRestored = !row.querySelector('.inline-edit') && /a response the agent gave/.test(row.textContent || '');
      out.composerUntouchedOnCancel = composer.value;

      // 3. open again, edit the whole response and save
      const msg2 = { role: 'assistant', timestamp: Date.now(), content: [{ type: 'text', text: 'a response the agent gave' }] };
      host.replaceChildren();
      renderAssistantMessage(msg2);
      const row2 = host.querySelector('.msg.assistant');
      await startAssistantEdit(msg2, row2);
      const area2 = row2.querySelector('.inline-edit-text');
      if (area2) area2.value = 'the corrected agent response';
      calls.length = 0; sent.length = 0; responses.length = 0;
      const save = row2.querySelector('.inline-edit-save');
      if (save) save.click();
      for (let i = 0; i < 30 && !responses.length; i++) await wait(20);
      await wait(40);
      out.editCalls = calls.filter((m) => m.type === 'edit_message_at');
      out.editSent = sent.slice();
      out.composerUntouchedOnSave = composer.value;
      out.saveResult = responses.map((m) => ({ entryId: m.entryId, text: m.text }));
      out.usedForkBeforeQuestion = calls.some((m) => m.type === 'fork' || m.type === 'fork_branch_at');

      // 4. editing a user message still forks and sends through the composer
      S.editMode = { entryId: 'u9', originalText: 'an earlier question' };
      updateEditBanner();
      out.userBannerMentionsFork = /fork/i.test((document.getElementById('edit-banner-text') || {}).textContent || '');
      calls.length = 0; sent.length = 0;
      await finishEdit('revised question');
      out.userEditForks = calls.some((m) => m.type === 'fork' && m.entryId === 'u9');
      out.userEditSent = sent.join('|');

      // 5. the tooltip says it edits in place, not fork & resend
      host.replaceChildren();
      renderAssistantMessage({ role: 'assistant', timestamp: Date.now(), content: [{ type: 'text', text: 'a response with an edit button' }] });
      const editBtn = [...document.querySelectorAll('#chat .msg.assistant button')]
        .find((b) => /Edit/i.test(b.title || ''));
      out.editTooltip = editBtn ? editBtn.title : null;
      out.tooltipInPlace = !!(out.editTooltip && /in place/i.test(out.editTooltip) && !/resend/i.test(out.editTooltip));

      // 6. a response painted while streaming gets its edit button at settle
      S.isStreaming = true;
      host.replaceChildren();
      const liveMsg = { role: 'assistant', timestamp: Date.now(), content: [{ type: 'text', text: 'a response completed live' }] };
      renderAssistantMessage(liveMsg);
      const liveRow = host.querySelector('.msg.assistant');
      const hasEdit = () => !![...(liveRow ? liveRow.querySelectorAll('.msg-tools button') : [])]
        .find((b) => /Edit this response in place/i.test(b.title || ''));
      out.liveEditBeforeSettle = hasEdit();
      S.isStreaming = false;
      refreshAssistantEditButtons();
      out.liveEditAfterSettle = hasEdit();

      // 7. re-editing a response uses its session entryId instead of pi's
      //    pre-edit tree text (which still has the old response after an
      //    in-place file edit).
      S.isStreaming = false;
      host.replaceChildren();
      const staleMsg = { role: 'assistant', timestamp: Date.now(), entryId: 'a1', content: [{ type: 'text', text: 'the corrected agent response' }] };
      renderAssistantMessage(staleMsg);
      const staleRow = host.querySelector('.msg.assistant');
      calls.length = 0; sent.length = 0; responses.length = 0;
      await startAssistantEdit(staleMsg, staleRow);
      out.reEditOpen = !!staleRow.querySelector('.inline-edit-text');
      const reArea = staleRow.querySelector('.inline-edit-text');
      if (reArea) reArea.value = 'the second edit';
      const reSave = staleRow.querySelector('.inline-edit-save');
      if (reSave) reSave.click();
      for (let i = 0; i < 30 && !responses.length; i++) await wait(20);
      await wait(40);
      out.reEditCalls = calls.filter((m) => m.type === 'edit_message_at').map((m) => ({ entryId: m.entryId, text: m.text }));

      // 8. editing an assistant response includes its thinking block(s).
      host.replaceChildren();
      calls.length = 0; sent.length = 0; responses.length = 0; sentArgs.length = 0;
      const thinkingMsg = { role: 'assistant', timestamp: Date.now(), entryId: 'a2', content: [{ type: 'thinking', thinking: 'old thought' }, { type: 'text', text: 'the visible reply' }] };
      renderAssistantMessage(thinkingMsg);
      const thinkingRow = host.querySelector('.msg.assistant');
      await startAssistantEdit(thinkingMsg, thinkingRow);
      const thinkArea = thinkingRow.querySelector('.inline-edit-thinking');
      const thinkText = thinkingRow.querySelector('.inline-edit-text');
      out.thinkingEditor = !!(thinkArea && thinkText) && thinkArea.value === 'old thought' && thinkText.value === 'the visible reply';
      if (thinkArea) thinkArea.value = 'new thought';
      if (thinkText) thinkText.value = 'the edited reply';
      const thinkSave = thinkingRow.querySelector('.inline-edit-save');
      if (thinkSave) thinkSave.click();
      for (let i = 0; i < 30 && !responses.length; i++) await wait(20);
      await wait(40);
      out.thinkingSaveCalls = responses.map((m) => ({ entryId: m.entryId, text: m.text, thinking: m.thinking }));

      // 9. startEdit restores images and file reference attachments from the message.
      S.isStreaming = false;
      host.replaceChildren();
      const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=';
      const userContent = [
        { type: 'image', data: png, mimeType: 'image/png' },
        { type: 'text', text: 'look at this\\n\\n[Attached file: notes.md → /tmp/notes.md]' },
      ];
      const userMsg = { role: 'user', timestamp: Date.now(), content: userContent };
      renderUserMessage(userMsg);
      S.forkEntries = [{ entryId: 'u-att', text: 'look at this\\n\\n[Attached file: notes.md → /tmp/notes.md]' }];
      S.forkable = [];
      composer.value = 'prior draft';
      S.attachments = [{ type: 'file', kind: 'file', name: 'prior.txt', path: '/tmp/prior.txt' }];
      calls.length = 0; sent.length = 0; sentArgs.length = 0; responses.length = 0;
      await startEdit(userMsg, 0);
      const restored = S.attachments.map((a) => ({ type: a.type, kind: a.kind, name: a.name, path: a.path, hasData: !!a.data }));
      out.editRestoredText = composer.value;
      out.editRestoredAttachments = restored;
      out.editAttachmentChips = document.querySelectorAll('#attachments .attachment').length;
      // cancel restores the prior draft and its attachment
      const cancelEditBtn = document.getElementById('btn-cancel-edit');
      if (cancelEditBtn) cancelEditBtn.click();
      out.cancelDraftText = composer.value;
      out.cancelDraftAttachments = S.attachments.map((a) => a.name);
      // edit again and send: the edited prompt carries the restored image + file
      await startEdit(userMsg, 0);
      composer.value = 'edited with attachments';
      await finishEdit('edited with attachments');
      out.editSendArgs = sentArgs.slice();
    } finally {
      rpc = realRpc;
      sendPrompt = realSend;
      window.fetch = realFetch;
      S.editMode = null;
      activeInlineEdit = null;
    }
    return out;
  })()`);

  if (!res) fail('the page returned nothing');

  const checks = [];
  const want = (label, ok, detail) => checks.push({ label, ok: ok === true, detail: detail === undefined ? '' : JSON.stringify(detail) });

  want('clicking edit opens an inline editor inside the bubble', res.inlineEditor === true && res.inlineInsideBubble === true, res);
  want('...containing the whole agent response', res.inlineValue === 'a response the agent gave', res.inlineValue);
  want('...leaving the composer untouched', res.composerUntouchedOnOpen === 'composer draft must stay untouched', res.composerUntouchedOnOpen);
  want('...and without setting composer edit mode', res.editModeNotSet === true, res.editModeNotSet);
  want('...with save and cancel controls', res.saveButton && res.cancelButton, res);
  want('cancelling restores the original response and edits nothing', res.cancelRestored && res.cancelCalls === 0 && res.composerUntouchedOnCancel === 'composer draft must stay untouched', { restored: res.cancelRestored, calls: res.cancelCalls });
  want('saving calls edit_message_at with the assistant entry and the edited text',
    res.editCalls.length === 1 && res.editCalls[0].entryId === 'a1' && res.editCalls[0].text === 'the corrected agent response', res.editCalls);
  want('...without sending the edited text as a user prompt or switching branches', res.editSent.length === 0 && !res.usedForkBeforeQuestion, { sent: res.editSent, calls: res.editCalls });
  want('...and leaves the composer untouched', res.composerUntouchedOnSave === 'composer draft must stay untouched', res.composerUntouchedOnSave);
  want('editing an EARLIER MESSAGE still uses fork and sends the revised question', res.userEditForks === true && /revised question/.test(res.userEditSent) && res.userBannerMentionsFork === true, { calls: res.userEditForks, sent: res.userEditSent });
  want('the edit-button tooltip describes inline editing', res.tooltipInPlace === true, res.editTooltip);
  want('a response finished during streaming has no edit button while running', res.liveEditBeforeSettle === false, res.liveEditBeforeSettle);
  want('...and gets it as soon as the turn settles', res.liveEditAfterSettle === true, res.liveEditAfterSettle);
  want('editing an already-edited response uses its entryId despite stale tree text',
    res.reEditOpen === true && res.reEditCalls && res.reEditCalls.length === 1 &&
    res.reEditCalls[0].entryId === 'a1' && res.reEditCalls[0].text === 'the second edit',
    { open: res.reEditOpen, calls: res.reEditCalls });
  want('the inline editor exposes the agent thinking block for editing',
    res.thinkingEditor === true, res.thinkingEditor);
  want('saving sends edited thinking and text together',
    res.thinkingSaveCalls && res.thinkingSaveCalls.length === 1 &&
    res.thinkingSaveCalls[0].text === 'the edited reply' &&
    res.thinkingSaveCalls[0].thinking && res.thinkingSaveCalls[0].thinking.join('|') === 'new thought',
    res.thinkingSaveCalls);
  want('editing a sent user message restores its images and file attachments',
    res.editRestoredText === 'look at this' &&
    res.editRestoredAttachments && res.editRestoredAttachments.length === 2 &&
    res.editRestoredAttachments.some((a) => a.type === 'image' && a.hasData === true) &&
    res.editRestoredAttachments.some((a) => a.type === 'file' && a.path === '/tmp/notes.md'),
    res.editRestoredAttachments);
  want('...shows them as composer chips', res.editAttachmentChips === 2, res.editAttachmentChips);
  want('cancelling restores the draft and its previous attachments',
    res.cancelDraftText === 'prior draft' && res.cancelDraftAttachments && res.cancelDraftAttachments.join(',') === 'prior.txt',
    { text: res.cancelDraftText, attachments: res.cancelDraftAttachments });
  want('sending the edited message includes the restored image and file attachments',
    res.editSendArgs && res.editSendArgs.length === 1 &&
    res.editSendArgs[0].text === 'edited with attachments' &&
    res.editSendArgs[0].images && res.editSendArgs[0].images.length === 2 &&
    res.editSendArgs[0].images.some((a) => a.type === 'image' && a.hasData === true) &&
    res.editSendArgs[0].images.some((a) => a.type === 'file' && a.path === '/tmp/notes.md'),
    res.editSendArgs);

  let bad = 0;
  for (const c of checks) {
    if (!c.ok) bad++;
    console.log(`  ${c.ok ? 'ok  ' : 'FAIL'} ${c.label}${c.ok ? '' : '  <- ' + c.detail}`);
  }
  ws.close();
  cleanup();
  if (bad) { console.error(`\n${bad} of ${checks.length} checks failed`); process.exit(1); }
  console.log(`\nPASS #5 all ${checks.length} checks`);
  process.exit(0);
})().catch((e) => { console.error('FAIL: ' + (e && e.stack ? e.stack : String(e))); process.exit(1); });
