// Module worker: parses .hwp/.hwpx with our Python parser (js/py/hwp_fast.py on Pyodide)
// and lays the result out as a PDF with pdf-lib. Everything stays on this device.
import { loadPyodide } from '../../vendor/pyodide/pyodide.mjs';
import * as PDFLib from '../../vendor/pdf-lib/pdf-lib.esm.min.js';
import fontkit from '../../vendor/pdf-lib/fontkit.mjs';
import { textToPdf, plainMarks } from '../core/textpdf.js';

const base = new URL('../../', import.meta.url);
let py = null, fonts = null;
const say = (id, progress, note) => self.postMessage({ id, progress, note });

async function python(id) {
  if (py) return py;
  say(id, 0.05, '한글 문서 엔진 준비 중 (처음 한 번만 받아요)…');
  // keep the engine only once the parser imported fine, so a failed download can be retried
  const engine = await loadPyodide({ indexURL: new URL('vendor/pyodide/', base).href });
  const res = await fetch(new URL('js/py/hwp_fast.py', base));
  if (!res.ok) throw new Error('한글 문서 엔진 파일을 받지 못했어요. 다시 해 보세요.');
  engine.FS.writeFile('/home/pyodide/hwp_fast.py', await res.text());
  engine.runPython('import sys, json\nsys.path.insert(0, "/home/pyodide")\nimport hwp_fast');
  py = engine;
  return py;
}

const fontCache = new Map();
const getFont = n => {
  if (!fontCache.has(n)) fontCache.set(n, fetch(new URL(`vendor/fonts/${n}`, base)).then(r => {
    if (!r.ok) throw new Error(`글꼴 ${n}을 못 받았어요`);
    return r.arrayBuffer();
  }).then(b => new Uint8Array(b)).catch(e => { fontCache.delete(n); throw e; }));
  return fontCache.get(n);
};
async function loadFonts() {
  if (fonts) return fonts;
  const [main, bold] = await Promise.all([getFont('Pretendard-Regular.ttf'), getFont('Pretendard-Bold.ttf')]);
  // fallbacks download only when a character needs them (Noto Sans KR is 6 MB: hanja, 〇, ㉠…)
  fonts = { main, bold, fallbacks: [() => getFont('DejaVuSans.ttf'), () => getFont('NotoSansKR-Regular.ttf')] };
  return fonts;
}

/** Last resort for characters no bundled font has (rare hanja, PUA symbols): draw with a system font. */
async function drawMissing(ch) {
  if (typeof OffscreenCanvas === 'undefined') return null;
  const S = 64;
  const c = new OffscreenCanvas(S * 2, S * 1.2);
  const g = c.getContext('2d');
  g.font = `${S}px "Malgun Gothic", "Apple SD Gothic Neo", "Noto Sans CJK KR", "Segoe UI Symbol", sans-serif`;
  const w = Math.ceil(g.measureText(ch).width);
  if (!w) return null;
  c.width = Math.min(w, S * 2);
  g.font = `${S}px "Malgun Gothic", "Apple SD Gothic Neo", "Noto Sans CJK KR", "Segoe UI Symbol", sans-serif`;
  g.fillStyle = '#1a1a1a';
  g.textBaseline = 'alphabetic';
  g.fillText(ch, 0, S * 0.95);
  const px = g.getImageData(0, 0, c.width, c.height).data;
  let ink = 0;
  for (let i = 3; i < px.length; i += 4) if (px[i] > 40) ink++;
  if (!ink) return null;
  const png = new Uint8Array(await (await c.convertToBlob({ type: 'image/png' })).arrayBuffer());
  return { png, ratio: c.width / S };
}

/** The parser is shared with hwp-mcp: drop its MCP tool hints and dashes. tests/i18n-keys.mjs applies the same. */
function hwpMessage(m) {
  return m.replace(/\s*\(hwp_[^)]*\)/g, '').replace(/한글 프로그램으로 열어야 합니다/, '한글 프로그램에서 열어 일반 문서로 저장한 뒤 다시 넣어 주세요').replace(/ — /g, '. ');
}

async function parse(id, bytes) {
  const p = await python(id);
  say(id, 0.3, '문서 읽는 중…');
  p.FS.writeFile('/tmp/in.hwp', bytes);
  try {
    const json = p.runPython(`
try:
    _r = json.dumps({"ok": True, "doc": hwp_fast.parse("/tmp/in.hwp", headers=True)}, ensure_ascii=False)
except hwp_fast.HwpError as _e:
    _r = json.dumps({"ok": False, "error": str(_e)}, ensure_ascii=False)
_r`);
    const r = JSON.parse(json);
    // the parser is shared with hwp-mcp; drop its MCP tool hints, which mean nothing here
    if (!r.ok) throw new Error(hwpMessage(r.error));
    return r.doc;
  } finally {
    try { p.FS.unlink('/tmp/in.hwp'); } catch { /* ignore */ }
  }
}

self.onmessage = async ({ data: { id, cmd, bytes, doc, opts } }) => {
  try {
    if (cmd === 'parse') {
      self.postMessage({ id, ok: true, result: await parse(id, bytes) });
    } else if (cmd === 'pdf') {
      const d = doc || await parse(id, bytes);
      say(id, 0.6, 'PDF 조판 중…');
      const f = await loadFonts();
      const r = await textToPdf(PDFLib, fontkit, f, plainMarks(d), { ...opts, drawMissing });
      const result = { bytes: r.bytes, pages: r.pages, missing: [...r.missing], imaged: [...r.imaged], meta: d.meta };
      self.postMessage({ id, ok: true, result }, [r.bytes.buffer]);
    } else throw new Error(`unknown command ${cmd}`);
  } catch (e) {
    self.postMessage({ id, ok: false, error: e.message || String(e) });
  }
};
