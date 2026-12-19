/*
 * Instances: the switcher, remote mode and the local bridge discovery.
 *
 * Split out of app.js (issue #54). Loaded before app.js; the names stay
 * global, so nothing else changed. Behaviour is unchanged.
 */
import { S, api, clearReconnectTimer, connect, loadRemoteLook, notifyTurnDone } from '@/app';
import { renderQueue } from '@/goals';
import { avatarStillSrc, isVideoSrc, releaseVideosIn } from '@/media';
import { askDialog } from '@/menus';
import { closeMenu, openMenu, openMenuEl } from '@/model-menu';
import { syncSessionHighlight } from '@/sessions';
import { SET, saveSettings } from '@/settings-state';
import { noticeOn } from '@/settings-store';
import { applySettings } from '@/settings-ui';
import { updateStreamUi, updateViewBanner } from '@/stream';
import { updateSubagentsBtn } from '@/subagents';
import { toast } from '@/toasts';
import { $, cssEscape, el } from '@/util';

/* ── instances ────────────────────────────────────────────────────────────
 * Other pi agents (other machines, or a second bridge on this one) in the
 * sidebar. Switching opens that instance's own WebUI, so its name, picture and
 * every other setting stay with it - each bridge keeps its own settings file.
 * The dot comes from /api/health, the one endpoint that answers cross-origin. */
/* Bridges found running on this machine (issue #57). The page is served by the
 * local bridge, so this stays a direct call even while looking at a remote
 * instance: what it finds is what is running *here*. */
export let localInstances: any[] = [];
export let localInstancesAt = 0;
export let localInstancesSig = '';
export let instanceMenuAnchor: any = null;
/* Bridges this UI started (issue #79). The menu shows a stop control on those
 * and only those - a bridge started from a terminal is not ours to kill. */
export let startedInstances: any[] = [];
export let startedInstancesAt = 0;
export let startedInstancesSig = '';

export async function refreshStartedInstances(force?: any) : Promise<any> {
  const now = Date.now();
  if (!force && startedInstancesAt && now - startedInstancesAt < 10000) return startedInstances;
  startedInstancesAt = now;
  try {
    const d: any = await fetch(api('/api/local-started'), { cache: 'no-store' }).then((r?: any) => r.json());
    const list = (d && d.started) || [];
    const sig = JSON.stringify(list.map((r?: any) => [r.port, r.running]));
    startedInstances = list;
    if (sig !== startedInstancesSig) {
      startedInstancesSig = sig;
      if (openMenuEl && openMenuEl._instances && instanceMenuAnchor) openInstanceMenu(instanceMenuAnchor, true);
    }
  } catch { /* older bridge: no start/stop here */ }
  return startedInstances;
}

/* The record for a bridge URL's port, when this UI started it. */
export function startedForUrl(url?: any) {
  let port: any = null;
  try { const u = new URL(url); port = Number(u.port || (u.protocol === 'https:' ? 443 : 80)); } catch { return null; }
  return startedInstances.find((r?: any) => Number(r.port) === port) || null;
}

const startingInstances: Set<any> = new Set();
export async function startInstance(instance?: any) : Promise<any> {
  const key = instance != null ? `i:${instance}` : 'new';
  if (startingInstances.has(key)) return null;   // a double click must not launch twice
  startingInstances.add(key);
  try {
    const body = instance ? JSON.stringify({ instance }) : '{}';
    const d: any = await fetch(api('/api/start-instance'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body }).then((r?: any) => r.json());
    if (!d.ok) throw new Error(d.error || 'could not start');
    if (d.alreadyRunning) {
      toast(`Instance ${d.instance} is already running on port ${d.port}`);
      await refreshStartedInstances(true);
      await refreshLocalInstances(true);
      if (openMenuEl && openMenuEl._instances && instanceMenuAnchor) openInstanceMenu(instanceMenuAnchor, true);
      return d;
    }
    toast(`${instance ? 'Restarting' : 'Starting'} instance ${d.instance} on port ${d.port}…`);
    // It takes a moment: the launcher starts a bridge, which starts an agent.
    for (let i = 0; i < 40; i++) {
      await new Promise((r?: any) => setTimeout(r, 500));
      const found: any = await refreshLocalInstances(true);
      if (found.some((x?: any) => Number(x.port) === Number(d.port))) { toast(`Instance ${d.instance} is up on port ${d.port}`); break; }
    }
    await refreshStartedInstances(true);
    if (openMenuEl && openMenuEl._instances && instanceMenuAnchor) openInstanceMenu(instanceMenuAnchor, true);
    return d;
  } catch (e: any) {
    toast(`Could not start it: ${e.message}`, 'error');
  } finally {
    startingInstances.delete(key);
  }
}

