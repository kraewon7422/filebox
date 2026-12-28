// PDF tools: merge, split, organise pages, fit to a size, page numbers, watermark, lock/unlock, repair,
// grayscale, signature, PDF ↔ images, PDF → text. All in the browser.
import { defineOp, defineAnnotator, all, one, isExt, checkCancel } from './registry.js';
import * as P from '../core/pdfops.js';
import { withExt, splitName, humanSize } from '../core/bytes.js';
import { PasswordError } from '../core/zip.js';
import { h, toast, raw } from '../ui.js';
import { t } from '../i18n.js';

const isPdf = isExt('pdf');
const IMG_IN = ['jpg', 'png', 'webp', 'gif', 'bmp', 'avif', 'heic'];
const isImg = it => IMG_IN.includes(it.det?.ext);
const bytesOf = async it => new Uint8Array(await it.blob.arrayBuffer());
const pdfOut = (name, bytes, note) => ({ name, blob: new Blob([bytes], { type: 'application/pdf' }), note });
const stem = it => splitName(it.name).stem;
const lazy = { pdfjs: () => import('../lib/pdfjs.js'), images: () => import('../lib/images.js'), qpdf: () => import('../lib/qpdf-client.js') };

/** Pretendard for Korean page numbers / watermarks, fetched once. */
let fontP = null;
export function koreanFont() {
  fontP ||= Promise.all([
    fetch(new URL('../../vendor/fonts/Pretendard-Regular.ttf', import.meta.url)).then(r => { if (!r.ok) throw new Error('글꼴을 불러오지 못했어요.'); return r.arrayBuffer(); }),
    import('../../vendor/pdf-lib/fontkit.mjs').then(m => m.default),
  ]).then(([b, fk]) => ({ fontBytes: new Uint8Array(b), fontkit: fk })).catch(e => { fontP = null; throw e; });
  return fontP;
}

/**
 * Image item → {image, type} that pdf-lib can embed. pdf-lib copies a JPEG's bytes as they are (EXIF and
 * GPS included) and ignores EXIF rotation, so a photo goes in untouched only after its hidden info is
 * stripped and when it needs no turning; everything else is redrawn upright.
 */
async function embeddable(it, { maxSide = 0 } = {}) {
  if (!maxSide && (it.det.ext === 'jpg' || it.det.ext === 'png')) {
    const { metaInfo, stripMeta } = await import('../core/imgmeta.js');
    try {
      const raw = await bytesOf(it);
      const o = metaInfo(raw, it.det.ext)?.exif?.orientation || 1;
      if (o === 1) return { image: stripMeta(raw, it.det.ext), type: it.det.ext };
    } catch { /* odd file: redraw below */ }
  }
  const I = await lazy.images();
  const c = await I.decodeImage(it.blob, it.det.ext, { maxSide });
  const type = it.det.ext === 'png' ? 'png' : 'jpg';
  return { image: await I.encodeCanvas(c, type, 0.92), type };
}

const PAGES_HELP = '예: 1-3, 5, 8-  (비우면 전부)';
const pagesOf = (spec, count) => spec?.trim() ? P.parsePages(spec, count) : null;

/* ───────── merge / split / organise ───────── */
defineOp({
  id: 'pdf-merge', group: 'PDF', icon: 'merge', title: 'PDF 합치기',
  desc: '여러 PDF와 이미지를 고른 순서대로 한 파일로',
  accepts: items => items.length >= 2 && all(items, it => isPdf(it) || isImg(it)) && items.some(isPdf),
  suggest: items => items.filter(isPdf).length >= 2,
  recipeFits: it => isPdf(it) || isImg(it),
  params: [{ key: 'imagePage', label: '사진 쪽 크기', type: 'select', default: 'A4', options: [['A4', 'A4에 맞추기'], ['fit', '사진 크기 그대로']] }],
  async run(items, p, ctx) {
    const parts = [];
    for (const [i, it] of items.entries()) {
      checkCancel(ctx.signal);
      ctx.progress(i / items.length, `${it.name} 읽는 중…`);
      parts.push(isPdf(it) ? { pdf: await bytesOf(it) } : await embeddable(it));
    }
    const out = await P.merge(parts, { imagePage: p.imagePage });
    return [pdfOut(`${stem(items[0])}_합침.pdf`, out, `${items.length}개 합침`)];
  },
});

defineOp({
  id: 'pdf-split', group: 'PDF', icon: 'split', title: 'PDF 나누기',
  desc: '1쪽씩, N쪽씩, 범위 지정',
  accepts: items => one(items, isPdf),
  params: [
    { key: 'mode', label: '나누는 방법', type: 'select', default: 'each', options: [['each', '한 쪽씩'], ['every', 'N쪽씩'], ['ranges', '범위 직접 적기']] },
    { key: 'every', label: 'N (N쪽씩일 때)', type: 'number', default: 2, min: 1, max: 999, step: 1 },
    { key: 'ranges', label: '범위 (직접 적기일 때)', type: 'text', default: '', help: '예: 1-3; 4-6; 7-  → 파일 3개' },
  ],
  async run([it], p, ctx) {
    const b = await bytesOf(it);
    const n = (await P.info(b)).pages;
    const groups = P.splitGroups(n, { mode: p.mode, every: p.every, ranges: p.ranges });
    const files = await P.split(b, groups);
    const label = g => g.length === 1 ? `${g[0] + 1}쪽` : `${g[0] + 1}-${g[g.length - 1] + 1}쪽`;
    return files.map(f => pdfOut(`${stem(it)}_${label(f.pages)}.pdf`, f.bytes, `총 ${f.pages.length}쪽`));
  },
});

