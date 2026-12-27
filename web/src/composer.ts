/*
 * The composer: sending, the draft, edit & resend.
 *
 * Split out of app.js (issue #54). Loaded before app.js; the names stay
 * global, so nothing else changed. Behaviour is unchanged.
 */
import { setForkInFlight, setForkSessionKey } from '@/app';
import { input } from '@/dom';
import { S, api, applyState, chat, ensureForkTree, ensureForkable, makeMsgShell, measureJumpTopDock, messageBlock, pinSoon, refreshStats, resetCtxHighWater, restoreReading, rpc, scrollBottom, setCtxRing, transcriptHost } from '@/app';
import { clearAttachments, readAsDataUrl, renderAttachments } from '@/attachments';
import { hideComposerPreview, refreshComposerPreview, setComposerPreviewChangeHandler } from '@/composer-preview';
import { startRunClock } from '@/clock';
import { renderQueue } from '@/goals';
import { ctxLabel } from '@/markdown';
import { redactText } from '@/redact';
import { instanceKey, refreshSessions, startNewSession } from '@/sessions';
import { SET, saveSettings } from '@/settings-state';
import { reloadPi } from '@/settings-tools';
import { allCommands, closeSlashMenu, skillAwareCommand, updateSlashMenu } from '@/slash';
import { openStatistics } from '@/statistics';
import { noteTerminalEnd, noteTerminalStart } from '@/terminals';
import { toast } from '@/toasts';
import { refreshMessages, renderUserMessage, splitAttachmentRefs } from '@/transcript';
import { $, el, timeStr } from '@/util';
import { setAutoTts } from '@/voice';

/* ───────────────────────── composer / sending ───────────────────────── */
const ROUTINE_COMMANDS = new Set(['compact', 'reload', 'goal', 'goal-resume', 'goal-pause']);

export { input } from '@/dom';

export function autoSize() {
  // Empty composer: back to a single line. Without this the box kept the height
  // of whatever had been typed last, leaving a tall empty frame over the chat.
  input.style.height = 'auto';
  input.style.height = input.value.trim() ? Math.min(input.scrollHeight, 200) + 'px' : '';
  syncComposerText();
  // The chat shrinks as the box grows; without this the transcript shifted up
  // and the last thing written (a compaction marker, a tool call) slid out of
  // view while typing.
  if (S.stickToBottom) pinSoon();
}
export let draftSaveTimer: any = null;
export function saveDraftSoon() {
  if (draftSaveTimer) clearTimeout(draftSaveTimer);
  draftSaveTimer = setTimeout(() => { draftSaveTimer = null; saveDraft(); }, 400);
}
input.addEventListener('input', () => { autoSize(); updateSlashMenu(); saveDraftSoon(); refreshComposerPreview(); });
/* The preview lives inside the sticky dock, so showing or hiding it resizes the
 * dock - and the dock's height is what #btn-jump-top is kept clear of. */
setComposerPreviewChangeHandler(() => measureJumpTopDock());
// The composer is sized to its content, so it has to be re-measured when the
// layout width changes (font size setting, window resize, phone rotation).
export let resizeReadingTimer: any = null;
window.addEventListener('resize', () => {
  // A resize can fire while the scripts are still loading (this file loads
  // before app.js, which owns S) - do nothing until the page is up (issue #54).
  if (typeof S === 'undefined' || !S) return;
  autoSize();
  if (!window.matchMedia('(max-width: 760px)').matches) $('sidebar').classList.remove('open');
  // A reflow moves the scroll position with it (the transcript's height changes).
  // Put the reader back where they were - twice, because the dock's own height
  // settles a frame later.
  if (!S.stickToBottom) {
    if (resizeReadingTimer) clearTimeout(resizeReadingTimer);
    restoreReading(1);
    resizeReadingTimer = setTimeout(() => { resizeReadingTimer = null; restoreReading(1); }, 250);
  }
  // A reflow can leave the view somewhere in the middle of a long transcript, and
  // the message being streamed (which lives in the DOM, not in the session file)
  // has to stay where it is. If we were following the bottom, come back to it.
  if (S.live && !S.live.root.isConnected && !S.viewSession && !S.liveDetached) chat.appendChild(S.live.root);
  if (S.stickToBottom) pinSoon();
});
// On a phone the sidebar is a drawer: tapping the conversation closes it.
chat.addEventListener('click', () => {
  if (window.matchMedia('(max-width: 760px)').matches) $('sidebar').classList.remove('open');
});

let commandNoticeTimer: any = null;

