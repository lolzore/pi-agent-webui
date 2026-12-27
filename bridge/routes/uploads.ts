/*
 * Uploads, split out of server.js as bridge/routes/uploads.js (issue #54).
 *
 * /api/upload (base64 JSON, small files), /api/upload-raw (the body is the
 * file) and /api/upload-file (serve an uploaded file back to the page, with
 * Range). The routes were moved verbatim; the factory receives the names they
 * used from server.js, destructured back to the same identifiers.
 */
import { execFile } from 'node:child_process';

const VIDEO_EXT: Set<any> = new Set(['.mp4', '.m4v', '.webm', '.mov', '.ogv', '.mkv']);

const UPLOAD_MIME: Record<string, any> = {
  '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime',
  '.ogv': 'video/ogg', '.mkv': 'video/x-matroska',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.m4a': 'audio/mp4', '.flac': 'audio/flac',
  '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.avif': 'image/avif',
  '.bmp': 'image/bmp', '.ico': 'image/x-icon', '.tif': 'image/tiff', '.tiff': 'image/tiff',
  '.heic': 'image/heic', '.heif': 'image/heif',
  '.txt': 'text/plain; charset=utf-8', '.md': 'text/markdown; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.csv': 'text/csv; charset=utf-8',
  '.tsv': 'text/tab-separated-values; charset=utf-8',
  '.js': 'text/plain; charset=utf-8', '.mjs': 'text/plain; charset=utf-8',
  '.cjs': 'text/plain; charset=utf-8', '.jsx': 'text/plain; charset=utf-8',
  '.ts': 'text/plain; charset=utf-8', '.tsx': 'text/plain; charset=utf-8',
  '.py': 'text/plain; charset=utf-8', '.rb': 'text/plain; charset=utf-8',
  '.go': 'text/plain; charset=utf-8', '.rs': 'text/plain; charset=utf-8',
  '.c': 'text/plain; charset=utf-8', '.h': 'text/plain; charset=utf-8',
  '.cc': 'text/plain; charset=utf-8', '.cpp': 'text/plain; charset=utf-8',
  '.hpp': 'text/plain; charset=utf-8', '.java': 'text/plain; charset=utf-8',
  '.kt': 'text/plain; charset=utf-8', '.swift': 'text/plain; charset=utf-8',
  '.php': 'text/plain; charset=utf-8', '.sh': 'text/plain; charset=utf-8',
  '.bash': 'text/plain; charset=utf-8', '.zsh': 'text/plain; charset=utf-8',
  '.fish': 'text/plain; charset=utf-8', '.bat': 'text/plain; charset=utf-8',
  '.cmd': 'text/plain; charset=utf-8', '.ps1': 'text/plain; charset=utf-8',
  '.sql': 'text/plain; charset=utf-8', '.yml': 'text/plain; charset=utf-8',
  '.yaml': 'text/plain; charset=utf-8', '.toml': 'text/plain; charset=utf-8',
  '.ini': 'text/plain; charset=utf-8', '.cfg': 'text/plain; charset=utf-8',
  '.conf': 'text/plain; charset=utf-8', '.env': 'text/plain; charset=utf-8',
  '.log': 'text/plain; charset=utf-8', '.html': 'text/plain; charset=utf-8',
  '.htm': 'text/plain; charset=utf-8', '.css': 'text/plain; charset=utf-8',
  '.scss': 'text/plain; charset=utf-8', '.less': 'text/plain; charset=utf-8',
  '.xml': 'text/plain; charset=utf-8', '.diff': 'text/plain; charset=utf-8',
  '.patch': 'text/plain; charset=utf-8', '.gitignore': 'text/plain; charset=utf-8',
  '.editorconfig': 'text/plain; charset=utf-8', '.lock': 'text/plain; charset=utf-8',
  '.jsonl': 'text/plain; charset=utf-8', '.ndjson': 'text/plain; charset=utf-8',
  '.markdown': 'text/plain; charset=utf-8', '.rst': 'text/plain; charset=utf-8',
  '.lua': 'text/plain; charset=utf-8', '.pl': 'text/plain; charset=utf-8',
  '.r': 'text/plain; charset=utf-8', '.dockerfile': 'text/plain; charset=utf-8',
};

/* reference_file can name any local file (#49), including source/log/config
 * files whose extension is not in the media map. Detect text by known
 * extension/name or by sniffing the first bytes so the transcript can embed a
 * readable preview instead of a binary download; known binary types keep
 * their real MIME. */
