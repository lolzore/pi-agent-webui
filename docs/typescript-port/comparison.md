# Pi Agent WebUI: JavaScript → TypeScript comparison

Status: complete rewrite on `feat/typescript-rewrite`, forked from `origin/main`
(`41196615c2ba7e3ec208bff331977676df7eccbe`). Runtime measurements below were
taken at commit `5ec843b`, after a final cleanup of the TypeScript source and
build. The measurements were taken on the TypeScript rewrite branch, while its
pull request was still open; that pull request is not on the public repository,
so there is no link to give here. The original checkout (`pr-281`) and `main`
were not modified.

## Scope

| Area | Before | After |
|---|---|---|
| `web/` | 36 classic-script JS files | 41 runtime ES-module TS files, plus `test-main.ts`, `test-harness.ts` and one ambient declaration; esbuild bundle |
| `bridge/` | 23 CommonJS JS files | 23 TypeScript ESM files (`"type": "module"`) |
| `pi-electron/` | 9 JS/CJS files | 9 TS/CTS files (`.cts` → `.cjs` preloads; one ambient declaration) |
| `verify/` | 112 JS test/tool files | 113 JS files (unchanged contract, plus `bench-port.js`) |

`verify/` deliberately stays JavaScript: it is the independent parity harness,
and changing the tests while rewriting the product would remove the safety net.
Only mechanical updates were made (asset discovery, ESM import of
`plain-models`, `.mjs` mock copy, Chrome 158 `flow-end`, build skip in the
launcher test).

## Lines and source size

Measured with `wc -l` and `stat`, excluding `node_modules` and generated output.

| Area | Baseline files | Baseline lines | Baseline bytes | Rewrite files | Rewrite lines | Rewrite bytes |
|---|---:|---:|---:|---:|---:|---:|
| Web source | 36 | 16,983 | 781,101 | 44 | 18,235 | 906,308 |
| Bridge source | 23 | 9,327 | 423,690 | 23 | 9,305 | 433,788 |
| Electron source | 9 | 1,015 | 43,060 | 9 | 925 | 39,544 |
| **Runtime total** | **68** | **27,325** | **1,247,851** | **76** | **28,465** | **1,379,640** |
| Verify harness | 112 | 19,777 | 1,069,524 | 113 | 20,287 | 1,090,357 |

TypeScript source is **+4.2% lines / +10.6% bytes** over the JS it replaces.
The increase is type annotations, explicit imports/exports, the small
state/API/dom modules extracted to break ESM cycles, and the verification-only
global surface. The final cleanup removed 60 redundant ESM `'use strict'`
directives, replaced the codemod's `__require_*` aliases with ordinary ES
imports, and made `noUnusedLocals` / `noUnusedParameters` part of all three
typechecks.

The emitted JavaScript is reported separately so minification is not compared
with source:

| Emitted output | Baseline | Rewrite |
|---|---:|---:|
| Bridge JS | 9,327 lines / 423,690 B | 10,516 lines / 496,048 B |
| Electron JS/CJS | 9 files / 1,015 lines / 43,060 B | 8 files / 972 lines / 42,166 B |
| Web JS | 36 files / 781,101 B | 1 file / 308,027 B (minified, UTF-8) |

## Production asset size

| Metric | Baseline | Rewrite | Change |
|---|---:|---:|---:|
| Static requests for first paint | 38 (36 JS + CSS + HTML) | 3 (JS + CSS + HTML) | **−92%** |
| Raw bytes (JS + CSS + HTML) | 963,481 | 427,866 | **−55.6%** |
| Per-file `gzip -9` sum | 311,522 | 126,622 | **−59.4%** |
| JS only, gzip | ~236 KB | 100,359 | **≈−58%** |
| CSS only, gzip | ~29 KB | 13,233 | **≈−55%** |
| Source map (not requested by the page) | none | not shipped | optional; `PI_BUILD_SOURCEMAPS=1` |

The production bundle is served from `web/dist`; the bridge's build cache-buster
still versions every JS/CSS URL and `/api/health` still reports the build id.
esbuild now emits the page's UTF-8 text directly instead of escaping every
emoji and accented string as `\uXXXX`, which saves about 1 KB of raw JS.

## Performance

Tool: `verify/bench-port.js`, same machine, same synthetic fixture (41 sessions,
40 × 12 messages, one 8,000-message/3.58 MB session), headless Chrome 158,
HTTP cache disabled. Baseline and rewrite were run back-to-back at 9 iterations
each to limit machine drift. Raw data:
[`baseline/bench-final.json`](baseline/bench-final.json),
[`rewrite-bench-final.json`](rewrite-bench-final.json).

| Metric | Baseline | Rewrite | Change |
|---|---:|---:|---:|
| Bridge cold start to `/api/health` | 80.83 ms | 80.32 ms | −0.6% |
| Bridge cold start p95 | 84.28 ms | 84.32 ms | 0.0% |
| `/api/sessions` median | 2.692 ms | 2.517 ms | −6.5% |
| `/api/session-messages` (8k messages) | 34.27 ms | 36.60 ms | +6.8%* |
| Browser: navigate → session row | 72.23 ms | 59.34 ms | **−17.8%** |
| Browser: DOMContentLoaded | 37.50 ms | 24.10 ms | **−35.7%** |
| Browser: load event | 39.40 ms | 24.30 ms | **−38.3%** |
| Browser: resources | 55 | 20 | **−63.6%** |
| Browser: transfer bytes | 988,216 | 461,241 | **−53.3%** |
| Browser: decoded bytes | 971,716 | 455,241 | **−53.2%** |
| Bridge RSS after browser boot | 104.0 MB | 115.4 MB | +11.0% |
| Browser JS heap after 9 loads | 6.7 MB | 9.1 MB | +35.8% |

