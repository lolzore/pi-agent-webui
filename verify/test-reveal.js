/*
 * Issue #11: the "show me where that is" endpoint.
 *
 * This route runs a file manager, so two properties matter more than the happy
 * path, and both are checked here:
 *
 *   1. the path guard. It arrives from a page, and a page can be driven by a model,
 *      so a path that leaves the folders this bridge serves must be refused - and
 *      the refusal must not echo the path back, because repeating an arbitrary
 *      string into a response is how an injection gets a foothold.
 *   2. nothing goes through a shell. The command is run with an argument array, so
 *      a filename containing shell metacharacters is a filename. This test puts
 *      those characters in a real filename and asserts they arrive as one argv
 *      element and that nothing was executed.
 *
 * It runs the shipped compiled module against fake deps, so no bridge and no
 * browser are needed - which is why the guard can be tested exhaustively rather
 * than sampled.
 *
 * Usage: node test-reveal.js
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const MODULE = path.join(ROOT, 'bridge', 'routes', 'reveal.js');
const fail = (m) => { console.error('FAIL: ' + m); cleanup(); process.exit(1); };

const T = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-reveal-'));
const OUTSIDE = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-reveal-out-'));
function cleanup() {
  try { fs.rmSync(T, { recursive: true, force: true }); } catch { /* gone */ }
  try { fs.rmSync(OUTSIDE, { recursive: true, force: true }); } catch { /* gone */ }
  try { fs.rmSync(CWD_MARKER, { force: true }); } catch { /* gone */ }
}
process.on('exit', cleanup);

const MARKER = path.join(OUTSIDE, 'pwned');
/* The marker a shell would create if it parsed the filename. It lands in the cwd, so
 * it is checked and removed there rather than in a directory the route controls. */
const CWD_MARKER = path.join(process.cwd(), 'PWNED_MARKER.txt');
fs.writeFileSync(path.join(T, 'notes.md'), '# notes\n');
/* A file whose NAME is an injection attempt. If anything ever passed this through a
 * shell, `touch PWNED_MARKER.txt` would run and leave a file behind. No `/` in it,
 * because a slash would make it a directory rather than a name. */
const EVIL = 'a;touch PWNED_MARKER.txt && b.md';
fs.writeFileSync(path.join(T, EVIL), 'x');
try { fs.rmSync(CWD_MARKER, { force: true }); } catch { /* not there */ }
// Two links inside the workspace pointing out of it. The dangling one is the point:
// realpath cannot resolve it, so a guard that only checked resolved paths would wave
// it through.
const LIVE_LINK = path.join(T, 'leak.txt');
const DANGLE_LINK = path.join(T, 'dangle.txt');
try {
  fs.writeFileSync(MARKER, 'outside');
  fs.symlinkSync(MARKER, LIVE_LINK);
} catch { /* no symlink permission */ }
try { fs.symlinkSync(path.join(OUTSIDE, 'not-yet-there'), DANGLE_LINK); } catch { /* ditto */ }

let calls = [];
let managerPresent = true;

let platform = 'linux';
function makeRoute() {
  const deps = {
    WORKSPACE_DIR: T,
    UPLOAD_DIRS: [],
    fs: fs,
    path: path,
    execFile: (bin, args, opts, cb) => {
      calls.push({ bin, args, opts });
      const isProbe = bin === 'sh' && Array.isArray(args) && String(args[1] || '').indexOf('command -v') === 0;
      if (isProbe) {
        setImmediate(() => cb(managerPresent ? null : new Error('not found'), '', ''));
      } else {
        setImmediate(() => cb(null, '', ''));
      }
      return { on() {} };
    },
    jsonOut: null,   // replaced per call below
    os: { platform: () => platform, hostname: () => 'testbox' },
    log: () => {},
  };
  return deps;
}

