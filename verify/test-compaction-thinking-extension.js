/*
 * Issue #292: automatic compaction must also be able to run without thinking.
 *
 * The bridge loads bridge/compaction-thinking.js as a pi extension. pi does not
 * expose a per-compaction thinking option, so the extension switches the level
 * to off inside `session_before_compact` - the hook pi runs after preparing the
 * summary and before it builds the summarization request - and restores the
 * user's level when the compaction finishes or fails. This covers threshold,
 * overflow and manual compaction, and is tested here without a real provider.
 *
 * Usage: node test-compaction-thinking-extension.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const settings = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'verify-compact-think-')), 'settings.json');
process.env.PI_WEBUI_COMPACTION_SETTINGS = settings;
const ext = require(path.join(__dirname, '..', 'bridge', 'compaction-thinking.js')).default;

const handlers = new Map();
const pi = {
  level: 'high',
  on(event, fn) { handlers.set(event, fn); },
  getThinkingLevel() { return this.level; },
  setThinkingLevel(level) { this.level = level; },
};
ext(pi);
const ctx = {};
const emit = async (event, payload) => {
  const fn = handlers.get(event);
  assert(fn, 'no handler for ' + event);
  await fn(payload || {}, ctx);
};

(async () => {
  assert.equal(handlers.has('agent_end'), false, 'agent_end fires before pi compaction; it must not restore');
  assert(handlers.has('session_before_compact'), 'the compaction hook is missing');
  fs.writeFileSync(settings, JSON.stringify({ compactionThinking: false }));

  // The hook runs before pi reads the level for the summary request.
  await emit('session_before_compact');
  assert.equal(pi.level, 'off', 'session_before_compact did not switch thinking off');

  // A second hook for the same compaction must not lose the level to restore.
  await emit('session_before_compact');
  assert.equal(pi.level, 'off', 'a repeated hook changed the level again');

  await emit('session_compact');
  assert.equal(pi.level, 'high', 'session_compact did not restore thinking');

  // A failed compaction restores too, and the fallback settles after an aborted
  // one that emitted neither event.
  await emit('session_before_compact');
  await emit('session_compact_failed');
  assert.equal(pi.level, 'high', 'session_compact_failed did not restore thinking');

  await emit('session_before_compact');
  await emit('agent_settled');
  assert.equal(pi.level, 'high', 'agent_settled did not restore thinking');

  // A level the user picks while the summary runs is not overwritten.
  await emit('session_before_compact');
  pi.level = 'medium';
  await emit('session_compact');
  assert.equal(pi.level, 'medium', 'restore overwrote a level changed during compaction');

  // The option on (the default): leave the session level alone.
  pi.level = 'high';
  fs.writeFileSync(settings, JSON.stringify({ compactionThinking: true }));
  await emit('session_before_compact');
  assert.equal(pi.level, 'high', 'enabled option still changed thinking');
  await emit('session_compact');
  assert.equal(pi.level, 'high', 'enabled option changed thinking on restore');

  console.log('  PASS #292 compaction thinking is switched off in the hook and restored');
})();
