/*
 * Which sessions are plain chats.
 *
 * A session file cannot carry this in a field pi knows about, and pi only writes
 * the file once the first message lands. The bridge therefore keeps a small
 * path -> "plain" map beside its own settings. It is deliberately just a mode,
 * not a copy of the conversation: the session file remains the source of truth.
 *
 * The map is read by /api/sessions (so the sidebar can outline a plain chat and
 * by the agent supervisor (so switching to one can start pi in the right mode).
 */
import fs from 'node:fs';
import path from 'node:path';

const FILE = 'webui-session-modes.json';
const MAX = 500;

function modeFile(agentDir?: any) {
  return path.join(agentDir || '', FILE);
}

function read(agentDir?: any) {
  let rows: any;
  try { rows = JSON.parse(fs.readFileSync(modeFile(agentDir), 'utf8')); }
  catch { return {}; }
  if (!rows || typeof rows !== 'object' || Array.isArray(rows)) return {};
  const out: Record<string, any> = {};
  for (const [p, m] of Object.entries(rows)) {
    if (typeof p === 'string' && p && m === 'plain') out[p] = 'plain';
  }
  return out;
}

/* Only plain is recorded. A normal session needs no entry, and keeping the map
 * append-only means a plain chat does not silently stop being plain when pi is
 * restarted in normal mode. */
function remember(agentDir?: any, sessionPath?: any, mode?: any) {
  if (!sessionPath || mode !== 'plain') return false;
  const all = read(agentDir);
  if (all[sessionPath] === 'plain') return true;
  all[sessionPath] = 'plain';
  const entries = Object.entries(all).slice(-MAX);
  const file = modeFile(agentDir);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(entries)));
    fs.renameSync(tmp, file);
    return true;
  } catch { return false; }
}

function modeFor(agentDir?: any, sessionPath?: any) {
  if (!sessionPath) return 'normal';
  return read(agentDir)[sessionPath] === 'plain' ? 'plain' : 'normal';
}

export { read, remember, modeFor, modeFile };
