// v9.5 HWP/HWPX → PDF with the original page layout. rhwp (MIT, Rust → WebAssembly) lays the document out the way
// Hancom does and draws each page as SVG; js/core/svgpdf.js turns those into vector PDF pages with real text.
// Fonts are fetched only when a document needs them (and the service worker keeps them).
import { svgPagesToPdf, familyKind } from '../core/svgpdf.js';
import fontkit from '../../vendor/pdf-lib/fontkit.mjs';

const V = p => new URL(`../../vendor/${p}`, import.meta.url);
const FILES = {
  serif: 'fonts/NanumMyeongjo-Regular.ttf', serifBold: 'fonts/NanumMyeongjo-Bold.ttf',
  sans: 'fonts/NotoSansKR-Regular.ttf', sansBold: 'fonts/NotoSansKR-Bold.ttf', symbol: 'fonts/DejaVuSans.ttf',
};
let rhwp = null;
const fontCache = new Map();

async function engine() {
  if (rhwp) return rhwp;
  // rhwp asks the host to measure text only for fonts it has no built-in metrics for
  let ctx;
  globalThis.measureTextWidth = (font, text) => { ctx ??= new OffscreenCanvas(1, 1).getContext('2d'); ctx.font = font; return ctx.measureText(text).width; };
  const M = await import(V('rhwp/rhwp.js'));
  await M.default({ module_or_path: V('rhwp/rhwp_bg.wasm') });
  rhwp = M;
  return M;
}

async function font(key) {
  if (!fontCache.has(key)) fontCache.set(key, fetch(V(FILES[key])).then(r => {
    if (!r.ok) throw new Error(`글꼴을 받지 못했어요 (${r.status})`);
    return r.arrayBuffer();
  }).then(b => new Uint8Array(b)));
  try { return await fontCache.get(key); } catch (e) { fontCache.delete(key); throw e; }
}

/** Which of the shipped fonts these pages can use: the kinds in use, the other kind for missing glyphs, symbols. */
export function fontsNeeded(svgs) {
  const need = new Set(['symbol']);
  for (const s of svgs) {
    for (const m of s.matchAll(/<text\b([^>]*)>/g)) {
      const fam = /font-family="([^"]*)"/.exec(m[1])?.[1] || '';
      const bold = /font-weight="(bold|[6-9]00)"/.test(m[1]);
      const kind = /hancomeqn|hyhwpeq/i.test(fam) ? 'serif' : familyKind(fam.replace(/&apos;/g, "'"));
      need.add(kind + (bold ? 'Bold' : ''));
    }
    if (need.size >= 5) break;
  }
  // fallback for characters the chosen font lacks: the regular face of the other kind
  need.add(need.has('serif') || need.has('serifBold') ? 'sans' : 'serif');
  return [...need];
}

self.onmessage = async ({ data: { id, bytes, opts = {} } }) => {
  const progress = (f, note) => self.postMessage({ id, progress: f, note });
  try {
    progress(0.02, '쪽 모양 엔진 준비');
    const M = await engine();
    let doc;
    try { doc = new M.HwpDocument(bytes); } catch (e) { throw engineError(e, 'RHWP_OPEN', '이 문서는 쪽 모양 엔진이 열지 못했어요'); }
    let svgs;
    try {
      const n = doc.pageCount();
      svgs = [];
      for (let i = 0; i < n; i++) {
        svgs.push(doc.renderPageSvg(i));
        if (i % 4 === 3) progress(0.05 + 0.35 * (i + 1) / n, `쪽 배치 ${i + 1}/${n}`);
      }
    } catch (e) {
      throw engineError(e, 'RHWP_RENDER', '쪽 모양 엔진이 쪽을 그리다 멈췄어요');
    } finally { try { doc.free(); } catch { /* a crashed engine: the worker is restarted below */ } }
    if (!svgs.length) throw Object.assign(new Error('쪽이 하나도 없어요.'), { code: 'RHWP_EMPTY' });
    progress(0.42, '글꼴 준비');
    const keys = fontsNeeded(svgs);
    const fonts = Object.fromEntries(await Promise.all(keys.map(async k => [k, await font(k)])));
    const r = await svgPagesToPdf(svgs, { fonts, fontkit, title: opts.title, decodeImage, onProgress: f => progress(0.45 + 0.55 * f, `PDF 쓰기 ${Math.round(f * svgs.length)}/${svgs.length}쪽`) });
    self.postMessage({ id, ok: true, result: { bytes: r.bytes, pages: r.pages, stats: r.stats } }, [r.bytes.buffer]);
  } catch (e) {
    // a WebAssembly crash leaves the engine unusable: ask for a fresh worker
    self.postMessage({ id, ok: false, error: e.message || String(e), code: e.code, restart: !!e.crashed });
  }
};

function engineError(e, code, msg) {
  const crashed = e instanceof WebAssembly.RuntimeError || /unreachable|RuntimeError|panicked/i.test(String(e?.message || e));
  return Object.assign(new Error(`${msg}: ${String(e?.message || e).slice(0, 160)}`), { code, crashed });
}

/** Pictures pdf-lib can not embed (BMP, GIF, WebP…), and black-and-white ones: decode with the browser → PNG. */
async function decodeImage(href, { gray } = {}) {
  try {
    const blob = await (await fetch(href)).blob();
    const bmp = await createImageBitmap(blob);
    const c = new OffscreenCanvas(bmp.width, bmp.height);
    const g = c.getContext('2d');
    if (gray) g.filter = 'grayscale(1)';
    g.drawImage(bmp, 0, 0);
    bmp.close();
    return new Uint8Array(await (await c.convertToBlob({ type: 'image/png' })).arrayBuffer());
  } catch { return null; } // e.g. WMF: the browser has no decoder
}
