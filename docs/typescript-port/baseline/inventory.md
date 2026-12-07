# TypeScript port — baseline inventory

Baseline checkout: `origin/main` at `41196615c2ba7e3ec208bff331977676df7eccbe`
(worktree `/home/thebluechips/Documents/pi-agent-webui-baseline`).
Rewrite checkout: `feat/typescript-rewrite`, forked from the same commit, in
`/home/thebluechips/Documents/pi-agent-webui-ts`. The original checkout on
`pr-281` and `main` were not modified.

## Environment

| Item | Value |
|---|---|
| OS | Linux Mint 22.3 (Ubuntu 24.04 base), x86_64 |
| Node | v22.23.3 (project CI targets Node 20) |
| npm | 10.9.9 |
| Browser | Chrome for Testing headless shell 158.0.8127.36 |
| Docker | available; image builds and containers run |
| CPU / RAM | 8 vCPU / 24 GB |
| Baseline commit | `41196615c2ba7e3ec208bff331977676df7eccbe` |

The browser was installed under `/home/thebluechips/Documents/.browsers` with
`@puppeteer/browsers`; no system Chromium was present.

## Size and line counts (tracked first-party files, no node_modules)

| Area | Files | Lines | Bytes |
|---|---:|---:|---:|
| `web/` (JS) | 36 | 16,983 | 781,101 |
| `bridge/` (JS) | 23 | 9,327 | 423,690 |
| `pi-electron/` (JS/CJS) | 9 | 1,015 | 43,060 |
| `verify/` (JS, stays JavaScript) | 112 | 19,777 | 1,069,524 |
| **Total** | **180** | **47,102** | **2,317,375** |

Web production assets served by the baseline:

| Asset | Files | Lines | Bytes |
|---|---:|---:|---:|
| JavaScript | 36 | 16,983 | 781,101 |
| CSS | 1 | 2,418 | 130,235 |
| HTML | 1 | 890 | 52,145 |
| **Total** | **38** | **20,291** | **963,481** |

Sum of per-file `gzip -9`: **311,522 bytes**. The baseline bridge serves these
files individually; browser measurements below count the actual requests.

## Verification matrix

Command:

```sh
PI_TEST_BROWSER=/home/thebluechips/Documents/.browsers/chrome-headless-shell/linux-158.0.8127.36/chrome-headless-shell-linux64/chrome-headless-shell \
  ./verify-matrix.sh --docker
```

Result: **273 passed, 1 failed, 3 skipped**. Full log:
[`verify-matrix.log`](verify-matrix.log).

### Pre-existing failure (not caused by the rewrite)

`ui issues: settings help, compact notifications, folder menu, single resume`
fails on the untouched `origin/main` baseline sub-check
`folderButtonsRight`:

```
"folderButtonsRight":false, "folderButtonsRuled":true
```

The test compares `getComputedStyle(buttons).justifyContent === 'flex-end'`.
Chrome 158 computes the same CSS declaration as the newer alignment keyword
`flow-end`:

```sh
chrome-headless-shell --headless=new --dump-dom \
  'data:text/html,<div id="x" style="display:flex;justify-content:flex-end"></div><script>document.body.textContent=getComputedStyle(x).justifyContent</script>'
# <body>flow-end</body>
```

So this is a browser-version assertion mismatch, not a layout regression. The
rewrite must not add failures on top of it; if the harness is updated for the
newer keyword, that change must be documented and must keep the original
right-alignment assertion.

### Skips

| Skip | Reason |
|---|---|
| Desktop app (Electron) smoke | Electron is not installed in the baseline worktree; no display in this environment. It is covered separately during the rewrite with `npm --prefix pi-electron` installed. |
| Injection unit check | The unit section only runs it when `PI_TEST_CONTAINER` is supplied. The Docker section runs its own injection checks, which passed. |
| Stopping the pending queue | The shared mock agent was not in a busy turn, so there was nothing to queue; the test deliberately exits 77 rather than passing an empty assertion. |

The Docker section passed its own injection, session-mode, image, download and
delete checks (7 + 9 assertions).

## Baseline performance

