/*
 * Production entry point.
 *
 * The page used to load 36 classic scripts in one global scope. The feature
 * modules are now ES modules; this entry keeps their historical load order and
 * their top-level side effects (DOM wiring and event handlers).
 *
 * The verification harness's compatibility globals live in test-main.ts and are
 * not part of the production bundle.
 */
import '@/util';
import '@/settings-state';
import '@/clock';
import '@/media';
import '@/pet';
import '@/markdown';
import '@/party';
import '@/toasts';
import '@/voice';
import '@/attachments';
import '@/subagents';
import '@/goals';
import '@/settings';
import '@/instances';
import '@/composer';
import '@/slash';
import '@/keyboard';
import '@/sessions';
import '@/models';
import '@/extension-ui';
import '@/pi-panel';
import '@/shorts';
import '@/menus';
import '@/transcript';
import '@/stream';
import '@/settings-tools';
import '@/settings-pi';
import '@/settings-ui';
import '@/terminals';
import '@/model-menu';
import '@/context-menu';
import '@/appearance';
import '@/agent-source';
import '@/code-preview';
import '@/statistics';
import '@/app';
