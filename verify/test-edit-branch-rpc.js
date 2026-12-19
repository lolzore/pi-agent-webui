/*
 * Bridge RPC check for inline assistant editing: edit_branch_at writes a branch
 * whose assistant entry is replaced (no user message added), switches the agent
 * to it, and returns the new session file. The source file stays untouched.
 *
 * Usage: node test-edit-branch-rpc.js
 */
'use strict';
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const PORT = 24800 + (process.pid % 300);
const T = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-edit-rpc-'));
const sessions = path.join(T, 'sessions');
const agent = path.join(T, 'agent');
const wsDir = path.join(T, 'ws');
for (const d of [sessions, agent, wsDir]) fs.mkdirSync(d, { recursive: true });
const source = path.join(sessions, '2026-01-01T00-00-00-000Z_root.jsonl');
const header = { type: 'session', version: 3, id: 'root', timestamp: '2026-01-01T00:00:00.000Z', cwd: wsDir };
const entries = [
  { type: 'message', id: 'u1', parentId: null, timestamp: '2026-01-01T00:00:01.000Z', message: { role: 'user', content: [{ type: 'text', text: 'question' }] } },
  { type: 'message', id: 'a1', parentId: 'u1', timestamp: '2026-01-01T00:00:02.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'old answer' }] } },
  { type: 'message', id: 'u2', parentId: 'a1', timestamp: '2026-01-01T00:00:03.000Z', message: { role: 'user', content: [{ type: 'text', text: 'next' }] } },
  { type: 'message', id: 'a2', parentId: 'u2', timestamp: '2026-01-01T00:00:04.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'second' }] } },
];
fs.writeFileSync(source, [JSON.stringify(header), ...entries.map((e) => JSON.stringify(e))].join('\n') + '\n');
const before = fs.readFileSync(source);
fs.writeFileSync(path.join(agent, 'settings.json'), '{}');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let bridge = null;
const cleanup = () => {
  try { if (bridge) bridge.kill('SIGKILL'); } catch { /* gone */ }
  try { fs.rmSync(T, { recursive: true, force: true }); } catch { /* gone */ }
};
process.on('exit', cleanup);
const getJson = (p) => new Promise((res, rej) => {
  http.get({ host: '127.0.0.1', port: PORT, path: p, timeout: 4000 }, (r) => {
    let b = ''; r.setEncoding('utf8'); r.on('data', (c) => { b += c; });
    r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } });
  }).on('error', rej);
});

(async () => {
  bridge = spawn(process.execPath, [path.join(ROOT, 'bridge', 'server.js')], {
    cwd: ROOT,
    env: Object.assign({}, process.env, {
      PORT: String(PORT),
      WORKSPACE_DIR: wsDir,
      PI_AGENT_DIR: agent,
      PI_CODING_AGENT_DIR: agent,
      PI_SESSION_DIR: sessions,
      PI_CODING_AGENT_SESSION_DIR: sessions,
      PI_WEBUI_SETTINGS: path.join(T, 'webui.json'),
      PI_WEBUI_LAST_SESSION: path.join(T, 'last.json'),
      PI_COMMAND: `${process.execPath} ${path.join(ROOT, 'bridge', 'mock_agent.js')}`,
      PI_MOCK_SESSION_FILE: source,
      PI_LLAMA_SCAN: 'off',
    }),
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let err = '';
  bridge.stderr.on('data', (c) => { err += c; });
  let up = false;
  for (let i = 0; i < 80; i++) { try { const d = await getJson('/api/health'); if (d && d.ok) { up = true; break; } } catch { /* wait */ } await sleep(200); }
  if (!up) { console.error('FAIL: bridge never came up\n' + err.slice(-400)); cleanup(); process.exit(1); }

  const WS = require('./ws-min.js');
  const ws = new WS(`ws://127.0.0.1:${PORT}/ws`);
  await ws.open();
  let id = 0; const pending = new Map();
  ws.onmessage = (raw) => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (m.bridge === 'rpc' && m.payload && m.payload.type === 'response' && pending.has(m.payload.id)) {
      const cb = pending.get(m.payload.id); pending.delete(m.payload.id); cb(m.payload);
      return;
    }
    if (m.id && pending.has(m.id)) { const cb = pending.get(m.id); pending.delete(m.id); cb(m); }
  };
  const req = (obj) => new Promise((res) => {
    const n = `t-${++id}`;
    pending.set(n, res);
    ws.send(JSON.stringify({ ...obj, id: n }));
  });

  const res = await req({ type: 'edit_branch_at', entryId: 'a1', text: 'the edited assistant answer' });
  if (!res.success) { console.error('FAIL: edit_branch_at failed: ' + JSON.stringify(res)); cleanup(); process.exit(1); }
  const out = res.data || {};
  if (!out.sessionFile || out.sessionFile === source) { console.error('FAIL: no new session file returned: ' + JSON.stringify(out)); cleanup(); process.exit(1); }
  if (!fs.existsSync(out.sessionFile)) { console.error('FAIL: new session file not written: ' + out.sessionFile); cleanup(); process.exit(1); }
  const lines = fs.readFileSync(out.sessionFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const ids = lines.slice(1).map((e) => e.id);
  if (JSON.stringify(ids) !== JSON.stringify(['u1', 'a1'])) { console.error('FAIL: branch ids wrong: ' + JSON.stringify(ids)); cleanup(); process.exit(1); }
  const edited = lines.find((e) => e.id === 'a1');
  if (!edited || !edited.message || JSON.stringify(edited.message.content) !== JSON.stringify([{ type: 'text', text: 'the edited assistant answer' }])) {
    console.error('FAIL: edited assistant content wrong: ' + JSON.stringify(edited)); cleanup(); process.exit(1);
  }
  if (lines.slice(1).some((e) => e.message && e.message.role === 'user' && e.id !== 'u1')) {
    console.error('FAIL: edit_branch_at added a user message'); cleanup(); process.exit(1);
  }
  if (!before.equals(fs.readFileSync(source))) { console.error('FAIL: source session file was modified'); cleanup(); process.exit(1); }
  const msgs = await getJson('/api/session-messages?path=' + encodeURIComponent(out.sessionFile));
  const flat = JSON.stringify(msgs.messages || []);
  if (!flat.includes('the edited assistant answer') || flat.includes('old answer')) {
    console.error('FAIL: /api/session-messages does not show the edited response: ' + flat.slice(0, 300)); cleanup(); process.exit(1);
  }
  const bad = await req({ type: 'edit_branch_at', entryId: 'u1', text: 'not allowed' });
  if (bad.success) { console.error('FAIL: editing a user entry was accepted'); cleanup(); process.exit(1); }
  ws.close();
  cleanup();
  console.log('PASS edit branch RPC: assistant entry replaced on a new branch, no user prompt added, source untouched');
  process.exit(0);
})().catch((e) => { console.error('FAIL: ' + (e && e.stack ? e.stack : String(e))); cleanup(); process.exit(1); });
