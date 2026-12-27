/*
 * Markdown rendering via markdown-it (CommonMark + GFM tables/strikethrough).
 *
 * The WebUI used a hand-written line parser for headings, lists, quotes and
 * code fences; it kept growing special cases (tables, line breaks, nested
 * inline syntax) that a real parser already gets right. markdown-it renders
 * raw HTML disabled by default (`html: false`), so message text can never
 * inject real elements while links, emphasis, lists, quotes, tables and code
 * fences work like the rest of the markdown ecosystem. The custom render rules
 * below keep the WebUI's code-preview chrome, inline-code class and codebox
 * DOM shape.
 */
import MarkdownIt from 'markdown-it';
import { escapeHtml } from '@/util';
import { redactText } from '@/redact';

/* A small eye, drawn rather than typed: it inherits the button's colour and
 * stays crisp at any zoom. */
/* A small copy glyph, same idea as the eye. */
export const CODE_COPY_SVG = '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><rect x="5.2" y="5.2" width="8" height="8" rx="1.4" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M10.8 3.4H4a1.4 1.4 0 0 0-1.4 1.4v6.8" fill="none" stroke="currentColor" stroke-width="1.3"/></svg>';

export const CODE_EYE_SVG = '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path d="M8 3.2c3.1 0 5.4 2.6 6.2 4.1.2.4.2.9 0 1.3-.8 1.5-3.1 4.1-6.2 4.1S2.6 10.1 1.8 8.6a1.6 1.6 0 0 1 0-1.3C2.6 5.8 4.9 3.2 8 3.2Z" fill="none" stroke="currentColor" stroke-width="1.3"/><circle cx="8" cy="8" r="1.9" fill="currentColor"/></svg>';

/* One fenced/indented code block in the WebUI's codebox shape. The language
 * tag and content decide whether it is viewable HTML/SVG (issue #175); HTML is
 * escaped so message text never renders as real markup. */
function codeBoxHtml(info?: any, content?: any) {
  const lang = String(info || '').trim().toLowerCase();
  const body0 = String(content == null ? '' : content).replace(/\n$/, '');
  const isSvg = lang === 'svg' || /^\s*(<\?xml[^>]*\?>\s*)?<svg[\s>]/i.test(body0);
  const isHtml = lang === 'html' || lang === 'htm' || lang === 'xml'
    || /^\s*(<!doctype html|<html[\s>])/i.test(body0);
  const viewable = isSvg || isHtml;
  const kind = isSvg ? 'svg' : 'html';
  const eye = viewable
    ? `<button class="code-eye" type="button" title="Preview ${isSvg ? 'this SVG' : 'this page'}" aria-label="Preview">${CODE_EYE_SVG}</button>`
    : '';
  // every block can be copied, viewable or not (next to the eye when there is one)
  const copy = `<button class="code-copy" type="button" title="Copy this code" aria-label="Copy">${CODE_COPY_SVG}</button>`;
  return `<div class="codebox${viewable ? ' viewable' : ''}"${viewable ? ` data-lang="${kind}"` : ''}>${copy}${eye}<button class="code-toggle" title="Collapse/expand code">&minus;</button><pre>${escapeHtml(body0)}</pre></div>`;
}

const md = new MarkdownIt({
  html: false,       // message HTML is text, never markup (security)
  breaks: true,      // a single newline in a message stays a line break
  linkify: true,     // bare URLs become links
  typographer: false,
});

/* Preserve the element vocabulary the stylesheet and tests expect while the
 * parsing itself is markdown-it's. */
md.renderer.rules.fence = (tokens: any[], idx: number) => codeBoxHtml(tokens[idx].info, tokens[idx].content);
md.renderer.rules.code_block = (tokens: any[], idx: number) => codeBoxHtml('', tokens[idx].content);
md.renderer.rules.code_inline = (tokens: any[], idx: number) => `<code class="inline">${escapeHtml(tokens[idx].content)}</code>`;
md.renderer.rules.strong_open = () => '<b>';
md.renderer.rules.strong_close = () => '</b>';
md.renderer.rules.em_open = () => '<i>';
md.renderer.rules.em_close = () => '</i>';
md.renderer.rules.table_open = () => '<div class="md-table-wrap"><table class="md-table">';
md.renderer.rules.table_close = () => '</table></div>';
const defaultLinkOpen = md.renderer.rules.link_open
  || ((tokens: any[], idx: number, options: any, _env: any, self: any) => self.renderToken(tokens, idx, options));
md.renderer.rules.link_open = (tokens: any[], idx: number, options: any, env: any, self: any) => {
  const token = tokens[idx];
  token.attrSet('target', '_blank');
  token.attrSet('rel', 'noopener');
  return defaultLinkOpen(tokens, idx, options, env, self);
};

export function renderMarkdown(src?: any) {
  /* Streamer mode (issue #8): redact before parsing, so a name cannot end up
   * inside markup, an attribute or an href by accident - and a code fence that
   * happens to contain the name is cleaned too. */
  const source = String(redactText(src ?? ''));
  try {
    return md.render(source).replace(/\n+$/, '');
  } catch {
    // Markdown parsing must never break a transcript row.
    return `<p>${escapeHtml(source)}</p>`;
  }
}

/* Plain text for TTS / clipboard: drop code blocks and markdown noise. */
export function stripMarkdown(src?: any) {
  /* Streamer mode (issue #8). This is what the speech buttons and TTS read, so
   * redacting here covers both without touching the text that gets copied -
   * putting a placeholder into someone's clipboard would corrupt code. */
  return String(redactText(src ?? ''))
    .replace(/```[\s\S]*?```/g, ' (code block omitted) ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/[*_]/g, '')
    .replace(/\n{2,}/g, '. ')
    .replace(/\s+/g, ' ')
    .trim();
}

/* The context counter.
 *
 * This went round twice. First it held a reserved width in CSS, so the numbers
 * changing would not move its neighbours - and the reservation was wider than
 * almost every real value, which left a visible hole between the counter and the
 * token counter. Then the text itself was padded to a fixed width, which moved
 * the hole *inside* the counter: three stray spaces sitting between the number
 * and the `/` and another lot before `ctx`, which looked like a mistake.
 *
 * So it is left alone: no reservation, no padding, the numbers as they are. It
 * is set in tabular figures, so the digits keep their columns as they change,
 * and a number only changes length when it crosses a unit - `999.9K` to
 * `1.00M` - which happens once in a while rather than several times a second.
 * A counter that is quietly the right length is worth more than one that is
 * guaranteed the same length and looks spaced out. */
export function ctxLabel(used?: any, room?: any) {
  return `[${used}/${room}ctx]`;
}

export function formatTok(n?: any) {
  if (n == null || isNaN(n)) return null;
  if (n >= 1e9) return (n / 1e9).toFixed(1) + 'B';
  if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M';
  if (n >= 1000) return (n / 1000).toFixed(1) + 'K';
  return String(Math.round(n));
}