export async function sendCurrent() : Promise<any> {
  const text = input.value.trim();
  if (S.editMode) {
    if (!text && !(S.attachments || []).length) return;
    finishEdit(text);
    return;
  }
  if (!text && !S.attachments.length) return;

  if (text.startsWith('!') && text.length > 1) {
    sendBash(text.slice(1).trim());
    resetComposer();
    return;
  }

  // Prompts go to the agent's own session — never to the one being viewed.
  // (!bash above is session-independent and stays allowed.)
  if (S.viewSession && !text.startsWith('/')) {
    toast(S.isStreaming
      ? 'The agent is running in another session — click it in the list (green dot) to switch back before sending'
      : 'You are viewing another session — switch back before sending');
    return;
  }

  // While compaction is in flight the agent rejects new prompts. Hold the
  // message locally and send it once compaction finishes — don't lose it.
  if (S.compacting && !text.startsWith('/')) {
    S.compactionQueue.push({ text, images: S.attachments.slice() });
    toast(`Compaction in progress — queued your message (will send when it's done)`, 'info');
    resetComposer();
    return;
  }

  // What actually goes to the agent: a skill typed by its short name gets its
  // "skill:" prefix back here (and only here).
  let sendText = text;

  if (text.startsWith('/')) {
    const sp = text.indexOf(' ');
    let name = (sp >= 0 ? text.slice(1, sp) : text.slice(1)).toLowerCase();
    const arg = sp >= 0 ? text.slice(sp + 1).trim() : '';
    sendText = skillAwareCommand(text);
    if (sendText !== text) name = sendText.slice(1, sendText.indexOf(' ') > 0 ? sendText.indexOf(' ') : undefined).toLowerCase();

    /* Routine commands (compaction, reload, goal pause/resume) do not open the
     * notice detail; their answer is a toast. */
    S.noticesFromCommand = !ROUTINE_COMMANDS.has(name);
    try {

    // Client-local slash commands: executed by the UI, never sent to the agent.
    if (name === 'tts') { setAutoTts(!S.autoTts); resetComposer(); return; }
    if (name === 'autosend') {
      SET.voiceAutoSend = !SET.voiceAutoSend;
      saveSettings();
      toast(`Voice auto-send ${SET.voiceAutoSend ? 'ON — voice results send automatically' : 'OFF'}`);
      resetComposer();
      return;
    }
    if (name === 'thinking' && !arg) {
      // /thinking (no arg) toggles thinking-block visibility. /thinking <level>
      // (with an arg) falls through to the built-in set-thinking-level command.
      SET.showThinking = !(SET.showThinking !== false);
      saveSettings();
      toast(`Thinking blocks ${SET.showThinking !== false ? 'visible' : 'hidden'}`);
      resetComposer();
      return;
    }
    if (name === 'statistics') {
      openStatistics();
      resetComposer();
      return;
    }

    // Built-in pi commands that map to a direct RPC call (e.g. /compact, /new).
    let handled = false;
    try {
      handled = await handleBuiltinCommand(name, arg);
    } catch (e: any) {
      toast(`Command failed: ${e.message}`, 'error');
      return;
    }
    if (handled) {
      resetComposer();
      return;
    }

    // Only warn for commands not in any known list (local, agent, or pi built-in).
    const known = allCommands().find((c?: any) => c.name.toLowerCase() === name || c.name.toLowerCase() === `skill:${name}`);
    if (!known) {
      toast(`"/${name}" is not a registered agent or UI command — sending to the model as text`, 'warning');
    }

    } finally {
      S.noticesFromCommand = false;
    }
  }

  /* A command that falls through to pi may answer later through an extension
   * notification (`/mcp` and `/llama` do exactly that in RPC mode). Keep the
   * "this notice belongs to my command" flag alive long enough for that answer;
   * the first notice clears it, and the timer keeps an unrelated background
   * notice from opening minutes later. */
  const sentName = sendText.startsWith('/') ? sendText.slice(1).split(/\s+/, 1)[0].toLowerCase() : '';
  if (sentName && !ROUTINE_COMMANDS.has(sentName)) {
    S.noticesFromCommand = true;
    clearTimeout(commandNoticeTimer);
    commandNoticeTimer = setTimeout(() => { S.noticesFromCommand = false; }, 30000);
  }
  startRunClock();
  // A real message from the user restarts the budget of automatic continuations.
  S.autoContinueStreak = 0;
  sendPrompt(sendText, S.attachments.slice(), undefined, true);
  resetComposer();
}

/* Manual compaction can run without thinking. pi's RPC has no per-compaction
 * thinking option, so the WebUI temporarily moves the session to "off" and puts
 * the previous level back when compaction_end arrives. Automatic compactions are
 * pi-internal and still follow the session level (issue #292). */
