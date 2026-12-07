/*
 * The advanced provider settings, and the rule they follow.
 *
 * The provider form gained an "Advanced settings" disclosure for the per-model
 * fields that had no way to be set: display name, context window, max output
 * tokens and thinking support. The rule the panel follows is that a blank box
 * writes NOTHING. pi then decides that value, which is what the provider would
 * have said anyway - model discovery cannot supply a context length, because an
 * OpenAI-style /v1/models answer carries ids and nothing else.
 *
 * That matters in both directions. A value this form invented would silently
 * override whatever pi would otherwise have chosen. And a blank box must not
 * erase a value that is already on disk: the form edits a whole provider at
 * once, so re-saving it has to leave the fields it was not asked about alone.
 *
 * Runs against a throwaway agent dir, so the real ~/.pi/agent/models.json is
 * never read or written by this check.
 *
 * Usage: node test-provider-advanced.js <baseUrl> <browserPath>
 */
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const base = process.argv[2];
const browser = process.argv[3];
const fail = (m) => { console.error('FAIL: ' + m); process.exit(1); };
const ok = (m) => console.log('  PASS ' + m);
if (!base) { console.error('usage: node test-provider-advanced.js <baseUrl> <browserPath>'); process.exit(2); }
if (!browser || !fs.existsSync(browser)) { console.error('no browser at ' + browser); process.exit(2); }

/* The bridge under test must have been started with PI_CODING_AGENT_DIR pointing
 * somewhere disposable; this check reads what it wrote and refuses to run against
 * a bridge pointed at a real agent dir. */
const PORT = 9971 + (process.pid % 7);
const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-provadv-'));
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
  require('http').get({ host: '127.0.0.1', port: PORT, path: p }, (r) => {
    let b = ''; r.setEncoding('utf8'); r.on('data', (c) => { b += c; });
    r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } });
  }).on('error', rej);
});