Tool: `verify/bench-port.js` (added for this port; runs against any checkout
with `--root`). Fixture: 41 sessions, 40 small (12 messages each) and one large
(8,000 messages, 3.58 MB); 3.80 MB total. Headless Chrome 158, HTTP cache
disabled for page loads. Full data: [`bench.json`](bench.json).

| Metric | Baseline median | p95 / notes |
|---|---:|---|
| Bridge cold start to `/api/health` | 82.5 ms | p95 90.9 ms; RSS ~60 MB before agent work |
| `/api/health` | 0.23 ms | p95 0.68 ms |
| `/api/sessions` (41 sessions) | 3.58 ms | p95 4.27 ms; 14.6 KB response |
| `/api/session-messages` (8,000 messages) | 43.8 ms | 3.39 MB response; RSS after browser boot 115.4 MB |
| Browser first session row after navigation | 111.7 ms | DOMContentLoaded 38.9 ms, load 42.3 ms |
| Browser resources / scripts / styles | 55 / 36 / 1 | 982,615 transfer bytes in the measured run |
| JS heap after 9 loads | 8.1 MB | |

`wallMs` is measured from `Page.navigate` until `document.readyState ===
'complete'` and a session row exists. Resource counts include API calls made by
the page after load, not only static assets.

## Web module → verification map

The 36 `web/` files are all in scope. "Primary checks" are the tests that
exercise the module directly; every module also gets the page-boot check in
`verify/test-browser.js` and the parity run of `verify-matrix.sh`.

| Module | Responsibility | Primary checks |
|---|---|---|
| `agent-source.js` | pi location/source detection UI | `test-agent-source` |
| `app.js` | bootstrap, socket, RPC, global state | `test-browser`, `test-endpoints`, most browser tests |
| `appearance.js` | background, avatar, cursor, theme | `test-ui-tweaks`, `test-ui-issues`, `test-ui-uniformity` |
| `attachments.js` | files, images, video, drag/drop | `test-upload-video`, `test-video-attach`, `test-big-image`, `test-emoji-images` |
| `clock.js` | task/turn timers | `test-run-clock`, `test-pill-stability` |
| `code-preview.js` | file/code preview | `test-code-preview` |
| `composer.js` | input, queue, send/stop | `test-composer-jitter`, `test-slash-menu`, `test-steer-order`, `test-plain-chat` |
| `context-menu.js` | right-click menus | `test-menu-position`, `test-favourites`, `test-session-folders` |
| `extension-ui.js` | extension dialogs/widgets/notifications | `test-ext-dialog-*`, `test-extension-errors`, `test-extensions` |
| `goals.js` | goal bar and goal controls | `test-goals`, `test-goal-controls`, `test-goals-session-cwd` |
| `instances.js` | remote instance switcher/proxy UI | `test-instances` |
| `keyboard.js` | keyboard shortcuts/type-anywhere | `test-ui-tweaks`, `test-slash-menu` |
| `markdown.js` | markdown renderer/escaping | `test-markdown-escape`, `test-markdown-tables`, `test-code-preview` |
| `media.js` | lazy images/video, avatars | `test-media-observers`, `test-video-frames`, `test-emoji-images` |
| `menus.js` | generic in-app dialogs/menus | `test-menu-position`, `test-slash-menu`, `test-ui-issues` |
| `model-menu.js` | model/thinking pickers, llama list | `test-model-filter`, `test-providers-tab`, `test-llama-probe` |
| `models.js` | model catalogue state | `test-providers-tab`, `test-provider-add`, `test-default-model`, `test-subagent-model` |
| `party.js` | confetti/celebration | `test-ui-tweaks` (manual visual) |
| `pet.js` | desk pet, sprites, Petdex | `test-pet`, `test-pet-frames`, `test-pet-library` |
| `pi-panel.js` | providers/MCP/packages/settings panel | `test-providers-tab`, `test-provider-add`, `test-mcp-config`, `test-pi-config` |
| `sessions.js` | sidebar, folders, forks, switching | `test-session-folders`, `test-rapid-switch`, `test-sidebar-anchor`, `test-pending-row-session`, `test-session-title`, `test-fork-edit`, `test-reload-session` |
| `settings-pi.js` | pi-native settings | `test-pi-config` |
| `settings-state.js` | defaults and persisted `SET` | `test-settings-open`, `test-tts-key`, `test-settings-grid`, `test-pet` |
| `settings-tools.js` | MCP/websearch/SearXNG settings | `test-mcp-config`, `test-websearch-setup`, `test-searxng`, `test-setup-packages` |
| `settings-ui.js` | settings dialog rendering | `test-settings-grid`, `test-settings-open`, `test-settings-voices`, `test-ui-issues` |
| `settings.js` | settings load/save/theme | `test-settings-broadcast`, `test-settings-paint`, `test-favourites`, `test-ui-tweaks` |
| `shorts.js` | Instagram/TikTok/YouTube shorts pane | `test-browser-pane`, `test-endpoints` |
| `slash.js` | slash command menu/insertion | `test-slash-menu`, `test-bash-stream`, `test-steer-order` |
| `statistics.js` | `/statistics` usage dialog | `test-statistics` |
| `stream.js` | live streaming renderer | `test-stream-scroll`, `test-stray-one`, `test-compaction*`, `test-tool-preview` |
| `subagents.js` | sub-agent status panel | `test-subagent-model`, `test-media-observers` |
| `terminals.js` | terminal panel | `test-terminals` |
| `toasts.js` | notifications/error history | `test-stray-one`, `test-ui-issues`, `test-error-detail` |
| `transcript.js` | transcript renderer/tool cards | `test-compaction-live`, `test-media-observers`, `test-compaction`, `test-reload-running-tool`, `test-tool-card`, `test-markdown-tables` |
| `util.js` | shared DOM/string helpers | exercised by every browser test; `test-ui-uniformity` |
| `voice.js` | STT/TTS controls and playback | `test-tts-playback`, `test-tts-settings`, `test-tts-fish`, `test-tts-key`, `test-tts-key-page` |

