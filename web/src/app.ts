/* Pi Agent WebUI — talks to the bridge over WebSocket, which relays to
 * `pi --mode rpc` (JSONL over the agent's stdin/stdout). */
import { setTtsVoiceCache } from '@/voice';
import { wireAgentSourceUi } from '@/agent-source';
import { attachCrop } from '@/appearance';
import { hideDropOverlay } from '@/attachments';
import { restoreRunClock } from '@/clock';
import { wireCodePreview } from '@/code-preview';
import { input, loadDraft } from '@/composer';
import { refreshGoals, startGoalPoll } from '@/goals';
import { openInstanceMenu, pollInstances, refreshInstanceMenuInPlace, updateInstanceBtn } from '@/instances';
import { ctxLabel, formatTok } from '@/markdown';
import { alignAvatarVideo, applyThemeColours, avatarStillSrc, mediaNode, releaseVideosIn, syncAvatarVideos } from '@/media';
import { openTurnMenu } from '@/menus';
import { openMenu, openThinkingMenu, refreshModels, updateModelBtn, updateThinkingBtn } from '@/model-menu';
import { petSetState } from '@/pet';
import { redactText, setStreamerIdentity } from '@/redact';
import { addFolderDialog, assignToFolder, dragSession, loadForkCollapse, refreshSessions, sameSessionPath, switchGen, switchToSession, updateDocumentTitle } from '@/sessions';
import { maybeShowSetup } from '@/settings-pi';
import { SET, SETTINGS_CLIENT_ID, loadServerSettings, loadSessionUi, reloadSettingsFromServer, saveSessionUi, saveSettings, settingsLoaded } from '@/settings-state';
import { applySettings } from '@/settings-ui';
import { acceptAvatarFile, acceptUserAvatarFile, populateTtsVoiceSelect, setBackgroundFromFile } from '@/settings';
import { SHORTS_FEEDS, applyReelsWidth, autoOpenShortsIfEnabled, reelsHidden, shortsAreDesktopOnly, showReels } from '@/shorts';
import { handleRpcMessage, updateStreamUi, updateViewBanner } from '@/stream';
import { ensureTick, openSubagentsMenu, updateSubagentsBtn } from '@/subagents';
import { noteAgentGone } from '@/terminals';
import { closeNoticesDialog, hideBanner, openNoticesDialog, renderNotices, setConn, showBanner, toast, updateBell } from '@/toasts';
import { isSessionFile, refreshMessages, removeCompactionLive, resetForkQueue, takeForkable } from '@/transcript';
import { $, el } from '@/util';
import { chat } from '@/dom';
import { speak, ttsVoicesReady } from '@/voice';

/* The fold state is read once the sessions module (and the rest of the graph)
 * has initialized; the object used to call it inline at load time. */
S.collapsedForks = loadForkCollapse();

/* Settings dropdowns over this many entries get a search box. Chosen so that the
 * short lists in the settings dialog - a backend with three options, a rate with
 * four - stay plain dropdowns, while the voices, the fonts and the model list are
 * searchable. Same idea as the model picker's own list, which has always been
 * searchable regardless of length. */
export const MENU_SEARCH_MIN = 15;

/* ───────────────────────── helpers ───────────────────────── */
/* $, el, escapeHtml, fmtSize, timeStr and cssEscape live in util.js, loaded
 * before this file - the first phase of the #54 split. */

/* ── speech to text ───────────────────────────────────────────────────────
 * The browser's own recognition is the default: nothing to download and it is
 * good enough for dictating a prompt. The local whisper.cpp server is opt-in -
 * it pulls ~200 MB of binaries plus the chosen model, so it never starts on a
 * plain bridge launch. With the Whisper backend selected, clicking the mic
 * starts it automatically with the model picked in settings (first use
 * downloads it); if it cannot start, browser voice takes over. */
export let sttModelsLoaded = false;

export async function loadSttModels() : Promise<any> {
  const sel = $('set-stt-model');
  if (!sel) return;
  try {
    const d: any = await fetch(api('/api/whisper-status')).then((r?: any) => r.json());
    sttModelsLoaded = true;
    sel.innerHTML = '';
    for (const m of d.models || []) {
      const o = el('option', null, `${m.label} - ${m.size}`);
      o.value = m.id;
      o.dataset.note = m.note || '';
      sel.appendChild(o);
    }
    syncSelect(sel, SET.sttModel || d.model);
    renderSttModelNote();
    renderSttStatus(d);
  } catch { /* offline bridge */ }
}

export function renderSttModelNote() {
  const sel = $('set-stt-model');
  const note = $('stt-model-note');
  if (!sel || !note) return;
  const opt = sel.selectedOptions && sel.selectedOptions[0];
  note.textContent = (opt && opt.dataset.note)
    || 'The local whisper.cpp model. Larger models are slower and more accurate; the first use downloads it.';
}

export function renderSttStatus(st?: any) {
  const box = $('stt-status');
  if (!box || !st) return;
  box.classList.remove('hidden');
  if (st.state === 'downloading') {
    const pct = st.total ? ` ${Math.floor((st.got / st.total) * 100)}%` : '';
    box.textContent = `Downloading ${st.detail || ''}${pct}`.trim();
  } else if (st.state === 'starting') {
    box.textContent = 'Starting the whisper server…';
  } else if (st.state === 'ready') {
    box.textContent = `Ready - ${st.detail || st.model}`;
  } else if (st.state === 'failed') {
    box.textContent = `Could not start it: ${st.detail || 'unknown error'}`;
  } else {
    box.textContent = 'Not running. "download & start" fetches whisper.cpp (~200 MB) and the model once.';
  }
}

export async function refreshSttStatus() : Promise<any> {
  try {
    const d: any = await fetch(api('/api/whisper-status')).then((r?: any) => r.json());
    renderSttStatus(d);
    if (d.state === 'downloading') setTimeout(refreshSttStatus, 1000);
  } catch { /* ignore */ }
}

/* Make sure the local whisper server is serving the selected model: reuse a
 * running one, switch it to the selected model, or start it - downloading the
 * binaries and model on first use. Returns the endpoint to use, or null when
 * the local server could not be started (browser voice stays available). */
export async function ensureWhisper(quiet?: any) : Promise<any> {
  let st: any = null;
  try { st = await fetch(api('/api/whisper-status')).then((r?: any) => r.json()); } catch { /* bridge offline: fall through */ }
  if (st && st.state === 'ready' && (!SET.sttModel || !st.model || st.model === SET.sttModel)) {
    if (st.url && SET.sttEndpoint !== st.url) { SET.sttEndpoint = st.url; saveSettings(); }
    return st.url || SET.sttEndpoint || null;
  }
  if (!quiet) {
    if (st && st.state === 'ready') toast('Switching the whisper server to the selected model…');
    else if (st && (st.state === 'downloading' || st.state === 'starting')) toast(`Whisper is already ${st.state === 'downloading' ? 'downloading' : 'starting'}…`);
    else toast('Starting the local whisper server - first run downloads it, this takes a while…');
  }
  const d: any = await fetch(api('/api/whisper-start'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: SET.sttModel || null }),
  }).then((r?: any) => r.json()).catch((e?: any) => ({ ok: false, error: e.message }));
  if (d && d.ok) {
    if (d.url) { SET.sttEndpoint = d.url; saveSettings(); }
    return d.url || null;
  }
  toast(`Whisper server failed: ${(d && (d.error || d.detail)) || 'unknown error'}`, 'error');
  return null;
}

export function wireVoiceSettings() {
  const backend = $('set-stt-backend');
  if (!backend) return;
  backend.onchange = () => { SET.sttBackend = backend.value; saveSettings(); syncVoiceSettingsUi(); };
  if ($('set-stt-model')) {
    $('set-stt-model').onchange = (e?: any) => {
      SET.sttModel = e.target.value;
      renderSttModelNote();
      saveSettings();
    };
  }
  const startBtn = $('btn-stt-start');
  if (startBtn) {
    startBtn.onclick = async () => {
      startBtn.disabled = true;
      await ensureWhisper(false);
      startBtn.disabled = false;
      refreshSttStatus();
    };
  }
  syncVoiceSettingsUi();
}

/* Show only what the chosen backend needs: the browser needs nothing, whisper
 * needs a model, an endpoint and a start button. */
/* Which TTS fields belong to the chosen backend. The local-server fields are for
 * `endpoint`; the cloud ones for `fish` / `openai` (they go through the bridge,
 * which keeps the key). */
export function syncTtsSettingsUi() {
  const backend = $('set-tts-backend');
  if (!backend) return;
  const mode = backend.value;
  const cloud = mode === 'fish' || mode === 'openai';
  const fish = mode === 'fish';
  const show = (id?: any, on?: any) => {
    const el = $(id);
    if (!el) return;
    el.classList.toggle('hidden', !on);
    if (id.startsWith('tts-') && id.endsWith('-label')) return;
    const wrap = el.parentElement;
    if (wrap && wrap.classList.contains('rate-row') && (id === 'set-tts-model' || id === 'set-tts-voice-name')) {
      wrap.classList.toggle('hidden', !on);
    }
  };
  show('tts-endpoint-label', mode === 'endpoint');
  show('set-tts-endpoint', mode === 'endpoint');
  show('tts-model-label', mode === 'endpoint');
  show('set-tts-model', mode === 'endpoint');
  show('set-tts-voice-name', mode === 'endpoint');
  show('tts-cloud-key-label', cloud);
  show('set-tts-apikey', cloud);
  /* Issue #211: Fish Audio has a model list of its own, so it gets a picker
   * instead of the free-text field the OpenAI-compatible services need. */
  show('tts-fish-model-label', fish);
  show('set-tts-fish-model', fish);
  show('tts-cloud-model-label', mode === 'openai');
  show('set-tts-cloud-model', mode === 'openai');
  show('tts-cloud-voice-label', cloud);
  show('set-tts-cloud-voice', cloud);
  show('tts-cloud-url-label', cloud);
  show('set-tts-cloud-url', cloud);
  const note = $('tts-cloud-note');
  if (note) {
    note.classList.toggle('hidden', !cloud);
    note.textContent = mode === 'fish'
      ? 'Fish Audio: paste your API key; the key is stored by the bridge, never kept in this page. Pick a model above and a voice below.'
      : mode === 'openai'
        ? 'Any OpenAI-compatible service: /v1/audio/speech with a model and a voice. Set the URL for anything other than OpenAI itself (Groq, DeepInfra, a self-hosted proxy).'
        : '';
  }
  // The field labels say which service they belong to. Same inputs, different
  // names and placeholders, so a Fish user is not guessing what "Cloud model"
  // means or pasting a reference id into an "alloy / nova" field.
  const keyLabel = $('tts-cloud-key-label');
  if (keyLabel) {
    // Do not replace the label wholesale: the ? for tts-cloud-note is a child
    // of it (issue #219), and textContent = ... would delete it.
    const tip = keyLabel.querySelector('.help-tip');
    keyLabel.textContent = fish ? 'Fish Audio API key' : 'Cloud API key';
    if (tip) keyLabel.appendChild(tip);
  }
  const voiceLabel = $('tts-cloud-voice-label');
  if (voiceLabel) voiceLabel.textContent = fish ? 'Fish Audio voice (reference id)' : 'Cloud voice';
  const urlLabel = $('tts-cloud-url-label');
  if (urlLabel) urlLabel.textContent = fish ? 'Fish Audio service URL' : 'Service URL';
  const voiceIn = $('set-tts-cloud-voice');
  if (voiceIn) voiceIn.placeholder = fish ? 'a reference id from fish.audio (blank for the default)' : 'alloy / nova / …';
  const urlIn = $('set-tts-cloud-url');
  if (urlIn) urlIn.placeholder = fish ? 'https://api.fish.audio' : 'https://api.openai.com';
  const fishNote = $('tts-fish-note');
  if (fishNote) fishNote.classList.toggle('hidden', !fish);
}

export function syncVoiceSettingsUi() {
  const backend = $('set-stt-backend');
  if (!backend) return;
  backend.value = SET.sttBackend === 'whisper' ? 'whisper' : 'browser';
  const whisper = backend.value === 'whisper';
  const modelSel = $('set-stt-model');
  const modelRow = modelSel && modelSel.closest('.rate-row');
  const startBtn = $('btn-stt-start');
  const endpoint = $('set-stt-endpoint');
  const note = $('stt-model-note');
  const status = $('stt-status');
  if (modelRow) modelRow.classList.toggle('hidden', !whisper);
  if (startBtn) startBtn.classList.toggle('hidden', !whisper);
  // Hide the endpoint field itself, never its parent: it sits directly in the
  // settings grid, so hiding the parent hid the whole Voice tab - pick the
  // browser backend, save, and the tab was empty.
  if (endpoint) {
    endpoint.classList.toggle('hidden', !whisper);
    const wrap = endpoint.parentElement;
    if (wrap && wrap.classList.contains('rate-row')) wrap.classList.toggle('hidden', !whisper);
  }
  if (note) note.classList.toggle('hidden', !whisper);
  if (status) status.classList.toggle('hidden', !whisper);
  for (const id of ['label-whisper-model', 'label-whisper-endpoint']) {
    const l = $(id);
    if (l) l.classList.toggle('hidden', !whisper);
  }
  // Fetch the list even when browser STT is selected: it is one request, and
  // otherwise the whisper choices (including the multilingual model) only
  // existed after you had already switched to whisper and back.
  if (!sttModelsLoaded) loadSttModels();
  if (whisper) { loadSttModels(); refreshSttStatus(); }
}

/* Live elapsed-time timer for a running tool card (bash etc.).
 *
 * Whole seconds: "total 15.6s" told nobody anything the "15" did not, and the
 * tenths made the number change width twice as often as the value changed. */
export function fmtElapsed(ms?: any) {
  const s = ms / 1000;
  if (s < 60) return Math.round(s) + 's';
  if (s < 3600) return Math.floor(s / 60) + 'm ' + Math.round(s % 60) + 's';
  return Math.floor(s / 3600) + 'h ' + Math.round((s % 3600) / 60) + 'm';
}
/* Restart the counter from now - used when the timeout becomes known, so the
 * countdown starts with the command instead of with the card appearing. */
export function restartCardTimer(card?: any) {
  if (card._timer) { clearInterval(card._timer); card._timer = null; }
  card._running = false;
  startCardTimer(card);
}

export function startCardTimer(card?: any, since?: any) {
  if (card._timer) return;
  card._running = true;
  // `since` is the assistant message's timestamp when the card is rebuilt from
  // history while its tool is still running, so the elapsed time it shows is the
  // time the command has been running - not the time since the page opened.
  card._start = Number(since) > 0 ? Number(since) : Date.now();
  const tick = () => {
    card.timerEl.classList.remove('hidden');
    // Always counts up: the countdown a bash timeout used to produce looked
    // like a timer that was running backwards, and "3:00 left" said nothing
    // about how long the call had already been going.
    card.timerEl.textContent = fmtElapsed(Date.now() - card._start);
    if (card._timeoutMs) {
      card.timerEl.title = `timeout ${Math.round(card._timeoutMs / 1000)}s`;
      card.timerEl.classList.toggle('over-timeout', Date.now() - card._start > card._timeoutMs);
    }
  };
  tick();
  card._timer = setInterval(tick, 1000);
}
export function stopCardTimer(card?: any, stateText?: any) {
  if (card._timer) {
    clearInterval(card._timer);
    card._timer = null;
  }
  card._running = false;
  // Always update the state text, even when no timer was running (the card
  // may have been created without one) — otherwise it stays stuck on
  // "running…" while the class already shows done/error. The label lives in
  // its own span so the "running…" text can bob while the elapsed time sits
  // still next to it.
  const label = card.stateEl.querySelector('.tool-state-label');
  const suffix = card._start ? ` · ${fmtElapsed(Date.now() - card._start)}` : '';
  if (card._start) card.timerEl.textContent = fmtElapsed(Date.now() - card._start);
  if (label) {
    label.textContent = stateText;
    card.stateEl.replaceChildren(...(suffix ? [label, document.createTextNode(suffix)] : [label]));
  } else {
    card.stateEl.textContent = stateText + suffix;
  }
  card.stateEl.classList.remove('running');
}

/* "↑ 8.8k read @ 312 t/s · ↓ 89 write @ 18.6 t/s · $0.0012"
 * writeSec = generation time, readSec = prompt-processing (prefill) time.
 * Read and write each get their own per-second metric. */
