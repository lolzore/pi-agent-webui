/*
 * The pi-provider / llama.cpp block: the model and auth helpers pi's own
 * settings and auth files need, and the llama.cpp probe - URL candidates,
 * fetchLlamaModels, the LAN sweep and the models cache. Split out of
 * server.js (issue #54, phase 11); the llama code the phase is named for is
 * the probe/candidate/cache half of this file.
 */
export default function llamaSupport(deps?: any) {
  const {
    PI_AGENT_DIR,
    PI_AUTH_FILE,
    PI_MODELS_FILE,
    PI_SETTINGS_FILE,
    WORKSPACE_DIR,
    fs,
    os,
    path,
    readJsonSafe,
  } = deps;

/*
 * llama.cpp server URL candidates, in the same resolution order as the
 * pi-llama-cpp extension: project .pi/settings.json → $LLAMA_SERVER_URL →
 * global settings.json → auth.json (built-in provider) → default.
 */
/* The addresses worth asking right away: what is configured, the loopback, and
 * this machine's own LAN addresses (a server bound to 0.0.0.0 answers on both). */
function llamaServerCandidates() {
  const urls: any[] = [];
  const project = readJsonSafe(path.join(WORKSPACE_DIR, '.pi', 'settings.json'));
  if (project) urls.push(...llamaConfiguredUrls(project));
  if (process.env.LLAMA_SERVER_URL) urls.push(process.env.LLAMA_SERVER_URL);
  const global = readJsonSafe(PI_SETTINGS_FILE);
  if (global) urls.push(...llamaConfiguredUrls(global));
  const auth = readJsonSafe(PI_AUTH_FILE);
  if (auth && auth['llama.cpp'] && auth['llama.cpp'].env && auth['llama.cpp'].env.LLAMA_BASE_URL) {
    urls.push(auth['llama.cpp'].env.LLAMA_BASE_URL);
  }
  // This machine's own instances: a handful of common llama.cpp ports is cheap to
  // probe (a few addresses) and finds a second instance running locally beside the
  // one pi is already pointed at, even on a non-default port. The LAN sweep stays
  // on 8080/8081 - scanning a /24 on five ports would take minutes.
  for (const port of LOCAL_LLAMA_PORTS) {
    urls.push(`http://127.0.0.1:${port}`);
    urls.push(`http://localhost:${port}`);
  }
  for (const ip of localIPv4s(false)) {
    for (const port of LOCAL_LLAMA_PORTS) urls.push(`http://${ip}:${port}`);
  }
  const out: any[] = [];
  for (const raw of urls) {
    for (const u of String(raw).split(';').map((s?: any) => s.trim().replace(/\/+$/, ''))) {
      if (u && !out.includes(u)) out.push(u);
    }
  }
  return out;
}

/* The pi thinking levels, in order, and the words an endpoint may use for
 * each. A model's thinkingLevelMap maps pi's level names to the provider's
 * reasoning_effort values; null hides a level pi cannot request. */
const PI_THINKING_LEVELS: any[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const THINKING_ALIASES: Record<string, string[]> = {
  off: ['off', 'none', 'disabled', 'disable', 'no', '0', 'false'],
  minimal: ['minimal', 'min', 'minimum'],
  low: ['low'],
  medium: ['medium', 'med', 'mid'],
  high: ['high'],
  xhigh: ['xhigh', 'x-high', 'extra-high', 'extra_high', 'very-high'],
  max: ['max', 'maximum', 'highest'],
};
const VISION_TOKENS: any[] = ['image', 'images', 'vision', 'visual', 'multimodal', 'image_input', 'image-input', 'supports_vision', 'supports_images'];

function positiveInt(v?: any) : number | null {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return Math.floor(v);
  if (typeof v === 'string' && /^\s*\d+(?:\.\d+)?\s*$/.test(v)) {
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) return Math.floor(n);
  }
  return null;
}

function firstPositive(vals: any[]) : number | undefined {
  for (const v of vals) {
    const n = positiveInt(v);
    if (n !== null) return n;
  }
  return undefined;
}

/* Context limits reported by different OpenAI-compatible servers are caps on
 * the same thing; when more than one is present (llama.cpp reports both the
 * trained n_ctx_train and the running slot n_ctx) the smallest is the real
 * working window. */
function minPositive(vals: any[]) : number | undefined {
  let best: number | undefined;
  for (const v of vals) {
    const n = positiveInt(v);
    if (n !== null && (best === undefined || n < best)) best = n;
  }
  return best;
}

function collectCapabilities(v: any, yes: Set<string>, no: Set<string>, depth = 0) : void {
  if (v == null || depth > 5) return;
  if (typeof v === 'string') {
    const t = v.trim().toLowerCase();
    if (t) yes.add(t);
    return;
  }
  if (Array.isArray(v)) {
    for (const x of v) {
      if (typeof x === 'string') {
        const t = x.trim().toLowerCase();
        if (t) yes.add(t);
      } else if (x && typeof x === 'object') {
        const name = x.name || x.id || x.type || x.capability;
        if (typeof name === 'string' && name.trim()) yes.add(name.trim().toLowerCase());
        else collectCapabilities(x, yes, no, depth + 1);
      }
    }
    return;
  }
  if (typeof v !== 'object') return;
  for (const [rawKey, val] of Object.entries(v)) {
    const key = rawKey.toLowerCase();
    if (val === true) yes.add(key);
    else if (val === false) no.add(key);
    else if (typeof val === 'number') { if (val > 0) yes.add(key); }
    else if (typeof val === 'string') {
      const lv = val.trim().toLowerCase();
      if (/^(true|yes|on|enabled|supported|available)$/.test(lv)) yes.add(key);
      else if (/^(false|no|off|disabled|unsupported|unavailable|none)$/.test(lv)) no.add(key);
      else if (['type', 'name', 'id', 'kind'].includes(key) && lv) yes.add(lv);
      else if (VISION_TOKENS.includes(key) && lv && !/^(0|false|no)$/.test(lv)) yes.add(key);
    } else if (val && typeof val === 'object') {
      // e.g. capabilities: { vision: { supported: true } } or { reasoning: { levels: [...] } }
      collectCapabilities(val, yes, no, depth + 1);
      if (Array.isArray(val) && val.length) yes.add(key);
    }
  }
}

function parseLevelTokens(v: any, depth = 0) : string[] {
  if (v == null || depth > 4) return [];
  if (typeof v === 'number') return [String(v)];
  if (typeof v === 'string') {
    const parts = v.split(/[,;|]/).map((s?: any) => s.trim()).filter(Boolean);
    return parts.length ? parts : [];
  }
  if (Array.isArray(v)) {
    const out: string[] = [];
    for (const x of v) {
      if (typeof x === 'string') {
        const t = x.trim();
        if (t && !out.includes(t)) out.push(t);
      } else if (typeof x === 'number') {
        const t = String(x);
        if (!out.includes(t)) out.push(t);
      } else if (x && typeof x === 'object') {
        let picked = '';
        for (const key of ['value', 'id', 'name', 'level', 'effort', 'label']) {
          if (typeof x[key] === 'string' || typeof x[key] === 'number') { picked = String(x[key]).trim(); break; }
        }
        if (picked && !out.includes(picked)) out.push(picked);
      }
    }
    return out;
  }
  if (typeof v === 'object') {
    for (const key of ['levels', 'values', 'options', 'allowed', 'enum', 'choices', 'supported', 'efforts']) {
      if (v[key] !== undefined) {
        const got = parseLevelTokens(v[key], depth + 1);
        if (got.length) return got;
      }
    }
    // A map like { low: true, high: true } or { low: 'low', high: 'high' }
    const out: string[] = [];
    for (const [k, val] of Object.entries(v)) {
      if (val === true || val === 1 || (typeof val === 'string' && /^(true|yes|on|enabled|supported)$/i.test(val))) {
        if (!out.includes(k)) out.push(k);
      }
    }
    return out;
  }
  return [];
}

/* Look for a reasoning-effort / thinking-level list anywhere in the model
 * object (top level, capabilities, chat_template_caps, meta...). */
function findThinkingLevels(root: any) : string[] {
  const seen = new Set<any>();
  const levelKey = /^(reasoning_effort_levels|reasoning_effort|reasoning_efforts|reasoning_levels|thinking_levels|thinking_level|thinking_efforts|thinking_effort|effort_levels|supported_reasoning_levels|supported_thinking_levels|reasoning_effort_options|thinking_effort_options|thinking_levels_supported)$/i;
  const walk = (v: any, depth: number) : string[] => {
    if (!v || typeof v !== 'object' || depth > 5 || seen.has(v)) return [];
    seen.add(v);
    if (Array.isArray(v)) {
      for (const x of v) {
        if (x && typeof x === 'object') { const got = walk(x, depth + 1); if (got.length) return got; }
      }
      return [];
    }
    for (const [k, val] of Object.entries(v)) {
      if (levelKey.test(k)) {
        const got = parseLevelTokens(val);
        if (got.length) return got;
      }
    }
    for (const val of Object.values(v)) {
      if (val && typeof val === 'object') {
        const got = walk(val, depth + 1);
        if (got.length) return got;
      }
    }
    return [];
  };
  return walk(root, 0);
}

function thinkingLevelMapFor(tokens: string[]) : Record<string, any> | undefined {
  const mapped: Record<string, any> = {};
  let found = false;
  for (const raw of tokens || []) {
    const token = String(raw == null ? '' : raw).trim();
    if (!token) continue;
    const low = token.toLowerCase();
    if (['default', 'auto', 'enabled', 'true', 'false', 'string', 'number', 'boolean'].includes(low)) continue;
    const piLevel = PI_THINKING_LEVELS.find((lvl?: any) => THINKING_ALIASES[lvl].includes(low));
    if (!piLevel) continue;
    if (mapped[piLevel] === undefined) { mapped[piLevel] = low; found = true; }
  }
  if (!found) return undefined;
  const out: Record<string, any> = {};
  for (const lvl of PI_THINKING_LEVELS) {
    if (mapped[lvl] !== undefined) out[lvl] = mapped[lvl];
    else if (lvl === 'off') continue; // omitting the key lets pi turn thinking off via its default
    else out[lvl] = null;
  }
  return out;
}

/* Turn one model description from /v1/models into the per-model fields pi uses
 * in models.json. Servers differ in how much they publish: llama.cpp sends
 * architecture.input_modalities, meta.n_ctx/n_ctx_train and capabilities,
 * OpenRouter-style servers send context_length/top_provider/input_modalities,
 * and plain OpenAI-style endpoints send just an id. Only fields that were
 * actually present are set, so a sparse answer never overwrites values pi
 * already knows or defaults and never invents a capability. */
function parseModelEntry(m: any, extra?: any) : any {
  if (!m || typeof m !== 'object') return null;
  const id = typeof m.id === 'string' ? m.id
    : (typeof m.model === 'string' ? m.model : (typeof m.name === 'string' ? m.name : ''));
  if (!id) return null;
  const out: any = { id };
  const display = [m.name, m.display_name, m.displayName, m.title].find((x?: any) => typeof x === 'string' && x.trim());
  if (display) out.name = display.trim();

  const meta = (m.meta && typeof m.meta === 'object') ? m.meta : {};
  const arch = (m.architecture && typeof m.architecture === 'object') ? m.architecture : {};
  const top = (m.top_provider && typeof m.top_provider === 'object') ? m.top_provider : {};
  const limits = (m.limits && typeof m.limits === 'object') ? m.limits : {};
  const capObj = (m.capabilities && typeof m.capabilities === 'object') ? m.capabilities : {};
  const props = (extra && typeof extra === 'object') ? extra : null;
  const propsGen = props && props.default_generation_settings && typeof props.default_generation_settings === 'object' ? props.default_generation_settings : {};
  const propsMod = props && props.modalities && typeof props.modalities === 'object' ? props.modalities : null;

  const ctx = minPositive([
    m.context_length, m.contextLength, m.context_window, m.contextWindow, m.context_limit,
    m.max_context_length, m.max_context_tokens, m.max_model_len, m.max_input_tokens, m.input_token_limit,
    m.n_ctx, meta.n_ctx, meta.n_ctx_train, meta.context_length, meta.max_context_length,
    top.context_length, top.max_context_length, limits.context, limits.context_window,
    arch.context_length, capObj.context_length,
    props && props.default_generation_settings ? propsGen.n_ctx : undefined,
    props && props.n_ctx, props && props.context_length,
  ]);
  if (ctx !== undefined) out.contextWindow = ctx;

  const max = firstPositive([
    m.max_output_tokens, m.max_output_length, m.max_completion_tokens, m.maxTokens, m.max_generated_tokens,
    m.max_tokens, top.max_completion_tokens, top.max_output_tokens, limits.max_output_tokens, limits.max_tokens,
    meta.max_output_tokens, meta.max_completion_tokens,
    props && propsGen.n_predict && Number(propsGen.n_predict) > 0 ? propsGen.n_predict : undefined,
  ]);
  if (max !== undefined) out.maxTokens = max;

  const yesCaps = new Set<string>();
  const noCaps = new Set<string>();
  if (m.capabilities !== undefined) collectCapabilities(m.capabilities, yesCaps, noCaps);
  if (arch.capabilities !== undefined) collectCapabilities(arch.capabilities, yesCaps, noCaps);
  if (meta.capabilities !== undefined) collectCapabilities(meta.capabilities, yesCaps, noCaps);
  if (Array.isArray(m.supported_parameters)) collectCapabilities(m.supported_parameters, yesCaps, noCaps);
  if (m.supported_parameters && !Array.isArray(m.supported_parameters)) collectCapabilities(m.supported_parameters, yesCaps, noCaps);
  if (props && props.capabilities !== undefined) collectCapabilities(props.capabilities, yesCaps, noCaps);

  // Vision / image input.
  let vision: boolean | undefined;
  const inputLists: any[] = [arch.input_modalities, m.input_modalities, m.input, m.modalities && m.modalities.input, arch.input];
  let sawInputList = false;
  for (const list of inputLists) {
    if (Array.isArray(list)) {
      sawInputList = true;
      const tokens = listStrings(list);
      if (tokens.some((t?: any) => VISION_TOKENS.includes(t.toLowerCase()))) vision = true;
      else if (!vision) vision = false;
    }
  }
  for (const key of ['vision', 'supports_vision', 'supports_images', 'image_input', 'imageInput', 'supports_image_input']) {
    if (typeof m[key] === 'boolean') vision = m[key];
  }
  if (typeof arch.modality === 'string' && /image|vision|multimodal/i.test(arch.modality)) vision = true;
  if (propsMod) {
    if (typeof propsMod.vision === 'boolean') vision = propsMod.vision;
    if (typeof propsMod.image === 'boolean') vision = propsMod.image;
  }
  if (vision === undefined) {
    for (const token of yesCaps) {
      if (VISION_TOKENS.includes(token) || /(^|_)vision$|^multimodal$|image[_-]?input/.test(token)) { vision = true; break; }
    }
  }
  if (vision === undefined && m.capabilities && Array.isArray(m.capabilities)) {
    const capTokens = listStrings(m.capabilities).map((x?: any) => x.toLowerCase());
    if (capTokens.length && capTokens.includes('completion')) vision = false;
    else if (capTokens.some((x?: any) => x === 'text' || x === 'chat')) vision = false;
  }
  for (const token of noCaps) {
    if (VISION_TOKENS.includes(token) || /vision|image|multimodal/.test(token)) vision = false;
  }
  if ((vision === true || sawInputList) && vision !== undefined) out.input = vision ? ['text', 'image'] : ['text'];
  else if (vision !== undefined) out.input = vision ? ['text', 'image'] : ['text'];

  // Thinking / reasoning support and offered effort levels.
  let reasoning: boolean | undefined;
  for (const key of ['reasoning', 'supports_reasoning', 'supports_thinking', 'thinking', 'thinking_enabled', 'reasoning_supported']) {
    const v = m[key];
    if (typeof v === 'boolean') reasoning = v;
    else if (typeof v === 'string') {
      if (/^(true|yes|on|enabled|supported)$/i.test(v)) reasoning = true;
      else if (/^(false|no|off|disabled|unsupported|none)$/i.test(v)) reasoning = false;
    } else if (v && typeof v === 'object') {
      if (typeof v.enabled === 'boolean') reasoning = v.enabled;
      else if (typeof v.supported === 'boolean') reasoning = v.supported;
      else if (!Array.isArray(v)) reasoning = true;
    }
  }
  if (Array.isArray(m.supported_parameters)) {
    const sp = m.supported_parameters.map((x?: any) => String(x).toLowerCase());
    if (sp.some((x?: any) => x === 'reasoning' || x === 'include_reasoning' || x === 'reasoning_effort' || x === 'thinking')) reasoning = true;
  }
  for (const token of yesCaps) {
    if (/reasoning|thinking|thinking_effort|reasoning_effort|include_reasoning/.test(token)) { reasoning = true; break; }
  }
  for (const token of noCaps) {
    if (/^(reasoning|thinking)$/.test(token)) reasoning = false;
  }
  const rawLevels = findThinkingLevels(m);
  const levels = rawLevels.length ? rawLevels : (props ? findThinkingLevels(props) : []);
  const levelMap = thinkingLevelMapFor(levels);
  if (levels.length) reasoning = true;
  if (typeof reasoning === 'boolean') out.reasoning = reasoning;
  if (levelMap && reasoning !== false) out.thinkingLevelMap = levelMap;
  return out;
}

function listStrings(v: any) : string[] {
  const out: string[] = [];
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) for (const x of v) {
    if (typeof x === 'string') out.push(x);
    else if (x && typeof x === 'object' && typeof x.name === 'string') out.push(x.name);
  }
  return out;
}

