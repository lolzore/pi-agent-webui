/*
 * System fonts: the installed-font enumeration (Windows registry / fontconfig)
 * and the /api/system-fonts route that feeds the font picker. Split out of
 * server.js (issue #54, phase 11).
 */
export default function systemRoutes(deps?: any) {
  const {
    execFile,
    fs,
    path,
    os,
  } = deps;

  /* Cached for five minutes. This lives in the factory, not in handle(): the
   * handler is called once per request, so a cache declared there was a new
   * object every time and never hit (the Windows registry query is the slow
   * path this comment used to promise to avoid). */
  const fontsCache: Record<string, any> = { list: null, at: 0 }; // GET /api/system-fonts cache

  /* Decode a UTF-16 name-table string. Node has no utf16be decoder, and in
   * practice name records are found in both byte orders, so try both and pick
   * the one that yields printable text (a wrong order turns ASCII into
   * characters with a zero low byte). */
  function decodeUtf16Name(raw?: any) {
    const be: any[] = [], le: any[] = [];
    for (let i = 0; i + 1 < raw.length; i += 2) {
      be.push((raw[i] << 8) | raw[i + 1]);
      le.push((raw[i + 1] << 8) | raw[i]);
    }
    const bad = (arr?: any) => arr.filter((c?: any) => c === 0 || (c >= 0x100 && (c & 0xff) === 0)).length;
    const codes = bad(be) <= bad(le) ? be : le;
    return codes.map((c?: any) => String.fromCharCode(c)).join('');
  }

  /* Read the family name (nameID 1) from a TTF/OTF. This is the name CSS
   * font-family actually matches against, and it can differ from the Windows
   * font-registry label - e.g. a font registered as "RWBY-Z-Regular (TrueType)"
   * has family "RWBY-Z", so using the label makes the browser silently fall
   * back to sans-serif (issue #293).
   *
   * The `name` table is not guaranteed to live in the first few KB of the file:
   * RWBY-Z.ttf and CascadiaCode.ttf both put it past 140 KB, so reading a 64 KB
   * prefix made every family fall back to the registry label. Read the table
   * directory (a few hundred bytes), then read the name table from its real
   * offset. TrueType collections (.ttc) name the same table but store the
   * directory at a per-font offset, so the first font is read from there.
   * Returns null for WOFF or malformed files. */
  function ttfFamilyName(file?: any) {
    let fd: any = null;
    try {
      fd = fs.openSync(file, 'r');
      const size = fs.fstatSync(fd).size;
      if (size < 12) return null;
      const headLen = Math.min(4096, size);
      const head = Buffer.alloc(headLen);
      fs.readSync(fd, head, 0, headLen, 0);
      let dirAt = 0;
      const version = head.readUInt32BE(0);
      if (version === 0x74746366) {                 // 'ttcf' collection
        const fonts = head.readUInt32BE(8);
        if (!fonts || headLen < 16) return null;
        dirAt = head.readUInt32BE(12);               // first font
        if (!dirAt || dirAt + 12 > size) return null;
      } else {
        // 0x00010000 = TTF, 'true' = legacy TTF, 'OTTO' = CFF/OTF; WOFF differs.
        if (version !== 0x00010000 && version !== 0x74727565 && version !== 0x4f54544f) return null;
      }
      const numTables = head.readUInt16BE(dirAt + 4);
      if (numTables < 1 || numTables > 512) return null;
      let nameOff = -1, nameLen = 0;
      for (let i = 0; i < numTables; i++) {
        const off = dirAt + 12 + i * 16;
        if (off + 16 > headLen) break;
        const tag = head.toString('ascii', off, off + 4);
        if (tag !== 'name') continue;
        nameOff = head.readUInt32BE(off + 8);
        nameLen = head.readUInt32BE(off + 12);
        break;
      }
      if (nameOff < 0 || nameLen < 6 || nameOff + nameLen > size || nameLen > 1024 * 1024) return null;
      const table = Buffer.alloc(nameLen);
      fs.readSync(fd, table, 0, nameLen, nameOff);
      const count = table.readUInt16BE(2);
      const strBase = table.readUInt16BE(4);
      const candidates: any[] = [];
      for (let j = 0; j < count; j++) {
        const r = 6 + j * 12;
        if (r + 12 > table.length) break;
        const pid = table.readUInt16BE(r);
        const nid = table.readUInt16BE(r + 6);
        const len = table.readUInt16BE(r + 8);
        const sOff = table.readUInt16BE(r + 10);
        if (nid !== 1 || len < 2 || len % 2 || strBase + sOff + len > table.length) continue;
        const raw = table.subarray(strBase + sOff, strBase + sOff + len);
        const text = decodeUtf16Name(raw).trim();
        if (text) candidates.push({ pid, text });
      }
      // Prefer the Windows (pid 3) record, then Unicode (1), then whatever came first.
      const pick = candidates.find((c?: any) => c.pid === 3)
        || candidates.find((c?: any) => c.pid === 1)
        || candidates[0];
      return pick ? pick.text : null;
    } catch {
      return null;
    } finally {
      if (fd !== null) { try { fs.closeSync(fd); } catch { /* gone */ } }
    }
  }

  /* Family names are put in a CSS string, so a name with a newline, quote or
   * control character is dropped rather than breaking the whole declaration. */
  function addFamily(families?: any, fam?: any) {
    if (!fam) return;
    const value = String(fam).replace(/[\u0000-\u001f\u007f"\\]/g, '').replace(/\s+/g, ' ').trim();
    if (!value || value.length > 100) return;
    if (/\.(ttf|otf|ttc|woff2?)$/i.test(value)) return;
    families.add(value);
  }

  // Prefer the family name from the font file's own name table (what the
  // browser matches on); fall back to the registry/file label.
  function familyOf(families?: any, file?: any, fallback?: any) {
    let fam: any = null;
    if (file) {
      try {
        fam = ttfFamilyName(file);
      } catch { /* unreadable */ }
    }
    addFamily(families, fam || fallback);
  }

  /* Scan a font directory tree. Used as the fallback on POSIX and on Windows
   * when the registry answers nothing. Depth-limited so a symlink loop cannot
   * hang the request. */
  function readFontDir(families?: any, dir?: any, depth?: any) {
    if (!dir || (depth || 0) > 5) return;
    let entries: any;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        readFontDir(families, full, (depth || 0) + 1);
        continue;
      }
      if (!/\.(ttf|otf|ttc|woff2?)$/i.test(ent.name)) continue;
      familyOf(families, full, ent.name.replace(/\.[^.]+$/, ''));
    }
  }

  async function windowsFamilies(families?: any) : Promise<any> {
    const windowsFonts = path.win32.join(process.env.WINDIR || 'C:\\Windows', 'Fonts');
    const userFonts = path.win32.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'Windows', 'Fonts');
    const regKey = 'HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Fonts';
    const regUser = 'HKCU\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Fonts';
    for (const key of [regKey, regUser]) {
      try {
        const out: any = await new Promise((resolve?: any, reject?: any) => {
          execFile('reg', ['query', key], { timeout: 8000 }, (e?: any, stdout?: any) => e ? reject(e instanceof Error ? e : new Error(String(e))) : resolve(stdout || ''));
        });
        for (const line of out.split('\n')) {
          const m = line.trim().match(/^(.+?)\s+REG_SZ\s+(.+)$/);
          if (!m) continue;
          const label = m[1].trim(), val = m[2].trim();
          // Two layouts exist in practice, and they are told apart by which side
          // names a file - not by a comma, which machine fonts do not use:
          //   HKLM: key = "Arial (TrueType)",        value = "arial.ttf"
          //   HKCU: key = "RWBY-Z-Regular (TrueType)", value = "C:\Users\...\RWBY-Z.ttf"
          const valFamily = val.includes(',') ? val.split(',')[0].trim() : null;
          const labelFamily = label.replace(/\s*\([^)]*\)\s*$/i, '').trim();
          const candidates: any[] = [];
          if (/\.(ttf|otf|ttc|woff2?)$/i.test(val)) {
            candidates.push(path.win32.isAbsolute(val) ? val : path.win32.join(windowsFonts, val));
          }
          if (/\.(ttf|otf|ttc|woff2?)$/i.test(label)) candidates.push(path.win32.join(windowsFonts, label));
          let file: any = null;
          for (const candidate of candidates) {
            try { if (fs.statSync(candidate).isFile()) { file = candidate; break; } } catch { /* next */ }
          }
          familyOf(families, file, valFamily || labelFamily);
        }
      } catch { /* registry unavailable / no user fonts */ }
    }
    if (!families.size) {
      for (const dir of [windowsFonts, userFonts]) readFontDir(families, dir, 0);
    }
  }

  /* POSIX: fontconfig is the authority on what the browser can actually match.
   * The old code only knew the Windows registry and C:\Windows\Fonts, so on
   * Linux and macOS the font picker was empty even with hundreds of installed
   * families. fc-list is optional (a minimal container may not have it), so
   * fall back to the usual font directories afterwards. */
  async function posixFamilies(families?: any) : Promise<any> {
    try {
      const out: any = await new Promise((resolve?: any, reject?: any) => {
        execFile('fc-list', ['--format', '%{family[0]}\n'], { timeout: 8000, maxBuffer: 8 * 1024 * 1024 },
          (e?: any, stdout?: any) => e ? reject(e instanceof Error ? e : new Error(String(e))) : resolve(stdout || ''));
      });
      for (const line of out.split('\n')) addFamily(families, line);
    } catch { /* fontconfig not installed: scan dirs below */ }
    if (families.size) return;

    const home = process.env.HOME || '';
    const data = process.env.XDG_DATA_HOME || (home ? path.join(home, '.local', 'share') : '');
    const dirs: any[] = [
      '/usr/share/fonts',
      '/usr/local/share/fonts',
      data && path.join(data, 'fonts'),
      home && path.join(home, '.fonts'),
      '/Library/Fonts',
      '/System/Library/Fonts',
      '/System/Library/Fonts/Supplemental',
      home && path.join(home, 'Library', 'Fonts'),
    ];
    for (const dir of dirs) readFontDir(families, dir, 0);
    // A minimal image (the Docker image has no fontconfig or font packages)
    // would otherwise offer nothing at all. Generic CSS families are valid
    // choices everywhere and let the picker still be used there.
    if (!families.size) {
      for (const generic of ['system-ui', 'sans-serif', 'serif', 'monospace', 'cursive', 'fantasy']) {
        addFamily(families, generic);
      }
    }
  }

  async function collectFonts() : Promise<any> {
    const families: Set<any> = new Set();
    if (process.platform === 'win32') await windowsFamilies(families);
    else await posixFamilies(families);
    // The registry and the file scan can report the same family in different
    // casing ("Cascadia Code" from the name table, "CASCADIA CODE" from a file
    // name). One row per family, and the name-table spelling wins because it is
    // added first.
    const byKey: Map<any, any> = new Map();
    for (const name of families) {
      const key = String(name).toLowerCase();
      if (!byKey.has(key)) byKey.set(key, name);
    }
    return [...byKey.values()].sort((a?: any, b?: any) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
  }

  function match(req?: any) {
    if (req.url.startsWith('/api/system-fonts')) return true;
    if (req.url.startsWith('/api/streamer-identity')) return true;
    return false;
  }

  async function handle(req?: any, res?: any) : Promise<any> {
    /* Automatic streamer-mode identity (issue #8 follow-up): the page cannot
     * read the OS account name or hostname itself, so the bridge hands over the
     * names it should hide by default. Same trust boundary as the transcript
     * API - it is display-only and never changes agent context. */
    if (req.url.startsWith('/api/streamer-identity')) {
      if (req.method !== 'GET') { res.writeHead(405).end(); return; }
      let username = '';
      let home = '';
      let hostname = '';
      try { username = os.userInfo().username || ''; } catch { /* no passwd entry */ }
      try { home = os.homedir() || ''; } catch { /* none */ }
      try { hostname = os.hostname() || ''; } catch { /* none */ }
      const names = [username, process.env.USER, process.env.USERNAME, process.env.LOGNAME, process.env.NAME]
        .map((v?: any) => String(v || '').trim()).filter(Boolean);
      const homeBase = home ? path.basename(home) : '';
      if (homeBase) names.push(homeBase);
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: true, username, home, hostname, names: [...new Set(names)] }));
      return;
    }
    // Installed system fonts (Windows: font registry; POSIX: fontconfig/dirs).
    if (req.url.startsWith('/api/system-fonts')) {
      if (req.method !== 'GET') { res.writeHead(405).end(); return; }
      const now = Date.now();
      if (fontsCache.list && now - fontsCache.at < 5 * 60 * 1000) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(fontsCache.list));
        return;
      }
      try {
        const fonts: any = await collectFonts();
        fontsCache.list = { at: now, fonts };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(fontsCache.list));
      } catch (e: any) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
      return;
    }
  }

  return { match, handle };
};