const TEXT_REF_EXT = new Set([
  '.txt', '.md', '.markdown', '.rst', '.log', '.csv', '.tsv', '.jsonl', '.ndjson',
  '.yml', '.yaml', '.toml', '.ini', '.cfg', '.conf', '.env', '.properties',
  '.html', '.htm', '.css', '.scss', '.sass', '.less',
  '.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.mts', '.cts',
  '.py', '.pyw', '.rb', '.php', '.go', '.rs', '.c', '.h', '.cc', '.cpp', '.cxx', '.hpp', '.hh',
  '.java', '.kt', '.kts', '.scala', '.swift', '.cs', '.fs', '.vb',
  '.lua', '.pl', '.r', '.sql', '.graphql', '.gql',
  '.sh', '.bash', '.zsh', '.fish', '.bat', '.cmd', '.ps1',
  '.diff', '.patch', '.dockerfile', '.gitignore', '.gitattributes', '.editorconfig', '.lock',
]);
const TEXT_REF_NAMES = new Set(['makefile', 'dockerfile', 'readme', 'license', 'copying', 'changelog', 'procfile', '.env', '.gitignore', '.editorconfig']);
const TEXT_MIME_RE = /^(?:text\/|application\/(?:json|xml|javascript|x-javascript|x-sh|x-yaml|x-httpd-php|ecmascript))/i;

