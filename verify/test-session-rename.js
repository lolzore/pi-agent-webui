/*
 * #18: a renamed session keeps its name across a restart.
 *
 * The sidebar's name for a session that is not open comes out of the bridge's
 * file scan, not out of pi's memory. The scan asks three things in order: an
 * explicit rename found in the file's tail window, a title derived from the head
 * window, and finally the file name. Both windows are 64 KB.
 *
 * Two things went wrong with that. A rename is a session_info entry that pi
 * appends wherever it happens, so it is only ever visible while it lands near
 * one end of the file - rename a session and carry on talking, and it ends up
 * between the windows, where neither reader can see it. And the head reader
 * stopped at the first user message, so a rename appended after that message was
 * walked straight past even when it sat inside the same window.
 *
 * Restarting is what exposes all of it: until the restart the open session's row
 * was filled from pi's live sessionName, which was always right.
 *
 * Phase 1 checks the cases the files alone can settle. Phase 2 drives the report
 * end to end - rename a session, keep talking, restart the bridge, and read the
 * sidebar - which is the path the issue is actually about.
 *
 * Usage: node test-session-rename.js
 */
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const BASE_PORT = 4750 + (process.pid % 200);
const RENAME = 'Fix the flaky build';
const DERIVED = 'how do i fix the flaky build';
const WINDOW = 64 * 1024;
const T = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-session-rename-'));

/* Where the scan can still see a rename: inside the head window, or inside the
 * tail window. Anything between the two is invisible to both readers. */
const inHead = (at) => at < WINDOW;
const inTail = (at, size) => at > size - WINDOW;
const visible = (at, size) => inHead(at) || inTail(at, size);

/* Write one session file the way pi writes one. `renameAfter` filler messages
 * precede the rename and `fillerAfter` follow it, which is what decides whether
 * the entry is still inside a window the scan reads. */
function writeSession(dir, rel, { renameAfter = 0, fillerAfter = 0, parent = null } = {}) {
  const f = path.join(dir, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const parts = [];
  const header = { type: 'session', version: 3, id: path.basename(rel, '.jsonl'), timestamp: new Date().toISOString(), cwd: dir };
  if (parent) header.parentSession = parent;
  parts.push(JSON.stringify(header));
  parts.push(JSON.stringify({ type: 'message', id: 'm-first', timestamp: Date.now(), message: { role: 'user', content: [{ type: 'text', text: DERIVED }] } }));
  for (let i = 0; i < renameAfter; i++) {
    parts.push(JSON.stringify({ type: 'message', id: `m-pre-${i}`, timestamp: Date.now(), message: { role: 'assistant', content: [{ type: 'text', text: 'p'.repeat(200) }] } }));
  }
  const renameAt = parts.join('\n').length + 1;
  // renameAfter < 0 means "never renamed": no session_info entry at all, which
  // is what almost every session in a sidebar actually is.
  if (renameAfter >= 0) {
    parts.push(JSON.stringify({ type: 'session_info', id: 'e-rename', parentId: 'e-prev', timestamp: new Date().toISOString(), name: RENAME }));
  }
  for (let i = 0; i < fillerAfter; i++) {
    parts.push(JSON.stringify({ type: 'message', id: `m-post-${i}`, timestamp: Date.now(), message: { role: 'assistant', content: [{ type: 'text', text: 'q'.repeat(200) }] } }));
  }
  fs.writeFileSync(f, parts.join('\n') + '\n');
  return { file: f, renameAt, size: fs.statSync(f).size, renamed: renameAfter >= 0 };
}

const fail = (m) => { console.error('FAIL: ' + m); cleanup(); process.exit(1); };
let child = null;
function cleanup() {
  if (child) { try { child.kill('SIGKILL'); } catch { /* gone */ } }
  try { fs.rmSync(T, { recursive: true, force: true }); } catch { /* gone */ }
}
process.on('exit', cleanup);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function get(port, p) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: p, timeout: 8000 }, (res) => {
      let b = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { b += c; });
      res.on('end', () => { let d = null; try { d = JSON.parse(b); } catch { /* text */ } resolve({ status: res.statusCode, body: b, d }); });
    }).on('timeout', function () { this.destroy(new Error('timeout')); }).on('error', reject);
  });
}