export let compactionThinkingRestore: any = null;
export async function prepareCompactionThinking() : Promise<any> {
  if (SET.compactionThinking !== false || compactionThinkingRestore) return;
  const previous = (S.state && S.state.thinkingLevel) || 'off';
  if (!previous || previous === 'off') return;
  compactionThinkingRestore = previous;
  try { await rpc({ type: 'set_thinking_level', level: 'off' }); }
  catch { compactionThinkingRestore = null; }
}
export function restoreCompactionThinking() {
  const previous = compactionThinkingRestore;
  if (!previous) return;
  compactionThinkingRestore = null;
  rpc({ type: 'set_thinking_level', level: previous })
    .then(() => rpc({ type: 'get_state' }).then((st?: any) => applyState(st)))
    .catch(() => { /* the agent is gone or the level no longer exists */ });
}

/* Built-in pi slash commands that have a direct RPC equivalent. Returns true
 * if the command was handled by the UI (don't send to the agent); false means
 * "send it to the agent as a normal prompt". Commands without a clean RPC
 * mapping (e.g. /tree, /settings, /fork) fall through to the agent. */
export async function handleBuiltinCommand(name?: any, arg?: any) : Promise<any> {
  // Agent-registered commands (extension/prompt/skill) take precedence over a
  // built-in with the same name — those are sent to the agent instead.
  if (S.commands.some((c?: any) => c.name.toLowerCase() === name || c.name.toLowerCase() === `skill:${name}`)) {
    return false;
  }
  switch (name) {
    case 'compact': {
      if (S.compacting) { toast('Compaction already in progress…', 'warning'); return true; }
      await prepareCompactionThinking();
      S.compacting = true;
      toast('Compacting session…');
      if (!S.viewSession) {
        setCtxRing(null);
        resetCtxHighWater();
        if ($('ctx-label')) $('ctx-label').textContent = ctxLabel('compacting…', '–');
      }
      // Compaction makes an LLM call and can take minutes — the old 120s RPC
      // timeout fired first and reported a false failure while the agent kept
      // compacting. Don't block on the response; track progress via the
      // compaction_start / compaction_end events. The RPC promise is only a
      // backup for the case where those events never arrive.
      rpc({ type: 'compact' }, 10 * 60 * 1000)
        .catch((e?: any) => {
          restoreCompactionThinking();
          if (S.compacting) {
            S.compacting = false;
            toast(`Compact failed: ${e.message}`, 'error');
          }
        });
      return true;
    }
    case 'new': {
      if (S.compacting) { toast('Compaction in progress — wait for it to finish before starting a new session', 'warning'); return true; }
      await startNewSession();
      return true;
    }
    case 'name': {
      if (!arg) { toast('Usage: /name <name>'); return true; }
      try { await rpc({ type: 'set_session_name', name: arg }); await refreshSessions(true); }
      catch (e: any) { toast(`Rename failed: ${e.message}`, 'error'); }
      return true;
    }
    case 'model': {
      const slash = arg.indexOf('/');
      if (slash <= 0) { toast('Usage: /model <provider/model>'); return true; }
      try {
        await rpc({ type: 'set_model', provider: arg.slice(0, slash), modelId: arg.slice(slash + 1) });
        const st: any = await rpc({ type: 'get_state' }); applyState(st);
      } catch (e: any) { toast(`Set model failed: ${e.message}`, 'error'); }
      return true;
    }
    case 'thinking': {
      if (!arg) { toast('Usage: /thinking <level>'); return true; }
      try {
        await rpc({ type: 'set_thinking_level', level: arg.split(/\s+/)[0] });
        const st: any = await rpc({ type: 'get_state' }); applyState(st);
      } catch (e: any) { toast(`Set thinking failed: ${e.message}`, 'error'); }
      return true;
    }
    case 'clone': {
      if (S.compacting) { toast('Compaction in progress — wait for it to finish before cloning', 'warning'); return true; }
      try { await rpc({ type: 'clone' }); await refreshSessions(true); }
      catch (e: any) { toast(`Clone failed: ${e.message}`, 'error'); }
      return true;
    }
    case 'reload': {
      // Same routine as the Settings button: the agent is restarted (which is
      // what re-reads extensions, skills, prompts, keybindings and themes) and
      // the session is resumed afterwards, so nothing is lost. Clear the
      // command text visibly right away; waiting for reloadPi() left "/reload"
      // sitting in the composer until the whole restart finished.
      resetComposer();
      await reloadPi();
      return true;
    }
    case 'copy': {
      try {
        const d: any = await rpc({ type: 'get_last_assistant_text' });
        if (d && d.text) { await navigator.clipboard.writeText(d.text); toast('Copied last assistant message'); }
        else toast('No assistant message to copy', 'warning');
      } catch (e: any) { toast(`Copy failed: ${e.message}`, 'error'); }
      return true;
    }
    case 'session': {
      await refreshStats();
      try {
        const d: any = await rpc({ type: 'get_session_stats' });
        const cu = d && d.contextUsage;
        const toks = cu && cu.tokens != null ? `${Math.round(cu.tokens)}/${Math.round(cu.contextWindow)}` : '–';
        const cost = d && d.cost && d.cost.total != null ? `$${Number(d.cost.total).toFixed(3)}` : '–';
        toast(`Session: ${redactText((S.state && S.state.sessionName) || '(unnamed)')} · context ${toks} · cost ${cost}`);
      } catch { /* ignore */ }
      return true;
    }
    default:
      return false; // not handled here — send to the agent as a prompt
  }
}

