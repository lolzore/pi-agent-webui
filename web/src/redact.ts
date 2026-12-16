/*
 * Streamer mode: keep the reader's own name off the screen.
 *
 * A leaf module - it reads SET from settings-store, which imports nothing, so
 * any module can reach it without adding an edge to the app <-> settings cycle.
 *
 * The terms come from the reader, in Settings. Automatic detection would be
 * nicer but the bridge is the only thing that knows the OS account name, and a
 * browser module cannot read it - that needs a bridge endpoint and is not here
 * yet. Until it is, the reader types the name once and every surface that goes
 * through redactText() is clean.
 *
 * Deliberately display-only. Nothing the agent reads is rewritten: changing the
 * model's context to hide a name would change what it does, and a streamer needs
 * the *output* clean, not a different agent.
 */
import { SET } from '@/settings-store';

export function streamerModeOn(): boolean {
  return SET.streamerMode === true;
}

/* The replacement, defaulting to something that reads as redaction rather than
 * as a typo. An empty field means "use the default", not "replace with nothing". */
function replacement(): string {
  const r = String(SET.streamerReplace == null ? '' : SET.streamerReplace);
  return r.trim() === '' ? '[redacted]' : r;
}

/* One compiled matcher, rebuilt only when the mode, the replacement or the term
 * list changes. renderMarkdown() runs on every paint of a streaming message, so
 * compiling per call would show up. */
let cache: { key: string; re: RegExp | null } = { key: '', re: null };

function matcher(): RegExp | null {
  const terms = String(SET.streamerTerms == null ? '' : SET.streamerTerms);
  /* Split on newlines and the punctuation a list of names is actually typed
   * with. Two characters is the floor: a one-character term would match inside
   * ordinary words and destroy the transcript. */
  const list = terms.split(/[\n,;]+/).map((t) => t.trim()).filter((t) => t.length >= 2);
  const key = `${streamerModeOn() ? 1 : 0}\u0000${replacement()}\u0000${list.join('\u0001')}`;
  if (cache.key === key) return cache.re;
  if (!streamerModeOn() || !list.length) { cache = { key, re: null }; return null; }
  const src = list.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  cache = { key, re: new RegExp(src, 'gi') };
  return cache.re;
}

/* Replace every configured term in a string. When the mode is off, or nothing is
 * configured, this returns the input untouched and compiles nothing.
 *
 * Substring matching is the point: `C:\Users\jane.doe\project` is covered by
 * entering `jane.doe`, because the name inside the path is replaced and the rest
 * of the path is left alone. Case-insensitive, so `Jane.Doe` goes too. */
export function redactText(s?: any): any {
  if (s == null) return s;
  const text = typeof s === 'string' ? s : String(s);
  if (!text) return s;
  const re = matcher();
  if (!re) return s;
  re.lastIndex = 0;
  return text.replace(re, replacement());
}