\* The transcript read was faster in the earlier paired run (32.43 ms → 30.71
ms). The final paired run puts it 2.3 ms slower; sub-40 ms timings on this
machine move with scheduler and page-cache state. The request count and the
streaming implementation are unchanged, so this is noise rather than a new
regression. Sub-millisecond `/api/health` timings are likewise dominated by
scheduler noise; the single-request reduction is the meaningful number.

Bridge cold start and API parse cost are effectively unchanged (the bridge is
still Node parsing the same JSONL). The browser is materially faster and moves
about half the bytes. `resources` falls from 55 to 20 because 36 script
requests become one; the remaining count is API/WebSocket traffic.

The RSS/heap increase is the honest trade-off: the minified bundle plus the
compatibility global table keeps more code live in one realm than 36
separately parsed scripts did. It is not visible in wall time,
DOMContentLoaded or load. No regression was measured in user-visible latency.

### Build time (new step)

A full `npm run build:desktop` (esbuild web + `tsc` bridge + `tsc` Electron) is
**2.25 s** wall, **~227 MB** peak RSS on this machine. The baseline had no build
step; this is the cost of the TypeScript/ESM architecture. Removing Vite and
the ESLint toolchain during the final cleanup cut the earlier 3.11 s / ~275 MB
build. Docker's multi-stage build does the same compile in the builder stage,
so the runtime image contains only emitted JavaScript, `web/dist`, and `ws`.

## Verification evidence

| Gate | Result |
|---|---|
| `npm run typecheck:all` | 0 errors (strict web/bridge/electron, `noUnusedLocals`, `noUnusedParameters`) |
| Lint | not shipped; strict typecheck remains as the typed gate |
| `./verify-matrix.sh` (host, Chrome 158) | **246 passed, 0 failed, 2 skipped** |
| `./verify-matrix.sh --docker` (final) | **252 passed, 0 failed, 2 skipped** |
| Docker image | builds; container serves page/assets/health and passes injection/docker-session checks |
| Electron smoke | `npm --prefix pi-electron test` passes (WebUI + top-level feed + toolbar) |
| Electron packaging | `npm --prefix pi-electron run dist:linux` produces AppImage and deb |
| Baseline failure | Chrome 158 reports `justify-content: flex-end` as `flow-end`; the test now accepts both. This was the only baseline failure and is not a product regression. |

The two final skips are the unit-section injection check (the Docker section runs
the same checks) and the stopping-queue check when the shared mock cannot be
driven into a busy turn. Both are deliberate `exit 77` skips, not passes.

## Port notes

- **Web** is one ES-module graph with a small esbuild production build. `@/` is the path
  alias. The 36 classic scripts became explicit imports; the old global surface
  is installed on `globalThis` by `test-harness.ts` only for the independent
  browser harness (and user snippets that read names such as `S`, `SET`,
  `paintLive`, `rpc` and `sendPrompt`). Production does not carry those getters.
  Functions are writable; stateful exported `let`s are live getters. `rpc`,
  `sendPrompt`, `send`, `switchToSession`, `renderSessionFromDisk` and
  `desktopHost` have small dispatchers so existing tests can still monkey-patch
  the globals and observe calls.
- **Cycles** that would have produced TDZ errors were broken by extracting
  `state.ts`, `api.ts`, `dom.ts` and `settings-store.ts` below the feature
  modules, not by falling back to global scripts.
- **Bridge** is ESM TypeScript compiled 1:1 in place (`bridge/server.js` is a
  build output) to preserve entrypoints, test spawns and filesystem-relative
  behavior. `bridge/package.json` is `"type": "module"`. The one-shot migration
  codemods and their generated `__require_*` aliases were removed in the final
  cleanup; the source now uses ordinary ES imports.
- **Electron** compiles in place; preload `.cts` files emit `.cjs`. Packaging
  copies only emitted bridge JS and `web/dist`.
- **Dockerfile** is multi-stage: root `npm ci`, bridge `npm ci`, build, then a
  runtime image with emitted JS, `web/dist`, and the bridge's runtime `ws`.
- **Launchers** (`start-webui.sh`/`.bat`) and npm `prestart`/`predist` hooks run
  the build automatically. `PI_WEBUI_SKIP_BUILD=1` exists for the first-run
  launcher test.

## Caveats

- The benchmark is a local synthetic fixture, not production traffic. Medians
  hide tail latency; p95 is in the JSON files.
- The baseline and rewrite runs were taken seconds apart, but the machine was
  not pinned/isolated. Cold-start and API differences are within normal JIT
  and scheduler variance except where the request count changes.
- The rewrite is strict-mode TypeScript, but the dynamic pi RPC and JSONL
  boundaries use explicit `any` (~3,088 mentions). There are no `@ts-nocheck`,
  `@ts-ignore` or `@ts-expect-error` suppressions in first-party code.
- `verify/` remains JavaScript by design. It is the independent parity layer,
  not part of the shipped WebUI.
