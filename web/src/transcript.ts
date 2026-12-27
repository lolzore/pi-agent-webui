/*
 * The transcript: user and assistant messages, tool cards, thinking blocks,
 * compaction blocks, and the session reader that turns a session file into
 * those nodes.
 *
 * Split out of app.js (issue #54, phase 4). Loaded before app.js; the names
 * stay global, so nothing else changed. Behaviour is unchanged.
 */
import { setTranscriptTarget } from '@/app';
import { S, addCopyButton, addSpeakButton, addToolButton, api, asArray, chat, chatScroller, copyText, estStatsText, fmtElapsed, makeMsgShell, messageBlock, pinSoon, restoreReading, rpc, scrollBottom, showViewedContext, stampForkIds, startCardTimer, stopCardTimer, transcriptHost, updateJumpTop, updateTotals, usageStats } from '@/app';
import { startAssistantEdit, startEdit } from '@/composer';
import { formatTok, renderMarkdown, stripMarkdown } from '@/markdown';
import { redactText } from '@/redact';
import { claimMediaSlot, releaseVideosIn } from '@/media';
import { toast } from '@/toasts';
import { instanceKey, sameSessionPath } from '@/sessions';
import { SET, loadSessionUi } from '@/settings-state';
import { ensureTick, refreshSubagents, subagentSessionKey, updateSubagentsBtn } from '@/subagents';
import { syncToolBodyOpen } from '@/tool-card-body';
import { el, timeStr } from '@/util';

/* pi's user messages and the forkable list are both in order, so pair them up as
 * the transcript renders; identical texts then keep working. The list comes from
 * get_entries, not get_fork_messages: get_entries keeps pre-compaction history
 * and abandoned branches, so an old message - or one before the last compaction
 * - is still forkable instead of only the tail of the session. */
export let forkQueue: any[] = [];
export function resetForkQueue() { forkQueue = (S.forkEntries || []).map((f?: any) => ({ ...f, used: false })); }
export function takeForkable(text?: any) {
  const norm = (s?: any) => String(s || '').replace(/\s+/g, ' ').trim();
  const t = norm(text);
  let hit = forkQueue.find((f?: any) => !f.used && norm(f.text) === t);
  if (!hit) hit = forkQueue.find((f?: any) => !f.used);
  if (hit) hit.used = true;
  return hit || null;
}

/* One "[Attached …: name → path]" line as the file it names. The bridge serves
 * the uploads directory back (and nothing outside it); a path that is gone or
 * outside falls back to the plain reference, so nothing is hidden. */
/* Pull the "[Attached …: name → path]" lines out of a block of text and say what
 * is left. Both a person's upload and the agent's own reference_file tool produce
 * them, so both readers use this rather than each keeping its own idea of the
 * format. */
export function splitAttachmentRefs(text?: any) {
  const refs: any[] = [];
  const body = String(text ?? '').replace(/^\[Attached (video|audio|image|pdf|file): (.*?) → (.*?)\]$/gm, (_m?: any, kind?: any, name?: any, p?: any) => {
    refs.push({ kind, name, path: p });
    return '';
  }).replace(/\n{3,}/g, '\n\n').trim();
  return { refs, body };
}

/* "Show me where that is" (issue #11).
 *
 * The bridge opens the folder on ITS machine, which is not the reader's machine
 * when the bridge is on a server. The bridge cannot know that - only the page can,
 * from whether it is looking at a remote instance - so the response says which host
 * did it and this words the two cases differently. Saying "opened" when it opened
 * somewhere else would be worse than not offering the button. */
async function revealNow(realPath?: any, _shownPath?: any) {
  try {
      const d: any = await fetch(api('/api/reveal'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: realPath }),
      }).then((r?: any) => r.json());
      if (!d || !d.ok) {
        // A headless bridge has no file manager. That is reported, not hidden.
        toast((d && d.error) || 'could not open that folder', 'warning');
      }
    } catch (e: any) {
      toast(`Could not open that folder: ${e && e.message ? e.message : e}`, 'error');
    }
}

/* Right-click action for a reference (issue #11 follow-up): "show in folder"
 * belongs in the reference's context menu, not as a permanent button under every
 * embed. Exported for menus.ts. */
export async function revealReference(realPath?: any, shownPath?: any) {
  await revealNow(realPath, shownPath);
}

/* Can the bridge actually serve this path? reference_file accepts files anywhere
 * on this machine (#49) and the bridge's reference route serves them too; probing
 * before handing the reader a control still catches a missing/unreadable file so
 * nothing fails quietly. */
async function bridgeCanServe(url?: any): Promise<boolean> {
  try {
    const r: any = await fetch(url, { method: 'GET', headers: { Range: 'bytes=0-0' }, cache: 'no-store' });
    return !!r && r.ok;
  } catch { return false; }
}

/*
 * NOTE FOR MERGING: streamer mode (issue #8, PR #31) also changes this function,
 * running the name and path through redactText(). The two changes are additive and
 * touch adjacent lines, so expect a small conflict; the resolution is both - keep
 * this branch's audio branch and reveal buttons, and #8's shownName/shownPath.
 */
/* A text reference loads a bounded slice of the file through the same route
 * the link uses and draws it in place. The route reports text MIME (including
 * sniffed extension-less/source files); binary references skip this entirely.
 * 256 KiB is enough to read a file in the transcript without pulling a whole
 * log or archive into the page; the note says when it was cut. */
const TEXT_PREVIEW_BYTES = 256 * 1024;
const TEXT_PREVIEW_MIME = /^(?:text\/|application\/(?:json|xml|javascript|x-javascript|x-sh|x-yaml|x-httpd-php|ecmascript))/i;