function parseModelResponse(d: any) : any[] | null {
  if (!d || typeof d !== 'object') return null;
  const data = Array.isArray(d) ? d : (Array.isArray(d.data) ? d.data : null);
  const models = !Array.isArray(d) && Array.isArray(d.models) ? d.models : null;
  if (!data && !models) return null;
  let arr: any[] = data || [];
  if (data && models && models.length) {
    /* llama.cpp's GET /v1/models returns both `data` (id/architecture/meta) and
     * `models` (Ollama-compatible entries carrying `capabilities`). Merge them
     * by model name so capability flags are not lost while keeping `data`'s
     * context and architecture fields authoritative. */
    const byName = new Map<string, any>();
    for (const m of models) {
      if (!m || typeof m !== 'object') continue;
      for (const key of [m.id, m.model, m.name]) if (typeof key === 'string' && key) byName.set(key, m);
    }
    arr = data.map((m: any) => {
      if (!m || typeof m !== 'object') return m;
      const extra = [m.id, m.model, m.name].map((key: any) => byName.get(key)).find(Boolean);
      return extra ? { ...extra, ...m, capabilities: m.capabilities !== undefined ? m.capabilities : extra.capabilities } : m;
    });
  } else if (!data && models) {
    arr = models.map((m: any) => (m && typeof m === 'object' ? { ...m, id: m.id || m.model || m.name } : m));
  }
  const out: any[] = [];
  const seen = new Set<string>();
  for (const m of arr) {
    const entry = parseModelEntry(m);
    if (!entry || seen.has(entry.id)) continue;
    seen.add(entry.id);
    out.push(entry);
  }
  return out;
}