export function usageStats(usage?: any, writeSec?: any, readSec?: any) {
  if (!usage) return '';
  const read = (usage.input || 0) + (usage.cacheRead || 0) + (usage.cacheWrite || 0);
  const write = usage.output || 0;
  const parts: any[] = [];
  if (read) {
    parts.push(`↑ ${formatTok(read)} read` +
      (readSec && readSec > 0.05 ? ` @ ${(read / readSec).toFixed(0)} t/s` : ''));
  }
  if (write) {
    parts.push(`↓ ${formatTok(write)} write` +
      (writeSec && writeSec > 0.05 ? ` @ ${(write / writeSec).toFixed(1)} t/s` : ''));
  }
  const cost = usage.cost && usage.cost.total;
  if (cost) parts.push(`$${Number(cost) < 0.01 ? Number(cost).toFixed(4) : Number(cost).toFixed(3)}`);
  return parts.join(' · ');
}

/* Same line, but from the character estimate: "↓ ~523 write @ 18.6 t/s". */
export function estStatsText(est?: any, sec?: any) {
  if (!est) return '';
  return `↓ ~${formatTok(est) || 0} write` + (sec && sec > 0.2 ? ` @ ${(est / sec).toFixed(1)} t/s` : '');
}

/* Type anywhere: with the setting on, any printable keystroke while the window
 * is focused lands in the composer without clicking it first. Focusing on
 * keydown (rather than blocking the key) lets the browser deliver that same
 * keystroke to the newly focused box. */
export function wireTypeAnywhere() {
  window.addEventListener('keydown', (e?: any) => {
    if (SET.typeAnywhere !== true) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key.length !== 1 && e.key !== 'Backspace' && e.key !== 'Enter') return;
    const t = e.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
    if (document.querySelector('dialog[open]')) return;
    if (e.key === 'Enter') { e.preventDefault(); input.focus(); return; }
    input.focus();
  });
}

export const asArray = (data?: any, key?: any) =>
  Array.isArray(data) ? data : (data && Array.isArray(data[key]) ? data[key] : []);

/* ───────────────────────── local settings ───────────────────────── */

/* How tall the composer dock is, so the jump-to-top button can float just above
 * it. Declared up here because applySettings() touches it and applySettings()
 * runs on the very first settings load, which is before the rest of this file
 * has been evaluated. */
export let jumpTopDockH: any = 0;

export function setJumpTopDockH(v: any): void { jumpTopDockH = v; }


/* ───────────────────────── state ───────────────────────── */

import { S } from '@/state';
import { api } from '@/api';
export { S } from '@/state';
export { api } from '@/api';
export { chat } from '@/dom';



/* ───────────────────────── websocket / rpc ───────────────────────── */

export let reconnectTimer: any = null;  // auto-reconnect after a dropped connection
export let reconnectDelay = 1000;  // backoff per failed attempt, capped at 15s

export function connect() {
  if (S.ws && S.ws.readyState === WebSocket.OPEN) return; // already connected
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  // Another instance's socket is reached through the proxy on this origin, so a
  // host that is down cannot take the page with it.
  const wsPath = S.remote ? `/proxy/${encodeURIComponent(S.remote)}/ws` : '/ws';
  const wsGen = (S.wsGen = (S.wsGen || 0) + 1);
  const instanceGen = S.instanceGen || 0;
  const ws = new WebSocket(`${proto}://${location.host}${wsPath}`);
  S.ws = ws;
  const current = () => S.ws === ws && S.wsGen === wsGen && (S.instanceGen || 0) === instanceGen;

  ws.onopen = () => {
    if (!current()) return;
    reconnectDelay = 1000; // a healthy connection resets the backoff
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    setConn('on');
    hideBanner();
    initSession(true);
  };
  ws.onmessage = (ev?: any) => {
    // A socket from the instance we just left must not feed events (text,
    // thinking, tool cards, settle notices) into the new instance.
    if (!current()) return;
    let msg: any;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg.bridge === 'rpc') handleRpcMessage(msg.payload);
    else if (msg.bridge === 'agent_exit') onAgentExit(msg);
    else if (msg.bridge === 'agent_started') {
      if (msg.mode) { S.agentMode = msg.mode === 'plain' ? 'plain' : 'normal'; updatePlainBanner(); }
      onAgentStarted();
    }
    else if (msg.bridge === 'agent_mode') setAgentModeState(msg.mode, true);
    else if (msg.bridge === 'session_resumed') onSessionResumed(msg.path);
    else if (msg.bridge === 'session_resume_failed') {
      // The bridge could not put the agent back into the session it meant to
      // (usually: the project folder was renamed, or the app itself was moved,
      // and pi refuses a session whose recorded cwd is gone). It started fresh
      // instead - say why, or the last conversation looks like it vanished.
      const where = msg.reason === 'folder'
        ? 'its folder no longer exists'
        : msg.reason === 'file' ? 'the session file is gone' : '';
      const which = msg.explicit ? 'that session' : 'your last session';
      toast(`Could not reopen ${which}${where ? ` - ${where}` : ''}. Starting in a new one.`, 'warning');
    }
    else if (msg.bridge === 'settings_changed') {
      if (msg.from !== SETTINGS_CLIENT_ID) reloadSettingsFromServer().catch(() => {});
    }
    /* Another window rebranched the session this one is in. The agent is shared,
     * so this page is now showing a branch that is no longer the active one -
     * re-render from the file rather than letting the next turn land on top of a
     * view that has moved (issue #5). */
    else if (msg.bridge === 'session_forked' || msg.bridge === 'session_edited') {
      refreshMessages().catch(() => {});
    }
    /* Windows had no Git Bash, so the bash tool failed until the bridge
     * downloaded Git for Windows and restarted the agent with it on PATH. */
    else if (msg.bridge === 'git_bash') {
      if (msg.ok) toast(msg.restarted ? 'Git Bash installed — the bash tool is ready' : 'Git Bash installed — it will be available after this turn');
      else toast(`Could not install Git Bash automatically: ${msg.error || 'download failed'}`, 'warning');
    }
    /* The bridge found the agent stopped answering and is restarting it. Say so:
     * before this, a wedged agent looked exactly like a slow one, because the
     * controls did nothing and the socket stayed open. The restart re-runs the
     * resume, which re-syncs the page - so this is news that recovers, and it
     * should read that way rather than as a failure to report. */
    else if (msg.bridge === 'agent_wedged') {
      showBanner('warn', `The agent stopped responding (${msg.reason || 'no answer'}). Restarting it…`, 'Reload', () => location.reload());
      toast('The agent stopped responding — restarting it.', 'warning');
    }
    else if (msg.bridge === 'agent_stderr' && msg.text.trim()) console.warn('[pi stderr]', msg.text);
  };
  ws.onclose = () => {
    if (S.ws !== ws || S.wsGen !== wsGen) return;
    // Everything in here is cleanup, and any one step throwing used to skip the
    // reconnect below - leaving the page sitting there disconnected, with the
    // whole UI quietly broken until a manual reload.
    try {
      setConn('off');
      S.isStreaming = false;
      // Connection lost mid-turn: mark any live tool cards as failed so they
      // don't sit on "running…" forever.
      markStuckToolCards('connection lost');
      removeCompactionLive();
      // In-flight RPCs will never get a response — fail them now instead of
      // making callers wait out their full timeout.
      for (const [id, p] of [...S.pending]) {
        S.pending.delete(id);
        p.reject(new Error('connection lost'));
      }
      updateStreamUi();
      showBanner('error', 'Connection to the bridge lost — reconnecting…', 'Retry now', () => connect());
    } catch (e: any) {
      console.warn('reconnect cleanup failed:', e && e.message);
    }
    scheduleReconnect();
  };
  ws.onerror = () => { /* onclose follows */ };
}

export function clearReconnectTimer() {
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  reconnectDelay = 1000;
}

/* Reconnect automatically with backoff — a manual page reload used to be the
 * only way to recover from a dropped connection. onopen re-runs initSession,
 * which re-syncs the whole UI from the bridge, so the desync heals itself. */
export function scheduleReconnect() {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (S.ws && S.ws.readyState === WebSocket.OPEN) return;
    connect();
    reconnectDelay = Math.min(reconnectDelay * 2, 15000);
  }, reconnectDelay);
}

/* Liveness heartbeat.
 *
 * A half-open WebSocket (sleep/wake, an embedded-browser network hiccup) may never fire
 * onclose on its own, leaving the UI frozen on a dead connection - so something
 * has to notice. This used to notice with `get_state`, which goes THROUGH the
 * agent, and that was wrong in a way that caused the very outage it was meant to
 * detect.
 *
 * pi answers one request at a time. Switching session costs it over a second on a
 * long one (the comment on switchToSession has the measurements), so clicking
 * through a list quickly queued several switches and the next get_state waited
 * behind all of them. Past ten seconds the timeout fired, the page concluded the
 * connection was dead and closed its own socket - which rejected every in-flight
 * request with "connection lost", toast per click, and left the bridge with no
 * clients, so it shut the agent down. The page then reconnected to a restarted
 * agent. Reported as "switching fast and the server kind of dies".
 *
 * So the question is asked of the *bridge*, which answers it directly and without
 * touching the agent: an HTTP /api/health is about whether this page can still
 * reach the thing on the other end, which is the actual question. A busy agent is
 * not a dead connection, and this can no longer mistake one for the other. */
/* One heartbeat, as a named function so it can be called directly - the test for
 * this drives it rather than waiting out a 25 second interval. */
export function heartbeat() {
  const ws = S.ws;
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), 8000);
  return fetch(api('/api/health'), { signal: ac.signal, cache: 'no-store' })
    .then((r?: any) => {
      clearTimeout(t);
      if (!r.ok) throw new Error('health ' + r.status);
      return r.json().then(checkBuild).catch(() => {});
    })
    .catch(() => {
      clearTimeout(t);
      // The bridge did not answer at all: the connection is dead, and closing it
      // is what lets the onclose path reconnect.
      try { ws.close(); } catch { /* already closing */ }
    });
}

/* A bridge restart serves a new build. A long-lived tab keeps the old page, and
 * mixing an old page with a new server is how the settings dialog ended up laid
 * out by a stale stylesheet (issue #89). One comparison turns that into a
 * button instead of a mystery. */
export function checkBuild(d?: any) {
  const build = d && d.build;
  if (!build) return;
  /* While looking at another machine the heartbeat asks *that* bridge for its
   * build. Its file timestamps are unrelated to the page this browser is
   * running, so comparing them made the "WebUI was updated" notice appear
   * permanently after switching instances - and reloading could never clear it.
   * Only the bridge that served this page can invalidate it. */
  if (S.remote) return;
  if (!S.pageBuild) { S.pageBuild = build; return; }
  if (build === S.pageBuild || S.buildHintShown) return;
  S.buildHintShown = true;
  showBanner('warn', 'The WebUI was updated - reload to pick up the new build.', 'Reload', () => location.reload());
}
setInterval(heartbeat, 25000);

export function send(...args: any[]) {
  const globalSend = (globalThis as any).send;
  if (typeof globalSend === 'function' && globalSend !== sendReal) return globalSend(...args);
  return sendReal(...args);
}

export function sendReal(obj?: any) {
  if (S.ws && S.ws.readyState === WebSocket.OPEN) S.ws.send(JSON.stringify(obj));
}

/* Resolve when the (re)started agent reports agent_started. */
export let agentReadyWaiters: any[] = [];
export function updatePlainBanner() {
  const b = $('plain-banner');
  if (!b) return;
  b.classList.toggle('hidden', S.agentMode !== 'plain');
}
export function setAgentModeState(mode?: any, fromEvent?: any) {
  const next = mode === 'plain' ? 'plain' : 'normal';
  const changed = S.agentMode !== next;
  S.agentMode = next;
  if (changed && !S.pendingModePath) {
    // The old path described the old process/mode; the new agent reports its
    // own path in get_state. Keeping it would briefly outline the wrong row.
    S.state.sessionFile = null;
    S.state.sessionName = null;
    S.viewSession = null;
  }
  updatePlainBanner();
  if (!changed && !fromEvent) return;
  // switchToSession owns the re-read when it is restarting pi for a particular
  // session; the generic fresh-start handler must not race it with a second init.
  S.plainNeedsInit = !S.pendingModePath;
  if (next === 'plain') toast('Plain chat: no tools, extensions, skills or AGENTS.md');
  else if (fromEvent) toast('Plain chat ended — normal agent restored');
}
export function onAgentStarted() {
  // A fresh agent means the crash banner is stale - it used to sit there until
  // the page was reloaded, even after a successful restart.
  hideBanner();
  refreshCommands().catch(() => {});
  refreshBuiltinCommands().catch(() => {});
  refreshModels().catch(() => {});
  refreshLevels().catch(() => {});
  refreshStats().catch(() => {});
  if (S.pendingModePath) {
    // restartAgentForSession is waiting for this event and re-reads the target
    // session itself; doing it here too would race two get_state calls.
    S.plainNeedsInit = false;
  } else if (S.plainNeedsInit) {
    S.plainNeedsInit = false;
    setTimeout(() => { initSession(false).catch(() => {}); }, 120);
  }
  const w = agentReadyWaiters;
  agentReadyWaiters = [];
  w.forEach((r?: any) => r());
}
export function waitForAgentReady(timeoutMs = 60000) {
  return new Promise((resolve?: any, reject?: any) => {
    const t = setTimeout(() => {
      const i = agentReadyWaiters.indexOf(resolve);
      if (i >= 0) agentReadyWaiters.splice(i, 1);
      reject(new Error('agent did not start in time'));
    }, timeoutMs);
    agentReadyWaiters.push(() => { clearTimeout(t); resolve(); });
  });
}

export function rpc(...args: any[]) {
  const globalRpc = (globalThis as any).rpc;
  if (typeof globalRpc === 'function' && globalRpc !== rpcReal) return globalRpc(...args);
  return rpcReal(...args);
}

export function rpcReal(commandObj?: any, timeoutMs = 120000, id?: any) {
  return new Promise((resolve?: any, reject?: any) => {
    /* `id` lets a caller reserve the request id before sending, which is what
     * lets a streamed response (bash output) be filed before the answer lands.
     * Otherwise the id is allocated here. */
    const reqId = id || `req-${++S.reqId}`;
    commandObj.id = reqId; // exposed so callers can correlate streamed events
    /* The timeout is cleared as soon as the request settles.
     *
     * It used to be left armed no matter what happened, so every answered call
     * kept a live timer and its closure until the deadline passed - and the
     * longest deadline in the app is /compact's ten minutes, which meant a
     * finished compaction still held one. Nothing was ever wiped by it (the
     * callback checks S.pending first), but it is dead weight for up to ten
     * minutes per call, and a leak is easier to prevent than to notice. */
    const timer = setTimeout(() => {
      if (S.pending.has(reqId)) {
        S.pending.delete(reqId);
        reject(new Error(`${commandObj.type}: timed out`));
      }
    }, timeoutMs);
    const settle = (fn?: any) => (v?: any) => { clearTimeout(timer); fn(v); };
    S.pending.set(reqId, { resolve: settle(resolve), reject: settle(reject) });
    send(commandObj);
  });
}


/* Mark every live tool card that is still "running" as failed — the agent
 * exited or the connection dropped, so the command can no longer be running. */
export function markStuckToolCards(label?: any) {
  for (const card of S.toolCards.values()) {
    if (card._timer || card.stateEl.textContent.startsWith('running')) {
      stopCardTimer(card, label);
      card.stateEl.className = 'tool-state error';
    }
  }
}

/* The bridge puts a restarted agent back into the session it was in. It takes a
 * moment, and it is not safely ordered against the commands this page sends on
 * connect: pi answers a get_state that arrives after a switch_session before the
 * switch has finished loading - so the first state this page sees can be the
 * fresh, empty session the agent started in, and the page then looks like the
 * session you were writing in simply vanished. When the bridge says the resume
 * is done, read the state again. It is also the only signal that a session
 * restored after a container restart is ready. */
export async function onSessionResumed(path?: any) : Promise<any> {
  if (!path) return;
  try {
    await rpc({ type: 'get_state' }).then((d?: any) => applyState(d));
    // Always re-read the transcript: a page that connected while the agent was
    // still switching may already hold the right session path while showing the
    // empty transcript of the fresh session the agent started in.
    if (S.viewSession) await switchToSession(path);
    else await refreshMessages();
    refreshSessions(true).catch(() => {});
    // The resume is announced as soon as the switch *starts*: an agent in a
    // container can still be reading a long session when pi answers
    // get_messages, and the answer is then the fresh, empty context it started
    // in - so the page kept an empty transcript until something else re-rendered
    // it. Keep looking for a moment, and stop as soon as there is something.
    for (let attempt = 0; !S.viewSession && attempt < 6 && !chat.children.length; attempt++) {
      await new Promise((r?: any) => setTimeout(r, 350 * (attempt + 1)));
      if (S.isStreaming) break;
      await refreshMessages();
    }
  } catch (e: any) {
    console.warn('could not pick up the resumed session:', e.message);
  }
}

