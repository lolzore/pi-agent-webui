/*
 * A markdown preview for the composer (issue #4).
 *
 * Everything the agent writes is rendered; what you type was not, so writing a
 * list, a code block or a quote meant typing the syntax and hoping it landed
 * well. This shows the same rendering of the same text underneath the box.
 *
 * It is a preview and nothing more, and that is the point. Nothing here reads
 * the textarea in order to change it, and nothing writes to it, so what goes to
 * pi is exactly what was typed - the two never meet. That is the property the
 * issue asks for, and the reason this is a pane rather than syntax colouring
 * inside the textarea: colouring in place means a second copy of the text that
 * has to be kept in step with the real one, and every way of getting that wrong
 * is a way of sending something other than what the reader typed.
 *
 * Imports leaves only (dom, settings-store, markdown), so composer.ts can import
 * this without closing a cycle.
 */
import { input } from '@/dom';
import { renderMarkdown } from '@/markdown';
import { SET } from '@/settings-store';

/* Fast typing fires an input event per keystroke. Rendering is the expensive
 * half of what happens on one, so it waits for a pause; the delay is well under
 * the interval between deliberate keystrokes, so the preview reads as live. */
const DEBOUNCE_MS = 120;

let timer: any = null;
let node: any = null;
let painted = '';

/* The preview sits inside the sticky composer dock, so showing or hiding it
 * changes the dock's height - which is the space #btn-jump-top is kept clear of.
 * composer.ts registers a re-measure here; this module stays ignorant of what
 * that is for. Announced only on the transitions that actually resize the dock,
 * not on every keystroke. */
let onChanged: (() => void) | null = null;
export function setComposerPreviewChangeHandler(fn?: any): void {
  onChanged = typeof fn === 'function' ? fn : null;
}
function announceChange(): void {
  if (!onChanged) return;
  try { onChanged(); } catch { /* a broken listener must not break typing */ }
}

function host(): any {
  if (node === null) node = document.getElementById('composer-preview');
  return node;
}

export function hideComposerPreview(): void {
  if (timer) { clearTimeout(timer); timer = null; }
  const el = host();
  const wasShown = !!el && !el.classList.contains('hidden');
  painted = '';
  if (!el) return;
  el.innerHTML = '';
  el.classList.add('hidden');
  if (wasShown) announceChange();
}

/* Call this whenever the composer's text changes. Coalesces a burst into one
 * render, and is safe to call when the preview is switched off. */
export function refreshComposerPreview(): void {
  if (timer) clearTimeout(timer);
  timer = setTimeout(paintComposerPreview, DEBOUNCE_MS);
}

/* Render now. Also what the settings toggle calls, so switching the pane on does
 * not leave it empty until the next keystroke. */
export function paintComposerPreview(): void {
  timer = null;
  const el = host();
  if (!el) return;
  const text = String(input && input.value ? input.value : '');
  if (!SET.composerPreview || !text.trim()) { hideComposerPreview(); return; }
  /* A paste or a completion can land the same text twice; repainting identical
   * input would rebuild the same DOM for nothing. */
  if (text === painted) return;
  const wasHidden = el.classList.contains('hidden');
  painted = text;
  /* Same unwrapping the transcript does, so a single paragraph does not arrive
   * with the extra leading margin it would have inside a bubble. */
  el.innerHTML = renderMarkdown(text).replace(/^<p>/, '').replace(/<\/p>$/, '');
  el.classList.remove('hidden');
  if (wasHidden) announceChange();
}