export function sendPrompt(...args: any[]) {
  const globalSend = (globalThis as any).sendPrompt;
  if (typeof globalSend === 'function' && globalSend !== sendPromptReal) return globalSend(...args);
  return sendPromptReal(...args);
}

export function sendPromptReal(text?: any, images?: any, behavior?: any, fromComposer?: any) {
  // A message the user sends is the user taking over again: whatever they
  // stopped before is no longer a reason to suppress an auto-continue.
  S.userStopped = false;
  const all = images || [];
  const imgs = all.filter((a?: any) => a.type === 'image');
  const files = all.filter((a?: any) => a.type === 'file');
  /* Frames the bridge took from an uploaded video (issue #72) are image content
   * like any other: they are sent with the prompt so a vision model can see the
   * clip, and they are drawn in the row the user sees. */
  for (const f of files) {
    if (f.kind !== 'video' || !Array.isArray(f.frames)) continue;
    for (const fr of f.frames) imgs.push({ type: 'image', data: fr.data, mimeType: fr.mimeType || 'image/jpeg' });
  }
  // Non-image attachments travel as path references in the prompt text so the
  // agent can open them with its tools (read, bash, etc.). Audio also carries
  // its transcript inline.
  let msg = text || '';
  if (files.length) {
    const refs = files.map((f?: any) => {
      let line = `[Attached ${f.kind}: ${f.name} → ${f.path}]`;
      if (f.kind === 'audio' && f.transcript) line += `\nTranscript: ${f.transcript}`;
      else if (f.kind === 'audio') line += ' (no transcript available)';
      else if (f.kind === 'video' && f.frames && f.frames.length) line += ` (${f.frames.length} frames attached as images)`;
      else if (f.kind === 'video' && f.frameNote) line += ` (no frames: ${f.frameNote})`;
      return line;
    }).join('\n');
    msg = (msg ? msg + '\n\n' : '') + refs;
  }
  const cmd: Record<string, any> = { type: 'prompt', message: msg };
  if (imgs.length) {
    cmd.images = imgs.map((a?: any) => ({ type: 'image', data: a.data, mimeType: a.mimeType }));
  }
  if (S.isStreaming) cmd.streamingBehavior = behavior || 'steer';
  /* The bubble is drawn at once, and kept only if the agent actually took the
   * message.
   *
   * It used to be drawn unconditionally and left in the DOM whatever happened.
   * Sending while the agent is busy with a compaction is the case that bites: pi
   * rejects the prompt, a toast says so, and the row stays on screen looking
   * delivered - until the next rebuild drops it, because it is not in the session
   * file. That is issue #49, "after a manual compaction my message disappeared ...
   * and after a reload I can see that it never even happened".
   *
   * Now the row is removed and the text goes back into the composer, so a message
   * that was not sent is visibly not sent and cannot be lost. */
  let row: any = null;
  if (text || all.length) {
    const content: any[] = [];
    for (const a of imgs) content.push({ type: 'image', data: a.data, mimeType: a.mimeType });
    if (msg) content.push({ type: 'text', text: msg });
    row = renderUserMessage({ role: 'user', content: content.length ? content : msg, timestamp: Date.now(), __live: true });
    /* Remember which session this row was sent to.
     *
     * The row lives only in the DOM until pi writes it to the file, and
     * refreshMessages() re-appends it after every rebuild so it is not lost in the
     * meantime (issue #1). It had no idea WHICH session it belonged to, so starting a
     * new chat re-appended it there too - the steered message appearing in a chat it
     * was never sent to (issue #52). */
    row.dataset.liveSession = (S.state && S.state.sessionFile) || '';
    S.stickToBottom = true;
    scrollBottom(true);
  }
  rpc(cmd).catch((e?: any) => {
    if (row && row.isConnected) row.remove();
    if (fromComposer) restoreComposer(text, all);
    toast(fromComposer ? `${e.message} — your message is back in the box` : e.message, 'error');
  });
}

