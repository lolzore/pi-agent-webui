/*
 * pi's own resources, split out of server.js as bridge/routes/pi.js (issue #54).
 *
 * Extensions, skills, packages, AGENTS.md and providers/models.json/auth.json
 * (issue #46), the goal-x state the goal bar reads (issue #55), and pi's own
 * compaction setting (issue #56). Every route and helper was moved verbatim;
 * the factory receives the names they used from server.js and destructures
 * them back to the same identifiers, so the bodies did not change.
 */
import { readGoalRecord, goalSummary, setGoalTask } from '../goals.js';

export default function piRoutes(deps?: any) {
  const {
    ALLOWED_APIS,
    GOALS_DIR,
    MODEL_FIELDS,
    PI_AGENT_DIR,
    PI_MODELS_FILE,
    PI_SETTINGS_FILE,
    PROVIDER_ID_RE,
    SESSION_DIR,
    WORKSPACE_DIR,
    WEBUI_DIR,
    currentSessionPath,
    fs,
    jsonOut,
    maskKey,
    normalizeProviderBaseUrl,
    os,
    path,
    readModelsFile,
    serveStatic,
    writeJsonAtomic,
    writeModelsFile,
  } = deps;

/* ── pi's extensions, skills, packages and AGENTS.md ──────────────────────
 *
 * The management tab (issue #46). Everything here is read or written under
 * PI_AGENT_DIR and nowhere else, and nothing runs a shell: a name off the wire is
 * data, it is reduced to a basename, and the path it produces has to be a direct
 * child of the directory it belongs to.
 *
 * Enable/disable does NOT have its own mechanism. pi stores it as +path / -path /
 * !pattern entries inside the `extensions`, `skills`, `prompts` and `themes`
 * arrays of settings.json, and resolves them in isEnabledByOverrides()
 * (core/package-manager.js): anything not matched is enabled, `-rel` and `!rel`
 * disable, `+rel` re-enables. A pattern is the path relative to the agent dir, so
 * disabling the gitea skill writes "skills": ["-skills/gitea"]. This writes the
 * same format rather than inventing a second one - pi has to agree, or the switch
 * would look on and do nothing.
 *
 * There is deliberately no install here. Adding an extension means the agent will
 * load and run it, and this bridge has no authentication - only the Host/Origin
 * gate that stops a page on another origin driving it (issue #23). "Install" over
 * an unauthenticated port is "run my code on that machine", so it is left out
 * rather than shipped behind a confirmation nobody reads. The tab says so. */
const PI_EXT_DIR = path.join(PI_AGENT_DIR, 'extensions');
const PI_SKILLS_DIR = path.join(PI_AGENT_DIR, 'skills');
const PI_AGENTS_FILE = path.join(PI_AGENT_DIR, 'AGENTS.md');
const RESOURCE_ARRAYS: Record<string, any> = { extensions: 'extensions', skills: 'skills' };
/* Built-in WebUI extensions loaded with --extension in bridge/agent.ts. They are
 * listed in the Extensions tab so the reader can turn them off; the bridge
 * stores that choice in pi's settings.json under webui.disabledBuiltinExtensions
 * and startAgent honours it. */
const BUILTIN_EXTENSIONS: any[] = [
  { name: 'Pi gui enhancements', file: 'gui-enhancements.js' },
  { name: 'Pi bash timeout', file: 'bash-timeout.js' },
  { name: 'Pi compaction thinking', file: 'compaction-thinking.js' },
];
function disabledBuiltins(settings?: any): string[] {
  const list = settings && settings.webui && Array.isArray(settings.webui.disabledBuiltinExtensions)
    ? settings.webui.disabledBuiltinExtensions : [];
  return list.filter((x?: any) => typeof x === 'string');
}

/* Every skill location pi 1.0+ loads. The agent dir's own `skills/` is not the
 * only one: the shared `~/.agents/skills` is read as well (package-manager.js:
 * userAgentsSkillsDir), and a *trusted* project contributes `.pi/skills` and
 * `.agents/skills` from the workspace up to its git root. The bridge used to
 * look only at the agent dir, so on Linux - where skills live in
 * ~/.agents/skills - the Extensions tab showed none at all (issue #64).
 *
 * `rel` for pi's +path/-path overrides is `skills/<name>` for every one of
 * these, because pi resolves a pattern against the base dir above `skills/`.
 * Project roots are listed read-only: toggling one is an entry in that
 * project's own settings, not the agent dir's, and pi only reads them at all
 * when the project is trusted. */
const USER_SKILLS_DIR = path.join(os.homedir(), '.agents', 'skills');
function skillRoots() {
  const roots: any[] = [
    { dir: PI_SKILLS_DIR, source: 'local', label: 'agent dir', writable: true, deletable: true },
    { dir: USER_SKILLS_DIR, source: 'agents', label: '~/.agents', writable: true, deletable: false },
  ];
  const seen: Set<any> = new Set([roots[0].dir, roots[1].dir]);
  let dir = path.resolve(WORKSPACE_DIR);
  for (;;) {
    for (const sub of ['.pi', '.agents']) {
      const full = path.join(dir, sub, 'skills');
      if (seen.has(full)) continue;
      seen.add(full);
      roots.push({
        dir: full, source: 'project', label: `${path.basename(dir) || dir} · ${sub}/skills`,
        writable: false, deletable: false, note: 'read-only here (project skills are enabled in the project settings)',
      });
    }
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return roots;
}

/* The root a toggle or delete may act on. Project skills have no entry here on
 * purpose: this bridge writes the agent dir's settings.json, and a project
 * skill's override lives in the project's own file. */
function skillRootFor(source?: any) {
  if (source === 'agents') return USER_SKILLS_DIR;
  if (source === 'local' || source == null) return PI_SKILLS_DIR;
  return null;
}

/* A name that is exactly one path segment. Rejects "", ".", "..", anything with a
 * separator or a control character, and anything unreasonably long. */
function safeResourceName(name?: any) {
  const n = String(name == null ? '' : name).trim();
  if (!n || n === '.' || n === '..') return null;
  if (n.length > 200) return null;
  if (/[\\/\u0000-\u001f]/.test(n)) return null;
  if (n.includes('..')) return null;
  return n;
}

/* The one path a resource of this kind is allowed to be. basename() cannot escape
 * on its own, but the check is kept anyway: this is the value that decides what a
 * delete removes, and the guard has to be visible next to the rm - which is the
 * lesson from the two injection bugs this file has already had.
 *
 * `source` only ever means a *global* root (agent dir or ~/.agents); anything
 * else - a project skill, a typo - has no path here, which is what keeps the
 * toggle and delete endpoints from reaching outside the two directories the tab
 * is allowed to manage. */
function resourcePath(kind?: any, name?: any, source?: any) {
  const safe = safeResourceName(name);
  if (!safe) return null;
  const root = kind === 'skills' ? skillRootFor(source) : PI_EXT_DIR;
  if (!root) return null;
  if (path.basename(safe) !== safe) return null;
  const full = path.join(root, safe);
  if (!full.startsWith(root + path.sep)) return null;
  return full;
}

function readPiSettings() {
  try {
    const j = JSON.parse(fs.readFileSync(PI_SETTINGS_FILE, 'utf8'));
    return j && typeof j === 'object' ? j : {};
  } catch { return {}; }
}

function writePiSettings(settings?: any) {
  // The same shape pi's own SettingsManager writes (JSON.stringify(x, null, 2)),
  // so its loader and this writer cannot disagree about the file.
  writeJsonAtomic(PI_SETTINGS_FILE, settings);
}

/* pi's compaction settings, with the same defaults its documentation lists.
 * `reserveTokens` is the free-context threshold; `keepRecentTokens` is the
 * amount a compaction leaves alone. Both are non-negative integers. */
/* pi-searxng reads ~/.pi/searxng.json (not the agent dir) and defaults to
 * localhost:8091 here (8080 is commonly a local LLM server). This is the one config file the extension exposes, so the
 * WebUI can point it at the user's instance and prove the endpoint answers. */
const SEARXNG_CONFIG = path.join(os.homedir(), '.pi', 'searxng.json');
function readSearxngConfig() {
  try {
    const j = JSON.parse(fs.readFileSync(SEARXNG_CONFIG, 'utf8'));
    return j && typeof j === 'object' ? j : {};
  } catch { return {}; }
}
function searxngPayload() {
  const c = readSearxngConfig();
  return {
    url: typeof c.searxngUrl === 'string' ? c.searxngUrl : 'http://localhost:8091',
    timeoutMs: Number.isSafeInteger(c.timeoutMs) && c.timeoutMs > 0 ? c.timeoutMs : 30000,
    maxResults: Number.isSafeInteger(c.maxResults) && c.maxResults > 0 ? c.maxResults : 10,
    file: SEARXNG_CONFIG,
  };
}

function piCompactionConfig(settings?: any) {
  const c = (settings && typeof settings.compaction === 'object' && settings.compaction) || {};
  const int = (v?: any, dflt?: any) => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : dflt);
  return {
    enabled: c.enabled !== false,
    reserveTokens: int(c.reserveTokens, 16384),
    keepRecentTokens: int(c.keepRecentTokens, 20000),
  };
}

/* Issue #214: pi's `images.blockImages` is the setting that actually stops
 * images reaching the model. The WebUI had a toggle of its own that only hid
 * pictures in the transcript and left the agent reading and sending them, which
 * is not what the setting was understood to do. This is the one pi reads. */
function piImagesConfig(settings?: any) {
  const i = (settings && typeof settings.images === 'object' && settings.images) || {};
  return { blockImages: i.blockImages === true };
}

/* Scoped models: the WebUI hides the models the reader unchecked. pi's own
 * `enabledModels` is an allowlist, which cannot express "all current models
 * except these" and would hide new models added later; so the exclusions live
 * in `webui.hiddenModels` and `enabledModels` is kept in sync with the models
 * that are currently available (issue #56). Keys in hiddenModels use the
 * WebUI's `provider||modelId` form; enabledModels uses pi's `provider/modelId`. */
function hasControlChars(value?: any) {
  const text = String(value == null ? '' : value);
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 32 || c === 127) return true;
  }
  return false;
}
function piScopedModelsConfig(settings?: any) {
  const w = (settings && typeof settings.webui === 'object' && settings.webui) || {};
  const hidden = Array.isArray(w.hiddenModels) ? w.hiddenModels.filter((x?: any) => typeof x === 'string') : [];
  const enabled = Array.isArray(settings && settings.enabledModels) ? settings.enabledModels.filter((x?: any) => typeof x === 'string') : null;
  return { hidden, enabledModels: enabled };
}

