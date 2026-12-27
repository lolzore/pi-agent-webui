/*
 * Bridge RPC check for inline assistant editing (stored-text-only):
 * edit_message_at rewrites that assistant entry in the same session file, keeps
 * the following messages/tail intact, writes a .before-edit backup, sends no
 * prompt, and does not switch the agent to another session.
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
  { type: 'message', id: 'u3', parentId: 'a2', timestamp: '2026-01-01T00:00:05.000Z', message: { role: 'user', content: [{ type: 'text', text: 'think about it' }] } },
  { type: 'message', id: 'a3', parentId: 'u3', timestamp: '2026-01-01T00:00:06.000Z', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'old thoughts' }, { type: 'text', text: 'old reasoning answer' }] } },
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

  const res = await req({ type: 'edit_message_at', entryId: 'a1', text: 'the edited assistant answer' });
  if (!res.success) { console.error('FAIL: edit_message_at failed: ' + JSON.stringify(res)); cleanup(); process.exit(1); }
  const out = res.data || {};
  if (!out.sessionFile || out.sessionFile !== source || !out.inPlace) { console.error('FAIL: edit was not in place on the same session: ' + JSON.stringify(out)); cleanup(); process.exit(1); }
  if (!fs.existsSync(out.sessionFile)) { console.error('FAIL: session file missing after edit'); cleanup(); process.exit(1); }
  const lines = fs.readFileSync(out.sessionFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const ids = lines.slice(1).map((e) => e.id);
  if (JSON.stringify(ids) !== JSON.stringify(['u1', 'a1', 'u2', 'a2', 'u3', 'a3'])) { console.error('FAIL: in-place edit changed the session tail: ' + JSON.stringify(ids)); cleanup(); process.exit(1); }
  const edited = lines.find((e) => e.id === 'a1');
  if (!edited || !edited.message || JSON.stringify(edited.message.content) !== JSON.stringify([{ type: 'text', text: 'the edited assistant answer' }])) {
    console.error('FAIL: edited assistant content wrong: ' + JSON.stringify(edited)); cleanup(); process.exit(1);
  }
  if (lines.slice(1).some((e) => e.message && e.message.role === 'user' && e.id !== 'u1' && e.id !== 'u2' && e.id !== 'u3')) {
    console.error('FAIL: edit_message_at added a user message'); cleanup(); process.exit(1);
  }
  if (!lines.find((e) => e.id === 'a2') || lines.find((e) => e.id === 'a2').message.content[0].text !== 'second') {
    console.error('FAIL: the following assistant response was changed or dropped'); cleanup(); process.exit(1);
  }
  const backup = out.backup || (source + '.before-edit');
  if (!fs.existsSync(backup) || !before.equals(fs.readFileSync(backup))) { console.error('FAIL: .before-edit backup does not hold the original file'); cleanup(); process.exit(1); }
  if (fs.existsSync(path.join(sessions, '2026-01-01T00-00-00-000Z_root.jsonl')) === false) { cleanup(); process.exit(1); }
  const msgs = await getJson('/api/session-messages?path=' + encodeURIComponent(out.sessionFile));
  const flat = JSON.stringify(msgs.messages || []);
  if (!flat.includes('the edited assistant answer') || flat.includes('old answer') || !flat.includes('second')) {
    console.error('FAIL: /api/session-messages does not show the edited response plus the preserved tail: ' + flat.slice(0, 400)); cleanup(); process.exit(1);
  }
  const bad = await req({ type: 'edit_message_at', entryId: 'u1', text: 'not allowed' });
  if (bad.success) { console.error('FAIL: editing a user entry was accepted'); cleanup(); process.exit(1); }

  /* Editing an assistant response's thinking block alongside its text (#51). */
  const thinkingEdit = await req({ type: 'edit_message_at', entryId: 'a3', text: 'new reasoning answer', thinking: ['new thoughts'] });
  if (!thinkingEdit.success) { console.error('FAIL: thinking edit RPC failed: ' + JSON.stringify(thinkingEdit)); cleanup(); process.exit(1); }
  const afterThink = fs.readFileSync(source, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const a3 = afterThink.find((e) => e.id === 'a3');
  const blocks = (a3 && a3.message && a3.message.content) || [];
  if (blocks.length !== 2 || blocks[0].type !== 'thinking' || blocks[0].thinking !== 'new thoughts' || blocks[1].type !== 'text' || blocks[1].text !== 'new reasoning answer') {
    console.error('FAIL: thinking/text edit produced wrong content: ' + JSON.stringify(blocks)); cleanup(); process.exit(1);
  }
  if (!afterThink.find((e) => e.id === 'a2') || afterThink.find((e) => e.id === 'u3').message.content[0].text !== 'think about it') {
    console.error('FAIL: thinking edit changed earlier tail'); cleanup(); process.exit(1);
  }
  ws.close();
  cleanup();
  console.log('PASS edit message RPC: assistant entry rewritten in place, tail preserved, backup kept, no user prompt added');
  process.exit(0);
})().catch((e) => { console.error('FAIL: ' + (e && e.stack ? e.stack : String(e))); cleanup(); process.exit(1); });