/* Send a bash command and stream its output into the card it belongs to.
 *
 * The id has to exist BEFORE the request goes out, because it is the key the
 * card is filed under. It used to be read off the object before `rpc()` had
 * assigned it:
 *
 *     const cmd = { type: 'bash', command };
 *     S.bashCards.set(cmd.id, { body: out });   // cmd.id is undefined
 *     const d = await rpc(cmd);                  // rpc assigns cmd.id only now
 *     S.bashCards.delete(cmd.id);                // the real id - never a key
 *
 * so the card was stored under `undefined` and every `bash_execution_update`
 * (which carries the real request id) missed it - the output only ever appeared
 * at the end, and one `undefined` entry leaked per command. The id is now
 * allocated here, so both the store and the lookup see the same value, and the
 * delete happens whatever the request does. */
export async function sendBash(command?: any) : Promise<any> {
  const { root, bubble } = makeMsgShell('system', `system · ${timeStr()}`);
  root.querySelector('.who').remove();
  const out = el('div', null, `$ ${command}\n`);
  bubble.appendChild(out);
  transcriptHost().appendChild(root);
  scrollBottom(true);
  const id = `req-${++S.reqId}`;
  try {
    S.bashCards.set(id, { body: out });
    noteTerminalStart({ id, command, session: S.state && S.state.sessionName });
    const d: any = await rpc({ type: 'bash', command }, 120000, id);
    out.textContent = `$ ${command}\n${(d && d.output) || '(no output)'}`;
    if (d && d.exitCode) toast(`Command exited with code ${d.exitCode}`, 'warning');
  } catch (e: any) {
    out.textContent += `\n[error] ${e.message}`;
  } finally {
    S.bashCards.delete(id);
    noteTerminalEnd(id);
  }
}

/* ── the composer's draft ────────────────────────────────────────────────
 * What you have typed but not sent is worth keeping: the UI reloads itself after
 * some webview hiccups, and a reload used to take the text and the attachments
 * with it. Kept per session (and per instance), so switching sessions does not
 * move a draft from one conversation to another. Switching *instances* still
 * starts clean - that changes everything else too. */
export function draftKey() {
  const p = S.viewSession || (S.state && S.state.sessionFile) || 'none';
  return `piwebui-draft:${instanceKey()}:${String(p).slice(-120)}`;
}

export function saveDraft() {
  const key = draftKey();
  const text = (typeof input !== 'undefined' && input.value) ? input.value : '';
  try {
    if (!text && !(S.attachments || []).length) { localStorage.removeItem(key); return; }
    const attachments = (S.attachments || []).map((a?: any) => {
      /* An image has no path on disk - it IS its bytes - so the old fallthrough
       * here stored `path: a.path` for anything too big to keep, which for an
       * image is undefined. A reload then restored an attachment with no data,
       * which drew nothing and, if it was sent, carried `data: undefined` to the
       * agent. Only what can actually be restored is kept now. */
      if (a.type === 'image') {
        const keep = typeof a.data === 'string' && a.data.length < 400000;
        return keep ? { type: 'image', mimeType: a.mimeType, name: a.name, data: a.data } : null;
      }
      // Non-images are kept by their path on this machine, which is all the agent
      // needs to open them again.
      return { type: a.type, kind: a.kind, name: a.name, path: a.path, size: a.size, mimeType: a.mimeType, transcript: a.transcript };
    }).filter(Boolean);
    localStorage.setItem(key, JSON.stringify({ text, attachments, at: Date.now() }));
  } catch { /* quota or private mode: a convenience, not state */ }
}

export function loadDraft() {
  try {
    const raw = localStorage.getItem(draftKey());
    if (!raw) return;
    const d = JSON.parse(raw);
    if (!d || (!d.text && !(d.attachments || []).length)) return;
    if (typeof input !== 'undefined' && d.text) { input.value = d.text; autoSize(); refreshComposerPreview(); }
    if ((d.attachments || []).length) { S.attachments = d.attachments; renderAttachments(); }
    toast('Restored what you had typed');
  } catch { /* nothing to restore */ }
}

export function clearDraft() {
  try { localStorage.removeItem(draftKey()); } catch { /* private mode */ }
}

export function resetComposer() {
  clearDraft();
  input.value = '';
  autoSize();
  hideComposerPreview();
  clearAttachments();
  closeSlashMenu();
  updateEditBanner();
  syncComposerText();
  input.focus();
}

/* Put a message that failed to send back where it came from. The attachments
 * are handed back as they were, so an uploaded picture does not have to be
 * picked again, and the draft is saved so a reload does not lose it either. */
export function restoreComposer(text?: any, attachments?: any) {
  if (text) input.value = text;
  if (attachments && attachments.length) { S.attachments = attachments.slice(); renderAttachments(); }
  autoSize();
  refreshComposerPreview();
  syncComposerText();
  saveDraft();
}

