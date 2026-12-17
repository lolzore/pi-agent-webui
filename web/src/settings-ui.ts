/*
 * The settings dialog's own logic: applying a settings object to the page,
 * the system-font picker, the done-sound UI, the agent reload, the cursor
 * preview, LAN access, pi's compaction setting and the first-run setup dialog.
 *
 * Split out of app.js (issue #54, phase 7). Loaded before app.js; the names
 * stay global, so nothing else changed. Behaviour is unchanged.
 */
import { setJumpTopDockH } from '@/app';
import { AVATAR_ALL, S, animateAvatarGroup, api, displayAgentName, ensureStreamerIdentity, measureJumpTopDock, refreshAvatars, startGamerAccent, stopGamerAccent } from '@/app';
import { applyCustomCursor } from '@/appearance';
import { hideComposerPreview, paintComposerPreview } from '@/composer-preview';
import { absorbFromParam } from '@/instances';
import { applyBackgroundMedia, applyBgAudio, applyThemeColours, updateFavicon } from '@/media';
import { openMenu } from '@/model-menu';
import { applyPetSettings } from '@/pet';
import { refreshSessions, updateDocumentTitle } from '@/sessions';
import { SET, saveSettings } from '@/settings-state';
import { SHORTS_FEEDS, shortsAreDesktopOnly } from '@/shorts';
import { toast } from '@/toasts';
import { markHollowMessages, refreshMessages } from '@/transcript';
import { $, el } from '@/util';

/* ── settings notes behind a ? (issue #219) ──────────────────────────────
 * Explanatory prose used to sit under every row of the settings dialog. The
 * notes are still in the DOM - a few of them (the Extensions tab's paths) are
 * updated by other code - but they live in #settings-help-sources and are only
 * read out when their question mark is hovered, focused or pinned. */
export let helpPopEl: any = null;
export let helpAnchor: any = null;
export let helpPinned = false;
export let helpHideTimer: any = null;

export function helpPopup() {
  if (helpPopEl && helpPopEl.isConnected) return helpPopEl;
  helpPopEl = el('div', 'help-pop hidden');
  helpPopEl.id = 'help-pop';
  helpPopEl.setAttribute('role', 'tooltip');
  document.body.appendChild(helpPopEl);
  helpPopEl.addEventListener('pointerenter', () => {
    if (helpHideTimer) { clearTimeout(helpHideTimer); helpHideTimer = null; }
  });
  helpPopEl.addEventListener('pointerleave', () => {
    if (!helpPinned) scheduleHelpHide();
  });
  return helpPopEl;
}

export function positionHelp(anchor?: any) {
  const pop = helpPopup();
  const r = anchor.getBoundingClientRect();
  pop.style.visibility = 'hidden';
  pop.style.left = '0px';
  pop.style.top = '0px';
  const pw = pop.offsetWidth;
  const ph = pop.offsetHeight;
  const left = Math.max(8, Math.min(r.left, window.innerWidth - pw - 8));
  let top = r.bottom + 8;
  if (top + ph > window.innerHeight - 8) top = Math.max(8, r.top - ph - 8);
  pop.style.left = `${left}px`;
  pop.style.top = `${top}px`;
  pop.style.visibility = '';
}

export function showHelp(anchor?: any) {
  if (!anchor || !anchor._helpSrc) return;
  if (helpHideTimer) { clearTimeout(helpHideTimer); helpHideTimer = null; }
  const pop = helpPopup();
  // Read the source now, not when the icon was built: the Extensions tab's
  // paths and the done-sound note are rewritten after the dialog opens.
  pop.innerHTML = anchor._helpSrc.innerHTML;
  // A modal <dialog> is in the top layer, so a tooltip on <body> would paint
  // underneath it. Put the popup inside the dialog the icon belongs to.
  const host = anchor.closest('dialog[open]') || document.body;
  if (pop.parentElement !== host) host.appendChild(pop);
  pop.classList.remove('hidden');
  if (helpAnchor && helpAnchor !== anchor) helpAnchor.setAttribute('aria-expanded', 'false');
  helpAnchor = anchor;
  anchor.setAttribute('aria-expanded', 'true');
  positionHelp(anchor);
}

export function scheduleHelpHide() {
  if (helpHideTimer) clearTimeout(helpHideTimer);
  helpHideTimer = setTimeout(() => { helpHideTimer = null; hideHelp(); }, 140);
}

