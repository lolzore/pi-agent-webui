import { S } from '@/state';

/* Prefix match, not a path comparison: a call to /api/tts-key is as local as
 * /api/tts itself. One compiled test replaces a 13-entry scan on every call. */
const LOCAL_API = /^\/api\/(?:ui-settings|lan|instance-card|system-fonts|whisper-status|whisper-start|whisper-log|tts|pets|petdex-search|pet-file|proxy\/)|^\/proxy\//;
export function api(path?: any) {
  const p = String(path);
  if (!S.remote || LOCAL_API.test(p)) return path;
  return `/proxy/${encodeURIComponent(S.remote)}${p}`;
}
