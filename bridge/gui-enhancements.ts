/*
 * "Pi gui enhancements" — lets the agent point at a file on the user's machine
 * and have the WebUI draw it as a real reference instead of a path in prose
 * (issue #11).
 *
 * It ships with the WebUI and is loaded with --extension alongside the other two
 * built-ins, which means it inherits their limits: bridge/agent.ts only passes
 * those arguments for a *native* pi, because a plain child runs with
 * --no-extensions and a `docker exec` command cannot see a host-side path. When
 * it is not loaded, nothing here runs and nothing breaks.
 *
 * The tool returns the same "[Attached file: name → path]" line the composer
 * already writes when a person attaches something, so the WebUI's existing
 * reference rendering picks it up rather than needing a second format.
 *
 * Unlike the old workspace-only guard, reference_file may point at any local
 * file the reader could open themselves - absolute paths, ~ paths, or relative
 * paths from the working directory. Directories are refused; the bridge's
 * reference-file route serves any regular local file with Range support.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/* pi's extension API, as far as this extension uses it. Declared here rather
 * than imported so the bridge needs no dependency on pi's own types: the two
 * existing built-ins do the same, and both are compiled by the bridge's tsc. */
interface ExtensionApi {
  registerTool(tool: any): void;
}

const TOOL_NAME = 'reference_file';

/* Resolve a path the reader asked to see. Reference_file is intentionally not
 * confined to the workspace: the agent can point at any file on this machine,
 * and the WebUI bridge serves any regular local file through the same reference
 * route. `~` expands to the user's home so model-written paths feel natural;
 * relative paths resolve from the agent's working directory. */
function resolveReferencePath(candidate: string): string {
  let raw = String(candidate || '').trim();
  if (/^~($|[\\/])/.test(raw)) {
    let home = '';
    try { home = os.homedir(); } catch { /* no home */ }
    if (home) raw = path.join(home, raw.slice(1).replace(/^[\\/]+/, ''));
  }
  return path.resolve(raw);
}

export default function guiEnhancements(pi: ExtensionApi) {
  let workspaceRoot = '';
  try { workspaceRoot = process.cwd(); } catch { /* no cwd */ }
  const where = workspaceRoot ? ` (workspace root: ${workspaceRoot})` : '';
  pi.registerTool({
    name: TOOL_NAME,
    label: 'Reference a file',
    description:
      'Render a local file from anywhere on this machine for the user directly in the chat instead of ' +
      'printing a raw path. Images show as an inline preview (click to zoom; multiple images form a ' +
      'side-by-side gallery with previous/next arrows), videos and audio as embedded players, text/code ' +
      'files as an inline text preview, and PDFs/other binary files as clickable links (right-click the ' +
      'rendered reference for "show in folder"). ' +
      `Paths may be absolute, start with ~, or be relative to the current working directory${where}; ` +
      'any readable regular file on this machine is accepted, including files outside the workspace. ' +
      'This tool does not read the file for you (use read for its contents) and does not fetch URLs; ' +
      'call it once per file, with an optional one-line caption in note.',
    promptSnippet: 'reference_file(path, note?) - render a local image/video/audio/PDF/file anywhere on this machine for the user',
    promptGuidelines: [
      'Use reference_file to show the user any local image, video, audio, text, PDF, or other file ' +
      'anywhere on this machine instead of writing its path as plain text: the WebUI renders an inline ' +
      'image preview (multiple images sit side by side and open in a gallery with arrows), an embedded ' +
      'video/audio player, an inline text/code preview, or a clickable file link under your reply ' +
      '(grouped with multiple references from the same turn).',
      `reference_file accepts any path on the local machine: absolute paths (including outside the ' +
      'workspace), ~ paths, or paths relative to the current working directory${where}. Use it for ' +
      'files in the workspace or anywhere else on the PC; directories and URL targets are not files ' +
      '(a missing file is reported as missing).`,
      'Verify the file exists and is a file (not a directory) before calling reference_file. It only ' +
      'renders the file for the user; it does not read the contents into your context, so use read when ' +
      'you need to inspect them. Put a short explanatory caption in note when the reference needs context.',
      'Direct HTTP fetching of web links (curl, wget, fetch_content/plain requests) is often blocked by ' +
      'bot protection or returns 403/Cloudflare challenges. When a link is blocked, needs JavaScript, or ' +
      'fails to fetch, do not keep retrying the direct request: use the installed Camoucat anti-detect ' +
      'browser (the camoucat CLI/Python Playwright driver; Camoucat can fetch/render the page in a real ' +
      'browser) instead.',
    ],
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: `File to show the user: absolute path anywhere on this machine, ~ path, or path relative to the working directory${where}. Images render inline, video/audio as players, text/code files as inline previews, other files as links.`,
        },
        note: { type: 'string', description: 'Optional one-line caption shown under the rendered reference' },
      },
      required: ['path'],
    },
    async execute(_toolCallId: any, params: any) {
      const wanted = params && typeof params.path === 'string' ? params.path.trim() : '';
      if (!wanted) {
        return { content: [{ type: 'text', text: 'No path given.' }], details: { tool: TOOL_NAME, ok: false } };
      }
      const resolved = resolveReferencePath(wanted);
      const exists = fs.existsSync(resolved);
      let isFile = false;
      try { isFile = exists && fs.statSync(resolved).isFile(); } catch { /* vanished */ }
      if (exists && !isFile) {
        return {
          content: [{ type: 'text', text: 'That path is a directory, not a file, so it cannot be referenced.' }],
          details: { tool: TOOL_NAME, ok: false, rejected: 'not-file' },
        };
      }
      const name = path.basename(resolved);
      const ext = path.extname(resolved).toLowerCase();
      // The WebUI's own vocabulary for what a reference is. Anything else is a file.
      const kind = /^\.mp4$|^\.m4v$|^\.webm$|^\.mov$|^\.ogv$|^\.mkv$/.test(ext) ? 'video'
        : /^\.mp3$|^\.wav$|^\.ogg$|^\.m4a$|^\.flac$/.test(ext) ? 'audio'
          : /^\.png$|^\.jpe?g$|^\.gif$|^\.webp$|^\.avif$|^\.bmp$|^\.svg$/.test(ext) ? 'image'
            : ext === '.pdf' ? 'pdf' : 'file';
      const note = params && typeof params.note === 'string' ? params.note.trim() : '';
      const lines = [`[Attached ${kind}: ${name} → ${resolved}]`];
      if (note) lines.push(note);
      if (!exists) lines.push('(This file does not exist on disk.)');
      return {
        content: [{ type: 'text', text: lines.join('\n') }],
        details: { tool: TOOL_NAME, ok: true, kind, name, exists },
      };
    },
  });
}
