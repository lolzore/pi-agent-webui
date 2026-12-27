/*
 * #49: reference_file is no longer limited to the workspace.
 *
 * It accepts any regular local file the user could open themselves - paths
 * inside the working directory, parent traversals, absolute paths elsewhere on
 * the PC, symlinks and ~ paths. Directories and missing/URL-like targets are
 * still reported as non-files, and the rendered marker keeps the format the
 * WebUI turns into a clickable embed.
 *
 * It runs the shipped module rather than a copy: bridge/gui-enhancements.js is
 * imported and handed a stub `pi` that records what was registered.
 *
 * Usage: node test-gui-enhancements.js
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const MODULE = path.join(ROOT, 'bridge', 'gui-enhancements.js');
const fail = (m) => { console.error('FAIL: ' + m); cleanup(); process.exit(1); };

const T = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-gui-ext-'));
const OUTSIDE = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-gui-ext-out-'));
function cleanup() {
  try { fs.rmSync(T, { recursive: true, force: true }); } catch { /* gone */ }
  try { fs.rmSync(OUTSIDE, { recursive: true, force: true }); } catch { /* gone */ }
}
process.on('exit', cleanup);

const SECRET = path.join(OUTSIDE, 'secret.txt');
fs.writeFileSync(SECRET, 'not for the transcript');
fs.writeFileSync(path.join(T, 'notes.md'), '# notes\n');
fs.mkdirSync(path.join(T, 'sub'), { recursive: true });
fs.writeFileSync(path.join(T, 'sub', 'clip.mp4'), 'x');
// A link inside the workspace that points out of it.
try { fs.symlinkSync(SECRET, path.join(T, 'leak.txt')); } catch { /* no symlink permission */ }

(async () => {
  let tool = null;
  const stub = { registerTool(t) { tool = t; } };
  const mod = await import(MODULE);
  if (typeof mod.default !== 'function') fail('the module has no default export');
  mod.default(stub);
  if (!tool) fail('registerTool was never called - the extension registered nothing');
  if (tool.name !== 'reference_file') fail(`registered as "${tool.name}", expected "reference_file"`);

  /* The agent has to know what the tool renders, where paths are resolved, and
   * that blocked web links belong in Camoucat rather than raw fetches. */
  const guidance = [tool.description || '', tool.promptSnippet || '', ...(tool.promptGuidelines || [])].join('\n');
  if (!/inline (?:image )?preview/i.test(guidance) || !/video.*audio|audio.*video/i.test(guidance) || !/player/i.test(guidance)) {
    fail('reference_file guidance does not explain how images/video/audio render for the user');
  }
  if (!/text.*(?:preview|embed)|(?:preview|embed).*text/i.test(guidance)) {
    fail('reference_file guidance does not explain that text files render as an inline preview');
  }
  if (!/workspace root|working directory/i.test(guidance) || !/anywhere on this machine|outside the workspace|any path on the local machine/i.test(guidance)) {
    fail('reference_file guidance does not explain that any local path is accepted');
  }
  if (!/Camoucat/i.test(guidance) || !/blocked|403|Cloudflare/i.test(guidance)) {
    fail('reference_file guidance does not mention using Camoucat when direct links are blocked');
  }
  if (!Array.isArray(tool.promptGuidelines) || tool.promptGuidelines.length < 3) fail('reference_file has too little prompt guidance');
  console.log('  guidance explains user rendering, workspace paths, and Camoucat for blocked links');

  const prev = process.cwd();
  process.chdir(T);
  const run = async (p) => {
    const r = await tool.execute('call-1', { path: p });
    return { text: (r.content || []).map((c) => c.text).join('\n'), details: r.details || {} };
  };
  try {
    // 1. a file inside the workspace is referenced, in the format the WebUI reads
    let r = await run('notes.md');
    if (!r.text.startsWith('[Attached file: notes.md → ')) fail(`a normal file produced: ${JSON.stringify(r.text.slice(0, 80))}`);
    if (!r.details.ok) fail('a file inside the workspace was not accepted');
    console.log('  a path inside the working directory is referenced');

    // 2. video is typed as video, so the WebUI draws a player rather than a link
    r = await run('sub/clip.mp4');
    if (!r.text.startsWith('[Attached video: clip.mp4 → ')) fail(`a video produced: ${JSON.stringify(r.text.slice(0, 80))}`);
    console.log('  a video is typed as video');

    // 3. paths anywhere on the machine are accepted
    const anywhere = [
      ['../' + path.basename(OUTSIDE) + '/secret.txt', 'a traversal into the neighbour'],
      [SECRET, 'an absolute path outside'],
      ['sub/../../' + path.basename(OUTSIDE) + '/secret.txt', 'a traversal that starts inside and leaves'],
    ];
    for (const [p, label] of anywhere) {
      const out = await run(p);
      if (!out.details.ok || !out.text.includes(SECRET)) fail(`${label} was not accepted: ${JSON.stringify(out.text.slice(0, 120))}`);
    }
    let link = true;
    try { fs.lstatSync(path.join(T, 'leak.txt')); } catch { link = false; }
    if (link) {
      const out = await run('leak.txt');
      if (!out.details.ok) fail('a symlink to a file outside was refused: ' + JSON.stringify(out.text.slice(0, 120)));
    }
    // ~ expands to the user's home directory
    const tildeHome = process.env.HOME || process.env.USERPROFILE || '';
    if (tildeHome) {
      const homeFile = path.join(tildeHome, `.piwebui-ref-test-${process.pid}.txt`);
      try {
        fs.writeFileSync(homeFile, 'home');
        const out = await run('~/' + path.basename(homeFile));
        if (!out.details.ok || !out.text.includes(homeFile)) fail('a ~ home path was not accepted: ' + JSON.stringify(out.text.slice(0, 120)));
      } finally { try { fs.rmSync(homeFile, { force: true }); } catch { /* gone */ } }
    }
    console.log('  traversals, absolute paths outside, symlinks and ~ paths are accepted');

    // 4. a directory is not a file reference
    r = await run('sub');
    if (r.details.ok) fail('a directory was accepted as a file reference');

    // 5. no path at all / missing files are handled
    r = await tool.execute('call-2', {});
    if ((r.content || []).length !== 1) fail('a missing path produced nothing');
    const missing = await run('definitely-not-a-real-file-' + process.pid + '.txt');
    if (!missing.details.ok || missing.details.exists !== false || !/does not exist/i.test(missing.text)) {
      fail('a missing file reference was not reported as missing: ' + JSON.stringify(missing));
    }
    console.log('  a missing path, a missing file and a directory are handled rather than throwing');
  } finally {
    process.chdir(prev);
  }

  console.log('PASS #49 reference_file accepts any local file anywhere on the machine');
  cleanup();
  process.exit(0);
})().catch((e) => fail(e && e.stack ? e.stack : String(e)));
