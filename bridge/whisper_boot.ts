/*
 * Provision a local whisper.cpp server for speech-to-text - on request only.
 *
 * Nothing is downloaded until the UI asks for it (the Whisper backend is not
 * the default), because the binaries are ~200 MB and a model on top of that.
 * Once asked: reuse whatever listens on WHISPER_PORT, otherwise fetch the
 * whisper.cpp Windows binaries and the requested ggml model into bridge/whisper/
 * and start the server. Failures are non-fatal - the browser's own speech
 * recognition stays available.
 *
 * Env: WHISPER_PORT (8081), WHISPER_MODEL (default model id), WHISPER_DIR (vendor
 * folder override), AUTO_WHISPER=1 to start it on boot anyway.
 *
 * On Windows the official whisper.cpp zip needs the Microsoft Visual C++
 * runtime (MSVCP140/VCRUNTIME140/VCOMP140). A fresh Windows install does not
 * have it, and the server exits before opening its port with no message; the
 * four redistributable DLLs are kept beside the bridge and copied next to the
 * server executable before it is started.
 */
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';
import { spawn, execFile, execSync } from 'node:child_process';
import { runtimeDir } from './webui-dir.js';
const __dirname = runtimeDir(import.meta.url, 'bridge');

const WHISPER_PORT = process.env.WHISPER_PORT || '8081';

/* Config: URLs and revisions can be overridden via environment variables. */
const BIN_ZIP_URL = process.env.WHISPER_BIN_URL || 'https://github.com/ggml-org/whisper.cpp/releases/download/b5130/whisper-bin-x64.zip';
const MODEL_REVISION = process.env.WHISPER_MODEL_REVISION || '5359861c739e955e79d9a303bcbc70fb988958b1';

/* The models offered in the UI. Sizes are the ggml .bin downloads; the notes
 * are what actually matters when choosing (accuracy vs speed vs machine). */
const WHISPER_MODELS: any[] = [
  { id: 'ggml-tiny.en.bin', label: 'Tiny (English)', size: '75 MB',
    note: 'Fastest, and only understandable for clear English.' },
  { id: 'ggml-base.en.bin', label: 'Base (English)', size: '142 MB',
    note: 'The default: quick and decent for English dictation.' },
  { id: 'ggml-small.en.bin', label: 'Small (English)', size: '466 MB',
    note: 'Noticeably better English accuracy, still quick.' },
  { id: 'ggml-large-v3-turbo.bin', label: 'Large v3 Turbo (multilingual)', size: '1.6 GB',
    note: 'Nearly Large-v3 accuracy for a fraction of the size and time - the better multilingual pick on most machines.' },
  { id: 'ggml-large-v3.bin', label: 'Large v3 (multilingual)', size: '3.1 GB',
    note: 'The biggest multilingual model: best accuracy for any language, needs about 4 GB of memory and a long first download.' }
];
const DEFAULT_MODEL = process.env.WHISPER_MODEL || 'ggml-base.en.bin';
const VENDOR_DIR = process.env.WHISPER_DIR || path.join(__dirname, 'whisper');
const WIN_RUNTIME_DIR = path.join(__dirname, 'win-runtime');
// Note: whisper.cpp's semantic-version releases ship source only; the Windows
// binaries are attached to the tagged nightly builds (b5130 etc.).
// BIN_ZIP_URL is now defined above with env var override.

/* Everything this module downloads is checked against a published SHA-256 before
 * it is used, and a download that does not match is deleted instead of run. The
 * whisper server it starts is a native binary and the models are picked up from
 * the public internet, so "it came from the right host" is not good enough.
 *
 * Sources:
 *  - the models: the LFS metadata of huggingface.co/ggerganov/whisper.cpp
 *    (GET /api/models/ggerganov/whisper.cpp?blobs=true -> siblings[].lfs.sha256),
 *    which is what the resolve URL serves. Downloads are pinned to one commit so
 *    the bytes behind a URL cannot change under a hash we stored.
 *  - the Windows binary zip: the release asset digest published by the GitHub API
 *    for tag b5130 (assets[].digest, sha256). whisper.cpp itself ships no
 *    checksums.txt next to that asset, so this is the strongest available source.
 *
 * A model that is not listed here is still downloaded (a user may type any id),
 * with a warning that nothing could be verified. */
