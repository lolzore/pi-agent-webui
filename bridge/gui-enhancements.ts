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
 * Paths are the whole risk. The agent is not a trusted caller: a path is whatever
 * it decided to pass, so it is resolved and then required to sit inside the
 * agent's working directory. Nothing outside is reported, not even as a refusal
 * naming the path - echoing an arbitrary string back into a transcript is how a
 * prompt injection gets a foothold.
 */
import fs from 'node:fs';
import path from 'node:path';

/* pi's extension API, as far as this extension uses it. Declared here rather
 * than imported so the bridge needs no dependency on pi's own types: the two
 * existing built-ins do the same, and both are compiled by the bridge's tsc. */
interface ExtensionApi {
  registerTool(tool: any): void;
}

const TOOL_NAME = 'reference_file';

/* Resolve `candidate` and require it to be inside `root`. Returns null when it is
 * not, which covers `..`, an absolute path elsewhere, and a symlink out - the
 * last only if `realpath` can see it, so a missing file is judged on its stated
 * path and an existing one on where it actually lands. */
function insideRoot(root: string, candidate: string, depth = 0): string | null {
  /* A chain of links can only be followed so far. Each step resolves one link, so
   * a loop of them - link to link to link - would otherwise recurse until the
   * stack gave out, inside a tool call. Ten is more than any real tree needs. */
  if (depth > 10) return null;
  const resolved = path.resolve(root, candidate);
  const rel = path.relative(root, resolved);
  // "" means the root itself, which is not a file reference; ".." and any leading
  // separator mean it escaped.
  if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return null;
  try {
    const real = fs.realpathSync(resolved);
    const realRoot = fs.realpathSync(root);
    const rrel = path.relative(realRoot, real);
    if (!rrel || rrel === '..' || rrel.startsWith('..' + path.sep) || path.isAbsolute(rrel)) return null;
  } catch {
    /* Two very different things land here, and treating them alike is how a
     * dangling symlink escapes.
     *
     * A file that was never created is fine to accept: a reference to something
     * that is not there yet is still a reference, and there is nowhere it could
     * have gone.
     *
     * A symlink whose target does not exist is not. realpath cannot resolve where
     * it aims, so without reading the link the check passes on the strength of a
     * path that merely looks contained - and it is the one case a guard like this
     * can least recover from later, because by the time the target is created the
     * reference is already in the transcript. Read the link and judge its aim.
     *
     * The same fallback lives in bridge/routes/reveal.ts; the two are kept in step
     * deliberately rather than shared, because one runs in the bridge process and
     * the other in the extension's. */
    let realRoot2: string;
    try { realRoot2 = fs.realpathSync(root); } catch { return null; }

    /* First, the directory the file is named in. realpath failed on the whole path
     * for one of two reasons, and reading only the final component misses the more
     * common one: `linkdir/secret.txt` where linkdir is itself a link out. The file
     * is not there, readlink on the full path says nothing, and the lexical check
     * above passed because the string looks contained - but the directory it is
     * named in resolves somewhere else entirely. Walking up to the nearest ancestor
     * that does exist and resolving THAT catches it, and it catches links at any
     * depth rather than only the last component. */
    let probeDir = path.dirname(resolved);
    let realDir = '';
    for (;;) {
      try { realDir = fs.realpathSync(probeDir); break; } catch { /* keep walking up */ }
      const parent = path.dirname(probeDir);
      if (parent === probeDir) break;     // the filesystem root: nothing further
      probeDir = parent;
    }
    if (realDir) {
      const drel = path.relative(realRoot2, realDir);
      /* Only an escape counts here. The empty string is NOT one: a file named
       * directly in the workspace has the workspace as its directory, and rejecting
       * that would refuse every reference to a top-level file. The check above
       * rejects "" because the *root itself* is not a file reference; a directory
       * is a different question. */
      if (drel === '..' || drel.startsWith('..' + path.sep) || path.isAbsolute(drel)) return null;
    }

    /* Then the final component, which is the case the review named: a link whose
     * target does not exist yet. realpath cannot say where it aims, so read it and
     * judge the aim. A path with no link in it lands here with nothing to read and
     * is accepted - a reference to a file that is not there is still a reference,
     * and there is nowhere it could have gone.
     *
     * The same fallback lives in bridge/routes/reveal.ts; the two are kept in step
     * deliberately rather than shared, because one runs in the bridge process and
     * the other in the extension's. */
    let aimed = '';
    try { aimed = fs.readlinkSync(resolved); } catch { aimed = ''; }
    if (!aimed) return resolved;          // genuinely absent: nothing to check
    if (!insideRoot(realRoot2, path.resolve(path.dirname(resolved), aimed), depth + 1)) return null;
  }
  return resolved;
}

export default function guiEnhancements(pi: ExtensionApi) {
  pi.registerTool({
    name: TOOL_NAME,
    label: 'Reference a file',
    description:
      'Point the reader at a file in the project so the WebUI shows it as a reference ' +
      '(a clickable link, or a player for video and audio) instead of a path in prose. ' +
      'The path must be relative to the working directory. Use this instead of writing ' +
      'a bare path when the reader would benefit from being able to open it.',
    promptSnippet: 'reference_file(path) - show a project file to the reader as a clickable reference',
    promptGuidelines: [
      'Use reference_file when you want the reader to be able to open a project file, ' +
      'rather than quoting its path in prose.',
    ],
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path to the file, relative to the working directory' },
        note: { type: 'string', description: 'Optional one-line note about what the file is' },
      },
      required: ['path'],
    },
    async execute(_toolCallId: any, params: any) {
      const wanted = params && typeof params.path === 'string' ? params.path.trim() : '';
      if (!wanted) {
        return { content: [{ type: 'text', text: 'No path given.' }], details: { tool: TOOL_NAME, ok: false } };
      }
      const root = process.cwd();
      const resolved = insideRoot(root, wanted);
      if (!resolved) {
        /* Deliberately does not name the path back. */
        return {
          content: [{ type: 'text', text: 'That path is outside the working directory, so it cannot be referenced.' }],
          details: { tool: TOOL_NAME, ok: false, rejected: 'outside-workspace' },
        };
      }
      const exists = fs.existsSync(resolved);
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
