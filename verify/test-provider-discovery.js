/*
 * Custom-provider discovery reads model metadata from the endpoint:
 * /v1/models can publish context limits, image input, reasoning support and
 * thinking-effort levels. Saving a custom provider writes those fields into models.json per model instead of asking the
 * user to tick a vision box or type context/thinking limits by hand, and a
 * later sparse /v1/models answer must not erase metadata already saved.
 *
 * Usage: node test-provider-discovery.js <browserPath>
 */
'use strict';
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const browser = process.argv[2];
const fail = (m) => { console.error('FAIL: ' + m); process.exit(1); };
if (!browser || !fs.existsSync(browser)) { console.error('no browser at ' + browser); process.exit(2); }
const ROOT = path.resolve(__dirname, '..');
const PORT = 27100 + (process.pid % 200);
const UPSTREAM = 29100 + (process.pid % 200);
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-provmeta-'));
const agentDir = path.join(scratch, 'agent');
const sessionDir = path.join(scratch, 'sessions');
for (const d of [agentDir, sessionDir, path.join(scratch, 'ws')]) fs.mkdirSync(d, { recursive: true });
fs.writeFileSync(path.join(scratch, 'webui.json'), JSON.stringify({ onboarded: true }));
const modelsFile = path.join(agentDir, 'models.json');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let upstream = null, bridge = null, browserChild = null, userDir = null;
const cleanup = () => {
  try { if (upstream) upstream.close(); } catch { /* gone */ }
  try { if (bridge) bridge.kill(); } catch { /* gone */ }
  try { if (browserChild) browserChild.kill(); } catch { /* gone */ }
  try { fs.rmSync(scratch, { recursive: true, force: true }); } catch { /* gone */ }
  if (userDir) { try { fs.rmSync(userDir, { recursive: true, force: true }); } catch { /* gone */ } }
};
process.on('exit', cleanup);
const getJson = (port, p) => new Promise((res, rej) => {
  http.get({ host: '127.0.0.1', port, path: p }, (r) => {
    let b = ''; r.setEncoding('utf8'); r.on('data', (c) => { b += c; });
    r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } });
  }).on('error', rej);
});
const postJson = (p, body) => new Promise((res, rej) => {
  const data = JSON.stringify(body || {});
  const req = http.request({ host: '127.0.0.1', port: PORT, path: p, method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } }, (r) => {
    let b = ''; r.setEncoding('utf8'); r.on('data', (c) => { b += c; });
    r.on('end', () => { try { res({ status: r.statusCode, body: JSON.parse(b) }); } catch (e) { rej(e); } });
  });
  req.on('error', rej); req.end(data);
});
const readModels = () => { try { return JSON.parse(fs.readFileSync(modelsFile, 'utf8')); } catch { return null; } };
const waitModels = async (id, pred, ms = 9000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const p = (readModels()?.providers || {})[id];
    if (p && (!pred || pred(p))) return p;
    await sleep(120);
  }
  return (readModels()?.providers || {})[id] || null;
};

