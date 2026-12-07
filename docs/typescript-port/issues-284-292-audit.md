# Issues #284–#292 audit (feat/typescript-rewrite)

This is the pre-fix localization for the eight open issues. It records the
observable failure, the code path that causes it, and the regression check that
will guard the fix.

| Issue | Observation | Root cause | Planned regression |
|---|---|---|---|
| **#284** — slash command popup appears only after sending | Selecting a local/built-in command from the slash menu fills the composer but does not execute it, so `/statistics` / `/compact` / `/tts` appear to do nothing until Enter is pressed. | `pickSlash()` always only writes `input.value`; execution lives in `sendCurrent()`. | Browser test: pick `/statistics` from the slash menu and assert the dialog opens immediately. |
| **#285 / #290** — hidden thinking/tool blocks leave empty bubbles | Empty assistant rows remain as headers with a caret after hiding thinking and tool calls. Reload rebuilds and marks them, which is why it “fixes” it temporarily. | `markHollowMessages()` only runs on settings apply and transcript rebuild, not after a live message is finalised or rendered. It also needs to leave the one live “working” row visible. | Browser test: hide both block types, stream a thinking/tool-only turn, assert only one live working row remains; after settling, no hollow placeholder rows remain. |
| **#288** — new session keeps the previous title | The topbar input still contains the old session name after `+ New`. | `startNewSession()` never clears `#session-name`; `applyState()` only assigns a name when `sessionName` is truthy, and `renderSessions()` fills a pending row's generic name. | Browser test: open a named session, click New, assert the name is blank (not the previous title), then send a first prompt and assert the derived title appears. |
| **#286** — switching instance stops the main agent | Switching to a remote instance closes the only local WebSocket. After `PI_WEBUI_IDLE_KILL_MS` (25 s) the local bridge treats the page as gone and kills the agent, even if it was working. | `agent.ts` schedules the idle kill whenever `clients.size === 0` on socket close. | Keep a background local WebSocket alive while viewing another instance; release it on return. Two-bridge browser test: start a long main turn, switch through the real remote instance, run a turn there, and wait past a 400 ms idle window; assert the main bridge still reports busy. |
| **#289** — dropdowns close when the agent writes a new line | Model/thinking/settings/menus close during streaming. | The capture-phase `scroll` handler in `model-menu.ts` treats the transcript's programmatic auto-scroll as user intent and calls `closeAllMenus()`. | Browser test: open the model menu, stream a reply, assert the menu is still connected; a real wheel/scroll still closes it. |
| **#291** — pet freezes while the agent works | The pet stops wandering once its base state becomes `inferring`/`loading`/`scoring`. | `petVisibleForWander()` requires `petBaseState === 'idle'`. | Browser test: enable the pet, put the agent in a working state, run `petWander()`, assert it moves and uses a running row. |
| **#292** — no way to turn off thinking for compaction | pi always passes the session `thinkingLevel` into the compaction summarizer. pi 1.1.0 has no compaction-thinking setting. | `AgentSession._getSummarizationRequestAuth()` returns `this.thinkingLevel`; WebUI sends only `{type:'compact'}`. | Add a persisted “use thinking for compaction” option. Manual `/compact` sends `set_thinking_level off` before compacting and restores afterwards. For automatic threshold compaction, the bridge loads `bridge/compaction-thinking.js` as a pi extension: on the final assistant turn it switches to off before pi's compaction check, then restores on `session_compact`/`session_compact_failed` or `agent_settled` (after the post-run compaction check). Tests cover the extension event contract, bridge loading with a real pi command, and the manual order. |

## Shared verification

- `npm run typecheck:all`
- `./verify-matrix.sh` (host, real browser) — 246 passed, 0 failed, 2 skipped
- `./verify-matrix.sh --docker` — 252 passed, 0 failed, 2 skipped
- `npm --prefix pi-electron test` if Electron code is touched
- Targeted browser/Node regression scripts added for each row above