defineOp({
  id: 'pdf-organize', group: 'PDF', icon: 'pages', title: '쪽 편집',
  desc: '순서 바꾸기, 회전, 삭제',
  accepts: items => one(items, isPdf),
  suggest: () => true,
  params: [
    { key: 'order', label: '남길 쪽과 순서', type: 'text', default: '', help: '예: 3, 1-2, 5  (비우면 그대로)' },
    { key: 'rotate', label: '모두 돌리기', type: 'select', default: '0', options: [['0', '안 돌림'], ['90', '오른쪽 90°'], ['180', '180°'], ['270', '왼쪽 90°']] },
  ],
  async run([it], p) {
    const b = await bytesOf(it);
    const n = (await P.info(b)).pages;
    const keep = pagesOf(p.order, n) || [...Array(n).keys()];
    const out = await P.organize(b, keep.map(from => ({ from, rotate: Number(p.rotate) })));
    return [pdfOut(`${stem(it)}_정리.pdf`, out, `총 ${keep.length}쪽`)];
  },
  view: organizeView,
});

async function organizeView([it], ctx) {
  const { body, close, alive, onGone } = ctx.sheet('쪽 편집', it.name);
  body.append(h('p.hint', '쪽을 그리는 중…'));
  const b = await bytesOf(it);
  const J = await lazy.pdfjs();
  let doc;
  try { doc = await J.openPdf(b); } catch (e) { if (alive()) body.replaceChildren(h('p.flag.danger', e.message)); return; }
  onGone(() => J.closePdf(doc));
  if (!alive()) return;
  const n = doc.numPages;
  if (n > 400) { body.replaceChildren(h('p.flag.warn', `쪽이 ${n}개라 미리보기로 정리하기엔 너무 많아요. 도구 칸에 쪽 번호를 적어서 정리해 주세요.`)); return; }
  let saving = false;
  let plan = [...Array(n).keys()].map(from => ({ from, rotate: 0 }));
  const thumbs = new Map();
  const grid = h('ol.pgrid', { 'aria-label': '쪽 목록' });
  const count = h('span.count');
  const save = h('button.btn.primary', { type: 'button', onclick: done }, '이대로 저장');
  body.replaceChildren(
    h('p.hint', '화살표로 자리를 옮기고, ↻로 돌리고, ✕로 지워요. 끌어서 옮길 수도 있어요.'),
    h('div.abar', h('button.btn.small', { type: 'button', onclick: () => { plan = [...Array(n).keys()].map(from => ({ from, rotate: 0 })); draw(); } }, '처음 상태로'),
      h('button.btn.small', { type: 'button', onclick: () => { plan.reverse(); draw(); } }, '순서 뒤집기'), count),
    grid, h('div.row-end.afoot', h('button.btn', { type: 'button', onclick: close }, '닫기'), save));
  let dragIdx = -1;
  // the pixels are turned (not the box) so a sideways page still fits its card
  const turned = new Map();
  function thumbFor(from, deg) {
    const src = thumbs.get(from);
    if (!src) return h('div.pthumb-wait', '…');
    if (!deg) return src;
    const key = `${from}:${deg}`;
    if (!turned.has(key)) {
      const c = document.createElement('canvas');
      const side = deg % 180 !== 0;
      c.width = side ? src.height : src.width; c.height = side ? src.width : src.height;
      const g = c.getContext('2d');
      g.translate(c.width / 2, c.height / 2); g.rotate(deg * Math.PI / 180); g.drawImage(src, -src.width / 2, -src.height / 2);
      c.setAttribute('aria-hidden', 'true');
      turned.set(key, c);
    }
    return turned.get(key);
  }
  function card(p, i) {
    const wrap = h('div.pthumb', thumbFor(p.from, p.rotate));
    const btn = (label, aria, fn, dis = false) => h('button.btn.small.icon', { type: 'button', 'aria-label': aria, title: aria, disabled: dis, onclick: fn }, label);
    return h('li.pcard', {
      draggable: 'true',
      ondragstart: e => { dragIdx = i; e.dataTransfer.effectAllowed = 'move'; },
      ondragover: e => e.preventDefault(),
      ondrop: e => { e.preventDefault(); if (dragIdx < 0 || dragIdx === i) return; const [m] = plan.splice(dragIdx, 1); plan.splice(i, 0, m); dragIdx = -1; draw(); },
    }, wrap, h('div.pmeta', h('b', `${i + 1}`), h('small', `원래 ${p.from + 1}쪽`)),
    h('div.pbtns',
      btn('←', `${i + 1}번째 쪽을 앞으로`, () => { [plan[i - 1], plan[i]] = [plan[i], plan[i - 1]]; draw(); }, i === 0),
      btn('↻', `${i + 1}번째 쪽 돌리기`, () => { p.rotate = (p.rotate + 90) % 360; draw(); }),
      btn('✕', `${i + 1}번째 쪽 지우기`, () => { plan.splice(i, 1); draw(); }),
      btn('→', `${i + 1}번째 쪽을 뒤로`, () => { [plan[i + 1], plan[i]] = [plan[i], plan[i + 1]]; draw(); }, i === plan.length - 1)));
  }
  function draw() {
    grid.replaceChildren(...plan.map(card));
    count.textContent = t('{0}쪽 남음 (원래 {1}쪽)', { 0: plan.length, 1: n });
    save.disabled = saving || !plan.length;
  }
  draw();
  for (let i = 1; i <= n; i++) {
    if (!alive()) return;
    try {
      const { canvas } = await J.renderPage(doc, i, { scale: 0.35, maxSide: 240 });
      canvas.setAttribute('aria-hidden', 'true');
      thumbs.set(i - 1, canvas);
      if (alive() && (i % 6 === 0 || i === n)) draw();
    } catch (e) { if (alive()) console.warn('thumb', i, e); }
  }
  async function done() {
    if (saving) return;
    saving = true; save.disabled = true;
    try {
      const out = await P.organize(b, plan);
      await ctx.add([pdfOut(`${stem(it)}_정리.pdf`, out, `총 ${plan.length}쪽`)], it.name);
      toast('정리한 PDF가 작업대에 올라갔어요.');
      close();
    } catch (e) { toast(e.message, 'err'); saving = false; save.disabled = !plan.length; }
  }
}

