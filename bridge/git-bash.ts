/*
 * Git Bash for Windows, installed on demand.
 *
 * pi's bash tool on Windows looks for Git Bash in Program Files, through git on
 * PATH (`git var GIT_SHELL_PATH`), or anywhere on PATH. A fresh Windows install
 * has none of those, so the agent's bash tool fails with "No bash shell found"
 * until the user installs Git for Windows by hand.
 *
 * This provisions a private MinGit (the official minimal Git for Windows zip)
 * under bridge/git-bash/ with no administrator rights and no installer. MinGit
 * omits usr/bin/bash.exe even though usr/bin/sh.exe is the same MSYS bash
 * binary; a copy named bash.exe is all pi needs. The managed usr/bin, cmd and
 * compiler bin directories are prepended to the agent child's PATH.
 *
 * Automatic download can be disabled with PI_GIT_BASH_NO_DOWNLOAD=1, redirected
 * with PI_GIT_BASH_DIR / PI_GIT_BASH_URL, or pinned with PI_GIT_BASH_SHA256.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { runtimeDir } from './webui-dir.js';
const __dirname = runtimeDir(import.meta.url, 'bridge');

/* Official Git for Windows release, pinned so a silent background download
 * always yields the same verified archive. Overrides are for mirrors/tests. */
export const DEFAULT_GIT_BASH_URL = 'https://github.com/git-for-windows/git/releases/download/v2.56.1.windows.2/MinGit-2.56.1.2-64-bit.zip';
export const DEFAULT_GIT_BASH_SHA256 = 'e9a9cad9be796c049d2bf709aadb728d85615011675b8e0c67548bda66f30d28';

let state: Record<string, any> = {
  state: 'unknown', available: false, installing: false, path: null, root: null, error: null,
};
let installPromise: any = null;

function envGet(env: any, name: string): any {
  if (!env) return undefined;
  if (env[name] !== undefined) return env[name];
  const lower = name.toLowerCase();
  const key = Object.keys(env).find((k: any) => k.toLowerCase() === lower);
  return key ? env[key] : undefined;
}

export function gitBashDir(env: any = process.env, opts: any = {}): string {
  if (opts.dir) return path.resolve(String(opts.dir));
  const configured = envGet(env, 'PI_GIT_BASH_DIR');
  return path.resolve(configured ? String(configured) : path.join(__dirname, 'git-bash'));
}

export function gitBashStatus() {
  return { ...state };
}

function exists(file?: any): boolean {
  if (!file) return false;
  try { return fs.statSync(file).isFile(); } catch { return false; }
}

function pathEntries(env: any = process.env, platform: any = process.platform): string[] {
  const key = Object.keys(env || {}).find((k?: any) => k.toLowerCase() === 'path') || 'PATH';
  const delimiter = platform === 'win32' && process.platform !== 'win32' ? ';' : path.delimiter;
  return String((env || {})[key] || '').split(delimiter).map((x?: any) => x.trim()).filter(Boolean);
}

function findOnPath(name: string, env: any = process.env, platform: any = process.platform): string | null {
  const lower = name.toLowerCase();
  for (const dir of pathEntries(env, platform)) {
    let candidate: string;
    try { candidate = path.join(dir.replace(/^"|"$/g, ''), name); } catch { continue; }
    if (exists(candidate)) return candidate;
    // Windows PATH entries are case-insensitive; a hand-built test PATH may not be.
    if (process.platform !== 'win32' && (platform === 'win32' || envGet(env, 'PI_GIT_BASH_CASE_INSENSITIVE') === '1')) {
      try {
        const hit = fs.readdirSync(dir).find((f?: any) => String(f).toLowerCase() === lower);
        if (hit && exists(path.join(dir, hit))) return path.join(dir, hit);
      } catch { /* not a readable directory */ }
    }
  }
  return null;
}