export async function stopInstance(rec?: any) : Promise<any> {
  if (!rec) return;
  const yes: any = await askDialog({
    title: `Stop the agent on port ${rec.port}?`,
    body: 'It was started from this UI; whatever it is doing right now is lost.',
    okLabel: 'stop',
    danger: true,
  });
  if (!yes) return;
  try {
    const d: any = await fetch(api('/api/stop-instance'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ port: rec.port }) }).then((r?: any) => r.json());
    if (!d.ok) throw new Error(d.error || 'could not stop');
    toast(`Stopped the agent on port ${rec.port}`);
    await refreshStartedInstances(true);
    await refreshLocalInstances(true);
    if (openMenuEl && openMenuEl._instances && instanceMenuAnchor) openInstanceMenu(instanceMenuAnchor, true);
  } catch (e: any) {
    toast(`Could not stop it: ${e.message}`, 'error');
  }
}

export async function refreshLocalInstances(force?: any) : Promise<any> {
  const now = Date.now();
  if (!force && localInstancesAt && now - localInstancesAt < 10000) return localInstances;
  localInstancesAt = now;
  try {
    const d: any = await fetch('/api/local-instances', { cache: 'no-store' }).then((r?: any) => r.json());
    const list = (d && d.instances) || [];
    const sig = JSON.stringify(list);
    localInstances = list;
    if (sig !== localInstancesSig) {
      localInstancesSig = sig;
      // The menu is open: redraw it once with the new rows. Guarded by the
      // signature, so this settles instead of reopening forever.
      if (openMenuEl && openMenuEl._instances && instanceMenuAnchor) openInstanceMenu(instanceMenuAnchor, true);
    }
  } catch { /* older bridge: no discovery - the list itself still works */ }
  return localInstances;
}

/* Add a bridge found on this machine and look at it. One click is the point:
 * the address was only ever something to copy from a terminal. */
export async function addFoundInstance(found?: any) : Promise<any> {
  const inst: Record<string, any> = { id: `i${Date.now().toString(36)}`, name: found.name || String(found.url).replace(/^https?:\/\//, ''), url: found.url };
  if (!allInstances().some((i?: any) => i.url === inst.url)) {
    SET.instances = [...(SET.instances || []), inst];
    // The proxy only forwards to origins this bridge knows about, so wait for
    // its settings copy before switching into it.
    await saveSettings();
  }
  if (noticeOn('noticeInstanceSwitch')) toast(`${inst.name} added — switching`);
  enterRemoteMode(inst);
}

export function localInstance() { return { id: 'local', name: (SET.agentName || '').trim() || 'this machine', url: location.origin }; }
export function sameInstanceUrl(a?: any, b?: any) {
  try { return new URL(String(a || '')).origin === new URL(String(b || '')).origin; } catch { return false; }
}

/* A fast liveness check for one instance before deciding whether a switcher
 * click means "switch" or "start". The cached poll can be up to 8 seconds old,
 * and a stale stopped record must not send the click to the start handler. */
export async function instanceResponds(url?: any) : Promise<boolean> {
  if (!url) return false;
  try {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 900);
    const r: any = await fetch(`${String(url).replace(/\/$/, '')}/api/health`, { signal: ctl.signal, cache: 'no-store' });
    clearTimeout(t);
    if (!r.ok) return false;
    const d: any = await r.json();
    return !!(d && d.ok);
  } catch { return false; }
}

async function switchOrStartInstance(inst?: any, rec?: any) : Promise<any> {
  if (!inst) return;
  if (await instanceResponds(inst.url)) return enterRemoteMode(inst);
  return startInstance(rec && rec.instance);
}

export function allInstances() {
  const out: any[] = [localInstance()];
  for (const i of SET.instances || []) if (i && i.url) out.push(i);
  return out;
}
export function instanceStatus(url?: any) {
  return S.instanceStatus[url === location.origin ? 'local' : url] || null;
}

let instanceFastPoll: any = null;
function scheduleFastInstancePoll() {
  if (instanceFastPoll) return;
  instanceFastPoll = setTimeout(() => {
    instanceFastPoll = null;
    // Deliberately no visibility check: a hidden/minimised window is exactly
    // when another instance's finish notification matters most.
    pollInstances().catch(() => {});
  }, 1500);
}

export async function pollInstances() : Promise<any> {
  refreshLocalInstances().catch(() => {});
  const activeKey = S.remote || 'local';
  let anotherBusy = false;
  await Promise.all(allInstances().map(async (inst?: any) => {
    const key = inst.url === location.origin ? 'local' : inst.url;
    const prev = S.instanceStatus[key] || null;
    let next: any;
    try {
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), 4000);
      const d: any = await fetch(`${inst.url}/api/health`, { signal: ctl.signal, cache: 'no-store' }).then((r?: any) => r.json());
      clearTimeout(t);
      next = { ok: !!d.ok, busy: !!d.busy, name: d.name || null, at: Date.now() };
    } catch {
      next = { ok: false, busy: false, name: null, at: Date.now() };
    }
    S.instanceStatus[key] = next;
    if (next.ok && next.busy && key !== activeKey) anotherBusy = true;
    /* An agent on an instance you are NOT looking at just finished a turn:
     * tell the reader (and play the completion sound, per the same settings as
     * the foreground turn). The active instance announces its own settle over
     * its socket, so it is excluded here. */
    if (prev && prev.ok && prev.busy && next.ok && !next.busy && key !== activeKey) {
      const card = S.instanceCards[inst.url];
      const display = (card && card.name) || inst.name || (key === 'local' ? ((SET.agentName || '').trim() || 'pi') : key);
      notifyTurnDone({
        name: display,
        session: next.name || prev.name || '',
        tag: `piwebui-done-${key}`,
        onClick: key === 'local' ? () => exitRemoteMode() : () => enterRemoteMode(inst),
      });
    }
  }));
  updateInstanceBtn();
  if (openMenuEl && openMenuEl._instances) refreshInstanceMenuInPlace(openMenuEl);
  if (anotherBusy) scheduleFastInstancePoll();
}