/* Merge llama.cpp's /props metadata (the loaded model's runtime n_ctx,
 * modalities.vision and chat_template_caps.reasoning_effort_levels) into the
 * /v1/models answer when the model endpoint did not carry it itself. */
function applyPropsMetadata(model: any, props: any) : any {
  if (!props || typeof props !== 'object') return model;
  const out = { ...model };
  const gen = props.default_generation_settings && typeof props.default_generation_settings === 'object'
    ? props.default_generation_settings : {};
  if (out.contextWindow === undefined) {
    const ctx = minPositive([gen.n_ctx, props.n_ctx]);
    if (ctx !== undefined) out.contextWindow = ctx;
  }
  const mod = props.modalities && typeof props.modalities === 'object' ? props.modalities : null;
  const vision = mod && (typeof mod.vision === 'boolean' ? mod.vision : (typeof mod.image === 'boolean' ? mod.image : undefined));
  if (out.input === undefined && vision !== undefined) out.input = vision ? ['text', 'image'] : ['text'];
  const levels = findThinkingLevels(props);
  const map = thinkingLevelMapFor(levels);
  if (out.reasoning === undefined && (levels.length || vision !== undefined)) {
    if (levels.length) out.reasoning = true;
  }
  if (levels.length) {
    if (out.reasoning === undefined) out.reasoning = true;
    if (!out.thinkingLevelMap && map) out.thinkingLevelMap = map;
  }
  return out;
}