function isWslBash(file?: any): boolean {
  const p = String(file || '').replace(/\//g, '\\').toLowerCase();
  return /\\(?:windows\\)?(?:system32|sysnative)\\bash\.exe$/.test(p) || p.endsWith('\\windowsapps\\bash.exe');
}

function rootOfBash(bashPath: string): string | null {
  // <root>/bin/bash.exe or <root>/usr/bin/bash.exe
  const dir = path.dirname(bashPath);
  const parent = path.dirname(dir);
  const base = path.basename(dir).toLowerCase();
  if (base === 'bin' && path.basename(parent).toLowerCase() === 'usr') return path.dirname(parent);
  if (base === 'bin') return parent;
  return null;
}

/* Find an installed Git Bash without touching the network. Mirrors pi's search
 * order (Git for Windows locations, Git on PATH, then bash on PATH) but skips
 * the System32 WSL launcher, which is not Git Bash and fails without a distro. */
export function findGitBash(env: any = process.env, opts: any = {}) {
  const platform = opts.platform || process.platform;
  if (platform !== 'win32') return { available: true, skipped: true, path: null, root: null, source: 'not-windows' };
  const explicit = opts.path || envGet(env, 'PI_GIT_BASH') || envGet(env, 'PI_BASH_PATH');
  if (explicit && exists(path.resolve(String(explicit)))) {
    const p = path.resolve(String(explicit));
    return { available: true, path: p, root: rootOfBash(p), source: 'env' };
  }
  const dir = gitBashDir(env, opts);
  const managed = path.join(dir, 'usr', 'bin', 'bash.exe');
  if (exists(managed)) return { available: true, path: managed, root: dir, source: 'managed', managed: true };

  const programFiles = envGet(env, 'ProgramFiles');
  const programFilesX86 = envGet(env, 'ProgramFiles(x86)');
  const localAppData = envGet(env, 'LOCALAPPDATA');
  const roots = [
    programFiles,
    programFilesX86,
    localAppData ? path.join(localAppData, 'Programs') : null,
    localAppData,
  ].filter(Boolean);
  for (const base of roots) {
    for (const rel of ['Git', path.join('Git', 'usr')]) {
      for (const sub of ['bin', path.join('usr', 'bin')]) {
        const candidate = path.join(String(base), rel, sub, 'bash.exe');
        if (exists(candidate)) return { available: true, path: candidate, root: rootOfBash(candidate), source: 'system' };
      }
    }
  }

  const git = findOnPath('git.exe', env, platform);
  if (git) {
    try {
      const r = spawnSync(git, ['var', 'GIT_SHELL_PATH'], {
        encoding: 'utf8', timeout: 5000, windowsHide: true, env,
      });
      const shell = r && r.status === 0 ? String(r.stdout || '').trim() : '';
      const norm = path.win32.normalize(shell);
      const suffix = path.win32.join('usr', 'bin', 'sh.exe');
      if (norm.toLowerCase().endsWith('\\' + suffix.toLowerCase())) {
        const root = path.win32.resolve(norm, '..', '..', '..');
        for (const rel of [path.join('bin', 'bash.exe'), path.join('usr', 'bin', 'bash.exe')]) {
          const candidate = path.win32.join(root, rel);
          if (exists(candidate)) return { available: true, path: candidate, root, source: 'git-on-path' };
        }
      }
    } catch { /* ignore broken/foreign git */ }
  }

  const bash = findOnPath('bash.exe', env, platform);
  if (bash && !isWslBash(bash)) return { available: true, path: bash, root: rootOfBash(bash), source: 'path' };
  return { available: false, path: null, root: null, source: null };
}

/* The directories Git Bash and git need on PATH when we do the installing.
 * `cmd` holds the git.exe wrapper; Git for Windows 2.56 ships its payload in
 * ucrt64 (older builds in mingw64), so add whichever exists. */
function gitBashBins(root: string): string[] {
  const rels = ['usr/bin', 'cmd', 'bin', path.join('ucrt64', 'bin'), path.join('mingw64', 'bin')];
  const out: string[] = [];
  for (const rel of rels) {
    const dir = path.join(root, rel);
    try { if (fs.statSync(dir).isDirectory() && !out.includes(dir)) out.push(dir); } catch { /* optional */ }
  }
  return out;
}

/* Make an agent child environment see the managed Git Bash (and git) first.
 * Returns the detection result; applies nothing for a system installation pi
 * already finds by itself. */
export function applyGitBashEnv(env: Record<string, any> = process.env, opts: any = {}) {
  const info: any = findGitBash(env, opts);
  if (!info.available || !info.root) return info;
  if (!(info.managed || info.source === 'env' || opts.prepend === true)) return info;
  const bins = gitBashBins(info.root);
  if (info.path) {
    const dir = path.dirname(info.path);
    if (dir && !bins.includes(dir)) bins.unshift(dir);
  }
  if (!bins.length) return info;
  const key = Object.keys(env).find((k?: any) => k.toLowerCase() === 'path') || 'PATH';
  const win = (opts.platform || process.platform) === 'win32';
  const delimiter = win && process.platform !== 'win32' ? ';' : path.delimiter;
  const norm = (x: any) => win ? String(x).toLowerCase() : String(x);
  const current = String(env[key] || '').split(delimiter).map((x?: any) => x.trim()).filter(Boolean);
  const wanted = new Set(bins.map(norm));
  const rest = current.filter((x?: any) => !wanted.has(norm(x)));
  env[key] = [...bins, ...rest].join(delimiter);
  return info;
}

/* Pure-Node ZIP extraction: PowerShell 5.1's Expand-Archive fails on long
 * Windows paths, and some releases contain them. Same approach as the SearXNG
 * native installer, with path traversal and ZIP64 refused. */
function extractZip(archive: string, dest: string): { ok: boolean; error?: string } {
  try {
    fs.mkdirSync(dest, { recursive: true });
    const buf = fs.readFileSync(archive);
    let eocd = -1;
    const stop = Math.max(0, buf.length - 65557);
    for (let i = buf.length - 22; i >= stop; i--) {
      if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) return { ok: false, error: 'not a ZIP archive (no end of central directory)' };
    const count = buf.readUInt16LE(eocd + 10);
    const cdSize = buf.readUInt32LE(eocd + 12);
    const cdOff = buf.readUInt32LE(eocd + 16);
    if (count === 0xffff || cdOff === 0xfffffffe || cdSize === 0xffffffff) {
      return { ok: false, error: 'ZIP64 archives are not supported' };
    }
    if (cdOff + cdSize > buf.length) return { ok: false, error: 'ZIP central directory is truncated' };
    const root = path.resolve(dest);
    let off = cdOff;
    for (let i = 0; i < count; i++) {
      if (buf.readUInt32LE(off) !== 0x02014b50) return { ok: false, error: 'bad ZIP central directory' };
      const flags = buf.readUInt16LE(off + 8);
      const method = buf.readUInt16LE(off + 10);
      const compSize = buf.readUInt32LE(off + 20);
      const nameLen = buf.readUInt16LE(off + 28);
      const extraLen = buf.readUInt16LE(off + 30);
      const commentLen = buf.readUInt16LE(off + 32);
      const localOff = buf.readUInt32LE(off + 42);
      const rawName = buf.subarray(off + 46, off + 46 + nameLen);
      const name = rawName.toString((flags & 0x800) ? 'utf8' : 'latin1').replace(/\\/g, '/');
      off += 46 + nameLen + extraLen + commentLen;
      if (compSize === 0xffffffff || localOff === 0xffffffff) return { ok: false, error: 'ZIP64 entries are not supported' };
      if (!name || name.endsWith('/')) {
        if (name) {
          const dir = path.resolve(root, ...name.split('/').filter(Boolean));
          if (dir !== root && !dir.startsWith(root + path.sep)) return { ok: false, error: 'unexpected path in ZIP: ' + name };
          fs.mkdirSync(dir, { recursive: true });
        }
        continue;
      }
      const parts = name.split('/').filter((x?: any) => x && x !== '.');
      if (parts.some((x?: any) => x === '..') || /^[A-Za-z]:/.test(parts[0] || '')) {
        return { ok: false, error: 'unexpected path in ZIP: ' + name };
      }
      const target = path.resolve(root, ...parts);
      if (!target.startsWith(root + path.sep)) return { ok: false, error: 'unexpected path in ZIP: ' + name };
      if (buf.readUInt32LE(localOff) !== 0x04034b50) return { ok: false, error: 'bad ZIP local header for ' + name };
      const lNameLen = buf.readUInt16LE(localOff + 26);
      const lExtraLen = buf.readUInt16LE(localOff + 28);
      const dataStart = localOff + 30 + lNameLen + lExtraLen;
      if (dataStart + compSize > buf.length) return { ok: false, error: 'truncated ZIP entry ' + name };
      const raw = buf.subarray(dataStart, dataStart + compSize);
      let data: Buffer;
      if (method === 0) data = raw;
      else if (method === 8) data = zlib.inflateRawSync(raw);
      else return { ok: false, error: `unsupported ZIP compression ${method} for ${name}` };
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, data);
    }
    return { ok: true };
  } catch (e: any) {
    return { ok: false, error: e && e.message ? e.message : String(e) };
  }
}

