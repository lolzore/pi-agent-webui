/*
 * Windows Git Bash provisioning: a fresh Windows machine has no Git Bash, so
 * pi's bash tool fails with "No bash shell found". The bridge downloads MinGit
 * into its runtime, copies MinGit's sh.exe (the same MSYS bash binary) to
 * usr/bin/bash.exe, puts its usr/bin + cmd directories first on the agent PATH,
 * and reuses that install. A fixture archive and HTTP server cover the whole
 * flow without touching the network.
 *
 * Usage: node test-git-bash.js
 */
'use strict';
const { pathToFileURL } = require('url');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const MODULE = path.join(ROOT, 'bridge', 'git-bash.js');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-gitbash-'));
const fail = (m) => { console.error('FAIL: ' + m); cleanup(); process.exit(1); };
let fixture = null;
const cleanup = () => {
  try { if (fixture) fixture.close(); } catch { /* gone */ }
  try { fs.rmSync(scratch, { recursive: true, force: true }); } catch { /* gone */ }
};
process.on('exit', cleanup);

/* Minimal stored ZIP (the bridge's extractor reads central/local headers; CRC
 * is not checked). Real MinGit uses deflate, which extractZip handles too. */
function makeZip(files) {
  const parts = [], central = [];
  let offset = 0;
  const u16 = (n) => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b; };
  const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0); return b; };
  for (const [name, text] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, 'utf8');
    const data = Buffer.from(text);
    const local = Buffer.concat([u32(0x04034b50), u16(20), u16(0x800), u16(0), u16(0), u16(0), u32(0), u32(data.length), u32(data.length), u16(nameBuf.length), u16(0), nameBuf, data]);
    parts.push(local);
    central.push({ nameBuf, size: data.length, offset });
    offset += local.length;
  }
  const centralStart = offset;
  for (const c of central) {
    const h = Buffer.concat([u32(0x02014b50), u16(20), u16(20), u16(0x800), u16(0), u16(0), u16(0), u32(0), u32(c.size), u32(c.size), u16(c.nameBuf.length), u16(0), u16(0), u16(0), u16(0), u32(0), u32(c.offset), c.nameBuf]);
    parts.push(h);
    offset += h.length;
  }
  const cdSize = offset - centralStart;
  parts.push(Buffer.concat([u32(0x06054b50), u16(0), u16(0), u16(central.length), u16(central.length), u32(cdSize), u32(centralStart), u16(0)]));
  return Buffer.concat(parts);
}

