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
        reveal: !!node.querySelector('.msg-reveal'),
      };
    }
    out.kinds = kinds;

    /* 3. the button is wired to the endpoint, not to something in the page */
    const ref = attachmentRefNode({ kind: 'file', name: 'notes.md', path: '/srv/project/notes.md' });
    const btn = ref.querySelector('.msg-reveal');
    out.buttonIsEnabled = btn ? !btn.disabled : null;
    out.buttonHasHandler = btn ? typeof btn.onclick === 'function' : null;
    out.buttonLabel = btn ? btn.textContent : null;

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

    /* The path the tool actually uses. reference_file answers with a TOOL RESULT,
     * which goes renderToolResult -> fillToolResultBody, never through
     * renderAssistantMessage. Every check above drives the assistant path, so all
     * of them passed while the one path the tool takes wrote the marker out as
     * literal text. (issue #11) */
    host.replaceChildren();
    renderToolResult({
      toolCallId: 'verify-ref-tool-result',
      toolName: 'reference_file',
      timestamp: Date.now(),
      content: [{ type: 'text', text: MARKER_AUDIO }],
    });
    const trRow = host.querySelector('.msg');
    out.toolResultRendered = !!trRow;
    out.toolResultText = trRow ? trRow.textContent.replace(/\s+/g, ' ').trim() : '';
    out.toolResultAudio = trRow ? trRow.querySelectorAll('audio').length : 0;
    out.toolResultAttach = trRow ? trRow.querySelectorAll('.msg-attach').length : 0;
    out.toolResultReveal = trRow ? trRow.querySelectorAll('.msg-reveal').length : 0;
    out.toolResultMarkerGone = trRow ? trRow.textContent.indexOf('[Attached audio') < 0 : false;

    // ...and a plain file reference on the same path, which is a link not a player
    host.replaceChildren();
    renderToolResult({
      toolCallId: 'verify-ref-tool-result-2',
      toolName: 'reference_file',
      timestamp: Date.now(),
      content: [{ type: 'text', text: MARKER_FILE }],
    });
    const trRow2 = host.querySelector('.msg');
    out.toolResultLink = trRow2 ? trRow2.querySelectorAll('.msg-attach-file').length : 0;
    out.toolResultMarkerGone2 = trRow2 ? trRow2.textContent.indexOf('[Attached file') < 0 : false;

    /* A normal tool result with no reference markers is pre-wrap data: its
     * indentation and blank lines must survive verbatim (not pass through the
     * prose trim/collapse that splitAttachmentRefs applies to messages). */
    host.replaceChildren();
    const plainBox = document.createElement('div');
    const plainRaw = '  indented first line\\n\\n\\nthird paragraph after two blank lines';
    fillToolResultBody(plainBox, { content: [{ type: 'text', text: plainRaw }] });
    out.toolResultWhitespaceExact = plainBox.textContent === plainRaw;
    out.toolResultWhitespaceText = plainBox.textContent;

    host.replaceChildren();
    return out;
  })()`);

  if (!res) fail('the page returned nothing');
  if (res.error) fail(res.error);

  const checks = [];
  const want = (label, ok, detail) => checks.push({ label, ok: ok === true, detail: detail === undefined ? '' : JSON.stringify(detail) });

  want('an agent message carrying a marker is converted at all', res.audioIsAPlayer || res.videoIsAPlayer, 'neither rendered');
  want('audio renders as a player, not a link', res.audioIsAPlayer, res.audioIsAPlayer);
  want('video renders as a player', res.videoIsAPlayer, res.videoIsAPlayer);
  want('the audio player has controls', res.audioHasControls === true, res.audioHasControls);
  want('the video player has controls', res.videoHasControls === true, res.videoHasControls);
  want('the marker does not survive as prose', res.markerNotProse, res.markerNotProse);
  want('the prose around it is kept', res.surroundingProseKept, res.surroundingProseKept);
  want('every reference offers "show in folder"', res.revealButtons >= 2, res.revealButtons);

  const k = res.kinds || {};
  want('audio is a player on its own', k.audio && k.audio.audio === true, k.audio);
  want('video is a player on its own', k.video && k.video.video === true, k.video);
  want('a plain file is still a link', k.file && k.file.link === true && !k.file.audio, k.file);
  want('a pdf is still a link', k.pdf && k.pdf.link === true && !k.pdf.audio, k.pdf);
  want('every kind gets the button', ['audio', 'video', 'file', 'pdf'].every((x) => k[x] && k[x].reveal === true), k);

  want('the button is enabled and wired', res.buttonIsEnabled === true && res.buttonHasHandler === true, { enabled: res.buttonIsEnabled, handler: res.buttonHasHandler });
  want('and says what it does', /folder/i.test(String(res.buttonLabel || '')), res.buttonLabel);
  want('a reference player can be tested for the pause rule', res.pauseTestable === true, res.pauseTestable);
  want('an audio reference is paused when the tab is hidden', res.referencePausedWhenHidden === true, res.referencePausedWhenHidden);
  want('...and so is a video reference', res.referenceVideoPausedWhenHidden === true, res.referenceVideoPausedWhenHidden);

  // The path the tool actually takes: a tool result, not an assistant message.
  want('a reference_file result renders as a row', res.toolResultRendered === true, res.toolResultRendered);
  want('...with a player, not the marker as prose', res.toolResultAudio === 1, { audio: res.toolResultAudio, text: res.toolResultText });
  want('...wrapped as a reference', res.toolResultAttach === 1, res.toolResultAttach);
  want('...and still offering the folder', res.toolResultReveal === 1, res.toolResultReveal);
  want('...with the marker gone from the text', res.toolResultMarkerGone === true, res.toolResultText);
  want('a file reference on the same path is a link', res.toolResultLink === 1, res.toolResultLink);
  want('...and its marker is gone too', res.toolResultMarkerGone2 === true, res.toolResultText);
  want('a tool result with no markers keeps its indentation and blank lines', res.toolResultWhitespaceExact === true, res.toolResultWhitespaceText);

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