(async () => {
  const mod = await import(MODULE);
  if (typeof mod.default !== 'function') fail('the module has no default export');

  const post = async (body, method) => {
    calls = [];
    let out = null;
    const deps = makeRoute();
    deps.jsonOut = (res, code, obj) => { out = { code, obj }; };
    const routes = mod.default(deps);
    const req = {
      method: method || 'POST',
      url: '/api/reveal',
      async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body || {})); },
    };
    if (!routes.match(req)) return { code: 0, obj: null, unmatched: true };
    await routes.handle(req, {});
    /* The reply is written from the execFile callback, so handle() can resolve
     * before the response exists. Wait for one rather than assuming. */
    for (let i = 0; i < 200 && out === null; i++) {
      await new Promise((r) => setImmediate(r));
      if (out === null) await new Promise((r) => setTimeout(r, 1));
    }
    return out || { code: 0, obj: null };
  };

  /* 1. the guard */
  const escapes = [
    ['../' + path.basename(OUTSIDE) + '/notes.md', 'a parent traversal'],
    [path.join(OUTSIDE, 'notes.md'), 'an absolute path outside'],
    ['sub/../../etc/hosts', 'a traversal that starts inside and leaves'],
    ['leak.txt', 'a symlink pointing out'],
    ['dangle.txt', 'a DANGLING symlink pointing out'],
  ];
  let linksTested = 0;
  for (const [p, label] of escapes) {
    if (p === 'leak.txt' || p === 'dangle.txt') {
      let link = true;
      try { fs.lstatSync(path.join(T, p)); } catch { link = false; }
      if (!link) { console.log(`  (skipped ${label}: no symlink in this environment)`); continue; }
      linksTested++;
    }
    const r = await post({ path: p });
    if (r.code !== 403) fail(`${label} was not refused (got ${r.code})`);
    const text = JSON.stringify(r.obj || {});
    if (text.indexOf('pwned') >= 0 || text.indexOf(OUTSIDE) >= 0) {
      fail(`${label} leaked the path it was asked about: ${text.slice(0, 120)}`);
    }
    if (calls.length) fail(`${label} ran a command before refusing: ${JSON.stringify(calls[0])}`);
  }
  console.log(`  all ${escapes.length} escapes were refused (${linksTested} of them via a symlink), none named the path back, none ran a command`);

  /* 2. the other refusals */
  let r = await post({});
  if (r.code !== 400) fail(`no path gave ${r.code}, expected 400`);
  r = await post({ path: path.join(T, 'no-such-file.md') });
  if (r.code !== 404) fail(`a missing file gave ${r.code}, expected 404`);
  r = await post({ path: '.' }, 'GET');
  if (r.code !== 405) fail(`a GET gave ${r.code}, expected 405`);
  console.log('  a missing path, a missing file and the wrong method are each reported');

  /* 3. no file manager: reported, not hidden */
  managerPresent = false;
  r = await post({ path: 'notes.md' });
  if (r.code !== 501) fail(`no file manager gave ${r.code}, expected 501`);
  if (!r.obj || !/file manager/.test(String(r.obj.error || ''))) fail(`the no-manager message is not clear: ${JSON.stringify(r.obj)}`);
  if (!r.obj || r.obj.path !== T) fail(`the no-manager reply should still name the folder: ${JSON.stringify(r.obj)}`);
  managerPresent = true;
  console.log('  with no file manager the reply says so and still names the folder');

  /* 4. the happy path, and that it never uses a shell. On linux xdg-open is given
   *    the FOLDER, so the filename never reaches the command at all. */
  platform = 'linux';
  r = await post({ path: 'notes.md' });
  if (r.code !== 200) fail(`a valid file gave ${r.code}: ${JSON.stringify(r.obj)}`);
  const launched = calls.filter((c) => c.bin !== 'sh');
  if (!launched.length) fail('nothing was launched for a valid file');
  const go = launched[0];
  if (go.bin !== 'xdg-open') fail(`expected xdg-open on linux, got ${go.bin}`);
  if (!Array.isArray(go.args)) fail(`the command was not given an argument array: ${JSON.stringify(go.args)}`);
  if (go.bin === 'sh' || go.bin === 'bash' || go.bin === 'cmd') fail(`launched a shell (${go.bin}) - a path would be parsed, not passed`);
  if (go.args[0] !== T) fail(`expected the folder as the argument, got ${JSON.stringify(go.args)}`);
  if (r.obj.host !== 'testbox') fail(`the reply should name the host, got ${JSON.stringify(r.obj)}`);
  console.log('  on linux a valid file opens its folder with an argument array and no shell');

  /* 5. a filename full of shell metacharacters is a filename.
   *
   * Checked on a platform that passes the FILE rather than its folder - macOS and
   * Windows both select the file itself - because that is the only way the name
   * actually reaches the command line, and therefore the only way this proves
   * anything. A test that only ran on linux would pass while the name never left
   * the process. */
  for (const [plat, bin] of [['darwin', 'open'], ['win32', 'explorer']]) {
    platform = plat;
    try { fs.rmSync(CWD_MARKER, { force: true }); } catch { /* not there */ }
    calls = [];
    r = await post({ path: EVIL });
    if (r.code !== 200) fail(`${plat}: the awkward filename gave ${r.code}: ${JSON.stringify(r.obj)}`);
    /* Two kinds of spawn happen here and they are not the same thing: asking
     * whether a file manager exists, and launching it. Filtering only `sh` left the
     * probe in the way, so the check compared the probe's name against the manager's.
     *
     * The probe is `where` on Windows, because `sh -c 'command -v …'` cannot run
     * there - there is no POSIX shell to run it in, so the probe failed and every
     * Windows machine was told it had no file manager. That is the finding this
     * block exists for, so it is asserted directly rather than left to a filter. */
    if (plat === 'win32' && calls.some((c) => c.bin === 'sh')) {
      fail('win32: asked whether the file manager exists by running sh, which does not exist there');
    }
    const launch = calls.filter((c) => c.bin !== 'sh' && c.bin !== 'where');
    if (!launch.length) fail(`${plat}: the awkward filename did not launch anything`);
    const got = launch[0];
    if (got.bin !== bin) fail(`${plat}: expected ${bin}, got ${got.bin}`);
    if (got.bin === 'sh' || got.bin === 'bash') fail(`${plat}: launched a shell (${got.bin})`);
    // The name must be present, whole, in exactly one argument.
    const whole = got.args.some((a) => String(a).indexOf(EVIL) >= 0);
    if (!whole) fail(`${plat}: the name was altered or split: ${JSON.stringify(got.args)}`);
    if (fs.existsSync(CWD_MARKER)) fail(`${plat}: the injected command RAN - a shell parsed the filename`);
  }
  console.log('  on macOS and Windows the name reaches the command line whole, and nothing executed');
  platform = 'linux';

  /* 6. a directory is opened as itself */
  fs.mkdirSync(path.join(T, 'sub'), { recursive: true });
  r = await post({ path: 'sub' });
  if (r.code !== 200) fail(`a directory gave ${r.code}`);
  const dirGo = calls.filter((c) => c.bin === 'xdg-open').pop();
  if (!dirGo || dirGo.args[0] !== path.join(T, 'sub')) fail(`a directory should open itself: ${JSON.stringify(dirGo && dirGo.args)}`);
  console.log('  a directory opens as itself rather than its parent');

  console.log('PASS #11 the reveal endpoint guards its path and never uses a shell');
  cleanup();
  process.exit(0);
})().catch((e) => fail(e && e.stack ? e.stack : String(e)));