function locateGitRoot(stage: string): string | null {
  const direct = [stage];
  try {
    for (const ent of fs.readdirSync(stage, { withFileTypes: true })) {
      if (ent.isDirectory()) direct.push(path.join(stage, ent.name));
    }
  } catch { /* missing */ }
  for (const root of direct) {
    if (exists(path.join(root, 'usr', 'bin', 'bash.exe')) || exists(path.join(root, 'usr', 'bin', 'sh.exe'))) return root;
  }
  const stack = direct.slice(1);
  let seen = 0;
  while (stack.length && seen++ < 200) {
    const dir = stack.pop() as string;
    if (exists(path.join(dir, 'usr', 'bin', 'bash.exe')) || exists(path.join(dir, 'usr', 'bin', 'sh.exe'))) return dir;
    let entries: any[] = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      if (ent.isDirectory()) {
        if (ent.name === 'usr') continue;
        stack.push(path.join(dir, ent.name));
      }
    }
  }
  return null;
}

function setupGitBashDir(root: string, target: string): string {
  const sh = path.join(root, 'usr', 'bin', 'sh.exe');
  let bash = path.join(root, 'usr', 'bin', 'bash.exe');
  if (!exists(bash) && exists(sh)) {
    fs.copyFileSync(sh, bash);
    bash = path.join(root, 'usr', 'bin', 'bash.exe');
  }
  if (!exists(bash)) throw new Error('the Git for Windows archive did not contain usr/bin/bash.exe or usr/bin/sh.exe');
  if (path.resolve(root) !== path.resolve(target)) {
    try { fs.rmSync(target, { recursive: true, force: true }); } catch { /* missing */ }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.renameSync(root, target);
  }
  return path.join(target, 'usr', 'bin', 'bash.exe');
}

