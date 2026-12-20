/*
 * #11: the reference_file tool must not hand out a path it was not given.
 *
 * The agent is not a trusted caller - the path is whatever it decided to pass, and
 * an extension that repeats one back has just been told what to print. So this
 * checks the whole point of the guard: a path inside the working directory is
 * referenced, and anything that leaves it is not, including the forms that look
 * innocuous (`..`, an absolute path elsewhere) and a symlink that points out.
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
  if (!/workspace root|working directory/i.test(guidance) || !/outside the workspace|refused/i.test(guidance)) {
    fail('reference_file guidance does not explain workspace path resolution and containment');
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

    // 3. every way of leaving the workspace is refused
    const escapes = [
      ['../leak', 'a parent traversal'],
      ['../' + path.basename(OUTSIDE) + '/secret.txt', 'a traversal into the neighbour'],
      [SECRET, 'an absolute path outside'],
      ['sub/../../leak.txt', 'a traversal that starts inside and leaves'],
      ['leak.txt', 'a symlink that points out'],
    ];
    for (const [p, label] of escapes) {
      let link = true;
      try { fs.lstatSync(path.join(T, p)); } catch { link = false; }
      if (p === 'leak.txt' && !link) { console.log('  (skipped the symlink case: no symlink in this environment)'); continue; }
      const out = await run(p);
      if (out.details.ok) fail(`${label} was accepted: ${JSON.stringify(out.text.slice(0, 80))}`);
      // and the thing it names is not in the answer
      if (out.text.includes('secret') || out.text.includes(SECRET)) {
        fail(`${label} leaked the path it was asked about`);
      }
    }
    console.log(`  all ${escapes.length} escapes were refused, and none names the path back`);

    // 4. a directory is not a file reference
    r = await run('sub');
    if (r.details.ok) fail('a directory was accepted as a file reference');

    // 5. no path at all is not a crash
    r = await tool.execute('call-2', {});
    if ((r.content || []).length !== 1) fail('a missing path produced nothing');
    console.log('  a missing path and a directory are handled rather than throwing');
  } finally {
    process.chdir(prev);
  }

  console.log('PASS #11 the reference tool only references files inside the workspace');
  cleanup();
  process.exit(0);
})().catch((e) => fail(e && e.stack ? e.stack : String(e)));