async function attachTextPreview(wrap?: any, url?: any) {
  try {
    const res: any = await fetch(url, {
      headers: { Range: `bytes=0-${TEXT_PREVIEW_BYTES - 1}` },
      cache: 'no-store',
    });
    if (!res || !res.ok) return;
    const type = String(res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    const knownText = !type || TEXT_PREVIEW_MIME.test(type);
    // An older bridge (or an unknown extension served as octet-stream) still
    // provides the bytes; sniff them so text references embed without waiting
    // for a bridge restart.
    if (!knownText && type !== 'application/octet-stream') return;
    let raw = await res.text();
    if (!raw || raw.indexOf('\u0000') >= 0) return;
    if (!knownText) {
      const sample = raw.slice(0, 4096);
      let control = 0, replacement = 0;
      for (let i = 0; i < sample.length; i++) {
        const c = sample.charCodeAt(i);
        if (c === 0xFFFD) replacement++;
        else if (c < 7 || (c > 13 && c < 32)) control++;
      }
      if (control > Math.max(2, sample.length * 0.02)
        || replacement > Math.max(1, sample.length * 0.02)) return;
    }
    let truncated = false;
    if (raw.length > TEXT_PREVIEW_BYTES) { raw = raw.slice(0, TEXT_PREVIEW_BYTES); truncated = true; }
    const range = String(res.headers.get('content-range') || '');
    const m = /bytes\s+\d+-\d+\/(\d+)/i.exec(range);
    if (m && Number(m[1]) > TEXT_PREVIEW_BYTES) truncated = true;
    const pre = el('pre', 'msg-ref-text');
    pre.textContent = redactText(raw);
    pre.title = 'Contents of the referenced text file';
    wrap.appendChild(pre);
    if (truncated) {
      wrap.appendChild(el('div', 'msg-ref-text-note',
        `Text preview truncated — showing the first ${Math.round(TEXT_PREVIEW_BYTES / 1024)} KB of ${m && m[1] ? m[1] : 'the'} file.`));
    }
  } catch { /* no preview for a missing/unreadable file; the link above remains */ }
}

function makeImageGallery(refs?: any[]) {
  const items = (refs || []).map((ref?: any) => ({
    url: api(`/api/reference-file?path=${encodeURIComponent(ref.path)}`),
    name: redactText(ref.name || ''),
  }));
  const wrap = el('div', 'msg-ref-gallery');
  (refs || []).forEach((ref?: any, index?: any) => {
    const node = attachmentRefNode(ref, { gallery: items, index });
    node.classList.add('msg-ref-gallery-item');
    wrap.appendChild(node);
  });
  return wrap;
}

/* Draw references in order, putting adjacent images into one thumbnail row
 * (click any image to open the gallery and use its arrows to move between
 * them) instead of a tall column of full-size embeds. */
export function appendReferenceNodes(parent?: any, refs?: any[]) {
  if (!parent) return;
  let images: any[] = [];
  const flush = () => {
    if (!images.length) return;
    if (images.length === 1) parent.appendChild(attachmentRefNode(images[0]));
    else parent.appendChild(makeImageGallery(images));
    images = [];
  };
  for (const ref of refs || []) {
    if (!ref) continue;
    if (ref.kind === 'image') { images.push(ref); continue; }
    flush();
    parent.appendChild(attachmentRefNode(ref));
  }
  flush();
}

export function attachmentRefNode(ref?: any, opts?: any) {
  const wrap = el('div', 'msg-attach');
  wrap.dataset.revealPath = String(ref.path || '');
  wrap.dataset.revealName = String(ref.name || '');
  const url = api(`/api/reference-file?path=${encodeURIComponent(ref.path)}`);
  /* Issue #8, closing the gap #11 left behind: a path can contain the reader's
   * real name (/home/anna/notes.md), so everything a person can READ here is
   * redacted the same way prose is. The href deliberately is not - it is what
   * fetches the file, and a redacted path would fetch nothing.
   *
   * The tooltip is the worst of the three, because it is the one place the whole
   * path is offered up on hover rather than passed once. */
  const shownName = redactText(ref.name);
  const shownPath = redactText(ref.path);
  if (ref.kind === 'image') {
    const img = el('img', 'msg-img msg-ref-img');
    img.alt = shownName;
    img.loading = 'lazy';
    img.src = url;
    img.title = 'Click to view the image';
    const gallery = opts && Array.isArray(opts.gallery) && opts.gallery.length > 1 ? opts.gallery : null;
    const index = opts && Number.isFinite(Number(opts.index)) ? Number(opts.index) : 0;
    img.onclick = (e?: any) => {
      e.stopPropagation();
      if (gallery) zoomImage(url, { images: gallery, index });
      else zoomImage(url);
    };
    img.onerror = () => {
      img.remove();
      wrap.appendChild(el('div', 'msg-attach-bad',
        `${shownName} — the bridge cannot serve this path. ${shownPath}`));
    };
    wrap.appendChild(img);
    wrap.appendChild(el('div', 'msg-attach-name', shownName));
    return wrap;
  }
  if (ref.kind === 'video') {
    const v = el('video', 'msg-video');
    v.controls = true;
    v.preload = 'metadata';
    v.src = url;
    claimMediaSlot(v);   // issue #11: one decoder at a time
    v.onerror = () => {
      /* Not "this failed" - the usual reason is that the path is an ordinary
       * project file and the bridge only serves its uploads directory. Saying
       * which it is saves the reader chasing a broken player. */
      v.remove();
      wrap.appendChild(el('div', 'msg-attach-bad',
        `${shownName} — the bridge cannot serve this path. ${shownPath}`));
    };
    wrap.appendChild(v);
    wrap.appendChild(el('div', 'msg-attach-name', shownName));
    return wrap;
  }
  /* Audio was a plain link, which meant copying a path into something else to hear
   * it. Everything else here plays where it is, so this does too. */
  if (ref.kind === 'audio') {
    const au = el('audio', 'msg-audio');
    au.controls = true;
    au.preload = 'metadata';
    au.src = url;
    claimMediaSlot(au);   // issue #11: one decoder at a time
    au.onerror = () => {
      au.remove();
      wrap.appendChild(el('div', 'msg-attach-bad',
        `${shownName} — the bridge cannot serve this path. ${shownPath}`));
    };
    wrap.appendChild(au);
    wrap.appendChild(el('div', 'msg-attach-name', shownName));
    return wrap;
  }
  const a = el('a', 'msg-attach-file', shownName);
  a.href = url;
  a.target = '_blank';
  a.rel = 'noreferrer';
  a.title = shownPath;
  a.addEventListener('click', async (e?: any) => {
    if (a.dataset.served === 'yes') return;   // already proved servable once
    e.preventDefault();
    e.stopPropagation();
    if (await bridgeCanServe(url)) {
      a.dataset.served = 'yes';
      window.open(url, '_blank', 'noreferrer');
      return;
    }
    toast(`${shownName} cannot be served by the bridge, so it cannot be opened here. Showing the folder instead.`, 'warning');
    await revealNow(ref.path, ref.path);
  });
  wrap.appendChild(a);
  if (ref.kind === 'file') void attachTextPreview(wrap, url);
  return wrap;
}

export function renderUserMessage(msg?: any) {
  const { text, images } = messageBlock(msg.content);
  const { root, tools, bubble } = makeMsgShell('user', `${(SET.userName || '').trim() || 'you'} · ${timeStr(msg.timestamp)}`);
  root._msg = msg;
  /* Marked so a transcript rebuild can tell this row apart from one that came
   * from the session file. A row drawn here from a send exists only in the DOM:
   * pi has not written the message yet, so a rebuild - which renders from the
   * file - would otherwise drop it. See the carry-over in refreshMessages(). */
  if (msg.__live) root.dataset.live = '1';
  // Fork entry for this turn. A session read from disk carries its entry id;
  // for the agent's own session it is matched from the entry list. A row that
  // was just sent by this window is skipped: it is not in the file yet, so it
  // has no entry to point at, and consuming one would shift every later match.
  const fk = msg.entryId ? { entryId: msg.entryId } : (msg.__live ? null : takeForkable(text));
  if (fk) { root.dataset.fork = fk.entryId; root.dataset.forktext = text.slice(0, 300); }
  addCopyButton(tools, () => text);
  // fork index is (re)written onto the element by refreshMessages; read it at click time
  addToolButton(tools, 'edit', 'Edit & resend (forks the session from here)',
    () => startEdit(msg, root.dataset.forkIdx));

  if (images.length) {
    for (const im of images) {
      const src = imageDataUrl(im);
      if (!src) continue;
      const img = el('img', 'msg-img');
      lazySrc(img, src);
      img.onclick = () => zoomImage(img.dataset.src || src);
      // a picture the bridge named but that has since moved (a compaction
      // rewrote the file) answers 404: show that rather than a broken glyph
      img.onerror = () => { img.classList.add('img-missing'); img.removeAttribute('src'); };
      bubble.appendChild(img);
    }
  }
  /* Uploaded files are referenced in the text as "[Attached video: name →
   * path]" so the agent's tools can open them. The transcript shows the file
   * that line names - a playable video, or a chip that opens it - instead of
   * only the path (issue #62). Copy and fork still use the full text. */
  const refs: any[] = [];
  const bodyText = text.replace(/^\[Attached (video|audio|image|pdf|file): (.*?) → (.*?)\]$/gm, (_m?: any, kind?: any, name?: any, p?: any) => {
    refs.push({ kind, name, path: p });
    return '';
  }).replace(/\n{3,}/g, '\n\n').trim();
  appendReferenceNodes(bubble, refs);
  if (bodyText) {
    const body = el('div', 'md');
    body.innerHTML = renderMarkdown(bodyText).replace(/^<p>/, '').replace(/<\/p>$/, '');
    bubble.appendChild(body);
  }
  transcriptHost().appendChild(root);
  scrollBottom();
  // Returned so a caller that drew this row optimistically can take it back if
  // the message turns out not to have been delivered (see sendPrompt).
  return root;
}

/* Estimated written tokens for a live message, used while streaming and as a
 * fallback when the provider never reports usage. */
export function estWriteTokens(L?: any) {
  if (!L) return 0;
  return Math.round((L.text.length + L.thinking.length) / 4);
}

/* Remember how long a message took so a later re-render (tool cards arriving,
 * a session re-read, a page reload) keeps the tokens/sec figure instead of
 * silently dropping it. Keyed by the message timestamp pi stores. */
export function rememberTiming(msg?: any, timing?: any) {
  const key = msg && (msg.timestamp != null ? `t${msg.timestamp}` : (msg.id ? `i${msg.id}` : null));
  if (key && timing) S.msgTiming.set(key, timing);
  return timing;
}

export function timingFor(msg?: any, timing?: any) {
  if (timing && (timing.elapsedSec || timing.prefillSec || timing.est)) {
    return rememberTiming(msg, timing);
  }
  const key = msg && (msg.timestamp != null ? `t${msg.timestamp}` : (msg.id ? `i${msg.id}` : null));
  if (key && S.msgTiming.has(key)) return S.msgTiming.get(key);
  return timing || null;
}

/* Messages read back from a session file have no live timings. The gap to the
 * previous message is the turn's duration, which is enough to show a rate - it
 * includes the prompt read, so the figure is a little conservative. */
export function noteHistoryTiming(msg?: any, prevTs?: any) {
  const key = msg && msg.timestamp != null ? `t${msg.timestamp}` : null;
  if (!key || S.msgTiming.has(key)) return;
  if (prevTs == null || msg.timestamp == null) return;
  const sec = (msg.timestamp - prevTs) / 1000;
  if (sec > 0.05 && sec < 3600) S.msgTiming.set(key, { elapsedSec: sec, prefillSec: null });
}

/* Why a turn stopped, when it stopped because something failed (issue #59).
 *
 * A failed turn arrives as an assistant message with stopReason "error", an
 * errorMessage holding the actual reason, and content: [] - nothing to render. The
 * transcript fell through to the literal text "(empty message)" and the reason was
 * only ever shown in a toast that goes away, so a reload lost it. The complaint was
 * exact: "'Provider network error' is the only thing I see in the webui, meanwhile
 * in pi agent I can see the exact reason for it."
 *
 * Across the sessions on this machine there are 548 of these, and the reasons are
 * specific and worth having: "Provider finish_reason: network_error",
 * '429: {"message":"Concurrent request limit exceeded..."}', "502 <html>...",
 * "504 <html>...", "Request timed out.", "400: {\"code\":400,\"message\":\"request
 * (65188 tokens) exceeds the available...\"}". pi's own terminal shows these; this
 * does now too, and pi writes errorMessage into the session file, so it survives a
 * reload rather than living in a toast.
 *
 * Folded when long: a provider can return a whole HTML error page, and one failure
 * should not fill the screen. The text is in a <pre> so it can be selected and
 * copied - it is usually the thing you paste into a search. */
/* A one-line headline for an error, which is not the same as its first line.
 *
 * The most common long failure here is an nginx error page, whose first line is
 * "502 <html>" - true, and useless. Its <title> says "502 Bad Gateway", which is
 * what a person needs. So a first line that is mostly markup is passed over in
 * favour of the title. */
export function errorHeadline(text?: any) {
  const title = /<title>([^<]{2,140})<\/title>/i.exec(text);
  const first = (text.split(/\r?\n/).find((l?: any) => l.trim()) || '').trim();
  const plain = first.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
  if (plain.length >= 12) return plain;
  if (title) return title[1].replace(/\s+/g, ' ').trim();
  return plain || text.slice(0, 80);
}

export function makeErrorBlock(msg?: any) {
  const text = String(msg.errorMessage || '').trim() || 'The turn failed without a reason from the provider.';
  const where = [msg.provider, msg.model].filter(Boolean).join(' · ');
  const d = el('details', 'msg-error');
  /* Folded when it is more than a line or two. A short reason is the whole point of
   * the block, so it is open; an HTML error page is not something to unfold the
   * transcript for, and its headline is on the summary either way. */
  const headline = errorHeadline(text);
  const lines = text.split(/\r?\n/).filter((l?: any) => l.trim()).length;
  d.open = text.length <= 240 && lines <= 3;
  const sum = el('summary');
  sum.appendChild(el('span', 'msg-error-head', 'stopped: ' + (headline.length > 110 ? headline.slice(0, 110) + '…' : headline)));
  if (where) sum.appendChild(el('span', 'msg-error-where', where));
  d.appendChild(sum);
  const body = el('pre', 'msg-error-body', text);
  body.title = 'click to select the whole reason';
  body.onclick = () => {
    // One click selects it all: the reason is short enough that picking part of it
    // out by dragging is more work than copying the lot.
    try {
      const r = document.createRange();
      r.selectNodeContents(body);
      const sel = window.getSelection();
      if (!sel) return;
      sel.removeAllRanges();
      sel.addRange(r);
    } catch { /* selection is a convenience */ }
  };
  d.appendChild(body);
  const tools = el('div', 'msg-error-tools');
  const copy = el('button', 'btn small', 'copy the reason');
  copy.onclick = (e?: any) => { e.preventDefault(); copyText(text, 'Copied the reason'); };
  tools.appendChild(copy);
  if (where) tools.appendChild(el('span', 'msg-error-where', where));
  d.appendChild(tools);
  return d;
}

/* Append the inline embeds for a turn's reference_file tool results. */
function appendReferenceResultsInto(box?: any, results?: any[]) {
  if (!box || !Array.isArray(results)) return;
  const seen = box._refIds || (box._refIds = new Set());
  const refsOut: any[] = [];
  const bodies: string[] = [];
  for (const r of results) {
    if (!r) continue;
    const id = r.toolCallId != null ? String(r.toolCallId) : '';
    if (id && seen.has(id)) continue;
    const raw = rawResultText(r.content !== undefined ? r.content : r.result);
    const { refs, body } = splitAttachmentRefs(raw);
    if (!refs.length && !body) continue;
    if (id) seen.add(id);
    for (const ref of refs) refsOut.push(ref);
    if (body) bodies.push(body);
  }
  appendReferenceNodes(box, refsOut);
  for (const body of bodies) {
    const d = el('div', 'md');
    d.innerHTML = renderMarkdown(body);
    box.appendChild(d);
  }
}

/* Collect reference_file results per turn and attach them to the final
 * assistant message of that turn. A turn starts at a user message (or the
 * beginning of the transcript) and runs until the next user message; every
 * reference emitted by that turn belongs under its last assistant response, not
 * as a free-standing row between tool calls. */
export function collectTurnReferenceResults(msgs?: any[]) {
  const map: Map<any, any[]> = new Map();
  const orphans: any[] = [];
  let refs: any[] = [];
  let lastAssistant: any = null;
  const flush = () => {
    if (refs.length) {
      if (lastAssistant) {
        const prev = map.get(lastAssistant) || [];
        map.set(lastAssistant, prev.concat(refs));
      } else {
        orphans.push(...refs);
      }
      refs = [];
    }
    lastAssistant = null;
  };
  for (const m of msgs || []) {
    if (!m) continue;
    if (m.role === 'user') { flush(); continue; }
    if (m.role === 'assistant') lastAssistant = m;
    else if (m.role === 'toolResult' && m.toolName === 'reference_file') refs.push(m);
  }
  flush();
  return { map, orphans };
}

/* Live reference_file results are held until the turn's final assistant message
 * is rendered, then attached beneath it. Deduped by tool call id so the
 * message_end and tool_execution_end forms of the same result produce one embed. */
export function notePendingReferenceResult(msg?: any) {
  if (!msg) return;
  if (!Array.isArray(S.pendingRefResults)) S.pendingRefResults = [];
  const id = msg.toolCallId != null ? String(msg.toolCallId) : '';
  if (id && S.pendingRefResults.some((r?: any) => String(r.toolCallId) === id)) return;
  S.pendingRefResults.push({
    toolName: 'reference_file',
    toolCallId: msg.toolCallId,
    content: msg.content !== undefined ? msg.content : msg.result,
    timestamp: msg.timestamp || Date.now(),
  });
}

export function clearPendingReferences() {
  S.pendingRefResults = [];
}

export function attachPendingReferences(row?: any) {
  const list: any[] = Array.isArray(S.pendingRefResults) ? S.pendingRefResults.slice() : [];
  if (!list.length) return false;
  let target = row;
  if (!target) {
    const rows = [...chat.querySelectorAll('.msg.assistant')] as any[];
    target = rows[rows.length - 1] || null;
  }
  const bubble = target && target.querySelector ? target.querySelector('.bubble') : null;
  if (!bubble) {
    // No assistant row to hang them under (e.g. a reference-only turn with no
    // rendered assistant shell): fall back to the old standalone row so nothing
    // disappears.
    S.pendingRefResults = [];
    for (const m of list) renderReferenceResult(m);
    return true;
  }
  let box = bubble.querySelector('.msg-turn-refs');
  if (!box) { box = el('div', 'msg-turn-refs'); bubble.appendChild(box); }
  appendReferenceResultsInto(box, list);
  S.pendingRefResults = [];
  return true;
}

/* The inline edit control belongs to a finished assistant row. Rows painted
 * during a live turn were rendered while S.isStreaming was true, so they had
 * no edit button; after agent_settled refreshes it on every row that lacked
 * one, instead of waiting for a session switch to rebuild the transcript. */
export function addAssistantEditButton(tools?: any, msg?: any, root?: any) {
  if (!tools || !msg) return;
  if ([...tools.querySelectorAll('button')].some((b?: any) => /^Edit this response in place/i.test(b.title || ''))) return;
  addToolButton(tools, 'edit', 'Edit this response in place (saves the edited agent message text without sending a prompt or re-running)',
    () => startAssistantEdit(msg, root));
}

export function refreshAssistantEditButtons() {
  if (S.isStreaming) return;
  document.querySelectorAll('#chat .msg.assistant').forEach((row?: any) => {
    const msg = row._msg;
    if (!msg || msg.role !== 'assistant') return;
    addAssistantEditButton(row.querySelector('.msg-tools'), msg, row);
  });
}

export function renderAssistantMessage(msg?: any, timing?: any, opts: any = {}) {
  timing = timingFor(msg, timing);
  const { root, tools, bubble } = makeMsgShell('assistant', timeStr(msg.timestamp));
  root._msg = msg;
  ensureTick();     // the newest messages take the animated avatars over from the old ones
  const textBlocks: any[] = [];
  let stats = usageStats(msg.usage, timing && timing.elapsedSec, timing && timing.prefillSec);
  if (!stats && timing && timing.est) stats = estStatsText(timing.est, timing.elapsedSec);
  if (stats) {
    const s = el('span', 'agent-stats', ` (${stats})`);
    s.title = (msg.usage
      ? 'token usage: input+cache read / output written'
      : 'estimated token usage - this provider did not report any') +
      (timing && timing.elapsedSec ? ` over ${Math.round(timing.elapsedSec)}s of streaming` : '');
    // Stats before the action buttons: "Pi · 04:30 PM (↑ 43.6K read · ↓ 523 write) [copy] [speak]"
    root.querySelector('.who').insertBefore(s, tools);
  }
  addCopyButton(tools, () => textBlocks.join('\n\n'));
  addSpeakButton(tools, () => stripMarkdown(textBlocks.join('\n\n')));
  /* Issue #5: an agent response can be corrected the way a user message can.
   *
   * Not drawn while the agent is running - forking the session from under a turn
   * that is still being written would replace history out from beneath it. The
   * click re-checks, because a row can outlive the state it was drawn in. */
  if (!S.isStreaming) addAssistantEditButton(tools, msg, root);

  /* Narration that exists only to introduce a tool call is hidden with the tool
   * calls themselves (issue #36).
   *
   * Issue #20: this used to drop text that preceded the first toolCall when the
   * tool cards were off, on the reasoning that pi emits narration ("let me check
   * that file") before most calls and a turn then read as a wall of it. That is
   * a real concern, but it meant the agent's words to the reader disappeared -
   * they were wiped from the live view the moment a call started and skipped
   * again on the final render. Text is now always rendered. If the wall of
   * narration becomes annoying again, the fix is a setting, not silence. */
  const blocks = msg.content || [];
  for (let bi = 0; bi < blocks.length; bi++) {
    const block = blocks[bi];
    if (block.type === 'text') {
      textBlocks.push(block.text);
      /* The same "[Attached …: name → path]" lines a person's upload produces, drawn
       * as the references they name. renderUserMessage has always done this; the
       * reference_file tool (issue #11) emits them from the agent's side, and
       * without this an agent's reference arrived as a path in prose. */
      const { refs, body } = splitAttachmentRefs(block.text);
      appendReferenceNodes(bubble, refs);
      if (body) {
        const d = el('div', 'md');
        d.innerHTML = renderMarkdown(body);
        bubble.appendChild(d);
      }
    } else if (block.type === 'thinking') {
      bubble.appendChild(makeThinking(block.thinking || ''));
    } else if (block.type === 'toolCall') {
      // reference_file is rendered from its result as a media embed, not a card.
      if (block.name === 'reference_file') continue;
      // A call can still be executing when its assistant message is finalised
      // (message_end arrives before the tool runs), and finalizeLive re-renders
      // the message from history here. Keep such a card running, timer and all,
      // instead of showing a finished-looking card for a command that is
      // literally still executing.
      const prev = S.toolCards.get(block.id);
      const wasRunning = !!(prev && prev._timer);
      /* A page that was reloaded mid-run rebuilds this card from the session
       * file, where the toolCall exists but its toolResult does not yet - pi
       * writes that when the tool ends. It used to be drawn as "done" with no
       * timer, so a long bash command looked finished for as long as it kept
       * running (issue #279). `openTools` carries those calls in from
       * refreshMessages; one in the last message while the agent is streaming
       * is running right now, and one whose run is over was interrupted. */
      const openAt = opts.openTools ? opts.openTools.get(block.id) : undefined;
      const pending = openAt !== undefined ? (opts.openLive ? 'running' : 'interrupted') : null;
      const card = makeToolCard(block.name, { toolCallId: block.id, state: wasRunning ? 'running' : (pending || 'done') });
      if (wasRunning) {
        clearInterval(prev._timer);
        card._start = prev._start;
        card._timeoutMs = prev._timeoutMs || 0;
        startCardTimer(card);
      }
      noteToolTimeout(card, block.arguments);
      if (!wasRunning && pending === 'running') startCardTimer(card, openAt);
      fillToolBody(card, block.arguments);
      bubble.appendChild(card.card);
      S.toolCards.set(block.id, card);
    }
  }
  /* The reason, in the transcript rather than in a toast (issue #59). Placed after
   * the blocks so a turn that produced some text before failing shows both, and
   * before the "(empty message)" fallback below, which is what a failed turn used
   * to display. */
  if (msg.errorMessage || msg.stopReason === 'error') bubble.appendChild(makeErrorBlock(msg));
  const referenced = Array.isArray(opts.refResults) ? opts.refResults : [];
  if (referenced.length) {
    const box = el('div', 'msg-turn-refs');
    appendReferenceResultsInto(box, referenced);
    if (box.childNodes.length) bubble.appendChild(box);
  }
  const onlyReferenceCall = blocks.length > 0 && blocks.every((b?: any) =>
    b && (b.type === 'toolCall' && b.name === 'reference_file' || b.type === 'text' && !String(b.text || '').trim()));
  /* The embed row comes from the tool result; an empty assistant shell for a
   * reference-only turn is not a message the reader should see. */
  if (onlyReferenceCall && !bubble.childNodes.length) return;
  if (!bubble.childNodes.length) bubble.appendChild(el('div', 'md', '(empty message)'));
  transcriptHost().appendChild(root);
  markHollowMessage(root);
  scrollBottom();
}

export function makeThinking(text?: any) {
  const d = el('details', 'thinking');
  d.open = SET.autoExpandThinking === true;
  d.appendChild(el('summary', null, 'thinking'));
  const body = el('div', 'th-body', text);
  d.appendChild(body);
  return d;
}

/* Three dots that bob in a wave. Used by the live message header and by the
 * "running" label on a tool card - the text itself deliberately stays still. */
export function makeDots(cls?: any) {
  const dots = el('span', cls || 'streaming-dots');
  for (let i = 0; i < 3; i++) dots.appendChild(el('span', 'dot', '.'));
  return dots;
}

/* Put a tool card back into its running state (the label is a bare "running"
 * with the animated dots after it, so only the dots move). */
export function setCardRunning(card?: any) {
  if (!card) return;
  const label = card.stateEl.querySelector('.tool-state-label');
  if (label) label.textContent = 'running';
  else card.stateEl.textContent = 'running';
  if (!card.stateEl.querySelector('.streaming-dots')) card.stateEl.appendChild(makeDots());
  card.stateEl.className = 'tool-state running';
}

export function makeToolCard(name?: any, opts: any = {}) {
  const card = el('div', `tool-card${name === 'bash' ? ' bash-card' : ''}`);
  const head = el('div', 'tool-head');
  // Never leave the header with an empty name: a card with nothing in its title
  // reads as broken, whatever its body says.
  head.appendChild(el('span', 'tool-name', name ? `${name}` : 'tool'));
  const state = opts.state || 'running';
  // finished cards keep their colour too: the rebuilt-from-history cards used to
  // come back with no state class at all, so a done call lost its green label.
  // An interrupted call is red like an error: the command never finished, and
  // saying "done" about it is worse than saying nothing (issue #279).
  const stateCls = state === 'running' ? ' running'
    : state === 'done' ? ' done'
      : (state === 'error' || state === 'interrupted') ? ' error' : '';
  const stateEl = el('span', `tool-state${stateCls}`);
  stateEl.appendChild(el('span', 'tool-state-label', state));
  if (state === 'running') stateEl.appendChild(makeDots());
  head.appendChild(stateEl);
  const timerEl = el('span', 'tool-timer hidden');
  head.appendChild(timerEl);
  const body = el('div', 'tool-body hidden');
  /* A click is the reader's own decision about this card and outranks the
   * auto-expand default, so it is recorded here and honoured by
   * syncToolBodyOpen() when later content arrives.
   *
   * What gets recorded is the state they chose, not merely that they clicked.
   * A flag that only says "this card has been touched" cannot express "close it",
   * so the first click could not close an open card - it re-asserted "open" and
   * the card never moved. Reading the current state first is what makes the click
   * a toggle again. */
  head.onclick = () => { body._manualOpen = body.classList.contains('hidden'); syncToolBodyOpen(body); };
  card.append(head, body);
  const cardObj: Record<string, any> = { card, head, body, stateEl, timerEl, _timer: null, _start: 0, _running: false, _timeoutMs: 0, _bodySticky: true };
  /* While the arguments stream in, the body follows the newest line. If the
   * reader scrolls up to look at an earlier part, that must not be yanked back
   * down by the next delta (issue #67). */
  body.addEventListener('scroll', () => {
    cardObj._bodySticky = body.scrollHeight - body.scrollTop - body.clientHeight < 24;
  });
  return cardObj;
}

/* pi's bash tool takes `timeout` in seconds; remember it so the card can count
 * down instead of just counting up. */
export function noteToolTimeout(card?: any, args?: any) {
  if (!card || !args || typeof args !== 'object') return;
  const t = args.timeoutSeconds != null ? args.timeoutSeconds
    : (args.timeout_ms != null ? Number(args.timeout_ms) / 1000
      : (args.timeoutMs != null ? Number(args.timeoutMs) / 1000 : args.timeout));
  const secs = Number(t);
  if (Number.isFinite(secs) && secs > 0) card._timeoutMs = secs * 1000;
}

/* Edit-style tool calls (old text -> new text) render as a color diff. */
export function editArgsPairs(args?: any) {
  if (!args || typeof args !== 'object') return [];
  const lower: Record<string, any> = {};
  for (const k of Object.keys(args)) lower[k.toLowerCase()] = args[k];
  const out: any[] = [];
  if (Array.isArray(lower.edits)) {
    for (const e of lower.edits) {
      if (!e || typeof e !== 'object') continue;
      const o = e.oldText ?? e.old ?? e.oldStr ?? e.old_string;
      const n = e.newText ?? e.new ?? e.newStr ?? e.new_string;
      if (typeof o === 'string' || typeof n === 'string') out.push([o ?? '', n ?? '']);
    }
    return out;
  }
  let oldV = null, newV = null;
  for (const k of ['oldstr', 'oldtext', 'old_string', 'search', 'find']) {
    if (k in lower && typeof lower[k] === 'string') { oldV = lower[k]; break; }
  }
  for (const k of ['newstr', 'newtext', 'new_string', 'replace']) {
    if (k in lower && typeof lower[k] === 'string') { newV = lower[k]; break; }
  }
  if (oldV != null || newV != null) out.push([oldV ?? '', newV ?? '']);
  return out;
}


export function lineDiff(a?: any, b?: any) {
  const A = (a || '').split('\n');
  const B = (b || '').split('\n');
  const N = A.length, M = B.length;
  if (N * M > 400000) {
    return [...A.map((s?: any) => ({ t: 'del', s })), ...B.map((s?: any) => ({ t: 'add', s }))];
  }
  const dp = Array.from({ length: N + 1 }, () => new Uint32Array(M + 1));
  for (let i = N - 1; i >= 0; i--) {
    for (let j = M - 1; j >= 0; j--) {
      dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const out: any[] = [];
  let i = 0, j = 0;
  while (i < N && j < M) {
    if (A[i] === B[j]) { out.push({ t: 'same', s: A[i] }); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { out.push({ t: 'del', s: A[i++] }); }
    else { out.push({ t: 'add', s: B[j++] }); }
  }
  while (i < N) out.push({ t: 'del', s: A[i++] });
  while (j < M) out.push({ t: 'add', s: B[j++] });
  return out;
}

/* Fill a tool card body: diff for edits, pretty JSON otherwise. Diff bodies
 * are shown automatically since the diff is the interesting part. */
export function fillToolBody(card?: any, args?: any) {
  const filePath = args && typeof args === 'object'
    ? (args.path || args.file || args.file_path || args.filePath || '') : '';
  const lowerArgs: Record<string, any> = {};
  if (args && typeof args === 'object') for (const k of Object.keys(args)) lowerArgs[k.toLowerCase()] = args[k];
  const pairs = editArgsPairs(args);
  if (pairs.length) {
    card.body.innerHTML = '';
    // Marked so the result step knows a real diff is showing and leaves it
    // alone. A `.diffbox` alone cannot say that: the branch below makes one too,
    // for the arguments, and testing for the class meant a card still holding
    // its arguments never received its result (see the guards in
    // renderToolResult and tool_execution_end).
    card.body.dataset.kind = 'diff';
    const box = el('div', 'diffbox');
    let adds = 0, dels = 0;
    const header = (label?: any, a?: any, d?: any) => {
      const h = el('div', 'diff-file');
      h.appendChild(el('span', null, label));
      const cnt = el('span', 'diff-count');
      const plus = el('span', 'c-add', `+${a}`);
      const minus = el('span', 'c-del', ` −${d}`);
      cnt.append(plus, minus);
      h.appendChild(cnt);
      box.appendChild(h);
    };
    pairs.forEach(([o, nn]: any, idx?: any) => {
      const lines = lineDiff(o, nn);
      const a = lines.filter((l?: any) => l.t === 'add').length;
      const d = lines.filter((l?: any) => l.t === 'del').length;
      adds += a; dels += d;
      header(idx === 0 ? redactText(filePath) : '…', a, d);
      for (const { t, s } of lines) {
        // A diff of a config or a source file can carry the name in a path or an
        // author line, so the added and removed lines are redacted like any other
        // output rather than treated as data.
        box.appendChild(el('div', `dl ${t}`, redactText(s)));
      }
    });
    if (pairs.length > 1) header('total', adds, dels);
    card.body.appendChild(box);
    syncToolBodyOpen(card.body);
  } else if (args !== undefined) {
    card.body.innerHTML = '';
    card.body.dataset.kind = 'args';
    const box = el('div', 'diffbox');
    if (filePath) box.appendChild(el('div', 'diff-file', redactText(filePath)));
    const pre = el('div', 'dl');
    // Tool arguments are written by the agent and are the one part of a card that
    // is guaranteed to be read aloud by anything that renders them, so they go
    // through the same pass as the results do.
    pre.textContent = redactText(typeof lowerArgs.content === 'string'
      ? lowerArgs.content
      : JSON.stringify(args, null, 2));
    box.appendChild(pre);
    card.body.appendChild(box);
    syncToolBodyOpen(card.body);
  }
}

function rawResultText(content?: any): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.filter((b?: any) => b && b.type === 'text').map((b?: any) => b.text || '').join('\n');
  if (content && typeof content === 'object') {
    if (Array.isArray(content.content)) return rawResultText(content.content);
    for (const k of ['output', 'text', 'stdout', 'result', 'message']) {
      if (typeof content[k] === 'string') return content[k];
    }
    try { return JSON.stringify(content, null, 2); } catch { return String(content); }
  }
  return content == null ? '' : String(content);
}

/* Render a reference_file result as a real transcript embed row (issue #11). */
export function renderReferenceResult(msg?: any): boolean {
  const raw = rawResultText(msg && msg.content !== undefined ? msg.content : msg && msg.result);
  const { refs, body } = splitAttachmentRefs(raw);
  if (!refs.length) return false;
  const host = transcriptHost();
  const id = msg && msg.toolCallId != null ? String(msg.toolCallId) : '';
  if (id && [...host.querySelectorAll('.msg[data-ref-tool]')].some((n?: any) => n.dataset.refTool === id)) return true;
  const ts = msg && msg.timestamp ? msg.timestamp : Date.now();
  const { root, bubble } = makeMsgShell('assistant', timeStr(ts));
  if (id) root.dataset.refTool = id;
  appendReferenceNodes(bubble, refs);
  if (body) { const d = el('div', 'md'); d.innerHTML = renderMarkdown(body); bubble.appendChild(d); }
  host.appendChild(root);
  scrollBottom();
  return true;
}

export function renderToolResult(msg?: any) {
  /* A reference_file tool call is not a tool card the reader wants to read: the
   * referenced media is the output. Draw it as a normal transcript embed row
   * (issue #11 follow-up). */
  /* reference_file results are collected per turn and drawn under that turn's
   * final assistant message (collectTurnReferenceResults / pending references);
   * they are never a standalone transcript row of their own. */
  if (msg && msg.toolName === 'reference_file') return;
  const card = S.toolCards.get(msg.toolCallId);
  // A result with no text or picture must not erase the arguments that are
  // already on the card: a bash command that printed nothing would lose the
  // command itself and leave a tall empty body. Issue #290 follow-up.
  const resultText = toolResultText(msg).trim();
  const resultImages = Array.isArray(msg.content) && msg.content.some((b?: any) => b && b.type === 'image');
  if (card) {
    // keep a rendered edit diff — the result line adds nothing to it
    if (card.body.dataset.kind !== 'diff' && (resultText || resultImages)) fillToolResultBody(card.body, msg);
    stopCardTimer(card, msg.isError ? 'error' : 'done');
    card.stateEl.className = `tool-state ${msg.isError ? 'error' : 'done'}`;
    /* Was `if (empty) add('hidden')` - one direction only, so a card with content
     * stayed open whatever the setting said. The helper decides both ways. */
    syncToolBodyOpen(card.body);
  } else {
    const { root, bubble } = makeMsgShell('tool', `${msg.toolName || 'tool'} result · ${timeStr(msg.timestamp)}`);
    const c = makeToolCard(msg.toolName || 'tool', { state: msg.isError ? 'error' : 'done' });
    c.stateEl.className = `tool-state ${msg.isError ? 'error' : 'done'}`;
    if (resultText || resultImages) fillToolResultBody(c.body, msg);
    syncToolBodyOpen(c.body);
    bubble.appendChild(c.card);
    root.querySelector('.who').remove();
    transcriptHost().appendChild(root);
    scrollBottom();
  }
}

/* A picture a tool returned - the agent reading an image puts the whole thing in
 * the session file as a base64 block. It used to be flattened to the text
 * "[image image/png]", which meant the only trace that a picture had been looked
 * at was a placeholder and the picture itself was unreachable from the chat.
 * It is kept here instead, behind a small eye, and clicking it opens it full
 * size (click off it, or Esc, to close - the same viewer a message image uses). */
export const EYE_SVG = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>';

/* Where a picture's bytes are.
 *
 * Two forms reach the chat. A message that is on screen right now comes from
 * pi over RPC, with the picture inline as base64. A message reloaded from the
 * session file comes from /api/session-messages, which *names* the pictures
 * instead of carrying them - the bytes are fetched from the bridge only for the
 * ones actually near the viewport (lazySrc puts the src on within 1200px and
 * takes it off again past 3000px), so opening a session no longer downloads
 * every picture that was ever pasted into it.
 *
 * Both are just a URL as far as the renderer is concerned: an <img src> does not
 * care whether it is a data: URL or an http one, which is the whole reason this
 * could be done without touching the message renderer. */
export function imageDataUrl(block?: any) {
  if (!block) return null;
  if (block.src) {
    const src = String(block.src);
    // A named picture is served by *a* bridge. While this page is looking at
    // another machine, fetching that path locally returns this machine's 404
    // (or, worse, a different picture with the same id). Route bridge-local
    // image paths through the same proxy as every other API call; data: and
    // external URLs already carry their own origin and are left alone.
    return src.startsWith('/api/') ? api(src) : src;
  }
  if (!block.data) return null;                     // nothing to show
  if (/^data:/i.test(String(block.data))) return String(block.data);
  return `data:${block.mimeType || 'image/png'};base64,${block.data}`;
}

export function imageChip(block?: any) {
  const src = imageDataUrl(block);
  if (!src) return null;
  const kb = block.bytes || Math.max(1, Math.round(String(block.data || '').length * 0.75 / 1024));
  const btn = el('button', 'img-chip');
  btn.type = 'button';
  btn.title = `image · ${block.mimeType || 'unknown type'} · ${kb} KB — click to view it full size`;
  btn.setAttribute('aria-label', 'view this image full size');
  const thumb = el('img', 'img-chip-thumb');
  thumb.alt = '';
  lazySrc(thumb, src);
  const eye = el('span', 'img-chip-eye');
  eye.innerHTML = EYE_SVG;
  btn.append(thumb, eye);
  btn.onclick = (e?: any) => { e.stopPropagation(); zoomImage(src); };
  return btn;
}

/* Fill a tool-result body from a content value: text as text, images as the
 * previews above, in the order they came. */
export function fillToolResultBody(box?: any, msg?: any) {
  const c = msg && msg.content !== undefined ? msg.content : undefined;
  box.innerHTML = '';
  // The body holds a result now, not arguments and not a diff, so anything that
  // asks what is in here gets the right answer.
  if (box.dataset) box.dataset.kind = 'result';
  /* Every write in this function goes through redactText(). toolResultText() is
   * redacted too, but it is only used to decide whether there is content at all -
   * the DOM is written here, and redacting the string that measures the body does
   * nothing for the string that reaches the screen. (issue #8) */
  if (c == null) return;
  if (typeof c === 'string') { box.textContent = redactText(c); return; }
  if (!Array.isArray(c)) {
    // Unwrap the shapes a result actually arrives in before giving up and
    // printing JSON - see toolResultText. Issue #7: a bash result rendered as
    // `{ "content": [] }` instead of the command's output.
    if (c && typeof c === 'object') {
      if (Array.isArray(c.content)) { fillToolResultBody(box, { content: c.content }); return; }
      for (const k of ['output', 'text', 'stdout', 'result', 'message']) {
        if (typeof c[k] === 'string') { box.textContent = redactText(c[k]); return; }
      }
    }
    try { box.textContent = redactText(JSON.stringify(c, null, 2)); } catch { box.textContent = redactText(String(c)); }
    return;
  }
  let wrote = false;
  /* The body is white-space: pre-wrap, so a block's own trailing newline already
   * breaks the line. Adding a <br> on top of that produced a blank line between
   * every pair of blocks - visible on any result that arrives as several text
   * blocks (a codemode call answers with its "Script completed / Wall time /
   * Output:" header and then the output). Only add the break when the last
   * thing written did not end on one. */
  const endsWithBreak = () => {
    const last = box.lastChild;
    if (!last) return false;
    const text = last.nodeType === 3 ? last.nodeValue : (last.textContent || '');
    return String(text).endsWith('\n');
  };
  const sep = () => {
    if (!wrote) { wrote = true; return; }
    if (endsWithBreak()) return;
    box.appendChild(el('br'));
  };
  const writeText = (text?: any) => {
    const raw = String(text == null ? '' : text);
    if (!raw) return;
    /* HREFs need the unredacted path, while everything shown must be redacted
     * (issues #8 and #11). Split markers from the raw text, but keep
     * indentation/blank lines untouched when there is no marker. */
    const { refs, body } = splitAttachmentRefs(raw);
    if (!refs.length) {
      const s = redactText(raw);
      sep();
      box.appendChild(document.createTextNode(s.endsWith('\n') ? s.slice(0, -1) : s));
      return;
    }
    if (refs.length) { sep(); appendReferenceNodes(box, refs); wrote = true; }
    if (body) {
      const s = redactText(body);
      sep();
      box.appendChild(document.createTextNode(s.endsWith('\n') ? s.slice(0, -1) : s));
    }
  };
  for (const b of c) {
    if (b && b.type === 'image') {
      const chip = imageChip(b);
      if (chip) { sep(); box.appendChild(chip); }
      continue;
    }
    if (b && b.type === 'text') { sep(); writeText(b.text); continue; }
    sep(); writeText(JSON.stringify(b));
  }
}

/* The text of a tool result, whatever shape it arrived in.
 *
 * A result is not always a string or an array of blocks. pi's bash tool answers
 * with an object ({output, exitCode, …}), and a wrapper may carry one under
 * `content`. Falling through to JSON.stringify put a literal
 *
 *     { "content": [] }
 *
 * in the card where the command's output should be - which is what "some bash
 * commands are only displayed as (image)" was (issue #7). The same unwrapping
 * applies to a partial result while a tool is still running. */
export function toolResultText(msg?: any) {
  /* Streamer mode (issue #8). Tool output is where a home directory shows up
   * most - pwd, ls, git, a stack trace - and every surface that shows a result
   * gets its text from here, so redacting at the extraction points covers the
   * live view, the final card and the rebuilt-from-history card in one place. */
  const c = msg && msg.content;
  if (c == null) return '';
  if (typeof c === 'string') return redactText(c);
  if (Array.isArray(c)) {
    return c.map((b?: any) => {
      if (!b || typeof b !== 'object') return String(b === undefined || b === null ? '' : b);
      if (b.type === 'text') return redactText(b.text);
      if (b.type === 'image') return `[image ${b.mimeType || ''}]`;
      return JSON.stringify(b);
    }).join('\n');
  }
  if (typeof c === 'object') {
    if (Array.isArray(c.content)) return toolResultText({ content: c.content });
    for (const k of ['output', 'text', 'stdout', 'result', 'message']) {
      if (typeof c[k] === 'string') return redactText(c[k]);
    }
  }
  try { return JSON.stringify(c, null, 2); } catch { return String(c); }
}

/* Console/shell output renders as a plain "system" text box. */
export function renderBashExecution(msg?: any) {
  const { root, bubble } = makeMsgShell('system', `system · ${timeStr(msg.timestamp)}`);
  root.querySelector('.who').remove();
  /* The command and its output are the two most likely places for the reader's
   * name to appear in a transcript - a path, a git author line, a prompt that
   * quotes it back. Redacting the whole line covers both in one place. */
  bubble.textContent = redactText(`$ ${msg.command}\n${msg.output || '(no output)'}`);
  transcriptHost().appendChild(root);
  scrollBottom();
}

/* The compaction summary message (role: "compactionSummary") marks where the old
 * history was compressed into a summary.
 *
 * It is deliberately NOT rendered inline where it sits in the session order:
 * pi rebuilds the context as [compaction summary, kept entries…], so the marker
 * lands at the very TOP of the transcript — hundreds of messages above the
 * viewport. The user saw the live "compacting…" block appear, then vanish, with
 * nothing at the bottom to show for it.
 *
 * Instead the newest compaction is pinned to the END of the chat (right where
 * the live block was), so it is always visible and its summary expandable.
 * Older compactions still render inline so scrolling back stays accurate. */
export function renderCompactionSummary(msg?: any, extra?: any) {
  transcriptHost().appendChild(buildCompactionSummary(msg, extra));
}

/* Build the "conversation compacted" marker WITHOUT inserting it, so callers can
 * put it exactly where the compaction happened. */
export function buildCompactionSummary(msg?: any, extra?: any) {
  const root = el('div', 'msg compaction');
  const who = el('div', 'who');
  /* A compaction pi finished without a summary - it can answer a manual
   * /compact that way when there was nothing to cut. This used to delete the
   * live block and draw nothing, so the compaction appeared to vanish while the
   * context (correctly) stayed the same (issue #137). */
  if (msg && msg.noop) {
    const why = extra && extra.reason ? ` · ${extra.reason}` : '';
    who.textContent = `compaction finished${why} · pi reported no summary (the context was left as it was)`;
    root.appendChild(who);
    return root;
  }
  const before = msg.tokensBefore != null ? `${formatTok(msg.tokensBefore)} tok` : 'context';
  const after = extra && extra.estimatedTokensAfter != null
    ? ` → ${formatTok(extra.estimatedTokensAfter)} tok` : '';
  /* The reason was drawn only by renderCompactionBlock(), the live marker, so
   * even a rebuild in the same page session dropped "· manual" - not just a
   * reload. That is half of issue #47. */
  const reason = extra && extra.reason ? ` · ${extra.reason}` : '';
  who.textContent = `conversation compacted · ${before}${after}${reason}`;
  if (extra && extra.count > 1) {
    const badge = el('span', 'compaction-count', `${extra.count}✕`);
    badge.title = `${extra.count} compactions in this session`;
    who.appendChild(badge);
  }
  const detail = el('details', 'compaction-detail');
  detail.appendChild(el('summary', null, 'show compacted summary'));
  const body = el('div', 'md compaction-body');
  body.innerHTML = renderMarkdown(msg.summary || '');
  detail.appendChild(body);
  root.append(who, detail);
  return root;
}

/* Transcript images are inline data: URLs, and a long session with a few dozen
 * of them used to keep every one of them decoded for the life of the page -
 * hundreds of megabytes. The source waits in a data attribute and the element
 * only gets it while it is near the viewport; far away the bitmap is dropped
 * again, so scrolling back and forth reloads instead of hoarding. */
export let mediaNear: any = null;
export let mediaFar: any = null;
/* Images and videos are registered with both viewport observers. Removing a
 * transcript node used to leave it observed for the life of the page, so every
 * session switch added another set of detached nodes (with their data URLs) to
 * the observers' target lists. */
export function unobserveMedia(root?: any) {
  if (!root || !root.querySelectorAll) return;
  for (const n of root.querySelectorAll('img, video')) {
    try { if (mediaNear) mediaNear.unobserve(n); } catch { /* gone */ }
    try { if (mediaFar) mediaFar.unobserve(n); } catch { /* gone */ }
  }
}

export function lazySrc(node?: any, src?: any) {
  if (!node || !src) return node;
  node.dataset.src = src;
  node.decoding = 'async';
  node.setAttribute('loading', 'lazy');
  if (!mediaNear) {
    mediaNear = new IntersectionObserver((entries?: any) => {
      for (const e of entries) {
        const n = e.target;
        const want = n.dataset.src;
        if (!e.isIntersecting || !want) continue;
        if (n.getAttribute('src') !== want) n.setAttribute('src', want);
      }
    }, { rootMargin: '1200px 0px' });
    mediaFar = new IntersectionObserver((entries?: any) => {
      for (const e of entries) {
        const n = e.target;
        if (e.isIntersecting) continue;
        if (n.tagName === 'VIDEO') { try { n.pause(); } catch { } }
        n.removeAttribute('src');
        if (n.tagName === 'VIDEO') { try { n.load(); } catch { } }
      }
    }, { rootMargin: '3000px 0px' });
  }
  mediaNear.observe(node);
  mediaFar.observe(node);
  return node;
}

/* Live "compacting…" marker, shown the moment compaction_start arrives so the
 * user sees compaction happen in real time (with an elapsed timer). Replaced
 * by renderCompactionBlock() when compaction_end arrives. */
export function renderCompactionLive(since?: any) {
  const root = el('div', 'msg compaction compacting');
  const who = el('div', 'who');
  const spin = el('span', 'compaction-spin');
  who.appendChild(spin);
  who.appendChild(document.createTextNode(' compacting conversation… '));
  const timer = el('span', 'tool-timer');
  who.appendChild(timer);
  root.appendChild(who);
  transcriptHost().appendChild(root);
  // `since` is the bridge's start time when the block is restored after a reload,
  // so the elapsed time continues instead of starting from zero again.
  let start = Number(since) || Date.now();
  const tick = () => { timer.textContent = fmtElapsed(Date.now() - start); };
  const t = setInterval(tick, 500);
  tick();
  if (S.stickToBottom) scrollBottom();
  return { root, t, setSince: (s2?: any) => { if (Number(s2)) { start = Number(s2); tick(); } } };
}
export function removeCompactionLive() {
  if (S.compactionLive) {
    clearInterval(S.compactionLive.t);
    S.compactionLive.root.remove();
    S.compactionLive = null;
  }
}

/* Live compaction marker, rendered the moment compaction_end arrives so the
 * event is visible immediately (the session history only contains the marker
 * after the next full re-render, which happens on agent_settled). */
/* The marker for a compaction that ended without a summary (issue #137). */
export function renderCompactionNoop(reason?: any) {
  removeCompactionLive();
  for (const old of chat.querySelectorAll('.msg.compaction.pinned')) old.remove();
  const root = buildCompactionSummary({ noop: true }, { reason });
  root.classList.add('pinned');
  /* transcriptHost() can be a detached fragment (a rebuild in progress, or a
   * read-only view); this marker belongs on screen, so fall back to the chat
   * itself when the host is not connected. */
  const host = transcriptHost();
  (host && host.isConnected === false ? chat : host).appendChild(root);
  if (S.stickToBottom) scrollBottom();
}

export function renderCompactionBlock(result?: any, reason?: any) {
  removeCompactionLive();
  for (const old of chat.querySelectorAll('.msg.compaction.pinned')) old.remove();
  const root = buildCompactionSummary(result, { reason, estimatedTokensAfter: result.estimatedTokensAfter });
  root.classList.add('pinned');
  transcriptHost().appendChild(root);
  if (S.stickToBottom) scrollBottom();
}

// Read a session transcript from the bridge (messages + the compaction
// entries, which are not messages and so are absent from get_messages).
/* ── the compaction facts pi does not persist ─────────────────────────
 *
 * The session file's `compaction` entry, and the compactionSummary message pi
 * builds from it, carry the summary, an id, a timestamp and tokensBefore. The
 * post-compaction size and the reason are computed by pi at the moment it
 * compacts, emitted on the compaction_end event, and never written down - so a
 * marker read back from the file could only ever say "conversation compacted ·
 * 833.3K tok", while the same marker when it happened said "... · 833.3K tok →
 * 24.4K tok · manual". That is issue #47, and it is why the type appears to be
 * "lost" on reload rather than mis-set.
 *
 * Both facts are a number and a short word, so they are kept here. The key is a
 * hash of the summary: it is the one field that survives into the file and is
 * unique per compaction. The summary text itself is NOT stored - it is already
 * on disk, it runs to tens of kilobytes, and localStorage is small and shared
 * with the drafts. */
export const COMPACT_FACT_MAX = 60;

export function summaryHash(s?: any) {
  const str = String(s || '');
  let h = 5381;
  for (let i = 0; i < str.length; i++) h = ((h * 33) ^ str.charCodeAt(i)) >>> 0;
  return `${h.toString(36)}.${str.length.toString(36)}`;
}

export function compactionFactKey(sessionPath?: any) {
  return `piwebui-compact:${instanceKey()}:${String(sessionPath || 'none').slice(-120)}`;
}

/* Newest first wins, so an old record for the same summary cannot overwrite a
 * newer one. */
export function loadCompactionFacts(sessionPath?: any) {
  const out: Map<any, any> = new Map();
  let rows: any;
  try { rows = JSON.parse(localStorage.getItem(compactionFactKey(sessionPath)) || '[]'); }
  catch { return out; }
  if (!Array.isArray(rows)) return out;
  for (const r of rows) {
    if (!r || typeof r.h !== 'string') continue;
    if (!out.has(r.h)) out.set(r.h, r);
  }
  return out;
}

export function saveCompactionFact(sessionPath?: any, mark?: any) {
  if (!mark || !mark.summary) return;
  const key = compactionFactKey(sessionPath);
  let rows: any;
  try { rows = JSON.parse(localStorage.getItem(key) || '[]'); } catch { rows = []; }
  if (!Array.isArray(rows)) rows = [];
  const h = summaryHash(mark.summary);
  rows = rows.filter((r?: any) => r && r.h !== h);
  rows.unshift({
    h,
    a: mark.estimatedTokensAfter != null ? mark.estimatedTokensAfter : null,
    r: mark.reason || null,
    t: mark.at || Date.now(),
  });
  try { localStorage.setItem(key, JSON.stringify(rows.slice(0, COMPACT_FACT_MAX))); }
  catch { /* quota or private mode: a nicety, not state */ }
}

/* A compaction mark belongs to one session. */
export function markSessionPath() { return (S.state && S.state.sessionFile) || ''; }
export function markBelongsTo(k?: any, sessionPath?: any) {
  const a = (k && k.session) || '';
  const b = sessionPath || '';
  // An unsaved new session has no path on either side; keep them together
  // rather than losing the marker, and let the summary dedupe handle the rest.
  if (!a || !b) return !a && !b;
  return sameSessionPath(a, b, S.sessionsList || []);
}

/* pi writes timestamps as ISO strings; every comparison below is numeric, and
 * Number("2026-09-20T...") is NaN - which is why every compaction marker landed
 * at the top of the transcript instead of where it happened. */
export function tsMs(v?: any) {
  if (v == null) return 0;
  const n = typeof v === 'number' ? v : Date.parse(v);
  return Number.isFinite(n) ? n : 0;
}

/* How many messages are built before the transcript render hands the page back
 * for a frame. Small enough that a click is answered quickly, large enough that
 * the yields themselves are not the cost. */
export const RENDER_CHUNK = 40;

/* How many of the newest messages are rendered before anything else happens.
 *
 * Measured on the longest real session here - 5441 messages, 21 MB: reading the
 * file costs 214 ms and parsing the JSON another 242 ms, so neither is the
 * problem. Building the DOM is: 155 ms for the newest 200, and 62 seconds for
 * the remaining 5241 - about 12 ms a message, because a real message is markdown
 * plus a thinking block plus tool cards rather than a line of text. No amount of
 * chunking improves that arithmetic; the only thing that helps is not doing it
 * first.
 *
 * So the newest slice goes in immediately - the conversation is readable in about
 * a fifth of a second - and the rest is built above it in the background with
 * the view held, so nothing the reader is looking at moves. Nothing is dropped,
 * nothing is fetched twice, and the whole history is in place by the time anyone
 * scrolls to it. Under this count there is nothing to gain, so it renders in one
 * pass as before. */
export const RENDER_NEWEST_FIRST = 250;

/* How many messages go into one batch of the *background* history fill.
 *
 * Smaller than RENDER_CHUNK on purpose. A batch is one uninterrupted block of
 * work, and a real message costs about 12 ms to build, so forty of them is half
 * a second of blocked main thread arriving repeatedly in the seconds after a
 * session opens - a stutter, every batch, while the person is trying to read.
 * Twelve is roughly 150 ms, which is short enough to stay under the threshold
 * where a frame is dropped, and it still fills the history in a couple of
 * seconds. The first pass, which is what the reader is waiting for, keeps the
 * larger chunk so the newest messages land quickly. */
export const RENDER_BATCH = 12;

/* Give the browser one frame back. `scheduler.yield()` exists in Chromium and
 * hands the main thread over at a point of the *browser's* choosing (a real
 * priority split, so input wins), which is exactly what a long render wants;
 * everywhere else a frame via rAF is the next best thing. */
export function yieldToPage() {
  if (typeof scheduler !== 'undefined' && typeof scheduler.yield === 'function') {
    return scheduler.yield();
  }
  return new Promise((resolve?: any) => requestAnimationFrame(() => resolve()));
}

export async function fetchSession(sessionPath?: any, signal?: any) : Promise<any> {
  const r: any = await fetch(api(`/api/session-messages?path=${encodeURIComponent(sessionPath)}`), signal ? { signal } : undefined);
  const d: any = await r.json();
  if (!r.ok) throw new Error(d.error || `failed (${r.status})`);
  return {
    messages: d.messages || [],
    compactions: (d.compactions || []).map((c?: any) => ({
      ...c,
      at: tsMs(c.timestamp),
    })),
  };
}

/* Tool calls the session file has no result for, in its newest assistant message.
 *
 * pi writes an assistant message (toolCall blocks included) as soon as the model
 * has finished writing the call; the toolResult only arrives when the tool ends.
 * So while a command runs, the file has that assistant message and no result for
 * the call. A transcript rebuilt from the file - a reload, a reconnect - used to
 * draw every one of those calls as "done" and without a timer, so a long bash
 * command looked finished for as long as it kept running (issue #279).
 *
 * The newest assistant message is the one that can still be running, even when
 * it is not the literal last line: an assistant message can contain several tool
 * calls, and the results arrive one at a time, so a reload between the first and
 * second result leaves a toolResult as the last message while another call is
 * still executing. A newer assistant message ends that run; unresolved calls
 * before it belong to a run that died before the tool did, and are labelled
 * interrupted instead of running forever.
 *
 * Returns Map(toolCallId -> the message's timestamp), or null.
 */
export function openToolCalls(msgs?: any) {
  if (!Array.isArray(msgs) || !msgs.length) return null;
  let last: any = null;
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (m && m.role === 'assistant') { last = m; break; }
  }
  if (!last || !Array.isArray(last.content)) return null;
  const results: Set<any> = new Set();
  for (const m of msgs) {
    if (m && m.role === 'toolResult' && m.toolCallId) results.add(m.toolCallId);
  }
  const open: Map<any, any> = new Map();
  for (const block of last.content) {
    if (block && block.type === 'toolCall' && block.id && !results.has(block.id)) {
      open.set(block.id, Number(last.timestamp) || 0);
    }
  }
  return open.size ? open : null;
}

/* One message, whichever view is drawing it. `prevTs` lets a history render
 * derive a turn's duration; `facts` is the per-session store of compaction
 * facts (see loadCompactionFacts). */
export function renderMessageRow(m?: any, opts: any = {}) {
  if (m.role === 'user') renderUserMessage(m);
  else if (m.role === 'assistant') {
    noteHistoryTiming(m, opts.prevTs);
    renderAssistantMessage(m, undefined, opts);
  } else if (m.role === 'toolResult') renderToolResult(m);
  else if (m.role === 'bashExecution') renderBashExecution(m);
  else if (m.role === 'compactionSummary') {
    const f = m.summary && opts.facts ? opts.facts.get(summaryHash(m.summary)) : null;
    renderCompactionSummary(m, f ? { estimatedTokensAfter: f.a, reason: f.r } : undefined);
  }
}

export async function refreshMessages(prefetched?: any) : Promise<any> {
  /* Which load owns the transcript. Every load takes a number; a load that is
   * superseded stops at its next yield instead of carrying on and writing over
   * the newer one.
   *
   * Without this, switching sessions quickly was not just slow, it was wrong:
   * the two renders interleaved at their yield points and fought over the same
   * chat element, so the session you asked for lost the race against the one you
   * were leaving, and you had to wait for the old one to finish before the new
   * one could start. */
  const gen = ++S.historyGen;
  const mine = () => gen === S.historyGen;
  // and the request itself is cancelled, so a session you switched away from
  // stops pulling bytes rather than finishing into the void
  if (S.historyAbort) { try { S.historyAbort.abort(); } catch { /* already gone */ } }
  const ac = new AbortController();
  S.historyAbort = ac;
  // A read-only view carries its own entry ids, and a session switch used to
  // block on the fork list before it fetched the transcript at all.
  if (S.viewSession) resetForkQueue();
  // Subagent runs belong to the session you are looking at. The bridge answers
  // per session, so switching cannot show another one's jobs - and a reload gets
  // them back from disk instead of an empty panel.
  const subKey = subagentSessionKey();
  if (S.subagentsFor !== subKey) {
    S.subagents = new Map();
    S.subagentsFor = subKey;
    updateSubagentsBtn();
  }
  refreshSubagents(true).catch(() => {});
  let msgs: any;
  let fileMarks: any[] = [];
  // True while what we render is a window into the session rather than all of it
  // (the agent's post-compaction context view, or the newest N messages). A
  // compaction marker older than the oldest message on screen has no place to go
  // in that case - see the marker loop below.
  let partial = false;
  if (S.viewSession) {
    // Viewing another session while the agent runs in its own: read it
    // read-only from the file (the get_messages RPC only knows the agent's
    // own session).
    let d: any;
    try { d = await fetchSession(S.viewSession, ac.signal); }
    catch (err: any) { if (isCancelled(err) || !mine()) return; throw err; }
    if (!mine()) return;
    msgs = d.messages;
    fileMarks = d.compactions;  } else {
    /* The agent's own session. Two sources: the session file on disk, and pi's
     * `get_messages`.
     *
     * They used to be taken one after the other - `get_messages` first, and only
     * then the file - which made the slow one the first one. On a 21 MB session
     * pi took **nineteen seconds** to answer, because it has to serialise the
     * whole context before it says anything, and the file read sat behind it the
     * whole time.
     *
     * The file is the better source anyway: it is already on disk, and it is the
     * *more* complete of the two, since `get_messages` returns pi's current
     * context - after a compaction, the summary plus what came after it. So the
     * file is read and drawn from, and pi is not waited for. Asking for it is
     * also actively harmful: it is a many-megabyte reply, pi answers one request
     * at a time, so ask on every switch and they queue - switch three sessions
     * quickly and the fourth click's `get_state` waits behind three abandoned
     * 20 MB replies. That was the "still about a second between sessions" that
     * survived every render fix.
     *
     * pi's view therefore has one job left, and it is a small one: the messages
     * the transcript does not have. Which is either a send from seconds ago that
     * is not written yet (so: only while streaming), or a file that is behind
     * the context pi is holding in memory. In the second case - and in the
     * moment before the agent has a session at all, when the path it reports is
     * the sessions *directory* - there is nothing to draw from disk and pi is
     * the only source, and it may take twenty seconds to answer. So the screen is
     * never emptied and left blank for that long: it keeps whatever real session
     * it was showing, and pi's view is handed to the next load and drawn when it
     * lands. */
    const path = S.state.sessionFile;
    const rpcP = () => rpc({ type: 'get_messages' }).catch(() => null);

    if (adoptedMessages && mine()) {
      // pi's view, handed over by the load that waited for it
      msgs = adoptedMessages;
      adoptedMessages = null;
      partial = true;
    } else {
      const fileP = path
        ? (prefetched && prefetched.path === path ? prefetched.promise : fetchSession(path, ac.signal))
        : null;
      const rpcPromise = (fileP || S.isStreaming) ? rpcP() : null;

      let f: any = null;
      if (fileP) {
        try { f = await fileP; }
        catch (err: any) { if (isCancelled(err) || !mine()) return; f = null; }
      }
      if (!mine()) return;

      /* Anything pi holds that the transcript does not, appended rather than
       * waited for, and only if it turns out to be something. */
      const adopt = (d?: any) => {
        if (!d) return;
        const rpcMsgs = asArray(d, 'messages');
        if (!rpcMsgs.length) return;
        const newest = msgs.reduce((acc?: any, m?: any) => Math.max(acc, Date.parse((m && m.timestamp) || '') || 0), 0);
        const pending = rpcMsgs.filter((m?: any) => (Date.parse((m && m.timestamp) || '') || 0) > newest);
        if (!pending.length) return;
        // a newer load took over, a read-only view owns the screen, or a live
        // turn is already drawing the bottom of it
        if (gen !== S.historyGen || S.viewSession || S.isStreaming) return;
        const live = S.live && S.live.root.isConnected ? S.live.root : null;
        setTranscriptTarget(chat);
        for (const m of pending) drawMessage(m);
        setTranscriptTarget(null);
        if (live && live.parentNode === chat) chat.appendChild(live);
        /* Drop the DOM row for anything just drawn from pi's own view.
         *
         * refreshMessages() re-appends the row sendPrompt drew, on the grounds
         * that the file does not carry the message yet. adopt() is acting on the
         * same fact from the other side, and has now drawn pi's copy of it. Left
         * alone the row is a second copy of a message already on screen, and
         * being re-appended it lands below everything - the message twice, the
         * second one at the bottom of the chat. That a reload cures it is the
         * tell: a reload has no DOM row to carry, so the file was right and the
         * DOM was not. */
        /* Counted, and compared on the same kind of text on both sides.
         *
         * The row's bubble holds RENDERED text - its markdown has been applied -
         * while what pi sends back is the source. Comparing those two matches only
         * a plain single line: a line break becomes a tag, `code` loses its
         * backticks, **bold** loses its stars, and a list loses its numbering.
         * Most messages from anyone using this tool are none of those, so the row
         * was left behind and drawn a second time.
         *
         * renderUserMessage keeps the message it was given on the row, so both
         * sides can go through messageBlock and be compared as source text.
         *
         * Counted rather than a set for the same reason the carry-over below
         * counts: two identical sends are two messages, and one copy in pi's
         * answer must not retire both rows. */
        const norm = (s?: any) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
        const carried = new Map();
        for (const m of pending) {
          const t = (messageBlock(m.content) || {}).text;
          if (typeof t !== 'string') continue;
          const k = norm(t);
          carried.set(k, (carried.get(k) || 0) + 1);
        }
        if (carried.size) {
          /* querySelectorAll hands back a static list, so removing a row while
           * walking it does not disturb the walk. */
          for (const row of chat.querySelectorAll('.msg.user[data-live="1"]')) {
            const src = (messageBlock((row._msg && row._msg.content) || '') || {}).text;
            const k = norm(src);
            const left = carried.get(k) || 0;
            if (left > 0) { carried.set(k, left - 1); row.remove(); }
          }
        }
        markHollowMessages();
        if (!S.userScrolling) pinSoon();
      };

      if (f && f.messages.length) {
        fileMarks = f.compactions;
        msgs = f.messages;
        if (rpcPromise) rpcPromise.then(adopt);
      } else if (path) {
        /* Nothing on disk to draw.
         *
         * Two ways that happens, and they want opposite things.
         *
         * The agent has no session of its own: it reports the sessions
         * *directory*, and pi's view is a slow answer about a context the file
         * describes better. There is nothing to draw and no reason to empty the
         * screen, so it is left alone and pi's answer is handed to the next load.
         *
         * But a session that is simply *new* - the file is there and empty, or
         * has not been written yet - is a different thing entirely. That is the
         * one case where the old conversation has to go: "new session" that
         * leaves the previous transcript on screen looks like it did nothing.
         * So an empty session file is drawn as an empty transcript. */
        if (!isSessionFile(path)) {
          (rpcPromise || rpcP()).then((d?: any) => {
            if (!d || gen !== S.historyGen || S.viewSession) return;
            if (!asArray(d, 'messages').length) return;
            adoptedMessages = asArray(d, 'messages');
            refreshMessages();
          });
          return;   // the screen keeps what it was showing
        }
        msgs = [];
        partial = true;
        rpcP().then(adopt);
      } else {
        // No path at all: pi's view is all there is, and there is nothing to
        // read ahead of it.
        const d: any = await rpcP();
        if (!mine()) return;
        msgs = asArray(d, 'messages');
        partial = true;
      }
    }
  }
  // Markers we watched happen in this page session, plus the ones already in
  // the file. Deduped by summary text so a watched compaction is not doubled.
  //
  // Only the marks belonging to THIS session, though. The list is the page's
  // memory of compactions it saw, and it was replayed into every session opened
  // afterwards - so session A's "conversation compacted" markers showed up in
  // session B until a reload. That is issue #40, and the reload fixing it is the
  // tell: a fresh page starts the list empty.
  const renderSession = S.viewSession || (S.state && S.state.sessionFile) || '';
  const facts = loadCompactionFacts(renderSession);
  const marks = S.compactionMarks.filter((k?: any) => markBelongsTo(k, renderSession)).map((k?: any) => ({ ...k }));
  const markSeen: Set<any> = new Set(marks.map((k?: any) => k.summary));
  for (const k of fileMarks) if (k.summary && !markSeen.has(k.summary)) marks.push(k);
  // Put back the two facts pi never writes to the file (issue #47).
  for (const k of marks) {
    if (k.estimatedTokensAfter != null && k.reason) continue;
    const f = k.summary ? facts.get(summaryHash(k.summary)) : null;
    if (!f) continue;
    if (k.estimatedTokensAfter == null && f.a != null) k.estimatedTokensAfter = f.a;
    if (!k.reason && f.r) k.reason = f.r;
  }
  for (const m of msgs) {
    if (m && m.timestamp != null && typeof m.timestamp !== 'number') {
      const n = Date.parse(m.timestamp);
      if (Number.isFinite(n)) m.timestamp = n;
    }
  }
  // A read-only view owns the ring too: its transcript carries the last usage
  // count the old session reported.
  if (S.viewSession) showViewedContext(msgs, fileMarks);
  // Keep the reading position (distance from the bottom) across the re-render.
  const distFromBottom = chatScroller().scrollHeight - chatScroller().scrollTop - chatScroller().clientHeight;
  /* Rows drawn from a send that the session file does not have yet.
   *
   * The rebuild below renders from the file, and a message that has just been
   * sent is not in it - pi writes it a moment later. Without this the row was
   * simply destroyed by the innerHTML reset and reappeared only on a reload
   * (issue #1). They are carried across and re-appended after the rebuild, and
   * dropped naturally once the file version is on screen. */
  const pendingLiveRows: any[] = [...chat.querySelectorAll('.msg.user[data-live="1"]')];
  releaseVideosIn(chat);
  unobserveMedia(chat);
  chat.innerHTML = '';
  if (!S.viewSession) {
    // Only the agent's own session owns the live tool cards; a read-only
    // render of another session must not touch them. Normally this re-render
    // wipes the cards (they are rebuilt from the message content below), but
    // if a live message is in flight its cards must survive: they keep
    // receiving tool_execution_update/end events and are re-attached with
    // S.live below.
    const liveCards = S.live
      ? [...S.toolCards.entries()].filter(([, c]: any) => S.live.root.contains(c.card))
      : [];
    const liveIds: Set<any> = new Set(liveCards.map(([id]: any) => id));
    // Cards whose tool is still executing must keep their running state: they
    // are rebuilt from the message below, and this loop used to mark every card
    // that was not part of the live message as "done" - so a long command could
    // show done while it was still running.
    const keepCards: Map<any, any> = new Map();
    for (const [id, card] of S.toolCards) {
      if (liveIds.has(id)) continue;
      if (card._running) { keepCards.set(id, card); continue; }
      if (card._timer) stopCardTimer(card, 'done');
    }
    S.toolCards.clear();
    for (const [id, card] of liveCards) S.toolCards.set(id, card);
    for (const [id, card] of keepCards) S.toolCards.set(id, card);
    // Keep the live "compacting…" marker through a re-render: a compaction that
    // starts after the turn settled had its marker wiped here, so the status
    // only showed up once it was already over.
    if (S.compacting) {
      if (S.compactionLive) chat.appendChild(S.compactionLive.root);
    } else {
      removeCompactionLive();
    }
  }
  // session token totals summed from per-message usage
  let read = 0;
  let write = 0, prevTs: any = null;
  /* Every message in the session is rendered, always.
   *
   * This used to keep only the newest 400 and put a "load 812 older messages"
   * button above the rest. That was a bad trade in both directions: clicking the
   * button re-read the entire session file and re-parsed it, so reaching the top
   * of a long conversation cost one full parse per 400 messages, and a session
   * that needed three clicks was parsed three times over. One read, one parse,
   * the whole thing.
   *
   * The reason it was capped in the first place still holds, so it is handled
   * here instead of by throwing messages away: the rows are built in chunks with
   * a yield between them (RENDER_CHUNK), so a long transcript never blocks the
   * page and the composer, the scrollbar and the button keep answering while it
   * goes up. */
  S.historyPartial = !!partial;
  /* Which calls the file has no result for, in its newest message. A tool that
   * is executing right now has its assistant message written (with the
   * toolCall) but not its toolResult; the rebuild above drew that as "done".
   * See renderAssistantMessage. */
  const openTools = openToolCalls(msgs);
  const openLive = !!openTools && !!S.isStreaming && !S.viewSession;
  const referenceGroups = collectTurnReferenceResults(msgs);
  // Render one message the same way whichever end of the session it came from.
  const drawMessage = (m?: any) => {
    const host = S.renderInto || chat;   // an older batch lives away from the chat
    const firstNew = host.children.length;
    renderMessageRow(m, { prevTs, facts, openTools, openLive, refResults: referenceGroups.map.get(m) });
    // Stamp whatever node(s) this message produced, so a compaction marker can
    // be anchored to a point in time instead of a shifting position.
    if (m.timestamp != null) {
      for (let k = firstNew; k < host.children.length; k++) host.children[k].dataset.ts = String(m.timestamp);
      prevTs = m.timestamp;
    }
    // Totals count every message, rendered or not.
    if (m.usage) {
      read += (m.usage.input || 0) + (m.usage.cacheRead || 0) + (m.usage.cacheWrite || 0);
      write += m.usage.output || 0;
    }
  };

  /* Newest first, then the history above it.
   *
   * Everything rendered in one pass means waiting for the whole conversation
   * before the newest message is readable - and on a long session that is a
   * minute of watching the transcript grow from the top down. So for anything
   * bigger than RENDER_NEWEST_FIRST, the newest slice is drawn into the chat
   * straight away, the view is put at the bottom (which is where a conversation
   * is read from), and the remaining history is built *above* it in the
   * background.
   *
   * "Above" is one insert per batch, not per message: the batch is built in a
   * detached element and moved in as a whole. That element is
   * `display: contents`, so its children lay out exactly as if they had been
   * appended to the chat directly - no wrapper, no CSS change, no second layout
   * pass. */
  const newestFirst = msgs.length > RENDER_NEWEST_FIRST;
  const anchor = newestFirst ? document.createComment('older history follows') : null;
  if (anchor) chat.appendChild(anchor);
  setTranscriptTarget(chat);   // this rebuild is for the transcript on screen
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i];
    if (newestFirst && i < msgs.length - RENDER_NEWEST_FIRST) continue;   // drawn later, above
    drawMessage(m);
    // Hand the page back for one frame every RENDER_CHUNK messages. Without
    // this a long session is one uninterrupted block of work and the tab stops
    // answering to anything at all.
    if ((i + 1) % RENDER_CHUNK === 0 && i + 1 < msgs.length) {
      setTranscriptTarget(null);
      await yieldToPage();
      // A newer load took over while this one was yielding: stop touching the
      // chat. Everything below this point writes to the DOM.
      if (!mine()) return;
      if (!S.userScrolling) scrollBottom(true);
      setTranscriptTarget(chat);   // a live turn took over
    }
  }
  setTranscriptTarget(null);
  if (newestFirst) {
    // readable now; the rest is on its way in above
    if (!S.userScrolling) scrollBottom(true);
    await yieldToPage();
    if (!mine()) return;
    // The history, oldest last, in batches of RENDER_BATCH: one build off-screen
    // and one move into place per batch. (The first version of this counted the
    // messages it had built *cumulatively* and compared that to the batch size,
    // so only the very first batch was ever drawn - the transcript came out 173
    // messages long instead of 5441 and looked complete.)
    // Each batch is *older* than the one before it, so it has to go on top of it,
    // not at the anchor: inserting at the anchor stacks them newest-first at the
    // top of the history and leaves the oldest sitting next to the newest slice,
    // which is the whole transcript in blocks of forty, upside down.
    let historyTop: any = null;
    let from = msgs.length - RENDER_NEWEST_FIRST;
    while (from > 0) {
      const batch = document.createElement('div');
      batch.className = 'older-batch';
      S.renderInto = batch;
      setTranscriptTarget(batch);
      const start = Math.max(0, from - RENDER_BATCH);
      // ascending, and that matters: a tool result arrives *after* the assistant
      // message carrying its tool call, and a result rendered first finds no card
      // to update and builds one of its own - so the tool cards were doubled.
      // Batches are what get stacked in the other direction, not messages
      // within a batch.
      for (let k = start; k < from; k++) drawMessage(msgs[k]);
      from = start;
      S.renderInto = null;
      setTranscriptTarget(null);
      if (batch.firstChild) {
        chat.insertBefore(batch, historyTop || anchor);
        historyTop = batch;
      } else batch.remove();
      /* Keep the bottom pinned as the history arrives.
       *
       * The batches go in *above* what is already on screen, so the conversation
       * grows upward and the newest message - the one being read - should not
       * move. But a batch added above makes the content taller, and without
       * re-pinning the reader is left looking at the same part of the document
       * while it grows beneath them: the transcript appears to fill in from the
       * top downwards, which is the wrong way round for a conversation and reads
       * as the page still loading. A reader who has deliberately scrolled up is
       * left alone. */
      if (!S.userScrolling) scrollBottom(true);
      await yieldToPage();
      if (!mine()) return;
    }
    if (anchor && anchor.parentNode) anchor.remove();
    /* Pin once more now that the history is complete.
     *
     * The last batch goes in above and a frame later `restoreReading` runs and
     * can leave the view a little short of the bottom - twenty-odd pixels of
     * "still loading" sitting under the newest message after everything has
     * arrived. This is the point at which the session is, in fact, loaded. */
    if (!S.userScrolling) scrollBottom(true);
  }
  if (referenceGroups.orphans.length) {
    for (const r of referenceGroups.orphans) renderReferenceResult(r);
  }
  // Put the message that is being streamed right now back: it is not in the
  // session file yet, so the rebuild above could not have rendered it, and it
  // used to be dropped from the DOM - the streamed text disappeared until the
  // turn ended and it came back as a finished message.
  if (S.live && !S.live.root.isConnected && !S.viewSession && !S.liveDetached) {
    chat.appendChild(S.live.root);
    pinSoon();
  }
  markHollowMessages();
  // A rebuild (a reload, a compaction re-read, a resize) must not move the reader.
  // restoreReading() itself decides, from what was recorded, whether they were
  // following the bottom - a fresh page has no idea, so the guard cannot live here.
  requestAnimationFrame(() => restoreReading(5));
  // A compaction marker sits at the end of the transcript, so typing or a new
  // answer never pushes it out of sight.
  if (!S.viewSession) {
    // A compaction we watched happen is re-placed at the point it happened,
    // anchored by timestamp. Its entry is in the session file too once the turn
    // is saved, and that copy is rendered in order above, so skip those.
    const inFile: Set<any> = new Set(msgs.filter((m?: any) => m.role === 'compactionSummary' && m.summary).map((m?: any) => m.summary));
    const plain: any[] = [...chat.querySelectorAll('.msg:not(.compaction)')];
    for (const k of marks) {
      if (k.summary && inFile.has(k.summary)) continue;
      const at = tsMs(k.at);
      let target: any = null;
      let firstTs = 0;
      for (const n of plain) {
        const ts = Number(n.dataset.ts) || 0;
        if (!firstTs && ts) firstTs = ts;
        if (ts && at && ts <= at) target = n;
      }
      const node = buildCompactionSummary(k, { count: marks.length, reason: k.reason });
      // Before the first rendered message only if it really is older than it;
      // otherwise it belongs after the newest content, not at the top.
      if (target) target.after(node);
      else if (at && firstTs && at < firstTs) {
        // Older than everything on screen. That is only "at the top" when the
        // whole session is rendered: while a window is shown, the messages this
        // marker belongs between are not loaded, and pinning it to the first row
        // put every old compaction on the ceiling. Leave it out; loading the
        // older messages brings it back in its real place.
        if (!S.historyPartial) plain[0].before(node);
      } else chat.appendChild(node);
    }
    // A compaction still in flight keeps its "compacting…" indicator: the
    // re-render above wiped the DOM node it lived in.
    if (S.compacting && !S.compactionLive) S.compactionLive = renderCompactionLive();
    // Coming back to the running session after browsing another one: keep the
    // newest finished compaction at the bottom as well as inline. The inline
    // marker is historically placed, often hundreds of messages up, so without
    // this the result appeared to vanish on the way back.
    if (S.pinCompactionOnReturn && !S.compacting) {
      S.pinCompactionOnReturn = false;
      const latest = marks.length ? marks[marks.length - 1] : null;
      if (latest && !chat.querySelector('.msg.compaction.pinned')) {
        const node = buildCompactionSummary(latest, { count: marks.length, reason: latest.reason });
        node.classList.add('pinned');
        chat.appendChild(node);
      }
    }
  }
  // Totals are high-water marks: a compaction removes the older messages from
  // the session file, and recomputing the sum from what is left made the read /
  // write counters drop right after a compaction. They only reset when you
  // switch to another session.
  const base = S.sessionTotals && S.sessionTotals.path === S.state.sessionFile ? S.sessionTotals : null;
  const totals: Record<string, any> = {
    path: S.state.sessionFile,
    read: Math.max(read, (base && base.read) || 0),
    write: Math.max(write, (base && base.write) || 0),
  };
  S.sessionTotals = totals;
  S.totals = { read: totals.read, write: totals.write };
  updateTotals();
  // The last turn's total belongs on the last message: bring it back after a
  // re-render (a settle, a reload, a session re-read). A reload has no memory of
  // it, so it is read back from the per-session store first.
  if (!S.lastTurn && !S.viewSession) {
    const kept = loadSessionUi();
    if (kept && kept.lastTurn && kept.lastTurn.ms) S.lastTurn = kept.lastTurn;
  }
  if (S.lastTurn && S.lastTurn.ms) {
    const bubbles = chat.querySelectorAll('.msg.assistant .bubble');
    const b = bubbles.length ? bubbles[bubbles.length - 1] : null;
    if (b) {
      b.querySelectorAll('.turn-timer').forEach((n?: any) => n.remove());
      b.appendChild(el('div', 'turn-timer', `turn took ${fmtElapsed(S.lastTurn.ms)}`));
    }
  }
  // Re-wire fork indexes for user messages in order.
  const userEls: any[] = [...chat.querySelectorAll('.msg.user')];
  userEls.forEach((e?: any, i?: any) => e.dataset.forkIdx = String(i));
  // Fork ids belong to rows by position on the active branch, not by matching
  // message text - two turns with the same wording got each other's id, so a
  // fork was taken from the wrong turn. Re-stamp after every render.
  stampForkIds().catch(() => {});
  // Back on the agent's own session mid-stream: re-attach the in-flight live
  // message (it was parked in S.liveDetached while viewing elsewhere). Only
  // when the agent is still in the session the live view belongs to.
  if (!S.viewSession && S.liveDetached && S.live && S.liveDetached.path === S.state.sessionFile) {
    chat.appendChild(S.liveDetached.frag);
  }
  S.liveDetached = null;
  /* Put back any message that was sent but is not in the file yet.
   *
   * Matched on the bubble's text against what the rebuild drew, so a row
   * disappears as soon as the file carries the same message - and until then it
   * stays on screen, through any number of rebuilds, rather than being lost the
   * moment something re-read the session (issue #1). */
  if (pendingLiveRows.length) {
    /* How many of each text the rebuild drew, not merely whether it drew any.
     *
     * A live row stands for "sent, but the session file does not carry it yet" and
     * is dropped once the file does. The old check asked only whether the text was
     * on screen, with no count behind it, so sending the same text twice was a trap:
     * the file carried one copy, and that single answer said "already here" for BOTH
     * rows, so the second message vanished without a trace. Counting what the rebuild
     * drew and letting each row consume one keeps N sent messages on screen until the
     * file carries N of them. */
    const drawn = new Map();
    for (const b of chat.querySelectorAll('.msg.user .bubble')) {
      const k = String((b as any).textContent);
      drawn.set(k, (drawn.get(k) || 0) + 1);
    }
    for (const row of pendingLiveRows) {
      /* A row sent to a different session is not ours to show (issue #52). An empty
       * tag matches an unsaved new chat, where neither side has a path yet. */
      const sentTo = row.dataset.liveSession || '';
      const belongs = (!sentTo || !renderSession)
        ? (!sentTo && !renderSession)
        : sameSessionPath(sentTo, renderSession, S.sessionsList || []);
      if (!belongs) continue;
      const bubble = row.querySelector('.bubble');
      const key = String(bubble ? bubble.textContent : '');
      const left = drawn.get(key) || 0;
      if (left > 0) { drawn.set(key, left - 1); continue; }   // the file carries this one
      chat.appendChild(row);
    }
  }
  if (S.stickToBottom) scrollBottom(true);
  else chatScroller().scrollTop = chatScroller().scrollHeight - chatScroller().clientHeight - distFromBottom;
  S.historyRender++;
  updateJumpTop();
}