export function hideHelp() {
  if (helpHideTimer) { clearTimeout(helpHideTimer); helpHideTimer = null; }
  if (helpAnchor) helpAnchor.setAttribute('aria-expanded', 'false');
  helpAnchor = null;
  helpPinned = false;
  if (helpPopEl) helpPopEl.classList.add('hidden');
}

export function upgradeSettingsNotes() {
  const root = $('settings-dialog');
  if (!root || root.dataset.helpReady === '1') return;
  root.dataset.helpReady = '1';
  const sink = $('settings-help-sources') || (() => {
    const box = el('div', 'help-sources hidden');
    box.id = 'settings-help-sources';
    box.setAttribute('aria-hidden', 'true');
    root.appendChild(box);
    return box;
  })();
  for (const note of [...root.querySelectorAll('[data-note-help]')]) {
    const target = note.getAttribute('data-help-target')
      ? root.querySelector(note.getAttribute('data-help-target'))
      : null;
    if (!target) continue;               // leave the note visible rather than lose it
    if (note.parentElement && note.parentElement.classList.contains('settings-grid')) {
      // the empty grid label in front of a note was only there to put it on its
      // own row; keeping it would leave a permanent hole where the note was
      const prev = note.previousElementSibling;
      if (prev && prev.tagName === 'LABEL' && !prev.textContent.trim() && !prev.children.length) prev.remove();
    }
    const icon = document.createElement('button');
    icon.type = 'button';
    icon.className = 'help-tip';
    icon.textContent = '?';
    icon.setAttribute('aria-label', 'Help');
    icon.setAttribute('aria-expanded', 'false');
    (icon as any)._helpSrc = note;
    target.appendChild(icon);
    if (target.tagName === 'LABEL') target.classList.add('has-help');
    sink.appendChild(note);              // keeps its ids and its live updates
  }
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', upgradeSettingsNotes);
else upgradeSettingsNotes();

document.addEventListener('pointerover', (e?: any) => {
  const t = e.target && e.target.closest ? e.target.closest('.help-tip') : null;
  if (t) showHelp(t);
});
document.addEventListener('pointerout', (e?: any) => {
  const t = e.target && e.target.closest ? e.target.closest('.help-tip') : null;
  if (!t) return;
  if (helpPinned && helpAnchor === t) return;
  if (t.contains(e.relatedTarget)) return;
  scheduleHelpHide();
});
document.addEventListener('focusin', (e?: any) => {
  const t = e.target && e.target.closest ? e.target.closest('.help-tip') : null;
  if (t) showHelp(t);
});
document.addEventListener('focusout', (e?: any) => {
  const t = e.target && e.target.closest ? e.target.closest('.help-tip') : null;
  if (t && !helpPinned) scheduleHelpHide();
});
document.addEventListener('click', (e?: any) => {
  const t = e.target && e.target.closest ? e.target.closest('.help-tip') : null;
  if (t) {
    e.preventDefault();
    e.stopPropagation();
    if (helpPinned && helpAnchor === t) hideHelp();
    else { helpPinned = true; showHelp(t); }
    return;
  }
  if (helpPinned && helpPopEl && !helpPopEl.contains(e.target)) hideHelp();
});
document.addEventListener('keydown', (e?: any) => {
  if (e.key === 'Escape' && !helpPopEl?.classList.contains('hidden')) { e.preventDefault(); e.stopPropagation(); hideHelp(); }
});
window.addEventListener('resize', hideHelp);
/* A fixed-position help popup does not travel with its anchor. It used to hide
 * on *any* scroll, and the transcript pins itself to the bottom several times a
 * second while the agent streams - so a ? opened in Settings closed by itself
 * when the agent wrote its next line (issue #289). Reposition it instead: the
 * anchor is still where it was, so the popup should still be there. Only a
 * scroll that actually takes the anchor out of view closes it. */
window.addEventListener('scroll', (e?: any) => {
  if (!helpAnchor || !helpPopEl || helpPopEl.classList.contains('hidden')) return;
  const t = e && e.target;
  if (t && t.closest && t.closest('#help-pop')) return;   // reading a long note
  const r = helpAnchor.getBoundingClientRect();
  if (r.bottom <= 0 || r.top >= window.innerHeight) { hideHelp(); return; }
  positionHelp(helpAnchor);
}, true);
export const settingsDialogEl = $('settings-dialog');
if (settingsDialogEl) settingsDialogEl.addEventListener('close', hideHelp);

/* Auto-expand only makes sense while the matching "show" toggle is on. The
 * settings grid places a label and its control explicitly, so hide the whole
 * pair (the empty column-1 label and the checkbox) instead of leaving a gap. */
export function syncDependentSettings() {
  const showThinking = $('set-show-thinking')?.checked !== false;
  const showTools = $('set-show-tools')?.checked !== false;
  for (const id of ['row-expand-thinking-label', 'row-expand-thinking']) {
    const row = $(id);
    if (row) row.classList.toggle('hidden', !showThinking);
  }
  for (const id of ['row-expand-tools-label', 'row-expand-tools']) {
    const row = $(id);
    if (row) row.classList.toggle('hidden', !showTools);
  }
}

/* Streamer mode (issue #8 follow-up): turning it on or off has to change what
 * is on screen now, not only future renders. The transcript is rebuilt from
 * the session (redaction happens while painting), the sidebar title and the
 * topbar session name are repainted, and existing notice rows re-render through
 * redactText on their next paint. */
export function refreshStreamerRedaction() {
  updateDocumentTitle();
  refreshSessions().catch(() => {});
  refreshMessages().catch(() => {});
  if (SET.streamerMode) ensureStreamerIdentity();
}

export function applySettings() {
  // The name lives in the instance button now (it doubles as "who you are
  // looking at"), so guard it: a page without it must not break every setting.
  const nameEl = $('instance-name') || $('agent-title');
  if (nameEl) nameEl.textContent = displayAgentName() || 'pi agent';
  updateDocumentTitle();
  if (SET.streamerMode) ensureStreamerIdentity();
  const tts = $('btn-tts');
  if (tts) {
    tts.textContent = S.autoTts ? 'TTS on' : 'TTS off';
    tts.classList.toggle('on', S.autoTts);
  }
  // reflect in already-rendered "who" lines
  document.querySelectorAll('.msg.assistant .who .agent-name-label').forEach((e?: any) => {
    e.textContent = displayAgentName() || 'pi';
  });
  const meName = (SET.userName || '').trim() || 'you';
  document.querySelectorAll('.msg.user .who .who-text').forEach((e?: any) => {
    const t = e.textContent || '';
    const i = t.indexOf(' · ');
    e.textContent = `${meName}${i >= 0 ? t.slice(i) : ''}`;
  });
  refreshAvatars();
  applyPetSettings();
  // thinking blocks visibility
  document.body.classList.toggle('hide-thinking', SET.showThinking === false);
  document.body.classList.toggle('hide-tools', SET.showToolCalls === false);
  markHollowMessages();
  const stt = $('set-show-tools');
  if (stt) stt.checked = SET.showToolCalls !== false;
  const st = $('set-show-thinking');
  if (st) st.checked = SET.showThinking !== false;
  const cprev = $('set-composer-preview');
  if (cprev) cprev.checked = !!SET.composerPreview;
  syncDependentSettings();
  // theme
  applyAppearanceMode();
  applyThemeColours();
  const avSize = Math.max(16, Math.min(120, Number(SET.avatarSize) || 34));
  document.documentElement.style.setProperty('--avatar-size', `${avSize}px`);
  const bashTimeout = $('set-bash-timeout');
  if (bashTimeout) {
    const seconds = Math.max(0, Math.min(480, Math.round((Number(SET.bashTimeout) || 0) / 30) * 30));
    bashTimeout.value = String(seconds);
    const label = $('set-bash-timeout-val');
    if (label) label.textContent = bashTimeoutLabel(seconds);
  }
  // Gamer mode takes the accent over: the wheel turns once every 16 seconds, so
  // it reads as a living theme rather than a strobe. Everything that uses
  // --accent (buttons, rings, scrollbars, highlights) follows along.
  if (SET.gamerMode) startGamerAccent(); else stopGamerAccent();
  updateFavicon();
  applyBackgroundMedia();
  // Background transparency, separate from the panels': a bright photo can be
  // unusable at full strength even with the chat itself fully transparent.
  const bgAlpha = Math.max(0, Math.min(1, (SET.bgOpacity == null ? 100 : Number(SET.bgOpacity)) / 100));
  const bgHost = $('bg-media');
  if (bgHost) bgHost.style.opacity = String(bgAlpha);
  applyBgAudio(document.querySelector('#bg-media video'));
  // chat-panel transparency (0 = fully transparent, 100 = solid)
  const alpha = SET.chatOpacity == null ? 1 : Math.max(0, Math.min(1, Number(SET.chatOpacity) / 100));
  const rootStyle = document.documentElement.style;
  rootStyle.setProperty('--ui-alpha', String(alpha));
  // ...and the frosted-glass filters, only when there is something to see
  // through. At full opacity the blur is 0px, but a `backdrop-filter` still
  // makes the browser keep a backdrop snapshot per element and composite it -
  // on every bubble and tool card in the transcript. Asking for a blur that
  // cannot be seen was the single most expensive thing this page did while
  // nothing was happening, so the declarations are not even present then.
  document.body.classList.toggle('ui-blur', alpha < 0.995);
  applyCustomCursor();
  // the jump-to-top button is parked above the composer, and the composer's
  // height just changed (text size, transparency, a different chat font)
  setJumpTopDockH(0);
  measureJumpTopDock();
  // chat font + text size. SET.fontFamily is either a preset key ('', mono,
  // serif, rounded) or a raw system font family name from the picker. The family
  // list and the emoji fallback are at module scope now (see fontFamilyFor at the
  // bottom of this file), so the font preview is built from the same values and
  // cannot disagree with what gets applied here.
  rootStyle.setProperty('--chat-font', fontFamilyFor(SET.fontFamily));
  const chatPx = Number(SET.chatFontSize) || 14;
  rootStyle.setProperty('--chat-size', `${chatPx}px`);
  // Chat text is written in fixed sizes all over the stylesheet (thinking
  // blocks, code, tool cards, the message header). They all multiply by this
  // ratio, so the size setting moves the whole conversation together instead of
  // only the plain paragraphs.
  rootStyle.setProperty('--chat-scale', String(chatPx / 14));
  // shorts button follows the chosen feed
  const reels = $('btn-reels');
  if (reels) {
    const feed = SHORTS_FEEDS[SET.shortsProvider || 'instagram'];
    const desktop = typeof shortsAreDesktopOnly === 'function' && shortsAreDesktopOnly();
    if (feed && desktop) {
      reels.classList.remove('hidden');
      reels.textContent = feed.label;
      reels.title = `Open ${feed.label} in the app's own pane`;
    } else {
      reels.classList.add('hidden');
    }
  }
  /* The setup screen asks for a feed too, and it is the same answer. */
  const setupFeed = $('setup-shorts-provider');
  if (setupFeed) {
    const desktop = typeof shortsAreDesktopOnly === 'function' && shortsAreDesktopOnly();
    setupFeed.classList.toggle('hidden', !desktop);
    const setupLabel = $('setup-shorts-label');
    if (setupLabel) setupLabel.classList.toggle('hidden', !desktop);
  }
  // auto-expand defaults are applied when a block is rendered (makeThinking /
  // makeToolCard) and when the setting itself changes - never here. Resetting
  // every already-rendered block made unrelated settings (opacity, font size,
  // avatar size, cursor) close a thinking block or tool body the reader had
  // opened.
  // Runs here, once the settings are in: ?from=<instance> from the switcher.
  absorbFromParam();
  // The chatbox transparency readout used to be load-time wiring; it reads SET,
  // and this file loads before app.js defines it (issue #54 phase 7).
  $('set-chat-opacity').value = SET.chatOpacity == null ? 100 : Number(SET.chatOpacity);
  $('set-chat-opacity-val').textContent = `${SET.chatOpacity == null ? 100 : Number(SET.chatOpacity)}%`;
}

/* Searchable system-font picker: enumerate installed fonts via the bridge
 * (Windows font registry) and offer them in a datalist under the font input.
 * Preset names (System/Monospace/Serif/Rounded) stay available too. */
export let systemFontsLoaded = false;
export let systemFontsLoading: any = null;
export let systemFonts: any[] = [];

/* The system font list is built when the font box is actually used, not when the
 * settings dialog opens.
 *
 * It is 295 options on this machine, they live in a hidden panel, and nothing can
 * see them until the font picker drops down - but they were built on the first
 * settings open, into a dialog that was being laid out at that moment. The fetch
 * behind it answers in 130 ms warm and 347 ms cold here, and every one of those
 * options then takes part in the dialog layout.
 *
 * This is not claimed to be the whole of issue #45 - the profile attached to that
 * issue shows openSettings() itself at 285 ms, which I could not reproduce with a
 * fresh browser profile. It is the one measurable piece of work in the open path
 * with no reason to be there. See verify/probe-settings-open.js. */
export function loadSystemFonts() {
  const list = $('font-list');
  if (!list) return Promise.resolve();
  if (systemFontsLoaded) return Promise.resolve();
  if (systemFontsLoading) return systemFontsLoading;
  systemFontsLoading = (async () => {
    try {
      const d: any = await (await fetch(api('/api/system-fonts'))).json();
      const fonts = d.fonts || [];
      systemFonts = fonts;
      list.innerHTML = '';
      for (const f of fonts) list.appendChild(el('option', null, f));
      systemFontsLoaded = true;
      reconcileFontFamily();
    } catch { /* bridge may be old - picker still works with presets */ }
    finally { systemFontsLoading = null; }
  })();
  return systemFontsLoading;
}

/* Issue #293: old settings files can hold the registry label of a font instead
 * of its real family ("RWBY-Z-Regular" instead of "RWBY-Z"). The label is not a
 * family CSS can match, so the browser silently fell back to sans-serif and a
 * custom font choice looked broken. The picker reads the font files' own name
 * tables now; this repairs the value already saved, once, when the list is
 * available. */
function reconcileFontFamily() {
  const current = String(SET.fontFamily || '').trim();
  if (!current || !systemFonts.length) return;
  const same = (a?: any, b?: any) => String(a).toLowerCase() === String(b).toLowerCase();
  if (systemFonts.some((f?: any) => same(f, current))) return;
  const base = current
    .replace(/[\s_-]+(regular|italic|bold|black|light|medium|semibold|extralight|thin|book)$/i, '')
    .trim();
  // "RWBY-Z-Regular" strips to "RWBY-Z" (the real family); a label shaped like
  // "Cascadia Code Regular" strips to "Cascadia Code". Try the literal form and
  // its space/underscore spellings, so either separator style is repaired.
  const spellings = [base, base.replace(/[-_]+/g, ' '), base.replace(/\s+/g, '-')];
  const hit = systemFonts.find((f?: any) => spellings.some((v?: any) => same(f, v)));
  if (!hit) return;
  SET.fontFamily = hit;
  saveSettings();
  applySettings();
}

/* Build it the moment the font box is focused or typed in, so it is there by the
 * time the picker drops down - and never before then. */
for (const ev of ['focus', 'input', 'pointerdown']) {
  $('set-font').addEventListener(ev, () => { loadSystemFonts(); }, { passive: true });
}

export function applyFontChoice(value?: any) {
  const v = (value || '').trim();
  const preset: Record<string, any> = {
    '': '', 'system (segoe ui)': '', 'monospace': 'mono', 'serif': 'serif', 'rounded': 'rounded',
  };
  if (v.toLowerCase() in preset) SET.fontFamily = preset[v.toLowerCase()];
  else SET.fontFamily = v; // raw system font family name
  saveSettings();
}

$('set-font').oninput = (e?: any) => { applyFontChoice(e.target.value); };
$('set-font').onchange = (e?: any) => { applyFontChoice(e.target.value); };

/* The font box used to be a native <input list="font-list"> - the browser's
 * datalist, which has its own black dropdown and ignores the app's menu design.
 * The arrow button opens the same .model-menu component the model, thinking,
 * instance and settings dropdowns use; the input stays a free-text field for a
 * family the list does not know. */
export function fontMenuItems() {
  const current = String(SET.fontFamily || '');
  const pick = (label?: any, value?: any) => () => {
    const input = $('set-font');
    if (input) input.value = label;
    applyFontChoice(value);
  };
  const items: any[] = [
    { label: 'System (Segoe UI)', value: '', group: 'presets', active: current === '', onPick: pick('System (Segoe UI)', '') },
    { label: 'Monospace', value: 'mono', group: 'presets', active: current === 'mono', onPick: pick('Monospace', 'mono') },
    { label: 'Serif', value: 'serif', group: 'presets', active: current === 'serif', onPick: pick('Serif', 'serif') },
    { label: 'Rounded', value: 'rounded', group: 'presets', active: current === 'rounded', onPick: pick('Rounded', 'rounded') },
  ];
  for (const f of systemFonts) {
    items.push({ label: f, value: f, group: 'installed', active: current.toLowerCase() === f.toLowerCase(), onPick: pick(f, f) });
  }
  /* Hovering a row previews that font without committing to it (issue #3).
   * openMenu() calls these on mouseenter/mouseleave; see previewFont() below. */
  for (const it of items) {
    it.onHover = () => previewFont(it.value);
    it.onHoverEnd = () => previewFont(null);
  }
  return items;
}

export async function openFontMenu() : Promise<any> {
  await loadSystemFonts();
  openMenu($('set-font'), fontMenuItems(), {
    title: 'font', width: 340, search: 'search fonts…', below: true,
    previewText: 'The quick brown fox jumps over the lazy dog. 0123456789 {}[]();:<> — Abc abc',
  });
}

/* Clicking the font field itself opens the picker, like every other dropdown.
 * There is no separate arrow button; the field keeps its typing/combobox role. */
$('set-font').addEventListener('click', (e?: any) => {
  e.stopPropagation();
  openFontMenu().catch(() => { /* bridge may be old; the text box still works */ });
});
$('set-font').addEventListener('keydown', (e?: any) => {
  if (e.key === 'ArrowDown' || (e.key === 'Enter' && !e.isComposing)) {
    e.preventDefault();
    openFontMenu().catch(() => {});
  }
});
if ($('btn-font-reset')) $('btn-font-reset').onclick = () => {
  $('set-font').value = '';
  applyFontChoice('');
  toast('Font reset to system default');
};
$('set-font-size').oninput = (e?: any) => {
  SET.chatFontSize = parseInt(e.target.value, 10) || 14;
  $('set-font-size-val').textContent = `${SET.chatFontSize}px`;
  // size only: the rest of applySettings() sweeps the transcript and is not
  // needed on every tick of the slider
  document.documentElement.style.setProperty('--chat-size', `${SET.chatFontSize}px`);
  document.documentElement.style.setProperty('--chat-scale', String(SET.chatFontSize / 14));
  setJumpTopDockH(0);
  measureJumpTopDock();
};
$('set-font-size').onchange = () => saveSettings();

/* text outline + avatar size + typing */
$('set-text-outline').onchange = (e?: any) => { SET.textOutline = e.target.checked; saveSettings(); };
$('set-outline-color').oninput = (e?: any) => { SET.textOutlineColor = e.target.value; applyThemeColours(); };
$('set-outline-color').onchange = () => saveSettings();
$('set-avatar-size').oninput = (e?: any) => {
  SET.avatarSize = parseInt(e.target.value, 10);
  $('set-avatar-size-val').textContent = `${SET.avatarSize}px`;
  const avSize = Math.max(16, Math.min(120, Number(SET.avatarSize) || 34));
  document.documentElement.style.setProperty('--avatar-size', `${avSize}px`);
  setJumpTopDockH(0);
  measureJumpTopDock();
};
$('set-avatar-size').onchange = () => saveSettings();
function bashTimeoutLabel(seconds?: any) {
  const n = Number(seconds) || 0;
  if (!n) return 'off';
  return n % 60 === 0 ? `${n / 60} min` : `${n}s`;
}
$('set-bash-timeout').oninput = (e?: any) => {
  SET.bashTimeout = parseInt(e.target.value, 10) || 0;
  $('set-bash-timeout-val').textContent = bashTimeoutLabel(SET.bashTimeout);
};
$('set-bash-timeout').onchange = () => saveSettings();
$('set-avatar-animate').oninput = (e?: any) => {
  // The slider runs 0..9: 0 is "none of them", 1-8 are a cap, 9 is "all of
  // them". "All" is stored as a negative so it cannot be confused with the 0
  // an older build wrote for "none".
  const v = parseInt(e.target.value, 10) || 0;
  SET.avatarAnimate = v === 0 ? -1 : (v >= 9 ? AVATAR_ALL : v);
  $('set-avatar-animate-val').textContent =
    v === 0 ? 'none of them' : (v >= 9 ? 'all of them' : `${v} newest`);
  // The group is rebuilt straight away, so a released decoder goes now rather
  // than at the next transcript render.
  animateAvatarGroup();
};
$('set-avatar-animate').onchange = () => saveSettings();
$('set-type-anywhere').onchange = (e?: any) => { SET.typeAnywhere = e.target.checked; saveSettings(); };
/* Painted straight away rather than left to the next keystroke, so switching the
 * pane on shows the draft that is already in the box instead of an empty row. */
$('set-composer-preview').onchange = (e?: any) => {
  SET.composerPreview = e.target.checked;
  saveSettings();
  if (SET.composerPreview) paintComposerPreview(); else hideComposerPreview();
};

/* shorts feed */
$('set-shorts-provider').onchange = (e?: any) => { SET.shortsProvider = e.target.value; saveSettings(); };
$('set-shorts-auto').onchange = (e?: any) => { SET.shortsAutoOpen = e.target.checked; saveSettings(); };
$('set-auto-continue').onchange = (e?: any) => { SET.autoContinueAfterCompaction = e.target.checked; saveSettings(); };


/* Appearance mode (issue #1): 'dark' (the default, and what every profile
 * created before this existed renders as), 'light', or 'system'.
 *
 * The light palette is a set of custom properties under
 * :root[data-theme="light"] in the stylesheet, so switching is one attribute and
 * no rule is rewritten - every component that already reads a token follows.
 *
 * Exported and called from applySettings() rather than only at load, so the
 * setting takes effect from the dialog without a reload. */
export function applyAppearanceMode() {
  const mode = SET.appearanceMode === 'light' || SET.appearanceMode === 'system'
    ? SET.appearanceMode : 'dark';
  let theme = mode;
  if (mode === 'system') {
    const light = typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-color-scheme: light)').matches;
    theme = light ? 'light' : 'dark';
  }
  document.documentElement.dataset.theme = theme;
}

