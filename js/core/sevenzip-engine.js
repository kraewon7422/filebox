// Drives the 7-Zip 24.09 WASM CLI (7z-wasm). Environment-neutral: the caller passes the
// instantiated module plus how to put the archive into its file system
// (browser worker: WORKERFS mount, no copy; Node tests: MEMFS write).
//
// Exit codes: 0 ok, 1 warning, 2 fatal, 7 bad command line, 8 out of memory.

export class SevenZipError extends Error {
  constructor(msg, code) { super(msg); this.code = code; }
}

export function createEngine(sz, lines) {
  const state = { crashed: false };
  const run = args => {
    lines.length = 0;
    let rc;
    // A wrong password on a header-encrypted 7z makes 7-Zip throw a C++ exception out of main();
    // the module may be left in a bad state, so the host must build a fresh one (state.crashed).
    try { rc = sz.callMain(args); } catch (e) { rc = 'crash'; state.crashed = true; lines.push('ERR:' + (e?.message || e)); }
    return { rc, out: lines.slice() };
  };
  // Always pass a non-empty -p: an empty one makes 7-Zip prompt on stdin, which throws in WASM.
  const pw = p => `-p${p || 'filebox-no-password'}`;

  function classify(out) {
    const text = out.join('\n');
    if (/Wrong password|Can not open encrypted archive/i.test(text)) return 'password';
    if (/Can not open the file as archive|is not archive/i.test(text)) return 'not-archive';
    if (/Unexpected end of (archive|data)|Headers Error|Data Error|CRC Failed/i.test(text)) return 'corrupt';
    return 'unknown';
  }

  return {
    state,
    /** List entries. Returns {entries, type, needsPassword, headerEncrypted}. */
    list(archivePath, password) {
      const { rc, out } = run(['l', '-slt', '-sccUTF-8', '-scsUTF-8', pw(password), archivePath]);
      const kind = classify(out);
      if (rc !== 0 && kind === 'password') return { entries: [], needsPassword: true, headerEncrypted: true, type: '' };
      if (rc === 'crash' && out.some(l => l.startsWith('Listing archive')) && !out.some(l => /^-{8,}$/.test(l.trim()))) {
        return { entries: [], needsPassword: true, headerEncrypted: true, type: '' };
      }
      if (rc === 'crash') throw new SevenZipError('7-Zip 엔진이 이 파일에서 멈췄어요.', 'crash');
      if (rc !== 0 && kind === 'not-archive') throw new SevenZipError('압축 파일로 열 수 없어요.', rc);
      if (rc >= 2 && !out.some(l => l.startsWith('Path = '))) throw new SevenZipError(kind === 'corrupt' ? '압축 파일이 손상됐어요.' : `목록을 못 읽었어요 (${out.filter(l => l.startsWith('ERR')).join(' ').slice(0, 160)})`, rc);
      return parseList(out);
    },
    /** Extract (all, or the given paths) into /out; returns [{path, data}] and cleans up. */
    extract(archivePath, password, paths = null) {
      rmrf(sz, '/out');
      sz.FS.mkdir('/out');
      const args = ['x', '-y', '-o/out', '-sccUTF-8', '-scsUTF-8', '-spd', pw(password), archivePath];
      if (paths) {
        const list = '/list.txt';
        sz.FS.writeFile(list, new TextEncoder().encode(paths.join('\n') + '\n'));
        args.push(`-i@${list}`);
      }
      const { rc, out } = run(args);
      const kind = classify(out);
      const files = [];
      walk(sz, '/out', '', files);
      rmrf(sz, '/out');
      if (rc !== 0) {
        if (rc === 'crash') throw new SevenZipError(password ? '암호가 틀렸거나 파일이 손상됐어요.' : '7-Zip 엔진이 이 파일에서 멈췄어요.', password ? 'password' : 'crash');
        if (kind === 'password') throw new SevenZipError(password ? '암호가 틀렸어요.' : '암호가 필요해요.', 'password');
        // 7-Zip still writes files that failed CRC/data checks: never hand those out as good.
        if (rc >= 2) {
          const bad = out.filter(l => /^ERR:ERROR: /.test(l)).map(l => l.replace(/^ERR:ERROR: [^:]*: ?/, '')).slice(0, 3);
          throw new SevenZipError(kind === 'corrupt' ? `데이터가 손상돼서 풀지 못했어요${bad.length ? ` (${bad.join(', ')})` : ''}.` : `풀지 못했어요: ${out.filter(l => /ERR|Error/.test(l)).join(' ').slice(0, 200)}`, rc);
        }
      }
      return files;
    },
    /**
     * v11: a 7z of everything under srcDir (names inside are relative to it). level 1–9; a password also hides the
     * names. Returns the archive bytes.
     */
    pack7z(srcDir, { level = 5, password = '' } = {}) {
      return make('/pack/out.7z', ['a', '-t7z', `-mx=${level}`, ...(password ? [`-p${password}`, '-mhe=on'] : []), '-sccUTF-8', '-scsUTF-8', '/pack/out.7z', '*'], srcDir);
    },
    /** v11: one file → .xz (a .tar becomes .tar.xz). level 1–9. Returns the bytes. */
    xz(inPath, { level = 6 } = {}) {
      return make('/pack/out.xz', ['a', '-txz', `-mx=${level}`, '/pack/out.xz', inPath]);
    },
  };

  function make(outPath, args, cwd = null) {
    rmrf(sz, '/pack');
    sz.FS.mkdir('/pack');
    const here = sz.FS.cwd();
    try {
      if (cwd) sz.FS.chdir(cwd);
      const { rc, out } = run(args);
      if (rc === 'crash') throw new SevenZipError('7-Zip 엔진이 압축하다 멈췄어요. 파일이 너무 크면 나눠서 묶어 주세요.', 'crash');
      // any warning means some file was not added: never hand over an archive with files missing
      if (rc !== 0) throw new SevenZipError(`압축하지 못했어요: ${out.filter(l => /ERR|Error|error|WARNING/.test(l)).join(' ').slice(0, 200)}`, rc);
      return sz.FS.readFile(outPath);
    } finally {
      try { sz.FS.chdir(here); } catch { /* ignore */ }
      rmrf(sz, '/pack');
    }
  }
}

