/*
 * Tool card body visibility.
 *
 * A leaf module on purpose. It reads SET from settings-store, which imports
 * nothing at all, so transcript.ts, stream.ts and settings.ts can all reach it
 * without adding an edge to the app <-> settings import cycle that already
 * exists in this tree.
 *
 * Why this module exists. `autoExpandTools` decides whether a tool card's body is
 * open by default. It used to be read in exactly one place - the toggle's own
 * change handler in settings.ts - while every site that filled a body called
 * `classList.remove('hidden')` unconditionally. The setting therefore only ever
 * applied to the cards that happened to be on screen when the toggle was flipped;
 * a card created afterwards opened no matter what the setting said. That is why
 * turning auto expand off appeared to do nothing at all.
 *
 * The rules, decided here at render time so they cannot drift between callers:
 *   - an empty body stays closed. Expanding one produced a tall blank card that
 *     read as a broken tool call (issue #290 follow-up);
 *   - a body the reader chose stays as they chose it. The click outranks the
 *     default, so later content must not collapse a card they opened - and must
 *     not reopen one they closed either. The choice is a state, not a flag.
 */
import { SET } from '@/settings-store';

/* Would this body show anything? Markup with no text and no picture, diff or
 * drawing would be a tall blank card, which is the case the guard exists for.
 * The selector matches the one the settings toggle used before this was shared. */
function hasContent(body: any): boolean {
  if (!body) return false;
  if (body.textContent && body.textContent.trim()) return true;
  return !!body.querySelector('img, .img-chip, .diffbox, canvas');
}

/* Show or hide one card body. Call this after filling a body, in place of
 * removing 'hidden' - it applies the setting and keeps an empty body closed. */
export function syncToolBodyOpen(body?: any): void {
  if (!body) return;
  /* `undefined` means nobody has expressed a preference, so the setting decides.
   * Once the reader clicks, their choice decides - in both directions. An empty
   * body still stays closed either way: a card expanded to nothing is the tall
   * blank rectangle the #290 follow-up was about. */
  if (typeof body._manualOpen === 'boolean') {
    body.classList.toggle('hidden', !body._manualOpen || !hasContent(body));
    return;
  }
  body.classList.toggle('hidden', !hasContent(body) || SET.autoExpandTools !== true);
}

/* Apply the setting to every card already on screen. The toggle's change handler
 * uses this: the setting is about new cards, but a reader who flips it expects
 * the ones in front of them to follow. */
export function applyAutoExpandToVisibleToolCards(): void {
  document.querySelectorAll('.tool-card .tool-body').forEach((b: any) => syncToolBodyOpen(b));
}