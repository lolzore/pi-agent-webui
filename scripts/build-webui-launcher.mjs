/*
 * Build the single-file WebUI executables.
 *
 * Unlike the old launcher, this binary is the whole WebUI: the bridge (bundled
 * into one server.cjs, ws included) and every file of web/dist are embedded in
 * the executable. It still needs Node and pi on the machine - pi needs Node
 * anyway - but there is no checkout, no npm install and no 40 MB Node runtime
 * inside it. First run writes the files to a stable cache, later runs reuse
 * them.
 *
 * The payload is embedded as plain C arrays, so the build works with gcc and
 * zig and needs no objcopy/binary-linker tricks.
 *
 * Issue #295 / #298 follow-up.
 */
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'bin');
const BUILD = path.join(OUT, '.build');
const SRC = path.join(ROOT, 'scripts', 'webui-launcher.c');
const WEB_DIST = path.join(ROOT, 'web', 'dist');
const BRIDGE = path.join(ROOT, 'bridge');
await fs.mkdir(OUT, { recursive: true });
await fs.rm(BUILD, { recursive: true, force: true });
await fs.mkdir(BUILD, { recursive: true });

const run = (cmd, args) => {
  execFileSync(cmd, args, { cwd: ROOT, stdio: 'inherit' });
};
const has = (cmd, args) => {
  try { execFileSync(cmd, args, { cwd: ROOT, stdio: 'ignore' }); return true; } catch { return false; }
};
const walk = async (dir, rel = '') => {
  const out = [];
  for (const ent of await fs.readdir(path.join(dir, rel), { withFileTypes: true })) {
    const child = path.join(rel, ent.name);
    if (ent.isDirectory()) out.push(...await walk(dir, child));
    else out.push(child);
  }
  return out;
};

/* 1. Build the browser bundle and the bridge (the latter also emits the
 *    compaction-thinking extension that pi loads from bridge/). */
console.log('Building web bundle and bridge…');
run(process.execPath, [path.join(ROOT, 'web', 'build.mjs')]);
const tsc = path.join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
if (!has(process.execPath, [tsc, '--version'])) {
  throw new Error('TypeScript is not installed; run npm install first');
}
run(process.execPath, [tsc, '-p', path.join(BRIDGE, 'tsconfig.json')]);

/* 2. Bundle the bridge and ws into one server.cjs. The banner points the
 *    bridge's runtime directories at PI_WEBUI_APP_ROOT, which the launcher sets
 *    to the extraction folder (the normal file-based bridge keeps using
 *    import.meta.url). */
const banner = [
  `const __PI_APP_ROOT__ = process.env.PI_WEBUI_APP_ROOT || require('node:path').dirname(process.execPath);`,
  `globalThis.__PI_WEBUI_APP_ROOT__ = __PI_APP_ROOT__;`,
  `const __PI_IMPORT_META_URL__ = require('node:url').pathToFileURL(process.execPath).href;`,
].join('\n');
const serverCjs = path.join(BUILD, 'server.cjs');
await esbuild.build({
  entryPoints: [path.join(BRIDGE, 'server.ts')],
  outfile: serverCjs,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  supported: { 'dynamic-import': true },
  define: { 'import.meta.url': '__PI_IMPORT_META_URL__' },
  banner: { js: banner },
  logLevel: 'warning',
});

/* 3. The payload: server.cjs, the compaction-thinking extension, and every
 *    built-in extensions, and every web/dist file. Paths are relative to the
 *    extraction root. */
const entries = [
  { rel: 'bridge/server.cjs', file: serverCjs },
  { rel: 'bridge/compaction-thinking.js', file: path.join(BRIDGE, 'compaction-thinking.js') },
  { rel: 'bridge/bash-timeout.js', file: path.join(BRIDGE, 'bash-timeout.js') },
  { rel: 'bridge/gui-enhancements.js', file: path.join(BRIDGE, 'gui-enhancements.js') },
];
for (const rel of (await walk(WEB_DIST)).sort()) {
  entries.push({ rel: path.join('web', 'dist', rel).split(path.sep).join('/'), file: path.join(WEB_DIST, rel) });
}
/* Windows whisper-server needs the VC++ runtime DLLs; the bridge copies these
 * next to it on first use so a fresh Windows install needs no redistributable. */
for (const rel of (await walk(path.join(BRIDGE, 'win-runtime'))).sort()) {
  entries.push({ rel: path.join('bridge', 'win-runtime', rel).split(path.sep).join('/'), file: path.join(BRIDGE, 'win-runtime', rel) });
}
for (const e of entries) {
  const st = await fs.stat(e.file);
  if (!st.isFile() || st.size === 0) throw new Error(`payload file is missing or empty: ${e.file}`);
  e.data = await fs.readFile(e.file);
}

/* One id for this exact payload: a new build re-extracts, an unchanged one does
 * not touch the cache (so whisper downloads survive). */