(async () => {
  const mod = await import(pathToFileURL(MODULE).href);
  for (const fn of ['ensureGitBash', 'findGitBash', 'applyGitBashEnv', 'gitBashDir', 'extractZip']) {
    if (typeof mod[fn] !== 'function') fail(`${fn} is not exported`);
  }

  const zip = makeZip({
    'usr/bin/sh.exe': 'fake-msys-bash-binary',
    'cmd/git.exe': 'fake-git-wrapper',
    'ucrt64/bin/git.exe': 'fake-git',
    'etc/bash.bashrc': '# bashrc',
  });
  fixture = http.createServer((req, res) => {
    if (req.url === '/mingit.zip') { res.writeHead(200, { 'Content-Type': 'application/zip' }); res.end(zip); return; }
    res.statusCode = 404; res.end('no');
  });
  await new Promise((r) => fixture.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${fixture.address().port}/mingit.zip`;

  const dir = path.join(scratch, 'git-bash');
  const baseEnv = { PATH: 'C:\\Windows\\System32', ProgramFiles: path.join(scratch, 'no-program-files'), LOCALAPPDATA: path.join(scratch, 'no-local') };
  const detached = await mod.ensureGitBash({ ...baseEnv }, { platform: 'linux' });
  if (!detached.ok || !detached.skipped) fail('non-Windows should skip Git Bash provisioning: ' + JSON.stringify(detached));

  const first = await mod.ensureGitBash({ ...baseEnv }, { platform: 'win32', dir, url, sha256: null, verify: false });
  if (!first.ok || !first.installed || !first.managed) fail('fixture Git Bash was not installed: ' + JSON.stringify(first));
  const usrBin = path.join(dir, 'usr', 'bin');
  if (!fs.existsSync(path.join(usrBin, 'bash.exe'))) fail('usr/bin/bash.exe was not created from sh.exe');
  if (fs.readFileSync(path.join(usrBin, 'bash.exe'), 'utf8') !== 'fake-msys-bash-binary') fail('bash.exe is not the extracted sh.exe');
  if (!fs.existsSync(path.join(dir, 'cmd', 'git.exe'))) fail('cmd/git.exe missing after archive extraction');
  const leftovers = fs.readdirSync(scratch).filter((n) => n.startsWith('.git-bash-'));
  if (leftovers.length) fail('temporary download/staging files were left behind: ' + JSON.stringify(leftovers));
  console.log('  MinGit fixture extracted, sh.exe copied to bash.exe, no temp files left');

  const info = mod.findGitBash({ ...baseEnv }, { platform: 'win32', dir });
  if (!info.available || !info.managed || info.path !== path.join(usrBin, 'bash.exe')) fail('managed Git Bash was not detected: ' + JSON.stringify(info));
  const again = await mod.ensureGitBash({ ...baseEnv }, { platform: 'win32', dir, url: 'http://127.0.0.1:1/never', verify: false });
  if (!again.ok || again.installed) fail('second ensure did not reuse the installed Git Bash: ' + JSON.stringify(again));

  const env2 = { Path: 'C:\\Windows\\System32;C:\\Windows', ProgramFiles: baseEnv.ProgramFiles };
  mod.applyGitBashEnv(env2, { platform: 'win32', dir });
  const pathValue = env2.Path || env2.PATH;
  if (!pathValue || !pathValue.startsWith(path.join(usrBin) + ';')) fail('managed usr/bin is not first on the agent PATH: ' + pathValue);
  if (!pathValue.includes(path.join(dir, 'cmd'))) fail('managed cmd was not added to PATH: ' + pathValue);
  if (!pathValue.endsWith('C:\\Windows\\System32;C:\\Windows')) fail('existing PATH entries were lost: ' + pathValue);
  mod.applyGitBashEnv(env2, { platform: 'win32', dir });
  if ((env2.Path.match(/usr[\\/]bin/g) || []).length !== 1) fail('managed bins were duplicated on a second apply: ' + env2.Path);
  console.log('  managed PATH prepends usr/bin and cmd once and preserves the rest');

  const badDir = path.join(scratch, 'bad-hash');
  const bad = await mod.ensureGitBash({ ...baseEnv }, { platform: 'win32', dir: badDir, url, sha256: '0'.repeat(64), verify: false });
  if (bad.ok || fs.existsSync(path.join(badDir, 'usr', 'bin', 'bash.exe'))) fail('a SHA-256 mismatch was accepted: ' + JSON.stringify(bad));
  console.log('  a mismatched archive digest is rejected and leaves nothing installed');

  const noDlDir = path.join(scratch, 'no-download');
  const noDl = await mod.ensureGitBash({ ...baseEnv, PI_GIT_BASH_NO_DOWNLOAD: '1' }, { platform: 'win32', dir: noDlDir });
  if (noDl.ok || !/disabled/i.test(noDl.error || '')) fail('PI_GIT_BASH_NO_DOWNLOAD did not stop the download: ' + JSON.stringify(noDl));
  console.log('  automatic download can be disabled with PI_GIT_BASH_NO_DOWNLOAD=1');

  console.log('  PASS Git Bash provisioning downloads, extracts and exposes bash for Windows');
  cleanup();
  process.exit(0);
})().catch((e) => fail(e && e.stack ? e.stack : String(e)));