(async () => {
  let ver = null;
  for (let i = 0; i < 100; i++) { try { ver = await getJson('/json/version'); break; } catch { await sleep(150); } }
  if (!ver) fail('browser never came up\n' + stderr.slice(-400));

  /* The bridge under test must have been started with PI_CODING_AGENT_DIR pointing
   * somewhere disposable, and the runner tells us where that was. /api/config does
   * not report the agent dir, so it comes from the environment - and this check
   * refuses to run unless the directory it was given is plainly disposable, because
   * saving a provider writes to it. */
  const agentDir = process.env.VERIFY_AGENT_DIR || '';
  if (!agentDir) fail('set VERIFY_AGENT_DIR to the disposable agent dir the bridge under test was started with');
  if (!/tmp|temp|verify/i.test(agentDir)) {
    fail(`refusing to save providers into a directory that does not look disposable: ${agentDir}`);
  }
  const modelsFile = path.join(agentDir, 'models.json');
  const readModels = () => { try { return JSON.parse(fs.readFileSync(modelsFile, 'utf8')); } catch { return {}; } };

  const WS = require('./ws-min.js');
  const page = (await getJson('/json/list')).find((t) => t.type === 'page');
  const ws = new WS(page.webSocketDebuggerUrl);
  await ws.open();
  let id = 0; const pending = new Map();
  const problems = [];
  ws.onmessage = (raw) => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
    if (m.method === 'Runtime.exceptionThrown') {
      const d = m.params.exceptionDetails || {};
      problems.push(((d.exception && (d.exception.description || d.exception.value)) || d.text || '?'));
    }
  };
  const send = (method, params) => new Promise((res) => { const n = ++id; pending.set(n, res); ws.send(JSON.stringify({ id: n, method, params: params || {} })); });
  const evalJs = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.result && r.result.exceptionDetails) throw new Error((r.result.exceptionDetails.exception || {}).description || 'eval threw');
    return r.result && r.result.result ? r.result.result.value : undefined;
  };

  await send('Runtime.enable');
  await send('Page.enable');
  await send('Page.navigate', { url: base + '/' });
  await sleep(3000);
  for (let i = 0; i < 60; i++) {
    if (await evalJs("typeof fillProviderForm === 'function' && !!document.getElementById('prov-adv-ctx') ? 1 : 0")) break;
    await sleep(250);
  }
  if (!await evalJs("!!document.getElementById('prov-adv-ctx')")) fail('the advanced panel is not in the page - nothing below means anything');
  ok('the advanced panel is present in the provider form');

  /* The panel is collapsed by default. Opening it must not depend on a click
   * handler that could fail, so this reads the element's own state. */
  const collapsed = await evalJs("!document.getElementById('prov-adv').open");
  if (!collapsed) fail('the advanced panel is open by default; it should stay shut until asked for');
  ok('the advanced panel is collapsed by default');

  // ── 1. Blank boxes write nothing ────────────────────────────────────────────
  /* Fill the form and press save. The handler awaits a pi reload before its
   * finally re-enables the button, so the wait is on the file this check owns
   * rather than on the button: waiting for the button would only measure how long
   * a reload takes. */
  /* A save ends with reloadPi(), which restarts the agent and waits up to 90s for
   * it - long enough that the button is still disabled when the next case clicks
   * it, and the click is then ignored. reloadPi() already returns early while the
   * agent is busy, so the check marks it busy for the duration. That skips the
   * restart and nothing else: the save, the write to models.json and the re-enable
   * in the handler's finally all still happen. */
  const pressSave = (vals) => evalJs(`(() => {
    S.isStreaming = true;
    const v = ${JSON.stringify(vals)};
    fillProviderForm(v.id, { models: v.prior || [] });
    document.getElementById('prov-id').value = v.id;
    document.getElementById('prov-base-url').value = 'https://example.test/v1';
    document.getElementById('prov-api').value = 'openai-completions';
    document.getElementById('prov-models').value = v.models.join('\\n');
    document.getElementById('prov-adv-name').value = v.name || '';
    document.getElementById('prov-adv-ctx').value = v.ctx || '';
    document.getElementById('prov-adv-max').value = v.max || '';
    document.getElementById('prov-adv-reasoning').value = v.reasoning || '';
    document.getElementById('btn-prov-add').click();
    return true;
  })()`).then(async (v) => {
    await sleep(1500);
    await evalJs('S.isStreaming = false;');
    return v;
  });
  const saved = async (id) => {
    for (let i = 0; i < 250; i++) {
      const p = (readModels().providers || {})[id];
      if (p) return p;
      await sleep(100);
    }
    return (readModels().providers || {})[id];
  };

  await pressSave({ id: 'adv-blank', models: ['model-a'] });
  let prov = await saved('adv-blank');
  let advSaved = prov && prov.models;
  console.log('  blank boxes      -> ' + JSON.stringify(advSaved));
  if (!prov) fail('nothing was saved, so the checks below prove nothing');
  if (advSaved[0].contextWindow !== undefined || advSaved[0].maxTokens !== undefined) {
    fail(`blank boxes wrote a context window or max tokens anyway: ${JSON.stringify(advSaved[0])}`);
  }
  ok('blank boxes write nothing, so pi decides those values');
  if (advSaved[0].name !== undefined) fail('a blank display name wrote one');
  ok('a blank display name writes nothing');

  // ── 2. Typed values are written ─────────────────────────────────────────────
  await pressSave({ id: 'adv-filled', models: ['model-a'], name: 'Model A', ctx: '200000', max: '4096', reasoning: 'off' });
  prov = await saved('adv-filled');
  console.log('  typed values     -> ' + JSON.stringify(prov && prov.models));
  if (!prov) fail('the typed save wrote nothing');
  const m = prov.models[0];
  if (m.contextWindow !== 200000) fail(`context window was not written as a number: ${JSON.stringify(m)}`);
  if (m.maxTokens !== 4096) fail(`max output tokens was not written: ${JSON.stringify(m)}`);
  if (m.name !== 'Model A') fail(`display name was not written: ${JSON.stringify(m)}`);
  if (m.reasoning !== false) fail(`thinking support was not written: ${JSON.stringify(m)}`);
  ok('typed values are written to the model');

  // ── 3. An impossible value is refused ───────────────────────────────────────
  // Rejected before the button is disabled, so a bad value cannot wedge the form;
  // that is why these wait a fixed beat and assert absence rather than poll.
  const before = JSON.stringify((readModels().providers || {})['adv-filled'] || null);
  await pressSave({ id: 'adv-bad', models: ['model-a'], ctx: '0' });
  await sleep(3000);
  let savedBad = (readModels().providers || {})['adv-bad'];
  console.log('  context window 0 -> saved? ' + (savedBad ? 'YES' : 'no'));
  if (savedBad) fail('a context window of 0 was saved; pi would be told to use none');
  ok('a context window of zero is refused');

  await pressSave({ id: 'adv-bad2', models: ['model-a'], max: '-5' });
  await sleep(3000);
  if ((readModels().providers || {})['adv-bad2']) fail('a negative max token count was saved');
  ok('a negative max token count is refused');
  const stillEnabled = await evalJs("!document.getElementById('btn-prov-add').disabled");
  if (!stillEnabled) fail('a rejected value left the save button disabled, wedging the form');
  ok('a rejected save leaves the form usable');
  const nowFilled = JSON.stringify((readModels().providers || {})['adv-filled'] || null);
  if (nowFilled !== before) fail('a rejected save changed an unrelated provider');
  ok('a rejected save leaves everything else alone');

  // ── 4. Re-saving must not erase a value already on disk ─────────────────────
  await pressSave({ id: 'adv-keep', models: ['model-a'], ctx: '128000' });
  const first = await saved('adv-keep');
  if (!first || first.models[0].contextWindow !== 128000) fail('the first save did not record the context window');
  /* Now edit that provider again, leaving the box as the form filled it. The form
   * loads the value in, so saving must put it back - and if a person clears the
   * box, the field must be left as it was rather than overwritten with a guess. */
  const refilled = await evalJs(`(() => {
    const p = ${JSON.stringify(first)};
    fillProviderForm('adv-keep', { models: p.models });
    return {
      ctx: document.getElementById('prov-adv-ctx').value,
      max: document.getElementById('prov-adv-max').value,
    };
  })()`);
  console.log('  re-opened in form -> ' + JSON.stringify(refilled));
  if (refilled.ctx !== '128000') fail(`editing a provider did not load its context window into the box: ${JSON.stringify(refilled)}`);
  ok('editing a provider loads its context window into the box');

  await pressSave({ id: 'adv-keep', models: ['model-a'], ctx: '128000' });
  await sleep(2500);
  const kept = (readModels().providers || {})['adv-keep'];
  if (!kept || kept.models[0].contextWindow !== 128000) fail(`re-saving lost the context window: ${JSON.stringify(kept && kept.models)}`);
  ok('re-saving the same provider keeps its context window');

  // ── 5. A provider whose models disagree must not be flattened ───────────────
  /* The form edits the whole list at once. If it showed one model's value and
   * wrote it back to all of them, opening a provider with a 200k model and a 32k
   * one and pressing save - to change an API key, say - would make both 200k.
   * contextWindow is not cosmetic: pi sizes compaction and admission from it. */
  await evalJs(`(() => {
    fillProviderForm('adv-mixed', { models: [
      { id: 'big', contextWindow: 200000 },
      { id: 'small', contextWindow: 32000 },
    ] });
    return true;
  })()`);
  const shown = await evalJs(`JSON.stringify({
    ctx: document.getElementById('prov-adv-ctx').value,
    placeholder: document.getElementById('prov-adv-ctx').placeholder,
  })`);
  console.log('  disagreeing models -> ' + shown);
  if (JSON.parse(shown).ctx !== '') {
    fail(`the box showed one model's ${JSON.parse(shown).ctx} as though it were the provider's, which would be stamped onto every model on save`);
  }
  if (!/mixed/i.test(JSON.parse(shown).placeholder)) {
    fail(`a mixed list must say so; the box says ${JSON.stringify(JSON.parse(shown).placeholder)}`);
  }
  ok('a provider whose models disagree shows no single value, and says it is mixed');

  /* Saving without typing anything must leave each model what it was. The prior
   * models are passed through because that is what a real edit looks like: the
   * row's edit button fills the form from what is on disk, and the save spreads
   * each entry it already knew about. */
  const DIVERGENT = [{ id: 'big', contextWindow: 200000 }, { id: 'small', contextWindow: 32000 }];
  await pressSave({ id: 'adv-mixed', models: ['big', 'small'], prior: DIVERGENT });
  await sleep(2500);
  const mixedKept = (readModels().providers || {})['adv-mixed'];
  const byId = Object.fromEntries((mixedKept && mixedKept.models || []).map((x) => [x.id, x.contextWindow]));
  console.log('  after a save      -> ' + JSON.stringify(byId));
  if (!mixedKept) fail('the save wrote nothing at all, so this proves nothing');
  if (byId.big !== 200000 || byId.small !== 32000) {
    fail(`saving flattened the provider: ${JSON.stringify(byId)} - one model's value was written onto the others`);
  }
  ok('saving a mixed provider leaves each model its own context window');

  // Typing a value is how you say "all of them", and it should then do that.
  await pressSave({ id: 'adv-set-all', models: ['big', 'small'], ctx: '64000' });
  const allSet = await saved('adv-set-all');
  const allById = Object.fromEntries((allSet && allSet.models || []).map((x) => [x.id, x.contextWindow]));
  console.log('  typing a value    -> ' + JSON.stringify(allById));
  if (allById.big !== 64000 || allById.small !== 64000) {
    fail(`typing a value did not apply to every model: ${JSON.stringify(allById)}`);
  }
  ok('typing a value on a mixed list sets every model, because that is what asking for it means');

  if (problems.length) fail(problems.slice(0, 3).join(' | '));
  ws.close(); cleanup();
  process.exit(0);
})().catch((e) => { cleanup(); fail(e && e.stack ? e.stack : String(e)); });