/* The ring around the typed text stays visible whenever the composer has
 * content, not only while it is focused, so the box never looks empty. */
export function syncComposerText() {
  const row = document.querySelector('.composer-row');
  if (!row) return;
  row.classList.toggle('has-text', !!input.value.trim() || S.attachments.length > 0);
}

$('btn-send').onclick = sendCurrent;
$('btn-stop').onclick = stopAgent;

export async function stopAgent() : Promise<any> {
  if (speechSynthesis.speaking) { speechSynthesis.cancel(); S.speaking = false; return; }
  try {
    /* Ask pi to hand back its pending queue and drop it (issue #53).
     *
     * pi keeps steering and follow-up messages in its own queue, and abort() does not
     * touch it - `abort()` calls `agent.abort()` and waits for idle, nothing more. So a
     * message that was queued and never taken is still there afterwards and is
     * delivered on the next turn, which is a command you sent earlier reappearing later
     * as though it had been re-sent. pi has had `clearQueue()` all along, documented as
     * "useful for restoring to editor when user aborts", but it was not reachable over
     * RPC - so the WebUI restored its own copy from the last queue_update and left pi's
     * copy in place. pi 1.0.0 added the `clear_queue` command, which returns the
     * pending messages AND empties the queue: exactly this. */
    let restored = [...S.queue.steering, ...S.queue.followUp]
      .map((m?: any) => (typeof m === 'string' ? m : ''))
      .filter(Boolean);
    let cleared = false;
    try {
      const r: any = await rpc({ type: 'clear_queue' });
      // The returned lists are pi's own, so they are what actually has to come back
      // to the box - not the copy we were keeping from queue_update.
      restored = [...((r && r.steering) || []), ...((r && r.followUp) || [])]
        .map((m?: any) => (typeof m === 'string' ? m : ''))
        .filter(Boolean);
      cleared = true;
    } catch { /* older pi: no clear_queue, fall back to the client-side copy */ }
    await rpc({ type: 'abort' });
    // pi can be mid-retry or running a bash tool when Stop is pressed; these
    // are the commands for exactly that, and are best-effort (an older pi
    // answers an error, which is ignored). Issue #56.
    rpc({ type: 'abort_retry' }).catch(() => {});
    rpc({ type: 'abort_bash' }).catch(() => {});
    S.userStopped = true;
    S.queue = { steering: [], followUp: [] };
    renderQueue();
    if (restored.length) {
      input.value = restored.join('\n---\n') + (input.value ? '\n' + input.value : '');
      autoSize();
      refreshComposerPreview();
    }
    toast(restored.length
      ? `Aborted - ${restored.length} unsent message${restored.length > 1 ? 's' : ''} back in the box${cleared ? '' : ' (this pi version cannot clear its queue, so it may still run them)'}`
      : 'Aborted');
  } catch (e: any) { toast(e.message, 'error'); }
}

/* ───────────────────────── edit & resend (fork) ───────────────────────── */

/* Rebuild composer attachments from a sent user message: image blocks (which
 * may be externalised to /api/session-image after a reload) plus the
 * "[Attached …: name → path]" lines the original send appended for files. */
async function attachmentsFromMessage(msg?: any) : Promise<{ text: string; attachments: any[] }> {
  const { text, images } = messageBlock(msg && msg.content);
  const { refs, body } = splitAttachmentRefs(text);
  const attachments: any[] = [];
  for (const block of images || []) {
    let data = block && typeof block.data === 'string' ? block.data : '';
    let mimeType = (block && block.mimeType) || 'image/png';
    if (!data && block && block.src) {
      try {
        const src = String(block.src);
        const r: any = await fetch(src.startsWith('/api/') ? api(src) : src);
        if (r && r.ok) {
          const blob: any = await r.blob();
          mimeType = block.mimeType || blob.type || mimeType;
          const dataUrl: any = await readAsDataUrl(blob);
          data = String(dataUrl).split(',')[1] || '';
        }
      } catch { /* image gone: edit the text without it */ }
    }
    if (data) attachments.push({ type: 'image', data, mimeType, name: (block && block.name) || 'image' });
  }
  for (const ref of refs || []) {
    attachments.push({ type: 'file', kind: ref.kind, name: ref.name, path: ref.path });
  }
  return { text: body, attachments };
}