const MODEL_URL = (m?: any) => `https://huggingface.co/ggerganov/whisper.cpp/resolve/${MODEL_REVISION}/${m}`;
const BIN_ZIP_SHA256 = 'f9ec6c52a2e949b62ab51fa21d0d497958f9e41c3010c157c4e42932d5316f3c';
const MODEL_SHA256: Record<string, any> = {
  'ggml-tiny.en.bin': '921e4cf8686fdd993dcd081a5da5b6c365bfde1162e72b08d75ac75289920b1f',
  'ggml-base.en.bin': 'a03779c86df3323075f5e796cb2ce5029f00ec8869eee3fdfb897afe36c6d002',
  'ggml-small.en.bin': 'c6138d6d58ecc8322097e0f987c32f1be8bb0a18532a3f88f734d1bbf9c41e5d',
  'ggml-large-v3.bin': '64d182b440b98d5203c4f9bd541544d84c605196c4f7b845dfa11fb23594d1e2',
  'ggml-large-v3-turbo.bin': '1fc70f774d38eb169993ac391eea357ef47c88757ef72ee5943879b7e8e2bc69',
};

// The whisper-server child we spawned (null if we reused an existing server or
// never started one). Kept so the bridge can stop it on shutdown.
let whisperProc: any = null;
// What the UI polls: { state, model, url, detail, got, total }
let whisperState: Record<string, any> = { state: 'off', model: DEFAULT_MODEL, url: null, detail: 'not started', got: 0, total: 0 };
let whisperStart: any = null;   // in-flight promise, so two clicks cannot download twice

/* Copy the Microsoft C++ runtime DLLs shipped with the bridge next to the
 * downloaded whisper-server.exe. Windows loads DLLs from the executable's own
 * folder first, so app-local deployment works without installing anything or
 * needing administrator rights. Only copies when the target is missing or a
 * different size, so repeated starts are cheap. */
function copyWhisperRuntime(targetDir?: any, opts: any = {}) {
  const platform = opts.platform || process.platform;
  if (platform !== 'win32') return [];
  const sourceDir = opts.sourceDir || WIN_RUNTIME_DIR;
  let names: string[] = [];
  try { names = fs.readdirSync(sourceDir).filter((n?: any) => /\.dll$/i.test(n)); } catch { return []; }
  try { fs.mkdirSync(targetDir, { recursive: true }); } catch { return []; }
  const copied: string[] = [];
  for (const name of names) {
    const from = path.join(sourceDir, name);
    const to = path.join(targetDir, name);
    try {
      const size = fs.statSync(from).size;
      let same = false;
      try { same = fs.statSync(to).size === size; } catch { /* missing */ }
      if (!same) fs.copyFileSync(from, to);
      copied.push(name);
    } catch (e: any) {
      console.log(`whisper STT: could not copy runtime ${name}: ${e.message}`);
    }
  }
  return copied;
}

function tcpReachable(port?: any) : Promise<boolean> {
  return new Promise((resolve?: any) => {
    const s = net.connect(Number(port), '127.0.0.1');
    let settled = false;
    const done = (val?: any) => { if (!settled) { settled = true; try { s.destroy(); } catch { /* already gone */ } resolve(val); } };
    s.on('connect', () => done(true));
    s.on('error', () => done(false));
    s.setTimeout(1500, () => done(false));
  });
}

/* Download to `dest`, hashing as the bytes arrive, and only keep the file when
 * the hash matches `expected` (or when no hash is known for it). A mismatch is
 * deleted, so a spoofed or truncated download can never be executed or loaded. */
function download(url?: any, dest?: any, onProgress?: any, expected?: any, what?: any) {
  return new Promise((resolve?: any, reject?: any) => {
    const get = (u?: any, redirects?: any) => {
      const mod = u.startsWith('https:') ? https : http;
      mod.get(u, (res?: any) => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirects < 6) {
          res.resume();
          return get(res.headers.location, redirects + 1);
        }
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`${u} -> HTTP ${res.statusCode}`));
        }
        const total = parseInt(res.headers['content-length'] || '0', 10);
        const out = fs.createWriteStream(dest);
        const hash = crypto.createHash('sha256');
        let got = 0, lastPct = -100;
        res.on('data', (c?: any) => {
          got += c.length;
          hash.update(c);
          const pct = total ? Math.floor((got / total) * 100) : 0;
          if (onProgress) { try { onProgress(got, total); } catch { /* progress callback must not break the download */ } }
          if (pct >= lastPct + 10) { lastPct = pct; console.log(`  downloading ${path.basename(dest)} … ${pct}%`); }
        });
        res.pipe(out);
        out.on('finish', () => out.close(() => {
          const digest = hash.digest('hex');
          if (!expected) {
            console.log(`  ⚠ no published checksum for ${what || path.basename(dest)} - downloaded ${digest}, NOT verified`);
            return resolve(digest);
          }
          if (digest !== expected) {
            try { fs.unlinkSync(dest); } catch { /* gone already */ }
            const err = Object.assign(new Error(`${what || path.basename(dest)} failed its SHA-256 check `
              + `(expected ${expected.slice(0, 12)}…, got ${digest.slice(0, 12)}…) - the download was discarded`), { code: 'ESHACHECK' });
            return reject(err);
          }
          console.log(`  ✓ ${path.basename(dest)} matches its published SHA-256`);
          resolve(digest);
        }));
        out.on('error', reject);
      }).on('error', reject);
    };
    get(url, 0);
  });
}