## README feature inventory → verification map

Every feature row in `README.md` is listed here. "Manual" means a visual or
interaction property with no honest automated assertion; it is checked by the
parity smoke pass against the baseline, not by a new test.

| # | README feature | Verification |
|---:|---|---|
| 1 | Command use | `test-slash-menu`, `test-extensions`, `test-bash-stream` |
| 2 | Stop generation | `test-stop-clears-queue`, `test-steer-order` |
| 3 | Running command survives reload | `test-reload-running-tool` |
| 4 | Live context ring | `test-ctx-ring`, `test-ctx-sessions` |
| 5 | How long did that take | `test-run-clock`, `test-pill-stability` |
| 6 | A steady picture | `test-composer-jitter`, `test-pill-stability`, `test-ui-uniformity` |
| 7 | Scrollbars you can grab | `test-scrollbar` |
| 8 | Opening a long session | `test-large-session`, `test-endpoints`, baseline benchmark |
| 9 | Pictures are fetched, not shipped | `test-big-image`, `test-emoji-images` |
| 10 | Smaller transfers when it helps | `test-endpoints` (gzip path), benchmark transfer bytes |
| 11 | Whole conversation in one piece | `test-large-session`, `test-stream-scroll`, `test-compaction` |
| 12 | Long session opens at the end | `test-stream-scroll`, `test-large-session` |
| 13 | Transcript drawn before agent moves | `test-resume-at-start`, `test-reload-session`, `test-rapid-switch` |
| 14 | New session clears old conversation | `test-new-chat`, `test-reload-session` |
| 15 | Page never sits blank | `test-reload-session`, `test-pending-row-session` |
| 16 | Stop button is still red | Manual visual check (`test-ui-uniformity` for control edges) |
| 17 | No scrollbar where nothing scrolls | `test-scrollbar` |
| 18 | Slimmer scrollbars | `test-scrollbar` |
| 19 | Context counter length | `test-ctx-ring` |
| 20 | Chosen font is the whole window | Manual visual check (`test-ui-uniformity`) |
| 21 | History fills upward | `test-stream-scroll` |
| 22 | Sidebar answers the click at once | `test-rapid-switch`, `test-sidebar-anchor` |
| 23 | Queue sits with the composer | `test-steer-order`, `test-stop-clears-queue` |
| 24 | Session switch does cheap things first | `test-rapid-switch` |
| 25 | Switching sessions is immediate | `test-rapid-switch`, `test-reload-session` |
| 26 | Sending does not rebuild conversation | `test-pending-row-session`, `test-session-title` |
| 27 | Jump to the top | `test-stream-scroll` |
| 28 | `/reload` | `test-extensions` (extension reload), manual settings check |
| 29 | Compaction | `test-compaction`, `test-compaction-noop`, `test-compaction-continue`, `test-compaction-live` |
| 30 | Upload images and files | `test-upload-video`, `test-video-attach`, `test-big-image` |
| 31 | Paste images from clipboard | Manual clipboard check; `test-video-attach` covers the attachment path |
| 32 | Editing session text | `test-fork-edit` |
| 33 | Switching sessions | `test-session-folders`, `test-rapid-switch`, `test-endpoints` |
| 34 | Voice to text | `test-tts-settings`, `test-skills-linux`; browser speech is manual |
| 35 | TTS for agent output | `test-tts-playback`, `test-tts-settings`, `test-tts-fish`, `test-tts-key`, `test-tts-key-page` |
| 36 | Fun: desk pet | `test-pet`, `test-pet-frames`, `test-pet-library` |
| 37 | Agent identity | `test-ui-tweaks`, `test-ui-issues`; crop interaction manual |
| 38 | Running-session dot | `test-ui-issues`, `test-rapid-switch` |
| 39 | Readable over anything | Manual visual check (`test-ui-uniformity`) |
| 40 | Seeing a picture the agent read | `test-emoji-images`, `test-big-image` |
| 41 | Typing / type anywhere | `test-ui-tweaks`; manual keyboard check |
| 42 | Pi extensions integration | `test-extensions`, `test-ext-dialog-*`, `test-extension-errors` |
| 43 | Instances | `test-instances` |
| 44 | Forks in the session list | `test-session-folders`, `test-fork-edit` |
| 45 | Session folders | `test-session-folders` |
| 46 | Sub-agents | `test-subagent-model`, `test-media-observers` |
| 47 | Notifications and errors | `test-error-detail`, `test-ui-issues`, `test-stray-one` |
| 48 | When the agent finishes | Manual notification/sound check; `test-ui-tweaks` covers settings |
| 49 | Custom cursor | `test-ui-issues`; crop/hotspot manual |
| 50 | Not a resource hog | `test-media-observers`, `test-stream-scroll`, benchmark |
| 51 | Looking at another session | `test-ctx-sessions`, `test-pending-row-session` |
| 52 | Gamer mode | `test-ui-tweaks`, `test-settings-grid` |
| 53 | Mobile and narrow windows | `test-ui-uniformity`, `test-settings-grid` (510 px); manual drawer check |
| 54 | Local models on the network | `test-llama-probe`, `test-providers-tab`, `test-model-filter` |
| 55 | Settings that cannot be lost | `test-settings-broadcast`, `test-settings-open`, `test-settings-paint` |
| 56 | Coming back after a restart | `test-resume-at-start`, `test-start-instance`, `test-start-webui-firstrun` |
| 57 | Right-click menus | `test-menu-position`, `test-session-folders`, `test-favourites` |
| 58 | Model & thinking pickers | `test-model-filter`, `test-providers-tab`, `test-default-model`, `test-subagent-model` |

This map is intentionally conservative: it names the nearest existing checks,
and the final parity task re-runs the whole matrix rather than trusting the
map. Any feature that only has a manual check is included in the final visual
smoke against the baseline.

## Reproduction

```sh
# baseline
cd /home/thebluechips/Documents/pi-agent-webui-baseline
npm --prefix bridge ci
PI_TEST_BROWSER=... ./verify-matrix.sh --docker | tee .../verify-matrix.log
node /home/thebluechips/Documents/pi-agent-webui-ts/verify/bench-port.js \
  --root "$PWD" --browser "$PI_TEST_BROWSER" --label baseline --out .../bench.json
```