/* The other instance's name and picture, for the switcher. /api/instance-card
 * answers cross-origin (like /api/health), so this works before switching. */
/* Asking each instance who it is. Concurrent calls share one round of requests:
 * the menu, the poll and the switcher itself all want this, and a call that
 * triggers another call is how this turned into an endless fetch loop (Firefox
 * said so out loud, and the page had to be closed). */
export let instanceCardsPromise: any = null;
export function refreshInstanceCards() {
  if (instanceCardsPromise) return instanceCardsPromise;
  instanceCardsPromise = loadInstanceCards().finally(() => { instanceCardsPromise = null; });
  return instanceCardsPromise;
}

export async function loadInstanceCards() : Promise<any> {
  await Promise.all(allInstances().map(async (inst?: any) => {
    if (inst.url === location.origin) return;
    try {
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), 4000);
      // Through *this* bridge's proxy, not straight at the other machine: a direct
      // cross-origin fetch needs that bridge to send the right header, and an older
      // one (or a machine behind anything) simply never answers - which is why the
      // other instance's picture was missing from the switcher while switching to
      // it showed the picture fine (that path already went through the proxy).
      const via = api(`/proxy/${encodeURIComponent(inst.url)}/api/instance-card`);
      const d: any = await fetch(via, { signal: ctl.signal, cache: 'no-store' }).then((r?: any) => r.json());
      clearTimeout(t);
      if (d && d.ok) S.instanceCards[inst.url] = d;
      // The card may carry no picture at all (nothing set there, or an older
      // bridge): fall back to that instance's settings, through the proxy.
      if (d && d.ok && !d.avatar && S.remote === inst.url) loadRemoteLook().catch(() => {});
    } catch { /* unreachable: keep whatever we had */ }
  }));
}

export function instanceAvatar(inst?: any) {
  if (!inst) return null;
  if (inst.url === location.origin) {
    const own = SET.avatar || null;
    // the same rule as below: these rows are <img>s
    return own && isVideoSrc(own) ? avatarStillSrc(own) : own;
  }
  const card = S.instanceCards[inst.url];
  const src = (card && card.avatar) || inst.avatar || null;
  if (!src) return null;
  // A picture stored on the other machine is a relative "/api/bg-file?name=..."
  // URL, which this page would ask *this* machine for - that is the broken image
  // in the instance list. Anything not already inline goes through the proxy, so
  // the local bridge fetches it (and an old remote, or one whose media route
  // needs a header, still shows up).
  let url: any = null;
  if (/^(data:|blob:)/i.test(src)) url = src;
  else if (/^https?:/i.test(src)) {
    try { const u = new URL(src); url = `/proxy/${encodeURIComponent(inst.url)}${u.pathname}${u.search}`; } catch { /* odd url */ }
  }
  if (!url) url = `/proxy/${encodeURIComponent(inst.url)}${src.startsWith('/') ? src : `/${src}`}`;
  // These rows draw an <img>, and an <img> cannot show a video: a video pfp is
  // what produced the broken image in the instance list. Use the still frame the
  // avatar code captures (and re-draws once it exists).
  return isVideoSrc(url) ? avatarStillSrc(url) : url;
}