export let lastAgentExitAt = 0;
export let lastAgentExitKey = '';
export function onAgentExit(msg?: any) {
  S.isStreaming = false;
  if (typeof petSetState === 'function') petSetState('error');
  setConn('on');
  // Any tool card still showing "running…" is stuck — the agent is gone.
  markStuckToolCards('interrupted');
  /* The same goes for the terminals menu. A row leaves that map only when
   * something reports the command ending, and only the agent reports it, so the
   * rows and the badge would otherwise outlive the process that owned them.
   *
   * Deliberately NOT done on a dropped connection or on switching sessions, even
   * though those are the other two ways a row can be missed. On a reconnect the
   * bridge and the pi process both survive, so those commands really are still
   * running and clearing the rows would hide them; a session switch likewise
   * leaves another session's command going. Those cases have the stop button's
   * second click instead, which forgets a row on purpose. */
  noteAgentGone();
  removeCompactionLive();
  updateStreamUi(); // live dot, Stop button, ctx poll, view banner
  // The bridge retries a dying child itself. Five identical code-1 exits in a
  // few seconds used to paint five banners over each other; one is enough until
  // the agent starts successfully or the failure changes.
  const key = msg.error || `code:${msg.code}`;
  const now = Date.now();
  if (key === lastAgentExitKey && now - lastAgentExitAt < 60000) return;
  lastAgentExitKey = key;
  lastAgentExitAt = now;
  if (msg.error) {
    showBanner('error', msg.error, 'Retry', () => send({ bridge: 'restart' }));
  } else {
    showBanner('warn', `Agent process exited${msg.code !== undefined ? ` (code ${msg.code})` : ''}.`,
      'Restart agent', () => send({ bridge: 'restart' }));
  }
}

export async function initSession(resumeLast?: any, prefetched?: any, alreadyDrawn?: any, gen?: any) : Promise<any> {
  const epoch = S.instanceGen || 0;
  try {
    /* `gen` is set only by switchToSession. If a newer switch has started since
     * this one, nothing below may be applied: `applyState` takes the session
     * file from get_state, and answering about the wrong session is exactly how
     * the highlight ended up on the wrong row. */
    const stale = () => (S.instanceGen || 0) !== epoch || (gen !== undefined && switchGen !== gen);
    await rpc({ type: 'get_state' }).then((d?: any) => { if (!stale()) applyState(d); });
    if (stale()) return;
    if (resumeLast) await resumeLastSession();
    if (stale()) return;
    // The other instance's face/background loads alongside the transcript; it
    // must not hold up the switch.
    loadRemoteLook().catch(() => {});
    /* The transcript is what the person is waiting for, so it starts first and
     * the rest goes alongside it.
     *
     * This used to be eleven awaits in a row - get_state, models, levels,
     * commands, builtin commands, the transcript, the other instance's face, the
     * fork list, the session list, the stats - so a session switch paid for every
     * one of them before a message was drawn. None of them depend on each other;
     * the transcript was simply in the middle of the queue.
     *
     * `alreadyDrawn` is a session switch that started its render before waiting
     * for pi to move into the session, so there is nothing left to start - only
     * to wait for. */
    const transcript = alreadyDrawn || refreshMessages(prefetched);
    await Promise.all([
      transcript,
      refreshModels(),
      refreshLevels(),
      refreshCommands(),
      refreshBuiltinCommands(),
      refreshSessions(true),
      refreshStats(),
      refreshGoals(),
    ]);
    if (stale()) return;
    loadDraft();
    restoreRunClock();
    S.initialized = true;
  } catch (e: any) {
    if ((S.instanceGen || 0) !== epoch) return;   // old socket was superseded on purpose
    console.error('init failed', e);
    toast(`Init failed: ${e.message}`, 'error');
  }
}

/* A fresh pi process always starts a new empty session; on page load, reopen
 * the session the user was in instead so work continues where it left off. The
 * bridge normally resumes it already, and says so in /api/sessions: in that case
 * this does nothing.
 *
 * Only one situation justifies touching the agent's session here: the agent is
 * in a session other than the one the bridge meant to resume, i.e. the bridge
 * really did start fresh. Anything broader goes wrong in a way that is hard to
 * see. A session has no file until its first message is written, so a chat you
 * just created is absent from the sidebar list - which used to look exactly like
 * a lost session. This function then picked the newest file in the list as a
 * replacement, so sending a message and reloading right away dropped you into
 * whatever session had been written last, quite possibly days old. That is the
 * "my session disappeared" report, and it was this line, not the bridge. */
export async function resumeLastSession() : Promise<any> {
  let d: any;
  try {
    const res: any = await fetch(api('/api/sessions'));
    d = await res.json();
  } catch { return; /* bridge unreachable */ }
  if (d.mode) { S.agentMode = d.mode === 'plain' ? 'plain' : 'normal'; updatePlainBanner(); }
  // A plain-chat agent starts in a fresh session and must never be switched to
  // the remembered normal session on connect.
  if (S.agentMode === 'plain') return;
  const sessions = d.sessions || [];
  const remembered = d.remembered || null;
  const resuming = d.resuming || null;
  const cur = S.state.sessionFile;
  /* Both of these used to compare paths with `===`.
   *
   * Everywhere else in the UI the question "is this the same session" is asked
   * with sameSessionPath(), because the same file can arrive spelled differently
   * (a Windows path next to a POSIX one, a host path next to the container's
   * mapping of it, a different case). With an exact match a spelling difference
   * made `find(cur)` miss the session the agent was *already in*, the guard below
   * fell through, and the page then moved the agent to the remembered session -
   * see the switch guard, which is where that went wrong. */
  const find = (p?: any) => (p ? sessions.find((s?: any) => sameSessionPath(s.path, p, sessions)) || null : null);
  if (!sessions.length) return;
  if (find(cur)) return;                       // on screen and on disk: nothing to do
  /* A reload may never move the agent out of a session it is really in.
   *
   * The remembered session is whatever was written last, and /api/sessions is
   * newest-first, so that is the first row in the sidebar - often a different
   * conversation entirely. Reloading while the agent sat in an older session
   * (one the scan did not return, or returned under another spelling) therefore
   * switched the agent into the newest chat: the transcript on screen no longer
   * matched the session the next prompt would be written to, the context counter
   * dropped to the other session's, and the message looked discarded because it
   * never appeared in the conversation it was typed in.
   *
   * If pi reports a session *file*, that is the answer to "where am I" - keep it.
   * The heuristic below is only for an agent that has no session of its own yet
   * (pi reports the sessions directory), which is the case it was written for.
   * The check sits after the resume branch, because that one switches nothing:
   * it only shows the session the bridge is already putting the agent into. */
  if (!remembered || sameSessionPath(remembered, cur, sessions)) return;   // the bridge is in the session it intended
  let target: any = null;
  try { target = find(localStorage.getItem(lastSessionKey())); } catch { /* private mode */ }
  if (!target) target = find(remembered);
  if (!target) return;                         // nothing to go back to; stay where the agent is
  if (sameSessionPath(target.path, cur, sessions)) return;
  /* The bridge may already be putting the agent back into this very session
   * (its resume is in flight). Switching as well made pi start the session a
   * second time - and an extension that asks a question on session_start, like
   * goal-x's "Resume paused goal?", asked it twice (issue #220). Show the target
   * from its file in the meantime; the bridge's session_resumed announcement
   * re-attaches the live session. */
  if (resuming && (resuming === target.path || resuming === remembered)) {
    S.viewSession = target.path;
    S.viewSubagent = null;
    updateViewBanner();
    return;
  }
  /* Everything past here could only move the agent, so it is the one thing a
   * reload may not do while pi reports a session of its own. The state this page
   * holds may still be stale - a bridge resume that finished a moment ago is the
   * usual reason - and asking pi again is free and changes nothing. */
  try {
    const st: any = await rpc({ type: 'get_state' });
    if (st) applyState(st);
  } catch { /* agent gone or slow: keep what we have */ }
  if (find(S.state.sessionFile)) return;
  if (isSessionFile(S.state.sessionFile)) return;
  /* The agent has no session of its own: pi reports the sessions *directory*.
   * There is nothing here to move it into, and the alternative - asking it for
   * its messages - takes twenty seconds to answer and describes a context the
   * file already describes better. So the last session is shown read-only, which
   * is what it is: the agent is not in it. */
  S.viewSession = target.path;
  S.viewSubagent = null;
  updateViewBanner();
}

/* ── which instance is this page looking at? ──────────────────────────────
 * Switching instances used to navigate this page to the other machine. In a
 * browser that means leaving where you were, and in the packaged app there is no
 * address bar - so a host that is switched off stranded you on a network error
 * with no way back. The local bridge proxies instead (/proxy/<origin>/...), so
 * the page never leaves this origin and the switcher always works.
 *
 * Everything that belongs to the agent follows the instance you are looking at;
 * anything about this machine's own WebUI - its appearance, its network switch -
 * stays local. */
/* Endpoints that belong to *this* machine's WebUI and must never be sent to
 * another instance: the UI settings (appearance, folders, instances, the agent
 * name you edit here), the network switch, the instance card, the font list of
 * this machine, the voice backend (whisper runs here), and the proxy itself. */
/* The session this page should return to belongs to one instance, not to "the
 * app": keep a separate note per instance. */
export function lastSessionKey() {
  return 'piwebui-last-session' + (S.remote ? `@${S.remote}` : '');
}

/* ───────────────────────── state / config refresh ───────────────────────── */

export function applyState(d?: any) {
  const previousSession = (S.state && S.state.sessionFile) || '';
  S.state = d || {};
  if (d) {
    // A different session is a different context. Everything the ring uses to
    // keep one turn's number from walking backwards describes the old context,
    // so it must go before the first stats answer for the new one arrives.
    if (d.sessionFile && previousSession && !S.viewSession
        && !sameSessionPath(previousSession, d.sessionFile, S.sessionsList || [])) {
      resetContextForSession();
    }
    // Remember which session this browser is in, so a reload can get back to
    // it even if the bridge has no record (see resumeLastSession).
    if (d.sessionFile) {
      try { localStorage.setItem(lastSessionKey(), d.sessionFile); } catch { /* cache only */ }
    }
    if (d.sessionName) {
      /* The topbar name is a visible display surface (issue #8), so the value
       * and its tooltip go through the same redaction as the sidebar and title. */
      const shown = redactText(d.sessionName);
      $('session-name').value = shown;
      $('session-name').title = shown ? `${shown} — click to rename` : 'Click to rename';
      S.newSessionPending = false;
    }
    // otherwise the derived session name (first user message) fills in via refreshSessions
    updateDocumentTitle();
    if (d.isStreaming !== undefined) S.isStreaming = d.isStreaming;
    if (d.model && d.model.id) syncSelect($('model-select'), `${d.model.provider}||${d.model.id}`);
    if (d.thinkingLevel) syncSelect($('thinking-select'), d.thinkingLevel);
    /* The list of thinking levels belongs to the MODEL. syncing the current
     * level into the select is not enough: after a switch the picker still
     * offered the previous model's levels, so a model with no reasoning kept a
     * menu of five levels that all failed, and a model with the full ladder
     * offered only "off" until something unrelated refreshed it.
     *
     * Done here rather than at each call site because this is the one place
     * every path goes through - the picker, /model, the llama.cpp fix, the
     * agent switching by itself. And done on a *change*, because a state sync
     * happens constantly during a turn. */
    if (d.model && d.model.id) {
      const key = `${d.model.provider}||${d.model.id}`;
      if (key !== S.stateModelKey) {
        S.stateModelKey = key;
        levelsForModel();
      }
    }
    updateStreamUi();
    // Reconnect while a run is already going: the feed should be open too.
    if (d.isStreaming) autoOpenShortsIfEnabled();
  }
}

/* The thinking levels for a model that has just become current.
 *
 * pi reports the new model's levels from its own config, and it has not always
 * finished applying a `set_model` when that call returns - so the first read
 * can still be the old model's, which is exactly the stale menu this is here to
 * fix. Read again once pi has had a moment, and drop the result if the model
 * changed again in the meantime so a quick A -> B -> C does not land on A's
 * levels. */
export let levelsRetryTimer: any = null;
export function levelsForModel() {
  refreshLevels().catch(() => {});
  if (levelsRetryTimer) clearTimeout(levelsRetryTimer);
  levelsRetryTimer = setTimeout(() => {
    levelsRetryTimer = null;
    refreshLevels().catch(() => {});
  }, 700);
}

/* ── pretty selects ──────────────────────────────────────────────────────
 * The settings still used the browser's own <select>, which looks nothing like
 * the dropdown the model picker opens. Each one keeps its element (every handler
 * and every `sel.value = x` in the app goes on working) but shows a button that
 * opens the shared menu instead - and the button's label follows the element,
 * including changes made from code, via a property hook. */
export function prettySelect(sel?: any) {
  if (!sel || sel._pretty) return;
  sel._pretty = true;
  const btn = el('button', 'btn pill pretty-select');
  btn.type = 'button';
  const label = () => {
    const o = sel.selectedOptions && sel.selectedOptions[0];
    const text = (o && o.textContent) || (sel.options[0] && sel.options[0].textContent) || '(none)';
    btn.textContent = text.trim();
    btn.title = text.trim();
    btn.classList.toggle('disabled', !!sel.disabled);
    btn.disabled = !!sel.disabled;
  };
  const open = (force?: any) => {
    const items = [...sel.options].map((o?: any) => ({
      label: (o.textContent || '').trim(),
      // The default-model picker's values are internal "provider||id" keys;
      // showing them as the row hint looked like the provider and model name
      // were leaking into the label (issue #58). The option text is enough.
      hint: sel.id === 'set-default-model' ? '' : (o.value && o.value !== o.textContent ? o.value : ''),
      active: o.value === sel.value,
      onPick: () => {
        sel.value = o.value;
        sel.dispatchEvent(new Event('change', { bubbles: true }));
        label();
      },
    }));
    openMenu(btn, items, {
      title: (btn.getAttribute('data-title') || sel.title || 'choose').toLowerCase(),
      width: 360,
      force,
      /* A long list gets a search box instead of a scrollbar. The TTS voice list
       * is what made this worth doing generally: a machine with a cloud TTS
       * backend reports well over a hundred voices, and scrolling that select is
       * miserable (issue #2). A threshold rather than a list of ids, so the next
       * long menu is covered without another change here. Short lists keep the
       * plain dropdown - a search box over four options is noise.
       *
       * The default-model picker is the exception, and it has to be: it always had
       * a search box, however short the list, because the point of it is choosing
       * from everything the provider offers and a provider can easily report six
       * models. Gating that behind the same threshold would have taken the search
       * box away from the one picker that was always meant to have it. */
      search: sel.id === 'set-default-model'
        ? 'search models…'
        : (items.length >= MENU_SEARCH_MIN ? 'search…' : undefined),
    });
  };
  /* The TTS voice list is fetched when *this* dropdown is opened, never when the
   * settings dialog opens.
   *
   * speechSynthesis.getVoices() can block for a second or more the first time it
   * is called (Firefox starts its speech service there). Filling the select when
   * the dialog opened put that stall right after showModal(), so closing the
   * dialog - or anything else - waited for the speech service. The menu opens at
   * once with a note, the list is fetched off that click, and the menu reopens
   * with the voices. */
  btn.onclick = (e?: any) => {
    e.stopPropagation();
    if (sel.id === 'set-tts-voice' && !ttsVoicesReady()) {
      openMenu(btn, [{ label: 'loading voices…', hint: 'the speech service can take a moment' }], { title: 'voices', width: 360, force: true });
      setTimeout(() => { populateTtsVoiceSelect(); open(true); }, 0);
      return;
    }
    open();
  };
  // keep the label right when the app sets the value itself
  try {
    const proto: any = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
    Object.defineProperty(sel, 'value', {
      configurable: true,
      get() { return proto.get.call(sel); },
      set(v?: any) { proto.set.call(sel, v); label(); },
    });
  } catch { /* a browser without the descriptor: the label still follows the user */ }
  sel.addEventListener('change', label);
  sel.classList.add('pretty-source');
  // Inside a wrapper, so the pair of them is ONE cell of the settings grid: a
  // button inserted next to the select added a second cell and shifted every
  // label/control pair below it (which is what scrambled the settings layout).
  const wrap = el('span', 'pretty-wrap');
  sel.parentNode.insertBefore(wrap, sel);
  wrap.appendChild(sel);
  wrap.appendChild(btn);
  label();
  /* Issue #216: the <select> itself is not what the reader sees - the
   * button in the wrapper is. Code that hides a control does `classList.toggle
   * ('hidden')` on the select (the TTS backend hides the Fish model list that
   * way), and that left the button on screen for every backend. Mirror the
   * select's visibility onto the wrapper so "hidden" means the control the
   * reader can actually click. */
  const syncHidden = () => wrap.classList.toggle('hidden', sel.classList.contains('hidden'));
  syncHidden();
  try {
    new MutationObserver(syncHidden).observe(sel, { attributes: true, attributeFilter: ['class'] });
  } catch { /* no MutationObserver: the initial sync still applies */ }
}

