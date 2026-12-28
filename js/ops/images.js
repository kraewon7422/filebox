// Image tools: batch convert/resize/rename (incl. HEIC), remove hidden photo info (GPS…),
// fit under a size, and phone photo of paper → clean scan PDF.
import { defineOp, defineAnnotator, all, isExt, checkCancel } from './registry.js';
import { metaInfo, stripMeta, describeMeta, LOSSLESS_EXTS } from '../core/imgmeta.js';
import { detectQuad, defaultQuad, warp, enhance, outputSize } from '../core/scan.js';
import { imagesToPdf } from '../core/pdfops.js';
import { splitName, humanSize } from '../core/bytes.js';
import { h, toast } from '../ui.js';
import { t } from '../i18n.js';

const IMG = ['jpg', 'png', 'webp', 'gif', 'bmp', 'avif', 'heic', 'ico'];
const isImg = it => IMG.includes(it.det?.ext);
const stem = it => splitName(it.name).stem;
const lib = () => import('../lib/images.js');
const MIME = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };

/** "{name}_{n}" → name for the i-th file (n padded to the count's width). */
export function renameWith(pattern, it, i, total, ext) {
  const w = Math.max(2, String(total).length);
  const base = (pattern || '{name}').replaceAll('{name}', stem(it)).replaceAll('{n}', String(i + 1).padStart(w, '0'))
    .replace(/[\\/:*?"<>|]/g, '_').trim() || stem(it);
  return `${base}.${ext}`;
}

defineOp({
  id: 'img-convert', group: '이미지', icon: 'convert', title: '이미지 변환',
  desc: '형식, 크기, 이름 일괄 변경. HEIC 지원',
  accepts: items => all(items, isImg),
  suggest: items => items.some(it => it.det.ext === 'heic'),
  params: [
    { key: 'format', label: '저장 형식', type: 'select', default: 'jpg', options: [['jpg', 'JPG'], ['png', 'PNG'], ['webp', 'WebP'], ['keep', '원래 형식 (HEIC 등은 JPG)']] },
    { key: 'maxSide', label: '긴 변 최대 (px, 0 = 그대로)', type: 'number', default: 0, min: 0, max: 20000, step: 100 },
    { key: 'quality', label: '화질 (%)', type: 'number', default: 88, min: 10, max: 100, step: 1, help: 'JPG, WebP에만 적용' },
    { key: 'rename', label: '이름 규칙', type: 'text', default: '{name}', help: '{name} = 원래 이름, {n} = 번호. 예: 여행_{n} → 여행_01.jpg' },
  ],
  async run(items, p, ctx) {
    const I = await lib();
    // the browser decodes and encodes on its own threads: keep a few pictures in flight (order and names unchanged)
    const done = new Array(items.length);
    let next = 0, finished = 0, failure = null;
    const lanes = Math.max(1, Math.min(4, items.length, Math.floor((navigator.hardwareConcurrency || 4) / 2)));
    // the first error or 멈추기 stops every lane; all lanes settle before it is thrown (no progress after the end)
    const lane = async () => {
      while (next < items.length && !failure) {
        const i = next++, it = items[i];
        try {
          checkCancel(ctx.signal);
          const ext = p.format === 'keep' ? (MIME[it.det.ext] ? it.det.ext : 'jpg') : p.format;
          const c = I.resizeCanvas(await I.decodeImage(it.blob, it.det.ext), p.maxSide);
          checkCancel(ctx.signal);
          const bytes = await I.encodeCanvas(c, ext, p.quality / 100);
          done[i] = { ext, bytes, w: c.width, h: c.height };
          c.width = c.height = 0; // free the pixels now, not at the end of the batch
        } catch (e) { failure ||= e; return; }
        if (failure) return;
        finished++;
        ctx.progress(finished / items.length, `${it.name} (${finished}/${items.length})`);
      }
    };
    await Promise.all(Array.from({ length: lanes }, lane));
    if (failure) throw failure;
    checkCancel(ctx.signal);
    const out = [];
    const used = new Set();
    for (const [i, it] of items.entries()) {
      const { ext, bytes, w, h } = done[i];
      let name = renameWith(p.rename, it, i, items.length, ext);
      for (let k = 2; used.has(name.toLowerCase()); k++) name = renameWith(`${p.rename || '{name}'}(${k})`, it, i, items.length, ext);
      used.add(name.toLowerCase());
      out.push({ name, blob: new Blob([bytes], { type: MIME[ext] }), note: `${w}×${h} · ${humanSize(it.blob.size)} → ${humanSize(bytes.length)}` });
    }
    return out;
  },
});

defineOp({
  id: 'img-strip', group: '개인정보', icon: 'eraser', title: '사진 정보 지우기',
  desc: 'GPS 위치, 기기, 촬영 시각 삭제. 화질 손실 없음',
  accepts: items => all(items, isImg),
  suggest: items => items.some(it => it.meta?.gps),
  async run(items, p, ctx) {
    const out = [];
    for (const [i, it] of items.entries()) {
      checkCancel(ctx.signal);
      ctx.progress(i / items.length, it.name);
      const ext = it.det.ext;
      if (LOSSLESS_EXTS.includes(ext)) {
        const b = new Uint8Array(await it.blob.arrayBuffer());
        const before = metaInfo(b, ext);
        const s = stripMeta(b, ext);
        out.push({ name: `${stem(it)}_정보지움.${ext}`, blob: new Blob([s], { type: MIME[ext] }), note: before?.found.length ? `지움: ${describeMeta(before)}` : '숨은 정보 없음' });
      } else {
        // HEIC, GIF, BMP… → redraw as JPG/PNG (drawing keeps pixels only)
        const I = await lib();
        const to = ext === 'gif' || ext === 'bmp' || ext === 'ico' ? 'png' : 'jpg';
        const bytes = await I.encodeCanvas(await I.decodeImage(it.blob, ext), to, 0.92);
        out.push({ name: `${stem(it)}_정보지움.${to}`, blob: new Blob([bytes], { type: MIME[to] }), note: `${ext.toUpperCase()}는 ${to.toUpperCase()}로 다시 그려서 지움` });
      }
    }
    return out;
  },
});

/* ── v11: screenshots of one scrolled screen → one tall image ── */
// browsers refuse taller canvases, and iOS Safari draws nothing past about 16.7 million pixels: a longer result is
// cut into parts
const maxRows = w => Math.max(1000, Math.min(30000, Math.floor(16e6 / w)));

defineOp({
  id: 'img-stitch', group: '이미지', icon: 'stitch', title: '스크린샷 이어 붙이기',
  desc: '스크롤하며 찍은 화면을 한 장으로',
  accepts: items => items.length >= 2 && all(items, isImg),
  params: [
    { key: 'order', label: '순서', type: 'select', default: 'name', options: [['name', '파일 이름 순 (찍은 시간 순)'], ['list', '목록 순']], help: '위에서 아래로 이 순서대로 붙여요' },
    { key: 'format', label: '저장 형식', type: 'select', default: 'png', options: [['png', 'PNG (선명함)'], ['jpg', 'JPG (작은 용량)']] },
  ],
  async run(items, p, ctx) {
    if (p.order !== 'list') items = [...items].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    const L = await lib(), S = await import('../core/stitch.js');
    const canvases = [];
    for (const [i, it] of items.entries()) {
      checkCancel(ctx.signal);
      ctx.progress(i / items.length * 0.5, t('{0} 여는 중', { 0: it.name }));
      let c = await L.decodeImage(it.blob, it.det.ext);
      if (canvases.length && c.width !== canvases[0].width) { // a different width: scale to the first shot's
        const k = canvases[0].width / c.width, d = document.createElement('canvas');
        d.width = canvases[0].width; d.height = Math.max(1, Math.round(c.height * k));
        d.getContext('2d').drawImage(c, 0, 0, d.width, d.height);
        c.width = c.height = 0; // free the unscaled copy now
        c = d;
      }
      canvases.push(c);
    }
    const profiles = canvases.map(c => S.rowProfiles(L.canvasToImageData(c)));
    const found = [];
    for (let i = 1; i < profiles.length; i++) { // one join at a time: progress, Stop, and a breath for the page
      checkCancel(ctx.signal);
      ctx.progress(0.5 + 0.1 * (i - 1) / (profiles.length - 1), t('겹치는 곳 찾는 중'));
      await new Promise(r => setTimeout(r, 0));
      found.push(S.findJoin(profiles[i - 1], profiles[i]));
    }
    let order = canvases.map((_, i) => i);
    const misses = list => list.filter(j => j.d == null).length;
    if (misses(found)) { // shot while scrolling up? try the other way round and keep the order that joins more
      const back = [];
      for (let i = profiles.length - 1; i > 0; i--) { checkCancel(ctx.signal); await new Promise(r => setTimeout(r, 0)); back.push(S.findJoin(profiles[i], profiles[i - 1])); }
      if (misses(back) < misses(found)) {
        order = order.reverse();
        found.splice(0, found.length, ...back);
        ctx.log(t('아래에서 위로 찍은 순서라 거꾸로 붙였어요.'));
      }
    }
    const shotsInOrder = order.map(i => canvases[i]);
    const { pieces, joins } = S.planFromJoins(order.map(i => profiles[i]), found);
    joins.forEach((j, i) => {
      if (j.d == null) ctx.log(t('{0}번과 {1}번 사이에 겹치는 곳이 없어 그대로 이어 붙였어요.', { 0: i + 1, 1: i + 2 }), 'warn');
    });
    // draw, cutting into parts under the canvas height limit
    const parts = [[]];
    let hNow = 0;
    for (const pc of pieces) {
      const ph = pc.y1 - pc.y0;
      if (hNow + ph > maxRows(canvases[0].width) && parts[parts.length - 1].length) { parts.push([]); hNow = 0; }
      parts[parts.length - 1].push(pc);
      hNow += ph;
    }
    const W = canvases[0].width, out = [];
    const base = splitName(items[0].name).stem;
    for (const [k, part] of parts.entries()) {
      checkCancel(ctx.signal);
      const c = document.createElement('canvas');
      c.width = W; c.height = part.reduce((s, pc) => s + pc.y1 - pc.y0, 0);
      const g = c.getContext('2d');
      let y = 0;
      for (const pc of part) {
        g.drawImage(shotsInOrder[pc.img], 0, pc.y0, W, pc.y1 - pc.y0, 0, y, W, pc.y1 - pc.y0);
        for (const q of pc.patches || []) { // a floating button covered with the content from the next shot
          const x0 = Math.floor(q.b0 * W / S.BINS), x1 = Math.ceil((q.b1 + 1) * W / S.BINS), hh = q.y1 - q.y0;
          g.drawImage(shotsInOrder[q.img], x0, q.sy, x1 - x0, hh, x0, y + q.y0 - pc.y0, x1 - x0, hh);
        }
        y += pc.y1 - pc.y0;
      }
      const blob = new Blob([await L.encodeCanvas(c, p.format, 0.92)], { type: L.MIME[p.format] });
      const name = `${base}_${t('이어붙임')}${parts.length > 1 ? `_${k + 1}` : ''}.${p.format}`;
      out.push({ name, blob, note: `${W}×${c.height} · ${humanSize(blob.size)}` });
      c.width = c.height = 0; // free each part as soon as it is encoded
      ctx.progress(0.6 + 0.4 * (k + 1) / parts.length);
    }
    for (const c of canvases) c.width = c.height = 0;
    return out;
  },
});

/* ── v11: remove the background (AI model in the browser, nothing uploaded) ── */
defineOp({
  id: 'img-bg-remove', group: '이미지', icon: 'eraser', title: '배경 지우기',
  desc: '사람이나 물건만 남기고 배경을 투명하게',
  accepts: items => items.length >= 1 && all(items, isImg),
  params: [
    { key: 'subject', label: '남길 것', type: 'select', default: 'person', options: [['person', '사람 (인물 사진, 증명사진)'], ['object', '물건, 동물, 그 밖의 것']],
      help: '처음 한 번 모델을 받아요 (사람 88 MB, 물건 72 MB)' },
    { key: 'output', label: '결과', type: 'select', default: 'png', options: [['png', '투명 배경 PNG'], ['white', '흰 배경 JPG'], ['mask', '흑백 마스크 PNG']] },
  ],
  async run(items, p, ctx) {
    const L = await lib(), B = await import('../lib/bgremove.js');
    const stop = () => B.abort();
    ctx.signal?.addEventListener('abort', stop, { once: true });
    // phones get a smaller working size (several full-size copies are held while compositing)
    const phone = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
    const maxSide = phone ? 4000 : 8000;
    const out = [];
    try {
      for (const [i, it] of items.entries()) {
        checkCancel(ctx.signal);
        const part = f => ctx.progress((i + f) / items.length, t('{0} 배경 지우는 중', { 0: it.name }));
        part(0);
        const c = await L.decodeImage(it.blob, it.det.ext, { maxSide });
        const W = c.width, H = c.height;
        const bmp = await createImageBitmap(c);
        checkCancel(ctx.signal); // Stop pressed while the picture was opening: do not start the model
        const { mask, ep } = await B.maskOf(p.subject, bmp, f => (f < 1
          ? ctx.progress((i + f * 0.6) / items.length, t('모델 받는 중 {0}%', { 0: Math.round(f * 100) }))
          : part(0.6)));
        checkCancel(ctx.signal);
        part(0.8);
        // the 1024×1024 mask, stretched back to the picture's size (smooth edges)
        const m = document.createElement('canvas');
        m.width = m.height = B.MASK_SIZE;
        const mi = new ImageData(B.MASK_SIZE, B.MASK_SIZE);
        for (let k = 0; k < mask.length; k++) { mi.data[k * 4] = mi.data[k * 4 + 1] = mi.data[k * 4 + 2] = mask[k]; mi.data[k * 4 + 3] = 255; }
        m.getContext('2d').putImageData(mi, 0, 0);
        const big = document.createElement('canvas');
        big.width = W; big.height = H;
        const bg = big.getContext('2d');
        bg.imageSmoothingQuality = 'high';
        bg.drawImage(m, 0, 0, W, H);
        const alpha = bg.getImageData(0, 0, W, H).data;
        m.width = m.height = 0;
        const g = c.getContext('2d'), px = g.getImageData(0, 0, W, H), d = px.data;
        for (let k = 0; k < d.length; k += 4) {
          const a = alpha[k];
          if (p.output === 'mask') { d[k] = d[k + 1] = d[k + 2] = a; d[k + 3] = 255; }
          else if (p.output === 'white') { const f = (a / 255) * (d[k + 3] / 255); /* a see-through source pixel is not black */ d[k] = d[k] * f + 255 * (1 - f); d[k + 1] = d[k + 1] * f + 255 * (1 - f); d[k + 2] = d[k + 2] * f + 255 * (1 - f); d[k + 3] = 255; }
          else d[k + 3] = Math.min(d[k + 3], a);
        }
        g.putImageData(px, 0, 0);
        big.width = big.height = 0;
        const ext = p.output === 'white' ? 'jpg' : 'png';
        const blob = new Blob([await L.encodeCanvas(c, ext, 0.92)], { type: L.MIME[ext] });
        c.width = c.height = 0;
        const tag = p.output === 'mask' ? t('마스크') : t('배경제거');
        out.push({ name: `${stem(it)}_${tag}.${ext}`, blob, note: `${W}×${H} · ${ep === 'webgpu' ? 'GPU' : 'CPU'} · ${humanSize(blob.size)}` });
      }
    } finally {
      ctx.signal?.removeEventListener('abort', stop);
    }
    return out;
  },
});

defineOp({
  id: 'img-fit', group: '이미지', icon: 'shrink', title: '이미지 용량 줄이기',
  desc: '정한 KB 이하로, 화질은 최대한 유지',
  accepts: items => all(items, isImg),
  params: [
    { key: 'targetKB', label: '목표 용량 (KB)', type: 'number', default: 500, min: 10, max: 100000, step: 10 },
    { key: 'format', label: '형식', type: 'select', default: 'jpg', options: [['jpg', 'JPG'], ['webp', 'WebP (더 작음)']] },
  ],
  async run(items, p, ctx) {
    const I = await lib();
    const target = Math.round(p.targetKB * 1024);
    const out = [];
    for (const [i, it] of items.entries()) {
      checkCancel(ctx.signal);
      ctx.progress(i / items.length, it.name);
      const r = await I.fitToSize(await I.decodeImage(it.blob, it.det.ext), p.format, target);
      out.push({ name: `${stem(it)}_${p.targetKB}KB.${r.ext}`, blob: new Blob([r.bytes], { type: MIME[r.ext] }),
        note: `${humanSize(r.bytes.length)} · 화질 ${Math.round(r.quality * 100)}%${r.scale < 1 ? ` · ${r.width}×${r.height}로 줄임` : ''}` });
    }
    return out;
  },
});

/* ───────── photo → scan ───────── */
const MODE = { key: 'mode', label: '색', type: 'select', default: 'gray', options: [['color', '컬러 (배경만 하얗게)'], ['gray', '회색조'], ['bw', '흑백 (글씨 문서)']] };
const OUT = { key: 'output', label: '결과', type: 'select', default: 'pdf', options: [['pdf', 'PDF 한 개로'], ['jpg', '사진(JPG)으로']] };

async function scanOne(I, it, quad, mode, maxSide = 2480) {
  const c = await I.decodeImage(it.blob, it.det.ext, { maxSide: 4000 });
  const img = I.canvasToImageData(c);
  const auto = quad ? null : detectQuad(img);
  const q = quad || auto || defaultQuad(img);
  const flat = enhance(warp(img, q, outputSize(q, maxSide)), mode);
  return { canvas: I.imageDataToCanvas(flat), found: !!(quad || auto) };
}

async function scanOutputs(I, items, quads, p, ctx) {
  const pages = [];
  for (const [i, it] of items.entries()) {
    checkCancel(ctx.signal);
    ctx.progress(i / items.length, `${it.name} 펴는 중…`);
    const r = await scanOne(I, it, quads?.[i], p.mode);
    if (!r.found) ctx.log(`${it.name}: 종이 모서리를 못 찾아 사진 전체를 썼어요. "직접 고르기"로 모서리를 잡아 주세요.`, 'warn');
    pages.push({ it, canvas: r.canvas });
    await new Promise(res => setTimeout(res)); // let the progress bar paint
  }
  if (p.output === 'jpg') {
    return Promise.all(pages.map(async ({ it, canvas }) => ({ name: `${stem(it)}_스캔.jpg`, blob: new Blob([await I.encodeCanvas(canvas, 'jpg', 0.88)], { type: 'image/jpeg' }) })));
  }
  const A4W = 595.28;
  const imgs = [];
  for (const { canvas } of pages) {
    // bw pages compress best as PNG; photos as JPG. Page = A4 width, height follows the sheet.
    const type = p.mode === 'bw' ? 'png' : 'jpg';
    imgs.push({ image: await I.encodeCanvas(canvas, type, 0.85), type, size: [A4W, A4W * canvas.height / canvas.width] });
  }
  const bytes = await imagesToPdf(imgs, { title: '스캔' });
  return [{ name: `${stem(items[0])}_스캔.pdf`, blob: new Blob([bytes], { type: 'application/pdf' }), note: `${imgs.length}쪽` }];
}

defineOp({
  id: 'photo-scan', group: '이미지', icon: 'scan', title: '문서 스캔',
  desc: '찍은 종이 사진을 반듯한 스캔 PDF로',
  accepts: items => all(items, it => isImg(it) && it.det.ext !== 'gif' && it.det.ext !== 'ico'),
  params: [MODE, OUT],
  async run(items, p, ctx) { return scanOutputs(await lib(), items, null, p, ctx); },
  view: scanView,
});

async function scanView(items, ctx) {
  items = items.filter(it => isImg(it));
  const I = await lib();
  const { body, close, alive } = ctx.sheet('문서 스캔', items.length === 1 ? items[0].name : t('사진 {0}장', { 0: items.length }));
  body.append(h('p.hint', '종이를 찾는 중…'));
  const PREV = 1200; // preview works on a small copy: fast, and decoded only once per photo
  const shots = [];
  try {
    for (const it of items) {
      const c = await I.decodeImage(it.blob, it.det.ext, { maxSide: 4000 });
      if (!alive()) return;
      const img = I.canvasToImageData(c);
      const auto = detectQuad(img);
      const small = I.canvasToImageData(I.resizeCanvas(c, PREV));
      shots.push({ it, w: c.width, h: c.height, quad: auto || defaultQuad(img), auto: !!auto, url: c.toDataURL('image/jpeg', 0.8), small });
      c.width = c.height = 0;
    }
  } catch (e) { if (alive()) body.replaceChildren(h('p.flag.danger', e.message)); return; }
  if (!alive()) return;
  let cur = 0;
  const mode = h('select', { 'aria-label': '색' }, MODE.options.map(([v, l]) => h('option', { value: v, selected: v === MODE.default }, l)));
  const output = h('select', { 'aria-label': '결과' }, OUT.options.map(([v, l]) => h('option', { value: v }, l)));
  const stage = h('div.scanstage');
  const prev = h('div.scanprev');
  const nav = h('div.abar');
  const status = h('p.hint');
  const save = h('button.btn.primary', { type: 'button', onclick: done }, '저장');
  body.replaceChildren(
    status,
    h('div.scangrid', h('div', h('h3', '모서리 맞추기'), stage, nav), h('div', h('h3', '미리보기'), prev)),
    h('div.abar', h('label.lbl', '색 ', mode), h('label.lbl', '결과 ', output)),
    h('div.row-end.afoot', h('button.btn', { type: 'button', onclick: close }, '닫기'), save));

  // debounced: holding an arrow key must not start dozens of renders
  let timer = 0;
  const preview = () => { clearTimeout(timer); timer = setTimeout(renderPreview, 120); };
  function renderPreview() {
    if (!alive()) return;
    const s = shots[cur];
    const k = s.small.width / s.w;
    try {
      const q = s.quad.map(([x, y]) => [x * k, y * k]);
      const flat = enhance(warp(s.small, q, outputSize(q, 900)), mode.value);
      const c = I.imageDataToCanvas(flat);
      c.setAttribute('aria-label', t('스캔 미리보기'));
      prev.replaceChildren(c);
    } catch (e) {
      prev.replaceChildren(h('p.flag.warn', e.message || '이 모서리로는 펼 수 없어요. 점을 다시 잡아 주세요.'));
    }
  }
  function draw() {
    const s = shots[cur];
    status.textContent = t(s.auto ? '종이를 찾았어요. 모서리 점을 끌어서 다듬을 수 있어요.' : '종이를 못 찾았어요. 네 모서리 점을 종이 끝에 맞춰 끌어 주세요.');
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', `0 0 ${s.w} ${s.h}`);
    svg.setAttribute('class', 'scansvg');
    const poly = document.createElementNS(NS, 'polygon');
    poly.setAttribute('class', 'scanpoly');
    svg.append(poly);
    const r = Math.max(s.w, s.h) / 45;
    const handles = s.quad.map((_, i) => {
      const c = document.createElementNS(NS, 'circle');
      c.setAttribute('r', r); c.setAttribute('class', 'scanpt');
      c.setAttribute('tabindex', '0'); c.setAttribute('role', 'slider');
      c.setAttribute('aria-label', t(['왼쪽 위', '오른쪽 위', '오른쪽 아래', '왼쪽 아래'][i]) + t(' 모서리 (방향키로 옮기기)'));
      c.addEventListener('keydown', e => {
        const d = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
        if (!d) return;
        e.preventDefault();
        const k = e.shiftKey ? s.w / 20 : s.w / 200;
        const [x, y] = s.quad[i]; // always the current point (it may have been dragged)
        s.quad[i] = [Math.max(0, Math.min(s.w, x + d[0] * k)), Math.max(0, Math.min(s.h, y + d[1] * k))];
        sync(); preview();
      });
      svg.append(c);
      return c;
    });
    const sync = () => {
      poly.setAttribute('points', s.quad.map(q => q.join(',')).join(' '));
      handles.forEach((c, i) => { c.setAttribute('cx', s.quad[i][0]); c.setAttribute('cy', s.quad[i][1]); });
    };
    sync();
    let drag = -1;
    // screen → photo pixels through the SVG's own transform (handles the letterbox bars)
    const toImg = e => {
      const p = new DOMPoint(e.clientX, e.clientY).matrixTransform(svg.getScreenCTM().inverse());
      return [Math.max(0, Math.min(s.w, p.x)), Math.max(0, Math.min(s.h, p.y))];
    };
    svg.addEventListener('pointerdown', e => {
      const p = toImg(e);
      let best = -1, bd = Infinity;
      s.quad.forEach((q, i) => { const d = Math.hypot(q[0] - p[0], q[1] - p[1]); if (d < bd) { bd = d; best = i; } });
      if (bd > Math.max(s.w, s.h) / 6) return;
      drag = best; svg.setPointerCapture(e.pointerId); e.preventDefault();
    });
    svg.addEventListener('pointermove', e => { if (drag < 0) return; s.quad[drag] = toImg(e); sync(); preview(); });
    const up = () => { if (drag >= 0) { drag = -1; preview(); } };
    svg.addEventListener('pointerup', up); svg.addEventListener('pointercancel', up);
    const img = h('img', { src: s.url, alt: `${s.it.name} 원본` });
    stage.replaceChildren(h('div.scanwrap', img, svg));
    nav.replaceChildren(...(shots.length > 1 ? [
      h('button.btn.small', { type: 'button', disabled: cur === 0, onclick: () => { cur--; draw(); } }, '← 이전 사진'),
      h('span.count', `${cur + 1} / ${shots.length}`),
      h('button.btn.small', { type: 'button', disabled: cur === shots.length - 1, onclick: () => { cur++; draw(); } }, '다음 사진 →'),
    ] : []), h('button.btn.small', { type: 'button', onclick: () => { s.quad = defaultQuad({ width: s.w, height: s.h }, 0); draw(); } }, '사진 전체'));
    renderPreview();
  }
  mode.onchange = preview;
  draw();

  let saving = false;
  async function done() {
    if (saving) return;
    saving = true; save.disabled = true;
    try {
      const outs = await scanOutputs(I, shots.map(s => s.it), shots.map(s => s.quad), { mode: mode.value, output: output.value }, ctx);
      await ctx.add(outs, items.length === 1 ? items[0].name : t('사진 {0}장', { 0: items.length }));
      toast('스캔본이 작업대에 올라갔어요.');
      close();
    } catch (e) { toast(e.message, 'err'); }
    finally { saving = false; save.disabled = false; document.getElementById('progress').hidden = true; }
  }
}

/* Tray flag: warn when a photo carries its location. */
defineAnnotator(async it => {
  if (!LOSSLESS_EXTS.includes(it.det?.ext) || it.blob.size > 80e6) return;
  // metadata lives at the start of JPEG; PNG/WebP chunks can be anywhere but files are small
  const head = it.det.ext === 'jpg' ? it.blob.slice(0, 256 * 1024) : it.blob;
  let info = null;
  try { info = metaInfo(new Uint8Array(await head.arrayBuffer()), it.det.ext); } catch { return; }
  if (!info?.found.length) return;
  const gps = !!info.exif?.gps;
  it.meta = { ...it.meta, gps, photoMeta: describeMeta(info) };
  it.flags = [...(it.flags || []), gps ? ['warn', 'GPS 위치 포함'] : ['info', '숨은 정보 포함']];
});

export const _test = { renameWith };