async function fetchLlamaModels(url?: any, timeoutMs: any = 1200, headers?: any) : Promise<any> {
  const timeout = Math.max(150, Number(timeoutMs) || 1200);
  const base = String(url || '').replace(/\/+$/, '');
  // A custom-provider base URL usually already ends in /v1; a llama.cpp probe
  // URL is the host root. Try the right model path first either way, and keep
  // the other spelling as a fallback for unusual mounts.
  const endpoints = /\/v1$/i.test(base)
    ? [base + '/models', base + '/v1/models']
    : [base + '/v1/models', base + '/models'];
  try {
    for (const endpoint of endpoints) {
      const res: any = await fetch(endpoint, { headers, signal: AbortSignal.timeout(timeout) });
      if (!res.ok) continue;
      try {
        const models = parseModelResponse(await res.json());
        if (models) return models;
      } catch { /* not JSON; try the next path */ }
    }
    return null;
  } catch {
    return null; // unreachable host
  }
}

/* Discovery for the custom-provider form: fetch /v1/models (with the same
 * /models fallback) and, for llama.cpp servers, also read /props to get the
 * chat template's reasoning effort levels and the live context/vision fields
 * when /v1/models did not include them. Non-llama endpoints simply ignore the
 * failed /props request. */
async function probeProviderModels(url?: any, timeoutMs: any = 8000, headers?: any) : Promise<any> {
  const base = String(url || '').replace(/\/+$/, '');
  const timeout = Math.max(150, Number(timeoutMs) || 8000);
  const models: any = await fetchLlamaModels(base, timeout, headers);
  if (!models) return null;
  if (!models.length) return models;
  let props: any = null;
  const propsUrls: string[] = [];
  try {
    const u = new URL(base);
    const root = new URL(u.toString());
    root.pathname = (u.pathname.replace(/\/+$/, '').replace(/\/v1$/i, '') || '') + '/props';
    root.search = '';
    propsUrls.push(root.toString());
  } catch { /* fall through */ }
  if (!propsUrls.includes(base + '/props')) propsUrls.push(base + '/props');
  for (const propsUrl of propsUrls) {
    try {
      const res: any = await fetch(propsUrl, { headers, signal: AbortSignal.timeout(Math.min(timeout, 2000)) });
      if (res.ok) { props = await res.json(); break; }
    } catch { /* not a llama.cpp server, or /props disabled */ }
  }
  if (!props || typeof props !== 'object') return models;
  const alias = [props.model_alias, props.model_path].find((x?: any) => typeof x === 'string' && x.trim());
  const aliasBase = alias ? alias.split(/[\\/]/).pop() : '';
  const applies = (m: any) => models.length === 1 || !alias
    || m.id === alias || m.id === aliasBase || m.name === alias || m.name === aliasBase;
  return models.map((m: any) => (applies(m) ? applyPropsMetadata(m, props) : m));
}

