/*
 * Issue #7: the agent's name and picture on the left, the reader's own on the
 * right.
 *
 * The transcript is a centred 860px column, not a two-column layout, so this is
 * about which edge each side hangs off and - the part that is easy to get wrong -
 * that the two sides keep their own picture and crop while sharing the size dial
 * and the animated-avatar rule.
 *
 * Asserted, in order:
 *   1. the reader's row is mirrored: name first, picture on the outer edge; the
 *      agent's is the other way round;
 *   2. the computed layout agrees - the reader's label row is packed to the end
 *      and its bubble hangs off the right edge of the column, the agent's off the
 *      left;
 *   3. each side is filled from its own slot, so an agent crop cannot move the
 *      reader's picture and vice versa;
 *   4. both sides take the same size, from the one dial;
 *   5. the animated-avatar walk covers both sides - a reader-side picture that is
 *      missing is put back by the same function that does the agent's, which is
 *      what makes the cap govern it rather than leaving it outside;
 *   6. under 760px there is still one column and the reader's bubble stays inside
 *      the window.
 *
 * Usage: node test-avatar-sides.js <baseUrl> <browserPath>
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

const PORT = 9700 + (process.pid % 200);
const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-sides-'));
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

/* Two 1x1 pictures. They only have to be different strings and decodable; the
 * assertions are about which one lands in which slot. */