/* ───────── size ───────── */
defineOp({
  id: 'pdf-compress', group: 'PDF', icon: 'shrink', title: 'PDF 용량 줄이기',
  desc: '정한 MB 이하로. 글자는 그대로, 사진만 줄임',
  accepts: items => all(items, isPdf),
  suggest: items => items.some(it => it.blob.size > 5e6),
  params: [
    { key: 'targetMB', label: '목표 용량 (MB)', type: 'number', default: 10, min: 0.1, max: 2000, step: 0.1 },
    { key: 'gray', label: '사진을 흑백으로 (더 작아짐)', type: 'checkbox', default: false, help: '글자와 선의 색은 그대로' },
  ],
  async run(items, p, ctx) {
    const target = Math.round(p.targetMB * 1024 * 1024);
    const S = await import('../lib/pdfshrink-client.js');
    const stop = () => S.abortShrink();
    ctx.signal?.addEventListener('abort', stop);
    const out = [];
    try {
      for (const it of items) {
        checkCancel(ctx.signal);
        const b = await bytesOf(it);
        if (b.length <= target && !p.gray) { ctx.log(t('{0}: 이미 {1}라 그대로 둠', { 0: it.name, 1: humanSize(b.length) })); out.push(pdfOut(withExt(it.name, 'pdf'), b, t('이미 목표보다 작음'))); continue; }
        ctx.progress(null, t('{0}: 손실 없이 줄여 보는 중…', { 0: it.name }));
        if (!p.gray) {
          const r = await P.resave(b);
          if (r.length <= target) { out.push(pdfOut(`${stem(it)}_줄임.pdf`, r, t('{0} → {1} (화질 그대로)', { 0: humanSize(b.length), 1: humanSize(r.length) }))); continue; }
        }
        // photos only, each to the resolution it is shown at; text and lines stay as they are
        ctx.progress(null, t('{0}: 사진 줄이는 중…', { 0: it.name }));
        checkCancel(ctx.signal); // a cancel during the lossless try must not start the worker
        let r = null;
        try { r = await S.shrinkPdf(b.slice(), { target, gray: !!p.gray }, { onProgress: n => ctx.progress(null, t('{0}: 사진 줄이는 중 ({1})', { 0: it.name, 1: n })) }); }
        catch (e) { checkCancel(ctx.signal); ctx.log(t('{0}: 사진만 줄이기 실패 ({1})', { 0: it.name, 1: e.message })); }
        checkCancel(ctx.signal);
        if (r && r.bytes.length <= target) {
          out.push(pdfOut(`${stem(it)}_줄임.pdf`, r.bytes, t('{0} → {1} · 사진 {2}장을 {3}dpi로, 글자 그대로', { 0: humanSize(b.length), 1: humanSize(r.bytes.length), 2: r.changed, 3: r.dpi })));
          continue;
        }
        if (!r && b.length <= target) { // gray asked, but no photo to turn gray: the file stays as it is
          ctx.log(t('{0}: 흑백으로 바꿀 사진이 없어서 그대로 둠', { 0: it.name }));
          out.push(pdfOut(withExt(it.name, 'pdf'), b, t('이미 목표보다 작음')));
          continue;
        }
        // last resort: every page as a picture (text can no longer be selected)
        ctx.log(r ? t('{0}: 사진만 줄여서는 {1}까지라 쪽 전체를 그림으로 바꿔요.', { 0: it.name, 1: humanSize(r.bytes.length) })
          : t('{0}: 줄일 수 있는 사진이 없어서 쪽 전체를 그림으로 바꿔요.', { 0: it.name }));
        const f = await rasterFit(b, target, { gray: p.gray, ctx, name: it.name });
        out.push(pdfOut(`${stem(it)}_줄임.pdf`, f.bytes, t('{0} → {1} · {2}dpi 그림 PDF (글자 선택 안 됨)', { 0: humanSize(b.length), 1: humanSize(f.bytes.length), 2: f.dpi })));
      }
    } finally { ctx.signal?.removeEventListener('abort', stop); }
    return out;
  },
});

/** Re-draw every page as JPEG at falling dpi/quality until the whole file fits. */
export async function rasterFit(bytes, target, { gray = false, ctx, name = '' } = {}) {
  const J = await lazy.pdfjs();
  const doc = await J.openPdf(bytes);
  const n = doc.numPages;
  const tries = [[150, 0.8], [120, 0.72], [100, 0.65], [85, 0.58], [72, 0.5], [60, 0.45], [50, 0.4]];
  try {
    for (const [ti, [dpi, q]] of tries.entries()) {
      const imgs = [];
      let sum = 0;
      for (let i = 1; i <= n; i++) {
        checkCancel(ctx?.signal);
        ctx?.progress((ti + i / n) / tries.length, `${name}: ${dpi}dpi로 ${i}/${n}쪽`);
        const { canvas, size } = await J.renderPage(doc, i, { scale: dpi / 72 });
        if (gray) J.toGray(canvas);
        const image = await J.canvasBytes(canvas, 'image/jpeg', q);
        canvas.width = canvas.height = 0;
        imgs.push({ image, type: 'jpg', size });
        sum += image.length;
        if (sum > target * 1.02) break; // this setting is already too big
      }
      if (sum > target * 1.02) continue;
      const out = await P.imagesToPdf(imgs);
      if (out.length <= target) return { bytes: out, dpi, quality: q };
    }
  } finally { J.closePdf(doc); }
  throw new Error(`${name}: 가장 낮은 화질로도 목표보다 커요. 목표를 키우거나 PDF를 나눠 주세요.`);
}

