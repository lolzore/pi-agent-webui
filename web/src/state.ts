/*
 * Shared page state. This lives outside app.ts so modules that app imports can
 * read it without creating a cycle back into app's top-level initialization.
 */

export const S: Record<string, any> = {
  ws: null,
  localKeepalive: null,   // background socket that keeps the local agent alive in remote mode (#286)
  reqId: 0,
  pending: new Map(),      // req id -> resolve fn
  commands: [],            // from get_commands (extension / prompt / skill)
  builtinCommands: [],     // from /api/builtin-commands (pi's built-in slash commands)
  forkable: [],            // from get_fork_messages: [{entryId, text}]
  forkEntries: [],         // from get_entries - same idea, but everything in the file
  // The assistant turns on the active branch, with the entry *before* each one.
  // Editing an agent response replaces that turn, so the fork has to land on its
  // parent rather than on the response itself - forking at the response would
  // keep it and append the edit after it, which is not a correction (issue #5).
  assistantEntries: [],    // from get_tree: [{entryId, parentId, text}]
  state: {},               // last get_state payload
  isStreaming: false,
  compacting: false,        // true while a compaction is in flight
  compactionSession: null,  // the agent session the in-flight compaction belongs to
  pinCompactionOnReturn: false, // a switch back should keep the newest result visible
  compactionAway: false,       // a compaction finished while another session was on screen
  compactionQueue: [],      // prompts queued while compacting (sent after it finishes)
  compactionHappened: false,   // a compaction completed during this run → re-render history on settle
  compactionNeedsContinue: false, // compaction finished without auto-retry → maybe auto-continue
  lastAutoContinueAt: 0,       // cooldown guard for auto-continue nudges
  turnEnded: true,             // the last turn reached agent_end (issue #63)
  outputSeq: 0,                // assistant output counter; a nudge is only for a compaction that cut a turn short
  compactionSeq: 0,            // outputSeq when the last auto-compaction finished
  userStopped: false,          // the user pressed stop; never auto-continue after that
  queue: { steering: [], followUp: [] },
  editMode: null,          // {entryId, originalText}
  attachments: [],         // [{data, mimeType, name}]
  models: [],
  scopedHiddenModels: [],   // provider||id keys hidden by the Pi tab's scoped-models setting (#56)
  scopedSyncSig: '',        // last enabledModels set posted to pi, avoids a write on every refresh
  levels: [],
  instanceStatus: {},       // instance url -> {ok, busy, name} for the switcher
  instanceCards: {},        // instance url -> {name, avatar} from /api/instance-card
  remote: null,             // origin of the instance this page is looking at, or null
  instanceGen: 0,           // bumped on every instance switch; stale sockets/fetches ignore results
  wsGen: 0,                 // per-socket generation, so an old socket cannot drive the new one
  remoteName: null,         // its display name
  msgTiming: new Map(),    // message key -> {elapsedSec, prefillSec, est} for the t/s figure
  autoTts: false,
  speaking: false,
  stickToBottom: true,
  userScrolling: false,    // true during an active wheel/touch gesture (never pin then)
  live: null,              // in-flight assistant render {root, text, thinking, tools}
  pendingRefResults: [],   // reference_file tool results waiting for the turn's final assistant row
  toolCards: new Map(),    // toolCallId -> {card, body, stateEl}
  viewSession: null,       // session path being viewed (null = the agent's own session)
  newSessionPending: false, // a new session has no title until its first message (#288)
  viewSubagent: null,      // subagent run whose own session is open (null = none)
  subagentViewCount: 0,    // messages rendered in that child session
  runStartTs: null,        // when the task you sent started (the total clock)
  runMs: null,             // how long the last task took
  lastRun: null,           // { ms, ts } of that task
  collapsedForks: [],        // filled from loadForkCollapse() after the modules are initialized
  agentBusy: null,         // last /api/sessions "busy" (null = not known yet)
  agentMode: 'normal',     // 'normal' | 'plain' (plain has no tools/extensions/skills/AGENTS.md)
  plainNeedsInit: false,   // a mode switch restarted the agent; re-read the new empty session
  liveDetached: null,      // { path, frag } — running session's live DOM, parked while viewing another
  favNode: null,           // the off-screen node the tab icon is drawn from, until it is released
  favSource: '',           // the picture that icon was painted from
  jumpTopBusy: false,      // the jump-to-top button is waiting for a render to finish
  historyRender: 0,        // bumped by every transcript rebuild; the jump-to-top button waits for its own
  historyGen: 0,           // which transcript load is current - a superseded one stops at its next yield
  historyAbort: null,      // and the request of the load before it, so it stops pulling bytes
  turnFinalised: false,    // this turn's message is in the DOM, so turn_end need not re-read the session
  renderInto: null,        // while an older batch is being built away from the chat
  sessionsList: [],        // last /api/sessions payload (path -> name lookup for the view banner)
  sessionsSig: null,       // signature of the list above, so an unchanged poll does not rebuild the sidebar
  compactionLive: null,    // live "compacting…" block {root, t}
  lastCompaction: null,    // last compaction_end result (for the marker's "after" count)
  // Compactions we watched happen in this page session. Each is anchored to the
  // message index it sat at, so it stays put instead of being re-appended to the
  // bottom of the transcript on every turn.
  compactionMarks: [],     // [{ ...compactionResult, at, session }]  (at = ms, session = the session it happened in)
  ctxStats: null,          // last authoritative contextUsage from get_session_stats
  autoContinueStreak: 0,   // compactions in a row that dragged the task on by themselves
  ctxWindow: null,         // the model's context window, remembered across the null a compaction sets
  ctxDisplayTokens: null,  // high-water mark: the largest token count the ring has shown
  stateModelKey: '',        // provider||id of the model the thinking levels were read for
  ctxBaseTokens: null,     // authoritative count when the current turn started
  tokPerChar: null,        // measured output-tokens-per-character for this session
  bashCards: new Map(),    // bash req id -> {body}
  initialized: false,
  totals: { read: 0, write: 0 },  // session token totals
};

/* The build this page was served as (issue #89). The bridge writes it into the
 * meta tag and into every asset URL; a heartbeat that sees a different one
 * offers a reload instead of letting an old page and a new server mix. Served
 * straight from disk (no bridge) the placeholder stays and this is null. */
S.pageBuild = (() => {
  const m = document.querySelector('meta[name="build"]');
  return m && (m as any).content && (m as any).content !== '__BUILD__' ? (m as any).content : null;
})();