const PNG_AGENT = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const PNG_USER = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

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
    if (r.result && r.result.exceptionDetails) throw new Error((r.result.exceptionDetails.exception || {}).description || 'eval threw');
    return r.result && r.result.result ? r.result.result.value : undefined;
  };

  await send('Runtime.enable');
  await send('Page.enable');
  await send('Page.navigate', { url: base + '/' });
  for (let i = 0; i < 80; i++) {
    const ready = await evalJs("typeof makeMsgShell === 'function' && typeof animateAvatarGroup === 'function' && document.querySelector('#chat') ? 1 : 0");
    if (ready) break;
    await sleep(250);
  }
  if (!(await evalJs("typeof makeMsgShell === 'function' ? 1 : 0"))) fail('the app never became ready');

  const res = await evalJs(`(async () => {
    const out = {};
    const host = transcriptHost();
    SET.avatar = ${JSON.stringify(PNG_AGENT)};
    SET.userAvatar = ${JSON.stringify(PNG_USER)};
    SET.avatarCrop = null;
    SET.userAvatarCrop = null;
    SET.avatarAnimate = 8;
    applySettings();

    /* Build one of each row in the transcript, in a known order: agent, reader,
     * agent, reader. The cap counts messages, so the order matters. */
    host.replaceChildren();
    const rows = [];
    for (const role of ['assistant', 'user', 'assistant', 'user']) {
      const { root } = makeMsgShell(role, role === 'user' ? 'you' : 'pi');
      const b = document.createElement('div');
      b.className = 'bubble';
      b.textContent = role === 'user' ? 'short' : 'a considerably longer message from the agent, long enough to span the column';
      root.appendChild(b);
      host.appendChild(root);
      rows.push(root);
    }
    const agentRow = rows[0], userRow = rows[1];
    const agentWho = agentRow.querySelector('.who'), userWho = userRow.querySelector('.who');

    /* 1. mirrored order: the reader's picture is on the outer (last) edge, the
     *    agent's on the first. */
    const order = (who) => [...who.children].map((n) => n.classList.contains('avatar-wrap') ? 'avatar' : (n.className || n.tagName.toLowerCase()));
    out.agentOrder = order(agentWho);
    out.userOrder = order(userWho);

    /* The geometry of that order, which is the claim that actually matters: the
     * agent's picture sits at the left edge of its row and the reader's at the
     * right. A computed keyword would only say the rule was applied. */
    const avBox = (who) => { const w = who.querySelector('.avatar-wrap'); return w ? w.getBoundingClientRect() : null; };
    const agentAv = avBox(agentWho), userAv = avBox(userWho);
    const agentWhoBox = agentWho.getBoundingClientRect(), userWhoBox = userWho.getBoundingClientRect();
    out.agentAvatarAtLeftEdge = !!agentAv && Math.abs(agentAv.left - agentWhoBox.left) <= 2;
    /* The reader's row is [name, picture, tools], so the picture is not flush
     * against the right edge - the (usually empty) tools span is after it. What
     * is claimed instead: the row spans the column, and the picture lands in the
     * right half of it, with only the tools between it and the edge. */
    const gapToRight = (box, rowRight) => (box ? Math.round(rowRight - box.right) : null);
    out.userWhoWidth = Math.round(userWhoBox.width);
    out.userAvatarGap = gapToRight(userAv, userWhoBox.right);
    out.userAvatarInRightHalf = !!userAv && (userAv.left + userAv.right) / 2 > (userWhoBox.left + userWhoBox.right) / 2;
    out.agentAvatarInLeftHalf = !!agentAv && (agentAv.left + agentAv.right) / 2 < (agentWhoBox.left + agentWhoBox.right) / 2;

    /* 2. computed layout. The label row packs one way or the other, and the
     *    bubble hangs off the matching edge of the column. */
    out.agentJustify = getComputedStyle(agentWho).justifyContent;
    out.userJustify = getComputedStyle(userWho).justifyContent;    const col = agentRow.getBoundingClientRect();
    const agentBubble = agentRow.querySelector('.bubble').getBoundingClientRect();
    const userBubble = userRow.querySelector('.bubble').getBoundingClientRect();
    out.column = { left: Math.round(col.left), right: Math.round(col.right), w: Math.round(col.width) };
    // within a pixel or two of the edge it hangs from
    out.agentBubbleAtLeftEdge = Math.abs(agentBubble.left - col.left) <= 2;
    out.userBubbleAtRightEdge = Math.abs(userBubble.right - col.right) <= 2;
    // a short message shrinks to its content instead of spanning the column
    out.userBubbleShrunk = userBubble.width < col.width - 2;
    // the text inside still reads left to right
    out.userTextAlign = getComputedStyle(userRow.querySelector('.bubble')).textAlign;

    /* 3. each side is filled from its own slot. The walk is what fills them. */
    animateAvatarGroup();
    const srcOf = (who) => { const m = who.querySelector('.avatar-wrap img, .avatar-wrap video'); return m ? m.getAttribute('src') : null; };
    const cropOf = (who) => { const m = who.querySelector('.avatar-wrap img, .avatar-wrap video'); return m ? (m.dataset.crop || '(none)') : null; };
    out.agentSrcIsAgents = srcOf(agentWho) === SET.avatar;
    out.userSrcIsUsers = srcOf(userWho) === SET.userAvatar;
    out.agentCrop = cropOf(agentWho);
    out.userCrop = cropOf(userWho);

    /* crop one side and check the other does not move */
    SET.userAvatarCrop = { v: 2, fit: 'cover', fx: 0.5, fy: 0.5, z: 1.4 };
    animateAvatarGroup();
    out.afterUserCrop = { agent: cropOf(agentWho), user: cropOf(userWho) };
    SET.avatarCrop = { v: 2, fit: 'cover', fx: 0.25, fy: 0.25, z: 1.1 };
    animateAvatarGroup();
    out.afterAgentCrop = { agent: cropOf(agentWho), user: cropOf(userWho) };
    SET.avatarCrop = null; SET.userAvatarCrop = null;
    animateAvatarGroup();

    /* 4. one dial, both sides.
     *
     * Set the dial before measuring rather than assuming it. The bridge serves
     * the stored profile, and a machine that has ever moved the avatar slider
     * reports its own number here - this check was written against a profile
     * that happened to still hold the default, so it failed on any machine that
     * had not, which is every machine but the one it was written on. */
    SET.avatarSize = 34; applySettings(); animateAvatarGroup();
    const sizeOf = (who) => { const w = who.querySelector('.avatar-wrap'); return w ? Math.round(w.getBoundingClientRect().width) : null; };
    out.agentSize = sizeOf(agentWho);
    out.userSize = sizeOf(userWho);
    SET.avatarSize = 60;
    applySettings();
    animateAvatarGroup();
    out.afterSizeChange = { agent: sizeOf(agentWho), user: sizeOf(userWho) };
    SET.avatarSize = 34; applySettings(); animateAvatarGroup();

    /* 5. the animated-avatar walk covers both sides: strip a reader-side picture
     *    and the same function that restores the agent's must restore it. */
    /* Guarded, because on a build without the reader-side picture there is
     * nothing to strip and a crash here would hide every other result. */
    const userAv0 = userWho.querySelector('.avatar-wrap');
    if (userAv0) userAv0.remove();
    const stripped = userWho.querySelector('.avatar-wrap') === null;
    animateAvatarGroup();
    out.strippedUser = stripped;
    out.userRestoredByWalk = srcOf(userWho) === SET.userAvatar;
    // and the agent's side, for contrast
    const agentAv0 = agentWho.querySelector('.avatar-wrap');
    if (agentAv0) agentAv0.remove();
    animateAvatarGroup();
    out.agentRestoredByWalk = srcOf(agentWho) === SET.avatar;

    /* 5b. Clearing a picture has to remove the avatars, not leave them.
     *     putAvatarIn() only ever puts something in, so once the setting was
     *     cleared there was nothing left that could take the old picture out:
     *     the reader removed their avatar and it stayed on every row until a
     *     reload, which reads as the button not working. */
    out.agentPfpActionsShown = ['btn-avatar-crop', 'btn-avatar-clear'].every((id) => { const b = document.getElementById(id); return !!b && !b.classList.contains('hidden'); });
    out.userPfpActionsShown = ['btn-user-avatar-crop', 'btn-user-avatar-clear'].every((id) => { const b = document.getElementById(id); return !!b && !b.classList.contains('hidden'); });
    SET.userAvatar = null;
    refreshAvatars();
    out.userClearedGone = !userWho.querySelector('.avatar-wrap');
    out.userClearedGoneEverywhere =
      [...document.querySelectorAll('.msg.user .who')].every((w) => !w.querySelector('.avatar-wrap'));
    out.userPfpActionsHiddenAfterClear = ['btn-user-avatar-crop', 'btn-user-avatar-clear'].every((id) => { const b = document.getElementById(id); return !!b && b.classList.contains('hidden'); });
    SET.avatar = null;
    refreshAvatars();
    out.agentClearedGone = !agentWho.querySelector('.avatar-wrap');
    out.agentPfpActionsHiddenAfterClear = ['btn-avatar-crop', 'btn-avatar-clear'].every((id) => { const b = document.getElementById(id); return !!b && b.classList.contains('hidden'); });

    /* 5c. The opposite case, because "fix" here is easy to over-apply. A picture
     *     that is not there *yet* is not the same as no picture: a video avatar
     *     has its still frame captured first, and until that lands the row must
     *     keep what it has rather than going blank on every settings change.
     *     An uncached video src is exactly that state.
     *
     *     The cap has to be driven to zero first. With any messages left to
     *     animate, the newest rows take the *live* target - which is ready by
     *     definition, because a live avatar needs no still - so the walk never
     *     reaches the not-ready branch at all and this check would pass whatever
     *     the code did. That is how the first version of it ended up vacuous. */
    /* Give the row a picture first. 5b cleared it, and a probe that starts from
     * an empty slot "proves" the slot was preserved by finding nothing in it. */
    SET.avatar = ${JSON.stringify(PNG_AGENT)};
    SET.avatarAnimate = 8;
    animateAvatarGroup();
    out.pendingProbeHasAPicture = !!agentWho.querySelector('.avatar-wrap, img, video');

    const vidSrc = '/media/pending-still-probe.mp4';
    SET.avatar = vidSrc;
    SET.avatarAnimate = 0;
    animateAvatarGroup();
    /* Asserted, not assumed: if this target came back ready, the row below would
     * be refilled and "did not clear" would be true for the wrong reason. */
    const pendTarget = avatarWant(false, true);
    out.pendingTargetIsNotReady = !!pendTarget && pendTarget.ready === false;
    out.pendingDoesNotClear = !!agentWho.querySelector('.avatar-wrap, img, video');
    SET.avatarAnimate = 8;
    animateAvatarGroup();

    // leave the page as the next section found it
    SET.avatar = ${JSON.stringify(PNG_AGENT)};
    SET.userAvatar = ${JSON.stringify(PNG_USER)};
    refreshAvatars();

    /* 5d. #7: editable user name updates live rows, and the user avatar
     * preview follows the same preview path as the agent avatar. */
    SET.avatar = ${JSON.stringify(PNG_AGENT)}; SET.userAvatar = ${JSON.stringify(PNG_USER)}; applySettings(); refreshAvatars();
    const uprev = document.getElementById('set-user-avatar-preview');
    out.userPreviewFilled = !!(uprev && uprev.querySelector('img, video'));
    SET.userName = 'Alex'; applySettings();
    const uw = userWho.querySelector('.who-text');
    out.userNameLive = !!(uw && /Alex/.test(uw.textContent || ''));
    SET.userName = 'you'; applySettings();

    /* 6. narrow screens: still one column, and the reader's bubble stays inside
     *    the window rather than being pushed off it. */
    out.narrow = null;
    return out;
  })()`);

  if (!res) fail('the page returned nothing');
  if (res.error) fail(res.error);

  const checks = [];
  const want = (label, ok, detail) => checks.push({ label, ok: !!ok, detail });

  const idx = (arr, name) => arr.indexOf(name);
  want('the agent\'s picture sits before the name', res.agentOrder && idx(res.agentOrder, 'avatar') === 0 && idx(res.agentOrder, 'avatar') < idx(res.agentOrder, 'who-text'), JSON.stringify(res.agentOrder));
  want('the reader\'s picture sits after the name (mirrored)', res.userOrder && idx(res.userOrder, 'avatar') > idx(res.userOrder, 'who-text'), JSON.stringify(res.userOrder));
  want('the agent\'s picture sits at the left edge of its row', res.agentAvatarAtLeftEdge);
  want('the agent\'s picture is on the left half of the row', res.agentAvatarInLeftHalf, `row ${res.userWhoWidth}px`);
  want('the reader\'s picture is on the right half of the row', res.userAvatarInRightHalf, `gap to edge ${res.userAvatarGap}px of a ${res.userWhoWidth}px row`);
  // Chrome serialises flex-end as flow-end, so this accepts either and relies on
  // the measurements above for the real claim.
  want('the reader\'s label row is declared end-aligned', /flex-end|flow-end/.test(String(res.userJustify)), String(res.userJustify));
  want('the agent\'s label row is not', !/flex-end|flow-end/.test(String(res.agentJustify)), String(res.agentJustify));
  want('the agent\'s bubble hangs off the left edge of the column', res.agentBubbleAtLeftEdge, JSON.stringify(res.column));
  want('the reader\'s bubble hangs off the right edge of the column', res.userBubbleAtRightEdge, JSON.stringify(res.column));
  want('a short reader message shrinks to its content', res.userBubbleShrunk, `bubble ${res.column.w}px column`);
  want('the text inside a bubble is still left-aligned', res.userTextAlign === 'left' || res.userTextAlign === 'start', String(res.userTextAlign));

  want('the agent\'s row is filled from the agent\'s picture', res.agentSrcIsAgents);
  want('the reader\'s row is filled from the reader\'s picture', res.userSrcIsUsers);
  // An unset crop is stored as the JSON string "null", not left absent.
  want('crops start unset on both sides', res.agentCrop === 'null' && res.userCrop === 'null', `${res.agentCrop} / ${res.userCrop}`);
  want('cropping the reader\'s picture leaves the agent\'s alone',
    res.afterUserCrop && res.afterUserCrop.user === JSON.stringify({ v: 2, fit: 'cover', fx: 0.5, fy: 0.5, z: 1.4 }) && res.afterUserCrop.agent === 'null',
    JSON.stringify(res.afterUserCrop));
  want('cropping the agent\'s picture leaves the reader\'s alone',
    res.afterAgentCrop && res.afterAgentCrop.agent === JSON.stringify({ v: 2, fit: 'cover', fx: 0.25, fy: 0.25, z: 1.1 }) && res.afterAgentCrop.user !== 'null' && res.afterAgentCrop.user !== res.afterAgentCrop.agent,
    JSON.stringify(res.afterAgentCrop));

  want('both sides use the one size dial', res.agentSize === res.userSize && res.agentSize === 34, `${res.agentSize} / ${res.userSize}`);
  want('the user avatar preview is filled after refresh', res.userPreviewFilled === true, res.userPreviewFilled);
  want('renaming the reader updates already-rendered user rows live', res.userNameLive === true, res.userNameLive);

  // Clearing the picture, and not over-clearing it.
  want('clearing the reader\'s picture removes their avatars', res.userClearedGone, res.userClearedGone);
  want('...on every reader row, not just the one in view', res.userClearedGoneEverywhere, res.userClearedGoneEverywhere);
  want('clearing the agent\'s picture removes its avatars', res.agentClearedGone, res.agentClearedGone);
  want('both pfp rows show crop/clear when pictures are set', res.agentPfpActionsShown && res.userPfpActionsShown, { agent: res.agentPfpActionsShown, user: res.userPfpActionsShown });
  want('clearing the reader\'s picture hides their crop/clear actions', res.userPfpActionsHiddenAfterClear === true, res.userPfpActionsHiddenAfterClear);
  want('clearing the agent\'s picture hides its crop/clear actions', res.agentPfpActionsHiddenAfterClear === true, res.agentPfpActionsHiddenAfterClear);
  want('the pending probe starts from a row that does have a picture', res.pendingProbeHasAPicture, res.pendingProbeHasAPicture);
  want('the not-yet-captured case really is reached (the target is not ready)', res.pendingTargetIsNotReady, res.pendingTargetIsNotReady);
  want('a picture whose still is still being captured is not cleared', res.pendingDoesNotClear, res.pendingDoesNotClear);
  want('changing the dial moves both sides', res.afterSizeChange && res.afterSizeChange.agent === 60 && res.afterSizeChange.user === 60, JSON.stringify(res.afterSizeChange));

  want('the animated-avatar walk restores a reader-side picture', res.strippedUser && res.userRestoredByWalk, `restored=${res.userRestoredByWalk}`);
  want('...and an agent-side picture, unchanged', res.agentRestoredByWalk);

  // 6. narrow, in a second pass at a phone width
  await send('Emulation.setDeviceMetricsOverride', { width: 375, height: 700, deviceScaleFactor: 1, mobile: true });
  await sleep(200);
  const narrow = await evalJs(`(() => {
    const host = transcriptHost();
    let row = host.querySelector('.msg.user');
    /* Build the row rather than hope for one. Setting the device metrics above
     * can make the app re-render the transcript from the session file, and this
     * bridge's session may hold no reader messages at all - so the rows the first
     * pass drew can be gone by the time this runs. The check is about the layout
     * at a phone width, not about whatever the session happened to contain, so it
     * should not depend on that. */
    if (!row) {
      const made = makeMsgShell('user', 'you');
      const b2 = document.createElement('div');
      b2.className = 'bubble';
      b2.textContent = 'a reader message at a phone width';
      made.root.appendChild(b2);
      host.appendChild(made.root);
      row = made.root;
    }
    const r = row.getBoundingClientRect();
    const b = row.querySelector('.bubble').getBoundingClientRect();
    return {
      viewport: window.innerWidth,
      rowWidth: Math.round(r.width),
      bubbleRight: Math.round(b.right),
      inside: b.right <= window.innerWidth + 1 && b.left >= -1,
      columns: [...host.querySelectorAll('.msg')].filter((m) => m.getBoundingClientRect().left > window.innerWidth + 1).length,
    };
  })()`);
  if (narrow && !narrow.error) {
    want('under 760px there is still a single column', narrow.columns === 0, JSON.stringify(narrow));
    want('under 760px the reader\'s bubble stays inside the window', narrow.inside, JSON.stringify(narrow));
  } else {
    want('under 760px the layout was measurable', false, JSON.stringify(narrow));
  }

  let bad = 0;
  for (const c of checks) {
    if (!c.ok) bad++;
    console.log(`  ${c.ok ? 'ok  ' : 'FAIL'} ${c.label}${c.ok ? '' : '  <- ' + c.detail}`);
  }
  ws.close();
  cleanup();
  if (bad) { console.error(`\n${bad} of ${checks.length} checks failed`); process.exit(1); }
  console.log(`\nPASS #7 all ${checks.length} checks`);
  process.exit(0);
})().catch((e) => { console.error('FAIL: ' + (e && e.stack ? e.stack : String(e))); process.exit(1); });
