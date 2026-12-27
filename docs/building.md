# Building the WebUI by hand

The [README](../README.md) covers the quick paths — the single-file executable
and Docker. This is the manual build: what each script produces and what it
needs.

The runtime is TypeScript. `web/` is bundled by esbuild; `bridge/` and
`pi-electron/` are compiled with `tsc`. `web/dist` and the emitted
`bridge/*.js` / `pi-electron/*.js` files are build outputs, not source.

## Core build

```sh
npm install
npm run build            # web bundle + bridge
npm run typecheck        # strict typecheck for web and bridge
npm run typecheck:all    # also pi-electron
```

Individual pieces:

| Script | Produces |
|---|---|
| `npm run build:web` | the esbuild bundle in `web/dist` |
| `npm run build:bridge` | `bridge/*.js` from TypeScript |
| `npm run build:electron` | the Electron shell in `pi-electron/` |
| `npm run build:desktop` | web + bridge + Electron |
| `npm run lint` | oxlint over `web/src`, `bridge`, `scripts` and the verify tests |

## Run from a source checkout

```sh
npm install
npm run build
./start-webui.sh          # Linux / macOS
start-webui.bat           # Windows
```

On first run the WebUI asks once whether pi runs natively or in a container and
remembers the answer in `bridge/agent-source.txt` (changeable later in Settings -> PI);
the launchers start the bridge without asking in the terminal, and serve the UI on
<http://localhost:3080>. To run the bridge directly:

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

`start-app-window.bat` opens the same UI in a dedicated Edge/Chrome app window,
without a toolchain or Electron.

## Desktop app

```sh
npm --prefix pi-electron ci
npm --prefix pi-electron start       # development
npm --prefix pi-electron run dist    # Linux AppImage/.deb, Windows portable .exe
```

The packaged app starts its own bridge on Electron's Node. pi must still be
installed, or `PI_COMMAND` must point at a `docker exec` command.

## UI without an agent

```sh
npm install
npm --prefix bridge ci
npm run build:bridge
cd bridge
PI_COMMAND="node mock_agent.js" npm start
```

## Single-file executable

```sh
npm run build:webui-launcher
```

Builds `bin/pi-webui-linux` (Linux) and `bin/pi-webui-windows.exe` (Windows), about **1.9 MB**
each. The bridge is bundled into one `server.cjs` (including `ws`), and the
bridge, the compaction extension and every `web/dist` file are embedded as C
arrays.

The executable needs Node and pi; it does not contain the Node runtime. The
first run extracts the payload to the runtime directory described in the README,
and a payload ID prevents re-extraction on every launch.

Needs **gcc** on Linux and **zig** on Windows (or `npx @ziglang/cli`).

## Node SEA archives

For a build that needs no separate Node runtime for the bridge:

```sh
npm run build:webui-bin
```

Output: `dist-webui/pi-webui-<version>-linux-x64.tar.gz` (~41 MB) and
`pi-webui-<version>-win-x64.zip` (~32 MB). Each archive contains the Node Single
Executable Application (`pi-webui-linux` or `pi-webui-windows.exe`) plus `web/dist` next to it. pi is still required.

## Desktop

```sh
npm --prefix pi-electron ci
npm run build:desktop    # web + bridge + Electron output
npm --prefix pi-electron run dist
```

## Verification

The repository includes a verification matrix and an independent browser
harness.

```sh
./verify-matrix.sh              # host checks
./verify-matrix.sh --docker     # build the image and run the container checks
./verify-matrix.sh --changed    # tests affected by the current diff
```

The matrix covers TypeScript typechecking, the production/test bundles, bridge
endpoints, session parsing, Docker paths, and browser-driven UI checks. Browser
checks need Chrome, Chromium or Edge; `PI_TEST_BROWSER` overrides discovery,
which is how it runs on a machine with no system Chromium (a Playwright
`chrome-headless-shell` on `PATH` or under `.browsers/` works). The verification
workflow also builds the single-file executable and the containers.

`--changed` compares the working tree and the current branch against
`PI_TEST_BASE` (default `origin/main`) and maps each changed source path to the
tests that cover it. Tests that are not affected are counted as "not affected"
rather than skipped, so the result stays honest.

Smaller scripts live in `verify/` — for example `native-smoke.js`,
`test-embedded-launcher.js`, and the `test-*.js` browser suites.