function unzip(zip?: any, destDir?: any) {
  return new Promise((resolve?: any, reject?: any) => {
    if (process.platform === 'win32') {
      execFile('powershell', ['-NoProfile', '-Command',
        `Expand-Archive -LiteralPath "${zip}" -DestinationPath "${destDir}" -Force`],
        { timeout: 300000 }, (err?: any) => (err ? reject(err instanceof Error ? err : new Error(String(err))) : resolve()));
    } else {
      // Non-Windows: use the unzip command (available on Linux)
      execFile('unzip', ['-o', zip, '-d', destDir], { timeout: 300000 }, (err?: any) => (err ? reject(err instanceof Error ? err : new Error(String(err))) : resolve()));
    }
  });
}

let cachedServerExe: any = null;
function findServerExe(dir?: any) {
  if (cachedServerExe) return cachedServerExe;
  try {
    const files: any[] = [];
    (function walk(d?: any) {
      for (const f of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, f.name);
        if (f.isDirectory()) walk(p); else files.push(p);
      }
    })(dir);
    cachedServerExe = files.find((p?: any) => /whisper[-.]?server(\.exe)?$/i.test(p))
      || files.find((p?: any) => /(^|\\|\/)server\.exe$/i.test(p))
      || null;
    return cachedServerExe;
  } catch {
    return null;
  }
}

async function startWhisper(modelId?: any) : Promise<any> {
  if (whisperStart) return whisperStart;      // one download at a time
  whisperStart = doStartWhisper(modelId).finally(() => {
    whisperStart = null;
    // If the start failed, ensure whisperProc is cleaned up
    if (whisperState.state === 'failed' && whisperProc) {
      try { whisperProc.kill('SIGKILL'); } catch { /* already gone */ }
      whisperProc = null;
    }
  });
  return whisperStart;
}

