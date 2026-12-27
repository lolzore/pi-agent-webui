/*
 * Issue #11: a file reference the agent produces has to render as a reference.
 *
 * Three things are checked, in the order they were broken or missing:
 *
 *   1. the marker reaches the renderer at all. The "[Attached …: name → path]" line
 *      was only ever converted for messages a PERSON sent - renderAssistantMessage
 *      had no such conversion, so a reference from the agent arrived as a path in
 *      prose.
 *   2. audio renders as a player. It fell through to the same branch as every other
 *      kind, which meant a link you had to copy a path out of to hear.
 *   3. every reference offers "show in folder", and that button talks to the endpoint
 *      rather than doing something clever in the page.
 *
 * Usage: node test-file-references.js <baseUrl> <browserPath>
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

const PORT = 9900 + (process.pid % 90);
const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-refs-'));
const PROBE_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=';
const textProbe = path.join(os.tmpdir(), `verify-ref-text-${process.pid}`);
const imgProbe1 = path.join(os.tmpdir(), `verify-ref-img1-${process.pid}.png`);
const imgProbe2 = path.join(os.tmpdir(), `verify-ref-img2-${process.pid}.png`);
fs.writeFileSync(textProbe, 'alpha line from a referenced text file\nbeta line\n');
fs.writeFileSync(imgProbe1, Buffer.from(PROBE_PNG, 'base64'));
fs.writeFileSync(imgProbe2, Buffer.from(PROBE_PNG, 'base64'));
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
  for (const f of [textProbe, imgProbe1, imgProbe2]) { try { fs.rmSync(f, { force: true }); } catch { /* gone */ } }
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
  for (let i = 0; i < 80; i++) {
    const ready = await evalJs("typeof renderAssistantMessage === 'function' && typeof attachmentRefNode === 'function' && document.querySelector('#chat') ? 1 : 0");
    if (ready) break;
    await sleep(250);
  }
  if (!(await evalJs("typeof renderAssistantMessage === 'function' ? 1 : 0"))) fail('the app never became ready');

  const res = await evalJs(`(() => {
    const out = {};
    /* The two markers the tool-result checks below use, spelled out here so
     * they are the same format the assistant checks above assert on. */
    const MARKER_AUDIO = '[Attached audio: take.mp3 \u2192 /srv/project/take.mp3]';
    const MARKER_FILE = '[Attached file: notes.md \u2192 /srv/project/notes.md]';
    const host = transcriptHost();
    const P = '/srv/project/clip.mp4';

    /* 1. an assistant message whose text carries a marker */
    host.replaceChildren();
    renderAssistantMessage({
      timestamp: Date.now(),
      content: [
        { type: 'text', text: 'Here is the recording:\\n[Attached audio: take-2.mp3 → /srv/project/take-2.mp3]\\nand the clip:\\n[Attached video: clip.mp4 → /srv/project/clip.mp4]\\nLet me know how that looks.' },
      ],
    });
    const row = [...host.querySelectorAll('.msg.assistant')].pop();
    if (!row) return { error: 'no assistant row was rendered' };
    const bubble = row.querySelector('.bubble');
    const text = bubble ? bubble.textContent : '';

    out.audioIsAPlayer = !!bubble.querySelector('audio.msg-audio');
    out.videoIsAPlayer = !!bubble.querySelector('video.msg-video');
    out.markerNotProse = text.indexOf('[Attached audio:') < 0 && text.indexOf('[Attached video:') < 0;
    out.surroundingProseKept = /Here is the recording/.test(text) && /Let me know how that looks/.test(text);
    out.revealButtons = bubble.querySelectorAll('.msg-reveal').length;
    out.revealData = bubble.querySelectorAll('.msg-attach[data-reveal-path]').length;
    out.audioHasControls = bubble.querySelector('audio.msg-audio') ? bubble.querySelector('audio.msg-audio').controls : null;
    out.videoHasControls = bubble.querySelector('video.msg-video') ? bubble.querySelector('video.msg-video').controls : null;

    /* 2. each kind on its own, including the one that used to be a link */
    const kinds = {};
    for (const kind of ['audio', 'video', 'file', 'pdf']) {
      const node = attachmentRefNode({ kind, name: 'x.' + kind, path: '/srv/project/x.' + kind });
      kinds[kind] = {
        audio: !!node.querySelector('audio'),
        video: !!node.querySelector('video'),
        link: !!node.querySelector('a.msg-attach-file'),
        reveal: !!(node.dataset && node.dataset.revealPath),
      };
    }
    out.kinds = kinds;

    /* 3. "show in folder" belongs in the reference's right-click menu */
    host.replaceChildren();
    renderAssistantMessage({ timestamp: Date.now(), content: [{ type: 'text', text: MARKER_FILE }] });
    const mrow = [...host.querySelectorAll('.msg.assistant')].pop();
    const mref = mrow ? mrow.querySelector('.msg-attach') : null;
    if (mref) mref.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 40 }));
    const cmenu = [...document.querySelectorAll('.model-menu')].pop();
    out.contextMenuReveal = !!cmenu && /show in folder/i.test(cmenu.textContent || '');
    out.contextMenuNoButton = !mrow || !mrow.querySelector('.msg-reveal');
    if (typeof closeAllMenus === 'function') closeAllMenus();

    /* 4. a reference player is paused when the tab is hidden, like every other
     *    player here. visibilityState is not something a test can arrange from
     *    outside the page, so it is defined for the duration of the call. */
    const aref = attachmentRefNode({ kind: 'audio', name: 'a.mp3', path: '/srv/project/a.mp3' });
    const au = aref.querySelector('audio');
    out.pauseTestable = !!au && typeof pauseMediaWhenHidden === 'function';
    // It has to be IN the document: the rule works by querying the page, and a
    // detached node is invisible to it no matter how it behaves.
    host.appendChild(aref);
    if (out.pauseTestable) {
      // A never-played element reports paused === true, so neither the flag nor the
      // method can be left alone: this has to look like something playing.
      Object.defineProperty(au, 'paused', { value: false, configurable: true });
      let pausedBy = false;
      au.pause = () => { pausedBy = true; };
      const was = document.visibilityState;
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
      try { pauseMediaWhenHidden(); } finally {
        Object.defineProperty(document, 'visibilityState', { value: was, configurable: true });
      }
      out.referencePausedWhenHidden = pausedBy;
      // and a video reference too, which had the same gap
      const vref = attachmentRefNode({ kind: 'video', name: 'v.mp4', path: '/srv/project/v.mp4' });
      host.appendChild(vref);
      const vid = vref.querySelector('video');
      out.videoPauseTestable = !!vid;
      if (vid) {
        Object.defineProperty(vid, 'paused', { value: false, configurable: true });
        let vPaused = false;
        vid.pause = () => { vPaused = true; };
        Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
        try { pauseMediaWhenHidden(); } finally {
          Object.defineProperty(document, 'visibilityState', { value: was, configurable: true });
        }
        out.referenceVideoPausedWhenHidden = vPaused;
      }
    }

    /* reference_file results are grouped under the final assistant response of
     * the turn, never a free-standing tool-result row of their own. */
    host.replaceChildren();
    renderToolResult({
      toolCallId: 'verify-ref-tool-result',
      toolName: 'reference_file',
      timestamp: Date.now(),
      content: [{ type: 'text', text: MARKER_AUDIO }],
    });
    out.toolResultAloneIsNotARow = host.children.length === 0;

    renderAssistantMessage({
      role: 'assistant', timestamp: Date.now(),
      content: [{ type: 'text', text: 'Here is the take.' }],
    }, null, {
      refResults: [{ toolName: 'reference_file', toolCallId: 'verify-ref-tool-result', timestamp: Date.now(), content: [{ type: 'text', text: MARKER_AUDIO }] }],
    });
    const trRow = host.querySelector('.msg.assistant');
    out.toolResultRendered = !!trRow;
    out.toolResultText = trRow ? trRow.textContent.replace(/\s+/g, ' ').trim() : '';
    out.toolResultAudio = trRow ? trRow.querySelectorAll('audio').length : 0;
    out.toolResultAttach = trRow ? trRow.querySelectorAll('.msg-attach').length : 0;
    out.toolResultReveal = trRow ? trRow.querySelectorAll('.msg-attach[data-reveal-path]').length : 0;
    out.toolResultMarkerGone = trRow ? trRow.textContent.indexOf('[Attached audio') < 0 : false;
    out.toolResultNotToolCard = !!(trRow && !trRow.querySelector('.tool-card'));
    out.toolResultUnderFinal = !!(trRow && trRow.querySelector('.msg-turn-refs'));

    host.replaceChildren();
    renderAssistantMessage({
      role: 'assistant', timestamp: Date.now(),
      content: [{ type: 'text', text: 'Notes are attached.' }],
    }, null, {
      refResults: [{ toolName: 'reference_file', toolCallId: 'verify-ref-tool-result-2', timestamp: Date.now(), content: [{ type: 'text', text: MARKER_FILE }] }],
    });
    const trRow2 = host.querySelector('.msg.assistant');
    out.toolResultLink = trRow2 ? trRow2.querySelectorAll('.msg-attach-file').length : 0;
    out.toolResultMarkerGone2 = trRow2 ? trRow2.textContent.indexOf('[Attached file') < 0 : false;

    const histMsgs = [
      { role: 'user', timestamp: 1, content: [{ type: 'text', text: 'show it' }] },
      { role: 'assistant', timestamp: 2, content: [{ type: 'toolCall', id: 'h1', name: 'reference_file', arguments: {} }] },
      { role: 'toolResult', toolName: 'reference_file', toolCallId: 'h1', timestamp: 3, content: [{ type: 'text', text: MARKER_FILE }] },
      { role: 'assistant', timestamp: 4, content: [{ type: 'text', text: 'final answer' }] },
    ];
    const grouped = typeof collectTurnReferenceResults === 'function' ? collectTurnReferenceResults(histMsgs) : { map: new Map() };
    out.historyGroupsUnderFinal = !!(grouped.map.get(histMsgs[3]) && grouped.map.get(histMsgs[3]).length === 1 && !grouped.map.get(histMsgs[1]));

    /* A normal tool result with no reference markers is pre-wrap data: its
     * indentation and blank lines must survive verbatim (not pass through the
     * prose trim/collapse that splitAttachmentRefs applies to messages). */
    host.replaceChildren();
    const plainBox = document.createElement('div');
    const plainRaw = '  indented first line\\n\\n\\nthird paragraph after two blank lines';
    fillToolResultBody(plainBox, { content: [{ type: 'text', text: plainRaw }] });
    out.toolResultWhitespaceExact = plainBox.textContent === plainRaw;
    out.toolResultWhitespaceText = plainBox.textContent;

    const imgNode = attachmentRefNode({ kind: 'image', name: 'pic.png', path: '/srv/project/pic.png' });
    out.imageEmbed = !!imgNode.querySelector('img.msg-ref-img');
    out.imageSrc = imgNode.querySelector('img.msg-ref-img') ? imgNode.querySelector('img.msg-ref-img').getAttribute('src') : '';
    out.imageClickable = !!(imgNode.querySelector('img.msg-ref-img') && typeof imgNode.querySelector('img.msg-ref-img').onclick === 'function');
    host.replaceChildren();
    return out;
  })()`);

  if (!res) fail('the page returned nothing');
  if (res.error) fail(res.error);

  const extra = JSON.parse(await evalJs(`(async () => {
    const out = {};
    const v = attachmentRefNode({ kind: 'video', name: 'v.mp4', path: '/tmp/v.mp4' });
    const a = attachmentRefNode({ kind: 'audio', name: 'a.mp3', path: '/tmp/a.mp3' });
    out.videoRoute = /\/api\/reference-file\?path=/.test(String((v.querySelector('video') || {}).getAttribute && v.querySelector('video').getAttribute('src') || ''));
    out.audioRoute = /\/api\/reference-file\?path=/.test(String((a.querySelector('audio') || {}).getAttribute && a.querySelector('audio').getAttribute('src') || ''));
    SET.streamerMode = true; SET.streamerTerms = 'jane.doe'; SET.streamerReplace = '';
    const ri = attachmentRefNode({ kind: 'image', name: 'jane.doe.png', path: '/home/jane.doe/pic.png' });
    out.redactedImage = (ri.textContent || '').indexOf('jane.doe') < 0;
    const rimg = ri.querySelector('img.msg-ref-img');
    document.body.appendChild(ri);
    if (rimg) rimg.click();
    out.zoomOpened = !!document.querySelector('.img-zoom');
    document.querySelectorAll('.img-zoom').forEach((n) => n.remove());
    ri.remove();
    SET.streamerMode = false;
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=';
    const up = await fetch(api('/api/upload'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'ref-probe.png', data: png, mimeType: 'image/png' }) }).then((r) => r.json());
    const good = await fetch(api('/api/reference-file?path=' + encodeURIComponent(up.path)));
    out.routeInside = good.status;
    out.routeContentType = good.headers.get('content-type') || '';
    const bad = await fetch(api('/api/reference-file?path=' + encodeURIComponent('/etc/passwd')));
    out.routeOutside = bad.status;
    // the embed must actually decode through the route, not just carry the URL
    const chatEl = document.getElementById('chat');
    const imgWrap = attachmentRefNode({ kind: 'image', name: 'ref-probe.png', path: up.path });
    chatEl.appendChild(imgWrap);
    const imgEl = imgWrap.querySelector('img');
    if (imgEl) await new Promise((r) => { if (imgEl.complete) r(); else { imgEl.onload = r; imgEl.onerror = r; } });
    out.imageDecoded = !!(imgEl && imgEl.naturalWidth > 0);
    imgWrap.remove();
    // a referenced text file (even without a known extension) embeds its contents
    const textWrap = attachmentRefNode({ kind: 'file', name: 'probe-notes', path: ${JSON.stringify(textProbe)} });
    chatEl.appendChild(textWrap);
    const textDeadline = Date.now() + 5000;
    let textPre = null;
    while (Date.now() < textDeadline && !(textPre = textWrap.querySelector('.msg-ref-text'))) {
      await new Promise((r) => setTimeout(r, 50));
    }
    out.textEmbedded = !!textPre;
    out.textEmbedText = textPre ? textPre.textContent : '';
    out.textEmbedHasLink = !!textWrap.querySelector('a.msg-attach-file');
    textWrap.remove();
    // multiple image references are one side-by-side gallery with arrow navigation
    chatEl.replaceChildren();
    const SEP = String.fromCharCode(10);
    const gMsg = 'two pictures' + SEP
      + '[Attached image: first.png → ' + ${JSON.stringify(imgProbe1)} + ']' + SEP
      + '[Attached image: second.png → ' + ${JSON.stringify(imgProbe2)} + ']';
    renderAssistantMessage({ timestamp: Date.now(), content: [{ type: 'text', text: gMsg }] });
    const gRow = [...chatEl.querySelectorAll('.msg.assistant')].pop();
    const gWrap = gRow ? gRow.querySelector('.msg-ref-gallery') : null;
    out.galleryPresent = !!gWrap;
    out.galleryImages = gWrap ? gWrap.querySelectorAll('img.msg-ref-img').length : 0;
    out.galleryDisplay = gWrap ? getComputedStyle(gWrap).display : '';
    const gImgs = gWrap ? [...gWrap.querySelectorAll('img.msg-ref-img')] : [];
    if (gImgs[0]) gImgs[0].click();
    const gZoom = document.querySelector('.img-zoom');
    out.galleryArrows = !!(gZoom && gZoom.querySelector('.img-zoom-prev') && gZoom.querySelector('.img-zoom-next'));
    const gBig = gZoom ? gZoom.querySelector('img') : null;
    out.galleryFirstSrc = gBig ? gBig.getAttribute('src') : '';
    out.galleryFirstCount = gZoom && gZoom.querySelector('.img-zoom-count') ? gZoom.querySelector('.img-zoom-count').textContent : '';
    if (gZoom && gZoom.querySelector('.img-zoom-next')) gZoom.querySelector('.img-zoom-next').click();
    out.galleryNextSrc = gBig ? gBig.getAttribute('src') : '';
    out.galleryNextCount = gZoom && gZoom.querySelector('.img-zoom-count') ? gZoom.querySelector('.img-zoom-count').textContent : '';
    if (gZoom && gZoom.querySelector('.img-zoom-prev')) gZoom.querySelector('.img-zoom-prev').click();
    out.galleryBackSrc = gBig ? gBig.getAttribute('src') : '';
    document.querySelectorAll('.img-zoom').forEach((n) => n.remove());
    if (gRow) gRow.remove();
    // live event path: the ref result waits and is attached under the final assistant reply
    chatEl.replaceChildren();
    handleRpcMessage({ type: 'agent_start' });
    handleRpcMessage({ type: 'message_start', message: { role: 'assistant' } });
    handleRpcMessage({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_start', contentIndex: 0 } });
    const refCallMsg = { role: 'assistant', content: [{ type: 'toolCall', id: 'live-ref-1', name: 'reference_file', arguments: { path: 'notes.md' } }], timestamp: Date.now(), stopReason: 'toolUse' };
    handleRpcMessage({ type: 'message_end', message: refCallMsg });
    const liveMsg = { role: 'toolResult', toolName: 'reference_file', toolCallId: 'live-ref-1', timestamp: Date.now(), content: [{ type: 'text', text: '[Attached file: notes.md → /srv/project/notes.md]' }] };
    handleRpcMessage({ type: 'message_end', message: liveMsg });
    handleRpcMessage({ type: 'tool_execution_end', toolCallId: 'live-ref-1', toolName: 'reference_file', result: { content: liveMsg.content } });
    handleRpcMessage({ type: 'message_start', message: { role: 'assistant' } });
    handleRpcMessage({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'The final reply.', contentIndex: 0 } });
    handleRpcMessage({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'The final reply.' }], timestamp: Date.now(), stopReason: 'stop' } });
    handleRpcMessage({ type: 'agent_settled' });
    out.liveRefGroups = chatEl.querySelectorAll('.msg.assistant .msg-turn-refs').length;
    out.liveRefStandalone = chatEl.querySelectorAll('.msg[data-ref-tool]').length;
    out.liveRefRows = chatEl.querySelectorAll('.msg.assistant .msg-turn-refs .msg-attach').length;
    out.liveRefCards = chatEl.querySelectorAll('.tool-card').length;
    out.liveAssistantRows = chatEl.querySelectorAll('.msg.assistant').length;
    chatEl.replaceChildren();
    return JSON.stringify(out);
  })()`));
  if (!extra.videoRoute || !extra.audioRoute) fail('video/audio references do not use /api/reference-file: ' + JSON.stringify(extra));
  if (!extra.redactedImage) fail('image reference embed leaked the streamer name');
  if (!extra.zoomOpened) fail('clicking an image reference did not open the image viewer');
  if (extra.routeInside !== 200 || extra.routeOutside !== 200) fail('reference-file did not serve an arbitrary local file: ' + JSON.stringify(extra));
  if (!extra.textEmbedded || !/alpha line from a referenced text file/.test(extra.textEmbedText || '') || !extra.textEmbedHasLink) {
    fail('a referenced text file did not embed its contents under the link: ' + JSON.stringify({ embedded: extra.textEmbedded, text: extra.textEmbedText, hasLink: extra.textEmbedHasLink }));
  }
  if (!extra.galleryPresent || extra.galleryImages !== 2 || extra.galleryDisplay !== 'flex') {
    fail('multiple image references are not one side-by-side gallery: ' + JSON.stringify({ present: extra.galleryPresent, images: extra.galleryImages, display: extra.galleryDisplay }));
  }
  if (!extra.galleryArrows || !/^1 \/ 2/.test(extra.galleryFirstCount || '') || !/^2 \/ 2/.test(extra.galleryNextCount || '')) {
    fail('image gallery does not offer arrows/count: ' + JSON.stringify({ arrows: extra.galleryArrows, first: extra.galleryFirstCount, next: extra.galleryNextCount }));
  }
  if (!extra.galleryFirstSrc || extra.galleryNextSrc === extra.galleryFirstSrc || extra.galleryBackSrc !== extra.galleryFirstSrc) {
    fail('gallery arrows did not move between images: ' + JSON.stringify({ first: extra.galleryFirstSrc, next: extra.galleryNextSrc, back: extra.galleryBackSrc }));
  }

  const hist = JSON.parse(await evalJs(`(async () => {
    const out = {};
    const chatEl = document.getElementById('chat');
    const realFetch = window.fetch;
    const oldView = S.viewSession;
    const oldState = S.state;
    const oldStream = S.isStreaming;
    const oldGen = S.historyGen;
    document.querySelectorAll('dialog[open]').forEach((d) => { try { d.close(); } catch {} });
    const msgs = [
      { role: 'user', timestamp: 1001, content: [{ type: 'text', text: 'show files' }] },
      { role: 'assistant', timestamp: 1002, content: [{ type: 'toolCall', id: 'hc1', name: 'reference_file', arguments: { path: 'one.mp3' } }] },
      { role: 'toolResult', toolName: 'reference_file', toolCallId: 'hc1', timestamp: 1003, content: [{ type: 'text', text: '[Attached audio: one.mp3 → /srv/project/one.mp3]' }] },
      { role: 'assistant', timestamp: 1004, content: [{ type: 'text', text: 'middle note' }, { type: 'toolCall', id: 'hc2', name: 'reference_file', arguments: { path: 'two.png' } }] },
      { role: 'toolResult', toolName: 'reference_file', toolCallId: 'hc2', timestamp: 1005, content: [{ type: 'text', text: '[Attached image: two.png → /srv/project/two.png]' }] },
      { role: 'assistant', timestamp: 1006, content: [{ type: 'text', text: 'final answer' }] },
    ];
    S.isStreaming = false;
    S.viewSession = '/tmp/history-grouping-check.jsonl';
    window.fetch = async (url, opts) => {
      const u = String(url || '');
      if (u.includes('/api/session-messages')) return { ok: true, json: async () => ({ messages: msgs, compactions: [] }) };
      return realFetch(url, opts);
    };
    try {
      await refreshMessages();
      const rows = [...chatEl.querySelectorAll('.msg.assistant')];
      const finalRow = rows[rows.length - 1] || null;
      out.assistantRows = rows.length;
      out.finalText = finalRow ? finalRow.querySelector('.bubble').textContent : '';
      out.refBoxes = chatEl.querySelectorAll('.msg-turn-refs').length;
      out.refAttaches = finalRow ? finalRow.querySelectorAll('.msg-turn-refs .msg-attach').length : 0;
      out.middleRefAttaches = rows.slice(0, -1).reduce((n, r) => n + r.querySelectorAll('.msg-turn-refs .msg-attach').length, 0);
      out.standalone = chatEl.querySelectorAll('.msg[data-ref-tool]').length;
      out.toolCards = chatEl.querySelectorAll('.tool-card').length;
    } finally {
      window.fetch = realFetch;
      S.viewSession = oldView;
      S.state = oldState;
      S.isStreaming = oldStream;
      S.historyGen = oldGen;
    }
    return JSON.stringify(out);
  })()`));
  if (hist.assistantRows < 2 || !/final answer/.test(hist.finalText || '')) fail('history rebuild did not draw the final assistant reply: ' + JSON.stringify(hist));
  if (hist.refBoxes !== 1 || hist.refAttaches !== 2 || hist.middleRefAttaches !== 0) fail('history rebuild did not group both references under only the final assistant message: ' + JSON.stringify(hist));
  if (hist.standalone !== 0 || hist.toolCards !== 0) fail('history rebuild left standalone reference/tool-card rows: ' + JSON.stringify(hist));

  const checks = [];
  const want = (label, ok, detail) => checks.push({ label, ok: ok === true, detail: detail === undefined ? '' : JSON.stringify(detail) });

  want('an agent message carrying a marker is converted at all', res.audioIsAPlayer || res.videoIsAPlayer, 'neither rendered');
  want('video and audio references use the reference-file route', extra.videoRoute && extra.audioRoute);
  want('an image reference is redacted in streamer mode', extra.redactedImage === true);
  want('clicking an image reference opens the image viewer', extra.zoomOpened === true);
  want('reference-file serves uploaded and arbitrary local files', extra.routeInside === 200 && extra.routeOutside === 200, extra);
  want('a real refreshMessages rebuild groups multiple turn references under only the final assistant row', hist.refBoxes === 1 && hist.refAttaches === 2 && hist.middleRefAttaches === 0 && hist.standalone === 0, hist);
  want('the image embed actually decodes through the served route', extra.imageDecoded === true, extra.imageDecoded);
  want('live reference result attaches under the final assistant reply, not between turns', extra.liveRefGroups === 1 && extra.liveRefRows === 1 && extra.liveRefStandalone === 0 && extra.liveRefCards === 0 && extra.liveAssistantRows === 1, extra);
  want('audio renders as a player, not a link', res.audioIsAPlayer, res.audioIsAPlayer);
  want('video renders as a player', res.videoIsAPlayer, res.videoIsAPlayer);
  want('the audio player has controls', res.audioHasControls === true, res.audioHasControls);
  want('the video player has controls', res.videoHasControls === true, res.videoHasControls);
  want('the marker does not survive as prose', res.markerNotProse, res.markerNotProse);
  want('the prose around it is kept', res.surroundingProseKept, res.surroundingProseKept);
  want('references no longer carry a permanent show-in-folder button', res.revealButtons === 0 && res.revealData >= 2, { buttons: res.revealButtons, data: res.revealData });
  want('right-clicking a reference opens a menu with show in folder', res.contextMenuReveal === true && res.contextMenuNoButton === true, { menu: res.contextMenuReveal, noButton: res.contextMenuNoButton });

  const k = res.kinds || {};
  want('audio is a player on its own', k.audio && k.audio.audio === true, k.audio);
  want('video is a player on its own', k.video && k.video.video === true, k.video);
  want('a plain file is still a link', k.file && k.file.link === true && !k.file.audio, k.file);
  want('a pdf is still a link', k.pdf && k.pdf.link === true && !k.pdf.audio, k.pdf);
  want('every kind exposes its path for the right-click menu', ['audio', 'video', 'file', 'pdf'].every((x) => k[x] && k[x].reveal === true), k);

  want('a reference player can be tested for the pause rule', res.pauseTestable === true, res.pauseTestable);
  want('an audio reference is paused when the tab is hidden', res.referencePausedWhenHidden === true, res.referencePausedWhenHidden);
  want('...and so is a video reference', res.referenceVideoPausedWhenHidden === true, res.referenceVideoPausedWhenHidden);

  // The path the tool actually takes: a tool result, not an assistant message.
  want('a reference_file result is not rendered as its own row', res.toolResultAloneIsNotARow === true, res.toolResultAloneIsNotARow);
  want('...it renders under the final assistant response', res.toolResultRendered === true && res.toolResultUnderFinal === true, { rendered: res.toolResultRendered, grouped: res.toolResultUnderFinal });
  want('...and history grouping attaches it to the final assistant message only', res.historyGroupsUnderFinal === true, res.historyGroupsUnderFinal);
  want('...with a player, not the marker as prose', res.toolResultAudio === 1, { audio: res.toolResultAudio, text: res.toolResultText });
  want('...as a real embed, not a tool card', res.toolResultNotToolCard === true, res.toolResultNotToolCard);
  want('...wrapped as a reference', res.toolResultAttach === 1, res.toolResultAttach);
  want('...and still exposes the reveal path for the context menu', res.toolResultReveal === 1, res.toolResultReveal);
  want('...with the marker gone from the text', res.toolResultMarkerGone === true, res.toolResultText);
  want('a file reference on the same path is a link', res.toolResultLink === 1, res.toolResultLink);
  want('...and its marker is gone too', res.toolResultMarkerGone2 === true, res.toolResultText);
  want('a tool result with no markers keeps its indentation and blank lines', res.toolResultWhitespaceExact === true, res.toolResultWhitespaceText);
  want('an image reference is a real inline image embed', res.imageEmbed === true, res.imageSrc);
  want('...served through the reference-file route', /\/api\/reference-file\?path=/.test(String(res.imageSrc || '')), res.imageSrc);
  want('...and clicking the image invokes the viewer', res.imageClickable === true, res.imageClickable);
  want('a referenced text file embeds an inline preview', extra.textEmbedded === true, extra.textEmbedText);
  want('multiple image references share a side-by-side gallery', extra.galleryPresent === true && extra.galleryImages === 2 && extra.galleryDisplay === 'flex', extra.images);
  want('clicking a gallery image opens arrows that move to the next/previous', extra.galleryArrows === true && /^1 \/ 2/.test(extra.galleryFirstCount || '') && /^2 \/ 2/.test(extra.galleryNextCount || '') && extra.galleryNextSrc !== extra.galleryFirstSrc && extra.galleryBackSrc === extra.galleryFirstSrc, { first: extra.galleryFirstCount, next: extra.galleryNextCount });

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