/* A load that was cancelled is not a failure.
 *
 * Superseding a load aborts its fetch, and that surfaces as an AbortError thrown
 * out of refreshMessages - into whoever was awaiting it (switchToSession, the
 * /reload routine, a compaction) and, when nobody was, onto the page as an
 * unhandled rejection with a scary-looking message. It means "you asked for
 * something else", which is not something to report, so it is swallowed here and
 * only real errors are re-thrown. */
export function isCancelled(e?: any) {
  return !!e && (e.name === 'AbortError' || /aborted/i.test(String(e.message || '')));
}

/* Is this something a transcript can actually be read from?
 *
 * pi reports the sessions *directory* as the current session when it has not
 * opened one yet, and asking the bridge for a "session file" at that path quietly
 * returns no messages at all - which is how a page loaded a second after the
 * agent started sat blank for twenty seconds, waiting on the slow fallback for
 * messages it could have had immediately. */
export function isSessionFile(p?: any) {
  return !!p && /\.jsonl$/i.test(String(p));
}

/* pi's view of the agent's session, handed from one load to the next.
 *
 * `get_messages` is a slow answer about a context the session file usually
 * describes better, so it is only asked for when the file has nothing - and
 * then it can take twenty seconds. Rather than empty the transcript and leave it
 * blank for that long, the load that asked hands the answer here and returns,
 * leaving the screen as it was; the load it starts picks this up and draws it. */
