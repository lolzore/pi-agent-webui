# Pi Agent WebUI

A browser UI for the [pi coding agent](https://github.com/earendil-works/pi), running headless in RPC mode (`pi --mode rpc`). It works with a local pi install, with pi inside a Docker container, and from a single-file executable that needs no checkout.

![Project Preview](assets/preview.png)

```
Browser / Desktop  ──HTTP + WebSocket──▶  bridge (Node.js)  ──stdin/stdout JSONL──▶  pi --mode rpc
                    (web/dist assets)      (bridge/server.js)
```

One pi process serves every connected window. The bridge relays every RPC command and broadcasts every event, so the browser, the desktop app and any other open window show the same streaming reply, tool calls and session state.

## Highlights

- **Chat that streams** — markdown, thinking blocks, live tool cards with timers, usage and token-rate stats, the context ring, stop, steer and queue.
- **Sessions that stay put** — searchable sidebar, folders, forks, rename, export, delete, resume after a reload or restart.
- **Commands and shell** — `/` menu built from pi's commands plus the actions that run here (`/compact`, `/new`, `/model`, `/reload`, `/statistics`, …); `!` runs a shell command through pi, with an optional default bash timeout.
- **Files and pictures** — attachments by button, drag-and-drop or clipboard; image previews and full-size viewer; avatars, backgrounds, cursor images and notification sounds.
- **Voice** — browser speech recognition, or a local whisper.cpp server downloaded and verified on request; TTS through the browser or a cloud/local endpoint.
- **Appearance** — theme colour, gamer mode, fonts and text size, transparency, text outline, custom cursor, desk pet and party confetti.
- **Multiple agents** — switch between WebUI instances over the LAN, and start or stop extra local instances from the same menu. Session pictures and media are fetched through the selected instance.
- **Agent features** — extension dialogs, subagent runs, goals, terminals, MCP status and the Reels side panel.
- **Desktop and mobile** — Electron app, Chromium app-mode window, and a responsive drawer layout under 760 px.

## Requirements

| | |
|---|---|
| **Node.js** | 20 or newer (pi's requirement). |
| **pi** | `npm install -g @earendil-works/pi-coding-agent` (the original `@mariozechner/pi-coding-agent` package also works), or a container that already runs pi. |
| **Browser** | A current Chromium-based browser for voice input; any modern browser for the rest. |

## Quick start

### Single-file executable

The release `pi-webui` (Linux) and `pi-webui.exe` (Windows) are one-file WebUI builds, about **0.9 MB** each. They contain the bridge, its dependencies, the built-in extensions and the complete `web/dist` UI. Node and pi must still be installed; there is no checkout and no `npm install`.

```sh
chmod +x pi-webui
./pi-webui
```

On the first run it extracts the embedded files to a stable runtime directory and starts the bridge on <http://localhost:3080>. Later runs reuse that directory. WebUI settings, the last-session record and uploads are kept there as well:

| | Windows | Linux / macOS |
|---|---|---|
| Runtime directory | `%LOCALAPPDATA%\pi-webui` | `~/.cache/pi-webui` |
| WebUI settings | `<runtime>\webui-settings.json` | `<runtime>/webui-settings.json` |
| Uploads | `<runtime>\uploads` | `<runtime>/uploads` |
| Whisper.cpp + models | `<runtime>\bridge\whisper` | `<runtime>/bridge/whisper` |

`PI_WEBUI_RUNTIME_DIR` moves the whole runtime (and therefore the settings and uploads) somewhere else. A new build refreshes the code and assets in place but leaves `bridge/whisper` alone, so the optional ~200 MB whisper download survives upgrades.

Pi's own configuration, authentication and session files are not part of the runtime; they stay in the pi agent directory (`~/.pi/agent` by default).

Useful options for the single-file executable:

```sh
PI_WEBUI_NO_BROWSER=1 ./pi-webui     # start without opening a browser
PI_WEBUI_NODE=/path/to/node ./pi-webui
PORT=3090 ./pi-webui
```

If something is already listening on the port, the executable just opens the page instead of starting a second bridge.

To build the executable yourself, see [Building → Single-file executable](#single-file-executable).

### From source, native

```sh
npm install
npm run build
./start-webui.sh          # Linux / macOS
start-webui.bat           # Windows
```

The launcher asks once whether pi runs natively or in a container, remembers the answer in `bridge/agent-source.txt`, and serves the UI on <http://localhost:3080>. To run the bridge directly:

```sh
cd bridge
npm install
npm start                 # PORT=3080 by default
```

To attach to pi running in an existing container:

```sh
PI_COMMAND="docker exec -i <container> pi --mode rpc" \
PI_SESSION_DIR="docker:<container>:/root/.pi/agent/sessions" \
npm start
```

`start-app-window.bat` opens the same UI in a dedicated Edge/Chrome app window, without a toolchain or Electron.

### Docker

`docker-compose.yml` builds an image with pi installed and serves it on port **3080**:

```sh
# optional provider keys
printf 'ANTHROPIC_API_KEY=...\n' > .env

docker compose up -d --build
```

- The host port is `PI_WEBUI_PORT` (default `3080`); the container listens on `3000`.
- `./workspace` is mounted at `/workspace` (agent working directory and uploads).
- `pi_data:/root/.pi` keeps pi's config, auth and sessions.
- The image pins `@earendil-works/pi-coding-agent` **1.3.0**. Override with `--build-arg PI_PACKAGE=... --build-arg PI_VERSION=...`.
- The whisper cache lives at `/app/bridge/whisper`. Add `- ./whisper:/app/bridge/whisper` to the volumes if you use local speech recognition and want the download to survive a rebuild.

To run a container without Compose, use the image built by `docker compose build` and map the port yourself.

### Desktop app

`pi-electron/` is the same UI in an Electron window with the real Instagram, TikTok and YouTube feeds beside the chat.

```sh
npm --prefix pi-electron ci
npm --prefix pi-electron start       # development
npm --prefix pi-electron run dist    # Linux AppImage/.deb, Windows portable .exe
```

The packaged app starts its own bridge on Electron's Node. pi must still be installed, or `PI_COMMAND` must point at a `docker exec` command.

### UI without an agent

```sh
npm install
npm --prefix bridge ci
npm run build:bridge
cd bridge
PI_COMMAND="node mock_agent.js" npm start
```

`bridge/mock_agent.js` implements enough of the RPC protocol to test streaming, images, bash, dialogs and sessions without a model.

## Configuration

### Environment variables

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `3080` | Bridge HTTP/WebSocket port. |
| `PI_WEBUI_HOST` | `127.0.0.1` | Bind address. `0.0.0.0` exposes the UI on the network; see [Network and security](#network-and-security). |
| `WORKSPACE_DIR` | current directory | Agent working directory. The single-file executable defaults this to its own folder. |
| `PI_COMMAND` | `pi --mode rpc` | Command used to start the agent, including `docker exec -i <container> pi --mode rpc`. |
| `PI_SESSION_DIR` | `~/.pi/agent/sessions` | Session files; also accepts `docker:<container>:<path>`. |
| `PI_AGENT_DIR` / `PI_CODING_AGENT_DIR` | `~/.pi/agent` | pi's own config directory. |
| `PI_WEBUI_SETTINGS` | see [Data and storage](#data-and-storage) | WebUI settings file. |
| `PI_WEBUI_LAST_SESSION` | see [Data and storage](#data-and-storage) | Last-session record. |
| `PI_WEBUI_UPLOADS_DIR` | see [Data and storage](#data-and-storage) | Primary upload directory. Existing `WORKSPACE_DIR/uploads` folders remain readable. |
| `PI_WEBUI_RUNTIME_DIR` | platform cache | Single-file executable: payload, settings, uploads and last-session record. |
| `PI_WEBUI_IDLE_KILL_MS` | `25000` | How long the agent stays alive after the last window closes. |
| `PI_WEBUI_PORT_BASE` | `3080` | First port used for extra local instances. |
| `PI_WEBUI_MAX_UPLOAD` | `4 GiB` | Largest raw upload accepted by the bridge. |
| `PI_WEBUI_NODE` | `node` | Single-file executable: Node binary to use. |
| `PI_WEBUI_NO_BROWSER` | unset | Single-file executable: `1` starts the bridge without opening a browser. |
| `PI_WEBUI_DEBUG_RPC` | unset | `1` logs every RPC and session change to the console. |
| `PI_TELEMETRY` | `0` | Passed to pi. Set `1` to opt back into pi's install/update telemetry. |
| `PI_SKIP_VERSION_CHECK` | `1` | Passed to pi, so it does not query `pi.dev` for a newer release. |
| `WHISPER_PORT` | `8081` | Local whisper.cpp server port. |
| `WHISPER_MODEL` | `ggml-base.en.bin` | Default whisper model. |
| `AUTO_WHISPER` | unset | `1` starts the local whisper server with the bridge. |
| `PI_LLAMA_SCAN` | on | `off` disables the local llama.cpp server scan. |
| `PI_GOALS_DIR` | `$WORKSPACE_DIR/.pi/goals` | Goal records used by the goals extension. |

### Data and storage

| Data | Single-file executable | From source / Docker |
|---|---|---|
| Embedded UI + bridge | `<runtime>/bridge`, `<runtime>/web/dist` | the checkout; built to `web/dist` and `bridge/*.js` |
| WebUI settings | `<runtime>/webui-settings.json` | `PI_AGENT_DIR/webui-settings.json` (a `webui-settings.json` next to the bridge takes precedence) |
| Last-session record | `<runtime>/webui-last-session.json` | `PI_AGENT_DIR/webui-last-session-<source>.json` |
| Uploads | `<runtime>/uploads` | `WORKSPACE_DIR/uploads` (`/workspace/uploads` in Docker) |
| Whisper.cpp and models | `<runtime>/bridge/whisper` | `bridge/whisper` (`/app/bridge/whisper` in Docker) |
| Sessions | `PI_SESSION_DIR` | `PI_SESSION_DIR` (default `~/.pi/agent/sessions`) |
| pi config, auth, models | `PI_AGENT_DIR` | `PI_AGENT_DIR` (default `~/.pi/agent`; `/root/.pi` in Docker) |
| Pet sprites | `PI_AGENT_DIR/pets` | `PI_AGENT_DIR/pets` |
| Goals | `WORKSPACE_DIR/.pi/goals` | `WORKSPACE_DIR/.pi/goals` |
| Statistics | computed from session files | computed from session files; not stored |
| Browser state | `localStorage` | reading position, task timer and a settings cache |

The WebUI settings file contains appearance, folders, instances, voice and notification choices. It does not contain provider API keys; those stay in pi's `auth.json` (or the container's environment).

### Network and security

The bridge binds `127.0.0.1` by default, so only this machine can reach it. It can drive a shell and edit files, so exposing it is a deliberate choice and **there is no login**.

- Settings → General → Network enables LAN access and writes `bridge/lan.json`.
- `PI_WEBUI_HOST=0.0.0.0` overrides the file; `"host": "192.168.x.y"` binds one interface.
- In Docker the container binds `0.0.0.0`; the published port is the boundary.
- Accessing another machine's WebUI goes through `/proxy/<origin>/…`; only addresses in the instance list are proxied.

Use LAN access only on a trusted network. For remote access, forward the port over SSH rather than exposing the bridge.

### Telemetry and privacy

The bridge starts pi with `PI_TELEMETRY=0` and `PI_SKIP_VERSION_CHECK=1` unless you set them yourself. pi therefore does not report installs/updates to `pi.dev` and does not check for a newer version. **Settings → Statistics** (`/statistics`) is computed locally from session files and is unaffected.

Set `PI_TELEMETRY=1` to opt back in. Provider API keys are stored by pi, not sent to the WebUI's own services. Speech-to-text and TTS endpoints are whatever you configure; the default browser voice uses the browser's built-in engine.

## Using the WebUI

### Chat and commands

Type a message and press Enter; Shift+Enter inserts a newline. While the agent is working, the **Stop** button aborts the turn, and Esc clears the queue and stops. Messages sent during a turn can be steered or queued as follow-ups.

The `/` menu lists pi's extension commands, prompt templates and skills together with the actions that actually run here: `/compact`, `/new`, `/name`, `/model`, `/reload`, `/clone`, `/copy`, `/session` and `/statistics`. A leading `!` sends a shell command through pi's bash tool. `/llama` is TUI-only and is left out of the menu (it can still be typed). `/mcp` stays in the menu and opens its MCP status notification.

Assistant messages can be copied or spoken, and later turns can be forked into a new branch. Tool cards show the command or arguments while they run, their result when they finish, and an elapsed timer.

### Sessions, forks and folders

Sessions are read from `PI_SESSION_DIR`. The sidebar supports filtering, renaming, export, delete, folders and drag-and-drop filing. Forked sessions appear under their parent with a fold marker. The bridge remembers the session you were in and resumes it after a restart; a session whose recorded working directory no longer exists is skipped with an explanation.

A long session opens at the newest message. History is rendered in the background while you read, and a jump-to-top button appears when it is useful.

### Files, images and media

Attach files with the paperclip, drag-and-drop, or paste from the clipboard. Images are sent as image blocks; other files are passed to the agent as paths. Large files use a raw upload route instead of base64. Re-uploading the same file reuses the stored copy.

Settings → Appearance accepts an avatar, a background image/video and a custom cursor. All of them are uploaded to the WebUI's upload directory. Backgrounds can be cropped, and a background video's audio has its own volume.

### Voice and speech

- **Speech to text**: the browser's own recognition (Chrome/Edge on `localhost` or HTTPS) is the default. A local whisper.cpp server is optional: choose a model, and the WebUI downloads the verified binary and model on first use.
- **Text to speech**: the browser's `speechSynthesis` voices, a local endpoint, or an OpenAI-compatible/`fish-audio` cloud endpoint through the bridge. A 🔊 button on each assistant message speaks it.

### Appearance and fun

Theme accent, gamer mode, font family and size, panel and background transparency, text outline, custom cursor, desk pet and party confetti are in Settings. The chosen font applies to the whole interface; code, tool output and numeric counters stay in a concrete monospace stack (Consolas, Cascadia, DejaVu, Menlo, …). Thinking blocks and tool cards each have a **show** toggle; their **auto-expand** options appear only while that section is shown. **Bash timeout** (General) adds a default limit to bash calls whose model did not set one; the slider runs from off to 8 minutes in 30-second steps and applies to the next command without restarting the agent.

### Instances, subagents and extensions

The agent name at the top of the sidebar opens the instance switcher. It lists this machine and any other WebUI instances you add, including bridges found on the local network. Switching keeps the current page and proxies that instance's HTTP and WebSocket connections.

Instances can be started and stopped from the same menu. The single-file executable starts another copy of itself with its own home; a checkout uses `start-webui.sh`/`.bat`.

Extension UI requests become native dialogs, notifications and status/widget bars. When the pi-subagents extension runs child agents, a **sub-agents** button opens their live state and the session each child is running in. Goals, terminals and MCP status have their own panels or strips.

### Mobile and narrow windows

Under 760 px the sidebar becomes a drawer, the top bar wraps instead of squeezing the session name, and dialogs use the full width. The model and thinking controls stay first in the horizontally scrolling stats row. The app follows the dynamic viewport and safe-area insets, so the composer is not hidden behind mobile browser chrome.

## Building

The runtime is TypeScript: `web/` is bundled by esbuild, and `bridge/` plus `pi-electron/` are compiled with `tsc`. `web/dist` and the emitted `bridge/*.js` / `pi-electron/*.js` files are build outputs, not source.

```sh
npm install
npm run build            # web bundle + bridge
npm run typecheck        # strict typecheck for web and bridge
npm run typecheck:all    # also pi-electron
```

### Single-file executable

```sh
npm run build:webui-launcher
```

This builds `bin/pi-webui` (Linux) and `bin/pi-webui.exe` (Windows), about **0.9 MB** each. The bridge is bundled into one `server.cjs` (including `ws`), and the bridge, the compaction extension and every `web/dist` file are embedded as C arrays. The executable needs Node and pi; it does not contain the Node runtime.

The first run extracts the payload to the runtime directory described above. A payload ID prevents re-extraction on every launch. The build needs gcc (Linux) and zig (Windows, or via `npx @ziglang/cli`).

### Node SEA archives

For a build that does not need a separate Node runtime for the bridge:

```sh
npm run build:webui-bin
```

Output: `dist-webui/pi-webui-<version>-linux-x64.tar.gz` (~41 MB) and `pi-webui-<version>-win-x64.zip` (~32 MB). Each archive contains the Node Single Executable Application plus `web/dist` next to it. pi is still required.

### Desktop

```sh
npm --prefix pi-electron ci
npm run build:desktop    # web + bridge + Electron output
npm --prefix pi-electron run dist
```

## Verification

The repository includes a verification matrix and an independent browser harness.

```sh
./verify-matrix.sh              # host checks
./verify-matrix.sh --docker     # build the image and run the container checks
./verify-matrix.sh --changed    # tests affected by the current diff
```

The matrix covers TypeScript typechecking, the production/test bundles, bridge endpoints, session parsing, Docker paths, and browser-driven UI checks. Browser checks need Chrome, Chromium or Edge (`PI_TEST_BROWSER` overrides discovery). The verification workflow also builds the single-file executable and the containers.

Smaller scripts live in `verify/` (for example `native-smoke.js`, `test-embedded-launcher.js`, and the `test-*.js` browser suites).

## Project layout

```
bridge/                 Node bridge: agent process, RPC relay, HTTP/WebSocket, routes
web/                    browser UI source, stylesheet, HTML entry and esbuild config
pi-electron/            Electron desktop shell and its own bridge management
scripts/                single-file and SEA builders, launcher C source
verify/                 verification scripts and browser harness
start-webui.bat/.sh     native/container launchers
start-app-window.bat    UI in a Chromium app window
Dockerfile              container image with pi installed
docker-compose.yml      container, volumes and port mapping
verify-matrix.sh        full verification suite
```

## Troubleshooting

- **Port already in use** — set `PORT` (or `PI_WEBUI_PORT` for Docker Compose) to another port.
- **`pi` not found / agent exits immediately** — install pi or set `PI_COMMAND`. The bridge prints the agent command and its exit reason.
- **Agent crashed** — the banner offers **Restart agent**. The same session is resumed if its file is still valid.
- **No microphone on a LAN address** — browsers only allow microphone access on secure contexts; use `localhost` or HTTPS.
- **Fonts look wrong** — the interface font is a setting; code and counters intentionally use the monospace stack. A custom font must be installed under the family name the picker shows.
- **Whisper downloads again after an upgrade** — the single-file build keeps it in `<runtime>/bridge/whisper`; in Docker, mount that path if you want it to survive a rebuild.
- **Docker container cannot see a session folder** — use `PI_SESSION_DIR=docker:<container>:<path>` when attaching to an existing agent.
- **LAN access** — enable it in Settings → General or with `PI_WEBUI_HOST`; see [Network and security](#network-and-security).

## Links

- pi coding agent: <https://github.com/earendil-works/pi>
- Source, issues and releases: <https://github.com/lolzore/pi-agent-webui>
