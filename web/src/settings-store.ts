/*
 * The defaults and the live settings object.
 *
 * Kept free of feature imports so a module that app.ts imports can read SET
 * before app.ts itself has finished evaluating. settings-state owns loading,
 * saving and the per-session reading position.
 */

const DEFAULT_SETTINGS: Record<string, any> = {
  agentName: 'pi',        // display name next to the agent's messages
  userName: 'you',        // display name next to the reader's own messages (#7)
  avatar: null,           // dataURL shown next to the agent's name
  userAvatar: null,       // dataURL shown on the reader's own messages (#7)
  userAvatarCrop: null,   // {x, y, z} — manual crop of the reader's picture
  ttsVoiceURI: null,      // preferred browser speechSynthesis voice
  ttsRate: 1.05,
  voiceAutoSend: false,   // send the composer automatically after voice input
  showThinking: true,     // show/hide thinking blocks
  showToolCalls: true,    // show/hide tool call cards entirely
  // blockImages lives in pi now (settings.json images.blockImages, issue #214)
  partyConfetti: true,    // celebrate a reply that contains a party emoji (issue #201)
  autoExpandThinking: false, // render thinking blocks open by default
  autoExpandTools: false, // render tool call output open by default
  bashTimeout: 300,       // seconds added to bash calls that omitted a timeout; 0 = off
  sttEndpoint: '',        // whisper-compatible transcription endpoint
  sttBackend: 'browser',  // 'browser' (built in, default) | 'whisper' (local server, downloaded on demand)
  sttModel: 'ggml-base.en.bin', // whisper.cpp model id
  instances: [],          // other pi agents to switch between: [{id, name, url}]
  favouriteModels: [],    // "provider||id" keys pinned to the top of the model picker
  defaultModel: '',       // "provider||id" a new chat starts on ('' = keep the last used) - issue #176
  ttsBackend: 'browser',  // 'browser' | 'endpoint' (local server) | 'fish' | 'openai' (cloud, via the bridge)
  // The cloud key is stored by the bridge and set through /api/tts-key; it is
  // deliberately not part of SET (which is cached and posted by the page).
  ttsCloudModel: '',      // fish: s1 ; openai-compatible: tts-1, gpt-4o-mini-tts, …
  ttsCloudVoice: '',      // fish: reference id ; openai-compatible: alloy, nova, …
  ttsCloudUrl: '',        // blank = the service's own endpoint
  ttsEndpoint: '',        // OpenAI-compatible /v1/audio/speech server (Piper etc.)
  ttsModel: 'piper',
  ttsVoiceName: '',
  themeAccent: null,      // custom accent color
  themeBg: null,          // background image (URL or dataURL) or video URL
  onboarded: false,       // first-launch setup completed
  shortsProvider: 'instagram', // 'instagram' | 'tiktok' | 'youtube' | 'none'
  shortsAutoOpen: false,  // open the feed while the agent runs, close it when the run finishes
  shortsMode: 'panel',    // 'panel' (in-app split) | 'window' (side window, full feed) | 'tab' — legacy 'split'='panel', 'popup'='window'
  reelsWidth: null,       // px — the shorts panel width, remembered across launches
  reelsOpen: false,       // was the shorts panel open? restored on load
  forkCollapsed: {},      // parent session path -> true while its branches are folded away
  autoContinueAfterCompaction: true, // nudge the agent to keep working after a compaction
  compactionThinking: true, // use the session thinking level for manual /compact (issue #292)
  fontFamily: '',         // '' | 'mono' | 'serif' | 'rounded' | a system font family
  chatFontSize: 14,       // px — chat + composer text size
  chatOpacity: 100,       // 0-100 — chat chrome (composer/topbar/sidebar) opacity
  textOutline: true,      // outline chat text so it stays readable over a background
  textOutlineColor: '#000000', // outline colour
  avatarSize: 34,         // px — agent profile image in the chat
  avatarCrop: null,       // {x, y, z} — manual crop of the profile image
  // The reader's own picture uses the agent's size and animated-avatar rules, so
  // there is no separate size setting: one dial moves both sides together.
  bgCrop: null,           // {x, y, z} — manual crop of the background
  typeAnywhere: false,    // start typing in the composer without clicking it
  composerPreview: false, // show a markdown preview of the composer's text under the box (issue #4)
  // When the agent finishes a turn (all off until switched on in Settings)
  doneSound: false,       // short two-note chime
  doneSoundUrl: '',       // your own sound instead of the chime: an /api/bg-file path, a URL, or a data URL
  doneSoundVolume: 100,   // 0-100
  doneNotify: false,      // desktop / Windows notification
  doneOnlyUnfocused: true,// ...and only while this window is not the active one
  // Fun
  gamerMode: false,       // rainbow accent (settings > fun)
  gamerSpeed: 16,         // seconds for one full colour cycle
  petEnabled: false,      // the little DeepSeek whale in the corner
  petSize: 96,            // px; the pet's height and width
  petSlug: 'builtin',     // 'builtin' or a downloaded Petdex pet slug
  cursorImage: '',        // custom pointer picture (data URL, /api/bg-file path, or an http(s) URL)
  cursorSize: 32,         // px - the picture is drawn at this size
  cursorHotX: 0,          // px - the pixel of the picture that is the real pointer tip
  cursorHotY: 0,
  // How many of the newest messages keep an animated avatar. -2 = every one of
  // them, -1 (or 0, which is what the old slider wrote for "none") = none,
  // 1-8 = a cap. Each animated message is a live video decoder, which is why the
  // cap exists and why the whole group pauses while the tab is in the
  // background.
  avatarAnimate: 8,       // the slider's top; -2 ("all") is one decoder per message
  sessionFolders: [],     // the first instance's set; kept as the source for the one-time migration
  sessionFoldersByInstance: null,  // { instanceOrigin: [{ id, name, paths }] } — folders are per instance
  bgOpacity: 100,         // 0-100 — background image / video transparency
  bgAudio: false,         // play a background video's audio
  bgVolume: 50,           // 0-100
  // Appearance mode (issue #1). 'dark' is the default and what every profile
  // created before this existed renders as; 'system' follows the OS and re-applies
  // without a reload.
  appearanceMode: 'dark', // 'dark' | 'light' | 'system'
  /* Routine notices (issue #6). These fire on things that are not news, and on a
   * busy window they bury the messages that matter. Off by default. One key per
   * notice rather than a single switch for all of them, following the shape pi
   * landed in 1.6.1 (notices.cacheMisses and friends) so the two stay consistent. */
  noticeSessionSwitch: false,  // "Switching to …" when a session is opened
  noticeInstanceSwitch: false, // "… added — switching" when an instance is picked
  // "Model switched: …" after a switch that restarts the agent. Off by default
  // because the model picker already shows the current model, so the toast is a
  // second copy of something on screen - and on a busy window it is the one that
  // arrives while a longer answer is still landing.
  noticeModelSwitch: false,
  // Streamer mode (issue #8): keep the reader's own name off every surface. The
  // terms are typed by the reader — see web/src/redact.ts for why they are not
  // detected automatically yet.
  streamerMode: false,    // off by default: it rewrites what the transcript shows
  streamerReplace: '',    // '' = use '[redacted]'
  streamerTerms: '',      // newline/comma separated; each entry 2+ characters
};

/* Is this routine notice switched on?
 *
 * Only the keys listed in DEFAULT_SETTINGS reach here, and only an explicit true
 * turns one on - an old settings file with no value gets the default of off.
 *
 * Errors are deliberately not part of this. A notice that says something failed
 * is never suppressible: a silent failure reads as a hang, which is worse than a
 * noisy transcript, and it is the case a streamer most needs to see. */
export function noticeOn(key: string): boolean {
  return SET[key] === true;
}
export let SET: Record<string, any> = { ...DEFAULT_SETTINGS };
try {
  const cached = JSON.parse(localStorage.getItem('piwebui-settings') || '{}');
  Object.assign(SET, cached);
  /* Older builds cached the cloud TTS key here. Delete it from the stored copy
   * too, not only from memory: an upgraded profile would otherwise keep the key
   * in localStorage until the next settings save. */
  if (cached && Object.prototype.hasOwnProperty.call(cached, 'ttsApiKey')) {
    delete cached.ttsApiKey;
    try { localStorage.setItem('piwebui-settings', JSON.stringify(cached)); } catch { /* quota/private */ }
  }
} catch { /* defaults */ }
delete SET.ttsApiKey;
