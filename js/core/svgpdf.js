// v9.5 HWP page layout → PDF. rhwp (the layout engine) draws each page as SVG; this turns that SVG into real
// PDF drawing: every glyph is real, selectable text at the exact place rhwp put it, lines and boxes are vector
// paths, pictures are embedded once. No rasterising.
//
//   svgPagesToPdf(svgs, { fonts, pickFont, title, onProgress, signal }) → Uint8Array
//
// rhwp's SVG uses a small, closed set: svg (nested ones crop pictures), defs/clipPath/rect, g (clip-path or
// transform), text (x/y or transform; textLength + spacingAndGlyphs; text-anchor; bold; italic/oblique;
// stroke = fake bold; fill-opacity 0 = hidden), rect, line, circle, image (PNG/JPEG data: URLs), path/polygon/
// polyline/ellipse for shapes. Gradients and patterns are drawn as one stand-in colour (counted in `approx`), SVG
// pictures as vectors, other pictures through opts.decodeImage (the worker uses the browser's decoders).
// Anything else is skipped and counted in `skipped`.
//
// fonts: { serif, serifBold, sans, sansBold, symbol } → font file bytes (any may be missing); a glyph a font
// lacks falls through to the next one that has it (the font engine checks the real character map).
import {
  PDFDocument,
  pushGraphicsState, popGraphicsState, concatTransformationMatrix, beginText, endText, setFontAndSize, setTextMatrix,
  showText, setFillingRgbColor, setStrokingRgbColor, setLineWidth, moveTo, lineTo, stroke, fill, fillAndStroke, rectangle,
  clip, endPath, appendBezierCurve, closePath, drawObject, setTextRenderingMode, setDashPattern, setLineCap, setGraphicsState,
} from '../../vendor/pdf-lib/pdf-lib.esm.min.js';

const PX = 0.75; // SVG px (96 dpi) → PDF pt
const aborted = () => new DOMException('cancelled', 'AbortError');

/* ───────── tiny parser for rhwp's machine-written SVG ───────── */
const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' };
export const unescapeXml = s => s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) =>
  e[0] === '#' ? String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : +e.slice(1)) : ENT[e] ?? m);

function attrs(s) {
  const a = {};
  for (const m of s.matchAll(/([\w:-]+)\s*=\s*("([^"]*)"|'([^']*)')/g)) a[m[1]] = unescapeXml(m[3] ?? m[4]);
  return a;
}

/** → a tree of { tag, a, kids, text } */
export function parseSvg(src) {
  const root = { tag: '#root', a: {}, kids: [] };
  const stack = [root];
  const re = /<(\/?)([\w:-]+)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[([\s\S]*?)\]\]>|([^<]+)/g;
  for (const m of src.matchAll(re)) {
    const top = stack[stack.length - 1];
    if (m[6] != null) { if (top.tag === 'text' || top.tag === 'tspan') top.text = (top.text || '') + unescapeXml(m[6]); continue; }
    if (m[5] != null) { if (top.tag === 'text') top.text = (top.text || '') + m[5]; continue; }
    if (!m[2]) continue;
    if (m[1]) { // closing tag
      while (stack.length > 1 && stack.pop().tag !== m[2]) { /* tolerate a missing close */ }
      continue;
    }
    const node = { tag: m[2], a: attrs(m[3]), kids: [] };
    top.kids.push(node);
    if (!m[4]) stack.push(node);
  }
  return root;
}

/* ───────── matrices: [a b c d e f] like SVG and PDF ───────── */
const mul = (m, n) => [m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1], m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5]];
const apply = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
const ID = [1, 0, 0, 1, 0, 0];

export function parseTransform(s) {
  let m = ID;
  if (!s) return m;
  for (const [, fn, args] of s.matchAll(/(\w+)\s*\(([^)]*)\)/g)) {
    const v = args.split(/[\s,]+/).filter(Boolean).map(Number);
    let t = ID;
    if (fn === 'matrix' && v.length === 6) t = v;
    else if (fn === 'translate') t = [1, 0, 0, 1, v[0] || 0, v[1] || 0];
    else if (fn === 'scale') t = [v[0], 0, 0, v[1] ?? v[0], 0, 0];
    else if (fn === 'rotate') {
      const r = (v[0] || 0) * Math.PI / 180, c = Math.cos(r), s2 = Math.sin(r);
      t = [c, s2, -s2, c, 0, 0];
      if (v.length === 3) t = mul(mul([1, 0, 0, 1, v[1], v[2]], t), [1, 0, 0, 1, -v[1], -v[2]]);
    } else if (fn === 'skewX') t = [1, 0, Math.tan((v[0] || 0) * Math.PI / 180), 1, 0, 0];
    else if (fn === 'skewY') t = [1, Math.tan((v[0] || 0) * Math.PI / 180), 0, 1, 0, 0];
    m = mul(m, t);
  }
  return m;
}

