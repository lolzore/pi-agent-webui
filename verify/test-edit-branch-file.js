/*
 * Unit check for the session fork file builder behind editing an assistant
 * response (issue #5). pi's fork RPC cannot keep the user question while
 * dropping the response, so the bridge writes a normal session fork whose active
 * branch ends at the target entry (inclusive).
 *
 * Usage: node test-edit-branch-file.js <bridge/session-fork.js>
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');

const modPath = path.resolve(process.argv[2] || 'bridge/session-fork.js');
const fail = (m) => { console.error('FAIL: ' + m); process.exit(1); };

(async () => {
  const { createBranchFile, createEditedBranchFile } = await import(pathToFileURL(modPath).href);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'edit-branch-'));
  const source = path.join(dir, '2026-01-01T00-00-00-000Z_root.jsonl');
  const header = { type: 'session', version: 3, id: 'root', timestamp: '2026-01-01T00:00:00.000Z', cwd: '/workspace' };
  const entries = [
    { type: 'message', id: 'u1', parentId: null, timestamp: '2026-01-01T00:00:01.000Z', message: { role: 'user', content: [{ type: 'text', text: 'question' }] } },
    { type: 'message', id: 'a1', parentId: 'u1', timestamp: '2026-01-01T00:00:02.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'answer' }] } },
    { type: 'message', id: 'u2', parentId: 'a1', timestamp: '2026-01-01T00:00:03.000Z', message: { role: 'user', content: [{ type: 'text', text: 'next' }] } },
    { type: 'message', id: 'a2', parentId: 'u2', timestamp: '2026-01-01T00:00:04.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'second' }] } },
    // an abandoned branch in the same file; it must not be copied into the fork
    { type: 'message', id: 'b1', parentId: 'u1', timestamp: '2026-01-01T00:00:05.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'old branch' }] } },
    // the active leaf is the last entry written
    { type: 'message', id: 'u3', parentId: 'a2', timestamp: '2026-01-01T00:00:06.000Z', message: { role: 'user', content: [{ type: 'text', text: 'third' }] } },
    { type: 'message', id: 'a3', parentId: 'u3', timestamp: '2026-01-01T00:00:07.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'final' }] } },
  ];
  fs.writeFileSync(source, [JSON.stringify(header), ...entries.map((e) => JSON.stringify(e))].join('\n') + '\n');
  const before = fs.readFileSync(source);

  if (typeof createBranchFile !== 'function') fail('createBranchFile is not exported');
  const fork = createBranchFile(source, 'u2', { id: 'fixed-id', timestamp: '2026-01-02T03:04:05.000Z' });
  if (!fs.existsSync(fork.path)) fail('fork file was not written');
  if (!fork.path.endsWith('2026-01-02T03-04-05-000Z_fixed-id.jsonl')) fail('unexpected fork filename: ' + fork.path);
  const lines = fs.readFileSync(fork.path, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const fh = lines[0];
  if (fh.type !== 'session' || fh.id !== 'fixed-id') fail('fork header id/type wrong');
  if (fh.parentSession !== source) fail('fork header does not point at the original session');
  if (fh.cwd !== '/workspace') fail('fork header lost cwd');
  const ids = lines.slice(1).map((e) => e.id);
  // active branch from root through u2, inclusive: u1, a1, u2
  if (JSON.stringify(ids) !== JSON.stringify(['u1', 'a1', 'u2'])) fail('fork branch ids wrong: ' + JSON.stringify(ids));
  if (ids.includes('b1')) fail('abandoned branch entry was copied');
  if (ids.includes('a2') || ids.includes('a3')) fail('tail after the target was copied');
  if (!before.equals(fs.readFileSync(source))) fail('original session file was modified');

  let threw = false;
  try { createBranchFile(source, 'b1', { id: 'bad' }); } catch { threw = true; }
  if (!threw) fail('forking an entry off the active branch was allowed');

  threw = false;
  try { createBranchFile(source, 'missing', { id: 'bad2' }); } catch { threw = true; }
  if (!threw) fail('forking an unknown entry was allowed');

  // top-level file in the workspace (target is a root entry) must work
  const forkRoot = createBranchFile(source, 'u1', { id: 'root-target' });
  const rootIds = fs.readFileSync(forkRoot.path, 'utf8').trim().split('\n').slice(1).map((l) => JSON.parse(l).id);
  if (JSON.stringify(rootIds) !== JSON.stringify(['u1'])) fail('fork at root entry copied wrong entries: ' + JSON.stringify(rootIds));

  // Editing an assistant response replaces its text on a branch ending at that
  // assistant entry, without creating a new user message or touching the source.
  if (typeof createEditedBranchFile !== 'function') fail('createEditedBranchFile is not exported');
  const editFork = createEditedBranchFile(source, 'a1', 'corrected answer', { id: 'edited-id', timestamp: '2026-01-03T00:00:00.000Z' });
  const editLines = fs.readFileSync(editFork.path, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const editIds = editLines.slice(1).map((e) => e.id);
  if (JSON.stringify(editIds) !== JSON.stringify(['u1', 'a1'])) fail('edited branch ids wrong: ' + JSON.stringify(editIds));
  const edited = editLines.find((e) => e.id === 'a1');
  if (!edited || !edited.message || edited.message.role !== 'assistant') fail('edited entry is not an assistant message');
  if (JSON.stringify(edited.message.content) !== JSON.stringify([{ type: 'text', text: 'corrected answer' }])) fail('edited assistant text wrong: ' + JSON.stringify(edited.message.content));
  if (editLines.some((e) => e.message && e.message.role === 'user' && e.id !== 'u1')) fail('editing a response added a user message');
  if (!before.equals(fs.readFileSync(source))) fail('editing an assistant response modified the original session file');
  let editThrew = false;
  try { createEditedBranchFile(source, 'u1', 'not assistant', { id: 'bad-edit' }); } catch { editThrew = true; }
  if (!editThrew) fail('editing a non-assistant entry was allowed');

  fs.rmSync(dir, { recursive: true, force: true });
  console.log('PASS edit branch file: header, inclusive prefix, active-branch validation, original untouched');
})().catch((e) => fail(e && e.stack ? e.stack : String(e)));
