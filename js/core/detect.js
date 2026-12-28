// File detective: identify a file by its content (magic bytes), not by its name.
import { readAt, startsWith, ascii, u16, u32, be32, indexOf, splitName } from './bytes.js';
import { readZip } from './zip.js';
import { cfbOpen, CFB_MAGIC } from './cfb.js';
import { decodeCp949 } from './names.js';

/** kind → Korean label used in the UI */
export const KIND_LABEL = {
  archive: '압축', document: '문서', pdf: 'PDF', image: '이미지', video: '영상', audio: '소리',
  executable: '실행 파일', font: '글꼴', text: '텍스트', data: '데이터', unknown: '알 수 없음',
};

const T = (ext, kind, label, mime = 'application/octet-stream', extra = {}) => ({ ext, kind, label, mime, ...extra });

/** Extensions that mean the same thing. */
const ALIAS = { jpeg: 'jpg', jpe: 'jpg', tif: 'tiff', htm: 'html', mpeg: 'mpg', mkv: 'mkv', oga: 'ogg', tgz: 'tar.gz', yml: 'yaml', midi: 'mid', heif: 'heic', m4v: 'mp4', jfif: 'jpg' };
export const normExt = e => { e = (e || '').toLowerCase(); return ALIAS[e] || e; };

/** Extensions that a detected type is happy to be called (zip-based formats accept "zip" too). */
const OK_EXTS = {
  docx: ['docx', 'docm', 'dotx', 'dotm'],
  xlsx: ['xlsx', 'xlsm', 'xltx', 'xltm', 'xlam'],
  pptx: ['pptx', 'pptm', 'ppsx', 'ppsm', 'potx', 'potm'],
  wmv: ['wmv', 'wma', 'asf'],
  ar: ['ar', 'deb', 'a', 'lib'],
  pdf: ['pdf', 'ai'],
  jar: ['jar', 'war', 'ear'],
  zip: ['zip', 'jar', 'apk', 'xpi', 'whl', 'nupkg', 'ipa', 'crx', 'vsix', 'aar', 'cbz', 'kmz', 'sb3', 'egg-zip'],
  txt: ['txt', 'md', 'csv', 'tsv', 'log', 'ini', 'cfg', 'conf', 'yaml', 'toml', 'js', 'mjs', 'ts', 'py', 'java', 'c', 'h', 'cpp', 'cs', 'css', 'sql', 'r', 'sh', 'bat', 'ps1', 'srt', 'vtt', 'smi', 'json', 'xml', 'html', 'svg', 'tex', 'rs', 'go', 'kt', 'swift', 'gitignore', 'env', 'lrc'],
  xml: ['xml', 'svg', 'html', 'xhtml', 'rss', 'plist', 'gpx', 'kml', 'xsl', 'xaml', 'csproj'],
  mp4: ['mp4', 'm4a', 'm4v', 'mov', '3gp', 'm4b'],
  m4a: ['m4a', 'mp4', 'm4b', 'aac'],
  mov: ['mov', 'mp4', 'qt'],
  ogg: ['ogg', 'opus', 'oga', 'ogv'],
  exe: ['exe', 'dll', 'sys', 'scr', 'com', 'ocx', 'cpl', 'efi', 'mui'],
  heic: ['heic', 'heif', 'hif'],
  tiff: ['tiff', 'dng', 'nef', 'cr2', 'arw'],
  mkv: ['mkv', 'mka', 'mk3d'],
  webm: ['webm', 'mkv'],
  mp3: ['mp3', 'mp2'],
  ole: ['doc', 'xls', 'ppt', 'msi', 'msg', 'hwp', 'vsd', 'pub'],
  gz: ['gz', 'tgz', 'tar.gz'],
  json: ['json', 'geojson', 'ipynb', 'webmanifest', 'map', 'txt'],
};

/**
 * Detect a file's real type from its bytes.
 * @param {Blob} blob
 * @param {string} [name]
 * @returns {Promise<{ext,kind,label,mime,detail?:string}>}
 */
export async function detect(blob, name = '', head = null) {
  // `head`: the file's first bytes when the caller still has them in memory (skips a read from the blob store)
  const h = head && (head.length >= 4096 || head.length === blob.size) ? head.subarray(0, 4096) : await readAt(blob, 0, 4096);
  if (h.length === 0) return T('', 'unknown', '빈 파일');
  const r = await sniff(h, blob, name);
  return r;
}

