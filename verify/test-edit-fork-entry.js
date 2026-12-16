/*
 * Regression test for issue #5's review: the edit button on an agent response
 * forked one entry too early and took the reader's question with it.
 *
 * What pi actually does, from dist/modes/rpc/rpc-mode.js and
 * dist/core/agent-session-runtime.js:
 *
 *   case "fork": { const result = await runtimeHost.fork(command.entryId); ... }
 *
 * The RPC handler passes NO options, so position is always "before" and cannot
 * be supplied from the page. And with "before" the runtime requires the entry to
 * be a USER message - it throws otherwise - then sets
 *
 *   targetLeafId = selectedEntry.parentId
 *
 * which is one entry earlier than the prompt. So "keep the question, drop the
 * answer" is not expressible through this RPC at all: "at" is the only position
 * that keeps an entry, and the handler never sends it.
 *
 * The bridge therefore adds `fork_branch_at`: it writes a session fork whose
 * active branch ends at the chosen entry (inclusive) and switches pi to it.
 * Editing an assistant response passes the parent question's entry, so the
 * question is kept while the response and its tail leave the active branch;
 * the edited text is then sent as the next turn. Editing an earlier message
 * still uses pi's own fork RPC. This test holds both directions, including that
 * the old fork-before-question RPC is no longer used for a response edit.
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
    /* finishEdit() is what changed, so it is what is driven. Setting S.editMode
     * directly rather than going through startAssistantEdit() is deliberate: that
     * function refills S.assistantEntries from a real fork tree before it looks
     * anything up, so a fixture handed to it is replaced and the lookup comes back
     * empty. Both kinds are set up by hand so the two paths are compared on equal
     * terms, and neither depends on what the agent happens to have said. */
    const realRpc = rpc;
    const calls = [];
    const sent = [];
    rpc = (msg) => {
      calls.push(msg || {});
      if (msg && msg.type === 'fork') return Promise.resolve({ text: 'x' });
      if (msg && msg.type === 'fork_branch_at') {
        return Promise.resolve({
          sessionFile: '/tmp/forked.jsonl',
          entryId: msg.entryId,
          state: { sessionFile: '/tmp/forked.jsonl', sessionName: null },
        });
      }
      return Promise.resolve({});
    };
    const realSend = sendPrompt;
    sendPrompt = (text) => { sent.push(String(text == null ? '' : text)); return Promise.resolve(); };
    const realFetch = window.fetch;
    window.fetch = async () => ({ ok: true, json: async () => ({ messages: [], compactions: [] }) });

    try {
      // ── 1. editing an agent response forks at the question (inclusive) ──
      S.isStreaming = false;
      S.editMode = { entryId: 'u1', originalText: 'a response the agent gave', kind: 'assistant' };
      updateEditBanner();
      out.bannerText = (document.getElementById('edit-banner-text') || {}).textContent || '';
      out.bannerMentionsFork = /fork/i.test(out.bannerText);

      calls.length = 0; sent.length = 0;
      await finishEdit('the edited text goes out instead');
      out.branchForkAtQuestion = calls.some((m) => m.type === 'fork_branch_at' && m.entryId === 'u1');
      out.usedForkBeforeQuestion = calls.some((m) => m.type === 'fork');
      out.responseEditCalls = calls.map((m) => m.type + (m.entryId ? ':' + m.entryId : ''));
      out.sentText = sent.join('|');

      // ── 2. editing an EARLIER MESSAGE still uses pi's fork ───────────────
      // Without this the fix could be "never fork", which would quietly remove
      // the affordance the rest of the edit feature exists for.
      S.editMode = { entryId: 'u9', originalText: 'an earlier question' };
      updateEditBanner();
      out.userBannerMentionsFork = /fork/i.test((document.getElementById('edit-banner-text') || {}).textContent || '');
      calls.length = 0; sent.length = 0;
      await finishEdit('revised question');
      out.userEditForks = calls.some((m) => m.type === 'fork' && m.entryId === 'u9');
      out.userEditCalls = calls.map((m) => m.type + (m.entryId ? ':' + m.entryId : ''));
      out.userEditSent = sent.join('|');

      // ── 3. the button's tooltip says what the edit now does ─────────────
      document.getElementById('chat').innerHTML = '';
      renderAssistantMessage({
        role: 'assistant',
        timestamp: Date.now(),
        content: [{ type: 'text', text: 'a response with an edit button' }],
      });
      const editBtn = [...document.querySelectorAll('#chat .msg.assistant button')]
        .find((b) => /Edit & resend/i.test(b.title || ''));
      out.editTooltip = editBtn ? editBtn.title : null;
    } finally {
      rpc = realRpc;
      sendPrompt = realSend;
      window.fetch = realFetch;
      S.editMode = null;
    }
    return out;
  })()`);

  if (!res) fail('the page returned nothing');

  const checks = [];
  const want = (label, ok, detail) => checks.push({ label, ok: ok === true, detail: detail === undefined ? '' : JSON.stringify(detail) });

  want('editing a response forks at the question entry', res.branchForkAtQuestion === true, res.responseEditCalls);
  want('...without using pi\'s fork-before-question RPC', res.usedForkBeforeQuestion === false, res.responseEditCalls);
  want('...and the edited text is still sent', /the edited text goes out instead/.test(res.sentText), res.sentText);
  want('the banner says the edit forks the session', res.bannerMentionsFork === true, res.bannerText);
  want('editing an EARLIER MESSAGE still uses fork', res.userEditForks === true, { calls: res.userEditCalls });
  want('...and that banner still says so', res.userBannerMentionsFork === true, res.userBannerMentionsFork);
  want('...and sends the revised question', /revised question/.test(res.userEditSent), res.userEditSent);
  want('the edit-button tooltip describes the branch replacement', !!res.editTooltip && /forks the session before this response/i.test(res.editTooltip) && !/reachable through \/tree/i.test(res.editTooltip), res.editTooltip);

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
