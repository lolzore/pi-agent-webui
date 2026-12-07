/*
 * Module directories at runtime.
 *
 * The normal bridge is a tree of files, so every module derives its directory
 * from import.meta.url. The standalone WebUI executable bundles those modules
 * into one SEA binary; there is no file URL that points at the original tree.
 * Its launcher sets __PI_WEBUI_APP_ROOT__ to the folder holding the executable
 * and the shipped `web/dist`, and this helper maps that root back to the same
 * directories the source would have had.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function runtimeDir(importMetaUrl: string, subdir: string): string {
  const root = (globalThis as any).__PI_WEBUI_APP_ROOT__;
  return root ? path.join(String(root), subdir) : fileURLToPath(new URL('.', importMetaUrl));
}