/* ───────── colours ───────── */
const NAMED = { black: [0, 0, 0], white: [1, 1, 1], red: [1, 0, 0], green: [0, 0.5, 0], blue: [0, 0, 1], gray: [0.5, 0.5, 0.5], grey: [0.5, 0.5, 0.5] };
/** → [r,g,b] 0..1, or null for none / unknown */
export function color(s) {
  if (s == null) return undefined;
  s = s.trim().toLowerCase();
  if (s === 'none' || s === 'transparent' || s.startsWith('url(')) return null;
  let m;
  if ((m = /^#([0-9a-f]{3})$/.exec(s))) return [...m[1]].map(c => parseInt(c + c, 16) / 255);
  if ((m = /^#([0-9a-f]{6})/.exec(s))) return [0, 2, 4].map(i => parseInt(m[1].slice(i, i + 2), 16) / 255);
  if ((m = /^rgba?\(([^)]*)\)/.exec(s))) return m[1].split(/[\s,/]+/).slice(0, 3).map(v => v.endsWith('%') ? parseFloat(v) / 100 : +v / 255);
  return NAMED[s] || null;
}

/* ───────── fonts ───────── */
const SERIF = /바탕|명조|batang|myeongjo|myungjo|serif|궁서|gungsuh|신명|순명|times|georgia|garamond|바탕체|jeju myeongjo|hy.*m[ej]|한양.*신명|휴먼명조/i;
/** First family in the list decides serif or sans (as a browser would for an installed Korean font). */
export function familyKind(family = '') {
  const first = family.split(',')[0] || '';
  return SERIF.test(first) || (!/(sans|gothic|고딕|돋움|dotum|굴림|gulim|malgun|맑은|pretendard|noto sans|arial|helvetica|verdana)/i.test(first) && SERIF.test(family)) ? 'serif' : 'sans';
}

/** Latin families Hancom documents use, drawn with the PDF reader's own Times / Helvetica / Courier (no font file). */
export function latinFamily(family = '') {
  const first = (family.split(',')[0] || '').replace(/['"]/g, '').trim();
  if (/^(times|times new roman|tinos|liberation serif|cambria|georgia|book antiqua|palatino)/i.test(first)) return 'Times';
  if (/^(arial|helvetica|calibri|verdana|tahoma|segoe|arimo|liberation sans|trebuchet)/i.test(first)) return 'Helvetica';
  if (/^(courier|consolas|cousine|liberation mono|lucida console|d2coding)/i.test(first)) return 'Courier';
  return null;
}
const STD = {
  Times: ['Times-Roman', 'Times-Bold', 'Times-Italic', 'Times-BoldItalic'],
  Helvetica: ['Helvetica', 'Helvetica-Bold', 'Helvetica-Oblique', 'Helvetica-BoldOblique'],
  Courier: ['Courier', 'Courier-Bold', 'Courier-Oblique', 'Courier-BoldOblique'],
};
const stdName = (fam, bold, italic) => STD[fam][(bold ? 1 : 0) + (italic ? 2 : 0)];

// Hancom's equation fonts (HancomEQN, HyhwpEQ) draw letters, digits and signs from private codes. Without the
// font those would be boxes; this is what each code means. Ported from rhwp src/renderer/equation/hancom_glyphs.rs
// (MIT, Edward Kim): glyph() and semantic_fallback_glyph(). [character, lowercase italic outline]
export const EQ_PUA = (() => {
  const m = new Map();
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', a = 'abcdefghijklmnopqrstuvwxyz';
  for (let i = 0; i < 26; i++) { m.set(0xe000 + i, [A[i], false]); m.set(0xe0e5 + i, [a[i], true]); }
  m.set(0xe03d, ['0', false]);
  for (let d = 1; d <= 9; d++) m.set(0xe033 + d, [String(d), false]);
  for (const [c, ch] of [[0xe053, '.'], [0xe048, '+'], [0xe046, '-'], [0xe047, '='], [0xe04f, ':'], [0xe055, '<'], [0xe056, '>'],
    [0xe052, ','], [0xe044, '('], [0xe045, ')'], [0xe042, '%'], [0xe050, "'"], [0xe067, '∑'], [0xe068, '∏']]) m.set(c, [ch, false]);
  [...'αβγδεζηθικλμνξοπρστυφχψω'].forEach((ch, i) => m.set(0xe09d + i, [ch, false]));
  [...'ΑΒΓΔΕΖΗΘΙΚΛΜΝΞΟΠΡΣΤΥΦΧΨΩ'].forEach((ch, i) => m.set(0xe085 + i, [ch, false]));
  return m;
})();
const isEqFamily = family => /^\s*['"]?(hancomeqn|hyhwpeq)/i.test(family || '');

class FontSet {
  constructor(doc, files, fontkit) {
    this.doc = doc; this.files = files; this.fk = fontkit; this.embedded = new Map(); this.parsed = new Map(); this.cache = new Map();
  }
  /** keys to try, best first: a built-in Latin face (std:Name), then the shipped fonts, then the symbol font */
  order(kind, bold, latin, italic) {
    const main = kind === 'serif' ? (bold ? ['serifBold', 'serif'] : ['serif', 'serifBold']) : (bold ? ['sansBold', 'sans'] : ['sans', 'sansBold']);
    const other = kind === 'serif' ? (bold ? ['sansBold', 'sans'] : ['sans', 'sansBold']) : (bold ? ['serifBold', 'serif'] : ['serif', 'serifBold']);
    return [...(latin ? ['std:' + stdName(latin, bold, italic)] : []), ...main.filter(k => this.files[k]), ...other.filter(k => this.files[k]), ...(this.files.symbol ? ['symbol'] : [])];
  }
  covers(k, cp) {
    if (k.startsWith('std:')) {
      if (!this.stdSet) this.stdSet = new Set(WIN_ANSI);
      return this.stdSet.has(cp);
    }
    if (!this.parsed.has(k)) this.parsed.set(k, this.fk.create(this.files[k]));
    return this.parsed.get(k).hasGlyphForCodePoint(cp);
  }
  /** the first font (in this order) that has the character; null if none */
  keyFor(ch, kind, bold, latin = null, italic = false) {
    const cp = ch.codePointAt(0), c = `${cp}|${kind}|${bold}|${latin}|${italic}`;
    if (this.cache.has(c)) return this.cache.get(c);
    let key = null;
    for (const k of this.order(kind, bold, latin, italic)) if (this.covers(k, cp)) { key = k; break; }
    this.cache.set(c, key);
    return key;
  }
  async pdfFont(k) {
    if (!this.embedded.has(k)) this.embedded.set(k, k.startsWith('std:') ? await this.doc.embedFont(k.slice(4)) : await this.doc.embedFont(this.files[k], { subset: true }));
    return this.embedded.get(k);
  }
}
// what the built-in fonts can encode (WinAnsi): printable ASCII, Latin-1 and the 0x80-0x9F extras
const WIN_ANSI = [...Array.from({ length: 95 }, (_, i) => 32 + i), ...Array.from({ length: 96 }, (_, i) => 160 + i),
  0x20ac, 0x201a, 0x192, 0x201e, 0x2026, 0x2020, 0x2021, 0x2c6, 0x2030, 0x160, 0x2039, 0x152, 0x17d, 0x2018, 0x2019, 0x201c, 0x201d,
  0x2022, 0x2013, 0x2014, 0x2dc, 0x2122, 0x161, 0x203a, 0x153, 0x17e, 0x178];

/* ───────── drawing ───────── */
const num = (v, d = 0) => { const n = parseFloat(v); return Number.isFinite(n) ? n : d; };
const isDataImg = s => /^data:image\/(png|jpe?g);base64,/i.test(s || '');
function b64(s) {
  const bin = atob(s.slice(s.indexOf(',') + 1));
  const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return u;
}
const K = 0.5522847498; // circle → 4 Béziers

export async function svgPagesToPdf(svgs, { fonts = {}, fontkit, title, onProgress, signal, decodeImage } = {}) {
  const doc = await PDFDocument.create();
  doc.registerFontkit(fontkit);
  if (title) doc.setTitle(title);
  doc.setProducer('filebox · rhwp layout');
  doc.setCreator('filebox');
  const fs = new FontSet(doc, fonts, fontkit);
  const images = new Map();
  const stats = { glyphs: 0, missing: 0, spaces: 0, skipped: {}, approx: {}, images: 0 };
  const count = (o, k) => { o[k] = (o[k] || 0) + 1; };

  for (const [pi, src] of svgs.entries()) {
    if (signal?.aborted) throw aborted();
    const root = parseSvg(src);
    const svg = root.kids.find(n => n.tag === 'svg');
    if (!svg) throw new Error(`쪽 ${pi + 1}: 그림 데이터가 없어요.`);
    const vb = (svg.a.viewBox || '').split(/[\s,]+/).map(Number);
    const W = vb.length === 4 ? vb[2] : num(svg.a.width, 793.7), H = vb.length === 4 ? vb[3] : num(svg.a.height, 1122.5);
    const page = doc.addPage([W * PX, H * PX]);
    const ops = [];
    const fontKeys = new Map();
    const fontKey = async k => {
      if (!fontKeys.has(k)) { const f = await fs.pdfFont(k); fontKeys.set(k, [f, page.node.newFontDictionary(f.name, f.ref)]); }
      return fontKeys.get(k);
    };
    // y-down px → y-up pt
    const base = [PX, 0, 0, -PX, 0, H * PX];
    const clips = new Map();
    collectClips(svg, clips);
    const paints = new Map();
    collectPaints(svg, paints);
    // fill/stroke value → colour; a gradient or pattern becomes one stand-in colour
    const paintColor = v => {
      const u = /^\s*url\(\s*#([^)\s]+)\s*\)/.exec(v || '');
      if (!u) return color(v);
      const p = paints.get(u[1]);
      if (p) count(stats.approx, p.kind);
      return p ? p.color : null;
    };
    const gstates = new Map();
    const gs = (ca, CA) => {
      const k = `${ca.toFixed(3)}/${CA.toFixed(3)}`;
      if (!gstates.has(k)) gstates.set(k, page.node.newExtGState('GS', doc.context.register(doc.context.obj({ Type: 'ExtGState', ca, CA }))));
      return setGraphicsState(gstates.get(k));
    };
    const P = (m, x, y) => apply(m, x, y);
    const pathOps = (m, pts, close) => {
      const [x0, y0] = P(m, ...pts[0]);
      ops.push(moveTo(x0, y0));
      for (const p of pts.slice(1)) { const [x, y] = P(m, ...p); ops.push(lineTo(x, y)); }
      if (close) ops.push(closePath());
    };
    const rectPath = (m, x, y, w, h) => pathOps(m, [[x, y], [x + w, y], [x + w, y + h], [x, y + h]], true);
    const roundRectPath = (m, x, y, w, h, rx, ry) => {
      const c = (a, b, cc, d, e, f) => { const [p1, q1] = P(m, a, b), [p2, q2] = P(m, cc, d), [p3, q3] = P(m, e, f); ops.push(appendBezierCurve(p1, q1, p2, q2, p3, q3)); };
      const L = (a, b) => ops.push(lineTo(...P(m, a, b)));
      ops.push(moveTo(...P(m, x + rx, y)));
      L(x + w - rx, y); c(x + w - rx + rx * K, y, x + w, y + ry - ry * K, x + w, y + ry);
      L(x + w, y + h - ry); c(x + w, y + h - ry + ry * K, x + w - rx + rx * K, y + h, x + w - rx, y + h);
      L(x + rx, y + h); c(x + rx - rx * K, y + h, x, y + h - ry + ry * K, x, y + h - ry);
      L(x, y + ry); c(x, y + ry - ry * K, x + rx - rx * K, y, x + rx, y);
      ops.push(closePath());
    };
    const ellipsePath = (m, cx, cy, rx, ry) => {
      const pts = [[cx + rx, cy], [cx + rx, cy + ry * K, cx + rx * K, cy + ry, cx, cy + ry], [cx - rx * K, cy + ry, cx - rx, cy + ry * K, cx - rx, cy],
        [cx - rx, cy - ry * K, cx - rx * K, cy - ry, cx, cy - ry], [cx + rx * K, cy - ry, cx + rx, cy - ry * K, cx + rx, cy]];
      const [sx, sy] = P(m, ...pts[0]);
      ops.push(moveTo(sx, sy));
      for (const q of pts.slice(1)) {
        const [a, b] = P(m, q[0], q[1]), [c, d] = P(m, q[2], q[3]), [e, f] = P(m, q[4], q[5]);
        ops.push(appendBezierCurve(a, b, c, d, e, f));
      }
      ops.push(closePath());
    };
    const style = (n, inh) => {
      const s = { ...inh };
      delete s.opacity; delete s.filter; delete s.mask; // not inherited: they apply to the element (group) itself
      for (const k of ['fill', 'stroke', 'stroke-width', 'fill-opacity', 'stroke-opacity', 'opacity', 'filter', 'mask', 'stroke-dasharray', 'stroke-linecap', 'font-family', 'font-size', 'font-weight', 'font-style', 'text-anchor', 'visibility', 'display'])
        if (n.a[k] != null) s[k] = n.a[k];
      if (n.a.style) for (const [, k, v] of n.a.style.matchAll(/([\w-]+)\s*:\s*([^;]+)/g)) s[k] = v.trim();
      return s;
    };
    // fill + stroke for a path already pushed (or not, when both are none)
    const paint = (s, m) => {
      const f = paintColor(s.fill === undefined ? '#000' : s.fill);
      const fa = num(s['fill-opacity'], 1) * num(s.opacity, 1), sa = num(s['stroke-opacity'], 1) * num(s.opacity, 1);
      const st = sa > 0 ? paintColor(s.stroke) : null;
      const sw = num(s['stroke-width'], 1) * Math.hypot(m[0], m[1]);
      const ff = fa > 0 ? f : null;
      let special = false;
      const see = fa < 1 || sa < 1;
      const go = s.gOpacity ?? 1; // a see-through group around it: its own state replaces the group's, so multiply
      if (see) ops.push(pushGraphicsState(), gs(Math.min(1, fa * go), Math.min(1, sa * go)));
      if (st && sw > 0) {
        ops.push(setStrokingRgbColor(...st), setLineWidth(sw));
        const cap = s['stroke-linecap'] === 'round' ? 1 : s['stroke-linecap'] === 'square' ? 2 : 0;
        const dash = (s['stroke-dasharray'] || '').split(/[\s,]+/).map(Number).filter(v => v > 0);
        if (cap) { ops.push(setLineCap(cap)); special = true; }
        if (dash.length) { ops.push(setDashPattern(dash.map(v => v * Math.hypot(m[0], m[1])), 0)); special = true; }
      }
      if (ff) ops.push(setFillingRgbColor(...ff));
      ops.push(ff && st && sw > 0 ? fillAndStroke() : ff ? fill() : st && sw > 0 ? stroke() : endPath());
      if (see) ops.push(popGraphicsState());
      else if (special) ops.push(setLineCap(0), setDashPattern([], 0));
    };

    async function walk(n, m, s) {
      for (const k of n.kids) {
        if (signal?.aborted) throw aborted();
        const st = style(k, s);
        if (st.display === 'none' || st.visibility === 'hidden') continue;
        const t = k.a.transform ? mul(m, parseTransform(k.a.transform)) : m;
        if (st.mask && st.mask !== 'none') count(stats.skipped, 'mask');
        if (st.filter && st.filter !== 'none' && !(k.tag === 'image' && grayFilter(st.filter))) count(stats.skipped, 'filter');
        switch (k.tag) {
          case 'defs': case 'clipPath': case 'title': case 'desc': case 'metadata': case 'style':
          case 'linearGradient': case 'radialGradient': case 'pattern': case 'mask': case 'filter': case 'symbol': break;
          case 'g': case 'a': {
            const c = k.a['clip-path'] && clips.get(/#([^)]+)/.exec(k.a['clip-path'])?.[1]);
            if (c) { ops.push(pushGraphicsState()); for (const r of c) rectPath(t, ...r); ops.push(clip(), endPath()); }
            else ops.push(pushGraphicsState());
            // group opacity (an approximation: each part is see-through on its own)
            const op = num(st.opacity, 1);
            if (op <= 0) { ops.push(popGraphicsState()); break; }
            if (op < 1) ops.push(gs(op, op));
            await walk(k, t, { ...st, opacity: undefined, gOpacity: op * (st.gOpacity ?? 1) });
            ops.push(popGraphicsState());
            break;
          }
          case 'svg': { // nested viewport (rhwp crops pictures this way)
            const x = num(k.a.x), y = num(k.a.y), w = num(k.a.width), h = num(k.a.height);
            const v = (k.a.viewBox || '').split(/[\s,]+/).map(Number);
            let inner = mul(t, [1, 0, 0, 1, x, y]);
            if (v.length === 4 && v[2] > 0 && v[3] > 0) inner = mul(inner, [w / v[2], 0, 0, h / v[3], -v[0] * w / v[2], -v[1] * h / v[3]]);
            ops.push(pushGraphicsState()); rectPath(mul(t, ID), x, y, w, h); ops.push(clip(), endPath());
            await walk(k, inner, st);
            ops.push(popGraphicsState());
            break;
          }
          case 'rect': {
            const w = num(k.a.width), h = num(k.a.height);
            if (w <= 0 || h <= 0) break;
            let rx = num(k.a.rx ?? k.a.ry, 0), ry = num(k.a.ry ?? k.a.rx, 0);
            rx = Math.min(rx, w / 2); ry = Math.min(ry, h / 2);
            if (rx > 0 && ry > 0) roundRectPath(t, num(k.a.x), num(k.a.y), w, h, rx, ry); else rectPath(t, num(k.a.x), num(k.a.y), w, h);
            paint(st, t);
            break;
          }
          case 'line': {
            const sc = color(st.stroke);
            if (!sc) break;
            pathOps(t, [[num(k.a.x1), num(k.a.y1)], [num(k.a.x2), num(k.a.y2)]], false);
            paint({ ...st, fill: 'none' }, t);
            break;
          }
          case 'circle': case 'ellipse': {
            const rx = num(k.a.r ?? k.a.rx), ry = num(k.a.r ?? k.a.ry);
            if (rx <= 0 || ry <= 0) break;
            ellipsePath(t, num(k.a.cx), num(k.a.cy), rx, ry); paint(st, t);
            break;
          }
          case 'polygon': case 'polyline': {
            const v = (k.a.points || '').trim().split(/[\s,]+/).map(Number);
            const pts = []; for (let i = 0; i + 1 < v.length; i += 2) pts.push([v[i], v[i + 1]]);
            if (pts.length < 2) break;
            pathOps(t, pts, k.tag === 'polygon'); paint(k.tag === 'polyline' ? { ...st, fill: st.fill ?? 'none' } : st, t);
            break;
          }
          case 'path': {
            if (!svgPath(ops, t, k.a.d || '')) break;
            paint(st, t);
            break;
          }
          case 'image': {
            const href = k.a.href || k.a['xlink:href'] || '';
            const w = num(k.a.width), h = num(k.a.height);
            if (w <= 0 || h <= 0) break;
            const x0 = num(k.a.x), y0 = num(k.a.y);
            // an SVG picture: draw its contents as vectors in the box (stretched, as preserveAspectRatio none)
            const svgSrc = svgDataText(href);
            if (svgSrc != null) {
              const inner = parseSvg(svgSrc).kids.find(n => n.tag === 'svg');
              if (!inner) { count(stats.skipped, 'image'); break; }
              collectClips(inner, clips); collectPaints(inner, paints);
              const v = (inner.a.viewBox || '').split(/[\s,]+/).map(Number);
              const iw = v.length === 4 ? v[2] : num(inner.a.width, w), ih = v.length === 4 ? v[3] : num(inner.a.height, h);
              let im = mul(t, [1, 0, 0, 1, x0, y0]);
              if (iw > 0 && ih > 0) im = mul(im, [w / iw, 0, 0, h / ih, -(v.length === 4 ? v[0] : 0) * w / iw, -(v.length === 4 ? v[1] : 0) * h / ih]);
              ops.push(pushGraphicsState()); rectPath(t, x0, y0, w, h); ops.push(clip(), endPath());
              await walk(inner, im, st);
              ops.push(popGraphicsState());
              stats.images++;
              break;
            }
            if (!/^data:image\//i.test(href)) { count(stats.skipped, 'image'); break; }
            const gray = grayFilter(st.filter);
            const ikey = (gray ? 'g:' : '') + href;
            let img = images.get(ikey);
            if (!img) {
              try {
                if (!gray && isDataImg(href)) img = /png/i.test(href.slice(0, 20)) ? await doc.embedPng(b64(href)) : await doc.embedJpg(b64(href));
                else {
                  // other formats (BMP, GIF, WebP…) and black-and-white pictures: the host decodes to PNG
                  const png = decodeImage ? await decodeImage(href, { gray }) : null;
                  if (!png) { count(stats.skipped, 'image'); break; }
                  img = await doc.embedPng(png);
                }
              } catch { count(stats.skipped, 'image'); break; }
              images.set(ikey, img); stats.images++;
            }
            const ia = num(st.opacity, 1);
            if (ia <= 0) break;
            const name = page.node.newXObject('Image', img.ref);
            // unit square → the box (image rows run downwards in SVG)
            const im = mul(t, [w, 0, 0, h, num(k.a.x), num(k.a.y)]);
            ops.push(pushGraphicsState(), ...(ia < 1 ? [gs(ia * (st.gOpacity ?? 1), ia * (st.gOpacity ?? 1))] : []), concatTransformationMatrix(...mul(im, [1, 0, 0, -1, 0, 1])), drawObject(name), popGraphicsState());
            break;
          }
          case 'text': await drawText(k, t, st); break;
          case 'use': count(stats.skipped, 'use'); break;
          default: count(stats.skipped, k.tag);
        }
      }
    }

    let lastEnd = null;
    async function drawText(k, m, st) {
      const str = k.text ?? k.kids.filter(c => c.tag === 'tspan').map(c => c.text || '').join('');
      if (!str) return;
      const ta = num(st['fill-opacity'], 1) * num(st.opacity, 1);
      if (ta <= 0) return; // hidden placeholder
      const size = num(st['font-size'], 16);
      const bold = /bold|[6-9]00/.test(st['font-weight'] || '');
      const fam = st['font-family'] || '';
      const eq = isEqFamily(fam);
      const kind = eq ? 'serif' : familyKind(fam);
      const latin = eq ? 'Times' : latinFamily(fam);
      const fc = paintColor(st.fill === undefined ? '#000' : st.fill);
      const sc = paintColor(st.stroke), sw = num(st['stroke-width'], 0);
      const fst = st['font-style'] || '';
      const sk = /oblique\s+(-?[\d.]+)deg/.exec(fst);
      const leanOf = italic => italic ? (sk ? Math.tan(+sk[1] * Math.PI / 180) : 0.2126) : 0;
      const styleItalic = !!sk || /italic|oblique/.test(fst);
      // split into runs that one font (and one lean) can draw
      const runs = [];
      for (let ch of str) {
        let italic = styleItalic;
        if (eq) { const e = EQ_PUA.get(ch.codePointAt(0)); if (e) { ch = e[0]; italic = italic || e[1]; } }
        let key = fs.keyFor(ch, kind, bold, latin, italic);
        if (!key) { // math letters (U+1D400…) and other compatibility forms: draw the plain letter, leaned if it was italic
          const plain = ch.normalize('NFKC');
          if (plain !== ch && [...plain].length === 1 && (key = fs.keyFor(plain, kind, bold, latin, italic))) {
            italic = italic || /ITALIC/.test(ch) || (ch.codePointAt(0) >= 0x1d434 && ch.codePointAt(0) <= 0x1d7cb && /\p{L}/u.test(plain));
            ch = plain;
          }
        }
        if (!key) {
          stats.missing++;
          const h = ch.codePointAt(0).toString(16); (stats.missingCodes ??= {})[h] = (stats.missingCodes[h] || 0) + 1;
          key = fs.order(kind, bold, null, false)[0]; if (!key) return;
        }
        // a built-in italic face leans by itself; anything else is leaned with the text matrix
        const lean = italic && !key.startsWith('std:') ? leanOf(true) : 0;
        const last = runs[runs.length - 1];
        if (last && last.key === key && last.lean === lean) last.s += ch; else runs.push({ key, s: ch, lean });
      }
      // natural width of the whole string (for textLength and text-anchor)
      let natural = 0;
      for (const r of runs) { const [f] = await fontKey(r.key); r.w = f.widthOfTextAtSize(r.s, size); natural += r.w; }
      const tl = num(k.a.textLength, 0);
      const sx = tl > 0 && natural > 0 && k.a.lengthAdjust === 'spacingAndGlyphs' ? tl / natural : 1;
      let x = num(k.a.x), y = num(k.a.y);
      const total = natural * sx;
      if (st['text-anchor'] === 'middle') x -= total / 2; else if (st['text-anchor'] === 'end') x -= total;
      if (!fc && !(sc && sw > 0)) return;
      if (ta < 1) ops.push(pushGraphicsState(), gs(ta * (st.gOpacity ?? 1), ta * (st.gOpacity ?? 1)));
      ops.push(beginText());
      // rhwp places glyphs but does not write spaces: put a real one in each word gap so copied text reads right
      const [ax, ay] = apply(m, x, y), [bx] = apply(m, x + total, y);
      const flat = Math.abs(m[1]) < 1e-6 && Math.abs(m[2]) < 1e-6;
      if (flat && lastEnd && Math.abs(lastEnd.y - ay) < size * 0.2 && ax - lastEnd.x > size * 0.18 && ax - lastEnd.x < size * 8) {
        const key = fs.keyFor(' ', kind, bold, latin, false);
        if (key) {
          const [f, fk] = await fontKey(key);
          ops.push(setFontAndSize(fk, size), setTextMatrix(m[0], 0, 0, -m[3], lastEnd.x, ay), showText(f.encodeText(' ')));
          stats.spaces++;
        }
      }
      lastEnd = flat ? { x: bx, y: ay } : null;
      const stroked = sc && sw > 0;
      if (stroked) ops.push(setTextRenderingMode(fc ? 2 : 1), setStrokingRgbColor(...sc), setLineWidth(sw));
      if (fc) ops.push(setFillingRgbColor(...fc));
      let cx = x;
      for (const r of runs) {
        const [f, key] = await fontKey(r.key);
        // the page matrix (y down) is already in place: flip the glyph back up, stretch, lean for italic
        const g = mul(m, [sx, 0, sx * r.lean, -1, cx, y]);
        ops.push(setFontAndSize(key, size), setTextMatrix(...g), showText(f.encodeText(r.s)));
        cx += r.w * sx;
        stats.glyphs += [...r.s].length;
      }
      ops.push(endText());
      if (stroked) ops.push(setTextRenderingMode(0));
      if (ta < 1) ops.push(popGraphicsState());
    }

    await walk(svg, ID, {});
    // everything was computed in px with y down: one matrix flips it into the page
    page.pushOperators(pushGraphicsState(), concatTransformationMatrix(...base));
    for (let i = 0; i < ops.length; i += 20000) page.pushOperators(...ops.slice(i, i + 20000));
    page.pushOperators(popGraphicsState());
    onProgress?.((pi + 1) / svgs.length);
  }
  const bytes = await doc.save({ useObjectStreams: true });
  return { bytes, pages: svgs.length, stats };
}

/** clipPath id → list of rects [x,y,w,h] (rhwp only clips with rectangles) */
function collectClips(n, out) {
  for (const k of n.kids) {
    if (k.tag === 'clipPath' && k.a.id) out.set(k.a.id, k.kids.filter(r => r.tag === 'rect').map(r => [num(r.a.x), num(r.a.y), num(r.a.width), num(r.a.height)]));
    else if (k.kids.length) collectClips(k, out);
  }
}

/** gradient / pattern id → { kind, color }: the average stop colour, or the pattern's own background */
function collectPaints(n, out) {
  const all = new Map();
  const visit = k => { for (const c of k.kids) { if (c.a.id) all.set(c.a.id, c); if (c.kids.length) visit(c); } };
  visit(n);
  const stopColor = st => {
    let v = st.a['stop-color'];
    if (st.a.style) { const m = /stop-color\s*:\s*([^;]+)/.exec(st.a.style); if (m) v = m[1]; }
    return color(v ?? '#000');
  };
  for (const [id, k] of all) {
    if (k.tag === 'linearGradient' || k.tag === 'radialGradient') {
      let g = k, hops = 0;
      while (!g.kids.some(c => c.tag === 'stop') && hops++ < 5) { const r = (g.a.href || g.a['xlink:href'] || '').replace(/^#/, ''); if (!all.has(r)) break; g = all.get(r); }
      const cols = g.kids.filter(c => c.tag === 'stop').map(stopColor).filter(Boolean);
      out.set(id, { kind: 'gradient', color: cols.length ? [0, 1, 2].map(i => cols.reduce((s, c) => s + c[i], 0) / cols.length) : null });
    } else if (k.tag === 'pattern') {
      const find = x => { for (const c of x.kids) { const f = c.a.fill && color(c.a.fill); if (f && c.tag !== 'text') return f; const d = find(c); if (d) return d; } return null; };
      out.set(id, { kind: 'pattern', color: find(k) });
    }
  }
}
const grayFilter = f => /url\(\s*#[^)]*(black.?white|gray|grey|mono)/i.test(f || '');
/** the SVG text of a data:image/svg+xml URL (base64 or percent-encoded), or null */
function svgDataText(href) {
  const m = /^data:image\/svg\+xml(;[^,]*)?,/i.exec(href || '');
  if (!m) return null;
  const body = href.slice(m[0].length);
  try {
    if (/;base64/i.test(m[1] || '')) { const bin = atob(body); return new TextDecoder().decode(Uint8Array.from(bin, c => c.charCodeAt(0))); }
    return decodeURIComponent(body);
  } catch { return null; }
}

/** SVG path data → PDF path ops (M L H V C S Q T Z, absolute and relative; arcs as straight lines). */
export function svgPath(ops, m, d) {
  const tok = d.match(/[a-zA-Z]|-?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/g) || [];
  let i = 0, cmd = '', x = 0, y = 0, sx = 0, sy = 0, px = 0, py = 0, any = false;
  const n = () => +tok[i++];
  const P = (a, b) => apply(m, a, b);
  const mv = (a, b) => { ops.push(moveTo(...P(a, b))); any = true; };
  const ln = (a, b) => ops.push(lineTo(...P(a, b)));
  const cb = (a, b, c, d2, e, f) => ops.push(appendBezierCurve(...P(a, b), ...P(c, d2), ...P(e, f)));
  while (i < tok.length) {
    if (/[a-zA-Z]/.test(tok[i])) cmd = tok[i++];
    const rel = cmd === cmd.toLowerCase(), C = cmd.toUpperCase();
    const ox = rel ? x : 0, oy = rel ? y : 0;
    if (C === 'Z') { ops.push(closePath()); x = sx; y = sy; if (i < tok.length && !/[a-zA-Z]/.test(tok[i])) i++; continue; }
    if (i >= tok.length || /[a-zA-Z]/.test(tok[i])) { if (C !== 'Z') i++; continue; }
    if (C === 'M') { x = ox + n(); y = oy + n(); sx = x; sy = y; mv(x, y); cmd = rel ? 'l' : 'L'; }
    else if (C === 'L') { x = ox + n(); y = oy + n(); ln(x, y); }
    else if (C === 'H') { x = ox + n(); ln(x, y); }
    else if (C === 'V') { y = oy + n(); ln(x, y); }
    else if (C === 'C') { const a = ox + n(), b = oy + n(), c = ox + n(), e = oy + n(); x = ox + n(); y = oy + n(); cb(a, b, c, e, x, y); px = c; py = e; continue; }
    else if (C === 'S') { const a = 2 * x - px, b = 2 * y - py, c = ox + n(), e = oy + n(); x = ox + n(); y = oy + n(); cb(a, b, c, e, x, y); px = c; py = e; continue; }
    else if (C === 'Q') { const qx = ox + n(), qy = oy + n(), nx = ox + n(), ny = oy + n(); cb(x + 2 / 3 * (qx - x), y + 2 / 3 * (qy - y), nx + 2 / 3 * (qx - nx), ny + 2 / 3 * (qy - ny), nx, ny); x = nx; y = ny; px = qx; py = qy; continue; }
    else if (C === 'T') { const qx = 2 * x - px, qy = 2 * y - py, nx = ox + n(), ny = oy + n(); cb(x + 2 / 3 * (qx - x), y + 2 / 3 * (qy - y), nx + 2 / 3 * (qx - nx), ny + 2 / 3 * (qy - ny), nx, ny); x = nx; y = ny; px = qx; py = qy; continue; }
    else if (C === 'A') {
      const rx = Math.abs(n()), ry = Math.abs(n()), rot = n(), large = n(), sweep = n(), nx = ox + n(), ny = oy + n();
      for (const c of arcToBeziers(x, y, rx, ry, rot, large, sweep, nx, ny)) cb(...c);
      x = nx; y = ny;
    }
    else i++;
    px = x; py = y;
  }
  return any;
}

/** An SVG elliptical arc → cubic Béziers (endpoint → centre form, SVG spec F.6.5), each ≤ 90°. */
export function arcToBeziers(x1, y1, rx, ry, rotDeg, large, sweep, x2, y2) {
  if (!Number.isFinite(x2 + y2)) return [];
  if (rx === 0 || ry === 0 || (x1 === x2 && y1 === y2)) return x1 === x2 && y1 === y2 ? [] : [[x1, y1, x2, y2, x2, y2]];
  const phi = rotDeg * Math.PI / 180, cp = Math.cos(phi), sp = Math.sin(phi);
  const dx = (x1 - x2) / 2, dy = (y1 - y2) / 2;
  const x1p = cp * dx + sp * dy, y1p = -sp * dx + cp * dy;
  const lam = x1p * x1p / (rx * rx) + y1p * y1p / (ry * ry);
  if (lam > 1) { rx *= Math.sqrt(lam); ry *= Math.sqrt(lam); }
  const num2 = rx * rx * ry * ry - rx * rx * y1p * y1p - ry * ry * x1p * x1p;
  const den = rx * rx * y1p * y1p + ry * ry * x1p * x1p;
  let co = Math.sqrt(Math.max(0, num2 / den));
  if (!!+large === !!+sweep) co = -co;
  const cxp = co * rx * y1p / ry, cyp = -co * ry * x1p / rx;
  const cx = cp * cxp - sp * cyp + (x1 + x2) / 2, cy = sp * cxp + cp * cyp + (y1 + y2) / 2;
  const ang = (ux, uy, vx, vy) => { const a = Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy); return a; };
  const t1 = ang(1, 0, (x1p - cxp) / rx, (y1p - cyp) / ry);
  let dt = ang((x1p - cxp) / rx, (y1p - cyp) / ry, (-x1p - cxp) / rx, (-y1p - cyp) / ry);
  if (!+sweep && dt > 0) dt -= 2 * Math.PI; else if (+sweep && dt < 0) dt += 2 * Math.PI;
  const segs = Math.max(1, Math.ceil(Math.abs(dt) / (Math.PI / 2)));
  const d = dt / segs, k = 4 / 3 * Math.tan(d / 4);
  const pt = (t) => [cx + rx * Math.cos(t) * cp - ry * Math.sin(t) * sp, cy + rx * Math.cos(t) * sp + ry * Math.sin(t) * cp];
  const der = (t) => [-rx * Math.sin(t) * cp - ry * Math.cos(t) * sp, -rx * Math.sin(t) * sp + ry * Math.cos(t) * cp];
  const out = [];
  for (let i = 0; i < segs; i++) {
    const a = t1 + i * d, b = a + d;
    const [ax, ay] = pt(a), [bx, by] = pt(b), [dax, day] = der(a), [dbx, dby] = der(b);
    out.push([ax + k * dax, ay + k * day, bx - k * dbx, by - k * dby, bx, by]);
  }
  const last = out[out.length - 1]; last[4] = x2; last[5] = y2;
  return out;
}
