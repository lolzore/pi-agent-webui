/*
 * Compaction-only thinking control.
 *
 * pi reads the session thinking level when it builds a compaction summary. Its
 * RPC surface has no per-compaction option, so this built-in extension uses the
 * `session_before_compact` hook: it fires after pi has prepared the summary and
 * before the summarization request is built, which is exactly where the level
 * is still readable. Setting it to "off" there makes the summary request run
 * without reasoning, and it covers every path - /compact, automatic threshold
 * compaction and overflow recovery - instead of only the turns that happen to
 * end the run.
 *
 * The old version switched the level off at `turn_end` and restored it on
 * `agent_settled`. That missed compactions that happen between turns (pi checks
 * the context before the next assistant response) and left the level off for a
 * whole turn when the run ended in a tool call. The hook is the supported
 * place, and `_getSummarizationRequestAuth` reads the level after it.
 *
 * The extension is loaded by the bridge for real pi processes. It reads the
 * bridge's own settings file on every compaction, so changing the WebUI option
 * does not require an agent restart.
 */
import fs from 'node:fs';

interface ExtensionApi {
  on(event: string, handler: (event?: any, ctx?: any) => any): void;
  getThinkingLevel(): string;
  setThinkingLevel(level: string): void;
}

function settingEnabled(): boolean {
  const file = process.env.PI_WEBUI_COMPACTION_SETTINGS;
  if (!file) return true;
  try {
    const s = JSON.parse(fs.readFileSync(file, 'utf8'));
    return !s || s.compactionThinking !== false;
  } catch {
    return true;
  }
}

export default function compactionThinking(pi: ExtensionApi) {
  // The level the user was on, while a compaction is using "off" instead.
  let previous: string | null = null;

  const restore = () => {
    if (!previous) return;
    const level = previous;
    previous = null;
    try {
      // Do not undo a level the user changed while the summary was running.
      if (pi.getThinkingLevel() === 'off') pi.setThinkingLevel(level);
    } catch { /* the model no longer supports that level */ }
  };

  pi.on('session_before_compact', () => {
    if (settingEnabled()) { restore(); return; }
    if (previous) return;                 // already switched for this compaction
    try {
      const level = pi.getThinkingLevel();
      if (level && level !== 'off') {
        previous = level;
        // pi reads the level when it builds the summarization request, which
        // happens after this hook returns.
        pi.setThinkingLevel('off');
      }
    } catch { /* model without thinking */ }
  });

  // session_compact/session_compact_failed cover manual, threshold and overflow
  // compaction. agent_settled and session_shutdown are belt-and-braces for a
  // cancelled compaction that never emits either one.
  for (const event of ['session_compact', 'session_compact_failed', 'agent_settled', 'session_shutdown']) {
    pi.on(event, () => restore());
  }
}