/* pi's override resolution, reduced to what a single row needs: is this resource
 * enabled? `rel` is the path relative to the agent dir, posix-separated. */
function resourceEnabled(patterns?: any, rel?: any, name?: any) {
  const list = Array.isArray(patterns) ? patterns.filter((p?: any) => typeof p === 'string') : [];
  const overrides = list.filter((p?: any) => p.startsWith('!') || p.startsWith('+') || p.startsWith('-'));
  const accepts = (p?: any) => p === rel || p === name;
  const excludes = overrides.filter((p?: any) => p.startsWith('!')).map((p?: any) => p.slice(1));
  const includes = overrides.filter((p?: any) => p.startsWith('+')).map((p?: any) => p.slice(1));
  const forceOut = overrides.filter((p?: any) => p.startsWith('-')).map((p?: any) => p.slice(1));
  let enabled = true;
  if (excludes.some(accepts)) enabled = false;
  if (includes.some(accepts)) enabled = true;
  if (forceOut.some(accepts)) enabled = false;
  return enabled;
}

/* Set one resource's override, replacing any earlier entry for it - what pi's
 * config selector does, and what stops the array growing a line per click.
 * enabled === null removes the override entirely. */
function setResourceOverride(list?: any, rel?: any, enabled?: any) {
  const keep = (Array.isArray(list) ? list : []).filter((p?: any) => {
    if (typeof p !== 'string') return true;
    const body = (p.startsWith('!') || p.startsWith('+') || p.startsWith('-')) ? p.slice(1) : p;
    return body !== rel;
  });
  if (enabled === null) return keep;
  keep.push(`${enabled ? '+' : '-'}${rel}`);
  return keep;
}

/* ── package entries (#59): enable/disable and real removal ─────────────
 * A package can be disabled without uninstalling it by switching its
 * settings.json entry to the object form pi already supports with
 * `autoload: false` (no resource patterns => pi loads nothing from it).
 * Removing deletes the installed copy under the agent dir for npm/git sources;
 * a local-path package's source directory is never deleted. */