export function updateInstanceBtn() {
  const btn = $('btn-instance');
  if (!btn) return;
  const nameEl = $('instance-name');
  const subEl = $('instance-sub');
  const cur = S.remote ? (S.remoteName || S.remote) : ((SET.agentName || '').trim() || 'this machine');
  if (nameEl) nameEl.textContent = cur;
  const st = instanceStatus(S.remote || location.origin);
  if (subEl) {
    const others = allInstances().length - 1;
    subEl.textContent = S.remote
      ? (st && st.busy ? 'another instance · working' : st && st.ok === false ? 'another instance · unreachable' : 'another instance')
      : `this machine${others ? ` · ${others} other${others > 1 ? 's' : ''}` : ''}`;
  }
  btn.title = S.remote
    ? `Looking at ${cur} — click to switch back or elsewhere`
    : 'pi agent instances - click to switch or add another one';
  btn.classList.toggle('remote', !!S.remote);
  updateRemoteBanner();
}

/* ── looking at another instance without leaving this one ─────────────────
 * The local bridge proxies to it (/proxy/<origin>/...), so the page stays on this
 * origin: the switcher keeps working even when that machine is off, which is the
 * difference between a dead end and a click back. */
export async function enterRemoteMode(inst?: any) : Promise<any> {
  if (!inst) return;
  if (inst.url === location.origin) return exitRemoteMode();
  let origin: any;
  try { origin = new URL(inst.url).origin; } catch { toast('That instance URL does not look right', 'error'); return; }
  S.remote = origin;
  S.remoteName = inst.name || origin;
  try { sessionStorage.setItem('piwebui-remote', JSON.stringify({ url: origin, name: S.remoteName })); } catch { /* private mode */ }
  closeMenu();
  /* Entering and leaving remote mode is an instance switch, so it follows the
   * same switch as picking an instance. Both directions: announcing one and not
   * the other would leave the reader unable to tell which machine they were on. */
  if (noticeOn('noticeInstanceSwitch')) {
    toast(`Looking at ${S.remoteName} (through this machine)`);
  }
  await reloadForInstance();
}

export function exitRemoteMode() {
  if (!S.remote) return;
  S.remote = null;
  S.remoteName = null;
  try { sessionStorage.removeItem('piwebui-remote'); } catch { /* ignore */ }
  if (noticeOn('noticeInstanceSwitch')) toast('Back to this machine');
  reloadForInstance();
}

/* Everything on screen comes from whichever instance we are looking at, so the
 * socket is reopened (through the proxy) and the whole UI re-read.
 *
 * The socket *is* the agent connection, and it used to be closed through a name
 * that does not exist here - so the old (local) socket stayed open, connect()
 * saw an open socket and did nothing, and from then on the HTTP calls went to the
 * new instance while every RPC still went to the old agent. That is what made
 * "+ new" create the session on the wrong machine. Closing S.ws and clearing it
 * first is the whole fix for that; the rest is dropping the state that belonged
 * to the instance we just left. */
/* A page viewing another instance still needs to keep its *local* agent alive.
 * The bridge kills the agent when the last WebSocket closes, and switching
 * instances closes the only socket. This second, deliberately dumb socket is
 * ignored for UI events but keeps the local bridge's client count above zero,
 * so running an agent on the remote instance cannot stop the one here (#286). */