async function sniff(h, blob, name) {
  const s = (sig, off = 0) => startsWith(h, sig, off);
  // ── archives ──
  if (s([0x50, 0x4B, 0x03, 0x04]) || s([0x50, 0x4B, 0x05, 0x06]) || s([0x50, 0x4B, 0x07, 0x08])) return zipFamily(blob);
  if (s('7z\xBC\xAF\x27\x1C')) return T('7z', 'archive', '7-Zip 압축', 'application/x-7z-compressed');
  if (s('Rar!\x1A\x07\x01\x00')) return T('rar', 'archive', 'RAR 5 압축', 'application/vnd.rar');
  if (s('Rar!\x1A\x07\x00')) return T('rar', 'archive', 'RAR 4 압축', 'application/vnd.rar');
  if (s('ALZ\x01')) return T('alz', 'archive', '알집 ALZ 압축', 'application/x-alz');
  if (s('EGGA')) return T('egg', 'archive', '알집 EGG 압축', 'application/x-egg');
  if (s([0x1F, 0x8B])) return T('gz', 'archive', 'GZIP 압축', 'application/gzip');
  if (s('BZh') && h[3] >= 0x31 && h[3] <= 0x39) return T('bz2', 'archive', 'BZIP2 압축', 'application/x-bzip2');
  if (s([0xFD, 0x37, 0x7A, 0x58, 0x5A, 0x00])) return T('xz', 'archive', 'XZ 압축', 'application/x-xz');
  if (s([0x28, 0xB5, 0x2F, 0xFD])) return T('zst', 'archive', 'Zstandard 압축', 'application/zstd');
  if (s('ustar', 257)) return T('tar', 'archive', 'TAR 묶음', 'application/x-tar');
  if (s('MSCF')) return T('cab', 'archive', 'CAB 압축', 'application/vnd.ms-cab-compressed');
  if (s([0x60, 0xEA])) return T('arj', 'archive', 'ARJ 압축');
  if (s('-lh', 2) && h[6] === 0x2D) return T('lzh', 'archive', 'LZH 압축');
  if (s('!<arch>\n')) return T('ar', 'archive', 'AR 묶음 (deb)');
  if (s('xar!')) return T('xar', 'archive', 'XAR 묶음 (pkg)');
  if (s([0xED, 0xAB, 0xEE, 0xDB])) return T('rpm', 'archive', 'RPM 패키지');
  // ── documents ──
  if (s('%PDF-') || indexOf(h.subarray(0, 1024), '%PDF-') >= 0) return T('pdf', 'pdf', 'PDF 문서', 'application/pdf');
  if (s(CFB_MAGIC)) return oleFamily(blob);
  if (s('HWP Document File V3')) return T('hwp', 'document', '한글 3.0 문서 (구버전)', 'application/x-hwp', { detail: 'hwp3' });
  if (s('{\\rtf')) return T('rtf', 'document', 'RTF 문서', 'application/rtf');
  if (s('AT&TFORM') && s('DJV', 12)) return T('djvu', 'document', 'DjVu 문서', 'image/vnd.djvu');
  // ── images ──
  if (s([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])) return T('png', 'image', 'PNG 이미지', 'image/png');
  if (s([0xFF, 0xD8, 0xFF])) return T('jpg', 'image', 'JPEG 이미지', 'image/jpeg');
  if (s('GIF87a') || s('GIF89a')) return T('gif', 'image', 'GIF 이미지', 'image/gif');
  if (s('RIFF') && s('WEBP', 8)) return T('webp', 'image', 'WebP 이미지', 'image/webp');
  if (s('BM') && u32(h, 2) > 0 && (u32(h, 14) === 40 || u32(h, 14) === 12 || u32(h, 14) === 124 || u32(h, 14) === 108)) return T('bmp', 'image', 'BMP 이미지', 'image/bmp');
  if (s([0x49, 0x49, 0x2A, 0x00]) || s([0x4D, 0x4D, 0x00, 0x2A])) return T('tiff', 'image', 'TIFF 이미지', 'image/tiff');
  if (s([0x00, 0x00, 0x01, 0x00]) && u16(h, 4) > 0 && u16(h, 4) < 256) return T('ico', 'image', '아이콘 (ICO)', 'image/x-icon');
  if (s('8BPS')) return T('psd', 'image', '포토샵 (PSD)', 'image/vnd.adobe.photoshop');
  if (s([0x00, 0x00, 0x00, 0x0C, 0x6A, 0x50, 0x20, 0x20])) return T('jp2', 'image', 'JPEG 2000 이미지', 'image/jp2');
  if (s([0xFF, 0x0A]) || s([0x00, 0x00, 0x00, 0x0C, 0x4A, 0x58, 0x4C, 0x20])) return T('jxl', 'image', 'JPEG XL 이미지', 'image/jxl');
  if (s('ftyp', 4)) return ftyp(h);
  // ── audio / video ──
  if (s([0x1A, 0x45, 0xDF, 0xA3])) {
    const isWebm = indexOf(h.subarray(0, 64), 'webm') >= 0;
    return isWebm ? T('webm', 'video', 'WebM 영상', 'video/webm') : T('mkv', 'video', 'MKV 영상', 'video/x-matroska');
  }
  if (s('RIFF') && s('AVI ', 8)) return T('avi', 'video', 'AVI 영상', 'video/x-msvideo');
  if (s('RIFF') && s('WAVE', 8)) return T('wav', 'audio', 'WAV 소리', 'audio/wav');
  if (s('FORM') && (s('AIFF', 8) || s('AIFC', 8))) return T('aiff', 'audio', 'AIFF 소리', 'audio/aiff');
  if (s('fLaC')) return T('flac', 'audio', 'FLAC 소리', 'audio/flac');
  if (s('OggS')) {
    const v = indexOf(h.subarray(0, 128), 'theora') >= 0 || indexOf(h.subarray(0, 128), 'video') >= 0;
    const opus = indexOf(h.subarray(0, 128), 'OpusHead') >= 0;
    return v ? T('ogv', 'video', 'Ogg 영상', 'video/ogg') : T(opus ? 'opus' : 'ogg', 'audio', opus ? 'Opus 소리' : 'Ogg 소리', 'audio/ogg');
  }
  if (s('ID3') || (h[0] === 0xFF && (h[1] & 0xE6) === 0xE2)) return T('mp3', 'audio', 'MP3 소리', 'audio/mpeg');
  if (h[0] === 0xFF && (h[1] & 0xF6) === 0xF0) return T('aac', 'audio', 'AAC 소리', 'audio/aac');
  if (s('MThd')) return T('mid', 'audio', 'MIDI 음악', 'audio/midi');
  if (s('#!AMR')) return T('amr', 'audio', 'AMR 녹음', 'audio/amr');
  if (s('FLV')) return T('flv', 'video', 'FLV 영상', 'video/x-flv');
  if (s([0x30, 0x26, 0xB2, 0x75, 0x8E, 0x66, 0xCF, 0x11])) return T('wmv', 'video', 'WMV/WMA 미디어', 'video/x-ms-wmv');
  if (s([0x00, 0x00, 0x01, 0xBA]) || s([0x00, 0x00, 0x01, 0xB3])) return T('mpg', 'video', 'MPEG 영상', 'video/mpeg');
  if (h[0] === 0x47 && h.length > 188 && h[188] === 0x47) return T('ts', 'video', 'MPEG-TS 영상', 'video/mp2t');
  // ── executables & binaries ──
  if (s('MZ')) {
    const pe = u32(h, 0x3C);
    const isPe = pe < h.length - 4 && startsWith(h, 'PE\0\0', pe);
    const dll = isPe && (u16(h, pe + 22) & 0x2000);
    return T(dll ? 'dll' : 'exe', 'executable', dll ? 'Windows 라이브러리 (DLL)' : 'Windows 실행 파일', 'application/vnd.microsoft.portable-executable');
  }
  if (s([0x7F, 0x45, 0x4C, 0x46])) return T('elf', 'executable', 'Linux 실행 파일 (ELF)');
  if (s([0xCF, 0xFA, 0xED, 0xFE]) || s([0xCE, 0xFA, 0xED, 0xFE]) || s([0xCA, 0xFE, 0xBA, 0xBE]) && h[7] < 20) return T('macho', 'executable', 'macOS 실행 파일');
  if (s([0xCA, 0xFE, 0xBA, 0xBE])) return T('class', 'executable', 'Java 클래스');
  if (s([0x00, 0x61, 0x73, 0x6D])) return T('wasm', 'executable', 'WebAssembly');
  if (s('dex\n')) return T('dex', 'executable', 'Android DEX');
  if (s([0x4C, 0x00, 0x00, 0x00, 0x01, 0x14, 0x02, 0x00])) return T('lnk', 'executable', 'Windows 바로 가기', 'application/x-ms-shortcut');
  if (s('SQLite format 3\0')) return T('sqlite', 'data', 'SQLite 데이터베이스', 'application/vnd.sqlite3');
  if (s('d8:announce') || s('d13:announce')) return T('torrent', 'data', '토렌트 파일', 'application/x-bittorrent');
  // ── fonts ──
  if (s('wOF2')) return T('woff2', 'font', 'WOFF2 글꼴', 'font/woff2');
  if (s('wOFF')) return T('woff', 'font', 'WOFF 글꼴', 'font/woff');
  if (s([0x00, 0x01, 0x00, 0x00, 0x00]) && /^[a-zA-Z/ ]{4}$/.test(ascii(h, 12, 4))) return T('ttf', 'font', 'TrueType 글꼴', 'font/ttf');
  if (s('OTTO')) return T('otf', 'font', 'OpenType 글꼴', 'font/otf');
  if (s('ttcf')) return T('ttc', 'font', '글꼴 모음 (TTC)', 'font/collection');
  // ── iso (CD001 at 0x8001) ──
  if (blob.size > 0x8006) {
    const iso = await readAt(blob, 0x8001, 5);
    if (startsWith(iso, 'CD001')) return T('iso', 'archive', 'ISO 디스크 이미지', 'application/x-iso9660-image');
  }
  return textFamily(h, name);
}