(async () => {
  let sparse = false;
  upstream = http.createServer((req, res) => {
    const u = (req.url || '').split('?')[0].replace(/\/+$/, '');
    res.setHeader('Content-Type', 'application/json');
    if (u === '/v1/models' || u === '/models') {
      if (sparse) {
        res.end(JSON.stringify({ object: 'list', data: [{ id: 'vision-model' }, { id: 'sparse-model' }] }));
        return;
      }
      res.end(JSON.stringify({
        object: 'list',
        models: [
          { name: 'vision-model', model: 'vision-model', capabilities: ['completion', 'multimodal'] },
          { name: 'local-chat', model: 'local-chat', capabilities: ['completion'] },
        ],
        data: [
          {
            id: 'vision-model', name: 'Vision Model', object: 'model',
            architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] },
            meta: { n_ctx: 8192, n_ctx_train: 131072 },
            max_completion_tokens: 4096,
            chat_template_caps: { reasoning_effort_levels: ['none', 'low', 'high'] },
          },
          {
            id: 'local-chat', object: 'model',
            architecture: { input_modalities: ['text'], output_modalities: ['text'] },
            meta: { n_ctx: 4096, n_ctx_train: 65536 },
            chat_template_caps: { reasoning_effort_levels: ['low', 'medium', 'high'] },
          },
          {
            id: 'remote-model', name: 'Remote Model', object: 'model',
            context_length: 200000,
            top_provider: { context_length: 200000, max_completion_tokens: 8192 },
            architecture: { input_modalities: ['text'], output_modalities: ['text'] },
            supported_parameters: ['reasoning', 'include_reasoning', 'temperature'],
          },
          { id: 'sparse-model', object: 'model' },
        ],
      }));
      return;
    }
    res.statusCode = 404; res.end('{}');
  });
  await new Promise((res, rej) => { upstream.once('error', rej); upstream.listen(UPSTREAM, '127.0.0.1', res); });

  bridge = spawn(process.execPath, [path.join(ROOT, 'bridge', 'server.js')], {
    env: Object.assign({}, process.env, {
      PORT: String(PORT),
      PI_AGENT_DIR: agentDir, PI_CODING_AGENT_DIR: agentDir,
      PI_CODING_AGENT_SESSION_DIR: sessionDir, PI_SESSION_DIR: sessionDir,
      WORKSPACE_DIR: path.join(scratch, 'ws'),
      PI_WEBUI_SETTINGS: path.join(scratch, 'webui.json'),
      PI_WEBUI_LAST_SESSION: path.join(scratch, 'last.json'),
      PI_WEBUI_SOURCE_FILE: path.join(scratch, 'source.txt'),
      PI_COMMAND: `${process.execPath} ${path.join(ROOT, 'bridge', 'mock_agent.js')}`,
      PI_LLAMA_SCAN: 'off',
    }),
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let err = ''; bridge.stderr.on('data', (c) => { err += c; });
  let up = false;
  for (let i = 0; i < 80; i++) { try { const d = await getJson(PORT, '/api/health'); if (d && d.ok) { up = true; break; } } catch { /* wait */ } await sleep(200); }
  if (!up) fail('bridge never came up\n' + err.slice(-400));

  /* 1. Backend discovery returns rich metadata from /v1/models. */
  const full = `http://127.0.0.1:${UPSTREAM}/v1/chat/completions`;
  const probed = await postJson('/api/probe-models', { url: full, apiKey: 'sk-test', timeoutMs: 3000 });
  if (probed.status !== 200 || !Array.isArray(probed.body.models)) fail('probe-models failed: ' + JSON.stringify(probed));
  if (probed.body.url !== `http://127.0.0.1:${UPSTREAM}/v1`) fail('probe-models did not trim the endpoint: ' + JSON.stringify(probed.body.url));
  const rootProbe = await postJson('/api/probe-models', { url: `http://127.0.0.1:${UPSTREAM}`, apiKey: 'sk-test', api: 'openai-completions', timeoutMs: 3000 });
  if (rootProbe.status !== 200 || rootProbe.body.url !== `http://127.0.0.1:${UPSTREAM}/v1`) {
    fail('OpenAI-compatible discovery from a host-root URL did not resolve /v1 (pi would POST /chat/completions and get 404): ' + JSON.stringify(rootProbe.body));
  }
  const anthropicProbe = await postJson('/api/probe-models', { url: `http://127.0.0.1:${UPSTREAM}`, apiKey: 'sk-test', api: 'anthropic-messages', timeoutMs: 3000 });
  if (anthropicProbe.status !== 200 || anthropicProbe.body.url !== `http://127.0.0.1:${UPSTREAM}`) {
    fail('non-OpenAI API base URL was changed during discovery: ' + JSON.stringify(anthropicProbe.body));
  }
  const byId = Object.fromEntries(probed.body.models.map((m) => [m.id, m]));
  const vm = byId['vision-model'], lm = byId['local-chat'], rm = byId['remote-model'], sm = byId['sparse-model'];
  if (!vm || vm.contextWindow !== 8192 || vm.maxTokens !== 4096) fail('vision-model context/output missing: ' + JSON.stringify(vm));
  if (!vm.input || vm.input.join(',') !== 'text,image' || vm.reasoning !== true) fail('vision-model capabilities wrong: ' + JSON.stringify(vm));
  if (JSON.stringify(vm.thinkingLevelMap) !== JSON.stringify({ off: 'none', minimal: null, low: 'low', medium: null, high: 'high', xhigh: null, max: null })) {
    fail('vision-model thinking level map wrong: ' + JSON.stringify(vm.thinkingLevelMap));
  }
  if (!lm || lm.contextWindow !== 4096 || lm.maxTokens !== undefined) fail('local-chat context/max wrong: ' + JSON.stringify(lm));
  if (!lm.input || lm.input.join(',') !== 'text' || lm.reasoning !== true) fail('local-chat capabilities wrong: ' + JSON.stringify(lm));
  if (JSON.stringify(lm.thinkingLevelMap) !== JSON.stringify({ minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: null, max: null })) {
    fail('/v1/models thinking levels were not mapped: ' + JSON.stringify(lm.thinkingLevelMap));
  }
  if (!rm || rm.contextWindow !== 200000 || rm.maxTokens !== 8192 || rm.reasoning !== true || (rm.input || []).join(',') !== 'text' || rm.thinkingLevelMap !== undefined) {
    fail('OpenRouter-style model metadata wrong: ' + JSON.stringify(rm));
  }
  if (!sm || sm.id !== 'sparse-model' || sm.contextWindow !== undefined || sm.reasoning !== undefined || sm.input !== undefined) {
    fail('a sparse /v1/models entry invented metadata: ' + JSON.stringify(sm));
  }
  console.log('  /v1/models: context, vision, reasoning and thinking levels mapped into pi model fields');

  /* 2. Browser: discover, save, then re-save against a sparse response. */
  userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-provmeta-b-'));
  const launched = require('./ws-min.js').launchBrowser(browser, ['--headless=new', '--disable-gpu', '--no-first-run', '--disable-extensions', '--user-data-dir=' + userDir, 'about:blank']);
  browserChild = launched.child;
  let DBG = 0; try { DBG = await launched.port; } catch (e) { fail(e.message); }
  let page = null;
  for (let i = 0; i < 80; i++) { try { const l = await getJson(DBG, '/json/list'); page = l.find((t) => t.type === 'page'); if (page) break; } catch { /* wait */ } await sleep(150); }
  if (!page) fail('browser never exposed a page');
  const WS = require('./ws-min.js');
  const ws = new WS(page.webSocketDebuggerUrl); await ws.open();
  let id = 0; const pending = new Map(); const problems = [];
  ws.onmessage = (raw) => { let m; try { m = JSON.parse(raw); } catch { return; } if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; } if (m.method === 'Runtime.exceptionThrown') { const e = m.params.exceptionDetails || {}; problems.push(((e.exception && (e.exception.description || e.exception.value)) || e.text || '?')); } };
  const send = (method, params) => new Promise((res) => { const n = ++id; pending.set(n, res); ws.send(JSON.stringify({ id: n, method, params: params || {} })); });
  const evalJs = async (expr) => { const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }); if (r.result && r.result.exceptionDetails) throw new Error((r.result.exceptionDetails.exception || {}).description || 'eval threw'); return r.result && r.result.result ? r.result.result.value : undefined; };
  await send('Runtime.enable'); await send('Page.enable');
  await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/` });
  for (let i = 0; i < 120; i++) { if (await evalJs("typeof openSettings === 'function' && typeof fillProviderForm === 'function' && typeof S === 'object' ? 1 : 0")) break; await sleep(250); }
  await evalJs("document.querySelectorAll('dialog[open]').forEach((d) => { try { d.close(); } catch {} }); openSettings(); true");
  const noManual = JSON.parse(await evalJs(`JSON.stringify({
    adv: !!document.getElementById('prov-adv'),
    vision: !!document.getElementById('prov-vision'),
    ctx: !!document.getElementById('prov-adv-ctx'),
    reasoning: !!document.getElementById('prov-adv-reasoning'),
    hint: (document.getElementById('prov-models-note') || {}).textContent || '',
  })`));
  if (noManual.adv || noManual.vision || noManual.ctx || noManual.reasoning) fail('the manual capability/advanced controls are still in the provider form: ' + JSON.stringify(noManual));
  if (!/\/v1\/models/.test(noManual.hint)) fail('the provider form does not explain automatic metadata discovery: ' + JSON.stringify(noManual.hint));

  // Discover + save through the real form, starting from a host-root URL (no /v1).
  const discoverField = await evalJs(`(async () => {
    S.isStreaming = true;
    $('prov-id').value = 'disc-ui';
    $('prov-base-url').value = ${JSON.stringify(`http://127.0.0.1:${UPSTREAM}`)};
    $('prov-api').value = 'openai-completions';
    $('prov-api-key').value = 'sk-ui';
    $('prov-models').value = '';
    $('btn-prov-discover').click();
    for (let i = 0; i < 80; i++) { if ($('prov-models').value.includes('vision-model')) break; await new Promise((r) => setTimeout(r, 100)); }
    return $('prov-base-url').value;
  })()`);
  if (discoverField !== `http://127.0.0.1:${UPSTREAM}/v1`) fail('discover did not update the base URL field to the resolved /v1 base: ' + JSON.stringify(discoverField));
  await evalJs("$('btn-prov-add').click(); true");
  const savedUi = await waitModels('disc-ui', (p) => Array.isArray(p.models) && p.models.length === 4);
  if (!savedUi) fail('provider saved from the form did not appear in models.json');
  if (savedUi.baseUrl !== `http://127.0.0.1:${UPSTREAM}/v1`) fail('saved provider kept a base URL that 404s /chat/completions: ' + JSON.stringify(savedUi.baseUrl));
  const uiById = Object.fromEntries(savedUi.models.map((m) => [m.id, m]));
  if (uiById['vision-model'].contextWindow !== 8192 || uiById['vision-model'].maxTokens !== 4096 || (uiById['vision-model'].input || []).join(',') !== 'text,image' || uiById['vision-model'].reasoning !== true) {
    fail('the form did not save discovered vision-model metadata: ' + JSON.stringify(uiById['vision-model']));
  }
  if (!uiById['vision-model'].thinkingLevelMap || uiById['vision-model'].thinkingLevelMap.off !== 'none') {
    fail('the form did not save thinking levels: ' + JSON.stringify(uiById['vision-model']));
  }
  if (uiById['local-chat'].reasoning !== true || !uiById['local-chat'].thinkingLevelMap || uiById['local-chat'].thinkingLevelMap.medium !== 'medium') {
    fail('the form did not save /v1/models thinking metadata: ' + JSON.stringify(uiById['local-chat']));
  }
  if (uiById['remote-model'].contextWindow !== 200000 || uiById['remote-model'].reasoning !== true || uiById['remote-model'].thinkingLevelMap !== undefined) {
    fail('the form did not save OpenRouter-style metadata: ' + JSON.stringify(uiById['remote-model']));
  }
  if (uiById['sparse-model'].contextWindow !== undefined || uiById['sparse-model'].reasoning !== undefined || uiById['sparse-model'].input !== undefined) {
    fail('the form invented metadata for a sparse model: ' + JSON.stringify(uiById['sparse-model']));
  }
  console.log('  form: discover + save wrote every model\'s context, vision input and thinking capabilities');

  // Typed ids are enriched on save too.
  await evalJs(`(async () => {
    S.isStreaming = true;
    $('prov-id').value = 'typed-ui';
    $('prov-base-url').value = ${JSON.stringify(`http://127.0.0.1:${UPSTREAM}/v1`)};
    $('prov-api').value = 'openai-completions';
    $('prov-api-key').value = 'sk-typed';
    $('prov-models').value = 'vision-model';
    $('btn-prov-add').click();
    return true;
  })()`);
  const savedTyped = await waitModels('typed-ui', (p) => p.apiKey === 'sk-typed');
  if (!savedTyped || !savedTyped.models || savedTyped.models[0].contextWindow !== 8192 || savedTyped.models[0].reasoning !== true) {
    fail('saving a typed model id did not fetch its capabilities: ' + JSON.stringify(savedTyped));
  }
  console.log('  typed model ids are enriched from /v1/models on save');

  // Re-saving after the server turns sparse must keep the metadata already saved.
  sparse = true;
  await evalJs(`(async () => {
    const row = [...$('pi-providers-list').querySelectorAll('.prov-row')].find((r) => (r.querySelector('.prov-id') || {}).textContent === 'typed-ui');
    if (!row) return false;
    [...row.querySelectorAll('button')].find((b) => b.textContent.trim() === 'edit').click();
    await new Promise((r) => setTimeout(r, 100));
    $('prov-api-key').value = 'sk-typed-updated';
    S.isStreaming = true;
    $('btn-prov-add').click();
    return true;
  })()`);
  const kept = await waitModels('typed-ui', (p) => p.apiKey === 'sk-typed-updated');
  if (!kept || !kept.models || !kept.models[0]) fail('re-saving typed-ui failed');
  const k = kept.models[0];
  if (k.contextWindow !== 8192 || k.reasoning !== true || (k.input || []).join(',') !== 'text,image' || !k.thinkingLevelMap || k.name !== 'Vision Model') {
    fail('re-saving against a sparse /v1/models answer erased saved metadata: ' + JSON.stringify(k));
  }
  console.log('  a sparse re-save keeps previously discovered metadata');

  if (problems.length) fail('page reported errors:\n' + problems.join('\n'));
  console.log('  PASS custom provider capabilities and context come from /v1/models');
  ws.close(); cleanup(); process.exit(0);
})().catch((e) => { cleanup(); fail(e && e.stack ? e.stack : String(e)); });
