# Packaged Electron comparison

Both branches were built on the same machine with **Electron 44.9.0**, **version
0.1.4**, Linux x64, using `electron-builder --linux --publish never`.

| | `origin/main` (`4119661`) | TypeScript rewrite + build fixes |
|---|---:|---:|
| AppImage, bytes | 125,843,499 | 125,654,851 |
| `.deb`, bytes | 99,749,420 | 99,608,716 |
| Unpacked resources, bytes | 1,640,397 | 1,157,149 |
| `app-bridge/web`, bytes | 963,481 (38 files) | 425,296 (3 files) |
| `app-bridge/bridge`, bytes | 424,849 (26 files) | 476,209 (24 files) |
| `app.asar`, bytes | 116,154 | 119,731 |

The AppImage is dominated by the Electron/Chromium runtime, so the artifact
shrink is small (**−188,648 bytes, −0.15%**; the deb is −140,704 bytes,
−0.14%). The application-specific resources are materially smaller: the web
side drops from 38 files / 963 KB to 3 files / 425 KB (**−55.9%**), and
`app-bridge` as a whole drops from 1.39 MB to 0.90 MB (**−35.1%**). The bridge
JS is larger after the TypeScript emit; its source maps are still disabled.

Production builds use the small esbuild bundler; source maps are opt-in now
(`PI_BUILD_SOURCEMAPS=1 npm run build:web`); the default bundle no longer ships
the generated debug map. The test-only
`mock_agent.js` is excluded from both the Docker image and the packaged
Electron bridge.

## Runtime

The packaged `linux-unpacked` app was started with its built-in `--test` smoke
path (hidden window, local feed URL, isolated user data). Five runs per build;
wall time is until the app prints its verdict. RSS is the sum of the Electron
process tree sampled at 25 ms, with steady RSS sampled between 1.5 s and 2.5 s.

| Metric | `origin/main` | rewrite | Change |
|---|---:|---:|---:|
| Smoke wall time, median | 3.937 s | 3.813 s | −3.1% |
| Smoke wall time, best | 3.927 s | 3.799 s | −3.3% |
| Steady RSS, median | 1,213.8 MB | 1,205.7 MB | −0.7% |
| Peak RSS, median | 1,501.9 MB | 1,490.3 MB | −0.8% |

The difference is small and within run-to-run noise on this machine; the
rewrite is not a meaningful Electron startup or memory regression. The RSS
figures include Electron, the WebUI, the bridge and the local feed view, and
shared pages are counted per process, so use them for the comparison rather
than as an absolute memory budget.