defineOp({
  id: 'pdf-gray', group: 'PDF', icon: 'contrast', title: '흑백 변환',
  desc: '컬러 PDF를 흑백 이미지 PDF로',
  accepts: items => all(items, isPdf),
  params: [{ key: 'dpi', label: '선명도 (dpi)', type: 'select', default: '150', options: [['100', '100 (작게)'], ['150', '150 (보통)'], ['200', '200 (선명)'], ['300', '300 (인쇄)']] }],
  async run(items, p, ctx) {
    const J = await lazy.pdfjs();
    const out = [];
    for (const it of items) {
      const doc = await J.openPdf(await bytesOf(it));
      const imgs = [];
      try {
        for (let i = 1; i <= doc.numPages; i++) {
          checkCancel(ctx.signal);
          ctx.progress(i / doc.numPages, `${it.name}: ${i}/${doc.numPages}쪽`);
          const { canvas, size } = await J.renderPage(doc, i, { scale: Number(p.dpi) / 72 });
          imgs.push({ image: await J.canvasBytes(J.toGray(canvas), 'image/jpeg', 0.82), type: 'jpg', size });
          canvas.width = canvas.height = 0;
        }
      } finally { J.closePdf(doc); }
      out.push(pdfOut(`${stem(it)}_흑백.pdf`, await P.imagesToPdf(imgs), `${imgs.length}쪽 흑백`));
    }
    return out;
  },
});

/* ───────── marks ───────── */
defineOp({
  id: 'pdf-numbers', group: 'PDF', icon: 'hash', title: '쪽 번호',
  desc: '위치, 모양, 시작 번호 지정',
  accepts: items => all(items, isPdf),
  params: [
    { key: 'position', label: '위치', type: 'select', default: 'bottom-center', options: [['bottom-center', '아래 가운데'], ['bottom-right', '아래 오른쪽'], ['bottom-left', '아래 왼쪽'], ['top-center', '위 가운데'], ['top-right', '위 오른쪽']] },
    { key: 'format', label: '모양', type: 'select', default: '{n} / {total}', options: [['{n} / {total}', '1 / 10'], ['{n}', '1'], ['- {n} -', '- 1 -'], ['{n}쪽', '1쪽'], ['Page {n}', 'Page 1']] },
    { key: 'start', label: '시작 번호', type: 'number', default: 1, min: 0, max: 99999, step: 1 },
    { key: 'size', label: '글자 크기', type: 'number', default: 10, min: 6, max: 36, step: 1 },
    { key: 'skipFirst', label: '첫 쪽(표지)은 빼기', type: 'checkbox', default: false },
  ],
  async run(items, p, ctx) {
    const f = await koreanFont();
    const out = [];
    for (const it of items) {
      checkCancel(ctx.signal);
      out.push(pdfOut(`${stem(it)}_쪽번호.pdf`, await P.pageNumbers(await bytesOf(it), { ...p, ...f })));
    }
    return out;
  },
});

defineOp({
  id: 'pdf-watermark', group: 'PDF', icon: 'stamp', title: '워터마크',
  desc: '대외비, 초안 같은 글자를 흐리게',
  accepts: items => all(items, isPdf),
  params: [
    { key: 'text', label: '글자', type: 'text', default: '대외비' },
    { key: 'size', label: '글자 크기', type: 'number', default: 54, min: 8, max: 200, step: 1 },
    { key: 'opacity', label: '진하기 (%)', type: 'number', default: 18, min: 3, max: 100, step: 1 },
    { key: 'angle', label: '기울기 (°)', type: 'number', default: 35, min: -90, max: 90, step: 5 },
    { key: 'color', label: '색', type: 'select', default: '#c0392b', options: [['#c0392b', '빨강'], ['#555555', '회색'], ['#1f4fa3', '파랑'], ['#000000', '검정']] },
    { key: 'tile', label: '쪽 전체에 반복', type: 'checkbox', default: false },
    { key: 'pages', label: '찍을 쪽', type: 'text', default: '', help: PAGES_HELP },
  ],
  async run(items, p, ctx) {
    const f = await koreanFont();
    const out = [];
    for (const it of items) {
      checkCancel(ctx.signal);
      const b = await bytesOf(it);
      const pages = pagesOf(p.pages, (await P.info(b)).pages);
      out.push(pdfOut(`${stem(it)}_워터마크.pdf`, await P.watermark(b, { ...p, opacity: p.opacity / 100, pages, ...f })));
    }
    return out;
  },
});

/* ───────── lock / unlock / repair ───────── */
defineOp({
  id: 'pdf-lock', group: 'PDF', icon: 'lock', title: '암호 설정',
  desc: 'AES-256 암호, 인쇄와 복사 제한',
  recipe: false, // a recipe never keeps a password, and this tool needs one
  accepts: items => all(items, isPdf),
  params: [
    { key: 'user', label: '여는 암호', type: 'password', default: '' },
    { key: 'owner', label: '권한 암호 (비우면 여는 암호와 같음)', type: 'password', default: '' },
    { key: 'print', label: '인쇄 허용', type: 'checkbox', default: true },
    { key: 'copy', label: '글자 복사 허용', type: 'checkbox', default: true },
    { key: 'modify', label: '수정 허용', type: 'checkbox', default: true },
  ],
  async run(items, p, ctx) {
    if (!p.user && !p.owner) throw new Error('암호를 적어 주세요.');
    // With limits on, the owner password must differ from the open password — otherwise anyone who can
    // open the file is the owner and the limits do nothing. Blank → a random one nobody knows.
    const limited = !p.print || !p.copy || !p.modify;
    const randomPw = () => Array.from(crypto.getRandomValues(new Uint8Array(18)), x => x.toString(16).padStart(2, '0')).join('');
    const owner = p.owner || (limited ? randomPw() : p.user);
    if (limited && p.owner && p.owner === p.user) throw new Error('제한을 걸려면 권한 암호를 여는 암호와 다르게 적어 주세요.');
    const { qpdf } = await lazy.qpdf();
    const out = [];
    for (const it of items) {
      checkCancel(ctx.signal);
      ctx.progress(null, `${it.name} 잠그는 중…`);
      const r = await qpdf.lock(await bytesOf(it), { ...p, owner });
      out.push(pdfOut(`${stem(it)}_암호.pdf`, r, p.user ? '열 때 암호 필요' : '권한만 제한'));
    }
    return out;
  },
});

