/*
 * Forking a session up to an arbitrary entry (issue #5).
 *
 * pi's RPC `fork` only accepts a user message and always forks *before* it,
 * which is right for editing a user turn but cannot keep the user message
 * before an assistant response. To edit a response we need a branch that ends
 * at that response's parent (the user message) inclusive.
 *
 * The session file is an append-only JSONL tree. Creating a branch is therefore
 * a pure file operation: copy the header and the active branch prefix through
 * the chosen entry into a new session file whose leaf is that entry. The
 * original file is untouched, so the discarded tail stays reachable from the
 * original session. The new file follows the same layout pi's own
 * createBranchedSession() writes.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export interface BranchFileResult {
  path: string;
  source: string;
  targetId: string;
  entries: number;
  sessionId: string;
}

function parseSessionFile(source: string, fsp: any): { header: any; entries: any[] } {
  const raw = fsp.readFileSync(source, 'utf8');
  const records: any[] = [];
  for (const line of String(raw).split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: any;
    try { parsed = JSON.parse(trimmed); } catch {
      throw new Error('the session file could not be read (malformed line)');
    }
    records.push(parsed);
  }
  if (!records.length) throw new Error('the session file is empty');
  const header = records[0];
  if (!header || header.type !== 'session') throw new Error('the session file has no session header');
  const entries = records.slice(1).filter((e?: any) => e && typeof e === 'object' && e.type !== 'session');
  return { header, entries };
}

export function createBranchFile(sourceFile: string, targetEntryId: string, opts: any = {}): BranchFileResult {
  const fsp = opts.fs || fs;
  const p = opts.path || path;
  const targetId = String(targetEntryId || '');
  if (!targetId) throw new Error('no entry id was given');
  const source = p.resolve(String(sourceFile || ''));
  const { header, entries } = parseSessionFile(source, fsp);
  if (!entries.length) throw new Error('the session has no messages to fork');
  if (!entries.every((e?: any) => e && typeof e.id === 'string' && e.id)) {
    throw new Error('this session file has no entry ids; reload it once before editing');
  }
  const byId: Map<string, any> = new Map();
  for (const e of entries) byId.set(e.id, e);

  /* The active branch is the chain from the last entry back to the root. The
   * file may also contain abandoned branches; they are not copied unless they
   * are on the path to the target. */
  const chain: any[] = [];
  const seen: Set<string> = new Set();
  let cur: any = entries[entries.length - 1];
  while (cur) {
    if (seen.has(cur.id)) throw new Error('the session tree contains a loop');
    seen.add(cur.id);
    chain.push(cur);
    if (!cur.parentId) break;
    const parent = byId.get(cur.parentId);
    if (!parent) throw new Error('the session tree is missing a parent entry');
    cur = parent;
  }
  chain.reverse();
  const at = chain.findIndex((e?: any) => e.id === targetId);
  if (at < 0) throw new Error('that message is not on the active branch');
  const kept = chain.slice(0, at + 1);

  return writeBranchFile(source, header, kept, targetId, opts, p, fsp);
}

function writeBranchFile(source: string, header: any, kept: any[], targetId: string, opts: any = {}, p: any = path, fsp: any = fs): BranchFileResult {
  const newId = opts.id || (typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `fork-${Date.now()}-${Math.floor(Math.random() * 0xffffffff).toString(16)}`);
  const now = opts.timestamp ? new Date(opts.timestamp) : new Date();
  const iso = Number.isNaN(now.getTime()) ? new Date().toISOString() : now.toISOString();
  const stamp = iso.replace(/[:.]/g, '-');
  const dir = p.dirname(source);
  let destination = p.join(dir, `${stamp}_${newId}.jsonl`);
  for (let n = 1; fsp.existsSync(destination); n++) {
    destination = p.join(dir, `${stamp}_${newId}-${n}.jsonl`);
  }
  const newHeader = {
    ...header,
    type: 'session',
    version: header.version || 3,
    id: newId,
    timestamp: iso,
    cwd: header.cwd || p.dirname(source),
    parentSession: source,
  };
  const body = [JSON.stringify(newHeader), ...kept.map((e?: any) => JSON.stringify(e))].join('\n') + '\n';
  fsp.writeFileSync(destination, body, { encoding: 'utf8', flag: 'wx' });
  return { path: destination, source, targetId, entries: kept.length, sessionId: newId };
}

