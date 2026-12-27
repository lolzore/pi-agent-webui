/*
 * Build standalone WebUI executables (Node Single Executable Applications).
 *
 * Each archive contains a real native binary plus the built `web/dist` folder:
 *
 *   pi-webui-<version>-linux-x64/pi-webui-linux
 *   pi-webui-<version>-win-x64/pi-webui-windows.exe
 *
 * The binary embeds the bridge and its dependencies. The page assets stay as
 * files next to it so the existing bridge can keep serving them with ETag,
 * Range and cache-busting behaviour unchanged. Run from the extracted folder;
 * PI_COMMAND and the other bridge environment variables still apply.
 */
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { inject } from 'postject';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'dist-webui');
const BUILD = path.join(OUT, '.build');
const CACHE = path.join(OUT, '.cache');
const NODE_VERSION = process.env.PI_WEBUI_NODE_VERSION || process.version.replace(/^v/, '');
const VERSION = process.env.PI_WEBUI_VERSION
  || JSON.parse(await fs.readFile(path.join(ROOT, 'pi-electron', 'package.json'), 'utf8')).version;
const FUSE = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';

const TARGETS = [
  {
    name: `pi-webui-${VERSION}-linux-x64`,
    node: `node-v${NODE_VERSION}-linux-x64`,
    archive: `node-v${NODE_VERSION}-linux-x64.tar.xz`,
    bin: 'pi-webui-linux',
    exe: false,
  },
  {
    name: `pi-webui-${VERSION}-win-x64`,
    node: `node-v${NODE_VERSION}-win-x64`,
    archive: `node-v${NODE_VERSION}-win-x64.zip`,
    bin: 'pi-webui-windows.exe',
    exe: true,
  },
];

const run = (cmd, args, cwd) => {
  execFileSync(cmd, args, { cwd: cwd || ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
};

async function download(url, dest) {
  try { await fs.access(dest); return; } catch { /* fetch */ }
  console.log(`  fetching ${path.basename(url)}`);
  await fs.mkdir(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.part`;
  run('curl', ['-fsSL', '--retry', '3', '-o', tmp, url]);
  await fs.rename(tmp, dest);
}

async function verify(archive) {
  // Node publishes SHASUMS256.txt beside every release archive.
  const listFile = path.join(CACHE, `SHASUMS256-${NODE_VERSION}.txt`);
  await download(`https://nodejs.org/dist/v${NODE_VERSION}/SHASUMS256.txt`, listFile);
  const wanted = path.basename(archive);
  const line = (await fs.readFile(listFile, 'utf8')).split(/\r?\n/).find((l) => l.endsWith(`  ${wanted}`));
  if (!line) throw new Error(`no checksum for ${wanted}`);
  const expected = line.split(/\s+/)[0];
  const actual = crypto.createHash('sha256').update(await fs.readFile(archive)).digest('hex');
  if (actual !== expected) throw new Error(`checksum mismatch for ${wanted}: ${actual} != ${expected}`);
}

async function nodeBinary(target) {
  const dir = path.join(CACHE, target.node);
  const bin = path.join(dir, target.exe ? 'node.exe' : 'node');
  try { await fs.access(bin); return bin; } catch { /* extract */ }
  const archive = path.join(CACHE, target.archive);
  await download(`https://nodejs.org/dist/v${NODE_VERSION}/${target.archive}`, archive);
  await verify(archive);
  await fs.mkdir(dir, { recursive: true });
  if (target.exe) run('unzip', ['-o', '-j', archive, `${target.node}/node.exe`, '-d', dir]);
  else run('tar', ['-xJf', archive, '-C', dir, '--strip-components=2', `${target.node}/bin/node`]);
  return bin;
}

await fs.rm(OUT, { recursive: true, force: true });
await fs.mkdir(BUILD, { recursive: true });
await fs.mkdir(CACHE, { recursive: true });

console.log(`WebUI standalone binaries - version ${VERSION}, Node v${NODE_VERSION}`);
run(process.execPath, [path.join(ROOT, 'web', 'build.mjs')]);

const banner = [
  `const __PI_APP_ROOT__ = require('node:path').dirname(process.execPath);`,
  `globalThis.__PI_WEBUI_APP_ROOT__ = __PI_APP_ROOT__;`,
  `const __PI_IMPORT_META_URL__ = require('node:url').pathToFileURL(process.execPath).href;`,
].join('\n');
await esbuild.build({
  entryPoints: [path.join(ROOT, 'bridge', 'server.ts')],
  outfile: path.join(BUILD, 'server.cjs'),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: `node${NODE_VERSION.split('.')[0]}`,
  supported: { 'dynamic-import': true },
  define: { 'import.meta.url': '__PI_IMPORT_META_URL__' },
  banner: { js: banner },
  logLevel: 'warning',
});

const config = path.join(BUILD, 'sea.json');
await fs.writeFile(config, JSON.stringify({
  main: 'server.cjs',
  output: 'sea-prep.blob',
  disableExperimentalSEAWarning: true,
  useCodeCache: true,
}, null, 2) + '\n');
run(process.execPath, ['--experimental-sea-config', 'sea.json'], BUILD);
const blob = await fs.readFile(path.join(BUILD, 'sea-prep.blob'));

for (const target of TARGETS) {
  const folder = path.join(OUT, target.name);
  await fs.mkdir(path.join(folder, 'web'), { recursive: true });
  await fs.mkdir(path.join(folder, 'bridge'), { recursive: true });
  await fs.cp(path.join(ROOT, 'web', 'dist'), path.join(folder, 'web', 'dist'), { recursive: true });
  // The bridge looks for its built-in extensions next to its runtime files; the
  // SEA folder needs them copied in or those features are silently off there.
  for (const ext of ['compaction-thinking.js', 'bash-timeout.js', 'gui-enhancements.js']) {
    try {
      await fs.copyFile(path.join(ROOT, 'bridge', ext), path.join(folder, 'bridge', ext));
    } catch { /* not built: the extension is optional */ }
  }
  /* Windows whisper-server needs the VC++ runtime DLLs placed beside it; the
   * bridge looks for them in bridge/win-runtime next to the executable. */
  try {
    await fs.cp(path.join(ROOT, 'bridge', 'win-runtime'), path.join(folder, 'bridge', 'win-runtime'), { recursive: true });
  } catch { /* no runtime bundle in this checkout */ }
  const exe = path.join(folder, target.bin);
  await fs.copyFile(await nodeBinary(target), exe);
  await fs.chmod(exe, 0o755);
  await inject(exe, 'NODE_SEA_BLOB', blob, { sentinelFuse: FUSE });
  await fs.writeFile(path.join(folder, 'README.txt'), [
    `Pi Agent WebUI ${VERSION} (${target.name})`,
    '',
    'Run the executable from this folder. It serves the WebUI on http://127.0.0.1:3080/.',
    'The pi agent itself is not bundled: install pi, or set PI_COMMAND to a docker exec command.',
    'All bridge environment variables (PORT, PI_COMMAND, PI_SESSION_DIR, ...) still apply.',
    '',
  ].join('\n'));
  if (target.exe) {
    run('zip', ['-qr', `${target.name}.zip`, target.name], OUT);
  } else {
    run('tar', ['-czf', `${target.name}.tar.gz`, target.name], OUT);
  }
  const st = await fs.stat(exe);
  console.log(`  ${target.name}/${target.bin}: ${st.size} bytes`);
}
console.log(`Archives written to ${OUT}`);