function ensureLocalKeepalive() {
  const cur = S.localKeepalive;
  if (cur && (cur.readyState === WebSocket.OPEN || cur.readyState === WebSocket.CONNECTING)) return;
  try {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${location.host}/ws`);
    S.localKeepalive = ws;
    ws.onmessage = () => { /* local events are not shown while remote */ };
    ws.onerror = () => { /* close follows */ };
    ws.onclose = () => { if (S.localKeepalive === ws) S.localKeepalive = null; };
  } catch { S.localKeepalive = null; }
}

function releaseLocalKeepalive() {
  const ws = S.localKeepalive;
  S.localKeepalive = null;
  try { if (ws) { ws.onclose = null; ws.close(); } } catch { /* already gone */ }
}
window.addEventListener('pagehide', releaseLocalKeepalive);

export async function reloadForInstance() : Promise<any> {
  // Every switch gets a fresh generation: callbacks, sockets and fetches from
  // the instance we are leaving check it and drop their result.
  S.instanceGen = (S.instanceGen || 0) + 1;
  clearReconnectTimer();
  if (S.remote) ensureLocalKeepalive();
  const oldWs = S.ws;
  S.ws = null;
  if (oldWs) {
    try { oldWs.onopen = null; oldWs.onmessage = null; oldWs.onclose = null; oldWs.onerror = null; oldWs.close(); } catch { /* already gone */ }
  }
  // Cancel a transcript load and every RPC still in flight for the old instance.
  try { if (S.historyAbort) S.historyAbort.abort(); } catch { /* already gone */ }
  S.historyAbort = null;
  S.historyGen = (S.historyGen || 0) + 1;
  S.historyPartial = false;
  S.renderInto = null;
  for (const [id, p] of (S.pending || new Map())) {
    S.pending.delete(id);
    try { p.reject(new Error('switched instance')); } catch { /* settled */ }
  }
  // Drop everything that belonged to the instance we just left.
  S.remoteLook = null;
  S.viewSession = null;
  S.viewSubagent = null;
  S.subagents = new Map();
  S.subagentsFor = null;
  S.sessionsList = [];
  S.sessionsSig = null;
  S.pendingSession = null;
  S.scanErrorShown = null;
  S.forkEntries = [];
  S.assistantEntries = [];
  S.compactionMarks = [];
  S.compactionLive = null;
  S.compacting = false;
  S.compactionAway = false;
  S.compactionSession = null;
  S.compactionQueue = [];
  S.ctxStats = null;
  S.ctxDisplayTokens = null;
  S.ctxBaseTokens = null;
  S.ctxTurnPeak = 0;
  S.ctxWindow = null;
  S.commands = [];
  S.builtinCommands = [];
  S.models = [];
  S.levels = [];
  S.tokPerChar = null;
  S.favSource = '';
  S.lastCompaction = null;
  S.lastAutoContinueAt = 0;
  S.outputSeq = 0;
  S.compactionSeq = 0;
  S.userStopped = false;
  S.forkable = [];
  S.subagentViewCount = 0;
  S.attachments = [];
  try {
    const attachBox = $('attachments');
    if (attachBox) { attachBox.replaceChildren(); attachBox.classList.add('hidden'); }
    const modelSel = $('model-select');
    if (modelSel) modelSel.replaceChildren();
    const thinkSel = $('thinking-select');
    if (thinkSel) thinkSel.replaceChildren();
  } catch { /* UI not built yet */ }
  S.totals = { read: 0, write: 0 };
  S.lastTurn = null;
  S.lastRun = null;
  S.runStartTs = null;
  S.runMs = null;
  S.agentBusy = null;
  S.state = {};
  S.queue = { steering: [], followUp: [] };
  S.isStreaming = false;
  S.turnEnded = true;
  S.turnFinalised = false;
  S.pendingRefResults = [];
  S.msgTiming = new Map();
  S.editMode = null;
  document.body.classList.remove('compacting');
  // The streaming message - and the parked DOM of the instance we are leaving -
  // must go with it. Keeping S.live meant the *old* agent's half-written answer
  // was re-attached to the new instance's chat (refreshMessages restores the
  // parked fragment) and kept being updated, so it looked like the other machine's
  // agent was typing into this conversation.
  try { if (S.live && S.live.root) releaseVideosIn(S.live.root); } catch { /* not rendered yet */ }
  try {
    if (S.liveDetached && S.liveDetached.frag) {
      S.liveDetached.frag.childNodes.forEach((n?: any) => releaseVideosIn(n));
      S.liveDetached.frag.replaceChildren();
    }
  } catch { /* nothing parked */ }
  S.live = null;
  S.liveDetached = null;
  S.toolCards = new Map();
  S.bashCards = new Map();
  try { $('chat').replaceChildren(); } catch { /* nothing rendered yet */ }
  try { renderQueue(); updateStreamUi(); updateViewBanner(); } catch { /* not wired yet */ }
  updateSubagentsBtn();
  syncSessionHighlight();
  // Apply the local/instance card look now; the remote settings fetch runs in
  // the background so it can never hold the socket and transcript hostage.
  applySettings();
  updateInstanceBtn();
  connect();
  if (S.remote) loadRemoteLook().catch(() => {});
  /* Back on this machine: the keepalive is still the only client this bridge has
   * until the socket above is open, so release it from the new socket's own
   * onopen rather than before it. */
  if (!S.remote && S.ws) {
    const ws = S.ws;
    const onOpen = ws.onopen;
    ws.onopen = (ev?: any) => {
      try { if (onOpen) onOpen(ev); } finally { releaseLocalKeepalive(); }
    };
  }
}

export function updateRemoteBanner() {
  const b = $('remote-banner');
  if (!b) return;
  if (!S.remote) {
    if (!b.classList.contains('hidden')) b.classList.add('hidden');
    if (b.dataset.sig) { b.replaceChildren(); delete b.dataset.sig; }
    return;
  }
  const st = instanceStatus(S.remote);
  // The socket is the honest signal here: an instance that is switched off has no
  // status to read (it never appears in the poll), but there is nothing connected.
  const down = (!S.ws || S.ws.readyState !== 1) || (st && st.ok === false);
  const sig = `${S.remote}
${S.remoteName || ''}
${down ? 1 : 0}`;
  // Status polling runs continuously. Rebuilding an identical banner on every
  // poll killed an in-progress text selection and made the line feel unstable;
  // only touch the DOM when what it says actually changes.
  if (b.dataset.sig === sig && b.firstChild) return;
  b.dataset.sig = sig;
  b.classList.remove('hidden');
  b.replaceChildren();
  b.appendChild(el('span', null,
    `Looking at “${S.remoteName || S.remote}” — sessions, chat and models are that machine's.`
    + (down ? ' It is not answering right now.' : '')));
  const back = el('button', 'btn small', 'switch back to this machine');
  back.onclick = () => exitRemoteMode();
  b.appendChild(back);
}