defineOp({
  id: 'pdf-unlock', group: 'PDF', icon: 'unlock', title: '암호 해제',
  desc: '아는 암호로 잠금과 제한 풀기',
  accepts: items => all(items, isPdf),
  suggest: items => items.some(it => it.meta?.pdfEncrypted),
  params: [{ key: 'password', label: '암호', type: 'password', default: '', help: '인쇄, 복사 제한만 걸린 PDF는 비워 두기' }],
  async run(items, p, ctx) {
    const { qpdf } = await lazy.qpdf();
    const out = [];
    for (const it of items) {
      checkCancel(ctx.signal);
      let pw = p.password;
      for (;;) {
        try {
          const r = await qpdf.unlock(await bytesOf(it), pw);
          out.push(pdfOut(`${stem(it)}_암호풀림.pdf`, r, '암호 없음'));
          break;
        } catch (e) {
          if (!(e instanceof PasswordError)) throw e;
          pw = await ctx.ask(`${it.name}: ${pw ? '암호가 틀렸어요. 다시 적어 주세요.' : '암호를 적어 주세요.'}`);
          if (pw == null) throw new Error(`${it.name}: 암호를 몰라서 멈췄어요.`);
        }
      }
    }
    return out;
  },
});

defineOp({
  id: 'pdf-repair', group: 'PDF', icon: 'repair', title: 'PDF 복구',
  desc: '손상돼서 열리지 않는 PDF 다시 맞추기',
  accepts: items => all(items, isPdf),
  suggest: items => items.some(it => it.meta?.pdfBroken),
  async run(items, p, ctx) {
    const out = [];
    for (const it of items) {
      checkCancel(ctx.signal);
      const r = await P.repair(await bytesOf(it));
      out.push(pdfOut(`${stem(it)}_고침.pdf`, r.bytes, `${r.pages}쪽 살림`));
    }
    return out;
  },
});

/* ───────── signature ───────── */
defineOp({
  id: 'pdf-sign', group: 'PDF', icon: 'pen', title: '서명 넣기',
  desc: '직접 그린 서명이나 도장 이미지',
  accepts: items => (one(items, isPdf)) || (items.length === 2 && items.some(isPdf) && items.some(isImg)),
  view: signView,
});