/* Every plain dropdown in the settings dialog, once. */
export function prettifySettingsSelects() {
  const root = $('settings-dialog');
  if (!root) return;
  for (const sel of root.querySelectorAll('select')) {
    if (sel.id === 'model-select' || sel.id === 'thinking-select') continue;
    prettySelect(sel);
  }
}

export function syncSelect(sel?: any, value?: any) {
  if (value && [...sel.options].some((o?: any) => o.value === value)) sel.value = value;
  if (sel && sel.id === 'model-select') updateModelBtn();
  if (sel && sel.id === 'thinking-select') updateThinkingBtn();
}

/* What is highlighted right now. selection.toString() returns an empty string in
 * some frames even when a range is set, so fall back to the range itself. */
export function selectedText() {
  try {
    const sel = window.getSelection && window.getSelection();
    if (!sel || !sel.rangeCount) return '';
    const t = String(sel) || (sel.getRangeAt(0) && sel.getRangeAt(0).toString()) || '';
    return t.trim();
  } catch { return ''; }
}

/* Clipboard with feedback. writeText only works on a secure origin and can be
 * rejected, which used to leave the copy buttons doing nothing at all. */
export async function copyText(text?: any, okMsg = 'Copied') : Promise<any> {
  try {
    await navigator.clipboard.writeText(text);
    toast(okMsg);
  } catch {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      toast(okMsg);
    } catch { toast('Could not copy to the clipboard', 'error'); }
  }
}

/* ── shared dropdown menu ─────────────────────────────────────────────────
 * The model picker's look - search box, scrollable rows, groups, accent on the
 * current entry - reused for the thinking levels, the session and turn context
 * menus and the instance switcher, so they all behave the same way. */

/* ── provider retry state (issue #83) ────────────────────────────────────
 * pi retries a failed provider call itself and reports each attempt; this bar
 * is that state, with Cancel sending abort_retry - pi's own command. */
export function renderRetryBar(msg?: any) {
  const bar = $('retry-bar');
  if (!bar) return;
  const secs = Math.max(1, Math.round((msg.delayMs || 0) / 1000));
  bar.innerHTML = '';
  bar.classList.remove('hidden');
  bar.appendChild(el('span', null, `retrying (${msg.attempt || 1}/${msg.maxAttempts || '?'}) in ${secs}s — ${msg.errorMessage || 'provider call failed'}`));
  const cancel = el('button', 'btn small', 'cancel retry');
  cancel.title = 'Send abort_retry: stop waiting for the provider and let this turn fail now';
  cancel.onclick = async () => {
    cancel.disabled = true;
    try { await rpc({ type: 'abort_retry' }); toast('Retry cancelled'); }
    catch (e: any) { toast(e.message, 'error'); }
    clearRetryBar();
  };
  bar.appendChild(cancel);
}
export function clearRetryBar() {
  const bar = $('retry-bar');
  if (!bar) return;
  bar.classList.add('hidden');
  bar.innerHTML = '';
}


export async function refreshLevels() : Promise<any> {
  try {
    const d: any = await rpc({ type: 'get_available_thinking_levels' });
    S.levels = asArray(d, 'levels');
    const sel = $('thinking-select');
    sel.innerHTML = '';
    (S.levels.length ? S.levels : ['off']).forEach((lv?: any) => {
      // The button shows the bare level ("off", "low"); the description is for
      // the dropdown only.
      const o = el('option', null, lv);
      o.value = lv;
      sel.appendChild(o);
    });
    if (S.state.thinkingLevel) syncSelect(sel, S.state.thinkingLevel);
    updateThinkingBtn();
  } catch { /* ignore */ }
}

export async function refreshCommands() : Promise<any> {
  try {
    const d: any = await rpc({ type: 'get_commands' });
    S.commands = asArray(d, 'commands');
  } catch { S.commands = []; }
}

/* Built-in slash commands (like /compact, /new) aren't returned by the agent's
 * get_commands RPC — the bridge reads them from the installed pi package so the
 * menu stays current automatically as pi adds commands. */
export async function refreshBuiltinCommands() : Promise<any> {
  try {
    const d: any = await fetch(api('/api/builtin-commands')).then((r?: any) => r.json());
    S.builtinCommands = Array.isArray(d.commands) ? d.commands : [];
  } catch { S.builtinCommands = []; }
}

/* The fork list, fetched at most once per session and never blocking.
 *
 * This is the single most expensive thing a session switch asked pi for: on a
 * 5441-message session `get_fork_messages` plus `get_tree` took 1.86 seconds, and
 * it sat in front of the transcript, so the switch waited nearly two seconds
 * before a single message was drawn. It is also the *least* urgent thing on the
 * page - nothing shows it until a message is right-clicked, which is seconds
 * later at the earliest.
 *
 * So it runs alongside the transcript instead of in front of it, and is shared:
 * `refreshMessages` and `stampForkIds` used to each start their own, which meant
 * two of the 1.86 seconds per switch. */
export let forkInFlight: any = null;

export function setForkInFlight(v: any): void { forkInFlight = v; }
export let forkSessionKey: any = null;

export function setForkSessionKey(v: any): void { forkSessionKey = v; }
/* Ask for the forkable list, at most one request at a time.
 *
 * The guard used to hold on to the *settled* promise: the first call (at
 * connect, on an empty session) answered "nothing yet", and every later call
 * for the same session got that same finished promise back - so the list stayed
 * empty for the whole session and editing a message found no fork point at all
 * ("does nothing"). Only an in-flight request is reused now; a settled one is
 * forgotten, and the next turn (or stampForkIds) asks again. */
export function ensureForkable() {
  const key = `${S.state.sessionFile || ''}|${S.viewSession || ''}`;
  if (forkInFlight && forkSessionKey === key) return forkInFlight;
  forkSessionKey = key;
  const mine = refreshForkable()
    .then(() => { resetForkQueue(); })
    .catch(() => { /* the fork buttons simply stay out until it can be asked again */ });
  forkInFlight = mine;
  mine.finally(() => { if (forkInFlight === mine) forkInFlight = null; });
  return mine;
}

/* The list of messages that can be forked from - cheap, and asked for whenever
 * a turn settles so the rows can carry their ids. */
export async function refreshForkable() : Promise<any> {
  try {
    const d: any = await rpc({ type: 'get_fork_messages' }, 15000);
    S.forkable = asArray(d, 'messages');
  } catch { S.forkable = []; }
  S.forkEntries = (S.forkable || []).map((f?: any) => ({ entryId: f.entryId, text: f.text }));
}

/* Fork ids must come from the *active branch*: the session file also holds the
 * abandoned branches of earlier forks, so walking it in file order shifted every
 * id after the first fork, and right-clicking a turn forked somewhere else. The
 * tree plus leafId gives exactly the conversation on screen.
 *
 * Asked for **only when someone is about to fork**, and time-boxed. On a long
 * session the tree is a big answer: fetching it on every settled turn (and every
 * reload) meant parsing megabytes on the page's main thread several times a
 * minute - which is what made the liveness heartbeat time out, close the socket
 * and re-render the whole chat, over and over. A fork is a deliberate act; the
 * cheap list is enough until then. */
export function ensureForkTree() {
  if (forkTreeInFlight) return forkTreeInFlight;
  forkTreeInFlight = (async () => {
    try {
      const d: any = await rpc({ type: 'get_tree' }, 15000);
      const path = leafPath(d && d.tree, d && d.leafId);
      const users = path
        .filter((e?: any) => e && e.message && e.message.role === 'user')
        .map((e?: any) => ({ entryId: e.id, text: (e.message.content || []).filter((c?: any) => c.type === 'text').map((c?: any) => c.text).join(' ') }));
      if (users.length) S.forkEntries = users;
      /* The assistant turns too, each with the entry before it. Same answer, no
       * extra round trip - and it is the only place an agent response's own entry
       * id can be had, because get_fork_messages lists user messages only
       * (issue #5). */
      const assistants = path
        .filter((e?: any) => e && e.message && e.message.role === 'assistant')
        .map((e?: any) => ({
          entryId: e.id,
          parentId: e.parentId || null,
          text: (e.message.content || []).filter((c?: any) => c.type === 'text').map((c?: any) => c.text).join(' '),
        }));
      S.assistantEntries = assistants;
    } catch { /* the cheap list stands: forking still works, ids may be the file's order */ }
    resetForkQueue();
  })().finally(() => { forkTreeInFlight = null; });
  return forkTreeInFlight;
}
export let forkTreeInFlight: any = null;

/* The entries from the root down to the current leaf - the active branch. */
export function leafPath(tree?: any, leafId?: any) {
  if (!Array.isArray(tree)) return [];
  // Iterative on purpose: a long session's branch is one node deep per message,
  // and the recursive version blew the call stack on big sessions - which pi
  // reported as "Agent error (get_tree): Maximum call stack size exceeded" at
  // the start of every turn.
  const seen: Set<any> = new Set();
  const stack: any[] = [];
  for (let i = tree.length - 1; i >= 0; i--) stack.push({ node: tree[i], path: [] });
  while (stack.length) {
    const { node, path } = stack.pop();
    if (!node || seen.has(node)) continue;
    seen.add(node);
    const next: any[] = [...path, node.entry];
    if (node.entry && node.entry.id === leafId) return next;
    const kids = node.children || [];
    for (let i = kids.length - 1; i >= 0; i--) stack.push({ node: kids[i], path: next });
  }
  return [];
}

/* One generation for context-stat answers. A session switch starts a new one
 * before it asks for anything, so a slow reply about the session the reader
 * just left cannot land last and put its number back on screen. */
export let ctxStatsSeq = 0;

/* Drop the ring's memory of the context. Called whenever the session the ring
 * describes changes (a switch, a new chat, an agent that moved by itself): the
 * high-water marks belong to the context that was on screen a moment ago, not
 * the one that is arriving. */
export function resetContextForSession() {
  ctxStatsSeq++;
  resetCtxHighWater();
  S.ctxStats = null;
  setCtxRing(null);
}

export async function refreshStats() : Promise<any> {
  const seq = ++ctxStatsSeq;
  try {
    const d: any = await rpc({ type: 'get_session_stats' });
    if (seq !== ctxStatsSeq) return;
    const cost = d && d.cost && d.cost.total != null ? Number(d.cost.total) : null;
    setText($('stat-cost'), cost != null
      ? `$${cost < 0.01 ? cost.toFixed(4) : cost.toFixed(3)}`
      : '');
    /* While another session is on screen the agent's stats are not the stats of
     * what the reader is looking at. The read-only view sets the ring from that
     * session's own transcript; a poll must not put the agent's number back. */
    if (S.viewSession) { updateTotals(); return; }
    let cu = d && d.contextUsage;
    const rawTokens = cu && cu.tokens != null ? cu.tokens : null;
    // While a turn is in flight the live number is anchored to the last real
    // count; let that anchor advance as pi reports usage between messages.
    if (S.isStreaming && rawTokens != null) {
      S.ctxBaseTokens = Math.max(S.ctxBaseTokens || 0, rawTokens);
    }
    // The 1s poll would otherwise pull the ring back to a stale base every tick
    // (the "jumping back" sawtooth), so the displayed count only climbs while a
    // turn is in flight and the authoritative value settles it at the end.
    if (S.isStreaming && cu && cu.tokens != null && S.ctxDisplayTokens != null && cu.tokens < S.ctxDisplayTokens) {
      cu = { ...cu, tokens: S.ctxDisplayTokens, percent: cu.contextWindow ? (S.ctxDisplayTokens / cu.contextWindow) * 100 : null };
    }
    setCtxRing(cu);
  } catch { /* ignore */ }
  updateTotals();
}

/* What the context looked like when a session was last written.
 *
 * A read-only session cannot ask pi for get_session_stats - pi has one session
 * loaded and it is the agent's, not this file. The file does carry the answer
 * the old session gave: every assistant message records the usage that produced
 * it, and totalTokens is the context it ran against. The newest such record is
 * therefore a real count, not an estimate; messages written after it are
 * estimated at the same chars-per-token ratio the live ring uses.
 *
 * This exists because switching to another session during a turn only changes
 * the view - the agent keeps running where it is - and leaving the old ring on
 * screen made it look as if the click had done nothing (and made the counter
 * disagree with the transcript under it). */
export function contextForSession(messages?: any, compactions?: any) {
  const list = Array.isArray(messages) ? messages : [];
  let at = -1;
  let tokens: any = null;
  let model: any = null;
  for (let i = 0; i < list.length; i++) {
    const m = list[i];
    if (!m || m.role !== 'assistant' || !m.usage) continue;
    const t = usageContextTokens(m.usage);
    if (t == null) continue;
    at = i;
    tokens = t;
    model = m;
  }
  if (tokens == null) {
    /* A session that was compacted and then never answered has no usage to
     * read, but the compaction itself recorded the post-compaction size. */
    const marks = Array.isArray(compactions) ? compactions : [];
    const last = marks[marks.length - 1];
    if (last && last.estimatedTokensAfter != null) {
      tokens = Number(last.estimatedTokensAfter);
      at = list.length;
    }
  }
  if (tokens == null) return null;
  let chars = 0;
  for (let i = at + 1; i < list.length; i++) chars += messageChars(list[i]);
  if (chars) tokens += Math.max(1, Math.round(chars / (S.tokPerChar || 4)));
  const known = model && model.id
    ? (S.models || []).find((x?: any) => x && x.id === model.id && (!model.provider || x.provider === model.provider))
      || (S.models || []).find((x?: any) => x && x.id === model.id)
    : null;
  const win = (known && known.contextWindow)
    || (S.state && S.state.model && S.state.model.contextWindow)
    || S.ctxWindow
    || null;
  if (!win) return null;
  return {
    tokens,
    contextWindow: win,
    percent: Math.max(0, Math.min(100, (tokens / win) * 100)),
  };
}

/* Draw the read-only session's context in the ring. Only that session's own
 * history may feed it; see contextForSession(). */
export function showViewedContext(messages?: any, compactions?: any) {
  if (!S.viewSession) return;
  resetCtxHighWater();
  const cu = contextForSession(messages, compactions);
  if (cu) setCtxRing(cu);
  else setCtxRing(null);
}

/* context-usage progress ring + "[used/max]ctx" label.
 * cu = { tokens, contextWindow, percent } from get_session_stats. After a
 * compaction the agent reports tokens:null until the next LLM response, in
 * which case the ring and label show a dash instead of a stale number.
 * While the model streams, liveCtxRing() feeds an estimate on top of the last
 * authoritative number so the ring fills in real time. */
/* Write to the DOM only when the value actually changed.
 *
 * Setting textContent - even to the string it already holds - replaces the text
 * node, and a fresh node is re-shaped and re-measured from scratch. That is what
 * issue #2 turned out to be: the context label was rewritten up to twelve times
 * a second while streaming and once a second from the stats poll, and every so
 * often the re-shaped run landed 2px lower than the one before it, with the
 * identical text. Measured from the recording attached to the issue: the ring,
 * the token counters and the turn clock are static to the pixel, and the label's
 * ink flips between y=42..61 and y=44..63 - same 19px of ink, same glyphs
 * (shifting one frame up 2px makes it match the other to within 0.9 of its own
 * same-state control), just displaced. So it was never the numbers changing; it
 * was the element being rewritten with the numbers unchanged.
 *
 * Comparing first costs one string comparison and removes the churn entirely. */
export function setText(el?: any, value?: any) {
  if (el && el.textContent !== value) el.textContent = value;
}
export function setAttr(el?: any, name?: any, value?: any) {
  if (el && el.getAttribute(name) !== value) el.setAttribute(name, value);
}

/* The ring's high-water marks, dropped whenever the context is replaced.
 *
 * All three exist to stop the ring walking backwards DURING a turn - the agent's
 * own count comes back a little differently each time it is asked, so polling it
 * mid-turn used to make the ring tick down and climb again. Each of them is a
 * statement about the context as it is right now, and a compaction replaces that
 * context wholesale, so after one they are all describing something that no
 * longer exists.
 *
 * Left in place they do worse than nothing: ctxTurnPeak is only cleared on
 * agent_start, so a compaction that happens mid-turn leaves the pre-compaction
 * peak behind, and the clamp in setCtxRing reads it as a floor and pushes the
 * post-compaction estimate straight back up to it. Which is issue #48 exactly as
 * reported - "right after compaction the counter stays the same" - and it is why
 * that check first failed with 26.7K where the compaction had said 25.6K. */
