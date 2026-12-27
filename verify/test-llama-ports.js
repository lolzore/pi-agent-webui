/*
 * Issue #57: llama.cpp's default port changed to 9931.
 *
 * The bridge probes local/LAN ports itself to find a running llama-server even
 * when pi has not been pointed at it yet. Those candidate lists must include
 * the new default (9931) as well as the old fallbacks.
 *
 * Usage: node test-llama-ports.js
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const fail = (m) => { console.error('FAIL: ' + m); process.exit(1); };

(async () => {
  const mod = await import(path.resolve(__dirname, '..', 'bridge', 'llama.js'));
  if (typeof mod.default !== 'function') fail('llama.js has no default export');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-llama-ports-'));
  try {
    const llama = mod.default({
      PI_AGENT_DIR: tmp,
      PI_AUTH_FILE: path.join(tmp, 'auth.json'),
      PI_MODELS_FILE: path.join(tmp, 'models.json'),
      PI_SETTINGS_FILE: path.join(tmp, 'settings.json'),
      WORKSPACE_DIR: tmp,
      fs, os, path,
      readJsonSafe: () => null,
    });
    if (!Array.isArray(llama.LOCAL_LLAMA_PORTS) || llama.LOCAL_LLAMA_PORTS[0] !== 9931) {
      fail('LOCAL_LLAMA_PORTS does not probe 9931 first: ' + JSON.stringify(llama.LOCAL_LLAMA_PORTS));
    }
    if (!Array.isArray(llama.LLAMA_LAN_PORTS) || !llama.LLAMA_LAN_PORTS.includes(9931)) {
      fail('LLAMA_LAN_PORTS does not include 9931: ' + JSON.stringify(llama.LLAMA_LAN_PORTS));
    }
    const candidates = llama.llamaServerCandidates();
    for (const url of ['http://127.0.0.1:9931', 'http://localhost:9931']) {
      if (!candidates.includes(url)) fail('local candidate list is missing ' + url + ': ' + JSON.stringify(candidates));
    }
    console.log('  local ports: ' + llama.LOCAL_LLAMA_PORTS.join(', ') + '; LAN ports: ' + llama.LLAMA_LAN_PORTS.join(', '));
    console.log('  PASS #57 llama.cpp probing includes the new default port 9931');
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* gone */ }
  }
})().catch((e) => fail(e && e.stack ? e.stack : String(e)));