function ftyp(h) {
  const brand = ascii(h, 8, 4).trim();
  const compat = ascii(h, 16, Math.min(32, Math.max(0, be32(h, 0) - 16)));
  const has = b => brand === b || compat.includes(b);
  if (has('avif') || has('avis')) return T('avif', 'image', 'AVIF 이미지', 'image/avif');
  if (['heic', 'heix', 'hevc', 'heim', 'heis', 'mif1', 'msf1'].includes(brand)) return T('heic', 'image', 'HEIC 이미지 (아이폰 사진)', 'image/heic');
  if (brand === 'crx') return T('cr3', 'image', '캐논 RAW (CR3)', 'image/x-canon-cr3');
  if (brand === 'qt') return T('mov', 'video', 'QuickTime 영상 (MOV)', 'video/quicktime');
  if (['M4A', 'M4B', 'M4P', 'F4A'].includes(brand)) return T('m4a', 'audio', 'M4A 소리', 'audio/mp4');
  if (brand.startsWith('3g')) return T('3gp', 'video', '3GP 영상', 'video/3gpp');
  return T('mp4', 'video', 'MP4 영상', 'video/mp4');
}

async function zipFamily(blob) {
  const base = T('zip', 'archive', 'ZIP 압축', 'application/zip');
  let z;
  try { z = await readZip(blob); } catch { return { ...base, detail: 'broken' }; }
  const names = z.entries.map(e => e.path);
  const has = p => names.includes(p);
  const prefix = p => names.some(n => n.startsWith(p));
  let mimetype = '';
  const mt = z.entries.find(e => e.path === 'mimetype' && e.method === 0 && !e.encrypted && e.usize < 200);
  if (mt) {
    try {
      const { extractEntry } = await import('./zip.js');
      mimetype = new TextDecoder().decode(await extractEntry(blob, mt)).trim();
    } catch { /* ignore */ }
  }
  if (mimetype === 'application/hwp+zip' || prefix('Contents/section') && has('version.xml')) return T('hwpx', 'document', '한글 문서 (HWPX)', 'application/hwp+zip');
  if (mimetype === 'application/epub+zip') return T('epub', 'document', '전자책 (EPUB)', 'application/epub+zip');
  if (mimetype.startsWith('application/vnd.oasis.opendocument.text')) return T('odt', 'document', 'ODT 문서', mimetype);
  if (mimetype.startsWith('application/vnd.oasis.opendocument.spreadsheet')) return T('ods', 'document', 'ODS 스프레드시트', mimetype);
  if (mimetype.startsWith('application/vnd.oasis.opendocument.presentation')) return T('odp', 'document', 'ODP 프레젠테이션', mimetype);
  if (has('[Content_Types].xml')) {
    if (prefix('word/')) return T('docx', 'document', 'Word 문서 (DOCX)', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    if (prefix('xl/')) return T('xlsx', 'document', 'Excel 표 (XLSX)', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    if (prefix('ppt/')) return T('pptx', 'document', 'PowerPoint (PPTX)', 'application/vnd.openxmlformats-officedocument.presentationml.presentation');
    if (prefix('Documents/') || prefix('FixedDocumentSequence')) return T('xps', 'document', 'XPS 문서', 'application/oxps');
  }
  if (has('AndroidManifest.xml') && has('classes.dex')) return T('apk', 'executable', 'Android 앱 (APK)', 'application/vnd.android.package-archive');
  if (has('META-INF/MANIFEST.MF')) return T('jar', 'executable', 'Java 프로그램 (JAR)', 'application/java-archive');
  if (prefix('Payload/') && names.some(n => /\.app\/$/.test(n) || /\.app\//.test(n))) return T('ipa', 'executable', 'iOS 앱 (IPA)');
  if (has('manifest.json') && names.some(n => n.endsWith('.js')) && names.length < 5000 && has('manifest.json')) {
    return { ...base, label: 'ZIP 압축 (확장 프로그램일 수 있음)', entries: z.entries.length };
  }
  return { ...base, entries: z.entries.length };
}

async function oleFamily(blob) {
  const base = T('ole', 'document', 'MS 오피스(구버전) 계열 파일', 'application/x-ole-storage');
  let c;
  try { c = await cfbOpen(blob); } catch { return { ...base, detail: 'broken' }; }
  const n = c.names;
  if (n.has('FileHeader') && (n.has('BodyText') || n.has('ViewText') || [...n].some(x => x.startsWith('BodyText/') || x.startsWith('ViewText/')))) {
    const dist = [...n].some(x => x.startsWith('ViewText/'));
    return T('hwp', 'document', dist ? '한글 문서 (배포용)' : '한글 문서 (HWP)', 'application/x-hwp', dist ? { detail: 'distribution' } : {});
  }
  if (n.has('WordDocument')) return T('doc', 'document', 'Word 문서 (구버전 DOC)', 'application/msword');
  if (n.has('Workbook') || n.has('Book')) return T('xls', 'document', 'Excel 표 (구버전 XLS)', 'application/vnd.ms-excel');
  if (n.has('PowerPoint Document')) return T('ppt', 'document', 'PowerPoint (구버전 PPT)', 'application/vnd.ms-powerpoint');
  if (n.has('__properties_version1.0') || [...n].some(x => x.startsWith('__substg1.0_'))) return T('msg', 'document', 'Outlook 메일 (MSG)', 'application/vnd.ms-outlook');
  if (n.has('\u0005SummaryInformation') && [...n].some(x => /^[\u3800-\u48FF]/.test(x))) return T('msi', 'executable', 'Windows 설치 파일 (MSI)', 'application/x-msi');
  if (n.has('EncryptedPackage')) return T('ole', 'document', '암호 걸린 오피스 문서', 'application/x-ole-storage', { detail: 'encrypted-ooxml' });
  return base;
}

function textFamily(h, name) {
  // BOMs
  if (startsWith(h, [0xEF, 0xBB, 0xBF])) return textKind(new TextDecoder().decode(h.subarray(3)), name, 'utf-8 BOM');
  if (startsWith(h, [0xFF, 0xFE]) || startsWith(h, [0xFE, 0xFF])) {
    const le = h[0] === 0xFF;
    return textKind(new TextDecoder(le ? 'utf-16le' : 'utf-16be').decode(h.subarray(2)), name, le ? 'utf-16le' : 'utf-16be');
  }
  // binary if NULs or many control bytes
  let ctrl = 0;
  for (const b of h) if (b === 0 || (b < 9) || (b > 13 && b < 32 && b !== 27)) ctrl++;
  if (ctrl > h.length * 0.02) return T('bin', 'unknown', '알 수 없는 바이너리 파일');
  let txt, enc = 'utf-8';
  try { txt = new TextDecoder('utf-8', { fatal: true }).decode(trimPartialUtf8(h)); } catch {
    txt = decodeCp949(h) ?? decodeCp949(h.subarray(0, h.length - 1)); // window may cut a 2-byte char
    if (txt != null) enc = 'cp949'; else { txt = new TextDecoder('latin1').decode(h); enc = '?'; }
  }
  return textKind(txt, name, enc);
}

function trimPartialUtf8(h) {
  // A 4 KB window may cut a multi-byte char at the end.
  let end = h.length;
  for (let k = 1; k <= 3 && end - k >= 0; k++) {
    const b = h[end - k];
    if ((b & 0xC0) === 0xC0) { const need = b >= 0xF0 ? 4 : b >= 0xE0 ? 3 : 2; if (k < need) end -= k; break; }
    if ((b & 0x80) === 0) break;
  }
  return h.subarray(0, end);
}

function textKind(t, name, enc) {
  const s = t.trimStart();
  const detail = enc;
  const low = s.slice(0, 512).toLowerCase();
  if (/^<\?xml[^>]*>\s*(<!--[\s\S]*?-->\s*)*<svg/i.test(s) || low.startsWith('<svg')) return T('svg', 'image', 'SVG 그림', 'image/svg+xml', { detail });
  if (low.startsWith('<!doctype html') || low.startsWith('<html') || /<head[\s>]|<body[\s>]/.test(low)) return T('html', 'text', 'HTML 웹페이지', 'text/html', { detail });
  if (low.startsWith('<?xml')) return T('xml', 'text', 'XML 문서', 'application/xml', { detail });
  if ((s.startsWith('{') || s.startsWith('[')) && /^[[{]\s*("|\{|\[|\d|-|true|false|null|\]|\})/.test(s)) return T('json', 'text', 'JSON 데이터', 'application/json', { detail });
  if (s.startsWith('%!PS')) return T('ps', 'document', 'PostScript 문서', 'application/postscript', { detail });
  if (/^WEBVTT/.test(s)) return T('vtt', 'text', '자막 (VTT)', 'text/vtt', { detail });
  if (/^\d+\r?\n\d\d:\d\d:\d\d,\d{3} --> /.test(s)) return T('srt', 'text', '자막 (SRT)', 'application/x-subrip', { detail });
  if (/^<SAMI>/i.test(s)) return T('smi', 'text', '자막 (SMI)', 'application/smil', { detail });
  if (/^BEGIN:VCALENDAR/.test(s)) return T('ics', 'text', '일정 (ICS)', 'text/calendar', { detail });
  if (/^BEGIN:VCARD/.test(s)) return T('vcf', 'text', '연락처 (VCF)', 'text/vcard', { detail });
  if (/^#!\//.test(s)) return T('sh', 'text', '스크립트', 'text/x-shellscript', { detail });
  const lines = s.split(/\r?\n/).slice(0, 6).filter(Boolean);
  if (lines.length >= 2) {
    const commas = lines.map(l => (l.match(/,/g) || []).length);
    const tabs = lines.map(l => (l.match(/\t/g) || []).length);
    if (commas[0] > 0 && commas.every(c => c === commas[0])) return T('csv', 'text', 'CSV 표', 'text/csv', { detail });
    if (tabs[0] > 0 && tabs.every(c => c === tabs[0])) return T('tsv', 'text', 'TSV 표', 'text/tab-separated-values', { detail });
  }
  // Fall back to the name's extension for plain text kinds (code, md…).
  const ext = normExt(splitName(name).ext);
  if (OK_EXTS.txt.includes(ext)) return T(ext, 'text', '텍스트', 'text/plain', { detail });
  return T('txt', 'text', '텍스트', 'text/plain', { detail });
}

/**
 * Compare the file's extension to what its content says.
 * @returns {null | {expected:string, actual:string}} null when they agree or we can't tell
 */
export function extMismatch(name, det) {
  if (!det || !det.ext || det.kind === 'unknown') return null;
  const actual = normExt(splitName(name).ext);
  const want = normExt(det.ext);
  if (actual === want) return null;
  if ((OK_EXTS[want] || []).includes(actual)) return null;
  if (det.kind === 'text' && OK_EXTS.txt.includes(actual)) return null;
  if (want === 'ole' && OK_EXTS.ole.includes(actual)) return null;
  if (want === 'gz' && /^(tgz|tar\.gz|svgz|emz)$/.test(actual)) return null;
  if (want === 'zip' && det.label.includes('확장')) return null;
  if (want === 'exe' && OK_EXTS.exe.includes(actual)) return null;
  if (want === 'txt' && OK_EXTS.txt.includes(actual)) return null;
  if (want === 'dll' && OK_EXTS.exe.includes(actual)) return null;
  if (want === 'mp3' && actual === 'mp3') return null;
  return { expected: want, actual: actual || '(없음)' };
}