export function resetCtxHighWater() {
  S.ctxTurnPeak = 0;
  S.ctxDisplayTokens = null;
  S.ctxBaseTokens = null;
}

/* The ring's elements and circumference do not change; looking them up on
 * every paint (12/s while streaming) forced style work for nothing. */
export let ctxRingCache: any = null;
export function ctxRingParts() {
  if (ctxRingCache) return ctxRingCache;
  const fg = $('ctx-ring-fg');
  if (!fg) return null;
  ctxRingCache = {
    fg,
    txt: $('ctx-ring-text'),
    label: $('ctx-label'),
    wrap: fg.closest('.ctx-ring'),
    C: 2 * Math.PI * parseFloat(fg.getAttribute('r')),
  };
  return ctxRingCache;
}

export function setCtxRing(cu?: any, store = true) {
  // The window is remembered apart from the stats object it arrives in.
  // compaction_start nulls S.ctxStats on purpose - the count is about to be
  // meaningless - but the window has not changed, and showCompactionEstimate()
  // needs it a moment later to display the post-compaction size.
  if (cu && cu.contextWindow) S.ctxWindow = cu.contextWindow;
  if (store) S.ctxStats = cu && cu.tokens != null && cu.contextWindow ? { ...cu } : null;
  // The agent's own count comes back a little differently each time it is asked
  // (it recounts the conversation as tool results land), so polling it during a
  // turn made the ring and the label tick down and then climb again - a
  // sawtooth. Within one turn the number only goes up.
  if (cu && cu.tokens != null) {
    const peak = Math.max(S.ctxTurnPeak || 0, cu.tokens);
    S.ctxTurnPeak = peak;
    if (S.isStreaming && peak > cu.tokens) cu = { ...cu, tokens: peak, percent: cu.contextWindow ? (peak / cu.contextWindow) * 100 : cu.percent };
  }
  const parts = ctxRingParts();
  if (!parts) return;
  const { fg, txt, label, wrap, C } = parts;
  const tokens = cu && cu.tokens;
  const max = cu && cu.contextWindow;
  if (tokens == null || !max) {
    // Unknown or just compacted: dash + empty ring.
    setText(txt, '–');
    setAttr(fg, 'stroke-dasharray', '0 999');
    wrap.title = 'Context unknown — waiting for the next response';
    wrap.classList.remove('warn', 'critical');
    setText(label, ctxLabel('–', '–'));
    S.ctxDisplayTokens = null;
    return;
  }
  const p = cu.percent != null
    ? Math.max(0, Math.min(100, cu.percent))
    : Math.max(0, Math.min(100, (tokens / max) * 100));
  S.ctxDisplayTokens = tokens;
  setAttr(fg, 'stroke-dasharray', `${(C * p / 100).toFixed(1)} ${C.toFixed(1)}`);
  setText(txt, p >= 10 ? String(Math.round(p)) : p.toFixed(1));
  const title = `Context: ${formatTok(tokens)} / ${formatTok(max)} tokens (${p.toFixed(1)}%)`;
  if (wrap.title !== title) wrap.title = title;
  wrap.classList.toggle('warn', p >= 75 && p < 90);
  wrap.classList.toggle('critical', p >= 90);
  if (label) {
    /* The number as it is: no reservation, no padding.
     *
     * This comment used to say the label "pads its own text to a fixed width",
     * which it never did, and it has been corrected rather than implemented. The
     * padding idea came from wanting the counter's box to be a constant width so
     * the token counters after it could not shuffle - but padding here is written
     * as spaces, and the element is `white-space: nowrap`, so any run of spaces
     * collapses and the padding would do nothing at all. Reserving the width in
     * CSS was tried (`min-width: 19ch`) and removed on purpose: the reserve was
     * wider than almost every real value, which left a visible hole between the
     * counter and the token counter, and it is the worse of the two looks.
     *
     * What was NOT acceptable - the counter itself jumping - is fixed above by
     * not rewriting the text node when the text has not changed. */
    const used = formatTok(tokens) || '';
    const room = formatTok(max) || '';
    setText(label, ctxLabel(used, room));
  }
}

/* Estimate the in-flight context growth (≈4 chars/token) and add it to the
 * last authoritative stats so the ring climbs while the model writes. The
 * base is the high-water mark, not the raw authoritative number: when a new
 * assistant message starts its estimate restarts at 0, and using the raw
 * base would visibly snap the ring back down. */
/* Character count of a message's content, mirroring pi's own estimator
 * (text + thinking + tool-call name and arguments). */
export function messageChars(m?: any) {
  if (!m || !Array.isArray(m.content)) return 0;
  let chars = 0;
  for (const block of m.content) {
    if (block.type === 'text' && block.text) chars += block.text.length;
    else if (block.type === 'thinking' && block.thinking) chars += block.thinking.length;
    else if (block.type === 'toolCall') chars += (block.name || '').length + JSON.stringify(block.arguments || {}).length;
  }
  return chars;
}

/* Total tokens a usage record implies - the same sum pi's
 * calculateContextTokens() does (totalTokens when the provider sends it). */
export function usageContextTokens(u?: any) {
  if (!u) return null;
  if (u.totalTokens) return u.totalTokens;
  const sum = (u.input || 0) + (u.output || 0) + (u.cacheRead || 0) + (u.cacheWrite || 0);
  return sum > 0 ? sum : null;
}

/* The context ring during a turn.
 *
 * Prefer real numbers: once the provider reports usage for the message in
 * flight, its prompt count is the context, so base + output is exact (pi will
 * report the same value when the message ends). Only while no usage has
 * arrived yet do we fall back to an estimate, and that estimate is calibrated
 * from the tokens-per-character the session has actually shown so far instead
 * of a fixed chars/4 guess. Both paths are clamped so the ring never walks
 * backwards mid-turn. */
export function liveCtxRing(estimatedExtra?: any) {
  if (S.viewSession || !S.ctxStats) return;
  const b = S.ctxStats;
  const peak = S.ctxTurnPeak || 0;
  let tokens: any;
  const real = usageContextTokens(S.live && S.live.lastUsage);
  if (real != null) {
    tokens = Math.max(real, S.ctxBaseTokens || 0, S.ctxDisplayTokens || 0, peak);
  } else {
    const estimate = (S.ctxBaseTokens != null ? S.ctxBaseTokens : (b.tokens || 0)) + (estimatedExtra || 0);
    tokens = Math.max(estimate, S.ctxDisplayTokens || 0, peak);
  }
  setCtxRing({ ...b, tokens, percent: b.contextWindow ? (tokens / b.contextWindow) * 100 : null }, false);
}

/* Tokens per character, measured from messages that already have real usage.
 * Used only for the first moments of a message, before usage arrives. */
export function noteTokenRatio(usage?: any, chars?: any) {
  if (!usage || !chars || chars < 200) return;
  const out = usage.output || 0;
  if (!out) return;
  const ratio = out / chars;
  if (!(ratio > 0.05 && ratio < 2)) return;   // nonsense values stay out
  S.tokPerChar = S.tokPerChar ? S.tokPerChar * 0.7 + ratio * 0.3 : ratio;
}

/* session totals (↑ read / ↓ write) summed from assistant message usage */
export function updateTotals() {
  setText($('stat-tokens'), `↑ ${formatTok(S.totals.read) ?? 0} · ↓ ${formatTok(S.totals.write) ?? 0}`);
}

/* ───────────────────────── chat rendering ───────────────────────── */

/* The conversation scrolls in #chat-scroll (see the stylesheet): the scrollbar
 * reaches the bottom of the window and does not move when the composer grows.
 * Everything that measures or moves the reading position goes through this. */
export function chatScroller() { return $('chat-scroll') || chat; }

export function atBottom(slack = 60) {
  const sc = chatScroller();
  return sc.scrollHeight - sc.scrollTop - sc.clientHeight < slack;
}
/* Re-enabling follow is stricter than asking "near the bottom": a slow touchpad
 * scroll can stop 40 px short, and treating that as the bottom re-pins the view
 * under the reader's fingers. Only the actual end counts. */
const BOTTOM_EPSILON = 2;

/* Where does a transcript node go? Normally the chat. While another session is
 * on screen the agent's own output must not be mixed into it - that is why a turn
 * running in the background used to appear in whatever session you were reading.
 * It waits in a detached fragment until you switch back. transcriptTarget is set
 * while a transcript is rebuilt for display, so re-rendering the session you are
 * looking at still lands in the chat. */
export let transcriptTarget: any = null;

export function setTranscriptTarget(v: any): void { transcriptTarget = v; }
export function transcriptHost() {
  if (transcriptTarget) return transcriptTarget;
  if (S.renderInto) return S.renderInto;   // an older batch, being built off-screen
  if (!S.viewSession) return chat;
  const keep = S.liveDetached && S.liveDetached.frag ? S.liveDetached.frag : document.createDocumentFragment();
  S.liveDetached = { path: S.state.sessionFile, frag: keep };
  return keep;
}

export function scrollBottom(force?: any) {
  if (!force && transcriptTarget && transcriptTarget !== chat) return; // nothing was added to what you see

  if (!force && S.liveDetached) return; // the live view is parked; don't scroll the visible session
  if (!force && S.userScrolling) return; // never pin from under an active wheel/touch gesture
  if (force || S.stickToBottom) {
    lastProgrammaticScroll = Date.now();
    const sc = chatScroller();
    sc.scrollTop = sc.scrollHeight;
  }
}
export let lastProgrammaticScroll = 0;
export let userScrollIdle = 0;
export let readingSaveTimer: any = null;
export function saveReadingSoon() {
  if (readingSaveTimer) clearTimeout(readingSaveTimer);
  readingSaveTimer = setTimeout(() => { readingSaveTimer = null; saveReading(); }, 400);
}
chatScroller().addEventListener('scroll', saveReadingSoon);
chatScroller().addEventListener('scroll', updateJumpTop, { passive: true });
window.addEventListener('pagehide', saveReading);

/* A native scrollbar drag does not fire wheel/touch events, so mark a pointer
 * that starts on the scroller's own scrollbar as intent. Content clicks target
 * descendants and must not count. */
export let scrollbarIntent = false;
export function noteScrollbarIntent(e?: any) {
  const sc = chatScroller();
  const box = sc.getBoundingClientRect();
  if (e.target === sc && (e.clientX >= box.left + sc.clientWidth || e.clientY >= box.top + sc.clientHeight)) {
    scrollbarIntent = true;
  }
}
chatScroller().addEventListener('pointerdown', noteScrollbarIntent, { passive: true });
chatScroller().addEventListener('mousedown', noteScrollbarIntent, { passive: true });
window.addEventListener('pointerup', () => {
  if (!scrollbarIntent) return;
  scrollbarIntent = false;
  if (atBottom(BOTTOM_EPSILON)) S.stickToBottom = true; // dragged back to the bottom → follow again
}, { passive: true });
window.addEventListener('pointercancel', () => { scrollbarIntent = false; }, { passive: true });

export let lastScrollTop = 0;
chatScroller().addEventListener('scroll', () => {
  const sc = chatScroller();
  const gap = sc.scrollHeight - sc.scrollTop - sc.clientHeight;
  const moved = sc.scrollTop - lastScrollTop;   // signed: up is negative
  lastScrollTop = sc.scrollTop;
  /* Only an explicit wheel/touch/scrollbar gesture may unfollow. A scroll we
   * did not ask for is normally the browser reacting to a layout change above
   * the viewport: content-visibility realizing an off-screen message, scroll
   * anchoring correcting for a tool card, or our own pin landing a frame
   * early. Treating those as a user scroll is what randomly stopped following
   * in long tool-heavy sessions (issue #266). If we were at the bottom, stay
   * there. */
  if (!S.userScrolling && !scrollbarIntent) {
    if (S.stickToBottom) { scrollBottom(); return; }
    /* Back at the bottom without a gesture flag: re-engage (issue #14).
     *
     * Following was re-armed in exactly one place - the gesture branch below -
     * and that branch needs S.userScrolling or scrollbarIntent to be set. A
     * scroll that arrived any other way left stickToBottom false for the rest of
     * the session, so a reply that was still streaming stopped following for
     * good. Measured before this change with verify/repro-14.js: scrollTop put
     * at the bottom, a scroll event, twelve more chunks streamed - the view did
     * not move by a pixel, and stickToBottom was still false.
     *
     * This cannot reintroduce #266. That regression was following *stopping* at
     * random, because a layout change above the viewport was read as a user
     * scroll. This only ever sets the flag to true, and only when the view
     * already is at the bottom, so it cannot pull a reader off the thing they
     * are reading. */
    if (atBottom(BOTTOM_EPSILON)) { S.stickToBottom = true; scrollBottom(); }
    return;
  }
  if (!scrollbarIntent && Date.now() - lastProgrammaticScroll < 250) return;
  if (moved === 0 && !scrollbarIntent) return; // a scroll with no movement
  /* Direction matters. A 3 px upward nudge on a touchpad used to leave the view
   * within the old 60 px "bottom" window, so the never-ending stream re-pinned
   * it down again. Any upward movement unfollows; only reaching the actual end
   * (or a downward gesture that reaches it) starts following again. */
  if (moved < 0) S.stickToBottom = false;
  else if (moved > 0 && gap <= BOTTOM_EPSILON) S.stickToBottom = true;
});
/* Re-pin once the newly inserted content has been laid out. scrollHeight read
 * in the same frame as an insert is stale, so the first pin can land short and
 * leave the view a few pixels off the bottom. */
export function pinSoon() {
  if (!S.stickToBottom || S.userScrolling || S.liveDetached) return;
  requestAnimationFrame(() => {
    if (S.stickToBottom && !S.userScrolling && !S.liveDetached) scrollBottom();
  });
}
/* Follow content that grows after the insertion that caused it.
 *
 * A long tool call finishes by expanding its body (and pictures/diffs load a
 * frame or two later). scrollBottom() runs when the node is inserted, but the
 * height that matters is the height after those children have laid out - so the
 * view ended a card or a few hundred pixels short of the bottom and looked
 * stuck (issue #195). A resize observer catches the growth itself, including
 * the final markup swap at the end of a turn, and re-pins if the reader is
 * still at the bottom. */
if (typeof ResizeObserver !== 'undefined') {
  let pinFrame: any = null;
  const pinObserver = new ResizeObserver(() => {
    if (!S.stickToBottom || S.userScrolling || S.liveDetached) return;
    if (pinFrame) return;
    pinFrame = requestAnimationFrame(() => { pinFrame = null; scrollBottom(); });
  });
  pinObserver.observe(chat);
}
/* Explicit intent beats the guard above: a wheel-up or a touch drag is
 * unambiguous, so stop pinning before the browser even fires the scroll event.
 * Scrollbar drags are tracked by their pointerdown (see noteScrollbarIntent). */
chatScroller().addEventListener('wheel', (e?: any) => {
  if (e.deltaY < 0) S.stickToBottom = false;
  else if (e.deltaY > 0 && atBottom(BOTTOM_EPSILON)) S.stickToBottom = true;
  S.userScrolling = true;
  clearTimeout(userScrollIdle);
  /* Only release the gesture guard here. Whether following resumes is decided
   * by the scroll direction above; re-enabling it after an idle timeout was
   * what pulled a slow upward scroll back to the bottom. */
  userScrollIdle = setTimeout(() => { S.userScrolling = false; }, 180);
}, { passive: true });

/* Middle-click toggles follow mode.
 *
 * Nothing in this tree handled the middle button before. A grep for `auxclick`
 * and `button === 1` across web/src finds no handler, and `git log -S` over both
 * strings finds none in the history either - so this was never wired up rather
 * than lost. What a reader actually got was the browser's own autoscroll arrow
 * engaging over a transcript that the wheel/scroll listeners above are
 * simultaneously re-pinning, which is why it read as "middle click works most of
 * the time": it worked when the two agreed and did nothing when they fought.
 *
 * So two things happen here. The event is prevented, which stops Chromium's
 * native autoscroll from competing with follow mode, and the middle button
 * becomes an explicit toggle: one press detaches from the bottom, the next
 * re-attaches and scrolls to the live end.
 *
 * Two guards that matter:
 *   - links and form controls are left alone, so middle-click-opening a link in
 *     a new tab still works. Only a press on the transcript itself toggles.
 *   - `S.userScrolling` is cleared on the way in. An auxclick can land inside the
 *     180 ms wheel guard above, and scrollBottom() refuses to pin while that
 *     guard is up - which would make the re-attach press silently do nothing.
 *     That is the same class of bug as the one this issue reports. */
