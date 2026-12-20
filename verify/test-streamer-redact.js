/*
 * Issue #8: streamer mode - keep the reader's own name off every surface.
 *
 * PR #31 shipped this with no test at all, which is how a redaction feature goes
 * wrong quietly: the failure mode is not a crash, it is one surface being missed
 * while the others look fine. So this walks the boundaries.
 *
 * Asserted:
 *   1. with the mode off, nothing is rewritten and no matcher is compiled;
 *   2. prose goes through renderMarkdown();
 *   3. speech/export text goes through stripMarkdown();
 *   4. tool-result text goes through messageBlock();
 *   5. an attachment reference redacts the name, the tooltip and the fallback -
 *      and does NOT redact the href, because that is what fetches the file;
 *   6. matching is a substring, so the name inside a path is caught and the rest
 *      of the path is left alone;
 *   7. it is case-insensitive, and a one-character term is ignored rather than
 *      matching inside ordinary words.
 *
 * Usage: node test-streamer-redact.js <baseUrl> <browserPath>
 */
'use strict';
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const base = process.argv[2];
const browser = process.argv[3];
const fail = (m) => { console.error('FAIL: ' + m); process.exit(1); };
if (!browser || !fs.existsSync(browser)) { console.error('no browser at ' + browser); process.exit(2); }

const PORT = 9800 + (process.pid % 150);
const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-redact-'));
const child = spawn(browser, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  '--disable-extensions', '--remote-debugging-port=' + PORT, '--user-data-dir=' + userDir,
  'about:blank',
], { stdio: ['ignore', 'ignore', 'pipe'] });
let stderr = '';
child.stderr.on('data', (c) => { stderr += c; });
const cleanup = () => {
  try { child.kill(); } catch { /* gone */ }
  try { fs.rmSync(userDir, { recursive: true, force: true }); } catch { /* gone */ }
};
process.on('exit', cleanup);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const getJson = (p) => new Promise((res, rej) => {
  http.get({ host: '127.0.0.1', port: PORT, path: p }, (r) => {
    let b = ''; r.setEncoding('utf8'); r.on('data', (c) => { b += c; });
    r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } });
  }).on('error', rej);
});

const NAME = 'jane.doe';