const hash = crypto.createHash('sha256');
for (const e of entries) {
  hash.update(e.rel);
  hash.update('\0');
  hash.update(String(e.data.length));
  hash.update('\0');
  hash.update(e.data);
}
const id = hash.digest('hex').slice(0, 16);

/* 4. Generate the C payload. Plain arrays keep the build independent of
 *    objcopy / ld -b binary, which are not portable to the Windows cross
 *    compiler. */
const hex = (buf) => {
  let out = '';
  for (let i = 0; i < buf.length; i += 16) {
    out += '  ' + Array.from(buf.subarray(i, i + 16), (b) => '0x' + b.toString(16).padStart(2, '0')).join(',') + ',\n';
  }
  return out;
};
let c = '/* generated by scripts/build-webui-launcher.mjs - do not edit */\n';
c += '#ifndef PI_WEBUI_PAYLOAD_C\n#define PI_WEBUI_PAYLOAD_C\n';
c += 'typedef struct { const char *path; const unsigned char *data; unsigned long size; } PI_PAYLOAD_FILE;\n';
entries.forEach((e, i) => {
  c += `static const unsigned char pi_payload_${i}[] = {\n${hex(e.data)}};\n`;
});
c += 'const PI_PAYLOAD_FILE PI_PAYLOAD_FILES[] = {\n';
entries.forEach((e, i) => {
  c += `  { ${JSON.stringify(e.rel)}, pi_payload_${i}, (unsigned long)sizeof(pi_payload_${i}) },\n`;
});
c += '};\n';
c += `const unsigned long PI_PAYLOAD_COUNT = ${entries.length};\n`;
c += `const char PI_PAYLOAD_ID[] = ${JSON.stringify(id)};\n`;
c += '#endif\n';
const payloadC = path.join(BUILD, 'payload.c');
await fs.writeFile(payloadC, c);
console.log(`payload ${id}: ${entries.length} files, ${(entries.reduce((n, e) => n + e.data.length, 0) / 1024).toFixed(1)} KiB`);
for (const e of entries) console.log(`  ${(e.data.length / 1024).toFixed(1).padStart(7)} KiB  ${e.rel}`);

/* 5. Compile the stub + payload. */
const SIZE_FLAGS = [
  '-Os', '-s',
  '-ffunction-sections', '-fdata-sections',
  '-Wl,--gc-sections', '-Wl,--strip-all',
];
const LINUX_FLAGS = ['-fno-asynchronous-unwind-tables', '-fno-unwind-tables', '-Wl,--build-id=none'];
const WINDOWS_FLAGS = ['-fno-ident', '-Wno-missing-declarations'];
const LINUX_BIN = 'pi-webui-linux';
const WINDOWS_BIN = 'pi-webui-windows.exe';
const built = [];

console.log('Linux executable:');
if (has('gcc', ['--version'])) {
  console.log('  gcc');
  run('gcc', [...SIZE_FLAGS, ...LINUX_FLAGS, '-o', path.join(OUT, LINUX_BIN), SRC, payloadC]);
  built.push(LINUX_BIN);
} else {
  const zigCmd = has('zig', ['version'])
    ? { cmd: 'zig', args: [] }
    : { cmd: 'npx', args: ['--yes', '--package=@ziglang/cli', 'zig'] };
  try {
    console.log(`  ${zigCmd.cmd} cc x86_64-linux-gnu`);
    run(zigCmd.cmd, [...zigCmd.args, 'cc', '-target', 'x86_64-linux-gnu', ...SIZE_FLAGS, ...LINUX_FLAGS,
      '-o', path.join(OUT, LINUX_BIN), SRC, payloadC]);
    built.push(LINUX_BIN);
  } catch {
    console.log('  SKIP: no gcc and no zig');
  }
}

console.log('Windows executable:');
try {
  const zigCmd = has('zig', ['version'])
    ? { cmd: 'zig', args: [] }
    : { cmd: 'npx', args: ['--yes', '--package=@ziglang/cli', 'zig'] };
  console.log(`  ${zigCmd.cmd} cc x86_64-windows-gnu`);
  run(zigCmd.cmd, [...zigCmd.args, 'cc', '-target', 'x86_64-windows-gnu', ...SIZE_FLAGS, ...WINDOWS_FLAGS,
    '-o', path.join(OUT, WINDOWS_BIN), SRC, payloadC, '-lkernel32', '-luser32', '-lshell32', '-lws2_32']);
  built.push(WINDOWS_BIN);
} catch (e) {
  console.log('  SKIP: ' + (e && e.message ? e.message : 'no zig available'));
}

for (const f of built) {
  const st = await fs.stat(path.join(OUT, f));
  console.log(`  bin/${f}: ${st.size} bytes (${(st.size / 1024).toFixed(0)} KiB)`);
}
if (!built.length) process.exitCode = 1;
