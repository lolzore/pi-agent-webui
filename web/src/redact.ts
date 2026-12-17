/*
 * Streamer mode: keep the reader's own identifying information off the screen.
 *
 * A leaf module - it reads SET from settings-store, which imports nothing, so
 * any module can reach it without adding an edge to the app <-> settings cycle.
 *
 * Streamer mode works out of the box: the bridge supplies the OS account name,
 * home folder and hostname (web/src/app.ts fetches /api/streamer-identity), and
 * redaction also recognizes the username inside Windows/macOS/Linux paths, IP
 * addresses, phone numbers, email addresses, MAC addresses, coordinates and
 * street addresses without the reader typing a list first. Settings -> "Names
 * to hide" stays as an optional extra list for anything else.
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

/* Names supplied by the bridge (or a test): OS username, home-folder name,
 * hostname. Merged with the reader's optional extra terms. */
let identityTerms: string[] = [];
export function setStreamerIdentity(info?: any) {
  const list: string[] = [];
  if (info && typeof info === 'object') {
    for (const v of [info.username, info.home ? String(info.home).split(/[/\\]/).filter(Boolean).pop() : '', info.hostname, info.host]) {
      if (typeof v === 'string' && v.trim()) list.push(v.trim());
    }
    if (Array.isArray(info.names)) for (const v of info.names) if (typeof v === 'string' && v.trim()) list.push(v.trim());
    if (typeof info.home === 'string' && info.home.trim()) list.push(info.home.trim());
  }
  identityTerms = [...new Set(list.filter((v) => v.length >= 2))];
  cache.key = '';
}

/* Paths often carry the operating-system username even before the identity
 * endpoint answers (or when viewing a session from another machine):
 *   C:\Users\jane.doe\..., /home/jane.doe/..., /Users/jane.doe/...
 * Those names are hidden inside the path and reused for standalone mentions in
 * the same text. Generic account names are skipped as standalone words so prose
 * such as "the user" is not shredded. */
const PATH_USER_RE = /((?:[A-Za-z]:\\Users\\|\/home\/|\/Users\/)([^\\/\s"'<>|]+))/g;
const GENERIC_USERS = new Set(['root', 'user', 'users', 'admin', 'administrator', 'public', 'default', 'guest', 'home', 'shared', 'all users']);

/* One compiled matcher for the configured list + bridge identity, rebuilt only
 * when the mode, the replacement or the term list changes. */
let cache: { key: string; re: RegExp | null } = { key: '', re: null };

function termList(): string[] {
  const raw = String(SET.streamerTerms == null ? '' : SET.streamerTerms);
  /* Split on newlines and the punctuation a list of names is actually typed
   * with. Two characters is the floor: a one-character term would match inside
   * ordinary words and destroy the transcript. */
  const list = raw.split(/[\n,;]+/).map((t) => t.trim()).filter((t) => t.length >= 2);
  const all = [...list, ...identityTerms].map((t) => t.trim()).filter((t) => t.length >= 2);
  return [...new Set(all)].sort((a, b) => b.length - a.length);
}

function matcher(): RegExp | null {
  const list = termList();
  const key = `${replacement()}\u0000${list.join('\u0001')}`;
  if (cache.key === key) return cache.re;
  if (!list.length) { cache = { key, re: null }; return null; }
  const src = list.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  cache = { key, re: new RegExp(src, 'gi') };
  return cache.re;
}

function autoPatterns(text: string, repl: string): string {
  let out = text;

  // Home-directory usernames: replace the account segment in place, and hide
  // standalone occurrences of a non-generic name picked up from the path.
  const pathUsers = new Set<string>();
  out = out.replace(PATH_USER_RE, (_m: string, whole: string, user: string) => {
    const name = String(user || '');
    if (name && name !== repl && name.length >= 2) {
      if (!GENERIC_USERS.has(name.toLowerCase())) pathUsers.add(name);
      return whole.replace(name, repl);
    }
    return whole;
  });
  for (const name of pathUsers) {
    const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    try { out = out.replace(new RegExp(esc, 'gi'), repl); } catch { /* pathological name */ }
  }

  // IPv4 addresses (192.168.1.39, 10.0.0.4, ...).
  out = out.replace(/\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g, repl);
  // IPv6 addresses with at least two colons and hex-looking groups. A simple
  // time such as 05:32:53 has no four-digit group or '::'; require either '::'
  // or 3+ groups containing a hex letter so ordinary timestamps survive.
  out = out.replace(/\b(?:[0-9a-fA-F]{1,4}:){2,7}:[0-9a-fA-F]{0,4}\b|\b(?:[0-9a-fA-F]{1,4}:){3,7}[0-9a-fA-F]{1,4}\b/g, repl);
  // Email addresses.
  out = out.replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, repl);
  // MAC addresses.
  out = out.replace(/\b(?:[0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}\b/g, repl);

  // Phone numbers: formatted groups or international +digits. A match needs at
  // least nine digits and is not an ISO date (2026-12-17) or a version number.
  out = out.replace(/(?<![\w])(?:\+\d{1,3}[\s.-]?)?(?:\(\d{2,4}\)|\d{2,4})[\s.-]\d{2,4}[\s.-]\d{2,4}(?![\w])|\+\d{7,15}\b/g, (m: string) => {
    if (/^\d{4}-\d{2}-\d{2}$/.test(m)) return m;
    const digits = m.replace(/\D/g, '');
    if (digits.length < 9 || digits.length > 15) return m;
    return repl;
  });

  // Street addresses and coordinates (location).
  out = out.replace(/\b\d{1,5}\s+(?:[A-Za-z0-9.'-]+\s+){0,5}(?:Street|St|Avenue|Ave|Road|Rd|Boulevard|Blvd|Lane|Ln|Drive|Dr|Court|Ct|Way|Place|Pl|Terrace|Ter)\.?\b(?:[,\s]+[A-Za-z.'-]+)*(?:\s+\d{5}(?:-\d{4})?)?/g, repl);
  out = out.replace(/\b-?\d{1,3}\.\d{3,}\s*,\s*-?\d{1,3}\.\d{3,}\b/g, repl);

  return out;
}

/* Replace every configured term and default PII in a string. When the mode is
 * off, this returns the input untouched and compiles nothing. */
export function redactText(s?: any): any {
  if (s == null) return s;
  const text = typeof s === 'string' ? s : String(s);
  if (!text || !streamerModeOn()) return s;
  const repl = replacement();
  let out: string = text;
  const re = matcher();
  if (re) {
    re.lastIndex = 0;
    out = out.replace(re, repl);
  }
  out = autoPatterns(out, repl);
  return out;
}