async function doStartWhisper(modelId?: any) : Promise<any> {
  const modelName = WHISPER_MODELS.some((m?: any) => m.id === modelId) ? modelId : DEFAULT_MODEL;
  // A server that is already up gets reused - but not for a different model.
  // Without this, picking another one changed the setting and nothing else: the
  // old model kept transcribing and the new choice appeared to do nothing.
  if (whisperState.state === 'ready' && whisperState.model && whisperState.model !== modelName) {
    try { stopWhisper(); } catch { /* already gone */ }
    whisperState = { state: 'off', model: modelName, url: null, detail: 'stopped to switch models', got: 0, total: 0 };
  }
  const url = `http://localhost:${WHISPER_PORT}/inference`;
  whisperState = { state: 'starting', model: modelName, url: null, detail: 'checking for an existing server', got: 0, total: 0 };
  try {
    if (await tcpReachable(WHISPER_PORT)) {
      console.log(`whisper STT: reusing server already listening on port ${WHISPER_PORT}`);
      whisperState = { state: 'ready', model: modelName, url, detail: 'reusing the server already on ' + WHISPER_PORT, got: 0, total: 0 };
      return url;
    }
    fs.mkdirSync(VENDOR_DIR, { recursive: true });
    let serverExe = findServerExe(VENDOR_DIR);
    const model = path.join(VENDOR_DIR, modelName);
    if (!serverExe) {
      console.log('whisper STT: first run — downloading whisper.cpp binaries (~200 MB, once)…');
      whisperState = { state: 'downloading', model: modelName, url: null, detail: 'whisper.cpp binaries (~200 MB, once)', got: 0, total: 0 };
      const zip = path.join(VENDOR_DIR, 'whisper-bin-x64.zip');
      await download(BIN_ZIP_URL, zip, (got?: any, total?: any) => { whisperState.got = got; whisperState.total = total; },
        BIN_ZIP_SHA256, 'the whisper.cpp binaries');
      whisperState.detail = 'unpacking whisper.cpp…';
      await unzip(zip, VENDOR_DIR);
      fs.rmSync(zip, { force: true });
      serverExe = findServerExe(VENDOR_DIR);
    }
    if (!serverExe) {
      console.log('whisper STT: server binary not found after download — skipping (browser voice stays available)');
      whisperState = { state: 'failed', model: modelName, url: null, detail: 'could not unpack the whisper.cpp download', got: 0, total: 0 };
      return null;
    }
    let modelExists = true;
    try { await fs.promises.access(model); } catch { modelExists = false; }
    if (!modelExists) {
      console.log(`whisper STT: downloading model ${modelName}…`);
      const info = WHISPER_MODELS.find((m?: any) => m.id === modelName);
      whisperState = { state: 'downloading', model: modelName, url: null, detail: `model ${modelName} (${info ? info.size : ''})`.trim(), got: 0, total: 0 };
      await download(MODEL_URL(modelName), model, (got?: any, total?: any) => { whisperState.got = got; whisperState.total = total; },
        MODEL_SHA256[modelName], `the model ${modelName}`);
    }
    if (process.platform === 'win32') {
      const copied = copyWhisperRuntime(path.dirname(serverExe));
      if (!copied.length) console.log('whisper STT: no bundled Windows runtime DLLs found in ' + WIN_RUNTIME_DIR);
    }
    const child = spawn(serverExe, ['-m', model, '--port', String(WHISPER_PORT), '--inference-path', '/inference'], {
      cwd: path.dirname(serverExe),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const childLog: string[] = [];
    const takeLog = (chunk?: any) => {
      for (const line of String(chunk).split(/\r?\n/)) {
        const text = line.trim();
        if (!text) continue;
        childLog.push(text.slice(0, 300));
        if (childLog.length > 12) childLog.shift();
      }
    };
    if (child.stdout) child.stdout.on('data', takeLog);
    if (child.stderr) child.stderr.on('data', takeLog);
    child.on('error', (e?: any) => {
      takeLog(e.message);
      console.log('whisper STT: failed to start:', e.message);
    });
    let exitInfo: any = null;
    child.on('exit', (code?: any, signal?: any) => { exitInfo = { code, signal }; });
    whisperProc = child;
    whisperState.detail = 'starting the server…';
    // Loading a large model can take a while on a spinner, but a process that
    // exits immediately (a missing DLL, a bad flag, an unreadable model) must
    // not sit in "starting" for 60 seconds with no reason shown.
    let up = false;
    for (let i = 0; i < 60; i++) {
      await new Promise((r?: any) => setTimeout(r, 500));
      if (exitInfo) break;
      if (await tcpReachable(WHISPER_PORT)) { up = true; break; }
    }
    if (!up && !exitInfo) up = await tcpReachable(WHISPER_PORT);
    if (up) {
      console.log(`whisper STT: serving ${modelName} at ${url}`);
      whisperState = { state: 'ready', model: modelName, url, detail: `serving ${modelName}`, got: 0, total: 0 };
      return url;
    }
    if (exitInfo) {
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
      whisperProc = null;
    }
    const tail = childLog.slice(-3).join(' | ');
    const detail = exitInfo
      ? `the server exited (${exitInfo.code != null ? 'code ' + exitInfo.code : 'signal ' + exitInfo.signal})${tail ? ': ' + tail : ''}`
      : 'the server did not come up' + (tail ? ': ' + tail : '');
    console.log(`whisper STT: ${detail} — browser voice fallback stays available`);
    whisperState = { state: 'failed', model: modelName, url: null, detail, got: 0, total: 0 };
    return null;
  } catch (e: any) {
    console.log('whisper STT: setup skipped (' + e.message + ')');
    // Clean up any partially-started process
    if (whisperProc) {
      try { whisperProc.kill('SIGKILL'); } catch { /* already gone */ }
      whisperProc = null;
    }
    // Invalidate cached server exe so a retry can find a newly downloaded one
    cachedServerExe = null;
    whisperState = { state: 'failed', model: modelName, url: null, detail: e.message, got: 0, total: 0 };
    return null;
  }
}

function whisperStatus() {
  const st = WHISPER_MODELS.find((m?: any) => m.id === whisperState.model);
  return { ...whisperState, models: WHISPER_MODELS, size: st ? st.size : null, running: !!whisperProc || whisperState.state === 'ready' };
}

// Stop the whisper server we started. Only acts if we actually spawned one
// (reused servers are left alone). Synchronous so it is safe to call from a
// process 'exit' handler.
function stopWhisper() {
  if (!whisperProc) return;
  const p = whisperProc;
  whisperProc = null;
  try {
    if (process.platform === 'win32') {
      try { execSync(`taskkill /F /T /PID ${p.pid}`, { stdio: 'ignore' }); }
      catch { p.kill('SIGKILL'); }
    } else {
      p.kill('SIGKILL');
    }
  } catch { /* already gone */ }
}

export { startWhisper, stopWhisper, whisperStatus, copyWhisperRuntime, WHISPER_MODELS, DEFAULT_MODEL };