/* One llama.cpp host is usually reachable at several of its own addresses at
 * once (loopback, its LAN IP, a configured name, a virtual adapter). Each one
 * answered /v1/models, so the UI listed the same server - and its models - once
 * per address. Ask the server who it is: llama.cpp reports the model file it
 * loaded, which is the same answer from every address. Servers that do not
 * report it fall back to their model list.
 *
 * Only addresses on *this* machine are merged, though. Two instances on different
 * machines very often load the same file (the same download path, the same name),
 * and merging those hid one of them completely - the local one disappeared when a
 * LAN one was already configured. A remote address therefore always keeps its own
 * entry. */
function isLocalLlamaAddress(url?: any) {
  try {
    const host = new URL(url).hostname.replace(/^\[|\]$/g, '');
    if (/^(localhost|127\.0\.0\.1|::1)$/i.test(host)) return true;
    return localIPv4s(false).includes(host);
  } catch { return false; }
}

const LOCAL_LLAMA_PORTS: any[] = [8080, 8081, 8090, 8000, 1234];   // llama.cpp, plus the usual app defaults

/* The URLs pi will actually talk to: the extension's own `llamaSettings.servers`
 * list, or the older single `llamaServerUrl`. Reading both is what lets the UI say
 * what is configured now. */
function llamaConfiguredUrls(settings?: any) {
  const out: any[] = [];
  const add = (value?: any) => {
    // pi-llama-cpp's supported multiple-server syntax is one semicolon-separated
    // value. Accept that syntax in either the legacy key or a list entry so the
    // bridge can read configurations written by the extension and by the UI.
    for (const raw of String(value || '').split(';')) {
      const u = raw.trim().replace(/\/+$/, '');
      if (u && !out.includes(u)) out.push(u);
    }
  };
  const list = settings && settings.llamaSettings && settings.llamaSettings.servers;
  if (Array.isArray(list)) {
    for (const entry of list) add(typeof entry === 'string' ? entry : (entry && entry.url));
  }
  add(settings && settings.llamaServerUrl);
  return out;
}