(async () => {
  let ver = null;
  for (let i = 0; i < 100; i++) { try { ver = await getJson('/json/version'); break; } catch { await sleep(150); } }
  if (!ver) fail('browser never came up\n' + stderr.slice(-400));

  const WS = require('./ws-min.js');
  const page = (await getJson('/json/list')).find((t) => t.type === 'page');
  const ws = new WS(page.webSocketDebuggerUrl);
  await ws.open();
  let id = 0; const pending = new Map();
  ws.onmessage = (raw) => { let m; try { m = JSON.parse(raw); } catch { return; } if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
  const send = (method, params) => new Promise((res) => { const n = ++id; pending.set(n, res); ws.send(JSON.stringify({ id: n, method, params: params || {} })); });
  const evalJs = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.result && r.result.exceptionDetails) {
      const d = r.result.exceptionDetails;
      throw new Error(`eval threw at line ${d.lineNumber} col ${d.columnNumber}: ${(d.exception || {}).description || d.text || 'unknown'}`);
    }
    return r.result && r.result.result ? r.result.result.value : undefined;
  };

  await send('Runtime.enable');
  await send('Page.enable');
  await send('Page.navigate', { url: base + '/' });
  for (let i = 0; i < 80; i++) {
    const ready = await evalJs("typeof redactText === 'function' && typeof attachmentRefNode === 'function' ? 1 : 0");
    if (ready) break;
    await sleep(250);
  }
  if (!(await evalJs("typeof redactText === 'function' ? 1 : 0"))) fail('the app never became ready');

  const res = await evalJs(`(async () => {
    const out = {};
    const NAME = ${JSON.stringify(NAME)};
    const PATH = 'C:\\\\\\\\Users\\\\\\\\' + NAME + '\\\\\\\\project\\\\\\\\notes.md';
    const setMode = (on, terms, replace) => {
      SET.streamerMode = on;
      SET.streamerTerms = terms;
      SET.streamerReplace = replace == null ? '' : replace;
      // force the matcher cache to reconsider
      redactText('');
    };

    /* 1. off means untouched */
    setMode(false, NAME, '');
    out.offPassesThrough = redactText(PATH) === PATH;
    out.offRendersPlain = renderMarkdown('hello ' + NAME).indexOf(NAME) >= 0;

    /* 2. on: prose */
    setMode(true, NAME, '');
    out.onReplaces = redactText(PATH).indexOf(NAME) < 0 && redactText(PATH).indexOf('[redacted]') >= 0;
    out.restOfPathKept = /Users/.test(redactText(PATH)) && /project/.test(redactText(PATH)) && /notes\\.md/.test(redactText(PATH));
    out.proseRedacted = renderMarkdown('hi ' + NAME).indexOf(NAME) < 0;
    out.caseInsensitive = redactText('Hello ' + NAME.toUpperCase()).indexOf(NAME.toUpperCase()) < 0;

    /* 3. speech / export */
    const spoken = stripMarkdown(renderMarkdown('hi ' + NAME));
    out.speechRedacted = spoken.indexOf(NAME) < 0;

    /* 4. tool-result text. This is the surface a home directory shows up on
     *    most - pwd, ls, a stack trace - and it arrives in several shapes, so
     *    both the block form and the bash-object form are checked. */
    out.toolBlocksRedacted = toolResultText({ content: [{ type: 'text', text: 'file by ' + NAME }] }).indexOf(NAME) < 0;
    out.toolObjectRedacted = toolResultText({ content: { output: 'C:\\\\Users\\\\' + NAME, exitCode: 0 } }).indexOf(NAME) < 0;

    /* 5. the attachment reference - the surface #11 left open */
    const ref = { kind: 'file', name: NAME + '-notes.md', path: PATH };
    const node = attachmentRefNode(ref);
    const a = node.querySelector('a');
    out.refLabelRedacted = a ? a.textContent.indexOf(NAME) < 0 : 'no anchor';
    out.refTitleRedacted = a ? a.title.indexOf(NAME) < 0 : 'no anchor';
    // the href must survive: it is what fetches the file
    out.refHrefIntact = a ? decodeURIComponent(a.getAttribute('href') || '').indexOf(PATH) >= 0 : 'no href';
    // and the same for a video's broken-media fallback
    const vref = attachmentRefNode({ kind: 'video', name: NAME + '.mp4', path: PATH });
    out.videoFallbackText = (vref.textContent || '').indexOf(NAME) < 0;

    /* 6. a configured replacement is used */
    setMode(true, NAME, 'REDACTED');
    out.customReplacement = redactText('by ' + NAME) === 'by REDACTED';

    /* 7. a one-character term is ignored, not matched inside words */
    setMode(true, 'j', '');
    out.oneCharIgnored = redactText('just a sentence').indexOf('just') >= 0;

    /* 8. session titles. The tab title is the first thing a screen share shows.
     *    Driven through the rename field so the title actually contains the term -
     *    with a name that does not, "restored" and "never redacted" look identical. */
    const nameInput = document.getElementById('session-name');
    const savedTitleValue = nameInput ? nameInput.value : null;
    if (nameInput) nameInput.value = 'session with ' + NAME;
    setMode(true, NAME, '');
    document.title = 'untouched-probe';
    updateDocumentTitle();
    out.titleRedacted = document.title.indexOf(NAME) < 0 && document.title !== 'untouched-probe';
    out.titleValue = document.title;
    setMode(false, NAME, '');
    updateDocumentTitle();
    out.titleRestoredWhenOff = document.title.indexOf(NAME) >= 0;
    out.titleOffValue = document.title;
    if (nameInput) nameInput.value = savedTitleValue;

    /* 8b. the topbar session-name field is visible too: both the explicit name
     *     from applyState() and the derived name from renderSessions() must be
     *     redacted, including the tooltip. A redacted value must not stop the
     *     next session switch from repainting the field. */
    const savedTitle = nameInput ? nameInput.title : null;
    const savedAuto = nameInput ? nameInput.dataset.autoTitle : null;
    const savedState = S.state;
    const savedSessionsList = S.sessionsList;
    const restoreTopbar = () => {
      S.state = savedState;
      S.sessionsList = savedSessionsList;
      if (nameInput) {
        nameInput.value = savedTitleValue;
        nameInput.title = savedTitle;
        if (savedAuto == null) delete nameInput.dataset.autoTitle;
        else nameInput.dataset.autoTitle = savedAuto;
      }
      updateDocumentTitle();
    };
    try {
      setMode(true, NAME, '');
      if (nameInput) { nameInput.value = ''; delete nameInput.dataset.autoTitle; }
      if (typeof applyState === 'function') {
        applyState({ sessionName: 'session with ' + NAME, sessionFile: '/tmp/topbar-apply.jsonl' });
        out.topbarApplyClean = !!nameInput && nameInput.value.indexOf(NAME) < 0
          && nameInput.value.indexOf('[redacted]') >= 0;
        out.topbarApplyTitleClean = !!nameInput && nameInput.title.indexOf(NAME) < 0;
      } else {
        out.topbarApplyClean = false;
        out.topbarApplyTitleClean = false;
      }
      if (typeof renderSessions === 'function' && nameInput) {
        nameInput.value = '';
        delete nameInput.dataset.autoTitle;
        S.state = S.state || {};
        S.state.sessionFile = '/tmp/topbar-derived.jsonl';
        renderSessions([{ path: '/tmp/topbar-derived.jsonl', fileName: 'topbar-derived.jsonl', name: 'chat with ' + NAME, size: 1, mtime: Date.now() }]);
        out.topbarRenderClean = nameInput.value.indexOf(NAME) < 0
          && nameInput.value.indexOf('[redacted]') >= 0;
        out.topbarRenderTitleClean = nameInput.title.indexOf(NAME) < 0;
        S.state.sessionFile = '/tmp/topbar-other.jsonl';
        renderSessions([{ path: '/tmp/topbar-other.jsonl', fileName: 'topbar-other.jsonl', name: 'another ' + NAME, size: 1, mtime: Date.now() }]);
        out.topbarRenderSwitches = nameInput.value.indexOf('another') >= 0
          && nameInput.value.indexOf(NAME) < 0;
      } else {
        out.topbarRenderClean = false;
        out.topbarRenderTitleClean = false;
        out.topbarRenderSwitches = false;
      }
      setMode(false, NAME, '');
      if (typeof applyState === 'function' && nameInput) {
        applyState({ sessionName: 'session with ' + NAME, sessionFile: '/tmp/topbar-off.jsonl' });
        out.topbarOffRestores = nameInput.value.indexOf(NAME) >= 0;
      } else {
        out.topbarOffRestores = false;
      }
    } finally {
      restoreTopbar();
    }

    /* 8c. More visible surfaces: terminal rows and branch-menu previews. */
    setMode(true, NAME, '');
    if (typeof terminals !== 'undefined' && typeof openTerminalsMenu === 'function') {
      const tid = 'verify-streamer-terminal';
      terminals.set(tid, {
        id: tid,
        command: 'ls /home/' + NAME + '/project',
        startedAt: Date.now(),
        session: 'session with ' + NAME,
      });
      try {
        openTerminalsMenu(true);
        const menu = document.querySelector('.menu-terminals');
        out.terminalMenuRedacted = !!menu && (menu.textContent || '').indexOf(NAME) < 0;
        out.terminalMenuText = menu ? (menu.textContent || '').slice(0, 160) : 'no menu';
      } finally {
        terminals.delete(tid);
        if (typeof closeAllMenus === 'function') closeAllMenus();
      }
    } else {
      out.terminalMenuRedacted = false;
      out.terminalMenuText = 'terminals not exposed';
    }
    if (typeof openBranchesMenu === 'function' && typeof closeAllMenus === 'function') {
      const realRpc = rpc;
      rpc = async (cmd) => {
        if (cmd && cmd.type === 'get_tree') {
          return {
            tree: [{ entry: { id: 'u1', message: { role: 'user', content: [{ type: 'text', text: 'branch about ' + NAME }] } }, children: [] }],
            leafId: 'u1',
          };
        }
        return {};
      };
      try {
        await openBranchesMenu(document.getElementById('session-name'));
        const menus = [...document.querySelectorAll('.model-menu')];
        const menu = menus[menus.length - 1];
        out.branchMenuRedacted = !!menu && (menu.textContent || '').indexOf(NAME) < 0;
        out.branchMenuText = menu ? (menu.textContent || '').slice(0, 160) : 'no menu';
      } finally {
        rpc = realRpc;
        closeAllMenus();
      }
    } else {
      out.branchMenuRedacted = false;
      out.branchMenuText = 'branches not exposed';
    }
    setMode(false, '', '');

    /* 9. the export. This is the surface that leaves the window, so a transcript
     *    cleaned on screen and then shared as a .jsonl has leaked anyway.
     *    fetch is stubbed for the duration: the point is what the scrub does to a
     *    file, not whether the bridge can serve one. */
    const SESSION_TEXT = [
      '{"type":"session","name":"session with ' + NAME + '"}',
      '{"type":"message","content":[{"type":"text","text":"path /home/' + NAME + '/notes.md"}]}',
      'a line that is not json, mentioning ' + NAME,
      '{"type":"tail"}',
    ].join('\\n');
    const realFetch = window.fetch;
    setMode(true, NAME, '');
    let scrubbed = null;
    try {
      window.fetch = async () => ({ ok: true, status: 200, text: async () => SESSION_TEXT });
      const blob = await scrubbedSessionBlob({ path: '/fake/session.jsonl' });
      scrubbed = blob ? await blob.text() : null;
    } finally {
      window.fetch = realFetch;
    }
    out.scrubReturnsBlob = !!scrubbed;
    out.scrubRemovesName = !!scrubbed && scrubbed.indexOf(NAME) < 0;
    // structure must survive: a streamer needs a file pi can still read back
    out.scrubKeepsValidJson = !!scrubbed && scrubbed.split('\\n').filter((l) => l.trim().startsWith('{')).every((l) => {
      try { JSON.parse(l); return true; } catch { return false; }
    });
    out.scrubKeepsLineCount = !!scrubbed && scrubbed.split('\\n').length === SESSION_TEXT.split('\\n').length;
    // and the keys are untouched - redacting a key gives a file that parses and
    // means something else
    out.scrubKeepsKeys = !!scrubbed && scrubbed.indexOf('"type"') >= 0 && scrubbed.indexOf('"content"') >= 0;

    /* 10. with the mode off nothing about an export changes */
    setMode(false, '', '');
    let offBlob = 'unset';
    try {
      window.fetch = async () => { throw new Error('must not fetch when the mode is off'); };
      offBlob = await scrubbedSessionBlob({ path: '/fake/session.jsonl' });
    } finally {
      window.fetch = realFetch;
    }
    out.offReturnsNull = offBlob === null;

    /* 6. The surfaces that write the DOM. toolResultText() was redacted, but it
     *    is only used to decide whether there is content - the characters that
     *    reach the screen are written by these functions, and redacting the string
     *    that measures a body does nothing for the body. Each is checked in the
     *    shape it actually arrives in, then with the mode off to prove the fix is
     *    a redaction and not a removal. */
    const host = document.getElementById('chat');
    const clean = (node) => (node ? (node.textContent || '') : '');

    setMode(true, NAME, '');

    // 6a. a tool result, in both the block form and pi's bash-object form
    const boxA = document.createElement('div');
    fillToolResultBody(boxA, { content: [{ type: 'text', text: 'listing in ' + PATH }] });
    out.resultBlocksRedacted = clean(boxA).indexOf(NAME) < 0 && /listing in/.test(clean(boxA));

    const boxB = document.createElement('div');
    fillToolResultBody(boxB, { content: { output: 'built by ' + NAME, exitCode: 0 } });
    out.resultObjectRedacted = clean(boxB).indexOf(NAME) < 0 && /built by/.test(clean(boxB));

    const boxC = document.createElement('div');
    fillToolResultBody(boxC, { some: { value: 'authored by ' + NAME } });
    out.resultJsonRedacted = clean(boxC).indexOf(NAME) < 0;

    // 6b. the bash execution row: command and output on one line
    const before = host.children.length;
    renderBashExecution({ command: 'git log --author=' + NAME, output: 'commit by ' + NAME, timestamp: Date.now() });
    const bashRow = host.children[host.children.length - 1];
    out.bashRedacted = clean(bashRow).indexOf(NAME) < 0;
    out.bashKeepsCommand = /git log/.test(clean(bashRow));
    out.bashKeepsOutput = /commit by/.test(clean(bashRow));
    while (host.children.length > before) host.removeChild(host.lastChild);

    // 6c. tool arguments and the edit diff, which is written character by character
    const card = makeToolCard('write');
    host.appendChild(card.card);
    fillToolBody(card, { path: '/Users/someone/project/a.ts', content: '// authored by ' + NAME });
    out.argsRedacted = clean(card.body).indexOf(NAME) < 0;
    out.argsKeepsContent = /authored by/.test(clean(card.body));

    const card2 = makeToolCard('edit');
    host.appendChild(card2.card);
    fillToolBody(card2, { path: '/tmp/f.ts', oldText: 'author = ' + NAME, newText: 'author = someone else' });
    out.diffRedacted = clean(card2.body).indexOf(NAME) < 0;
    out.diffKeepsBothSides = /author =/.test(clean(card2.body)) && /someone else/.test(clean(card2.body));
    card.card.remove(); card2.card.remove();

    // 6d. and with the mode off, all of it comes back - this is a redaction, not a filter
    setMode(false, NAME, '');
    const boxOff = document.createElement('div');
    fillToolResultBody(boxOff, { content: [{ type: 'text', text: 'listing in ' + PATH }] });
    out.offResultKeepsName = clean(boxOff).indexOf(NAME) >= 0;

    const before2 = host.children.length;
    renderBashExecution({ command: 'git log --author=' + NAME, output: 'commit by ' + NAME, timestamp: Date.now() });
    const bashOff = host.children[host.children.length - 1];
    out.offBashKeepsName = clean(bashOff).indexOf(NAME) >= 0;
    while (host.children.length > before2) host.removeChild(host.lastChild);

    const cardOff = makeToolCard('write');
    host.appendChild(cardOff.card);
    fillToolBody(cardOff, { path: '/Users/someone/project/a.ts', content: '// authored by ' + NAME });
    out.offArgsKeepsName = clean(cardOff.body).indexOf(NAME) >= 0;
    cardOff.card.remove();

    /* 11. automatic defaults: no manual name list required. OS identity from
     * /api/streamer-identity, home paths, IPs, phone numbers, emails, addresses,
     * coordinates, and every open menu go through the same redaction. */
    let ident = null;
    try { ident = await fetch('/api/streamer-identity', { cache: 'no-store' }).then((r) => r.json()); } catch { ident = null; }
    out.identityEndpoint = !!(ident && ident.ok);
    if (ident && ident.ok && typeof setStreamerIdentity === 'function') setStreamerIdentity(ident);
    setMode(true, '', '');
    out.autoHomePath = redactText('/home/alice/projects/secret').indexOf('alice') < 0
      && redactText('C:\\Users\\bob\\notes.txt').indexOf('bob') < 0;
    out.autoStandalone = redactText('/home/alice/x and alice again').indexOf('alice') < 0;
    out.autoIp = redactText('connect to 192.168.1.39:3000 now').indexOf('192.168.1.39') < 0;
    out.autoPhone = redactText('call +1 555 123 4567 today').indexOf('555') < 0;
    out.autoEmail = redactText('mail jane.doe@example.com').indexOf('jane.doe@example.com') < 0;
    out.autoAddress = redactText('ship to 123 Main Street, Springfield, IL 62704').indexOf('Main Street') < 0;
    out.autoCoords = redactText('at 40.712776, -74.005974').indexOf('40.712') < 0;
    out.autoDateKept = redactText('date 2026-12-17') === 'date 2026-12-17';
    if (ident && ident.username) out.autoOsUser = redactText('owner ' + ident.username).indexOf(ident.username) < 0;
    else out.autoOsUser = true;
    const anchor = document.createElement('button');
    document.body.appendChild(anchor);
    if (typeof openMenu === 'function') {
      const uname = ident && ident.username ? ident.username : '';
      const mm = openMenu(anchor, [{ label: 'host 192.168.1.39' + (uname ? ' for ' + uname : ''), hint: 'phone +1 555 123 4567' }], { title: 'menu probe' });
      const mt = mm ? (mm.textContent || '') : '';
      out.menuRedacted = !!mm && mt.indexOf('192.168.1.39') < 0 && mt.indexOf('555 123') < 0 && (!uname || mt.indexOf(uname) < 0);
      out.menuText = mm ? (mm.textContent || '').slice(0, 200) : 'null';
      if (typeof closeAllMenus === 'function') closeAllMenus();
    }
    anchor.remove();
    setMode(false, '', '');
    return out;
  })()`);

  if (!res) fail('the page returned nothing');

  const checks = [];
  const want = (label, ok, detail) => checks.push({ label, ok: ok === true, detail: detail === undefined ? '' : JSON.stringify(detail) });

  want('with the mode off, text is untouched', res.offPassesThrough);
  want('...and prose renders it normally', res.offRendersPlain);
  want('the name is replaced when the mode is on', res.onReplaces, res.onReplaces);
  want('only the name goes: the rest of the path is kept', res.restOfPathKept);
  want('prose is redacted through renderMarkdown', res.proseRedacted);
  want('matching is case-insensitive', res.caseInsensitive);
  want('speech and export text are redacted', res.speechRedacted, res.speechRedacted);
  want('tool-result text is redacted (block form)', res.toolBlocksRedacted === true, res.toolBlocksRedacted);
  want('...and in the bash-object form', res.toolObjectRedacted === true, res.toolObjectRedacted);
  want('a reference label is redacted', res.refLabelRedacted === true, res.refLabelRedacted);
  want('the reference tooltip is redacted', res.refTitleRedacted === true, res.refTitleRedacted);
  want('the reference href is NOT redacted (it fetches the file)', res.refHrefIntact === true, res.refHrefIntact);
  want('a video fallback line is redacted', res.videoFallbackText === true, res.videoFallbackText);
  want('a configured replacement is used', res.customReplacement, res.customReplacement);
  want('a one-character term is ignored rather than matching everywhere', res.oneCharIgnored);
  want('the tab title is redacted', res.titleRedacted === true, res.titleValue);
  want('...and restored when the mode is off', res.titleRestoredWhenOff === true, res.titleOffValue);
  want('an export is scrubbed, not just the view', res.scrubReturnsBlob === true && res.scrubRemovesName === true, res.scrubRemovesName);
  want('the scrubbed file is still valid JSON per line', res.scrubKeepsValidJson === true, res.scrubKeepsValidJson);
  want('and keeps its line count, so nothing is silently dropped', res.scrubKeepsLineCount === true, res.scrubKeepsLineCount);
  want('the scrub rewrites values, never keys', res.scrubKeepsKeys === true, res.scrubKeepsKeys);
  want('with the mode off the export is untouched (and fetches nothing)', res.offReturnsNull === true, res.offReturnsNull);

  // The surfaces that write the DOM, rather than the string that measures them.
  want('a tool result body is redacted, block form', res.resultBlocksRedacted === true, res.resultBlocksRedacted);
  want("...and in pi's bash-object form", res.resultObjectRedacted === true, res.resultObjectRedacted);
  want('...and when it falls through to JSON', res.resultJsonRedacted === true, res.resultJsonRedacted);
  want('the bash execution row is redacted', res.bashRedacted === true, res.bashRedacted);
  want('...while keeping the command', res.bashKeepsCommand === true, res.bashKeepsCommand);
  want('...and the output', res.bashKeepsOutput === true, res.bashKeepsOutput);
  want('tool arguments and the file path are redacted', res.argsRedacted === true, res.argsRedacted);
  want('...while the argument text itself survives', res.argsKeepsContent === true, res.argsKeepsContent);
  want('an edit diff is redacted on both sides', res.diffRedacted === true, res.diffRedacted);
  want('...while both sides of the diff survive', res.diffKeepsBothSides === true, res.diffKeepsBothSides);
  want('with the mode off, a result keeps the name', res.offResultKeepsName === true, res.offResultKeepsName);
  want('...and so does the bash row', res.offBashKeepsName === true, res.offBashKeepsName);
  want('...and so do the arguments', res.offArgsKeepsName === true, res.offArgsKeepsName);
  want('the topbar session name is redacted by applyState', res.topbarApplyClean === true, res.topbarApplyClean);
  want('...and so is its tooltip', res.topbarApplyTitleClean === true, res.topbarApplyTitleClean);
  want('...and the derived title from renderSessions', res.topbarRenderClean === true, res.topbarRenderClean);
  want('...and the derived title tooltip', res.topbarRenderTitleClean === true, res.topbarRenderTitleClean);
  want('...and a redacted topbar still repaints on a session switch', res.topbarRenderSwitches === true, res.topbarRenderSwitches);
  want('with the mode off the topbar shows the original name', res.topbarOffRestores === true, res.topbarOffRestores);
  want('the terminals menu redacts commands and session names', res.terminalMenuRedacted === true, res.terminalMenuText);
  want('the branches menu redacts message previews', res.branchMenuRedacted === true, res.branchMenuText);
  want('streamer mode gets the bridge identity automatically', res.identityEndpoint === true, res.identityEndpoint);
  want('automatic mode hides home-directory usernames even with no list', res.autoHomePath === true, res.autoHomePath);
  want('...and hides standalone mentions of that username', res.autoStandalone === true, res.autoStandalone);
  want('...and hides the OS username from the bridge', res.autoOsUser === true, res.autoOsUser);
  want('...and hides IP addresses by default', res.autoIp === true, res.autoIp);
  want('...and hides phone numbers by default', res.autoPhone === true, res.autoPhone);
  want('...and hides email addresses by default', res.autoEmail === true, res.autoEmail);
  want('...and hides street addresses by default', res.autoAddress === true, res.autoAddress);
  want('...and coordinates by default', res.autoCoords === true, res.autoCoords);
  want('ordinary ISO dates survive the default patterns', res.autoDateKept === true, res.autoDateKept);
  want('every open menu runs through streamer redaction too', res.menuRedacted === true, res.menuText);

  let bad = 0;
  for (const c of checks) {
    if (!c.ok) bad++;
    console.log(`  ${c.ok ? 'ok  ' : 'FAIL'} ${c.label}${c.ok ? '' : '  <- ' + c.detail}`);
  }
  ws.close();
  cleanup();
  if (bad) { console.error(`\n${bad} of ${checks.length} checks failed`); process.exit(1); }
  console.log(`\nPASS #8 all ${checks.length} checks`);
  process.exit(0);
})().catch((e) => { console.error('FAIL: ' + (e && e.stack ? e.stack : String(e))); process.exit(1); });
