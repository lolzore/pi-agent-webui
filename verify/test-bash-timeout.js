/*
 * The built-in bash-timeout extension: a bash call without a timeout gets the
 * configured one, an explicit timeout is never overwritten, and 0 turns the
 * feature off. The extension reads the WebUI settings file on every call, so the
 * test rewrites that file instead of restarting anything.
 *
 * Usage: node test-bash-timeout.js
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');


const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-bash-timeout-'));
const settings = path.join(scratch, 'webui-settings.json');
const oldSettingsEnv = process.env.PI_WEBUI_SETTINGS_FILE;
const oldCompactionEnv = process.env.PI_WEBUI_COMPACTION_SETTINGS;
process.env.PI_WEBUI_SETTINGS_FILE = settings;
delete process.env.PI_WEBUI_COMPACTION_SETTINGS;

const fail = (m) => { console.error('FAIL: ' + m); process.exit(1); };
const ok = (m) => console.log('  PASS ' + m);
const write = (value) => fs.writeFileSync(settings, JSON.stringify(value));

(async () => {
  const mod = await import('../bridge/bash-timeout.js');
  const handlers = [];
  mod.default({ on: (event, handler) => { if (event === 'tool_call') handlers.push(handler); } });
  if (handlers.length !== 1) fail('the extension did not register one tool_call handler');
  const run = (input, toolName = 'bash') => {
    const event = { toolName, input: { command: 'sleep 1', ...input } };
    handlers[0](event);
    return event.input;
  };

  write({});
  let input = run({});
  if (input.timeout !== 300) fail(`a pre-existing settings file should default to 300 seconds, got ${input.timeout}`);

  fs.rmSync(settings);
  input = run({});
  if (input.timeout !== 300) fail(`a missing settings file should default to 300 seconds, got ${input.timeout}`);

  write({ bashTimeout: 90 });
  input = run({});
  if (input.timeout !== 90) fail(`expected 90 seconds, got ${input.timeout}`);

  input = run({ timeout: 10 });
  if (input.timeout !== 10) fail(`an explicit timeout was overwritten (${input.timeout})`);

  input = run({}, 'read');
  if (input.timeout !== undefined) fail('a non-bash tool was modified');

  write({ bashTimeout: 0 });
  input = run({});
  if (input.timeout !== undefined) fail('0 did not disable the default timeout');

  write({ bashTimeout: 15 });
  input = run({});
  if (input.timeout !== 30) fail(`the 30-second lower bound was not applied (${input.timeout})`);

  write({ bashTimeout: 999 });
  input = run({});
  if (input.timeout !== 480) fail(`the 480-second upper bound was not applied (${input.timeout})`);

  // The bridge's fallback variable is used when the generic name is absent.
  delete process.env.PI_WEBUI_SETTINGS_FILE;
  process.env.PI_WEBUI_COMPACTION_SETTINGS = settings;
  write({ bashTimeout: 120 });
  input = run({});
  if (input.timeout !== 120) fail(`the bridge settings fallback was not read (${input.timeout})`);

  ok('default, configured, explicit, non-bash, off, clamped, and fallback cases');
  if (oldSettingsEnv === undefined) delete process.env.PI_WEBUI_SETTINGS_FILE; else process.env.PI_WEBUI_SETTINGS_FILE = oldSettingsEnv;
  if (oldCompactionEnv === undefined) delete process.env.PI_WEBUI_COMPACTION_SETTINGS; else process.env.PI_WEBUI_COMPACTION_SETTINGS = oldCompactionEnv;
  fs.rmSync(scratch, { recursive: true, force: true });
})().catch((e) => { console.error(e.stack || e); process.exit(1); });
