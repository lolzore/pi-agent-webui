/*
 * UI settings state: the defaults, the live SET object, and the two paths that
 * persist it. Split out of app.js (issue #263). Loaded before app.js; the names
 * stay global, so nothing else changed.
 */
import { S } from '@/state';
import { SET } from '@/settings-store';
export { SET } from '@/settings-store';
import { api } from '@/api';
import { instanceKey, migrateFolders } from '@/sessions';
import { applySettings, loadSystemFonts } from '@/settings-ui';


export let settingsLoaded = false;

export function saveSettings(force?: any) {
  delete SET.ttsApiKey;   // bridge-owned; never cached or posted by the page
  applySettings();
  try { localStorage.setItem('piwebui-settings', JSON.stringify(SET)); } catch { /* cache only */ }
  // The server REPLACES its settings file with what is posted, so saving before
  // the server's own copy has been read would erase the user's settings (avatar,
  // wallpaper, folders, ...) and replace them with this browser's defaults. That
  // happened whenever the first settings fetch was slow or failed and the
  // first-run dialog was dismissed. `force` is only for callers that already
  // know they hold the server's copy.
  if (!settingsLoaded && !force) return Promise.resolve();
  // authoritative copy lives in webui-settings.json next to the project
  // (the promise is returned so a caller that then depends on the server's
  // copy - adding an instance and switching to it, say - can wait for it)
  return fetch(api(`/api/ui-settings?from=${encodeURIComponent(SETTINGS_CLIENT_ID)}`), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(SET),
  }).catch(() => {});
}

/* Saved settings changed in another tab. Reload the server's copy so this
 * page's next save does not post a stale SET over the other tab's change - the
 * last-writer-wins bug. A save in flight is shared, not stacked. */
export let settingsReload: any = null;
export function reloadSettingsFromServer() {
  if (settingsReload) return settingsReload;
  settingsReload = loadServerSettings().finally(() => { settingsReload = null; });
  return settingsReload;
}

export async function loadServerSettings() : Promise<any> {
  try {
    const data: any = await fetch(api('/api/ui-settings')).then((r?: any) => r.json());
    if (data && Object.keys(data).length) {
      Object.assign(SET, data);
      migrateFolders();
      applySettings();
      // Issue #293: a custom font saved as a registry label ("RWBY-Z-Regular")
      // is not a family CSS can match. The picker's list is what knows the real
      // name, so load it once for readers who chose a custom font - the
      // reconcile step repairs the stored value.
      if (SET.fontFamily) loadSystemFonts().catch(() => { /* old bridge */ });
    }
    settingsLoaded = true;
  } catch { /* offline bridge: keep cache */ }
}

/* Identifies this page in a settings save, so the broadcast that tells other
 * tabs to reload is ignored by the tab that caused it. */
export const SETTINGS_CLIENT_ID = Math.random().toString(36).slice(2) + Date.now().toString(36);

/* Per-session reading position and run clock, keyed per instance. Split out of
 * app.js with the settings state (issue #263). */
export function sessionUiKey() {
  const p = S.viewSession || (S.state && S.state.sessionFile) || 'none';
  // ...and per instance: the same path on two machines is two different sessions.
  return `piwebui-session-ui:${instanceKey()}:${String(p).slice(-120)}`;
}
export function saveSessionUi(patch?: any) {
  try {
    const raw = localStorage.getItem(sessionUiKey());
    const cur = raw ? JSON.parse(raw) : {};
    localStorage.setItem(sessionUiKey(), JSON.stringify({ ...cur, ...patch, at: Date.now() }));
  } catch { /* private mode / quota */ }
}
export function loadSessionUi() {
  try {
    const raw = localStorage.getItem(sessionUiKey());
    if (!raw) return null;
    const d = JSON.parse(raw);
    // old enough to be noise rather than state
    if (!d || !d.at || Date.now() - d.at > 12 * 3600 * 1000) return null;
    return d;
  } catch { return null; }
}
