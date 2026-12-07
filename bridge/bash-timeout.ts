/*
 * A default timeout for bash calls that did not ask for one.
 *
 * pi's bash tool waits forever when the model omits `timeout`. A wedged build,
 * an interactive prompt or a server that never exits then holds the turn open
 * until the reader notices. This built-in extension fills the gap at the
 * `tool_call` hook, where pi lets a handler patch the arguments before the tool
 * runs. An explicit timeout from the model always wins; a setting of 0 leaves
 * the tool untouched.
 *
 * The WebUI settings file is read on every call, so moving the slider applies
 * to the next command without restarting the agent.
 */
import fs from 'node:fs';

interface ExtensionApi {
  on(event: 'tool_call', handler: (event?: any) => any): void;
}

const DEFAULT_SECONDS = 300;
const MIN_SECONDS = 30;
const MAX_SECONDS = 480;

function configuredSeconds(): number {
  const file = process.env.PI_WEBUI_SETTINGS_FILE || process.env.PI_WEBUI_COMPACTION_SETTINGS;
  if (!file) return DEFAULT_SECONDS;
  try {
    const settings = JSON.parse(fs.readFileSync(file, 'utf8'));
    // A settings file written before this option existed has no key. Match the
    // Settings default (five minutes) instead of silently turning the feature
    // off until the next save writes the key.
    if (settings.bashTimeout === undefined || settings.bashTimeout === null) return DEFAULT_SECONDS;
    const value = Number(settings.bashTimeout);
    if (!Number.isFinite(value) || value <= 0) return 0;   // an explicit 0 is off
    // The slider is a 30-second grid from 0 to 480. Clamp a hand-edited file to
    // the same range instead of sending pi a timeout it will reject.
    return Math.max(MIN_SECONDS, Math.min(MAX_SECONDS, Math.round(value / 30) * 30));
  } catch {
    // An unreadable settings file should not remove the safety net either.
    return DEFAULT_SECONDS;
  }
}

export default function bashTimeout(pi: ExtensionApi) {
  pi.on('tool_call', (event?: any) => {
    if (!event || event.toolName !== 'bash' || !event.input) return;
    // 0 is pi's own "not specified" state for this field; any number is a
    // deliberate choice by the model.
    if (event.input.timeout !== undefined) return;
    const seconds = configuredSeconds();
    if (seconds) event.input.timeout = seconds;
  });
}