chatScroller().addEventListener('auxclick', (e?: any) => {
  if (e.button !== 1) return;
  const t = e.target;
  if (t && t.closest && t.closest('a, button, input, textarea, select, [contenteditable]')) return;
  e.preventDefault();
  S.userScrolling = false;
  if (S.stickToBottom && atBottom(BOTTOM_EPSILON)) {
    S.stickToBottom = false;
    toast('Following off — the view stays where it is', 'info');
  } else {
    S.stickToBottom = true;
    scrollBottom(true);
    toast('Following on — the view tracks new output', 'info');
  }
  updateJumpTop();
});

/* Keyboard scrolling is reader intent too. Without this, the strict layout-
 * scroll guard above would re-pin a PageUp/Home/arrow scroll while the agent is
 * streaming, so keyboard users could not stop following. Only claim keys when
 * the focused element can own the transcript's scroll (or is the page itself),
 * and never while the key is being used to type or activate a control. */
export const SCROLL_INTENT_KEYS: Set<any> = new Set(['PageUp', 'PageDown', 'Home', 'End', 'ArrowUp', 'ArrowDown', ' ', 'Spacebar']);
export function noteKeyboardScrollIntent(e?: any) {
  if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return;
  if (!SCROLL_INTENT_KEYS.has(e.key)) return;
  const t = e.target;
  if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/i.test(t.tagName || ''))) return;
  if ((e.key === ' ' || e.key === 'Spacebar') && t && t.closest
      && t.closest('button, a, summary, [role="button"]')) return;
  const sc = chatScroller();
  const focused = document.activeElement;
  const canScroll = focused === sc || focused === document.body || focused === document.documentElement
    || (sc.contains && sc.contains(focused));
  if (!canScroll) return;
  /* Set the direction now, not only when the scroll event arrives: the guard
   * above deliberately ignores a scroll within 250 ms of one of our own pins,
   * and that includes the event a PageUp produces right after new content
   * arrived. Without this, the key looked like it had done nothing and the
   * view snapped back to the bottom. */
  const key = e.key === 'Spacebar' ? ' ' : e.key;
  const pageUp = key === 'PageUp' || key === 'Home' || key === 'ArrowUp' || (key === ' ' && e.shiftKey);
  if (pageUp) S.stickToBottom = false;
  else if (atBottom(BOTTOM_EPSILON)) S.stickToBottom = true;
  S.userScrolling = true;
  clearTimeout(userScrollIdle);
  userScrollIdle = setTimeout(() => { S.userScrolling = false; }, 220);
}
window.addEventListener('keydown', noteKeyboardScrollIntent, { passive: true });

chatScroller().addEventListener('touchstart', () => {
  S.userScrolling = true;
  /* A touch drag is a reader gesture from the first frame; do not wait for the
   * 60 px window to decide it was not one. */
  S.stickToBottom = false;
}, { passive: true });
chatScroller().addEventListener('touchend', () => {
  S.userScrolling = false;
  S.stickToBottom = atBottom(BOTTOM_EPSILON);
}, { passive: true });

export function messageBlock(content?: any) {
  // user message content may be a string or a block array
  if (typeof content === 'string') return { text: content, images: [] };
  const blocks = Array.isArray(content) ? content : [];
  return {
    text: blocks.filter((b?: any) => b.type === 'text').map((b?: any) => b.text).join(''),
    images: blocks.filter((b?: any) => b.type === 'image'),
  };
}

/* ── jump to the very top ──────────────────────────────────────────────────
 * The other end of the transcript from the composer, and on a long session it
 * is thousands of pixels away with no handle to grab: the mouse wheel would
 * need a hundred turns and the spacebar gets eaten by the text. This is the
 * missing fifth button.
 *
 * Two things it has to get right:
 *
 *  - it appears only when there is somewhere to go, and disappears again at the
 *    top, so it costs nothing in the place you actually spend your time;
 *  - it lands on the very first message, not on "close enough to the top". The
 *    transcript renders in chunks now, so a click during a rebuild is remembered
 *    and honoured the moment the render that was in flight finishes - otherwise
 *    the scroll would be undone by the rows that arrived after it. */
export const JUMP_TOP_SHOW_AT = 400;   // px from the top before the button appears

/* The button floats just above the composer, so it has to know how tall the
 * composer is - and that changes with the draft, the text size and the settings.
 * It is measured when the button appears (and on a resize / settings change),
 * never inside the scroll handler: reading a box's height during a scroll forces
 * a synchronous layout, which is the one thing a scroll handler must not do. */
export function measureJumpTopDock() {
  const dock = $('composer-dock');
  const btn = $('btn-jump-top');
  if (!dock || !btn) return;
  const h = Math.round(dock.getBoundingClientRect().height);
  if (h && h !== jumpTopDockH) {
    jumpTopDockH = h;
    /* The two stack above the dock: jump-to-bottom is the lower one, and
     * jump-to-top sits directly above it (36px button + 6px gap). */
    btn.style.bottom = `${h + 14 + 42}px`;
    const down = $('btn-jump-bottom');
    if (down) down.style.bottom = `${h + 14}px`;
  }
}

/* Show or hide both scroll buttons. Each one shows only at its own extreme, so
 * a long transcript shows both at once while the reader is in the middle -
 * which is the case that had no way back down. */
export function updateJumpTop() {
  const sc = chatScroller();
  // `scrollTop` is measured from the top of the scroller, which includes the
  // chat's own top padding - hence the generous threshold: this is about "you
  // are reading somewhere in the middle", not about 400px of exactness.
  const enough = sc.scrollHeight - sc.clientHeight > JUMP_TOP_SHOW_AT;
  const btn = $('btn-jump-top');
  if (btn) {
    // While jumpToTop() runs, its own state is being managed by the click.
    const want = !S.jumpTopBusy && sc.scrollTop > JUMP_TOP_SHOW_AT && enough;
    if (want !== btn.classList.contains('show')) {
      if (want) measureJumpTopDock();
      btn.classList.toggle('show', want);
    }
  }
  const down = $('btn-jump-bottom');
  if (down) {
    const gap = sc.scrollHeight - sc.scrollTop - sc.clientHeight;
    const want = gap > JUMP_TOP_SHOW_AT && enough;
    if (want !== down.classList.contains('show')) {
      if (want) measureJumpTopDock();
      down.classList.toggle('show', want);
    }
  }
}

/* Back to the live end, and following again - the counterpart to jumpToTop().
 * The scroll is forced because an explicit click is the intent, not a gesture to
 * be protected from; the guards in scrollBottom() exist to stop the view being
 * yanked under a reader, which is not what this is. */
export function jumpToBottom() {
  S.stickToBottom = true;    // re-arm follow mode: that is the point of the button
  S.userScrolling = false;
  scrollBottom(true);
  saveReading();
  updateJumpTop();
}

export async function jumpToTop() : Promise<any> {
  const btn = $('btn-jump-top');
  if (!btn) return;
  const sc = chatScroller();
  // Immediate, like jump-to-bottom: an explicit click is the intent, and the
  // old wait-for-render spinner sat for its full timeout doing nothing.
  S.stickToBottom = false;
  S.userScrolling = false;
  lastProgrammaticScroll = Date.now();
  sc.scrollTop = 0;
  saveReading();
  updateJumpTop();
}
$('btn-jump-top').addEventListener('click', () => { jumpToTop(); });
$('btn-jump-bottom')?.addEventListener('click', () => { jumpToBottom(); });
window.addEventListener('resize', () => { jumpTopDockH = 0; measureJumpTopDock(); updateJumpTop(); });

/* ── profile image + manual crop ──────────────────────────────────────────
 * The avatar and the background can be a still image, a GIF or a video, and
 * either can be panned and zoomed by hand (openCropper). object-position pans
 * and transform: scale() zooms about the centre - the crop stage, the chat
 * avatar and the background all compose the same way, so the preview in the
 * cropper is what you get. */




/* Old object-position crops are converted by normalizeCrop; the real
definitions live with the cropper. */

/* Profile image for the chat header, the sidebar and the settings preview.
 * There is no built-in default: with no image set, only the name is shown. */
/* ── the instance's own face ─────────────────────────────────────────────
 * Agent name, picture and background belong to the *instance* you are looking
 * at, not to this browser: while you are on another machine you should see that
 * machine's agent, its picture and its background. Its card carries the name and
 * picture (fetched cross-origin, like the switcher does) and its own
 * /api/ui-settings, through the proxy, carries the background. Nothing here is
 * ever written back to that instance - its settings are its own. */
export function instanceLook() {
  if (!S.remote) {
    return {
      name: (SET.agentName || '').trim() || 'pi',
      avatar: SET.avatar || null,
      avatarCrop: SET.avatarCrop || null,
      themeBg: SET.themeBg || null,
      bgCrop: SET.bgCrop || null,
      local: true,
    };
  }
  const card = S.instanceCards[S.remote] || {};
  const look = (S.remoteLook && S.remoteLook.origin === S.remote) ? S.remoteLook : {};
  return {
    name: look.agentName || card.name || S.remoteName || S.remote,
    avatar: look.avatar || card.avatar || null,
    avatarCrop: look.avatarCrop || card.avatarCrop || null,
    themeBg: look.themeBg || null,
    bgCrop: look.bgCrop || null,
    local: false,
  };
}

/* A picture stored on another instance is served by *that* bridge, so a relative
 * /api/... URL has to go through the proxy - otherwise this page (or this
 * machine's bridge) is asked for a file that only exists over there, and the
 * avatar simply does not appear. */
export function instanceMediaUrl(src?: any) {
  const v = src || '';
  if (!v || !S.remote) return v;
  if (/^(data:|https?:|blob:)/i.test(v)) return v;
  return v.startsWith('/api/') ? `/proxy/${encodeURIComponent(S.remote)}${v}` : v;
}

export function displayAgentName() {
  return instanceLook().name || 'pi';
}

/* The other instance's own UI settings, read (never written) through the proxy.
 * An older bridge without the endpoint, or one that is unreachable, just leaves
 * the card's name and picture in place. One in-flight request per origin is
 * shared: both reloadForInstance and initSession ask for the look, and without
 * this every switch made the same duplicate /api/ui-settings round-trip. */
let remoteLookReq: any = null;
let remoteLookReqOrigin: any = null;
export function loadRemoteLook() : Promise<any> {
  if (!S.remote) { S.remoteLook = null; return Promise.resolve(null); }
  const origin = S.remote;
  if (S.remoteLook && S.remoteLook.origin === origin && Date.now() - (S.remoteLook.at || 0) < 30000) return Promise.resolve(S.remoteLook);
  if (remoteLookReq && remoteLookReqOrigin === origin) return remoteLookReq;
  remoteLookReqOrigin = origin;
  remoteLookReq = (async () => {
    try {
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), 6000);
      const d: any = await fetch(`/proxy/${encodeURIComponent(origin)}/api/ui-settings`, { signal: ctl.signal, cache: 'no-store' })
        .then((r?: any) => r.json());
      clearTimeout(t);
      if (S.remote !== origin) return null;                 // switched again meanwhile
      S.remoteLook = (d && typeof d === 'object') ? { ...d, origin, at: Date.now() } : null;
    } catch {
      if (S.remote === origin) S.remoteLook = null;         // card only
    }
    // The switcher's label should read the same name the chat does.
    const look = instanceLook();
    if (S.remote && look.name) S.remoteName = look.name;
    updateInstanceBtn();
    applySettings();
    return S.remoteLook;
  })().finally(() => {
    if (remoteLookReqOrigin === origin) { remoteLookReq = null; remoteLookReqOrigin = null; }
  });
  return remoteLookReq;
}

/* ── a video avatar is decoded ONCE ─────────────────────────────────────
 * An avatar can be a video. It used to be a live <video> in every place an
 * avatar appears - and the chat header exists on every assistant message, so a
 * long transcript ran 200 decoders of the same file. A GPU only hardware-decodes
 * a handful of streams, so the rest fell back to software: the whole UI went CPU
 * bound and laggy, and each element held its own buffers.
 *
 * So: the sidebar keeps the animation (one decoder), everything else shows a
 * still frame captured from that video once, as a data URL. */
/* What an avatar slot should show right now. `still` asks for the transcript
 * version (a picture); ready=false means "leave the slot alone", not "empty". */
export function avatarWant(forceLocal?: any, still?: any) {
  const look: any = forceLocal ? null : instanceLook();
  if (forceLocal ? !SET.avatar : !look.avatar) return null;
  const src = forceLocal ? SET.avatar : instanceMediaUrl(look.avatar);
  const crop = forceLocal ? SET.avatarCrop : look.avatarCrop;
  if (!still) return { src, crop, ready: true };
  const shown = avatarStillSrc(src);
  return { src: shown, crop, ready: !!shown };
}

export function avatarNode(sizeClass?: any, forceLocal?: any, still?: any) {
  return avatarNodeFrom(avatarWant(forceLocal, still), sizeClass);
}

/* The reader's own picture (issue #7), on the right-hand side of their messages.
 *
 * Deliberately simpler than the agent's: there is no per-instance override, because
 * an instance is a way of reaching a different agent, not a different person. The
 * animated-avatar cap is not reimplemented here - asking for a still frame is the
 * same request the agent's row makes, so both sides obey the same slider rather
 * than the reader's side quietly opting out of it. Size comes from --avatar-size,
 * so one dial moves both. */
export function userAvatarWant(still?: any) {
  if (!SET.userAvatar) return null;
  const crop = SET.userAvatarCrop;
  if (!still) return { src: SET.userAvatar, crop, ready: true };
  const shown = avatarStillSrc(SET.userAvatar);
  return { src: shown, crop, ready: !!shown };
}

export function userAvatarNode(sizeClass?: any, still?: any) {
  return avatarNodeFrom(userAvatarWant(still), sizeClass);
}

export function avatarNodeFrom(want?: any, sizeClass?: any) {
  if (!want || !want.ready) return null;
  const wrap = el('span', `avatar-wrap${sizeClass ? ' ' + sizeClass : ''}`);
  const node = attachCrop(mediaNode(want.src, 'avatar'), want.crop, 1);
  // remember which crop this node was built with, so a crop change can rebuild it
  if (node) node.dataset.crop = JSON.stringify(want.crop || null);
  if (node && node.tagName === 'VIDEO') {
    // Join the animated group's frame instead of restarting from 0. A cached file
    // can be ready before those listeners attach, and a seek issued too early is
    // dropped, so every animated avatar also checks itself while it plays - the
    // group converges within a quarter of a second whatever the timing was.
    const join = () => alignAvatarVideo(node);
    node.addEventListener('loadedmetadata', join);
    node.addEventListener('canplay', join);
    node.addEventListener('playing', join);
    node.addEventListener('timeupdate', join);
    if (node.readyState >= 1) join();
  }
  wrap.appendChild(node);
  return wrap;
}

/* Put exactly this picture (and crop) into an avatar slot, doing nothing when it
 * is already there - replacing a video node restarts it. */
export function putAvatarIn(slot?: any, want?: any) {
  if (!slot || !want || !want.ready) return false;
  if (avatarSlotMatches(slot, want)) return false;
  const node = avatarNodeFrom(want, undefined);
  if (!node) return false;
  const old = slot.querySelector('.avatar-wrap');
  /* Issue #7: the reader's row is mirrored, so its picture sits at the outer
   * (right) edge. Inserting at firstChild - which is right for the agent - would
   * move it in front of the name the next time a setting changed the picture. */
  const mine = !!slot.closest && !!slot.closest('.msg.user');
  if (mine) slot.appendChild(node);
  else slot.insertBefore(node, slot.firstChild);
  if (old) { releaseVideosIn(old); old.remove(); }
  return true;
}

/* How many messages animate: the newest few plus the sidebar. Every one of them
 * is the same video, so they are kept on the same frame - a group of avatars each
 * playing its own copy from wherever it happened to start looks broken. Everything
 * older is a still frame.
 *
 * The count is a setting (Settings > General) rather than a constant because it
 * is a straight trade: every extra animated message is another video decoder and
 * another copy of decoded frames in RAM, decoding at the clip's frame rate for as
 * long as the tab is open.
 *
 * The left end of the slider is "all of them" and means exactly that - no hidden
 * ceiling behind the word. The numeric steps are a cap. Either way the group
 * pauses while the tab is in the background. */