async function signView(items, ctx) {
  const it = items.find(isPdf);
  const stampItem = items.find(isImg);
  const { body, close, alive, onGone } = ctx.sheet('서명 넣기', it.name);
  body.append(h('p.hint', '여는 중…'));
  const b = await bytesOf(it);
  const J = await lazy.pdfjs();
  let doc;
  try { doc = await J.openPdf(b); } catch (e) { if (alive()) body.replaceChildren(h('p.flag.danger', e.message)); return; }
  onGone(() => J.closePdf(doc));
  if (!alive()) return;
  const n = doc.numPages;
  let pageNo = n; // signatures usually go on the last page
  const box = { x: 0.6, y: 0.75, w: 0.28 };
  let picture = null;  // the chosen stamp picture (kept, so an empty pad falls back to it)
  let drawn = null;    // the trimmed pen signature, if any
  const current = () => drawn || picture;
  let saving = false;

  // signature pad
  const pad = h('canvas.sigpad', { width: 600, height: 220, 'aria-label': '서명 그리는 칸' });
  const pg = pad.getContext('2d');
  pg.lineWidth = 4; pg.lineCap = 'round'; pg.lineJoin = 'round'; pg.strokeStyle = '#111';
  let drawing = false;
  const pos = e => { const r = pad.getBoundingClientRect(); return [(e.clientX - r.left) * pad.width / r.width, (e.clientY - r.top) * pad.height / r.height]; };
  pad.addEventListener('pointerdown', e => { drawing = true; pad.setPointerCapture(e.pointerId); pg.beginPath(); pg.moveTo(...pos(e)); });
  pad.addEventListener('pointermove', e => { if (!drawing) return; pg.lineTo(...pos(e)); pg.stroke(); });
  const end = () => { if (!drawing) return; drawing = false; drawn = trim(pad); refresh(); };
  pad.addEventListener('pointerup', end); pad.addEventListener('pointercancel', end);
  const color = h('select', { 'aria-label': '펜 색' }, [['#111111', '검정'], ['#1f3fa3', '파랑'], ['#c0392b', '빨강']].map(([v, l]) => h('option', { value: v }, l)));
  color.onchange = () => { pg.strokeStyle = color.value; };

  const pageSel = h('select', { 'aria-label': '찍을 쪽' }, Array.from({ length: n }, (_, i) => h('option', { value: i + 1, selected: i + 1 === pageNo }, `${i + 1}쪽`)));
  const allPages = h('input', { type: 'checkbox', id: 'sigAll' });
  const size = h('input', { type: 'range', min: 5, max: 80, value: Math.round(box.w * 100), 'aria-label': '크기' });
  const stage = h('div.sigstage');
  const ghost = h('img.sigghost', { alt: '', draggable: 'false' });
  const put = h('button.btn.primary', { type: 'button', disabled: true, onclick: done }, '찍어서 저장');

  body.replaceChildren(
    h('div.siggrid',
      h('div',
        h('h3', '1. 서명 만들기'),
        stampItem ? h('p.hint', raw(t('고른 그림 "{0}"을 도장으로 써요. 아래에 직접 그리면 그 서명을 써요.', { 0: stampItem.name }))) : h('p.hint', '아래 칸에 서명을 그려요.'),
        pad,
        h('div.abar', h('label.lbl', '펜 색 ', color), h('button.btn.small', { type: 'button', onclick: () => { pg.clearRect(0, 0, pad.width, pad.height); drawn = null; refresh(); } }, '지우기')),
        h('h3', '2. 자리 고르기'),
        h('p.hint', '쪽 그림에서 찍을 곳을 누르거나 끌어요.'),
        h('div.abar', h('label.lbl', '쪽 ', pageSel), h('label.lbl', { for: 'sigAll' }, allPages, ' 모든 쪽에'), h('label.lbl', '크기 ', size))),
      stage),
    h('div.row-end.afoot', h('button.btn', { type: 'button', onclick: close }, '닫기'), put));

  if (stampItem) {
    try {
      const I = await lazy.images();
      const c = await I.decodeImage(stampItem.blob, stampItem.det.ext, { maxSide: 1200 });
      if (!alive()) return;
      picture = c;
    } catch (e) { toast(e.message, 'err'); }
  }
  let pageCanvas = null;
  // stamp height as a fraction of the page height
  const hFrac = () => { const c = current(); return c && pageCanvas ? box.w * (c.height / c.width) * (pageCanvas.width / pageCanvas.height) : 0; };
  function clampBox() {
    box.w = Math.min(box.w, 1);
    box.x = Math.max(0, Math.min(1 - box.w, box.x));
    box.y = Math.max(0, Math.min(1 - Math.min(1, hFrac()), box.y));
  }
  let ghostOf = null;
  function refresh() {
    const c = current();
    put.disabled = !c || saving;
    if (c && ghostOf !== c) { ghost.src = c.toDataURL('image/png'); ghostOf = c; }
    ghost.hidden = !c;
    clampBox();
    ghost.style.left = `${box.x * 100}%`; ghost.style.top = `${box.y * 100}%`; ghost.style.width = `${box.w * 100}%`;
  }
  let renderSeq = 0;
  async function showPage() {
    const seq = ++renderSeq;
    const { canvas } = await J.renderPage(doc, pageNo, { scale: 1.2, maxSide: 1100 });
    if (seq !== renderSeq || !alive()) return; // a newer page was picked meanwhile
    pageCanvas = canvas;
    canvas.setAttribute('aria-hidden', 'true');
    stage.replaceChildren(canvas, ghost);
    refresh();
  }
  const moveTo = e => {
    const r = stage.getBoundingClientRect();
    box.x = (e.clientX - r.left) / r.width - box.w / 2;
    box.y = (e.clientY - r.top) / r.height - hFrac() / 2;
    refresh();
  };
  let dragging = false;
  stage.addEventListener('pointerdown', e => { dragging = true; stage.setPointerCapture(e.pointerId); moveTo(e); });
  stage.addEventListener('pointermove', e => { if (dragging) moveTo(e); });
  stage.addEventListener('pointerup', () => { dragging = false; });
  size.oninput = () => { box.w = Number(size.value) / 100; refresh(); };
  pageSel.onchange = () => { pageNo = Number(pageSel.value); showPage().catch(e => toast(e.message, 'err')); };
  try { await showPage(); } catch (e) { if (alive()) body.replaceChildren(h('p.flag.danger', e.message)); return; }

  async function done() {
    const c = current();
    if (!c || saving) return;
    saving = true; refresh();
    try {
      clampBox();
      const png = new Uint8Array(await (await new Promise(r => c.toBlob(r, 'image/png'))).arrayBuffer());
      const pages = allPages.checked ? [...Array(n).keys()] : [pageNo - 1];
      const out = await P.stamp(b, png, { pages, box: { ...box } });
      const where = pages.length === 1 ? t('{0}쪽', { 0: pages[0] + 1 }) : t('모든 쪽');
      await ctx.add([pdfOut(`${stem(it)}_서명.pdf`, out, t('{0}에 서명', { 0: where }))], it.name);
      toast('서명한 PDF가 작업대에 올라갔어요.');
      close();
    } catch (e) { toast(e.message, 'err'); }
    finally { saving = false; if (alive()) refresh(); }
  }
}

/** Crop a drawn signature to its ink (transparent background). */
function trim(c) {
  const g = c.getContext('2d');
  const { data, width: W, height: H } = g.getImageData(0, 0, c.width, c.height);
  let x0 = W, y0 = H, x1 = -1, y1 = -1;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (data[(y * W + x) * 4 + 3] > 10) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  if (x1 < 0) return null;
  const pad = 6;
  x0 = Math.max(0, x0 - pad); y0 = Math.max(0, y0 - pad); x1 = Math.min(W - 1, x1 + pad); y1 = Math.min(H - 1, y1 + pad);
  const o = document.createElement('canvas');
  o.width = x1 - x0 + 1; o.height = y1 - y0 + 1;
  o.getContext('2d').drawImage(c, x0, y0, o.width, o.height, 0, 0, o.width, o.height);
  return o;
}