/* 'system' has to track the OS without a reload. The listener checks the setting
 * again on every change, so switching the mode back to dark or light and then to
 * system does not leave a stale handler driving the theme. */
if (typeof window.matchMedia === 'function') {
  try {
    window.matchMedia('(prefers-color-scheme: light)').addEventListener('change', () => {
      if (SET.appearanceMode === 'system') applyAppearanceMode();
    });
  } catch { /* older Safari: no addEventListener on MediaQueryList */ }
}

/* ── font family list and preview (issue #3) ───────────────────────────────
 *
 * The preset list and the emoji fallback used to be locals inside
 * applySettings(). They are module scope now so that the preview and the applied
 * value are built from one list. A second copy could drift, and the applied value
 * needs resolving before it means anything at all: issue #293 exists because old
 * settings files hold a registry *label* instead of a family name.
 *
 * Declared here rather than above applySettings() because they are only read from
 * function bodies, which all run after the module has finished evaluating. */
const FONT_MAP: Record<string, any> = {
  '': '"Segoe UI", system-ui, -apple-system, sans-serif',
  mono: 'var(--mono)',
  serif: 'Georgia, "Times New Roman", serif',
  rounded: '"Comfortaa", "Varela Round", "Trebuchet MS", "Segoe UI", sans-serif',
};
/* Issue #201: whatever font is chosen for the conversation, emoji keep a family
   that has colour glyphs. --chat-font is what #chat, the markdown blocks, the
   composer and the banner use, so the fallback belongs here - a fallback on body
   alone never reached the AI's own output. */
const EMOJI_FALLBACK = '"Segoe UI Emoji", "Apple Color Emoji", "Noto Color Emoji"';

/* The full CSS family list for a font choice: a preset key ('', mono, serif,
 * rounded) or a raw system family name from the picker. */
export function fontFamilyFor(value?: any): string {
  const v = String(value == null ? '' : value);
  const primary = FONT_MAP[v] ?? (v ? `"${v}", system-ui, sans-serif` : FONT_MAP['']);
  return `${primary}, ${EMOJI_FALLBACK}`;
}

/* Hovering a row in the font picker previews that font without committing to it.
 *
 * #font-preview normally reads --chat-font, so it tracks the committed selection
 * for free. A hover puts an inline family over the top of that and leaving the
 * rows clears it again - the inline style is the only thing that changes, so
 * nothing else on the page can be left in a preview state, and a hover can never
 * write to the transcript or to SET. */
function previewFont(value?: any) {
  const p = $('font-preview');
  if (!p) return;
  if (value == null) p.style.removeProperty('font-family');
  else p.style.fontFamily = fontFamilyFor(value);
}