export const AVATAR_ANIMATE_MAX = 8;   // the top of the numeric part of the slider
/* Stored as: -2 = all of them, -1 = none, 0 = none (what the old slider wrote
 * when it was at its left end, kept meaning the same thing so nobody who
 * deliberately turned avatars off gets every message animating again after an
 * update), 1-8 = a cap.
 *
 * The two special values are negative precisely because the previous scheme
 * only ever wrote 0-8, which is what makes this migration-free: every value an
 * older build could have stored still means the same thing. */
export const AVATAR_ALL = -2;
export function avatarAnimateCount() {
  const n = Number(SET.avatarAnimate);
  if (n === AVATAR_ALL) return Infinity;
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.max(1, Math.min(AVATAR_ANIMATE_MAX, Math.round(n)));
}

/* The newest few messages animate; every older one shows the still. Called after
 * renders and from the ticker, and it only touches a slot whose picture actually
 * changed - rebuilding an avatar restarts its video. */
export function animateAvatarGroup() {
  /* Issue #7: both sides are in one walk now. The slider says how many of the
   * newest *messages* animate, and a message is a message whichever side of the
   * transcript it is on - counting only the agent's rows would give the reader's
   * picture a rule of its own. Each row is filled from its own slot, so the
   * agent's crop and the reader's crop stay separate. */
  const heads: any[] = [...document.querySelectorAll('.msg.assistant .who, .msg.user .who')];
  const want = Math.min(avatarAnimateCount(), heads.length);
  const firstLive = heads.length - want;      // heads before this index are stills
  const liveAgent = avatarWant(false, false);
  const stillAgent = avatarWant(false, true);
  const liveUser = userAvatarWant(false);
  const stillUser = userAvatarWant(true);
  heads.forEach((who?: any, i?: any) => {
    const mine = !!who.closest && !!who.closest('.msg.user');
    const target = i >= firstLive ? (mine ? liveUser : liveAgent) : (mine ? stillUser : stillAgent);
    if (target && target.ready) { putAvatarIn(who, target); return; }
    /* Two different situations reach here, and they need opposite answers.
     *
     * target === null means the picture is gone - the reader cleared it, or the
     * agent has no avatar. The slot has to be emptied, or the old picture stays
     * on screen and removing the avatar appears to do nothing.
     *
     * target.ready === false means it is not there *yet*: the still frame is
     * still being captured. Clearing on that would blank every row for a moment
     * on every settings change, which is a worse bug than the one being fixed.
     *
     * Treating the two as one - which is what `if (target && target.ready)` did -
     * is why the cleared case left the old avatars behind. */
    if (!target) clearAvatarIn(who);
  });
  syncAvatarVideos();
  // the sync above needs a ticker to keep running; ensureTick decides
  ensureTick();
}

/* Does the transcript still match that? Used by the ticker to start itself when
 * a render has left the avatars in the wrong state (a new message arrives with a
 * still, and the oldest animated message has to give its video back). */
export function avatarAnimNeeded() {
  // Same set animateAvatarGroup walks, for the same reason: the ticker has to
  // notice a reader-side avatar falling out of the cap as well.
  const heads: any[] = [...document.querySelectorAll('.msg.assistant .who, .msg.user .who')];
  if (!heads.length) return false;
  const want = Math.min(avatarAnimateCount(), heads.length);
  const tail = heads.slice(-want);
  if (!tail.every((h?: any) => h.querySelector('video.avatar'))) return true;
  return heads.slice(0, heads.length - want).some((h?: any) => h.querySelector('video.avatar'));
}

/* Is the slot already showing exactly this picture with exactly this crop?
 * Both matter: the source alone would ignore a new crop (the preview kept its
 * old one), and rebuilding on every settings apply is what started videos over. */
export function avatarSlotMatches(slot?: any, want?: any) {
  if (!slot || !want || !want.ready) return false;
  const cur = slot.querySelector('.avatar-wrap, img, video');
  const media = cur ? (cur.matches('img, video') ? cur : cur.querySelector('img, video')) : null;
  if (!media) return false;
  if (media.getAttribute('src') !== want.src) return false;
  return (media.dataset.crop || '') === JSON.stringify(want.crop || null);
}

/* Empty an avatar slot. putAvatarIn() only ever puts something in, so once the
 * picture was cleared there was nothing left that could take the old one out:
 * the reader removed their avatar and it stayed on screen, on every row, until
 * a reload. A slot holds either a .avatar-wrap or bare media depending on which
 * of the two writers last touched it, so both are cleared. */
export function clearAvatarIn(slot?: any): boolean {
  if (!slot) return false;
  const olds = [...slot.querySelectorAll('.avatar-wrap'),
    ...[...slot.children].filter((c: any) => c.matches && c.matches('img, video'))];
  if (!olds.length) return false;
  releaseVideosIn(slot);
  olds.forEach((n: any) => n.remove());
  return true;
}

/* Re-render every avatar after the image, its crop or its size changes. */
/* Put an avatar in a slot without restarting it: a video (or GIF) avatar was
 * rebuilt on every settings apply, which sent it back to the first frame. If the
 * same picture is already there, let it keep playing. */
export function putAvatar(slot?: any, node?: any) {
  if (!slot) return;
  const want = node && node.querySelector('img, video');
  if (want && avatarSlotMatches(slot, { src: want.getAttribute('src'), crop: JSON.parse(want.dataset.crop || 'null'), ready: true })) return;   // keep it running
  releaseVideosIn(slot);
  slot.replaceChildren(...(node ? node.childNodes : []));
}

export function refreshAvatars() {
  // Compare before building: creating a node just to throw it away left a
  // detached <video> (with its own resource load) behind on every settings
  // apply, which is the avatar memory leak.
  const still = avatarWant(false, true);
  const heads: any[] = [...document.querySelectorAll('.msg.assistant .who')];
  const lastHead = heads.length ? heads[heads.length - 1] : null;
  heads.forEach((who?: any) => {
    // the newest message is animated instead (see animateLastMsgAvatar)
    if (who === lastHead) return;
    if (!still || !still.ready) return;              // pending or unset: leave the slot as it is
    if (avatarSlotMatches(who, still)) return;       // already showing this picture and crop
    const node = avatarNode(undefined, false, true);
    if (!node) return;
    const old = who.querySelector('.avatar-wrap');
    who.insertBefore(node, who.firstChild);
    if (old) { releaseVideosIn(old); old.remove(); }
  });
  animateAvatarGroup();
  // an instance-list row may be waiting for exactly the still captured above
  const instMenu = [...document.querySelectorAll('.menu')].find((m?: any) => m._instances && m.isConnected);
  if (instMenu) refreshInstanceMenuInPlace(instMenu);
  const side = $('sidebar-avatar');
  if (side) {
    // The sidebar is the one place that keeps an animated avatar.
    const live = avatarWant(false, false);
    if (avatarSlotMatches(side, live)) {
      side.hidden = false;
    } else {
      const node = live ? avatarNode(undefined, false, false) : null;
      putAvatar(side, node);
      side.hidden = !node;
    }
  }
  const prev = $('set-avatar-preview');
  if (prev) {
    // Only the user's own image here, so "clear" visibly clears it (the app
    // icon fallback in the desktop shell is not something you can crop or delete).
    // The dialog edits this machine's own settings, so its preview shows this
    // machine's picture even while you are looking at another instance.
    const local = avatarWant(true, false);
    if (avatarSlotMatches(prev, local)) {
      prev.style.visibility = 'visible';
    } else if (local) {
      const node = avatarNode(undefined, true);
      if (node) { releaseVideosIn(prev); prev.replaceChildren(...node.childNodes); prev.style.visibility = 'visible'; }
    } else {
      releaseVideosIn(prev);
      prev.replaceChildren();
      prev.style.visibility = 'hidden';
    }
  }

  const uprev = $('set-user-avatar-preview');
  if (uprev) {
    const localUser = userAvatarWant(false);
    if (avatarSlotMatches(uprev, localUser)) {
      uprev.style.visibility = 'visible';
    } else if (localUser) {
      const node = avatarNodeFrom(localUser, true);
      if (node) { releaseVideosIn(uprev); uprev.replaceChildren(...node.childNodes); uprev.style.visibility = 'visible'; }
    } else {
      releaseVideosIn(uprev);
      uprev.replaceChildren();
      uprev.style.visibility = 'hidden';
    }
  }
  // Crop/clear only make sense for a picture that exists - for both sides.
  // Leaving them visible on an empty row put three buttons beside the avatar
  // field and made the upload button look like one of a set rather than the
  // way in.
  const hasAvatar = !!SET.avatar;
  for (const id of ['btn-avatar-crop', 'btn-avatar-clear']) {
    const b = $(id);
    if (b) b.classList.toggle('hidden', !hasAvatar);
  }
  const hasUserAvatar = !!SET.userAvatar;
  for (const id of ['btn-user-avatar-crop', 'btn-user-avatar-clear']) {
    const b = $(id);
    if (b) b.classList.toggle('hidden', !hasUserAvatar);
  }
}

export function makeMsgShell(role?: any, who?: any) {
  const root = el('div', `msg ${role}`);
  const head = el('div', 'who');
  if (role.includes('assistant')) {
    // a still frame, not a live video: see the note above avatarStillSrc()
    const av = avatarNode(undefined, false, true);
    if (av) head.appendChild(av);
    head.appendChild(el('span', 'agent-name-label', displayAgentName() || 'pi'));
    head.appendChild(el('span', 'who-text', ` · ${who}`));
  } else {
    /* Issue #7: the reader's own row is mirrored - name first, picture on the
     * outer (right) edge - so the two sides read as a conversation instead of two
     * left-aligned stacks. System rows keep a label and no picture. */
    if (role.includes('user')) {
      head.appendChild(el('span', 'who-text', who));
      const av = userAvatarNode(undefined, true);
      if (av) head.appendChild(av);
    } else {
      head.appendChild(el('span', 'who-text', who));
    }
  }
  const tools = el('span', 'msg-tools');
  head.appendChild(tools);
  const bubble = el('div', 'bubble');
  root.append(head, bubble);
  return { root, head, tools, bubble };
}

export function addToolButton(container?: any, label?: any, title?: any, fn?: any) {
  const b = el('button', 'btn', label);
  b.title = title;
  b.onclick = fn;
  container.appendChild(b);
  return b;
}

export function addCopyButton(tools?: any, getText?: any) {
  addToolButton(tools, 'copy', 'Copy text', () => copyText(getText(), 'Copied'));
}

export function addSpeakButton(tools?: any, getText?: any) {
  addToolButton(tools, 'speak', 'Speak this message (TTS)', () => speak(getText()));
}

/* Stamp fork ids onto the rendered user rows. Freshly sent rows cannot be
 * matched when they are drawn (their entry does not exist yet), so this runs
 * again whenever a turn settles: it walks the rows in order against the current
 * entry list and rewrites the ids, which makes every turn - including the very
 * first one - forkable from its right-click menu. */
export async function stampForkIds() : Promise<any> {
  if (S.viewSession) return;   // a read-only view already carries entry ids
  await ensureForkable();
  document.querySelectorAll('#chat .msg.user').forEach((row?: any) => {
    const text = row._msg ? messageBlock(row._msg.content).text : '';
    const fk = takeForkable(text);
    if (fk) {
      row.dataset.fork = fk.entryId;
      row.dataset.forktext = String(fk.text || '').slice(0, 300);
    } else {
      delete row.dataset.fork;
      delete row.dataset.forktext;
    }
  });
}



/* live streaming render */
/* Total time the turn took, written inside the last message of that turn. It is
 * wall-clock time from agent_start to agent_settled, so tool calls and waiting
 * are included, not just the writing. */
/* Per-session bits of UI state that would otherwise only exist in memory: the
 * length of the last turn (the stats row and the "turn took…" line) and whatever
 * the agent was in the middle of. Kept in localStorage, keyed per session, so a
 * reload comes back to the same picture. */
/* ── the reading position ────────────────────────────────────────────────
 * A resize reflows the transcript and the browser leaves the scroll somewhere
 * else (measured: ~14,000px off in a long session), and a reload came back at the
 * bottom with the "load older" window reset - so it looked like everything had
 * been forgotten. The topmost message on screen and how far it sat from the top
 * is what gets remembered (an id survives content growing below it). */
export function readingAnchor() {
  const sc = chatScroller();
  const nodes: any[] = [...chat.querySelectorAll('.msg')];
  for (const n of nodes) {
    const r = n.getBoundingClientRect();
    const top = sc.getBoundingClientRect().top;
    if (r.bottom > top + 4) {
      return { ts: n.dataset.ts || null, off: Math.round(r.top - top), pinned: !!S.stickToBottom };
    }
  }
  return { ts: null, off: 0, pinned: !!S.stickToBottom };
}

export function saveReading() {
  if (S.viewSession || !S.state.sessionFile) return;
  const a = readingAnchor();
  saveSessionUi({ reading: { ...a, at: Date.now() } });
}

/* Where the reader was, on a fresh page: a reload does not know whether they
 * were following the bottom or reading something old, and "the bottom" is the
 * wrong guess when a position was recorded with them *not* following it. */
export function restoreReading(retries = 3, force?: any) {
  if (S.viewSession) return;
  const kept = loadSessionUi();
  const a = kept && kept.reading;
  if (!a || !a.ts) return;
  if (Date.now() - (a.at || 0) > 7 * 24 * 3600 * 1000) return;
  const wanted = force === true || a.pinned === false;
  if (!wanted) return;
  if (a.pinned === false) S.stickToBottom = false;      // we are not following the bottom
  const sc = chatScroller();
  const node = chat.querySelector(`.msg[data-ts="${CSS.escape(String(a.ts))}"]`);
  if (!node) {
    if (retries > 0) setTimeout(() => restoreReading(retries - 1, force), 300);
    return;
  }
  const top = sc.getBoundingClientRect().top;
  sc.scrollTop += Math.round(node.getBoundingClientRect().top - top) - (a.off || 0);
  // The layout keeps settling for a while (images, tool cards, the dock's height,
  // the window's own load), and every settle moves the anchor a little. Follow it
  // for a couple of seconds rather than landing short.
  const delays: any[] = [60, 200, 450, 900, 1600];
  const step = delays.length - Math.max(0, retries);
  if (retries > 0) setTimeout(() => restoreReading(retries - 1, force), delays[Math.min(step, delays.length - 1)]);
}

/* ── manual crop ──────────────────────────────────────────────────────────
 * Drag to move, scroll (or use the slider) to zoom. The crop is stored as an
 * object-position percentage plus a zoom factor, so it survives reloads and
 * applies at every size the media is shown at. */
/* ── manual crop ──────────────────────────────────────────────────────────
 * The stage shows the WHOLE picture (object-fit: contain) with the crop area
 * drawn on top as a frame, so you can see what you are cutting off. It used to
 * show the image already cover-cropped to the frame, which made every crop
 * guesswork. The frame is fixed in place and the picture moves under it.
 *
 * Stored crop: { v:2, fx, fy, z } - fx/fy are -1..1 across the available pan
 * range (0 = centred), z is the zoom relative to the cover fit. Rendering uses
 * the same maths as before (translate + scale over a centred cover layout). */
/* Gamer mode: the accent drifts through the colour wheel, one full turn every
 * 16 seconds. Slow enough to read text over, fast enough to be alive. One timer
 * for the page, and it stops the moment the setting goes off. */
export let gamerTimer: any = null;
export let gamerPhase = 0;      // where we are in the cycle, 0..1
export function startGamerAccent() {
  if (gamerTimer) return;
  const root = document.documentElement.style;
  let lastPaint = 0;
  let lastTs = 0;
  // The colour is advanced by the time that actually passed, never by a tick
  // count or a frame count: an interval that fires late, a busy page or a hidden
  // tab used to change the speed of the whole thing. Changing the speed setting
  // continues from where the colour is instead of jumping, and oklch keeps the
  // perceived speed even - a linear hsl sweep races through the greens and
  // crawls through the blues.
  const tick = (ts?: any) => {
    // A hidden tab gets no paint and no reason to recompute a colour nobody can
    // see. requestAnimationFrame keeps firing (browsers clamp it to about once a
    // second, they do not stop it), so a backgrounded tab was still walking the
    // colour wheel and re-declaring two custom properties sixteen times a
    // second. The phase advances by real elapsed time on resume, so the cycle
    // picks up where it was instead of jumping.
    if (document.visibilityState !== 'visible') { gamerTimer = requestAnimationFrame(tick); lastTs = 0; return; }
    gamerTimer = requestAnimationFrame(tick);
    const dt = lastTs ? Math.min(250, ts - lastTs) : 0;
    lastTs = ts;
    gamerPhase = (gamerPhase + dt / (Math.max(1, Number(SET.gamerSpeed) || 16) * 1000)) % 1;
    if (ts - lastPaint < 60) return;   // ~16 fps is plenty for a colour drift
    lastPaint = ts;
    const hue = gamerPhase * 360;
    root.setProperty('--accent', `oklch(68% 0.17 ${hue.toFixed(1)})`);
    root.setProperty('--accent-dim', `oklch(38% 0.09 ${hue.toFixed(1)})`);
    // The outline around the chat text follows the hue, but not at accent
    // brightness: eight 1px shadows around small numbers at 68% lightness smeared
    // the glyphs (the [573.9K/1.0Mctx] label looked doubled). Mid-lightness keeps
    // the drift visible and the text readable.
    if (SET.textOutline !== false) root.setProperty('--outline-color', `oklch(45% 0.14 ${hue.toFixed(1)})`);
  };
  gamerTimer = requestAnimationFrame(tick);
}
export function stopGamerAccent() {
  if (!gamerTimer) return;
  cancelAnimationFrame(gamerTimer);
  gamerTimer = null;
  const root = document.documentElement.style;
  root.removeProperty('--accent');
  root.removeProperty('--accent-dim');
  // ...and back to the colour from settings when the drift stops.
  applyThemeColours();
}