/* ───────── convert ───────── */
defineOp({
  id: 'pdf-to-images', group: 'PDF', icon: 'image', title: 'PDF → 이미지',
  desc: '쪽마다 PNG 또는 JPG',
  accepts: items => all(items, isPdf),
  params: [
    { key: 'format', label: '형식', type: 'select', default: 'png', options: [['png', 'PNG (선명)'], ['jpg', 'JPG (작게)']] },
    { key: 'dpi', label: '선명도 (dpi)', type: 'select', default: '150', options: [['72', '72 (화면)'], ['150', '150 (보통)'], ['300', '300 (인쇄)']] },
    { key: 'pages', label: '쪽', type: 'text', default: '', help: PAGES_HELP },
  ],
  async run(items, p, ctx) {
    const J = await lazy.pdfjs();
    const out = [];
    for (const it of items) {
      const doc = await J.openPdf(await bytesOf(it));
      try {
        const list = pagesOf(p.pages, doc.numPages) || [...Array(doc.numPages).keys()];
        if (list.length > 300) throw new Error(`${it.name}: 쪽이 ${list.length}개예요. 쪽 범위를 300쪽 이하로 좁혀 주세요.`);
        const w = String(doc.numPages).length;
        for (const [k, i] of list.entries()) {
          checkCancel(ctx.signal);
          ctx.progress(k / list.length, `${it.name}: ${i + 1}쪽`);
          const { canvas } = await J.renderPage(doc, i + 1, { scale: Number(p.dpi) / 72, maxSide: 8000 });
          const blob = await J.canvasBlob(canvas, p.format === 'png' ? 'image/png' : 'image/jpeg', 0.9);
          canvas.width = canvas.height = 0;
          out.push({ name: `${stem(it)}_${String(i + 1).padStart(w, '0')}.${p.format}`, blob });
        }
      } finally { J.closePdf(doc); }
    }
    return out;
  },
});

defineOp({
  id: 'pdf-to-text', group: 'PDF', icon: 'text', title: 'PDF → 텍스트',
  desc: '글자를 TXT로. 스캔본은 OCR 필요',
  accepts: items => all(items, isPdf),
  async run(items, p, ctx) {
    const J = await lazy.pdfjs();
    const out = [];
    for (const it of items) {
      const pages = await J.pdfText(await bytesOf(it), (i, n) => { checkCancel(ctx.signal); ctx.progress(i / n, `${it.name}: ${i}/${n}쪽`); });
      const text = pages.map((t, i) => `──── ${i + 1}쪽 ────\n${t}`).join('\n\n');
      const empty = pages.every(t => !t.trim());
      out.push({ name: withExt(it.name, 'txt'), blob: new Blob([text], { type: 'text/plain;charset=utf-8' }), note: empty ? '글자를 못 찾음 (스캔본일 수 있어요)' : `총 ${pages.length}쪽` });
      if (empty) ctx.log(`${it.name}: 글자가 없어요. 스캔한 PDF라면 글자 인식(OCR)을 써 주세요.`, 'warn');
    }
    return out;
  },
});

/* ── v10: PDF → Word (.docx) or HWPX: paragraphs, headings and tables rebuilt from the page ── */
defineOp({
  id: 'pdf-to-word', group: 'PDF', icon: 'text', title: 'PDF → Word, 한글',
  desc: 'DOCX나 HWPX로. 고칠 수 있는 문서로',
  accepts: items => all(items, isPdf),
  params: [
    { key: 'format', label: '형식', type: 'select', default: 'docx', options: [['docx', 'Word (.docx)'], ['hwpx', '한글 HWPX (.hwpx)']], help: '문단, 제목, 표를 다시 만들어요. 그림과 글꼴은 옮기지 않아요' },
    { key: 'pages', label: '쪽 범위', type: 'text', default: '', help: '비우면 전체. 예: 1-3, 5' },
    { key: 'breaks', label: '쪽 나눔 그대로', type: 'checkbox', default: true },
  ],
  async run(items, p, ctx) {
    const J = await lazy.pdfjs();
    const PD = await import('../core/pdfdoc.js');
    const D = await import('../core/docwrite.js');
    const out = [];
    for (const it of items) {
      const doc = await J.openPdf(await bytesOf(it));
      const pages = [];
      try {
        const list = p.pages?.trim() ? P.parsePages(p.pages, doc.numPages).map(i => i + 1) : Array.from({ length: doc.numPages }, (_, i) => i + 1);
        for (const [k, n] of list.entries()) {
          checkCancel(ctx.signal);
          ctx.progress(k / list.length, `${it.name}: ${n}/${doc.numPages}쪽`);
          pages.push({ ...await J.pageWordsAndLines(doc, n), page: n });
        }
      } finally { J.closePdf(doc); }
      if (!pages.some(pg => pg.words.length)) {
        ctx.log(t('{0}: 글자가 없어요. 스캔한 PDF라면 먼저 글자 인식(OCR)을 해 주세요.', { 0: it.name }), 'warn');
        continue;
      }
      const empty = pages.filter(pg => !pg.words.length).map(pg => pg.page);
      if (empty.length) ctx.log(t('{0}: 글자가 없는 쪽은 빠졌어요 ({1}쪽). 그림만 있는 쪽이면 먼저 글자 인식(OCR)을 해 주세요.', { 0: it.name, 1: empty.join(', ') }), 'warn');
      const body = PD.bodySize(pages);
      const blocks = [];
      pages.forEach((pg, i) => {
        const b = PD.pageBlocks(pg, body);
        if (blocks.length && p.breaks && b.length) blocks.push({ type: 'pagebreak' }); // never before the first text (a scanned cover page)
        blocks.push(...b);
      });
      const model = { title: splitName(it.name).stem, blocks };
      const bytes = p.format === 'hwpx' ? await D.writeHwpx(model) : await D.writeDocx(model);
      out.push({
        name: withExt(it.name, p.format),
        blob: new Blob([bytes], { type: p.format === 'hwpx' ? 'application/hwp+zip' : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }),
        note: t('{0}쪽 · 문단 {1}개 · 표 {2}개', { 0: pages.length, 1: blocks.filter(b => b.type === 'p').length, 2: blocks.filter(b => b.type === 'table').length }),
      });
    }
    if (!out.length) throw new Error(t('글자가 있는 PDF가 없어요. 스캔한 PDF라면 먼저 글자 인식(OCR)을 해 주세요.'));
    return out;
  },
});