/* The start control the menu rows carry for a bridge this UI stopped (#119). */
export function startInstanceButton(rec?: any) {
  const b = el('button', 'btn small', 'start');
  b.title = `Start instance ${rec.instance} again - port ${rec.port}, its own home`;
  b.dataset.startInstance = String(rec.instance);
  return b;
}

/* Forget a stopped instance's record. The home (sessions, auth, settings) stays
 * on disk - deleting it is a separate, explicit question (issue #119). */
export function forgetInstanceButton(rec?: any) {
  const b = el('button', 'btn small', 'forget');
  b.title = `Forget instance ${rec.instance} (its home stays on disk)`;
  b.dataset.forgetInstance = String(rec.instance);
  return b;
}

export async function forgetInstance(rec?: any) : Promise<any> {
  if (!rec) return;
  const yes: any = await askDialog({
    title: `Forget instance ${rec.instance}?`,
    body: `The record goes away. Its home (~/.pi/webui-instances/${rec.instance}) stays on disk.`,
    okLabel: 'forget',
    danger: true,
  });
  if (!yes) return;
  try {
    const d: any = await fetch(api('/api/forget-instance'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ instance: rec.instance }),
    }).then((r?: any) => r.json());
    if (!d.ok) throw new Error(d.error || 'could not forget it');
    toast(`Forgot instance ${rec.instance}`);
    await refreshStartedInstances(true);
    await refreshLocalInstances(true);
    if (openMenuEl && openMenuEl._instances && instanceMenuAnchor) openInstanceMenu(instanceMenuAnchor, true);
  } catch (e: any) {
    toast(`Could not forget it: ${e.message}`, 'error');
  }
}

/* The stop control the menu rows carry for a bridge this UI started (#79). */
export function stopInstanceButton(rec?: any) {
  const b = el('button', 'btn small', 'stop');
  b.title = `Stop the agent on port ${rec.port} - it was started from this UI`;
  b.dataset.stopPort = String(rec.port);
  return b;
}