export let adoptedMessages: any = null;

/* Full-size view of an image. The old version reused the drag-and-drop overlay,
 * which is pointer-events: none, so it could never be closed. */
export function zoomImage(src?: any, opts?: any) {
  const source = opts && Array.isArray(opts.images) && opts.images.length ? opts.images : [src];
  const items = source.map((it?: any) => {
    if (it && typeof it === 'object') return { url: String(it.url || it.src || ''), name: redactText(it.name || '') };
    return { url: String(it || ''), name: '' };
  }).filter((it?: any) => it.url);
  if (!items.length) return;
  let index = opts && Number.isFinite(Number(opts.index)) ? Number(opts.index) : 0;
  index = Math.max(0, Math.min(items.length - 1, index));
  const ov = el('div', 'img-zoom');
  const img = el('img');
  const close = el('button', 'img-zoom-close', '✕');
  close.title = 'Close (Esc)';
  let prev: any = null, next: any = null, count: any = null;
  const show = () => {
    const it = items[index];
    img.src = it.url;
    img.alt = it.name || '';
    img.title = it.name || '';
    if (count) count.textContent = `${index + 1} / ${items.length}${it.name ? ` — ${it.name}` : ''}`;
  };
  const closeViewer = () => {
    document.removeEventListener('keydown', onKey);
    ov.remove();
  };
  close.onclick = (e?: any) => { e.stopPropagation(); closeViewer(); };
  if (items.length > 1) {
    prev = el('button', 'img-zoom-prev', '←');
    prev.type = 'button'; prev.title = 'Previous image (Left arrow)'; prev.setAttribute('aria-label', 'Previous image');
    next = el('button', 'img-zoom-next', '→');
    next.type = 'button'; next.title = 'Next image (Right arrow)'; next.setAttribute('aria-label', 'Next image');
    count = el('div', 'img-zoom-count');
    prev.onclick = (e?: any) => { e.stopPropagation(); index = (index - 1 + items.length) % items.length; show(); };
    next.onclick = (e?: any) => { e.stopPropagation(); index = (index + 1) % items.length; show(); };
  }
  const onKey = (e?: any) => {
    if (!document.body.contains(ov)) { document.removeEventListener('keydown', onKey); return; }
    if (e.key === 'Escape') { closeViewer(); return; }
    if (items.length > 1 && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
      e.preventDefault();
      index = (index + (e.key === 'ArrowRight' ? 1 : -1) + items.length) % items.length;
      show();
    }
  };
  ov.onclick = (e?: any) => { if (e.target === ov) closeViewer(); };
  ov.append(img, close);
  if (items.length > 1) ov.append(prev, next, count);
  document.addEventListener('keydown', onKey);
  show();
  document.body.appendChild(ov);
}

