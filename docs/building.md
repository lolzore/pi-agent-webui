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

## Single-file executable

```sh
npm run build:webui-launcher
```

Builds `bin/pi-webui` (Linux) and `bin/pi-webui.exe` (Windows), about **0.9 MB**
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
Executable Application plus `web/dist` next to it. pi is still required.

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