export function openInstanceMenu(anchor?: any, force?: any) {
  instanceMenuAnchor = anchor;
  const items: any[] = [];
  for (const inst of allInstances()) {
    const st = instanceStatus(inst.url);
    const here = inst.url === location.origin;
    const looking = S.remote ? inst.url === S.remote : here;
    const card = S.instanceCards[inst.url];
    const rec = here ? null : startedForUrl(inst.url);
    const liveFound = localInstances.some((f?: any) => sameInstanceUrl(f && f.url, inst.url));
    // A live/healthy bridge always wins over a stale stopped record.
    const stopped = !!rec && rec.running === false && !(st && st.ok) && !liveFound;
    items.push({
      avatar: instanceAvatar(inst),
      avatarPlaceholder: !instanceAvatar(inst),
      instanceUrl: inst.url,
      label: (looking ? '● ' : '') + inst.name + (!here && card && card.name ? `  (${card.name})` : ''),
      hint: here ? 'this machine' : String(inst.url).replace(/^https?:\/\//, ''),
      dot: st && st.busy ? 'live-dot' : (st && st.ok ? null : 'off-dot'),
      active: looking,
      // The control follows the record's live state (issue #138): a stopped
      // instance offered "stop" and no way back.
      trailing: rec ? (stopped ? startInstanceButton(rec) : (rec.running === false ? null : stopInstanceButton(rec))) : null,
      onTrailing: rec ? (stopped ? () => switchOrStartInstance(inst, rec) : (rec.running === false ? null : () => stopInstance(rec))) : null,
      onPick: () => (here ? exitRemoteMode() : (stopped ? switchOrStartInstance(inst, rec) : enterRemoteMode(inst))),
      onContext: here ? null : (_it?: any, row?: any) => openInstanceContextMenu(row, inst),
    });
  }
  // Bridges found running on this machine that are not in the list yet. The
  // cached list is used immediately; a fresh answer redraws once when it lands.
  refreshLocalInstances();
  refreshStartedInstances();
  const listed: Set<any> = new Set(allInstances().map((i?: any) => i.url));
  for (const found of localInstances) {
    if (!found || !found.url || listed.has(found.url)) continue;
    const rec = startedForUrl(found.url);
    // /api/local-instances only lists bridges that just answered /api/health:
    // this row is always a live instance, whatever a stale record says.
    const recLive = !!(rec && rec.running !== false);
    items.push({
      label: `found: ${String(found.url).replace(/^https?:\/\//, '')}${recLive ? '  (started here)' : ''}`,
      hint: found.name || 'another pi agent on this machine - add and switch',
      dot: found.busy ? 'live-dot' : null,
      trailing: recLive ? stopInstanceButton(rec) : null,
      onTrailing: recLive ? () => stopInstance(rec) : null,
      onPick: () => addFoundInstance(found),
    });
  }
  /* Instances this UI started that are not running: their port is down, so
   * discovery cannot list them - the record is the only trace left, and it is
   * what carries the start control (issue #119). */
  for (const rec of startedInstances) {
    if (rec.running !== false) continue;
    const url = rec.url || `http://127.0.0.1:${rec.port}`;
    if (listed.has(url)) continue;
    const controls = el('span', 'menu-controls');
    controls.append(startInstanceButton(rec), forgetInstanceButton(rec));
    items.push({
      label: `stopped: ${String(url).replace(/^https?:\/\//, '')}  (instance ${rec.instance})`,
      hint: 'start it again, or forget the record',
      trailing: controls,
      onTrailing: (_it?: any, e?: any) => {
        const t = e && e.target;
        if (t && t.dataset && t.dataset.forgetInstance) forgetInstance(rec);
        else startInstance(rec.instance);
      },
      onPick: () => startInstance(rec.instance),
    });
  }
  items.push({ sep: true });
  items.push({ label: 'start another agent on this machine…', hint: 'its own home and port, via the launcher', onPick: () => startInstance() });
  items.push({ label: 'add another pi agent…', hint: 'other machine or port', onPick: () => addInstance() });
  const menu = openMenu(anchor, items, { title: 'pi agents', width: 360, force, hint: 'right-click an instance to remove it' });
  if (menu) menu._instances = true;
  // Names and pictures arrive after the first open; redraw once they are in.
  // Pictures arrive a moment later. Update the rows that are on screen instead of
  // opening the menu again: re-opening re-ran this function, which fetched again,
  // which re-opened again - a loop with no yield, and the page stopped responding.
  refreshInstanceCards().then(() => {
    if (menu && menu.isConnected) refreshInstanceMenuInPlace(menu);
  }).catch(() => {});
}

/* Refresh what the open instance menu shows - the status dots and the pictures -
 * without touching its structure, so nothing the user is pointing at moves. */
export function refreshInstanceMenuInPlace(menu?: any) {
  menu = menu || (openMenuEl && openMenuEl._instances ? openMenuEl : null);
  if (!menu) return;
  for (const inst of allInstances()) {
    const row = menu.querySelector(`.model-item[data-instance="${cssEscape(inst.url)}"]`);
    if (!row) continue;
    const st = instanceStatus(inst.url);
    const dot = row.querySelector('.menu-dot');
    const wantDot = st && st.busy ? 'live-dot' : (st && st.ok ? null : 'off-dot');
    if (dot) {
      if (wantDot) dot.className = `menu-dot ${wantDot}`;
      else dot.remove();
    } else if (wantDot) {
      row.insertBefore(el('span', `menu-dot ${wantDot}`), row.querySelector('.model-label'));
    }
    setRowAvatar(row, instanceAvatar(inst));
  }
}

/* Swap the circle at the front of a row for the right picture, whether it is
 * currently a placeholder span or an img with a stale source. */
export function setRowAvatar(row?: any, src?: any) {
  const current = row.querySelector('.menu-avatar');
  if (!src) {
    if (current && current.tagName === 'IMG') {
      const span = el('span', 'menu-avatar empty', '');
      current.replaceWith(span);
    }
    return;
  }
  if (current && current.tagName === 'IMG') {
    if (current.getAttribute('src') !== src) current.src = src;
    return;
  }
  const img = el('img', 'menu-avatar');
  img.alt = '';
  // A picture that cannot be fetched must not leave the "broken image" glyph in
  // the list: fall back to the same empty slot as "no picture".
  img.onerror = () => {
    const span = el('span', 'menu-avatar empty', '');
    span.title = 'picture could not be loaded';
    img.replaceWith(span);
  };
  img.src = src;
  if (current) current.replaceWith(img);
  else row.insertBefore(img, row.firstChild);
}

/* Attribute selectors need escaping: instance URLs are full of : and / . */
/* Right-click an instance: switch to it here, open its own page, or take it off
 * the list. Removal used to be a row at the bottom of the menu, which made the
 * list of agents double as a list of delete buttons. */
export function openInstanceContextMenu(row?: any, inst?: any) {
  const items: any[] = [
    { label: `switch to ${inst.name} here`, hint: 'this window, through this machine', onPick: () => enterRemoteMode(inst) },
    { label: 'open its own page', hint: String(inst.url).replace(/^https?:\/\//, ''), onPick: () => openInstancePage(inst) },
    { sep: true },
    {
      label: `remove ${inst.name} from the list`,
      hint: 'stops showing up in the switcher',
      danger: true,
      onPick: async () => {
        const yes: any = await askDialog({
          title: `Remove “${inst.name}”?`,
          body: 'It stays reachable at its address; it just leaves this list.',
          okLabel: 'remove',
          danger: true,
        });
        if (!yes) return;
        SET.instances = (SET.instances || []).filter((x?: any) => x.url !== inst.url);
        saveSettings();
        updateInstanceBtn();
        toast(`Removed ${inst.name}`);
      },
    },
  ];
  openMenu(row, items, { title: inst.name, width: 320, force: true, sub: true, at: { x: row.getBoundingClientRect().left, y: row.getBoundingClientRect().bottom } });
}

/* Opening the other instance's own page navigates away and hands the URL to the
 * other bridge, which adds us to its list so there is a way back. */
export function openInstancePage(inst?: any) {
  const me = (SET.agentName || '').trim() || 'this machine';
  const sep = inst.url.includes('?') ? '&' : '?';
  location.href = `${inst.url}${sep}from=${encodeURIComponent(location.origin)}&fromName=${encodeURIComponent(me)}`;
}

/* An instance opened through the switcher arrives with ?from=… - add it to the
 * list so the switcher can go back. Runs once, from updateInstanceBtn. */
export let absorbedFrom = false;
export function absorbFromParam() {
  if (absorbedFrom) return;
  let params: any;
  try { params = new URL(location.href).searchParams; } catch { absorbedFrom = true; return; }
  const from = params.get('from');
  if (!from) { absorbedFrom = true; return; }
  // Only now is it safe to touch the list: called before the settings arrive,
  // SET was replaced wholesale a moment later and the new entry was lost.
  absorbedFrom = true;
  let base: any;
  try { base = new URL(from).origin; } catch { return; }
  const name = params.get('fromName') || base;
  if (base && base !== location.origin && !allInstances().some((i?: any) => i.url === base)) {
    SET.instances = [...(SET.instances || []), { id: `i${Date.now().toString(36)}`, name, url: base }];
    saveSettings();
    toast(`Added "${name}" to the instance list so you can switch back`);
  }
  try { history.replaceState(null, '', location.pathname); } catch { /* ignore */ }
}

export function addInstance() {
  askDialog({
    title: 'Add another pi agent',
    body: 'Its WebUI address. Add an SSH tunnel or start that bridge with PI_WEBUI_HOST=0.0.0.0 to reach another machine.',
    fields: [
      { name: 'name', label: 'name', placeholder: 'laptop' },
      { name: 'url', label: 'address', placeholder: 'http://192.168.1.20:3080', value: 'http://' },
    ],
    require: ['name', 'url'],
    okLabel: 'add',
  }).then((res?: any) => {
    if (!res) return;
    let url = String(res.url).trim().replace(/\/+$/, '');
    if (!/^https?:\/\//.test(url)) url = `http://${url}`;
    let base: any;
    try { base = new URL(url).origin; } catch { toast('That is not a valid address', 'error'); return; }
    if (allInstances().some((i?: any) => i.url === base)) { toast('That instance is already in the list', 'warning'); return; }
    SET.instances = [...(SET.instances || []), { id: `i${Date.now().toString(36)}`, name: res.name, url: base }];
    saveSettings();
    updateInstanceBtn();
    toast(`${res.name} added - click it to switch`);
    pollInstances().catch(() => {});
  });
}