function packageSourceOf(p?: any) {
  return typeof p === 'string' ? p : (p && typeof p === 'object' && typeof p.source === 'string' ? p.source : '');
}
function packageDisabled(p?: any) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return false;
  if (p.autoload !== false) return false;
  for (const key of ['extensions', 'skills', 'prompts', 'themes']) {
    const list = p[key];
    if (Array.isArray(list) && list.some((x?: any) => typeof x === 'string' && x && !x.startsWith('-') && !x.startsWith('!'))) return false;
  }
  return true;
}
function packageRows(settings?: any) {
  return (Array.isArray(settings && settings.packages) ? settings.packages : []).map((p?: any, i?: any) => ({
    index: i,
    source: packageSourceOf(p),
    form: typeof p === 'string' ? 'string' : 'object',
    enabled: !packageDisabled(p),
    filters: (p && typeof p === 'object')
      ? Object.fromEntries(Object.entries(p).filter(([k]: any) => k !== 'source'))
      : null,
  }));
}
/* Where pi installs a package, and whether removing it is safe. npm packages
 * live under <agentDir>/npm/node_modules/<name>; git packages under
 * <agentDir>/git/<host>/<path>. Both are checked to stay inside their roots. */
function packageInstallDir(source?: any) {
  const src = String(source || '');
  if (src.startsWith('npm:')) {
    const spec = src.slice(4).trim();
    const m = /^(@?[^@]+(?:\/[^@]+)?)(?:@(.+))?$/.exec(spec);
    if (!m) return null;
    const name = m[1];
    if (!/^(?:@[A-Za-z0-9._-]+\/)?[A-Za-z0-9._-]+$/.test(name)) return null;
    const root = path.resolve(PI_AGENT_DIR, 'npm', 'node_modules');
    const full = path.resolve(root, ...name.split('/'));
    if (!full.startsWith(root + path.sep)) return null;
    return { type: 'npm', name, root, path: full };
  }
  if (src.startsWith('git:')) {
    let rest = src.slice(4);
    const at = rest.lastIndexOf('@');
    if (at > rest.indexOf('/')) rest = rest.slice(0, at);
    const parts = rest.split('/').filter(Boolean);
    if (parts.length < 3) return null;
    const host = parts[0];
    const rel = parts.slice(1).join('/');
    if (host.includes('..') || rel.split('/').some((q?: any) => q === '..' || q === '.')) return null;
    const root = path.resolve(PI_AGENT_DIR, 'git');
    const full = path.resolve(root, host, ...rel.split('/'));
    if (!full.startsWith(root + path.sep)) return null;
    return { type: 'git', host, root, path: full };
  }
  return null;
}
function removePackageInstall(source?: any) {
  const info = packageInstallDir(source);
  if (!info) return null;
  if (!fs.existsSync(info.path)) return null;
  fs.rmSync(info.path, { recursive: true, force: true });
  if (info.type === 'npm') {
    // Drop the dependency from the managed npm project so a later install does
    // not keep a stale package around in package.json.
    try {
      const pj = path.join(PI_AGENT_DIR, 'npm', 'package.json');
      const j = JSON.parse(fs.readFileSync(pj, 'utf8'));
      if (j && j.dependencies && typeof j.dependencies === 'object' && info.name && j.dependencies[info.name] !== undefined) {
        delete j.dependencies[info.name];
        writeJsonAtomic(pj, j);
      }
    } catch { /* no package.json or unreadable; files are already gone */ }
  } else if (info.type === 'git') {
    // Prune empty parent dirs left behind, stopping at the git root.
    let dir = path.dirname(info.path);
    while (dir.startsWith(info.root + path.sep) && dir !== info.root) {
      try {
        if (fs.readdirSync(dir).length) break;
        fs.rmdirSync(dir);
      } catch { break; }
      dir = path.dirname(dir);
    }
  }
  return info.path;
}

/* Loose resources: a .ts/.js file (or a directory holding one) under extensions/,
 * a directory holding SKILL.md under a skills root. Anything else is ignored
 * rather than listed as something this tab cannot act on. Packages are entries in
 * settings.json, not files here, so they are listed separately. */
function listLooseResourcesIn(kind?: any, root?: any) {
  const out: any[] = [];
  let entries: any;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    const full = path.join(root, e.name);
    if (e.isDirectory()) {
      const entry = kind === 'skills'
        ? fs.existsSync(path.join(full, 'SKILL.md'))
        : (fs.existsSync(path.join(full, 'index.ts')) || fs.existsSync(path.join(full, 'index.js')));
      if (!entry) continue;
      let modified = 0;
      try { modified = fs.statSync(full).mtimeMs; } catch { /* gone */ }
      out.push({ name: e.name, kind: 'dir', rel: kind + '/' + e.name, modified });
    } else if (e.isFile()) {
      if (kind === 'skills') continue;                     // a skill is a directory holding SKILL.md
      if (!/\.(ts|js|mjs|cjs)$/i.test(e.name)) continue;
      let size = 0, modified = 0;
      try { const st = fs.statSync(full); size = st.size; modified = st.mtimeMs; } catch { /* gone */ }
      out.push({ name: e.name, kind: 'file', rel: kind + '/' + e.name, size, modified });
    }
  }
  out.sort((a?: any, b?: any) => a.name.localeCompare(b.name));
  return out;
}

function listLooseResources(kind?: any) {
  return listLooseResourcesIn(kind, kind === 'skills' ? PI_SKILLS_DIR : PI_EXT_DIR);
}

/* Skills from every root pi reads, deduped by which root they came from (the
 * same name can exist in two roots and pi will load both). */
function listSkillResources() {
  const out: any[] = [];
  for (const root of skillRoots()) {
    for (const r of listLooseResourcesIn('skills', root.dir)) {
      out.push(Object.assign({}, r, {
        source: root.source, sourceLabel: root.label,
        writable: root.writable, deletable: root.deletable,
        note: root.note,
      }));
    }
  }
  out.sort((a?: any, b?: any) => a.name.localeCompare(b.name) || String(a.source).localeCompare(String(b.source)));
  return out;
}

/* The global AGENTS.md, plus the per-project ones pi would pick up walking up from
 * the agent's working directory. The project files are read-only here: they sit at
 * arbitrary ancestor paths, and writing one would be a write anywhere on disk. */