/* Turning off the thinking and tool-call blocks left their messages behind as
 * bare headers with token counts - a column of empty boxes. A message with nothing
 * visible left is marked and hidden. */
export function bubbleHasVisibleText(bubble?: any) {
  // An error block is the whole content of a failed turn, and it must count as
  // visible or markHollowMessages() would hide the one thing worth reading (#59).
  if (bubble.querySelector('.msg-error')) return true;
  for (const n of bubble.querySelectorAll('.md, .md *')) {
    if (n.closest('.tool-card')) continue;              // cards count via the toggle below
    if (n.children.length) continue;                    // text sits in the leaves
    if ((n.textContent || '').trim()) return true;
  }
  return false;
}

/* The one thing left of an assistant message while both block types are hidden:
 * a small "working" row. It is inserted into the live bubble only when nothing
 * else in that bubble can be seen, so the reader still has one block that says
 * the agent is working instead of a column of empty boxes (issue #290). */
export function setLiveWorking(m?: any, on?: any) {
  const bubble = m && m.querySelector ? m.querySelector('.bubble') : null;
  if (!bubble) return;
  let ph = bubble.querySelector('.live-working');
  if (!on) {
    if (ph) ph.remove();
    return;
  }
  if (ph) return;
  /* Only one working row may exist for the turn; clear any older assistant row
   * that kept one before a new live shell appeared (issue #19). */
  const scope = m.parentElement || bubble.parentElement;
  if (scope && scope.querySelectorAll) {
    for (const other of scope.querySelectorAll('.msg.assistant .live-working')) {
      if (other.parentElement !== bubble) other.remove();
    }
  }
  ph = el('div', 'live-working');
  /* Label first, dots after, so it reads "working...". This was appended the
   * other way round, which rendered as "...working" - the words in the wrong
   * order, as reported in issue #19. */
  ph.appendChild(el('span', 'live-working-label', 'working'));
  ph.appendChild(makeDots());
  bubble.insertBefore(ph, bubble.firstChild);
}