/* Edit one assistant response's stored text in place, keeping the session file
 * and every message after it untouched. This is the chosen "stored text only"
 * semantics: no branch, no tail truncation, no user prompt and no re-run. The
 * original file is copied to a sidecar `.before-edit` backup first so the
 * replaced text is recoverable. The entry must be an assistant message on the
 * active branch. */
export function editMessageInPlace(sourceFile: string, targetEntryId: string, editedText: string, opts: any = {}): BranchFileResult {
  const fsp = opts.fs || fs;
  const p = opts.path || path;
  const targetId = String(targetEntryId || '');
  if (!targetId) throw new Error('no message was given to edit');
  const source = p.resolve(String(sourceFile || ''));
  const raw = fsp.readFileSync(source, 'utf8');
  const rawLines = String(raw).split('\n');
  const records: any[] = [];
  const lineIndexes: number[] = [];
  for (let i = 0; i < rawLines.length; i++) {
    const trimmed = rawLines[i].trim();
    if (!trimmed) continue;
    let parsed: any;
    try { parsed = JSON.parse(trimmed); } catch { throw new Error('the session file could not be read (malformed line)'); }
    records.push(parsed);
    lineIndexes.push(i);
  }
  if (!records.length) throw new Error('the session file is empty');
  const header = records[0];
  if (!header || header.type !== 'session') throw new Error('the session file has no session header');
  const entries = records.slice(1).filter((e?: any) => e && typeof e === 'object' && e.type !== 'session');
  if (!entries.length) throw new Error('the session has no messages to edit');
  if (!entries.every((e?: any) => e && typeof e.id === 'string' && e.id)) {
    throw new Error('this session file has no entry ids; reload it once before editing');
  }
  const byId: Map<string, any> = new Map();
  for (const e of entries) byId.set(e.id, e);
  const chain: any[] = [];
  const seen: Set<string> = new Set();
  let cur: any = entries[entries.length - 1];
  while (cur) {
    if (seen.has(cur.id)) throw new Error('the session tree contains a loop');
    seen.add(cur.id);
    chain.push(cur);
    if (!cur.parentId) break;
    const parent = byId.get(cur.parentId);
    if (!parent) throw new Error('the session tree is missing a parent entry');
    cur = parent;
  }
  chain.reverse();
  const at = chain.findIndex((e?: any) => e.id === targetId);
  if (at < 0) throw new Error('that message is not on the active branch');
  const target = chain[at];
  if (!target || !target.message || target.message.role !== 'assistant') {
    throw new Error('only an assistant response can be edited');
  }
  const content = Array.isArray(target.message.content) ? target.message.content : [];
  const thinkingEdits = Array.isArray(opts.thinking) ? opts.thinking : null;
  const hadText = content.some((b?: any) => b && b.type === 'text');
  let thinkingIndex = 0;
  const next: any[] = [];
  for (const block of content) {
    if (!block || block.type === 'text') continue;
    if (thinkingEdits && block.type === 'thinking' && thinkingIndex < thinkingEdits.length) {
      const editedThinking = thinkingEdits[thinkingIndex++];
      if (typeof editedThinking === 'string') { next.push({ ...block, thinking: editedThinking }); continue; }
    }
    next.push(block);
  }
  const textValue = String(editedText == null ? '' : editedText);
  if (textValue || hadText) {
    const firstText = content.findIndex((b?: any) => b && b.type === 'text');
    let insertAt = next.length;
    if (firstText >= 0) {
      insertAt = 0;
      for (let i = 0; i < firstText; i++) if (content[i] && content[i].type !== 'text') insertAt++;
    }
    next.splice(Math.min(insertAt, next.length), 0, { type: 'text', text: textValue });
  }
  const edited = { ...target, message: { ...target.message, content: next } };
  const recordIndex = records.findIndex((r?: any) => r === target);
  if (recordIndex < 0) throw new Error('could not locate the entry in the session file');
  const beforeBackup = source + '.before-edit';
  fsp.writeFileSync(beforeBackup, raw, 'utf8');
  rawLines[lineIndexes[recordIndex]] = JSON.stringify(edited);
  const out = rawLines.join('\n');
  const tmp = `${source}.${process.pid}.${Date.now()}.tmp`;
  fsp.writeFileSync(tmp, out.endsWith('\n') ? out : out + '\n', 'utf8');
  fsp.renameSync(tmp, source);
  return { path: source, source, targetId, entries: entries.length, sessionId: header.id || null, backup: beforeBackup } as any;
}