/* ── v10: tables in a PDF → Excel or CSV ── */
defineOp({
  id: 'pdf-tables', group: 'PDF', icon: 'table', title: 'PDF 표 → 엑셀',
  desc: '표를 찾아 XLSX나 CSV로',
  accepts: items => all(items, isPdf),
  params: [
    { key: 'format', label: '형식', type: 'select', default: 'xlsx', options: [['xlsx', 'XLSX (표마다 시트 하나)'], ['csv', 'CSV (표마다 파일 하나)']] },
    { key: 'pages', label: '쪽 범위', type: 'text', default: '', help: '비우면 전체. 예: 1-3, 5' },
  ],
  async run(items, p, ctx) {
    const J = await lazy.pdfjs();
    const { findTables } = await import('../core/tables.js');
    const X = await import('../core/xlsx.js');
    const out = [], missing = [];
    for (const it of items) {
      const doc = await J.openPdf(await bytesOf(it));
      const found = [];
      try {
        const pages = p.pages?.trim() ? P.parsePages(p.pages, doc.numPages).map(i => i + 1) : Array.from({ length: doc.numPages }, (_, i) => i + 1);
        for (const [k, n] of pages.entries()) {
          checkCancel(ctx.signal);
          ctx.progress(k / pages.length, `${it.name}: ${n}/${doc.numPages}쪽`);
          const { words, segs } = await J.pageWordsAndLines(doc, n);
          findTables(words, segs).forEach((tb, i) => found.push({ name: t('{0}쪽 표{1}', { 0: n, 1: i + 1 }), page: n, idx: i + 1, rows: tb.rows }));
        }
      } finally { J.closePdf(doc); }
      // one file without a table does not throw away the others' results
      if (!found.length) { missing.push(it.name); ctx.log(t('{0}: 표를 찾지 못했어요. 스캔한 PDF라면 먼저 글자 인식(OCR)을 해 주세요.', { 0: it.name }), 'warn'); continue; }
      const stem = splitName(it.name).stem;
      if (p.format === 'csv') {
        // Excel opens UTF-8 CSV correctly only with a BOM
        const esc = v => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
        for (const f of found) {
          const text = '\uFEFF' + f.rows.map(r => r.map(esc).join(',')).join('\r\n') + '\r\n';
          out.push({ name: `${stem}_${f.page}-${f.idx}.csv`, blob: new Blob([text], { type: 'text/csv;charset=utf-8' }), note: t('{0}줄 × {1}칸', { 0: f.rows.length, 1: f.rows[0].length }) });
        }
      } else {
        const bytes = await X.writeXlsx(found.map(f => ({ name: f.name, rows: f.rows })));
        out.push({ name: `${stem}.xlsx`, blob: new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), note: t('표 {0}개', { 0: found.length }) });
      }
    }
    if (!out.length) throw new Error(t('{0}: 표를 찾지 못했어요. 스캔한 PDF라면 먼저 글자 인식(OCR)을 해 주세요.', { 0: missing.join(', ') }));
    return out;
  },
});

defineOp({
  id: 'images-to-pdf', group: 'PDF', icon: 'docpdf', title: '이미지 → PDF',
  desc: '여러 장을 순서대로 한 파일로. HEIC 지원',
  accepts: items => all(items, isImg),
  suggest: items => items.length >= 2,
  params: [
    { key: 'pageSize', label: '쪽 크기', type: 'select', default: 'A4', options: [['A4', 'A4에 맞추기'], ['fit', '사진 크기 그대로']] },
    { key: 'margin', label: '여백 (pt)', type: 'number', default: 0, min: 0, max: 100, step: 2 },
    { key: 'maxSide', label: '사진 긴 변 최대 (px, 0 = 그대로)', type: 'number', default: 2400, min: 0, max: 10000, step: 100 },
  ],
  async run(items, p, ctx) {
    const imgs = [];
    for (const [i, it] of items.entries()) {
      checkCancel(ctx.signal);
      ctx.progress(i / items.length, `${it.name} 넣는 중…`);
      imgs.push(await embeddable(it, { maxSide: p.maxSide }));
    }
    const out = await P.imagesToPdf(imgs, { pageSize: p.pageSize, margin: p.margin });
    return [pdfOut(`${stem(items[0])}${items.length > 1 ? `_외${items.length - 1}장` : ''}.pdf`, out, `총 ${items.length}쪽`)];
  },
});

/* Tray flags: locked or broken PDFs get a hint and the matching tool is highlighted. */
defineAnnotator(async it => {
  if (!isPdf(it)) return;
  // locked files: pdf-lib can't read inside, but the trailer says /Encrypt in plain text
  const text = async blob => new TextDecoder('latin1').decode(new Uint8Array(await blob.arrayBuffer()));
  const tail = await text(it.blob.slice(Math.max(0, it.blob.size - 4096)));
  const head = await text(it.blob.slice(0, 4096));
  if (/\/Encrypt\s/.test(tail) || /\/Encrypt\s/.test(head)) {
    it.meta = { ...it.meta, pdfEncrypted: true };
    it.flags = [...(it.flags || []).filter(f => !f.pdf), Object.assign(['warn', '암호가 걸린 PDF'], { pdf: true })];
    return;
  }
  if (it.blob.size > 40e6) return; // big files: parsing would freeze the page; tools still work
  try {
    const r = await P.info(await bytesOf(it));
    it.meta = { ...it.meta, pdfPages: r.pages, pdfEncrypted: r.encrypted };
    it.flags = [...(it.flags || []).filter(f => !f.pdf), Object.assign(r.encrypted ? ['warn', `암호 PDF · 총 ${r.pages}쪽`] : ['ok', `총 ${r.pages}쪽`], { pdf: true })];
  } catch {
    it.meta = { ...it.meta, pdfBroken: true };
    it.flags = [...(it.flags || []).filter(f => !f.pdf), Object.assign(['danger', '열리지 않는 PDF예요. "망가진 PDF 고치기"를 써 보세요.'], { pdf: true })];
  }
});

export const _test = { rasterFit };