async function llamaServerIdentity(url?: any) : Promise<any> {
  try {
    const res: any = await fetch(url + '/props', { signal: AbortSignal.timeout(900) });
    if (!res.ok) return null;
    const d: any = await res.json();
    const gen = (d && d.default_generation_settings) || {};
    const path = d && (d.model_path || gen.model);
    if (path) return `model:${path}|ctx:${gen.n_ctx || ''}`;
  } catch { /* not llama.cpp, /props disabled, or unreachable */ }
  return null;
}

/* The URL pi itself is configured with: its providerId
 * ("llama-server=<url>") has to stay exactly this one or set_model fails, so it
 * wins over the loopback/LAN addresses that reach the same server. */
function readLlamaServerUrl() {
  const project = readJsonSafe(path.join(WORKSPACE_DIR, '.pi', 'settings.json'));
  const projectUrls = llamaConfiguredUrls(project);
  if (projectUrls.length) return projectUrls[0];
  const global = readJsonSafe(PI_SETTINGS_FILE);
  const globalUrls = llamaConfiguredUrls(global);
  return globalUrls[0] || null;
}

const ALLOWED_APIS: Set<any> = new Set([
  'openai-completions', 'openai-responses', 'anthropic-messages',
  'google-generative-ai', 'mistral-conversations', 'bedrock-converse-stream',
  'azure-openai-responses', 'openai-codex-responses',
]);
const MODEL_FIELDS: any[] = ['id', 'name', 'api', 'baseUrl', 'reasoning', 'input',
  'contextWindow', 'maxTokens', 'cost', 'compat', 'thinkingLevelMap', 'headers'];
const PROVIDER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/* People copy the endpoint their provider documents (".../v1/chat/completions")
 * into the base URL field, which is not what pi wants: it appends
 * /chat/completions itself. Accept both by removing the endpoint suffix here.
 * A full endpoint also makes model discovery and the connection test probe
 * nonsense paths (".../chat/completions/models"), so normalising before either
 * is the actual fix for that confusion. */