async function downloadArchive(url: string, dest: string, expected?: string | null) {
  const res: any = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(600000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (!buf.length) throw new Error('the download was empty');
  if (expected) {
    const digest = crypto.createHash('sha256').update(buf).digest('hex');
    if (digest.toLowerCase() !== String(expected).toLowerCase()) {
      throw new Error(`the Git for Windows download failed its SHA-256 check (expected ${String(expected).slice(0, 12)}…, got ${digest.slice(0, 12)}…)`);
    }
  }
  const tmp = `${dest}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, buf);
  try { fs.rmSync(dest, { force: true }); } catch { /* missing */ }
  fs.renameSync(tmp, dest);
}

async function installGitBash(env: any, opts: any) {
  const dir = gitBashDir(env, opts);
  const url = String(opts.url || envGet(env, 'PI_GIT_BASH_URL') || DEFAULT_GIT_BASH_URL);
  const expected = opts.sha256 !== undefined
    ? opts.sha256
    : (envGet(env, 'PI_GIT_BASH_SHA256') || (url === DEFAULT_GIT_BASH_URL ? DEFAULT_GIT_BASH_SHA256 : null));
  const stamp = `${process.pid}-${Date.now()}`;
  const parent = path.dirname(dir);
  const stage = path.join(parent, `.git-bash-install-${stamp}`);
  const archive = path.join(parent, `.git-bash-${stamp}.zip`);
  state = { state: 'installing', available: false, installing: true, path: null, root: dir, error: null };
  console.log(`bash: Git Bash was not found - downloading Git for Windows MinGit (~52 MB, once)…`);
  try {
    fs.mkdirSync(parent, { recursive: true });
    await downloadArchive(url, archive, expected);
    const stageRoot = path.join(stage, 'extract');
    const ex = extractZip(archive, stageRoot);
    if (!ex.ok) throw new Error(`could not unpack the Git for Windows archive: ${ex.error}`);
    const root = locateGitRoot(stageRoot);
    if (!root) throw new Error('the Git for Windows archive had no usr/bin/sh.exe');
    const bashPath = setupGitBashDir(root, dir);
    try { fs.rmSync(stage, { recursive: true, force: true }); } catch { /* gone */ }
    try { fs.rmSync(archive, { force: true }); } catch { /* gone */ }
    if (process.platform === 'win32' && opts.verify !== false) {
      const testEnv = { ...env };
      applyGitBashEnv(testEnv, { ...opts, path: bashPath });
      const r = spawnSync(bashPath, ['-c', 'printf ok'], {
        env: testEnv, encoding: 'utf8', timeout: 20000, windowsHide: true,
      });
      if (!r || r.status !== 0 || String(r.stdout || '').trim() !== 'ok') {
        const detail = r && r.error ? r.error.message : (r ? `exit ${r.status}${r.stderr ? ': ' + String(r.stderr).slice(0, 160) : ''}` : 'no output');
        throw new Error(`the downloaded Git Bash did not run: ${detail}`);
      }
    }
    console.log(`bash: Git Bash installed (${bashPath})`);
    state = { state: 'ready', available: true, installing: false, path: bashPath, root: dir, error: null };
    return { ok: true, available: true, installed: true, path: bashPath, root: dir, managed: true };
  } catch (e: any) {
    const error = e && e.message ? e.message : String(e);
    try { fs.rmSync(stage, { recursive: true, force: true }); } catch { /* gone */ }
    try { fs.rmSync(archive, { force: true }); } catch { /* gone */ }
    // Do not leave a half-populated install that a later probe could mistake for a working bash.
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* gone */ }
    state = { state: 'failed', available: false, installing: false, path: null, root: null, error };
    console.warn(`bash: automatic Git Bash install failed: ${error}`);
    return { ok: false, available: false, installed: false, error };
  }
}

/* Detect first; only download when Windows has no Git Bash and downloads are
 * enabled. Concurrent callers (agent start + a retry) share one attempt. */
export function ensureGitBash(env: any = process.env, opts: any = {}): Promise<any> {
  const platform = opts.platform || process.platform;
  if (platform !== 'win32') {
    state = { ...state, state: 'ready', available: true, installing: false, error: null };
    return Promise.resolve({ ok: true, available: true, skipped: true, installed: false, path: null, root: null });
  }
  const existing: any = findGitBash(env, opts);
  if (existing.available) {
    state = { state: 'ready', available: true, installing: false, path: existing.path, root: existing.root, error: null };
    return Promise.resolve({ ok: true, available: true, installed: false, managed: !!existing.managed, ...existing });
  }
  if (opts.noDownload || envGet(env, 'PI_GIT_BASH_NO_DOWNLOAD') === '1') {
    const error = 'Git Bash is not installed and automatic download is disabled';
    state = { state: 'failed', available: false, installing: false, path: null, root: null, error };
    return Promise.resolve({ ok: false, available: false, error });
  }
  if (!installPromise) {
    installPromise = installGitBash(env, opts).finally(() => { installPromise = null; });
  }
  return installPromise;
}

export { extractZip };
