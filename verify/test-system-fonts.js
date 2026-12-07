/*
 * Issue #293: the font picker must offer CSS family names, not registry labels.
 *
 * Windows registers a font as "Cascadia Code Regular (TrueType)" -> the file is
 * "CascadiaCode.ttf" and the family inside the font is "Cascadia Code". Using
 * the registration label made a chosen custom font silently fall back to
 * sans-serif. The route now reads the font file's own name table.
 *
 * Uses a real bridge and its cached /api/system-fonts endpoint. Runs with the
 * mock agent: no model call is involved.
 *
 * Usage: node test-system-fonts.js
 */
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-fonts-'));
const port = 25800 + (process.pid % 300);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let bridge = null;
const cleanup = () => {
  try { if (bridge) bridge.kill('SIGKILL'); } catch { /* gone */ }
  try { fs.rmSync(scratch, { recursive: true, force: true }); } catch { /* gone */ }
};
process.on('exit', cleanup);
const get = (p) => new Promise((res, rej) => {
  const req = http.get({ host: '127.0.0.1', port, path: p, timeout: 4000 }, (r) => {
    let b = ''; r.setEncoding('utf8'); r.on('data', (c) => { b += c; });
    r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } });
  });
  req.on('timeout', () => req.destroy(new Error('timeout')));
  req.on('error', rej);
});

(async () => {
  bridge = spawn(process.execPath, [path.join(ROOT, 'bridge', 'server.js')], {
    cwd: ROOT,
    env: Object.assign({}, process.env, {
      HOME: path.join(scratch, 'home'),
      PI_AGENT_DIR: path.join(scratch, 'agent'),
      PI_CODING_AGENT_DIR: path.join(scratch, 'agent'),
      PI_CODING_AGENT_SESSION_DIR: path.join(scratch, 'sessions'),
      PI_SESSION_DIR: path.join(scratch, 'sessions'),
      WORKSPACE_DIR: path.join(scratch, 'workspace'),
      PI_WEBUI_SETTINGS: path.join(scratch, 'settings.json'),
      PI_WEBUI_LAST_SESSION: path.join(scratch, 'last.json'),
      PI_COMMAND: `node "${path.join(ROOT, 'bridge', 'mock_agent.js')}"`,
      PI_LLAMA_SCAN: 'off',
      PORT: String(port),
    }),
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let err = '';
  bridge.stderr.on('data', (c) => { err += c; });
  let up = false;
  for (let i = 0; i < 120; i++) {
    try { const d = await get('/api/health'); if (d && d.ok) { up = true; break; } } catch { /* not up */ }
    await sleep(100);
  }
  if (!up) throw new Error('bridge never came up\n' + err.slice(-500));

  const d = await get('/api/system-fonts');
  const fonts = Array.isArray(d.fonts) ? d.fonts : [];
  if (!fonts.length) throw new Error('the font picker is empty');

  const bad = fonts.filter((f) => (
    /\.(ttf|otf|ttc|woff2?)$/i.test(f)
    || /\(TrueType\)/i.test(f)
    || /[\r\n"]/.test(f)
  ));
  if (bad.length) throw new Error('registry labels leaked into the picker: ' + JSON.stringify(bad.slice(0, 8)));

  const lower = fonts.map((f) => f.toLowerCase());
  if (new Set(lower).size !== lower.length) throw new Error('the picker contains the same family twice');

  const has = (name) => lower.includes(name.toLowerCase());
  const winFonts = path.join(process.env.WINDIR || 'C:\\Windows', 'Fonts');
  const userFonts = path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'Windows', 'Fonts');
  // The two fonts this bug was found with: a name table past the first 64 KB
  // (Cascadia Code) and a user font registered under its style name (RWBY-Z).
  for (const [file, family, label] of [
    [path.join(winFonts, 'CascadiaCode.ttf'), 'Cascadia Code', 'Cascadia Code Regular'],
    [path.join(userFonts, 'RWBY-Z.ttf'), 'RWBY-Z', 'RWBY-Z-Regular'],
    [path.join(winFonts, 'RWBY-Z.ttf'), 'RWBY-Z', 'RWBY-Z-Regular'],
  ]) {
    let exists = false;
    try { exists = fs.statSync(file).isFile(); } catch { /* not installed */ }
    if (!exists) continue;
    if (!has(family)) throw new Error(`the picker is missing "${family}" from ${file}`);
    if (has(label)) throw new Error(`the picker still offers the registry label "${label}"`);
  }

  console.log(`  PASS #293 ${fonts.length} font families, all CSS names (no registry labels)`);
  cleanup();
})().catch((e) => { cleanup(); console.error('FAIL: ' + (e.stack || e)); process.exit(1); });
