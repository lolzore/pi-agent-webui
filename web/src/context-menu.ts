/*
 * The Electron app's editable right-click menu.
 *
 * Electron does not draw a context menu on its own, and the native GTK menu it
 * can draw looks nothing like the rest of the window. The main process forwards
 * an editable context-menu event here with the spellcheck suggestions; this
 * renders the same .model-menu component the model/thinking/settings pickers
 * use, then sends the chosen action back.
 */
import { openMenu } from '@/model-menu';

(function () {
  if (!window.piDesktop || typeof window.piDesktop.onContextMenu !== 'function') return;

  const EDITABLE_SELECTOR = 'input, textarea, select, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]';
  const editableFrom = (node?: any) => (node && node.closest ? node.closest(EDITABLE_SELECTOR) : null);

  /* Decorative media must never own the right-click menu: the main process
   * needs the editable context-menu event to reach it with the spelling and
   * grammar suggestions, and a background video sitting behind the page must
   * not answer with player controls. Editable fields are deliberately left
   * alone here so that event still fires. */
  document.addEventListener('contextmenu', (e?: any) => {
    const t = e.target;
    if (!t || !t.closest) return;
    if (t.closest('#bg-media') || (t.matches && t.matches('video.bg-node, video.avatar, video.fav-source'))) {
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  }, true);

  let anchor: any = null;
  function menuAnchor() {
    if (anchor && anchor.isConnected) return anchor;
    anchor = document.createElement('span');
    anchor.id = 'pi-context-anchor';
    anchor.style.cssText = 'position:fixed;width:1px;height:1px;pointer-events:none;left:-9999px;top:-9999px;';
    document.body.appendChild(anchor);
    return anchor;
  }

  window.piDesktop.onContextMenu((data?: any) => {
    if (!data || !Number.isFinite(Number(data.x)) || !Number.isFinite(Number(data.y))) return;
    const x = Number(data.x), y = Number(data.y);
    /* Right-clicking an input does not always focus it; refocus before the
     * action so cut/copy/paste and replaceMisspelling hit the field the menu
     * was opened on. */
    let target: any = null;
    try {
      const at = document.elementFromPoint(x, y);
      const ed = editableFrom(at) || (data.isEditable ? editableFrom(document.activeElement) : null);
      if (ed) { target = ed; target.focus(); }
      else if (at && (at as any).isContentEditable) { target = at; target.focus(); }
      else target = null;
    } catch { target = null; }

    const act = (action?: any, value?: any) => () => {
      try { if (target && target.isConnected) target.focus(); } catch { /* gone */ }
      try { window.piDesktop.contextAction(action, value); } catch { /* bridge gone */ }
    };
    const items: any[] = [];
    const suggestions = Array.isArray(data.suggestions) ? data.suggestions : [];
    if (data.misspelledWord) {
      for (const s of suggestions) items.push({ label: s, onPick: act('replace', s) });
      if (!suggestions.length) items.push({ label: 'No spelling suggestions', cls: 'disabled' });
      items.push({ label: 'Add to dictionary', onPick: act('dictionary', data.misspelledWord) });
      items.push({ sep: true });
    }
    if (data.isEditable) {
      if (data.canCut !== false) items.push({ label: 'Cut', onPick: act('cut') });
      if (data.canCopy !== false) items.push({ label: 'Copy', onPick: act('copy') });
      if (data.canPaste !== false) items.push({ label: 'Paste', onPick: act('paste') });
      items.push({ sep: true });
      if (data.canSelectAll !== false) items.push({ label: 'Select all', onPick: act('selectAll') });
    } else if (data.selectionText) {
      items.push({ label: 'Copy', onPick: act('copy') });
      items.push({ label: 'Select all', onPick: act('selectAll') });
    }
    if (!items.length) return;
    const a = menuAnchor();
    a.style.left = `${x}px`;
    a.style.top = `${y}px`;
    openMenu(a, items, { at: { x, y }, width: 220 });
  });
})();
