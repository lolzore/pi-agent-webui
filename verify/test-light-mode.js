/*
 * Issue #1: light mode.
 *
 * The criteria are about surfaces, so the test measures surfaces rather than
 * reading the stylesheet. Two of them are worth being strict about:
 *
 *   - "Every surface flips." A token flip is not enough if a surface hardcodes its
 *     own colours, which several did: code blocks and the inset panels set a dark
 *     background and inherited var(--text) for everything else. In light mode that
 *     is dark text on a dark block.
 *   - "Code highlighting and diff colours are readable in light mode." Readable is
 *     a number, so this computes a contrast ratio and asserts one, instead of
 *     checking that a colour changed.
 *
 * Usage: node test-light-mode.js <baseUrl> <browserPath>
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

const PORT = 9600 + (process.pid % 300);
const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-light-'));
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
    const ready = await evalJs("typeof applyAppearanceMode === 'function' && document.querySelector('#chat') ? 1 : 0");
    if (ready) break;
    await sleep(250);
  }
  if (!(await evalJs("typeof applyAppearanceMode === 'function' ? 1 : 0"))) fail('the app never became ready');

  const res = await evalJs(`(() => {
    const out = {};
    const host = transcriptHost();

    /* Build one of every surface the issue names, so each can be measured. */
    host.replaceChildren();
    const shell = makeMsgShell('assistant', 'pi');
    const row = shell.root;
    const bubble = shell.bubble;
    bubble.innerHTML = '<div class="md"><p>prose</p><pre><code>const x = 1;</code></pre><p><code class="inline">inline</code></p></div>';
    host.appendChild(row);
    const userShell = makeMsgShell('user', 'you');
    const userRow = userShell.root;
    userShell.bubble.textContent = 'a user message';
    host.appendChild(userRow);
    const sys = document.createElement('div');
    sys.className = 'msg system';
    const sb = document.createElement('div');
    sb.className = 'bubble';
    sb.textContent = 'system';
    sys.appendChild(sb);
    host.appendChild(sys);
    const diff = document.createElement('div');
    diff.className = 'diffbox';
    const dl = document.createElement('div');
    dl.className = 'dl add';
    dl.textContent = '+ added';
    diff.appendChild(dl);
    host.appendChild(diff);
    // The chrome surfaces the issue names, which hardcoded dark backgrounds and so
    // did not flip. Each is measured like the rest.
    const card = document.createElement('div');
    card.className = 'tool-card';
    card.textContent = 'a tool call';
    host.appendChild(card);
    for (const [cls, txt] of [['banner warn', 'a warning'], ['banner error', 'an error']]) {
      const b = document.createElement('div');
      b.className = cls;
      b.textContent = txt;
      host.appendChild(b);
    }
    const comp = document.createElement('div');
    comp.className = 'msg compaction';
    const cwho = document.createElement('div');
    cwho.className = 'who';
    cwho.textContent = 'compacted';
    comp.appendChild(cwho);
    host.appendChild(comp);

    /* Contrast. Computed styles are rgb()/rgba(); alpha is folded against the
     * ancestor, which for these surfaces is opaque, so a plain ratio is honest. */
    /* Two spellings turn up here. A plain token computes to rgb()/rgba(), but a
     * color-mix() computes to color(srgb r g b) with 0..1 channels - and every one of
     * these surfaces uses color-mix, so matching only rgb() measured nothing at all
     * and reported a ratio of null or a nonsense one. */
    const rgb = (s) => {
      const t = String(s || '');
      let m = t.match(/rgba?\\(([^)]+)\\)/);
      if (m) {
        const p = m[1].split(/[\\s,/]+/).filter(Boolean).map(parseFloat);
        if (p.length < 3) return null;
        return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 };
      }
      m = t.match(/color\\(srgb\\s+([^)]+)\\)/);
      if (m) {
        const p = m[1].split(/[\\s/]+/).filter(Boolean).map(parseFloat);
        if (p.length < 3) return null;
        return { r: p[0] * 255, g: p[1] * 255, b: p[2] * 255, a: p.length > 3 ? p[3] : 1 };
      }
      return null;
    };
    /* Composite a colour onto what is behind it. These backgrounds are translucent by
     * design (--ui-alpha), so "the nearest opaque ancestor" is not the same question
     * as "what does this text actually sit on". */
    const over = (c, under) => {
      const a = c.a == null ? 1 : c.a;
      if (a >= 1) return { r: c.r, g: c.g, b: c.b, a: 1 };
      return { r: c.r * a + under.r * (1 - a), g: c.g * a + under.g * (1 - a), b: c.b * a + under.b * (1 - a), a: 1 };
    };
    const lum = (c) => {
      if (!c) return null;
      const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
      return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b);
    };
    const ratio = (fg, bg) => {
      const a = lum(fg), b = lum(bg);
      if (a === null || b === null) return null;
      const hi = Math.max(a, b), lo = Math.min(a, b);
      return Math.round(((hi + 0.05) / (lo + 0.05)) * 100) / 100;
    };
    /* The background a surface really sits on: its own, or the nearest ancestor's
     * when it is transparent. */
    const effBg = (el) => {
      // Gather the layers, then composite from the deepest ancestor forwards, so a
      // translucent panel over a translucent page is measured as the eye sees it.
      const stack = [];
      let n = el;
      while (n && n !== document.documentElement) {
        const c = rgb(getComputedStyle(n).backgroundColor);
        if (c && c.a > 0) stack.push(c);
        n = n.parentElement;
      }
      let base = { r: 255, g: 255, b: 255, a: 1 };
      const body = rgb(getComputedStyle(document.body).backgroundColor);
      if (body) base = over(body, base);
      for (let i = stack.length - 1; i >= 0; i--) base = over(stack[i], base);
      return base;
    };
    const measure = (sel) => {
      const el = host.querySelector(sel);
      if (!el) return null;
      const cs = getComputedStyle(el);
      const fg = rgb(cs.color);
      const bg = effBg(el);
      return { fg: cs.color, bg: cs.backgroundColor, ratio: ratio(fg, bg) };
    };

    /* Surfaces whose background comes from a --*-bg token rather than a literal.
     * Each of these used to hardcode its own colour, which is exactly why a theme
     * flip could not reach them. */
    const OWN_SURFACES = [
      ['toolCard', '.tool-card'],
      ['goalBar', '.goal-bar'],
      ['compactionWho', '.msg.compaction .who'],
      ['bannerWarn', '.banner.warn'],
      ['bannerError', '.banner.error'],
      ['editBanner', '.edit-banner'],
    ];
    const OWN_TOKENS = ['tool-bg', 'bar-bg', 'compaction-bg', 'compaction-accent',
      'warn-bg', 'error-bg', 'edit-bg', 'code-bg', 'inset-bg'];

    const readAll = (theme) => {
      SET.appearanceMode = theme;
      applyAppearanceMode();
      applySettings();
      const actual = document.documentElement.getAttribute('data-theme');
      return {
        theme: actual,
        body: getComputedStyle(document.body).backgroundColor,
        chat: getComputedStyle(host).backgroundColor,
        bubble: measure('.msg.assistant .bubble'),
        userBubble: measure('.msg.user .bubble'),
        systemBubble: measure('.msg.system .bubble'),
        pre: measure('.md pre'),
        inline: measure('.md code.inline'),
        diffbox: measure('.diffbox'),
        diffAdd: measure('.diffbox .dl.add'),
        toolCard: measure('.tool-card'),
        bannerWarn: measure('.banner.warn'),
        bannerError: measure('.banner.error'),
        compactionWho: measure('.msg.compaction .who'),
        who: measure('.msg.assistant .who'),
        /* The surface's OWN background, with no ancestor composited in. measure()
         * above walks up until it finds something opaque, which is right for asking
         * "can this be read" and wrong for asking "did this surface get a background
         * at all" - a card whose background declaration was dropped entirely still
         * scores well, because it inherits the page it sits on. These two answers are
         * different questions and both are needed. */
        ownAlpha: Object.fromEntries(OWN_SURFACES.map(([k, sel]) => {
          const el = host.querySelector(sel);
          if (!el) return [k, null];
          const c = rgb(getComputedStyle(el).backgroundColor);
          return [k, c ? c.a : 0];
        })),
        /* ...and the tokens themselves, because a self-referential custom property
         * is invalid at computed-value time and reads back as the empty string. */
        tokens: Object.fromEntries(OWN_TOKENS.map((t) =>
          [t, getComputedStyle(document.documentElement).getPropertyValue('--' + t).trim()])),
      };
    };

    out.dark = readAll('dark');
    out.light = readAll('light');

    /* themeAccent has to survive both: it is an inline style on <html>, which beats
     * the palette, so a custom accent is still a custom accent in light mode. */
    SET.themeAccent = '#cc0066';
    applyThemeColours();
    out.accentInLight = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim();
    out.accentDimInLight = getComputedStyle(document.documentElement).getPropertyValue('--accent-dim').trim();
    SET.appearanceMode = 'dark'; applyAppearanceMode(); applySettings(); applyThemeColours();
    out.accentInDark = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim();
    SET.themeAccent = null;
    applyThemeColours();

    /* textOutline is independent of the theme. */
    SET.textOutline = false; applyThemeColours();
    out.outlineOff = !document.body.classList.contains('text-outline');
    SET.textOutline = true; applyThemeColours();
    out.outlineOn = document.body.classList.contains('text-outline');

    /* A profile with no stored setting renders dark. */
    delete SET.appearanceMode;
    applyAppearanceMode();
    out.noSettingIsDark = document.documentElement.getAttribute('data-theme') === 'dark';

    /* 'system' resolves to something real. */
    SET.appearanceMode = 'system';
    applyAppearanceMode();
    out.systemResolves = ['dark', 'light'].indexOf(document.documentElement.getAttribute('data-theme')) >= 0;

    SET.appearanceMode = 'dark'; applyAppearanceMode(); applySettings();
    host.replaceChildren();
    return out;
  })()`);

  if (!res) fail('the page returned nothing');

  const checks = [];
  const want = (label, ok, detail) => checks.push({ label, ok: ok === true, detail: detail === undefined ? '' : JSON.stringify(detail) });
  const d = res.dark, l = res.light;

  want('dark is the default with no stored setting', res.noSettingIsDark === true, res.noSettingIsDark);
  want("'system' resolves to a real theme", res.systemResolves === true, res.systemResolves);
  want('switching to light sets the theme attribute', l.theme === 'light', l.theme);
  want('switching back to dark does too', d.theme === 'dark', d.theme);
  want('the page background flips', l.body !== d.body, { dark: d.body, light: l.body });

  // Surfaces the issue names, each measured rather than assumed.
  for (const [label, key] of [['the transcript bubble', 'bubble'], ['the composer-side user bubble', 'userBubble'],
    ['a system message', 'systemBubble'], ['the message header', 'who'], ['a tool card', 'toolCard'],
    ['a warning banner', 'bannerWarn'], ['an error banner', 'bannerError'], ['a compaction header', 'compactionWho']]) {
    want(`${label} flips between themes`, l[key] && d[key] && l[key].fg !== d[key].fg, { dark: d[key] && d[key].fg, light: l[key] && l[key].fg });
    want(`${label} stays readable in light mode (contrast >= 4.5)`, l[key] && l[key].ratio >= 4.5, l[key]);
  }

  // The two criteria that are really about numbers.
  for (const [label, key] of [['a code block', 'pre'], ['inline code', 'inline'], ['the diff box', 'diffbox'], ['an added diff line', 'diffAdd']]) {
    want(`${label} is readable in light mode (contrast >= 4.5)`, l[key] && l[key].ratio >= 4.5, l[key]);
    want(`...and in dark mode`, d[key] && d[key].ratio >= 4.5, d[key]);
  }

  want('a custom accent still wins in light mode', l && res.accentInLight !== '' && /#cc0066|204, 0, 102/i.test(res.accentInLight), res.accentInLight);
  want('...and in dark mode', /#cc0066|204, 0, 102/i.test(String(res.accentInDark)), res.accentInDark);
  want('the dim accent is computed, not empty', !!res.accentDimInLight, res.accentDimInLight);
  want('textOutline still behaves', res.outlineOff === true && res.outlineOn === true, { off: res.outlineOff, on: res.outlineOn });

  /* A theme flip that only flips tokens is not a theme: the surfaces that hardcoded
   * their own colours never noticed it. These two checks are about the tokens being
   * *valid*, which is a different question from the contrast numbers above.
   *
   * A custom property that refers to itself is a cycle, so it is invalid at
   * computed-value time. That does not throw and does not warn - it silently drops
   * every declaration that used it, which means the surface ends up with no
   * background at all. Contrast measurements cannot see that, because a surface
   * with no background is measured against whatever it sits on and still reads
   * fine. So: the token must resolve, and the surface must own a background. */
  const TOKEN_LABEL = { 'tool-bg': 'a tool card', 'bar-bg': 'the goal bar', 'compaction-bg': 'a compaction header',
    'compaction-accent': 'the compaction accent', 'warn-bg': 'a warning banner', 'error-bg': 'an error banner',
    'edit-bg': 'the edit banner', 'code-bg': 'a code block', 'inset-bg': 'an inset panel' };
  for (const [themeName, snap] of [['dark', d], ['light', l]]) {
    for (const t of Object.keys(snap.tokens || {})) {
      want(`--${t} (${TOKEN_LABEL[t] || t}) resolves to a real value in ${themeName} mode, not a self-reference`,
        !!snap.tokens[t], { token: t, got: snap.tokens[t] });
    }
    for (const [k, alpha] of Object.entries(snap.ownAlpha || {})) {
      if (alpha === null) continue; // surface not in the fixture; not this check's business
      want(`${k} owns a background in ${themeName} mode rather than inheriting one`,
        alpha > 0, { surface: k, ownAlpha: alpha });
    }
  }
  // Guard the guard: if the fixture stops rendering these, the checks above quietly
  // stop checking anything.
  want('the fixture still renders every token-owned surface',
    ['toolCard', 'compactionWho', 'bannerWarn', 'bannerError'].every((k) => d.ownAlpha && d.ownAlpha[k] !== null),
    d.ownAlpha);

  let bad = 0;
  for (const c of checks) {
    if (!c.ok) bad++;
    console.log(`  ${c.ok ? 'ok  ' : 'FAIL'} ${c.label}${c.ok ? '' : '  <- ' + c.detail}`);
  }
  ws.close();
  cleanup();
  if (bad) { console.error(`\n${bad} of ${checks.length} checks failed`); process.exit(1); }
  console.log(`\nPASS #1 all ${checks.length} checks`);
  process.exit(0);
})().catch((e) => { console.error('FAIL: ' + (e && e.stack ? e.stack : String(e))); process.exit(1); });