function walk(sz, dir, prefix, out) {
  let names;
  try { names = sz.FS.readdir(dir); } catch { return; }
  for (const n of names) {
    if (n === '.' || n === '..') continue;
    const p = `${dir}/${n}`;
    const st = sz.FS.stat(p);
    if (sz.FS.isDir(st.mode)) walk(sz, p, `${prefix}${n}/`, out);
    else out.push({ path: prefix + n, data: sz.FS.readFile(p) });
  }
}

export function rmrf(sz, p) {
  let st;
  try { st = sz.FS.stat(p); } catch { return; }
  if (sz.FS.isDir(st.mode)) {
    for (const n of sz.FS.readdir(p)) if (n !== '.' && n !== '..') rmrf(sz, `${p}/${n}`);
    sz.FS.rmdir(p);
  } else sz.FS.unlink(p);
}

/** Parse `7zz l -slt` output. */
export function parseList(out) {
  const sep = out.findIndex(l => /^-{8,}$/.test(l.trim()));
  const head = out.slice(0, sep < 0 ? out.length : sep);
  const type = (head.find(l => l.startsWith('Type = ')) || '').slice(7);
  const entries = [];
  let cur = null;
  const push = () => { if (cur && cur.Path != null) entries.push(cur); cur = null; };
  for (const line of out.slice(sep + 1)) {
    if (!line.trim()) { push(); continue; }
    const m = /^([^=]+?) = (.*)$/.exec(line);
    if (!m) continue;
    cur ||= {};
    cur[m[1]] = m[2];
  }
  push();
  const mapped = entries.map((e, index) => ({
    index,
    rawPath: e.Path || '',
    path: (e.Path || '').replace(/\\/g, '/').normalize('NFC'),
    usize: Number(e.Size || 0),
    csize: e['Packed Size'] === '' || e['Packed Size'] == null ? NaN : Number(e['Packed Size']),
    isDir: e.Folder === '+' || (/^D/.test(e.Attributes || '') && !Number(e.Size)),
    encrypted: e.Encrypted === '+',
    mtime: e.Modified ? new Date(e.Modified.replace(' ', 'T')) : null,
    method: e.Method || '',
  }));
  return { entries: mapped, type, needsPassword: false, headerEncrypted: false };
}