export function markHollowMessage(m: any) {
  if (!m || !m.classList || !m.classList.contains('assistant')) return;
  const hideThinking = SET.showThinking === false;
  const hideTools = SET.showToolCalls === false;
  const bubble = m.querySelector('.bubble');
  // The live row is the one working indicator the reader should keep while the
  // agent writes. With both block types hidden it becomes a single explicit
  // "working" row instead of an empty bubble that appears and disappears as
  // messages finalise (issue #290).
  if (m.classList.contains('streaming')) {
    delete m.dataset.hollow;
    /* With both block types hidden this row is the only thing the reader has,
     * so it stays for the whole run. It used to be torn down as soon as the
     * bubble held any visible text, which is what made it vanish between a tool
     * call returning and the next thinking block (issue #19). */
    setLiveWorking(m, hideThinking && hideTools);
    return;
  }
  /* While a turn is running, keep the working row on the newest assistant row
   * even after its live streaming shell finalises into a tool-call message:
   * with both block types hidden there is otherwise nothing on screen between
   * calls (issue #19). */
  if (hideThinking && hideTools && S.isStreaming) {
    const host = m.parentElement;
    const last = host ? [...host.querySelectorAll('.msg.assistant')].pop() : null;
    if (m === last) { delete m.dataset.hollow; setLiveWorking(m, true); return; }
  }
  setLiveWorking(m, false);
  if (!hideThinking && !hideTools) { delete m.dataset.hollow; return; }
  if (!bubble) return;
  const hasThinking = !!bubble.querySelector('details.thinking, .thinking');
  const hasTools = !!bubble.querySelector('.tool-card');
  const visible = bubbleHasVisibleText(bubble)
    || (hasThinking && !hideThinking)
    || (hasTools && !hideTools);
  if (visible) delete m.dataset.hollow;
  else m.dataset.hollow = '1';
}

export function markHollowMessages() {
  for (const m of chat.querySelectorAll('.msg.assistant')) markHollowMessage(m);
}