function agentContextFiles() {
  const out: any[] = [];
  out.push({
    path: PI_AGENTS_FILE, scope: 'global', exists: fs.existsSync(PI_AGENTS_FILE),
    writable: true, name: path.basename(PI_AGENTS_FILE),
  });
  const names: any[] = ['AGENTS.override.md', 'AGENTS.md', 'AGENTS.MD', 'CLAUDE.md', 'CLAUDE.MD'];
  let dir = path.resolve(WORKSPACE_DIR);
  /* Deduped case-insensitively on Windows: AGENTS.md and AGENTS.MD are one file
   * there, and listing the same file twice under two of its own spellings is the
   * kind of thing that makes a list look broken. */
  const seen: Set<any> = new Set();
  const key = (p?: any) => (process.platform === 'win32' ? p.toLowerCase() : p);
  for (let hops = 0; hops < 24; hops++) {
    for (const n of names) {
      const p = path.join(dir, n);
      if (key(p) === key(PI_AGENTS_FILE) || seen.has(key(p))) continue;
      seen.add(key(p));
      if (!fs.existsSync(p)) continue;
      let size = 0;
      try { size = fs.statSync(p).size; } catch { /* gone */ }
      out.push({
        path: p, scope: dir === path.resolve(WORKSPACE_DIR) ? 'project' : 'parent',
        exists: true, writable: false, name: n, size,
      });
    }
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return out;
}

  /* goal-x keeps its pool next to the session's working directory. The bridge's
   * WORKSPACE_DIR is the project it was launched in, but a resumed session can
   * belong to a different project - then the extension shows its goals while
   * this endpoint looked in the wrong directory and the native bar stayed empty. */
  function sessionCwdFromFile(file?: any) {
    if (!file || String(file).startsWith('docker:')) return null;
    try {
      const line = fs.readFileSync(file, 'utf8').split('\n', 1)[0];
      const header = JSON.parse(line);
      return header && header.type === 'session' && typeof header.cwd === 'string' ? header.cwd : null;
    } catch { return null; }
  }

  function currentGoalsDir() {
    // An explicit PI_GOALS_DIR is a test/operator override; honour it instead of
    // deriving from the resumed session's cwd.
    if (process.env.PI_GOALS_DIR) return GOALS_DIR;
    const file = typeof currentSessionPath === 'function' ? currentSessionPath() : null;
    const cwd = sessionCwdFromFile(file);
    if (cwd) {
      const dir = path.join(cwd, '.pi', 'goals');
      try { if (fs.statSync(dir).isDirectory()) return dir; } catch { /* not this project */ }
    }
    return GOALS_DIR;
  }

  /* The scheduler owner is the pi session id; session files embed it after the
   * timestamp. A goal can therefore point back at the conversation it came from. */
  function sessionPathForGoal(sessionId?: any) {
    if (!sessionId || String(SESSION_DIR).startsWith('docker:')) return null;
    try {
      const names = fs.readdirSync(SESSION_DIR);
      const hit = names.find((n?: any) => n.endsWith(`_${sessionId}.jsonl`) || n === `${sessionId}.jsonl`);
      return hit ? path.join(SESSION_DIR, hit) : null;
    } catch { return null; }
  }

  /* The goal pool: `active_goal_*` is the focused one, `goal_*` the rest. */
  function listGoals() {
    const dir = currentGoalsDir();
    const out: Record<string, any> = { ok: true, present: false, dir, focused: null, goals: [] };
    let names: any[] = [];
    try { names = fs.readdirSync(dir); } catch { /* goal-x is not installed here */ }
    for (const [focused, re] of [[true, /^active_goal_.*\.md$/], [false, /^goal_.*\.md$/]] as [boolean, RegExp][]) {
      for (const n of names.filter((x?: any) => re.test(x))) {
        const file = path.join(dir, n);
        const rec = readGoalRecord(file);
        if (!rec) continue;
        const goal = goalSummary(rec, focused, file);
        (goal as any).sessionPath = sessionPathForGoal((goal as any).sessionId);
        out.goals.push(goal);
        if (focused && !out.focused) out.focused = rec.id || n;
      }
    }
    out.goals.sort((a?: any, b?: any) => (b.focused ? 1 : 0) - (a.focused ? 1 : 0) || String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
    out.present = out.goals.length > 0;
    return out;
  }

  function match(req?: any) {
    return req.url.startsWith('/api/goals')
      || req.url.startsWith('/api/searxng-config')
      || req.url.startsWith('/api/pi-config')
      || req.url.startsWith('/api/pi-extensions')
      || req.url.startsWith('/api/pi-agents')
      || req.url.startsWith('/api/pi-providers');
  }

  function handle(req?: any, res?: any) {
  if (req.url.startsWith('/api/searxng-config')) {
    if (req.method === 'POST') {
      let body = '';
      req.on('data', (c?: any) => { body += c; if (body.length > 1 << 20) req.destroy(); });
      req.on('end', async () => {
        let j: any = null;
        try { j = JSON.parse(body || '{}'); } catch { j = null; }
        const raw = j && typeof j.searxngUrl === 'string' ? j.searxngUrl.trim() : '';
        let url: any;
        try { url = new URL(raw); } catch { url = null; }
        if (!j || !url || !/^https?:$/.test(url.protocol)) {
          jsonOut(res, 400, { ok: false, error: 'searxngUrl must be an http(s) URL' });
          return;
        }
        url.hash = '';
        url.search = '';
        const cfg: Record<string, any> = {
          searxngUrl: url.toString().replace(/\/$/, ''),
          timeoutMs: Number.isSafeInteger(j.timeoutMs) && j.timeoutMs > 0 ? j.timeoutMs : 30000,
          maxResults: Number.isSafeInteger(j.maxResults) && j.maxResults > 0 ? j.maxResults : 10,
        };
        try { writeJsonAtomic(SEARXNG_CONFIG, cfg); } catch (e: any) {
          jsonOut(res, 500, { ok: false, error: e.message });
          return;
        }
        let test: any = null;
        if (j.test === true) {
          try {
            const r: any = await fetch(`${cfg.searxngUrl}/search?q=pi&format=json`, {
              headers: { Accept: 'application/json' },
              signal: AbortSignal.timeout(10000),
            });
            if (!r.ok) throw new Error(`HTTP ${r.status}`);
            const d: any = await r.json();
            test = { ok: true, results: Array.isArray(d.results) ? d.results.length : 0 };
          } catch (e: any) {
            test = { ok: false, error: e.message };
          }
        }
        jsonOut(res, 200, { ok: true, ...searxngPayload(), test });
      });
      return;
    }
    const payload = searxngPayload();
    if (req.method === 'GET' && req.url.split('?')[0] === '/api/searxng-config') {
      // a self-test of the saved endpoint: the page asks only when the reader
      // presses test, so a dead local SearXNG costs nothing on open
      jsonOut(res, 200, { ok: true, ...payload });
      return;
    }
    jsonOut(res, 405, { ok: false, error: 'use GET or POST' });
    return;
  }
if (req.url.startsWith('/api/goals')) {
  /* Complete or reopen one task, with goal-x's own gates (issue #81). The page
   * sends /goal-refresh afterwards so the extension reloads what changed here. */
  if (req.method === 'POST' && req.url.split('?')[0] === '/api/goals/task') {
    let body = '';
    req.on('data', (c?: any) => { body += c; if (body.length > 1 << 20) req.destroy(); });
    req.on('end', () => {
      let j: any = null;
      try { j = JSON.parse(body || '{}'); } catch { j = null; }
      if (!j || typeof j !== 'object') { jsonOut(res, 400, { ok: false, error: 'expected a JSON body' }); return; }
      const file = String(j.file == null ? '' : j.file);
      const name = path.basename(file);
      const dir = path.dirname(path.resolve(file));
      const goalsDir = currentGoalsDir();
      if (!/^(active_)?goal_[^/\\]*\.md$/.test(name) || dir !== path.resolve(goalsDir)) {
        jsonOut(res, 400, { ok: false, error: 'not a goal file in this workspace' });
        return;
      }
      const out = setGoalTask(path.join(dir, name), String(j.taskId == null ? '' : j.taskId), String(j.status == null ? '' : j.status), j.evidence);
      if (!out.ok) { jsonOut(res, 400, { ok: false, error: out.error }); return; }
      jsonOut(res, 200, listGoals());
    });
    return;
  }
  jsonOut(res, 200, listGoals());
  return;
}

/* pi's own settings the WebUI can change live over RPC (issue #56):
 * auto-compaction is persisted by pi in settings.json, so the same file the
 * Extensions tab reads tells the checkbox what state it is in. */
if (req.url.startsWith('/api/pi-config')) {
  /* Issue #194: pi has no RPC for the threshold, so the bridge writes the same
   * `compaction.reserveTokens` setting pi's own SettingsManager reads. The
   * response is the full config so the page can read back exactly what landed. */
  if (req.method === 'POST' && req.url.split('?')[0] === '/api/pi-config') {
    let body = '';
    req.on('data', (c?: any) => { body += c; if (body.length > 1 << 20) req.destroy(); });
    req.on('end', () => {
      let j: any = null;
      try { j = JSON.parse(body || '{}'); } catch { j = null; }
      const hasCompaction = j && typeof j.compaction === 'object' && j.compaction !== null;
      const hasImages = j && typeof j.images === 'object' && j.images !== null;
      const hasHttp = j && j.httpIdleTimeoutMs !== undefined;
      const hasScoped = j && typeof j.scopedModels === 'object' && j.scopedModels !== null;
      if (!hasCompaction && !hasImages && !hasHttp && !hasScoped) {
        jsonOut(res, 400, { ok: false, error: 'expected compaction, images, scopedModels and/or httpIdleTimeoutMs' });
        return;
      }
      const settings = readPiSettings();
      if (hasCompaction) {
        if (!settings.compaction || typeof settings.compaction !== 'object') settings.compaction = {};
        for (const key of ['reserveTokens', 'keepRecentTokens']) {
          if (j.compaction[key] === undefined) continue;
          const n = j.compaction[key];
          if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) {
            jsonOut(res, 400, { ok: false, error: `${key} must be a non-negative whole number` });
            return;
          }
          settings.compaction[key] = n;
        }
      }
      if (hasImages && j.images.blockImages !== undefined) {
        if (typeof j.images.blockImages !== 'boolean') {
          jsonOut(res, 400, { ok: false, error: 'images.blockImages must be true or false' });
          return;
        }
        if (!settings.images || typeof settings.images !== 'object') settings.images = {};
        settings.images.blockImages = j.images.blockImages;
      }
      if (hasScoped) {
        const sc = j.scopedModels;
        const hiddenRaw = sc.hidden !== undefined ? sc.hidden : sc.hiddenModels;
        if (!Array.isArray(hiddenRaw)) {
          jsonOut(res, 400, { ok: false, error: 'scopedModels.hidden must be an array of model keys' });
          return;
        }
        const hidden: string[] = [];
        for (const raw of hiddenRaw.slice(0, 5000)) {
          if (typeof raw !== 'string' || !raw.trim() || raw.length > 500 || hasControlChars(raw)) {
            jsonOut(res, 400, { ok: false, error: 'invalid model key in scopedModels.hidden' });
            return;
          }
          const key = raw.trim();
          if (!hidden.includes(key)) hidden.push(key);
        }
        if (!settings.webui || typeof settings.webui !== 'object' || Array.isArray(settings.webui)) settings.webui = {};
        if (hidden.length) settings.webui.hiddenModels = hidden;
        else delete settings.webui.hiddenModels;
        if (!Object.keys(settings.webui).length) delete settings.webui;
        if (Array.isArray(sc.models)) {
          const allKeys: string[] = [];
          for (const raw of sc.models.slice(0, 5000)) {
            if (typeof raw === 'string' && raw.includes('||')) allKeys.push(raw);
          }
          const enabled = allKeys
            .filter((k) => !hidden.includes(k))
            .map((k) => {
              const sep = k.indexOf('||');
              return `${k.slice(0, sep)}/${k.slice(sep + 2)}`;
            })
            .filter((k) => !hasControlChars(k) && k.indexOf('/') > 0 && k.indexOf('/') < k.length - 1);
          if (hidden.length && enabled.length) settings.enabledModels = [...new Set(enabled)];
          else delete settings.enabledModels;
        } else if (Array.isArray(sc.enabledModels)) {
          const enabled = sc.enabledModels
            .filter((x: any) => typeof x === 'string' && x.trim())
            .slice(0, 5000)
            .map((x: string) => x.trim());
          if (enabled.length) settings.enabledModels = enabled;
          else delete settings.enabledModels;
        }
      }
      if (hasHttp) {
        const n = j.httpIdleTimeoutMs;
        if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) {
          jsonOut(res, 400, { ok: false, error: 'httpIdleTimeoutMs must be a non-negative whole number' });
          return;
        }
        settings.httpIdleTimeoutMs = n;
      }
      try { writePiSettings(settings); } catch (e: any) {
        jsonOut(res, 500, { ok: false, error: e.message });
        return;
      }
      jsonOut(res, 200, {
        ok: true, file: PI_SETTINGS_FILE,
        compaction: piCompactionConfig(settings), images: piImagesConfig(settings),
        scopedModels: piScopedModelsConfig(settings),
        httpIdleTimeoutMs: typeof settings.httpIdleTimeoutMs === 'number' ? settings.httpIdleTimeoutMs : 300000,
      });
    });
    return;
  }
  const settings = readPiSettings();
  jsonOut(res, 200, {
    ok: true,
    file: PI_SETTINGS_FILE,
    compaction: piCompactionConfig(settings),
    images: piImagesConfig(settings),
    scopedModels: piScopedModelsConfig(settings),
    httpIdleTimeoutMs: typeof settings.httpIdleTimeoutMs === 'number' ? settings.httpIdleTimeoutMs : 300000,
  });
  return;
}

if (req.url.startsWith('/api/pi-extensions')) {
  const only = req.url.split('?')[0];
  if (req.method === 'GET' && only === '/api/pi-extensions') {
    const settings = readPiSettings();
    const extPatterns = settings[RESOURCE_ARRAYS.extensions] || [];
    const skillPatterns = settings[RESOURCE_ARRAYS.skills] || [];
    const disabled = disabledBuiltins(settings);
    const builtinRows = BUILTIN_EXTENSIONS
      .filter((b?: any) => WEBUI_DIR && fs.existsSync(path.join(WEBUI_DIR, b.file)))
      .map((b?: any) => ({
        name: b.name, kind: 'file', rel: b.file, source: 'builtin', sourceLabel: 'built-in',
        enabled: !disabled.includes(b.file), writable: true, deletable: false, builtin: b.file,
      }));
    const extensions = [
      ...builtinRows,
      ...listLooseResources('extensions')
        .map((r?: any) => Object.assign({}, r, { enabled: resourceEnabled(extPatterns, r.rel, r.name), source: 'local', sourceLabel: 'agent dir', writable: true, deletable: true })),
    ];
    const skills = listSkillResources()
      .map((r?: any) => Object.assign({}, r, {
        // A project's override lives in the project's settings; the state shown
        // here would be a guess, so those rows are marked read-only instead.
        enabled: r.writable ? resourceEnabled(skillPatterns, r.rel, r.name) : true,
      }));
    /* Where the tab looked, with the count each root contributed. A list that
     * comes up short is then a fact the tab states - which roots it read and how
     * many skills each held - rather than a dead end (issue #90). */
    const skillRootsInfo = skillRoots().map((r?: any) => ({
      dir: r.dir, source: r.source, label: r.label, writable: r.writable,
      count: listLooseResourcesIn('skills', r.dir).length,
    }));
    const packages = packageRows(settings);
    jsonOut(res, 200, {
      agentDir: PI_AGENT_DIR,
      settingsFile: PI_SETTINGS_FILE,
      extensions: extensions, skills: skills, packages: packages,
      skillRoots: skillRootsInfo,
      counts: { extensions: extensions.length, skills: skills.length, packages: packages.length },
    });
    return;
  }

  if (req.method === 'POST' && only === '/api/pi-extensions/toggle') {
    let body = '';
    req.on('data', (c?: any) => { body += c; if (body.length > 1 << 20) req.destroy(); });
    req.on('end', () => {
      let j: any = null; try { j = JSON.parse(body || '{}'); } catch { j = null; }
      const kind = j && String(j.type || '');
      if (!j || !RESOURCE_ARRAYS[kind] || typeof j.enabled !== 'boolean') {
        return jsonOut(res, 400, { error: 'need {type: "extensions"|"skills", name, enabled}' });
      }
      const name = safeResourceName(j.name);
      const source = j.source === 'agents' ? 'agents' : 'local';
      if (j.source === 'builtin' && kind === 'extensions') {
        const b = BUILTIN_EXTENSIONS.find((x?: any) => x.name === String(j.name || '').trim() || x.file === String(j.name || '').trim());
        if (!b) return jsonOut(res, 400, { error: 'no such built-in extension' });
        const settings = readPiSettings();
        if (!settings.webui || typeof settings.webui !== 'object') settings.webui = {};
        const set = new Set<string>(disabledBuiltins(settings));
        if (j.enabled) set.delete(b.file); else set.add(b.file);
        settings.webui.disabledBuiltinExtensions = [...set];
        try { writePiSettings(settings); }
        catch (e: any) { return jsonOut(res, 500, { error: 'could not write settings.json: ' + e.message }); }
        return jsonOut(res, 200, { ok: true, name: b.name, rel: b.file, enabled: j.enabled, settingsFile: PI_SETTINGS_FILE });
      }
      const full = name ? resourcePath(kind, name, source) : null;
      if (!full || !fs.existsSync(full)) return jsonOut(res, 400, { error: 'no such resource' });
      const rel = kind + '/' + name;
      const settings = readPiSettings();
      settings[RESOURCE_ARRAYS[kind]] = setResourceOverride(settings[RESOURCE_ARRAYS[kind]], rel, j.enabled);
      // A list that is back to nothing has no reason to stay in the file.
      if (Array.isArray(settings[RESOURCE_ARRAYS[kind]]) && settings[RESOURCE_ARRAYS[kind]].length === 0) {
        delete settings[RESOURCE_ARRAYS[kind]];
      }
      try { writePiSettings(settings); }
      catch (e: any) { return jsonOut(res, 500, { error: 'could not write settings.json: ' + e.message }); }
      jsonOut(res, 200, { ok: true, name: name, rel: rel, enabled: j.enabled, settingsFile: PI_SETTINGS_FILE });
    });
    return;
  }

  if (req.method === 'POST' && only === '/api/pi-extensions/delete') {
    let body = '';
    req.on('data', (c?: any) => { body += c; if (body.length > 1 << 20) req.destroy(); });
    req.on('end', () => {
      let j: any = null; try { j = JSON.parse(body || '{}'); } catch { j = null; }
      const kind = j && String(j.type || '');
      if (!j || !RESOURCE_ARRAYS[kind]) return jsonOut(res, 400, { error: 'need {type: "extensions"|"skills", name}' });
      const name = safeResourceName(j.name);
      // Only the agent dir's own skills can be removed here. ~/.agents is
      // shared with other tools (the pi CLI reads it too), and a project skill
      // is the project's file - neither is this tab's to delete.
      const source = j.source === 'agents' ? 'agents' : 'local';
      if (kind === 'skills' && source !== 'local') {
        return jsonOut(res, 400, { error: 'only a skill in the agent dir can be removed from here' });
      }
      const full = name ? resourcePath(kind, name, source) : null;
      if (!full || !fs.existsSync(full)) return jsonOut(res, 400, { error: 'no such resource' });
      try { fs.rmSync(full, { recursive: true, force: true }); }
      catch (e: any) { return jsonOut(res, 500, { error: 'could not remove it: ' + e.message }); }
      const settings = readPiSettings();
      settings[RESOURCE_ARRAYS[kind]] = setResourceOverride(settings[RESOURCE_ARRAYS[kind]], kind + '/' + name, null);
      if (Array.isArray(settings[RESOURCE_ARRAYS[kind]]) && settings[RESOURCE_ARRAYS[kind]].length === 0) {
        delete settings[RESOURCE_ARRAYS[kind]];
      }
      try { writePiSettings(settings); } catch { /* it is gone either way */ }
      jsonOut(res, 200, { ok: true, removed: full });
    });
    return;
  }

  if (req.method === 'POST' && only === '/api/pi-extensions/package') {
    let body = '';
    req.on('data', (c?: any) => { body += c; if (body.length > 1 << 20) req.destroy(); });
    req.on('end', () => {
      let j: any = null; try { j = JSON.parse(body || '{}'); } catch { j = null; }
      const action = j && String(j.action || '');
      const source = j && typeof j.source === 'string' ? j.source.trim() : '';
      if (!j || !['add', 'remove', 'disable', 'enable'].includes(action)) {
        return jsonOut(res, 400, { error: 'need {action: "add"|"remove"|"disable"|"enable", source}' });
      }
      if (!source || source.length > 300) return jsonOut(res, 400, { error: 'need a source' });
      /* A source beginning with "-" is read by npm as a flag rather than a package
       * once pi installs it, so it is refused here rather than stored and refused
       * later by something that does not know what it is looking at. */
      if (source.startsWith('-')) return jsonOut(res, 400, { error: 'a package source cannot start with "-"' });
      if (/[\u0000-\u001f]/.test(source)) return jsonOut(res, 400, { error: 'a package source cannot contain control characters' });
      const settings = readPiSettings();
      const list = Array.isArray(settings.packages) ? settings.packages.slice() : [];
      const idx = list.findIndex((p?: any) => packageSourceOf(p) === source);
      let removedPath: any = null;
      if (action === 'remove') {
        if (idx < 0) return jsonOut(res, 404, { error: 'that package is not in the list' });
        try { removedPath = removePackageInstall(source); }
        catch (e: any) { return jsonOut(res, 500, { error: 'could not delete the installed package: ' + e.message }); }
        list.splice(idx, 1);
        if (settings.webui && typeof settings.webui === 'object' && settings.webui.disabledPackageEntries) {
          delete settings.webui.disabledPackageEntries[source];
          if (!Object.keys(settings.webui.disabledPackageEntries).length) delete settings.webui.disabledPackageEntries;
          if (!Object.keys(settings.webui).length) delete settings.webui;
        }
        settings.packages = list;
      } else if (action === 'add') {
        if (idx >= 0) return jsonOut(res, 409, { error: 'that package is already listed' });
        list.push(source);
        settings.packages = list;
      } else {
        if (idx < 0) return jsonOut(res, 404, { error: 'that package is not in the list' });
        if (action === 'disable') {
          if (!packageDisabled(list[idx])) {
            if (!settings.webui || typeof settings.webui !== 'object' || Array.isArray(settings.webui)) settings.webui = {};
            if (list[idx] && typeof list[idx] === 'object' && !Array.isArray(list[idx])) {
              if (!settings.webui.disabledPackageEntries || typeof settings.webui.disabledPackageEntries !== 'object') settings.webui.disabledPackageEntries = {};
              settings.webui.disabledPackageEntries[source] = list[idx];
            }
            list[idx] = { source, autoload: false };
          }
        } else {
          const saved = settings.webui && settings.webui.disabledPackageEntries && settings.webui.disabledPackageEntries[source];
          if (saved && typeof saved === 'object') {
            list[idx] = saved;
            delete settings.webui.disabledPackageEntries[source];
            if (!Object.keys(settings.webui.disabledPackageEntries).length) delete settings.webui.disabledPackageEntries;
            if (!Object.keys(settings.webui).length) delete settings.webui;
          } else if (list[idx] && typeof list[idx] === 'object' && !Array.isArray(list[idx])) {
            const copy = { ...list[idx] };
            delete copy.autoload;
            list[idx] = Object.keys(copy).some((k: any) => k !== 'source') ? copy : source;
          } else {
            list[idx] = source;
          }
        }
        settings.packages = list;
      }
      if (Array.isArray(settings.packages) && settings.packages.length === 0) delete settings.packages;
      try { writePiSettings(settings); }
      catch (e: any) { return jsonOut(res, 500, { error: 'could not write settings.json: ' + e.message }); }
      jsonOut(res, 200, {
        ok: true, packages: packageRows(settings), enabled: action === 'disable' ? false : true,
        removedFiles: removedPath || null,
        note: action === 'add' ? 'listed in settings.json - pi fetches it the next time it starts, not from here' : undefined,
      });
    });
    return;
  }

  res.writeHead(405).end();
  return;
}

if (req.url.startsWith('/api/pi-agents')) {
  const only = req.url.split('?')[0];
  if (req.method === 'GET' && only === '/api/pi-agents') {
    const files = agentContextFiles().map((f?: any) => {
      let content = '';
      try { content = fs.readFileSync(f.path, 'utf8'); } catch { /* unreadable */ }
      return Object.assign({}, f, {
        content: f.writable ? content : content.slice(0, 20000),
        truncated: !f.writable && content.length > 20000,
        bytes: content.length,
      });
    });
    jsonOut(res, 200, { global: files[0], files: files, workspace: WORKSPACE_DIR });
    return;
  }
  if (req.method === 'POST' && only === '/api/pi-agents') {
    let body = '';
    req.on('data', (c?: any) => { body += c; if (body.length > 4 << 20) req.destroy(); });
    req.on('end', () => {
      let j: any = null; try { j = JSON.parse(body || '{}'); } catch { j = null; }
      if (!j || typeof j.content !== 'string') return jsonOut(res, 400, { error: 'need {content}' });
      if (j.content.length > 4 * 1024 * 1024) return jsonOut(res, 413, { error: 'too large' });
      try {
        if (j.content.trim() === '') { try { fs.rmSync(PI_AGENTS_FILE, { force: true }); } catch { /* gone */ } }
        else {
          // Written beside and renamed: a half-written AGENTS.md is worse than
          // the old one.
          const tmp = `${PI_AGENTS_FILE}.${process.pid}.tmp`;
          fs.writeFileSync(tmp, j.content, 'utf8');
          fs.renameSync(tmp, PI_AGENTS_FILE);
        }
      } catch (e: any) { return jsonOut(res, 500, { error: 'could not write it: ' + e.message }); }
      jsonOut(res, 200, { ok: true, path: PI_AGENTS_FILE, bytes: j.content.length });
    });
    return;
  }
  res.writeHead(405).end();
  return;
}


  if (req.url.startsWith('/api/pi-providers')) {
    if (req.method === 'GET') {
      const file = readModelsFile();
      const providers: Record<string, any> = {};
      for (const [id, p] of Object.entries(file.providers || {}) as [string, any][]) {
        providers[id] = {
          name: p.name || null,
          baseUrl: p.baseUrl || null,
          api: p.api || null,
          hasApiKey: !!p.apiKey,
          apiKey: maskKey(p.apiKey),
          models: (p.models || []).map((m?: any) => (typeof m === 'string' ? { id: m } : m)),
        };
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ file: PI_MODELS_FILE, providers }));
      return;
    }
    if (req.method === 'DELETE') {
      const id = new URL(req.url, 'http://x').searchParams.get('id') || '';
      if (!PROVIDER_ID_RE.test(id)) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid provider id' }));
        return;
      }
      const file = readModelsFile();
      if (!(file.providers && file.providers[id])) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `provider "${id}" not found` }));
        return;
      }
      delete file.providers[id];
      try {
        writeModelsFile(file);
      } catch (e: any) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `write failed: ${e.message}` }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, file: PI_MODELS_FILE, removed: id }));
      return;
    }
    if (req.method === 'POST') {
      let body = '';
      req.on('data', (c?: any) => { body += c; if (body.length > 1024 * 1024) req.destroy(); });
      req.on('end', () => {
        try {
          const b = JSON.parse(body || '{}');
          const id = String(b.id || '').trim();
          // Base URL, not the chat endpoint: people paste
          // .../chat/completions from provider docs, and pi appends the
          // endpoint itself, so saving that unchanged made the provider fail.
          const baseUrl = normalizeProviderBaseUrl(String(b.baseUrl || '').trim());
          const api = String(b.api || '');
          const apiKey = b.apiKey != null ? String(b.apiKey).trim() : '';
          if (!PROVIDER_ID_RE.test(id)) throw new Error('provider id must be 1-64 chars: letters, digits, . _ -');
          let u: any;
          try { u = new URL(baseUrl); } catch { throw new Error('base URL is not a valid URL'); }
          if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('base URL must be http or https');
          if (!ALLOWED_APIS.has(api)) throw new Error(`unsupported api "${api}"`);
          const models: any[] = [];
          if (b.models != null) {
            if (!Array.isArray(b.models)) throw new Error('models must be an array');
            for (const m of b.models.slice(0, 500)) {
              const mid = typeof m === 'string' ? m.trim() : (m && String(m.id || '').trim());
              if (!mid) continue;
              const src = typeof m === 'string' ? { id: mid } : { ...m };
              const clean: Record<string, any> = {};
              for (const f of MODEL_FIELDS) if (src[f] !== undefined) clean[f] = src[f];
              if (Array.isArray(clean.input)) {
                const input = [...new Set(clean.input.filter((x?: any) => x === 'text' || x === 'image'))];
                if (input.length) clean.input = input; else delete clean.input;
              }
              if (clean.thinkingLevelMap && typeof clean.thinkingLevelMap === 'object') {
                const map: Record<string, any> = {};
                for (const level of ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']) {
                  const v = clean.thinkingLevelMap[level];
                  if (typeof v === 'string' || v === null) map[level] = v;
                }
                if (Object.keys(map).length) clean.thinkingLevelMap = map; else delete clean.thinkingLevelMap;
              }
              if (typeof b.reasoning === 'boolean') clean.reasoning = b.reasoning;
              models.push(clean);
            }
          }
          const provider: Record<string, any> = { baseUrl: u.toString().replace(/\/$/, ''), api };
          if (b.name) provider.name = String(b.name).trim();
          if (apiKey) provider.apiKey = apiKey;
          if (models.length) provider.models = models;
          if (b.compat && typeof b.compat === 'object') provider.compat = b.compat;

          const file = readModelsFile();
          if (!file.providers || typeof file.providers !== 'object') file.providers = {};
          const previous = file.providers[id];
          // Editing an existing provider with an empty Models box means "keep
          // the models"; it is also how an older provider gets the thinking
          // flag applied without retyping every id.
          if (!models.length && previous && Array.isArray(previous.models) && previous.models.length) {
            provider.models = previous.models.map((m?: any) => {
              const copy = typeof m === 'string' ? { id: m } : { ...m };
              if (typeof b.reasoning === 'boolean') copy.reasoning = b.reasoning;
              return copy;
            });
          }
          // Blank key on an existing provider keeps its current key. A brand
          // new custom provider with no key would have no usable auth method at
          // all in pi 1.1 (get_available_models omits it, so the picker showed
          // "No models reported yet" although the provider row counted its
          // models). A dummy key is what pi's own docs recommend for a keyless
          // local endpoint such as Ollama/llama.cpp.
          if (!apiKey && previous && previous.apiKey) {
            provider.apiKey = previous.apiKey;
          }
          if (!provider.apiKey) provider.apiKey = 'local';
          file.providers[id] = provider;
          writeModelsFile(file);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, file: PI_MODELS_FILE, id }));
        } catch (e: any) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: e.message }));
        }
      });
      return;
    }
    res.writeHead(405).end();
    return;
  }

  serveStatic(req, res);
  }

  return { match, handle };
};