export default function uploadRoutes(deps?: any) {
  const {
    UPLOAD_DIRS,
    WORKSPACE_DIR,
    crypto,
    fs,
    os,
    path,
  } = deps;

  function referenceContentType(file: string, ext: string, fallback: string): string {
    const known = UPLOAD_MIME[ext];
    if (known) return TEXT_MIME_RE.test(known) ? known : fallback;
    if (TEXT_REF_EXT.has(ext) || TEXT_REF_NAMES.has(path.basename(file).toLowerCase())) return 'text/plain; charset=utf-8';
    try {
      const fd = fs.openSync(file, 'r');
      const buf = Buffer.alloc(4096);
      let n = 0;
      try { n = fs.readSync(fd, buf, 0, buf.length, 0); } finally { fs.closeSync(fd); }
      if (!n) return 'text/plain; charset=utf-8';
      let control = 0;
      for (let i = 0; i < n; i++) {
        const b = buf[i];
        if (b === 0) return fallback;
        if (b < 7 || (b > 13 && b < 32)) control++;
      }
      if (control > Math.max(2, n * 0.02)) return fallback;
      return 'text/plain; charset=utf-8';
    } catch { return fallback; }
  }

  /* ── frames from a video (issue #72) ──────────────────────────────────
   * pi has no video content block, so the only way a vision model can see an
   * uploaded video is as pictures. On upload the bridge takes a handful of
   * evenly spaced frames with ffmpeg and hands them back with the file; the
   * page sends them as image content next to the video's path. ffmpeg is
   * optional infrastructure here: when it is missing the upload still
   * succeeds and says so, and the model gets the path only.
   *
   * PI_WEBUI_FFMPEG overrides the binary; "off"/"none"/empty disables the
   * extraction (the tests use it to drive both paths deterministically). */
  const FFMPEG_SETTING = process.env.PI_WEBUI_FFMPEG === undefined ? 'ffmpeg' : String(process.env.PI_WEBUI_FFMPEG).trim();
  const FFMPEG_OFF = FFMPEG_SETTING === '' || /^(off|none|0|false)$/i.test(FFMPEG_SETTING);
  const FFMPEG_BIN = FFMPEG_SETTING || 'ffmpeg';
  /* One command, without holding the event loop. These used to be spawnSync:
   * a long video froze the whole bridge (agent RPC, health, every tab) until
   * ffmpeg finished, up to the two-minute cap. */
  const run = (cmd?: any, args?: any, timeoutMs?: any) => new Promise((resolve?: any) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 8 << 20 }, (err?: any, stdout?: any, stderr?: any) => resolve({
      ok: !err,
      stdout: String(stdout || ''),
      stderr: String(stderr || '') + (err && !stderr ? ' ' + err.message : ''),
    }));
  });
  let ffmpegChecked: any = null;
  const ffmpegAvailable = async () => {
    if (FFMPEG_OFF) return false;
    if (ffmpegChecked !== null) return ffmpegChecked;
    const r: any = await run(FFMPEG_BIN, ['-version'], 5000);
    ffmpegChecked = r.ok;
    return ffmpegChecked;
  };

  const probeDuration = async (file?: any) => {
    const probe = /[\\/]/.test(FFMPEG_BIN) ? path.join(path.dirname(FFMPEG_BIN), 'ffprobe') : 'ffprobe';
    const r: any = await run(probe, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file], 15000);
    const n = parseFloat(r.stdout.trim());
    return Number.isFinite(n) && n > 0 ? n : null;
  };

  const isVideo = (file?: any, mimeType?: any) => /^video\//i.test(mimeType || '') || VIDEO_EXT.has(path.extname(file).toLowerCase());

  /* null for a non-video; otherwise {frames, frameNote}. Never throws - an
   * upload must not fail because ffmpeg did. */
  async function extractVideoFrames(file?: any, mimeType?: any) : Promise<any> {
    if (!isVideo(file, mimeType)) return null;
    if (FFMPEG_OFF) {
      return { frames: [], frameNote: 'video frames are switched off on this bridge - the model gets the path, not pictures from it' };
    }
    if (!(await ffmpegAvailable())) {
      return { frames: [], frameNote: 'ffmpeg is not installed on this bridge - the model gets the video\'s path, not pictures from it' };
    }
    let outDir = file + '.frames';
    try {
      const duration: any = await probeDuration(file);
      const count = duration ? Math.max(3, Math.min(6, Math.round(duration / 5))) : 4;
      const fps = duration ? count / duration : 1;
      fs.rmSync(outDir, { recursive: true, force: true });
      fs.mkdirSync(outDir, { recursive: true });
      const r: any = await run(FFMPEG_BIN, [
        '-v', 'error', '-i', file,
        '-vf', `fps=${fps.toFixed(4)},scale=768:-2`,
        '-frames:v', String(count), '-q:v', '3',
        path.join(outDir, 'f%02d.jpg'),
      ], 120000);
      if (!r.ok) {
        const why = r.stderr.trim().split('\n').pop() || 'ffmpeg failed';
        return { frames: [], frameNote: 'could not read frames from this video (' + why.slice(0, 200) + ')' };
      }
      const names = fs.readdirSync(outDir).filter((n?: any) => /\.jpe?g$/i.test(n)).sort();
      const frames: any[] = [];
      let total = 0;
      for (const n of names) {
        const full = path.join(outDir, n);
        let st: any;
        try { st = fs.statSync(full); } catch { continue; }
        if (total + st.size > 3 * 1024 * 1024) break;
        total += st.size;
        frames.push({ name: n, mimeType: 'image/jpeg', size: st.size, data: fs.readFileSync(full).toString('base64') });
      }
      if (!frames.length) return { frames: [], frameNote: 'ffmpeg produced no frames from this video' };
      return { frames, frameNote: null };
    } catch (e: any) {
      return { frames: [], frameNote: 'could not read frames from this video (' + e.message + ')' };
    }
  }

  /* The upload response, plus what the model will be able to see of it. */
  async function withFrames(payload?: any, file?: any, mimeType?: any) : Promise<any> {
    try {
      const got: any = await extractVideoFrames(file, mimeType);
      if (got) {
        payload.frames = got.frames;
        if (got.frameNote) payload.frameNote = got.frameNote;
      }
    } catch (e: any) {
      payload.frameNote = 'could not read frames from this video (' + e.message + ')';
    }
    return payload;
  }



  function match(req?: any) {
    return req.url === '/api/upload' || req.url.startsWith('/api/upload?')
      || req.url.startsWith('/api/upload-raw') || req.url.startsWith('/api/upload-file')
      || req.url.startsWith('/api/reference-file');
  }

  function handle(req?: any, res?: any) {
  // Exact route: "/api/upload-raw" also starts with "/api/upload", and reading a
  // raw body as JSON gave "Unexpected token '\0'" on the first big upload.
  if (req.url.startsWith('/api/upload?') || req.url === '/api/upload') {
    if (req.method !== 'POST') { res.writeHead(405).end(); return; }
    let body = '';
    const MAX = 256 * 1024 * 1024; // base64 of ~190 MB
    req.on('data', (c?: any) => { body += c; if (body.length > MAX) { req.destroy(); } });
    req.on('end', async () => {
      try {
        const { name, data, mimeType } = JSON.parse(body || '{}');
        if (typeof name !== 'string' || !name) throw new Error('name is required');
        if (typeof data !== 'string' || !data) throw new Error('data (base64) is required');
        const safe = name.replace(/[^\w.\- ()\[\]]/g, '_').slice(0, 120);
        const buf = Buffer.from(data, 'base64');
        const dir = UPLOAD_DIRS[0];
        fs.mkdirSync(dir, { recursive: true });
        // The same bytes are the same file: uploading the same screenshots again
        // (the usual way this happens) used to write another copy next to the
        // first one, with a new timestamp and the same content. The hash index
        // lives in the upload directory so it survives a bridge restart.
        const hash = crypto.createHash('sha256').update(buf).digest('hex');
        const indexFile = path.join(dir, '.uploads-by-hash.json');
        let index: Record<string, any> = {};
        try { index = JSON.parse(fs.readFileSync(indexFile, 'utf8')) || {}; } catch { /* first run */ }
        const known = index[hash];
        if (known) {
          try {
            const st = fs.statSync(known);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(await withFrames({ ok: true, path: known, size: st.size, mimeType: mimeType || null, duplicate: true }, known, mimeType || '')));
            return;
          } catch { delete index[hash]; }   // the file was removed by hand
        }
        const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const file = path.join(dir, `${stamp}-${safe}`);
        fs.writeFileSync(file, buf);
        index[hash] = file;
        try { fs.writeFileSync(indexFile, JSON.stringify(index)); } catch { /* index is a nicety */ }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(await withFrames({ ok: true, path: file, size: buf.length, mimeType: mimeType || null }, file, mimeType || '')));
      } catch (e: any) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }

  /* Upload without base64: the file *is* the body, so a 300 MB background video
   * costs 300 MB instead of 400 and never hits a JSON body cap. The base64 route
   * above stays for the small stuff (and for old pages). */
  if (req.url.startsWith('/api/upload-raw')) {
    if (req.method !== 'POST') { res.writeHead(405).end(); return; }
    const q = new URL(req.url, 'http://x').searchParams;
    const rawName = String(q.get('name') || 'file');
    const safe = rawName.replace(/[^\w.\- ()\[\]]/g, '_').slice(0, 120);
    const dir = UPLOAD_DIRS[0];
    try { fs.mkdirSync(dir, { recursive: true }); } catch { /* exists */ }
    const tmp = path.join(dir, `.incoming-${process.pid}-${Date.now()}`);
    const hash = crypto.createHash('sha256');
    const out = fs.createWriteStream(tmp);
    const MAX_RAW = Number(process.env.PI_WEBUI_MAX_UPLOAD || 4 * 1024 * 1024 * 1024);
    let got = 0;
    let failed: any = null;
    let failedStatus = 500;
    const cleanup = () => { try { fs.rmSync(tmp, { force: true }); } catch { /* gone */ } };
    const limitText = (n?: any) => (n >= 1073741824 ? `${(n / 1073741824).toFixed(1)} GB` : `${Math.round(n / 1048576)} MB`);
    req.on('data', (c?: any) => {
      got += c.length;
      if (got > MAX_RAW) {
        /* Answer here rather than only in out.on('finish'): destroying the
         * request never ends the write stream, so finish never fires and the
         * caller used to get a connection reset instead of the 413. */
        failed = `file is larger than the ${limitText(MAX_RAW)} upload limit`;
        failedStatus = 413;
        try { req.unpipe(out); } catch { /* already gone */ }
        try { out.destroy(); } catch { /* already gone */ }
        cleanup();
        if (!res.headersSent) {
          res.writeHead(413, { 'Content-Type': 'application/json', Connection: 'close' });
          res.end(JSON.stringify({ error: failed }));
        }
        /* Do not destroy the request here: that tears the socket down before
         * the 413 can be read (the client saw "socket hang up"). Stop storing,
         * drain what is still arriving, and let Connection: close end it. */
        try { req.resume(); } catch { /* already gone */ }
        return;
      }
      hash.update(c);
    });
    req.on('error', () => { cleanup(); });
    out.on('error', (e?: any) => { failed = e.message; cleanup(); });
    req.pipe(out);
    out.on('finish', async () => {
      if (failed) {
        if (!res.headersSent) { res.writeHead(failedStatus, { 'Content-Type': 'application/json' }); }
        res.end(JSON.stringify({ error: failed }));
        return;
      }
      try {
        const digest = hash.digest('hex');
        const indexFile = path.join(dir, '.uploads-by-hash.json');
        let index: Record<string, any> = {};
        try { index = JSON.parse(fs.readFileSync(indexFile, 'utf8')) || {}; } catch { /* first run */ }
        const known = index[digest];
        if (known) {
          try {
            const st = fs.statSync(known);
            cleanup();
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(await withFrames({ ok: true, path: known, size: st.size, duplicate: true }, known, '')));
            return;
          } catch { delete index[digest]; }
        }
        const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const file = path.join(dir, `${stamp}-${safe}`);
        fs.renameSync(tmp, file);
        index[digest] = file;
        try { fs.writeFileSync(indexFile, JSON.stringify(index)); } catch { /* index is a nicety */ }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(await withFrames({ ok: true, path: file, size: got }, file, '')));
      } catch (e: any) {
        cleanup();
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }

  /* Serve an uploaded file back to the page (issue #62). The agent already reads
   * these files from disk; the page could not show them at all, so an uploaded
   * video was a filename and a ▶. Only files *inside* the upload directories are
   * reachable, checked on the realpath so a symlink cannot point out of them,
   * and Range is honoured because a <video> seeks with it. */
  if (req.url.startsWith('/api/upload-file')) {
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405).end(); return; }
    const q = new URL(req.url, 'http://x').searchParams;
    let real: any = null;
    try { real = fs.realpathSync(String(q.get('path') || '')); } catch { /* missing */ }
    const insideUploads = (dir?: any) => {
      try {
        const realDir = fs.realpathSync(dir);
        return real === realDir || String(real).startsWith(realDir + path.sep);
      } catch { return false; }
    };
    if (!real || !UPLOAD_DIRS.some(insideUploads)) {
      res.writeHead(real ? 403 : 404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not an uploaded file' }));
      return;
    }
    let st: any = null;
    try { st = fs.statSync(real); } catch { /* gone */ }
    if (!st || !st.isFile()) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'no such file' }));
      return;
    }
    res.setHeader('Content-Type', UPLOAD_MIME[path.extname(real).toLowerCase()] || 'application/octet-stream');
    res.setHeader('Accept-Ranges', 'bytes');
    // A single range, which is all a media element sends.
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || '').trim());
    let start = 0, end = st.size - 1, partial = false;
    if (m && (m[1] || m[2])) {
      start = m[1] ? Number(m[1]) : Math.max(0, st.size - Number(m[2]));
      end = m[1] && m[2] ? Math.min(Number(m[2]), st.size - 1) : st.size - 1;
      if (!Number.isFinite(start) || !Number.isFinite(end) || start >= st.size || end < start) {
        res.writeHead(416, { 'Content-Range': `bytes */${st.size}` });
        res.end();
        return;
      }
      partial = true;
    }
    if (partial) res.writeHead(206, { 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Content-Length': end - start + 1 });
    else res.writeHead(200, { 'Content-Length': st.size });
    if (req.method === 'HEAD') { res.end(); return; }
    fs.createReadStream(real, { start, end }).pipe(res);
    return;
  }

  /* Serve any local file reference (issue #11, #49): reference_file can point
   * anywhere on this machine, and the transcript embeds images, video and audio
   * from that path. Paths are resolved against the workspace for relative
   * compatibility, ~ expands to the user's home, and only regular files are
   * served (directories and missing paths are refused). */
  if (req.url.startsWith('/api/reference-file')) {
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405).end(); return; }
    const q = new URL(req.url, 'http://x').searchParams;
    const wanted = String(q.get('path') || '');
    let raw = wanted;
    if (/^~($|[\\/])/.test(raw)) {
      const home = (() => { try { return os.homedir(); } catch { return ''; } })();
      if (home) raw = path.join(home, raw.slice(1).replace(/^[\\/]+/, ''));
    }
    let real: any = null;
    if (raw) {
      try {
        const candidate = path.resolve(WORKSPACE_DIR, raw);
        real = fs.realpathSync(candidate);
      } catch { /* not on disk */ }
    }
    if (!real) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'no such file' })); return; }
    let st: any = null;
    try { st = fs.statSync(real); } catch { /* gone */ }
    if (!st || !st.isFile()) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'no such file' })); return; }
    const ext = path.extname(real).toLowerCase();
    res.setHeader('Content-Type', referenceContentType(real, ext, UPLOAD_MIME[ext] || 'application/octet-stream'));
    res.setHeader('Accept-Ranges', 'bytes');
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || '').trim());
    let start = 0, end = st.size - 1, partial = false;
    if (m && (m[1] || m[2])) {
      start = m[1] ? Number(m[1]) : Math.max(0, st.size - Number(m[2]));
      end = m[1] && m[2] ? Math.min(Number(m[2]), st.size - 1) : st.size - 1;
      if (!Number.isFinite(start) || !Number.isFinite(end) || start >= st.size || end < start) {
        res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }); res.end(); return;
      }
      partial = true;
    }
    if (partial) res.writeHead(206, { 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Content-Length': end - start + 1 });
    else res.writeHead(200, { 'Content-Length': st.size });
    if (req.method === 'HEAD') { res.end(); return; }
    fs.createReadStream(real, { start, end }).pipe(res);
    return;
  }
  }

  return { match, handle };
};
