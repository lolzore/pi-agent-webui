# pi compatibility

The WebUI does not embed pi. It spawns `pi --mode rpc` and speaks its JSONL RPC
protocol, which makes the RPC surface — not pi's internals — the compatibility
boundary. That is also why `Dockerfile` pins a version rather than tracking
`latest`: a silent major bump should not be able to break an image that used to
build.

The pin is `@earendil-works/pi-coding-agent` **1.10.0**, overridable with
`--build-arg PI_PACKAGE=... --build-arg PI_VERSION=...`.

This file records what was checked when the pin moved from 1.3.0 to 1.10.0, so
the next bump starts from a list instead of from scratch. Each entry says whether
it needed anything, and how that was established.

## Breaking changes, 1.3.0 → 1.10.0

### 1.8.0 — `getShellConfig()` returns `commandTransport: "env"`

**Unaffected.** Nothing here reads that config. `getShellConfig` and
`SHELL_COMMAND_ENV_VAR` do not appear anywhere in `bridge/` or `web/`; the bridge
spawns the agent itself with `execFile`, from `PI_COMMAND`, as an argv array.
There is no shell-config-driven spawn to change.

### 1.8.0 — `SessionManager.open(path)` without `sessionDir`

**Unaffected.** The bridge never constructs a `SessionManager` — `SessionManager`
does not appear in `bridge/*.ts`. It asks pi over RPC, so `/new`, `/fork`,
`/clone` and the resume hint all go through pi's own RPC handlers and inherit
whatever pi does.

### 1.8.0 — `openrouter-images` renamed to `openrouter-chat-images`

**Unaffected in this repository.** `openrouter-images` appears nowhere in the
tree. The rename bites only a **user's own `models.json`**: an entry written
against 1.3.0 that meant the chat-images provider now means the `POST /images`
endpoint. That is a migration for whoever wrote the file, not for the WebUI.

### 1.7.0 — telemetry reporting and `PI_TELEMETRY` removed

**Handled.** `PI_TELEMETRY=0` is gone from `Dockerfile` and from
`docker-compose.yml`; on 1.10.0 the variable means nothing.

`bridge/agent.ts` still forces `PI_TELEMETRY=0` on the child it spawns, and that
is deliberate rather than an oversight: it is a no-op on pi 1.7.0 and newer, and
it is the only thing holding the default off for someone who runs the WebUI
against an older pi, where the variable still does something. Removing it from
the image while leaving it there would have been cosmetic, so both facts are
written down next to the code.

### 1.6.0 — extension `render()` returns `readonly string[]`

**Unaffected.** The two built-in extensions register event hooks and nothing
else — `pi.on('session_before_compact')`, `pi.on('tool_call')`, and a cleanup
hook. Neither defines `render()`, so there is no in-place mutation to throw and
no `super.render()` in a subclass.

### 1.10.0 — codemode `reachesTools` returns no tools

**Unaffected.** The WebUI does not use codemode.

## Capabilities that ride on the bump

### The thinking-level menu and template-reported levels

`refreshLevels()` (`web/src/app.ts`) asks pi for
`get_available_thinking_levels` and renders exactly what comes back; the bridge
passes that RPC through untouched. So 1.10.0's llama.cpp levels, taken from the
chat template's `chat_template_caps.reasoning_effort_levels`, appear in the menu
with no change here — as does the absence of `off` for a model that rejects it,
like GPT-6.3 Astra.

One limitation is worth naming: when pi reports **no** levels at all, the menu
falls back to offering `off` so that it is never empty. That is right for a model
which cannot think and wrong for one which refuses `off`. The page cannot tell
those apart from the answer it is given, so this is left as it is rather than
guessed at.

### Model labels and ranking

pi 1.9.0 labels and ranks its models. `refreshModels()`
(`web/src/model-menu.ts`) now carries both through: the option text prefers
`label`, and the list is ordered by `rank`.

Both are guarded so that a catalogue which supplies neither is rendered exactly
as before — the text falls back to `name`, and the order is only touched when
*every* model has a rank. Reordering a half-ranked list would move the unranked
ones to one end for no reason, and favourites are pinned on top of whatever order
this produces.

## What has not been checked

- **No image has been built or run against 1.10.0.** The pin was changed and the
  six breaking changes were traced through the source, but
  `docker compose up --build` was not executed here.
- **pi 1.10.0 is not installed in the environment this was written in**, so the
  label and rank behaviour was reasoned about from the protocol rather than
  observed. Both are written to be inert when the fields are absent.
- The RPC surface itself was not diffed between 1.3.0 and 1.10.0.