function normalizeProviderBaseUrl(raw?: any) {
  const text = String(raw || '').trim();
  if (!text) return '';
  const withProto = /^https?:\/\//i.test(text) ? text : `https://${text}`;
  let u: any;
  try { u = new URL(withProto); } catch { return text.replace(/\/+$/, ''); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return text.replace(/\/+$/, '');
  u.pathname = u.pathname.replace(/\/+$/, '').replace(/\/(?:chat\/completions|completions|models)$/i, '') || '/';
  u.search = '';
  u.hash = '';
  return u.toString().replace(/\/$/, '');
}

// Built-in provider ids, i.e. the keys pi accepts in auth.json. Sourced from
// docs/providers.md (API-key table) plus the OAuth/subscription providers.
const BUILTIN_PROVIDER_IDS: any[] = [
  'anthropic', 'ant-ling', 'amazon-bedrock', 'azure-openai-responses', 'baseten',
  'cerebras', 'cloudflare-ai-gateway', 'cloudflare-workers-ai', 'deepseek',
  'fireworks', 'google', 'groq', 'huggingface', 'kimi-coding', 'minimax',
  'minimax-cn', 'mistral', 'nvidia', 'openai', 'openrouter', 'opencode',
  'opencode-go', 'qwen-token-plan', 'qwen-token-plan-cn',
  'qwen-token-plan-individual', 'radius', 'together', 'vercel-ai-gateway',
  'xiaomi', 'xiaomi-token-plan-ams', 'xiaomi-token-plan-cn',
  'xiaomi-token-plan-sgp', 'xai', 'zai', 'zai-coding-cn',
  // subscriptions (/login -> browser flow, stored in auth.json as oauth)
  'claude-code', 'github-copilot', 'openai-codex',
];

// Classify an auth.json entry. Only *pure* credential entries count as a login
// (and may therefore be removed from the UI). Anything carrying extra
// configuration is protected: the pi-llama-cpp extension's `llama.cpp` entry is
// `{type:"api_key", env:{...}}` — no key at all — and deleting it would wipe a
// working server URL.
const AUTH_KEY_FIELDS: Set<any> = new Set(['type', 'key']);
const AUTH_OAUTH_FIELDS: Set<any> = new Set([
  'type', 'access', 'accessToken', 'refresh', 'refreshToken', 'token', 'idToken',
  'expires', 'expiresAt', 'expiresIn', 'expires_at', 'scope', 'tokenType',
  'account', 'accountId', 'email', 'label', 'createdAt', 'updatedAt',
]);
function authEntryKind(a?: any) {
  if (!a || typeof a !== 'object') return 'none';
  const fields = Object.keys(a);
  if (a.type === 'api_key' && typeof a.key === 'string' && a.key.trim()
      && fields.every((f?: any) => AUTH_KEY_FIELDS.has(f))) return 'key';
  if (a.type === 'oauth' && fields.every((f?: any) => AUTH_OAUTH_FIELDS.has(f))) return 'oauth';
  return 'other';
}

function maskKey(k?: any) {
  if (!k) return null;
  const s = String(k);
  if (s.length <= 8) return s[0] + '…';
  return s.slice(0, 4) + '…' + s.slice(-4);
}

/* Write a JSON file atomically: full contents to a sibling .tmp, then renamed
 * over the target. Rename is atomic within a directory, so a concurrent reader
 * (pi reloading the file, or another request) sees either the old file or the
 * new one, never a half-written one. The temp name carries the pid so two
 * writes racing in the same process cannot clobber each other's staging file. */
function writeJsonAtomic(target?: any, value?: any) {
  const tmp = `${target}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
    fs.renameSync(tmp, target);
  } catch (e: any) {
    try { fs.unlinkSync(tmp); } catch { /* nothing to clean up */ }
    throw e;
  }
}

/* Write models.json atomically.
 *
 * mkdir matters here and not just for tidiness: on a machine (or in a container)
 * whose ~/.pi/agent does not exist yet, the write failed outright without it,
 * so "add provider" reported a bare ENOENT. */
function writeModelsFile(file?: any) {
  fs.mkdirSync(PI_AGENT_DIR, { recursive: true });
  // writeJsonAtomic already serialises its value. Passing a JSON.stringify()
  // result here wrote a JSON *string* of the object into models.json, so pi
  // could not read the providers and the next add failed with "Cannot create
  // property 'providers' on string".
  writeJsonAtomic(PI_MODELS_FILE, file);
}

/* Read pi's models.json, including a legacy double-encoded file written by the
 * bug above. Reading it back as an object means opening the providers tab
 * repairs neither the file nor the problem, but at least shows what is in it;
 * the next add/remove rewrites it correctly. */
function readModelsFile() {
  let file = readJsonSafe(PI_MODELS_FILE);
  if (typeof file === 'string') {
    try { file = JSON.parse(file); } catch { file = null; }
  }
  return file && typeof file === 'object' && !Array.isArray(file) ? file : {};
}

/* This machine's private IPv4 addresses. A llama-server started with the default
 * host answers on these too, so they belong in the first, fast round. */
const VIRTUAL_IFACE = /(wsl|vethernet|virtual|hyper-v|vmware|loopback|docker|veth|br-|tun|tap|utun|npcap)/i;

function localIPv4s(forSweep?: any) {
  const out: any[] = [];
  try {
    for (const [name, list] of Object.entries(os.networkInterfaces()) as [string, any][]) {
      if (forSweep && VIRTUAL_IFACE.test(name)) continue;   // WSL/Hyper-V/Docker: not the LAN
      for (const a of list || []) {
        if (a && a.family === 'IPv4' && !a.internal && /^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.)/.test(a.address)) out.push(a.address);
      }
    }
  } catch { /* no interfaces to read */ }
  return out;
}

/* ── looking for llama.cpp on the LAN ────────────────────────────────────
 * A llama-server on another machine is the whole point of having one (that is
 * where the GPU is), and only localhost was ever probed - so it was invisible
 * unless it had been typed into pi's settings by hand. This sweeps the /24 the
 * machine is on, on the two ports llama-server uses, with a short timeout and a
 * little concurrency, then remembers the answer for a few minutes. It runs in the
 * background: the first request answers with the fast candidates only, and the
 * sweep's findings appear on the next poll (the UI already retries). */
const LLAMA_LAN_TTL = 5 * 60 * 1000;
const LLAMA_LAN_PORTS: any[] = [8080, 8081];
let llamaLan: Record<string, any> = { at: 0, urls: [], scanning: false };

function subnetHosts() {
  const hosts: any[] = [];
  for (const ip of localIPv4s(true).slice(0, 2)) {
    const base = ip.split('.').slice(0, 3).join('.');
    if (hosts.includes(base)) continue;
    hosts.push(base);
  }
  const out: any[] = [];
  for (const base of hosts) for (let i = 1; i <= 254; i++) out.push(`${base}.${i}`);
  return out;
}

async function llamaSweepLan() : Promise<any> {
  if (llamaLan.scanning) return;
  llamaLan.scanning = true;
  const found: any[] = [];
  const hosts = subnetHosts();
  const targets: any[] = [];
  for (const h of hosts) for (const port of LLAMA_LAN_PORTS) targets.push(`http://${h}:${port}`);
  let i = 0;
  const worker = async () => {
    while (i < targets.length) {
      const url = targets[i++];
      const models: any = await fetchLlamaModels(url, 350);
      if (models && models.length) found.push(url);
    }
  };
  try {
    await Promise.all(Array.from({ length: 48 }, worker));
  } catch { /* whatever we found is still useful */ }
  llamaLan = { at: Date.now(), urls: found, scanning: false };
  console.log(`llama.cpp on the LAN: ${found.length ? found.join(', ') : 'nothing found'}`);
}

/* The LAN sweep is opt-in.
 *
 * It used to run on any bridge start where it had not been switched off, which
 * meant every page load fired up to 1016 HTTP probes at the local subnet
 * (2 subnets x 254 hosts x 2 ports, 48 at a time, 350 ms timeout each) - measured
 * at 1.24 s for the first `/api/llama-models`, reached from `refreshModels()` on
 * connect. On a shared or office network that is both slow and rude, so it is now
 * asked for rather than assumed:
 *
 *     PI_LLAMA_SCAN=on     enable the sweep
 *     unset / anything else  no sweep
 *
 * Nothing is lost at the default: `llamaServerCandidates()` still probes what is
 * configured, loopback, and this machine's own addresses, which is where a local
 * llama-server lives. The sweep only ever added *other machines* on the subnet. */
function llamaLanEnabled() {
  const v = String(process.env.PI_LLAMA_SCAN || '').trim().toLowerCase();
  return v === 'on' || v === '1' || v === 'true' || v === 'yes';
}

function llamaLanUrls() {
  if (!llamaLanEnabled()) return [];
  if (llamaLan.urls.length && Date.now() - llamaLan.at < LLAMA_LAN_TTL) return llamaLan.urls;
  if (!llamaLan.scanning) llamaSweepLan().catch(() => {});
  // While a sweep is running the previous answer (if any) still counts.
  return llamaLan.urls;
}

/* Small cache for /api/llama-models (the UI probes it on connect, focus and
 * a retry loop). */
const llamaModelsCache: Record<string, any> = { at: 0, data: null };

/* Other pi bridges on this machine, for the instance switcher (issue #57). The
 * default port and its neighbours are enough to find the usual "second agent on
 * this PC" setups (PORT=3081 ./start-webui.sh), and the probe is cheap: each
 * port gets one /api/health with a short timeout. */
/* The ports a second instance could be on. The launcher puts instance N on
 * base+N, so the scan follows the same base (PI_WEBUI_PORT_BASE, 3080 by
 * default) - a test, or anyone running their instances elsewhere, still gets
 * discovery (issue #79). */

  return {
    ALLOWED_APIS,
    AUTH_KEY_FIELDS,
    AUTH_OAUTH_FIELDS,
    BUILTIN_PROVIDER_IDS,
    LLAMA_LAN_PORTS,
    LLAMA_LAN_TTL,
    LOCAL_LLAMA_PORTS,
    MODEL_FIELDS,
    PROVIDER_ID_RE,
    normalizeProviderBaseUrl,
    VIRTUAL_IFACE,
    authEntryKind,
    fetchLlamaModels,
    probeProviderModels,
    isLocalLlamaAddress,
    llamaConfiguredUrls,
    llamaLan,
    llamaLanEnabled,
    llamaLanUrls,
    llamaModelsCache,
    llamaServerCandidates,
    llamaServerIdentity,
    readModelsFile,
    llamaSweepLan,
    localIPv4s,
    maskKey,
    readLlamaServerUrl,
    subnetHosts,
    writeJsonAtomic,
    writeModelsFile,
  };
};