export async function startEdit(msg?: any, forkIdx?: any) : Promise<any> {
  const rawText = messageBlock(msg && msg.content).text;
  const restored = await attachmentsFromMessage(msg);
  /* The active-branch ids are what makes the fork land on the turn you clicked,
   * and they are only fetched here (see ensureForkTree) - a fork is a
   * deliberate act. If it cannot be had, the cheap list is used. */
  if (typeof ensureForkTree === 'function') await ensureForkTree();
  const lists: any[] = [S.forkEntries || [], S.forkable || []];
  const idx = parseInt(forkIdx, 10);
  let f: any = null;
  for (const list of lists) {
    if (!f && list[idx] && list[idx].text === rawText) f = list[idx];
  }
  if (!f) {
    for (const list of lists) { if (!f) f = list.find((x?: any) => x.text === rawText); }
  }
  // still nothing: take the row's place in the conversation rather than refusing
  if (!f) {
    for (const list of lists) { if (!f && list[idx]) f = list[idx]; }
  }
  if (!f) { toast('Cannot locate a fork point for this message', 'error'); return; }
  const priorText = input.value;
  const priorAttachments = (S.attachments || []).slice();
  S.editMode = { entryId: f.entryId, originalText: restored.text || rawText, priorText, priorAttachments };
  input.value = restored.text;
  S.attachments = restored.attachments;
  renderAttachments();
  autoSize();
  refreshComposerPreview();
  updateEditBanner();
  input.focus();
}

/* Edit an agent response right in its own bubble (inline edit follow-up).
 *
 * The old flow copied the agent's text into the composer and sent it as the
 * next user prompt, which turned an agent message into a user message. Now the
 * response itself becomes a textarea inside its transcript row. Saving edits
 * that assistant entry on a new branch through the bridge's edit_branch_at RPC:
 * no prompt is sent, the question before it is kept, and the composer is not
 * touched at all. Cancelling puts the original rendered nodes back. */
export let activeInlineEdit: any = null;

export function cancelAssistantInlineEdit() : boolean {
  const edit = activeInlineEdit;
  if (!edit) return false;
  activeInlineEdit = null;
  try {
    if (edit.row && edit.row.classList) edit.row.classList.remove('inline-editing');
    if (edit.bubble && edit.originalNodes) edit.bubble.replaceChildren(...edit.originalNodes);
    if (edit.row && edit.row.querySelector) edit.row.querySelectorAll('.msg-tools button').forEach((b: any) => { b.disabled = false; });
  } catch { /* row was rebuilt meanwhile */ }
  return true;
}

export async function startAssistantEdit(msg?: any, row?: any) : Promise<any> {
  if (S.isStreaming) { toast('Wait for the agent to finish before editing a response', 'warning'); return; }
  const { text } = messageBlock(msg && msg.content);
  /* Session messages carry their own entryId from /api/session-messages. Use it
   * first: pi's in-memory tree still has the pre-edit text after an in-place
   * edit (the file was changed under pi), so matching by text made a second
   * edit of the same response fail with "Cannot place this response in the
   * session history". Only live rows without an id need the tree lookup. */
  const norm = (v?: any) => String(v || '').replace(/\s+/g, ' ').trim();
  const want = norm(text);
  let hit: any = msg && msg.entryId ? { entryId: msg.entryId } : null;
  if (!hit) {
    if (typeof ensureForkTree === 'function') await ensureForkTree();
    const list: any[] = S.assistantEntries || [];
    hit = list.find((a?: any) => norm(a.text) === want && !a.used) || null;
    if (hit) hit.used = true;
  }
  if (!hit || !hit.entryId) {
    toast('Cannot place this response in the session history, so it cannot be edited', 'error');
    return;
  }
  let targetRow = row;
  if (!targetRow && chat) {
    const rows = [...chat.querySelectorAll('.msg.assistant')] as any[];
    targetRow = rows.find((r?: any) => r._msg === msg)
      || rows.find((r?: any) => norm((r.querySelector('.bubble') || {}).textContent) === want)
      || rows[rows.length - 1] || null;
  }
  if (!targetRow) { toast('Could not find the message to edit', 'error'); return; }
  const bubble = targetRow.querySelector('.bubble');
  if (!bubble) return;
  if (activeInlineEdit) cancelAssistantInlineEdit();

  const originalNodes = [...bubble.childNodes];
  const editor = el('div', 'inline-edit');
  const thinkingBlocks = (Array.isArray(msg && msg.content) ? msg.content : [])
    .filter((b?: any) => b && b.type === 'thinking');
  const thinkingAreas: any[] = [];
  thinkingBlocks.forEach((block?: any, i?: any) => {
    const label = el('label', 'inline-edit-label', thinkingBlocks.length > 1 ? `thinking ${i + 1}` : 'thinking');
    const ta = el('textarea', 'inline-edit-thinking');
    ta.value = String((block && block.thinking) || '');
    ta.rows = Math.max(2, Math.min(12, ta.value.split('\n').length + 1));
    ta.setAttribute('aria-label', 'Edit agent thinking');
    ta.spellcheck = true;
    label.appendChild(ta);
    editor.appendChild(label);
    thinkingAreas.push(ta);
  });
  const area = el('textarea', 'inline-edit-text');
  area.value = text;
  area.rows = Math.max(3, Math.min(20, text.split('\n').length + 1));
  area.setAttribute('aria-label', 'Edit agent response');
  area.spellcheck = true;
  const actions = el('div', 'inline-edit-actions');
  const save = el('button', 'btn small primary inline-edit-save', 'save');
  save.type = 'button';
  save.title = 'Save this edit as the agent response on a new branch';
  const cancel = el('button', 'btn small inline-edit-cancel', 'cancel');
  cancel.type = 'button';
  actions.append(save, cancel);
  if (thinkingAreas.length) {
    const responseLabel = el('label', 'inline-edit-label', 'response');
    responseLabel.appendChild(area);
    editor.append(responseLabel, actions);
  } else {
    editor.append(area, actions);
  }
  bubble.replaceChildren(editor);
  targetRow.classList.add('inline-editing');
  targetRow.querySelectorAll('.msg-tools button').forEach((b: any) => { b.disabled = true; });
  activeInlineEdit = { entryId: hit.entryId, originalText: text, row: targetRow, bubble, originalNodes, area, thinkingAreas, save };
  save.onclick = () => { finishAssistantInlineEdit().catch(() => {}); };
  cancel.onclick = () => cancelAssistantInlineEdit();
  area.addEventListener('keydown', (e?: any) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancelAssistantInlineEdit(); }
    else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); finishAssistantInlineEdit().catch(() => {}); }
  });
  area.focus();
  try { area.setSelectionRange(area.value.length, area.value.length); } catch { /* ignore */ }
}