/* Boot a bridge against a scratch session dir. Every call is a restart: no scan
 * cache, no in-memory sessionName, only the files on disk. */
async function boot(port, { sessions, names, mockSessionFile }) {
  child = spawn(process.execPath, ['bridge/server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      PI_COMMAND: `node ${path.join(ROOT, 'bridge', 'mock_agent.js')}`,
      PI_SESSION_DIR: sessions,
      PI_CODING_AGENT_SESSION_DIR: sessions,
      PI_AGENT_DIR: path.join(T, 'agent'),
      PI_CODING_AGENT_DIR: path.join(T, 'agent'),
      PI_MOCK_SESSION_FILE: mockSessionFile,
      WORKSPACE_DIR: path.join(T, 'workspace'),
      PI_WEBUI_SETTINGS: path.join(T, 'settings.json'),
      PI_WEBUI_LAST_SESSION: path.join(T, 'last.json'),
      PI_WEBUI_SESSION_NAMES: names,
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let err = '';
  child.stderr.on('data', (c) => { err += c; });
  for (let i = 0; i < 60; i++) {
    try { if ((await get(port, '/api/health')).status === 200) return; } catch { /* not yet */ }
    await sleep(200);
  }
  fail('the bridge never came up' + (err ? '\n' + err.slice(-500) : ''));
}

function stopBridge() {
  if (child) { try { child.kill('SIGKILL'); } catch { /* gone */ } }
  child = null;
}

async function sidebar(port) {
  const r = await get(port, '/api/sessions');
  if (r.status !== 200) fail(`GET /api/sessions returned ${r.status}`);
  if (!r.d || !Array.isArray(r.d.sessions)) fail('no sessions array');
  return new Map(r.d.sessions.map((s) => [path.basename(s.path), s]));
}

(async () => {
  // ── phase 1: what the session files alone can settle ──────────────────────
  const dirA = path.join(T, 'a');
  const namesA = path.join(T, 'names-a.json');
  const made = [
    { ...writeSession(dirA, 'renamed-at-start.jsonl', { renameAfter: 0, fillerAfter: 400 }), label: 'renamed at the start, then talked on' },
    { ...writeSession(dirA, 'renamed-late.jsonl', { renameAfter: 1200, fillerAfter: 0 }), label: 'renamed at the end' },
    { ...writeSession(dirA, '--tmp-work--/nested-rename.jsonl', { renameAfter: 0, fillerAfter: 400 }), label: 'renamed, session in a per-project folder' },
    { ...writeSession(dirA, 'fork-rename.jsonl', { renameAfter: 0, fillerAfter: 400, parent: 'renamed-at-start' }), label: 'renamed on a fork' },
    { ...writeSession(dirA, 'never-renamed.jsonl', { renameAfter: -1, fillerAfter: 10 }), label: 'never renamed' },
  ];
  for (const m of made) {
    if (!m.renamed) continue;
    if (!visible(m.renameAt, m.size)) {
      fail(`fixture "${m.label}" puts the rename at byte ${m.renameAt} of ${m.size}, outside both windows (head <${WINDOW}, tail >${m.size - WINDOW}); phase 1 cannot settle it`);
    }
  }

  await boot(BASE_PORT, { sessions: dirA, names: namesA });
  let rows = await sidebar(BASE_PORT);
  for (const m of made) {
    const row = rows.get(path.basename(m.file));
    if (!row) fail(`${m.label}: ${path.basename(m.file)} is not in the list at all`);
    if (!m.renamed) {
      if (row.name === RENAME) fail(`${m.label}: an unrenamed session reports the fixture's rename`);
      if (row.name !== DERIVED) fail(`${m.label}: shows ${JSON.stringify(row.name)}, want the derived ${JSON.stringify(DERIVED)}`);
      continue;
    }
    if (row.name !== RENAME) fail(`${m.label}\n       rename at byte ${m.renameAt} of ${m.size}\n       sidebar shows ${JSON.stringify(row.name)}, want ${JSON.stringify(RENAME)}`);
  }
  console.log(`  phase 1: ${made.length} sessions named from their files alone`);
  stopBridge();

  // ── phase 2: rename it, keep talking, restart, read the sidebar ───────────
  /* A session renamed a long way in and then grown past both windows. This is
   * the state the report describes, and no reader of the file can recover the
   * name from it. */
  const dirB = path.join(T, 'b');
  const namesB = path.join(T, 'names-b.json');
  const live = writeSession(dirB, 'live-rename.jsonl', { renameAfter: 900, fillerAfter: 400 });
  if (visible(live.renameAt, live.size)) {
    fail(`the phase 2 fixture is not in the dead zone: rename at byte ${live.renameAt} of ${live.size}`);
  }
  // A second session in the same state that nobody renames through the bridge.
  // It must stay on its derived title: the record is a fallback for renames the
  // agent actually reported, not a source of names out of thin air.
  const untouched = writeSession(dirB, 'untouched.jsonl', { renameAfter: 900, fillerAfter: 400 });

  await boot(BASE_PORT + 1, { sessions: dirB, names: namesB, mockSessionFile: live.file });
  rows = await sidebar(BASE_PORT + 1);
  for (const m of [live, untouched]) {
    const row = rows.get(path.basename(m.file));
    if (!row) fail(`${path.basename(m.file)} is not in the list at all`);
    if (row.name !== DERIVED) {
      fail(`${path.basename(m.file)} already shows ${JSON.stringify(row.name)} before anything was renamed; the fixture is not reproducing the bug`);
    }
  }
  console.log('  phase 2: the dead-zone fixture really does lose its name, as reported');

  /* Now rename it the way the WebUI does: a set_session_name on the agent, which
   * pi answers with a session_info_changed event. Connecting a client is what
   * starts the agent. */
  const WS = require('./ws-min.js');
  const ws = new WS(`ws://127.0.0.1:${BASE_PORT + 1}/ws`);
  await ws.open();
  ws.send(JSON.stringify({ type: 'set_session_name', name: RENAME, id: 'req-rename' }));
  let recorded = false;
  for (let i = 0; i < 100 && !recorded; i++) {
    try { recorded = fs.readFileSync(namesB, 'utf8').includes(live.file); } catch { /* not written yet */ }
    if (!recorded) await sleep(100);
  }
  try { ws.close(); } catch { /* gone */ }
  if (!recorded) fail(`the bridge never recorded the rename in ${namesB}`);
  console.log('  phase 2: the rename was recorded against the session file');

  // The restart. Same session dir, same record, no memory of the session.
  stopBridge();
  await sleep(200);
  await boot(BASE_PORT + 2, { sessions: dirB, names: namesB, mockSessionFile: live.file });
  rows = await sidebar(BASE_PORT + 2);
  const liveRow = rows.get(path.basename(live.file));
  const untouchedRow = rows.get(path.basename(untouched.file));
  if (!liveRow || !untouchedRow) fail('a session vanished after the restart');
  if (liveRow.name !== RENAME) {
    fail(`after the restart the sidebar shows ${JSON.stringify(liveRow.name)}, want ${JSON.stringify(RENAME)}`);
  }
  if (untouchedRow.name !== DERIVED) {
    fail(`a session nobody renamed shows ${JSON.stringify(untouchedRow.name)}, want ${JSON.stringify(DERIVED)}`);
  }
  console.log('  phase 2: after a restart the sidebar shows the renamed session, and leaves the other alone');

  cleanup();
  console.log('PASS #18 a renamed session keeps its name across a restart');
  process.exit(0);
})().catch((e) => fail(e && e.stack ? e.stack : String(e)));