/* ── "the agent has finished" ─────────────────────────────────────────────
 * A turn often ends while you are looking at another window entirely. A short
 * two-note chime - or a sound of your own - and an optional desktop
 * notification say so. Both stay off until they are switched on in
 * Settings > General. */

/* One <audio> element, reused. A new Audio() per notification meant a new
 * network fetch and a new decoder every time, and the old ones were only
 * collected when the tab happened to unload. */
export let doneSoundEl: any = null;

export function setDoneSoundEl(v: any): void { doneSoundEl = v; }
export let doneSoundSrc: any = null;

export function setDoneSoundSrc(v: any): void { doneSoundSrc = v; }
export function doneSoundUrl() {
  const raw = (SET.doneSoundUrl || '').trim();
  if (!raw) return '';
  // A relative /api/... path is a file this bridge serves; a bare relative path
  // would be resolved against whatever page the WebUI is embedded in.
  if (raw.startsWith('/api/') || /^(https?:|data:|blob:)/i.test(raw)) return raw;
  return raw;
}
export function playCustomDoneSound() {
  const src = doneSoundUrl();
  if (!src) return false;
  try {
    if (!doneSoundEl) {
      doneSoundEl = new Audio();
      doneSoundEl.preload = 'auto';
      doneSoundEl.addEventListener('error', () => {
        // A sound that will not play must not stay silent for ever: say why,
        // once, and fall back to the chime.
        if (doneSoundSrc !== src) return;         // a newer sound replaced this one
        toast(`Could not play the notification sound: ${doneSoundEl.error && doneSoundEl.error.message ? doneSoundEl.error.message : 'file not found'}. Using the built-in chime.`, 'error');
        doneSoundSrc = null;
        doneSoundEl = null;
        playBuiltInChime();
      }, { once: true });
    }
    if (doneSoundSrc !== src) { doneSoundEl.src = src; doneSoundSrc = src; }
    const vol = Math.max(0, Math.min(1, (Number(SET.doneSoundVolume) || 100) / 100));
    doneSoundEl.volume = vol;
    doneSoundEl.currentTime = 0;
    // Autoplay policy: this only ever runs after a real turn, and the page has
    // been clicked at least once by then, but a rejected play() is normal
    // enough that it falls back to the chime rather than going quiet.
    const p = doneSoundEl.play();
    if (p && typeof p.catch === 'function') {
      p.catch(() => { if (doneSoundEl) { doneSoundEl = null; doneSoundSrc = null; } playBuiltInChime(); });
    }
    return true;
  } catch { doneSoundEl = null; doneSoundSrc = null; return false; }
}

export function playBuiltInChime() {
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    const ctx = new Ctx();
    const t = ctx.currentTime + 0.01;
    [[784, 0], [1175, 0.13]].forEach(([freq, at]: any) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, t + at);
      gain.gain.exponentialRampToValueAtTime(0.16, t + at + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + at + 0.3);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(t + at);
      osc.stop(t + at + 0.34);
    });
    setTimeout(() => { ctx.close().catch(() => { /* already closed */ }); }, 1200);
  } catch { /* no audio available */ }
}

/* Your own sound if one is set, the built-in chime otherwise. This is the one
 * place that decides, so the test button in Settings and the real notification
 * are guaranteed to sound the same. */
export function playDoneSound() {
  if (playCustomDoneSound()) return;
  playBuiltInChime();
}

export function notifyTurnDone(opts: any = {}) {
  const hidden = !document.hasFocus() || document.visibilityState !== 'visible';
  if (SET.doneOnlyUnfocused !== false && !hidden) return;
  if (SET.doneSound) playDoneSound();
  if (!SET.doneNotify) return;
  try {
    if (!('Notification' in window)) return;
    if (Notification.permission === 'granted') {
      const name = opts.name || displayAgentName();
      const session = opts.session || (($('session-name') && $('session-name').value.trim()) || '');
      const note = new Notification(`${name} finished`, { body: session || 'The agent finished its turn.', tag: opts.tag || 'piwebui-done', silent: true });
      note.onclick = () => {
        try {
          window.focus();
          if (typeof opts.onClick === 'function') opts.onClick();
          note.close();
        } catch { /* ignore */ }
      };
    } else if (Notification.permission === 'default') {
      Notification.requestPermission();
    }
  } catch { /* notifications unavailable */ }
}

/* ── custom cursor ────────────────────────────────────────────────────────
 * A custom pointer is a picture, a size, and the spot inside the picture that
 * is the actual tip.
 *
 * The picture is not handed to CSS as it is. That is the whole reason this looks
 * like it does nothing:
 *
 *  - `cursor: url()` never scales. The "Cursor size" setting had no effect at
 *    all, because the size in the shorthand is the *hotspot*, not a size.
 *  - Chromium drops a CSS cursor bigger than 128x128 and uses the fallback -
 *    no error, no warning. Cursor packs ship 256 and 512 px pictures as a
 *    matter of course, so a perfectly good picture is simply ignored.
 *  - a format that decodes as a picture is not necessarily usable as a cursor.
 *    A WebP loads in an <img> (so "can this be decoded?" says yes) and is then
 *    refused as a cursor.
 *  - a hotspot past the edge of the image makes the engine drop it too.
 *
 * None of those are observable from JavaScript: getComputedStyle reports the
 * url() in every one of those cases, so there is nothing to detect and nothing
 * to warn about after the fact. So the picture is normalised instead - drawn at
 * the size you asked for, capped at 128, written out as PNG - and the CSS gets
 * the result. The hotspot is clamped to the result, so the declaration is always
 * one the engine can use.
 *
 * Only same-origin pictures and data URLs are normalised, because drawing a
 * cross-origin image taints the canvas and toDataURL then throws. A remote URL
 * is passed through untouched (and, if it is too big, still will not show -
 * which the note under the field says).
 */



/* ───────────────────────── boot ───────────────────────── */

wireVoiceSettings();   // defined here; the settings tab that used to call it loads first (issue #54)
wireAgentSourceUi();   // the pi location is asked in the UI now (issue #157)
wireCodePreview();     // the eye on html/svg code blocks (issue #175)
// Registered here, not in voice.js: voiceschanged can fire before app.js has
// evaluated, and the handler reads SET (issue #54).
// The list is fetched by the settings voice dropdown (and by speak()), never at
// boot: the first getVoices() can block for a second or more on Firefox, and
// nothing on the page is waiting for it until the reader asks for it.
/* A browser voiceschanged event must not call getVoices() by itself: on
 * Firefox the first call can block for a second, and this event fires after the
 * page has painted. Invalidate the cache; the settings voice dropdown fetches
 * when it is actually opened (issue #150). */
speechSynthesis?.addEventListener?.('voiceschanged', () => { setTtsVoiceCache(null); });
applyReelsWidth();   // reads SET; must run after this script (issue #54)
wireTypeAnywhere();
applySettings();
/* A reload keeps you on the instance you were looking at - a proxied page is
 * still this origin, and losing that on refresh would be worse than the
 * navigation this replaced. */
try {
  const remembered = JSON.parse(sessionStorage.getItem('piwebui-remote') || 'null');
  if (remembered && remembered.url && remembered.url !== location.origin) {
    S.remote = remembered.url;
    S.remoteName = remembered.name || remembered.url;
  }
} catch { /* private mode */ }
loadServerSettings().then(() => {
  // Only offer the first-run dialog when the server's settings really loaded.
  // Without them SET is this browser's defaults, and the dialog would save those
  // defaults over a real configuration.
  if (settingsLoaded) { maybeShowSetup(); return; }
  // One retry: a busy bridge (a container doing its first `docker exec`, say) can
  // miss a request, and the dialog is the one thing that must not fire on a
  // half-loaded page.
  setTimeout(() => { loadServerSettings().then(() => { if (settingsLoaded) maybeShowSetup(); }); }, 3000);
});
connect();
updateInstanceBtn();

/* Streamer mode's automatic identity (OS username, home folder and hostname).
 * Fetched lazily once per page; once it lands the transcript is repainted if
 * the mode is already on so paths and standalone names are hidden right away. */
let streamerIdentityReq: any = null;
export function ensureStreamerIdentity() : Promise<any> {
  if (!streamerIdentityReq) {
    streamerIdentityReq = fetch(api('/api/streamer-identity'), { cache: 'no-store' })
      .then((r?: any) => r.json())
      .then((d?: any) => {
        if (d && d.ok) {
          setStreamerIdentity(d);
          if (SET.streamerMode) refreshMessages().catch(() => {});
        }
        return d;
      })
      .catch(() => null);
  }
  return streamerIdentityReq;
}
if (SET.streamerMode) ensureStreamerIdentity();


/* thinking level: the button opens the same dropdown as the model picker */
if ($('thinking-btn')) $('thinking-btn').onclick = (e?: any) => { e.stopPropagation(); openThinkingMenu(); };

/* right-click menus: a session row (wired in renderSessions) or a message */
chat.addEventListener('contextmenu', (e?: any) => {
  const node = e.target.closest('.msg');
  if (!node || node.classList.contains('compaction')) return;
  e.preventDefault();
  const attach = e.target && e.target.closest ? e.target.closest('.msg-attach') : null;
  openTurnMenu(node, { x: e.clientX, y: e.clientY }, attach);
});

/* instances: the button opens the switcher, and the dots refresh in the
 * background so a busy agent on another machine shows up on its own */
if ($('btn-subagents')) {
  $('btn-subagents').onclick = (e?: any) => { e.stopPropagation(); openSubagentsMenu($('btn-subagents')); };
  updateSubagentsBtn();
}
if ($('plain-exit')) {
  $('plain-exit').onclick = async () => {
    const btn = $('plain-exit');
    btn.disabled = true;
    try {
      const r: any = await fetch(api('/api/agent-mode'), {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'normal' }),
      });
      const d: any = await r.json();
      if (!r.ok || !d.ok) throw new Error(d.error || `failed (${r.status})`);
      toast('Leaving plain chat…');
    } catch (e: any) {
      toast(`Could not leave plain chat: ${e.message}`, 'error');
    } finally { btn.disabled = false; }
  };
}
if ($('subagent-close')) $('subagent-close').onclick = () => $('subagent-dialog').close();
if ($('subagent-copy')) $('subagent-copy').onclick = () => copyText($('subagent-body').textContent || '', 'Copied what it wrote');
/* ── dropping a file on a settings row ───────────────────────────────────
 * The upload buttons work, but dropping a picture straight onto the row you want
 * it in is the obvious thing to try - and it did nothing (the page only accepted
 * drops in the chat). These rows take the same files as their buttons. */
export function wireDropRow(node?: any, onFile?: any, label?: any) {
  if (!node) return;
  const stop = (e?: any) => { e.preventDefault(); e.stopPropagation(); };
  const clear = () => node.classList.remove('drop-ok');
  node.addEventListener('dragover', (e?: any) => {
    const types = e.dataTransfer && e.dataTransfer.types;
    if (!types || !types.includes('Files')) return;   // a session row being dragged, not a file
    stop(e);
    e.dataTransfer.dropEffect = 'copy';
    node.classList.add('drop-ok');
  });
  node.addEventListener('dragleave', clear);
  node.addEventListener('drop', (e?: any) => {
    const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (!f) return undefined;
    stop(e);
    clear();
    hideDropOverlay();          // this row stops propagation, so nothing else can
    if (label) toast(`${label}: ${f.name}`);
    return onFile(f);
  });
}

wireDropRow($('set-avatar-preview') && $('set-avatar-preview').closest('.avatar-row'), (f?: any) => acceptAvatarFile(f), 'Profile image');
// Issue #7: the reader's own picture takes a dropped file too, like the agent's.
wireDropRow($('set-user-avatar-preview') && $('set-user-avatar-preview').closest('.avatar-row'), (f?: any) => acceptUserAvatarFile(f), 'Your picture');
wireDropRow($('bg-input') && $('bg-input').closest('.rate-row'), (f?: any) => setBackgroundFromFile(f), 'Background');
wireDropRow($('setup-avatar-preview') && $('setup-avatar-preview').closest('.avatar-row'), (f?: any) => acceptAvatarFile(f), 'Agent pfp');
wireDropRow($('setup-user-avatar-preview') && $('setup-user-avatar-preview').closest('.avatar-row'), (f?: any) => acceptUserAvatarFile(f), 'Your pfp');

/* The empty part of the session list: right-click for a new folder, drop a
 * session there to take it out of its folder. */
(function wireSessionList() {
  const list = $('session-list');
  if (!list) return;
  try {
    const raw = localStorage.getItem('piwebui-folders-collapsed');
    if (raw) S.collapsedFolders = JSON.parse(raw) || {};
  } catch { /* private mode */ }
  list.addEventListener('contextmenu', (e?: any) => {
    if (e.target.closest('.session-item') || e.target.closest('.session-folder')) return;
    e.preventDefault();
    openMenu(e.target.closest('.session-list') || list, [
      { label: 'refresh the list', onPick: () => refreshSessions(true) },
      // Keep "new folder…" at the bottom: it is the occasional action here,
      // while refreshing is what this menu is usually opened for.
      { label: 'new folder…', hint: 'group sessions by hand', onPick: () => addFolderDialog() },
    ], { title: 'sessions', width: 320, force: true, at: { x: e.clientX, y: e.clientY } });
  });
  list.addEventListener('dragover', (e?: any) => {
    if (!dragSession) return;
    if (e.target.closest('.session-folder') || e.target.closest('.session-item')) return;
    e.preventDefault();
    list.classList.add('drop-here');
  });
  list.addEventListener('dragleave', () => list.classList.remove('drop-here'));
  list.addEventListener('drop', (e?: any) => {
    list.classList.remove('drop-here');
    if (e.target.closest('.session-folder') || e.target.closest('.session-item')) return;
    if (!dragSession) return;
    e.preventDefault();
    assignToFolder(dragSession, null);   // out of every folder
  });
})();

if ($('btn-bell')) {
  $('btn-bell').onclick = (e?: any) => { e.stopPropagation(); openNoticesDialog(); };
  const done = $('notices-done');
  if (done) done.onclick = () => closeNoticesDialog();
  const clear = $('notices-clear');
  if (clear) clear.onclick = () => { S.notices = []; renderNotices(); updateBell(); };
  const dlg = $('notices-dialog');
  if (dlg) {
    // Esc and the backdrop close it like any other dialog, and either way the
    // badge is cleared on the way out rather than on the way in - the mark should
    // survive while the panel is open and you are still reading it.
    dlg.addEventListener('close', () => { S.noticesUnread = 0; updateBell(); });
  }
  updateBell();
}

if ($('btn-instance')) {
  $('btn-instance').onclick = (e?: any) => { e.stopPropagation(); openInstanceMenu($('btn-instance')); };
  updateInstanceBtn();
  setTimeout(() => { pollInstances().catch(() => {}); }, 1500);
  startGoalPoll();
  refreshGoals().catch(() => {});
  // Every eight seconds means a request to every configured instance, all day,
  // to keep one dot in a menu that is closed almost all of the time - and to
  // notice a background instance finishing while this window is hidden or
  // minimised, which is exactly when the completion notification is wanted.
  // The menu is refreshed in place when it happens to be open.
  setInterval(() => {
    pollInstances().catch(() => {});
  }, 8000);
}

// Reopen the shorts panel if it was open when the page last unloaded.
if (typeof shortsAreDesktopOnly === 'function' && shortsAreDesktopOnly()
  && SET.reelsOpen && SHORTS_FEEDS[SET.shortsProvider || 'instagram']) {
  setTimeout(() => { if (reelsHidden()) showReels(SET.shortsProvider); }, 600);
}