export async function finishAssistantInlineEdit(newText?: any) : Promise<any> {
  const edit = activeInlineEdit;
  if (!edit) return;
  const value = newText !== undefined ? String(newText) : String(edit.area.value || '');
  const thinkingValues = Array.isArray(edit.thinkingAreas) ? edit.thinkingAreas.map((a?: any) => String(a.value || '')) : [];
  const hasThinking = thinkingValues.length > 0;
  if (!value.trim() && !thinkingValues.some((v?: any) => v.trim())) { toast('The response cannot be empty', 'warning'); return; }
  edit.save.disabled = true;
  try {
    const payload: Record<string, any> = { type: 'edit_message_at', entryId: edit.entryId, text: value };
    if (hasThinking) payload.thinking = thinkingValues;
    const res: any = await rpc(payload);
    // Stored-text-only edit: the session file is the same, the tail is intact,
    // no prompt is sent and pi is not switched/re-run.
    if (res && res.sessionFile && S.state && res.sessionFile !== S.state.sessionFile) {
      const base = S.state || {};
      applyState({ ...base, sessionFile: res.sessionFile, sessionName: null });
    }
    setForkInFlight(null); setForkSessionKey(null);
    activeInlineEdit = null;
    try { edit.row.classList.remove('inline-editing'); } catch { /* rebuilt */ }
    const listed = (S.assistantEntries || []).find((a?: any) => a && a.entryId === edit.entryId);
    if (listed) listed.text = value;
    await refreshMessages();
    await ensureForkable();
    toast('Agent response updated');
  } catch (e: any) {
    edit.save.disabled = false;
    toast(`Could not edit the response: ${e.message}`, 'error');
  }
}

export function updateEditBanner() {
  const b = $('edit-banner');
  if (S.editMode) {
    b.classList.remove('hidden');
    const what = 'Editing an earlier message — sending will fork the session from that point. Original: "';
    $('edit-banner-text').textContent = `${what}${S.editMode.originalText.slice(0, 60)}${S.editMode.originalText.length > 60 ? '…' : ''}"`;
  } else {
    b.classList.add('hidden');
  }
}

$('btn-cancel-edit').onclick = () => {
  const edit = S.editMode;
  S.editMode = null;
  input.value = edit && typeof edit.priorText === 'string' ? edit.priorText : '';
  if (edit && Array.isArray(edit.priorAttachments)) S.attachments = edit.priorAttachments.slice();
  else clearAttachments();
  renderAttachments();
  autoSize();
  refreshComposerPreview();
  updateEditBanner();
};

export async function finishEdit(newText?: any) : Promise<any> {
  const edit = S.editMode;
  S.editMode = null;
  updateEditBanner();
  if (!edit) return;
  try {
    await rpc({ type: 'fork', entryId: edit.entryId });
    // the branch just changed, so anything cached for it is stale
    setForkInFlight(null); setForkSessionKey(null);
    await refreshMessages();
    await ensureForkable();
    startRunClock();
    sendPrompt(newText, S.attachments.slice(), undefined, true);
    resetComposer();
  } catch (e: any) {
    toast(`Fork failed: ${e.message}`, 'error');
  }
}
