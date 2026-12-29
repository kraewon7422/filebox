// v13: previews in the "파일 정보" window.
//   PDF, HWP/HWPX (rhwp lays the pages out as PDF), Office (LibreOffice → PDF) share one page viewer:
//   pages are drawn only near the visible area, at the screen's real pixel density × zoom, and drawn again
//   (sharper, not stretched) after every zoom. Images get fit / actual size and their pixel size; archives a
//   file list; CSV a table; JSON indented text.
// Every renderer gets (it, el, ctx) with ctx.alive() (false once the window closed) and ctx.onGone(fn).
import { h, text, raw, previewUrl, readText } from '../ui.js';
import { t } from '../i18n.js';
import { humanSize } from '../core/bytes.js';

const isPhone = () => typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
// one page canvas at most: phones have a small canvas memory budget (iOS ~ 384 MB for all canvases)
const maxPixels = () => isPhone() ? 8e6 : 24e6;
const KEEP_NEAR = 2; // pages further than this from the visible ones give their canvas back
const COL_CAP = 100; // table previews: columns shown at most
const showBidi = s => s.replace(/[\u202A-\u202E\u2066-\u2069\u200E\u200F]/g, c => `⟦U+${c.charCodeAt(0).toString(16).toUpperCase()}⟧`);
const free = c => { if (c) { c.width = c.height = 0; c.remove(); } };
const msg = (el, s, cls = 'p.hint') => el.replaceChildren(h(cls, raw(t(s))));
/** replaceChildren without the nulls (it would print them as text) */
const put = (el, ...kids) => el.replaceChildren(...kids.filter(k => k != null && k !== false));

/* ───────────── page viewer (PDF bytes) ───────────── */

/**
 * Show a PDF (bytes) with page-by-page drawing. Returns { pages } or throws (PasswordError for locked files).
 * opts.note: a line shown under the toolbar (e.g. "쪽 모양 엔진으로 그렸어요").
 */
export async function pdfViewer(bytes, el, ctx, { note = '', password } = {}) {
  const { openPdf, closePdf } = await import('./pdfjs.js');
  const doc = await openPdf(bytes, password);
  if (!ctx.alive()) { closePdf(doc); return null; }
  const N = doc.numPages;
  const first = await doc.getPage(1);
  const base = first.getViewport({ scale: 1 });
  const sizes = new Array(N).fill(null); // [w, h] in points, filled as pages are read
  sizes[0] = [base.width, base.height];
  let zoom = 0; // 0 = fit width; else CSS pixels per point
  let gen = 0; // bumps on every zoom: drawings for an older zoom are thrown away
  const scroller = h('div.pv-pages', { tabindex: '0', role: 'region', 'aria-label': t('쪽 미리보기') });
  const pageEls = [];
  const state = new Array(N).fill(null).map(() => ({ drawnGen: -1, failedGen: -1, task: null, canvas: null }));

  const pageInput = h('input.pv-num', { type: 'number', min: 1, max: N, value: 1, 'aria-label': t('쪽 번호') });
  const zoomLabel = h('span.pv-zoom', '');
  const bar = h('div.pv-bar',
    h('span.pv-pagebox', pageInput, h('span', t('/ {0}쪽', { 0: N }))),
    h('span.pv-gap'),
    h('button.btn.ghost.small', { type: 'button', 'aria-label': t('축소'), onclick: () => setZoom(curScale() / 1.25) }, '−'),
    zoomLabel,
    h('button.btn.ghost.small', { type: 'button', 'aria-label': t('확대'), onclick: () => setZoom(curScale() * 1.25) }, '+'),
    h('button.btn.ghost.small', { type: 'button', onclick: () => setZoom(0) }, t('폭 맞춤')),
  );
  put(el, bar, note ? h('p.hint.pv-note', raw(t(note))) : null, scroller);

  const fitScale = () => Math.max(0.1, (scroller.clientWidth - 32) / Math.max(...sizes.filter(Boolean).map(s => s[0])));
  const curScale = () => zoom || fitScale();
  const sizeOf = i => sizes[i] || sizes[0];
  const layout = () => {
    const k = curScale();
    zoomLabel.textContent = `${Math.round(k * 100 / (96 / 72))}%`; // 100% = the paper size on screen
    pageEls.forEach((p, i) => { const [w, hgt] = sizeOf(i); p.style.width = `${Math.round(w * k)}px`; p.style.height = `${Math.round(hgt * k)}px`; });
  };
  for (let i = 0; i < N; i++) {
    const p = h('div.pv-page', { dataset: { n: i + 1 } }, h('span.pv-label', String(i + 1)));
    pageEls.push(p);
    scroller.append(p);
  }

  // drawing: at most two pages at once, nearest to the view first
  const visible = new Set();
  let running = 0;
  const pump = () => {
    if (!ctx.alive()) return;
    while (running < 2) {
      const want = [...visible].filter(i => state[i].drawnGen !== gen && state[i].failedGen !== gen && !state[i].task).sort((a, b) => a - b);
      if (!want.length) return;
      draw(want[0]);
    }
  };
  async function draw(i) {
    const s = state[i], myGen = gen;
    running++;
    s.task = true;
    try {
      const page = await doc.getPage(i + 1);
      const vp1 = page.getViewport({ scale: 1 });
      if (!sizes[i] || sizes[i][0] !== vp1.width || sizes[i][1] !== vp1.height) { sizes[i] = [vp1.width, vp1.height]; layout(); }
      const dpr = Math.max(1, globalThis.devicePixelRatio || 1);
      let k = curScale() * dpr;
      const px = vp1.width * vp1.height * k * k;
      if (px > maxPixels()) k *= Math.sqrt(maxPixels() / px);
      const vp = page.getViewport({ scale: k });
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.floor(vp.width)); c.height = Math.max(1, Math.floor(vp.height));
      const g = c.getContext('2d', { alpha: false });
      if (!g) throw new Error('no canvas memory');
      g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
      const task = page.render({ canvasContext: g, viewport: vp, canvas: c, intent: 'display' });
      s.task = task;
      await task.promise;
      if (!ctx.alive() || myGen !== gen) { free(c); return; } // zoom changed meanwhile: a newer drawing follows
      free(s.canvas);
      s.canvas = c;
      pageEls[i].querySelector('.pv-err')?.remove();
      s.drawnGen = myGen;
      pageEls[i].append(c);
    } catch (e) {
      // not again at this zoom (a broken page would otherwise be retried without end)
      if (e?.name !== 'RenderingCancelledException') s.failedGen = myGen;
      if (e?.name !== 'RenderingCancelledException' && ctx.alive() && !pageEls[i].querySelector('.pv-err')) pageEls[i].append(h('span.pv-err', t('이 쪽을 그리지 못했어요.')));
    } finally {
      s.task = null;
      running--;
      pump();
    }
  }
  const io = new IntersectionObserver(entries => {
    for (const e of entries) { const i = +e.target.dataset.n - 1; e.isIntersecting ? visible.add(i) : visible.delete(i); }
    // free the canvases of pages far from the view (a 300-page document would hold gigabytes)
    if (visible.size) {
      const lo = Math.min(...visible) - KEEP_NEAR, hi = Math.max(...visible) + KEEP_NEAR;
      state.forEach((s, i) => { if ((i < lo || i > hi) && s.canvas) { free(s.canvas); s.canvas = null; s.drawnGen = -1; } });
    }
    pump();
  }, { root: scroller, rootMargin: '400px 0px' });
  pageEls.forEach(p => io.observe(p));

  function setZoom(k) {
    const top = scroller.scrollTop / Math.max(1, scroller.scrollHeight); // keep the same place in the document
    zoom = k ? Math.min(8, Math.max(0.15, k)) : 0;
    gen++;
    layout();
    scroller.scrollTop = top * scroller.scrollHeight;
    pump(); // the old drawing stays (stretched) until the sharp one replaces it
  }
  // the page number: the page at the top edge of the view (binary search over the page positions)
  let numRaf = 0;
  scroller.addEventListener('scroll', () => {
    if (numRaf) return;
    numRaf = requestAnimationFrame(() => {
      numRaf = 0;
      const y = scroller.scrollTop + 24;
      let lo = 0, hi = N - 1;
      while (lo < hi) { const m = (lo + hi + 1) >> 1; if (pageEls[m].offsetTop <= y) lo = m; else hi = m - 1; }
      if (document.activeElement !== pageInput) pageInput.value = lo + 1;
    });
  }, { passive: true });
  pageInput.addEventListener('change', () => {
    const n = Math.min(N, Math.max(1, Math.round(+pageInput.value) || 1));
    scroller.scrollTop = pageEls[n - 1].offsetTop - 16;
    pageInput.value = n;
  });
  // fit-width follows the window size
  let lastW = 0;
  const ro = new ResizeObserver(() => { if (!zoom && scroller.clientWidth !== lastW) { lastW = scroller.clientWidth; gen++; layout(); pump(); } });
  ro.observe(scroller);
  layout();
  ctx.onGone(() => {
    io.disconnect(); ro.disconnect();
    for (const s of state) { if (s.task?.cancel) s.task.cancel(); if (s.canvas) s.canvas.width = s.canvas.height = 0; }
    closePdf(doc);
  });
  return { pages: N };
}

/* ───────────── per format ───────────── */

async function previewPdf(it, el, ctx) {
  const bytes = new Uint8Array(await it.blob.arrayBuffer());
  try {
    await pdfViewer(bytes, el, ctx);
  } catch (e) {
    if (e?.name === 'PasswordError' || /암호/.test(e?.message)) {
      const { ask } = await import('../ui.js');
      const pw = await ask('암호가 걸린 PDF예요. 미리 보려면 암호를 넣어 주세요.');
      if (!pw || !ctx.alive()) return msg(el, '암호가 걸린 PDF예요.');
      try { await pdfViewer(bytes, el, ctx, { password: pw }); } catch (e2) { msg(el, e2.message, 'p.flag.danger'); }
      return;
    }
    msg(el, e.message || String(e), 'p.flag.danger');
  }
}

async function previewHwp(it, el, ctx) {
  msg(el, '한글 문서를 쪽 모양대로 그리는 중…');
  const bytes = new Uint8Array(await it.blob.arrayBuffer());
  try {
    // its own engine, ended when the window closes (the converter's stays free)
    const { workerClient } = await import('./worker-rpc.js');
    const rpc = workerClient(new URL('../workers/rhwp.worker.js', import.meta.url), '한글 쪽 모양');
    ctx.onGone(() => rpc.abort());
    const r = await rpc.call({ bytes: bytes.slice(), opts: { title: it.name } });
    rpc.abort();
    if (!ctx.alive()) return;
    await pdfViewer(r.bytes, el, ctx);
    return;
  } catch (e) {
    if (!ctx.alive()) return;
    console.warn('preview: rhwp failed, showing text', e);
  }
  // the layout engine could not open it: the text, as the HWP → 텍스트 tool gives it
  try {
    const [{ hwpClient }, { docToText }] = await Promise.all([import('./hwp-client.js'), import('../ops/docs.js')]);
    const doc = await hwpClient.parse(bytes);
    if (!ctx.alive()) return;
    el.replaceChildren(h('p.hint', t('쪽 모양 엔진이 이 문서를 못 열어서 글자만 보여 줘요.')), h('pre', text(docToText(doc, 'txt'))));
  } catch (e) {
    if (ctx.alive()) msg(el, e.message || String(e), 'p.flag.danger');
  }
}

/* Office: the text at once, then the real pages from the engine */
const OFFICE = { docx: 'w', docm: 'w', xlsx: 'x', xlsm: 'x', pptx: 'p', doc: 'o', xls: 'o', ppt: 'o', odt: 'o', ods: 'o', odp: 'o', rtf: 'o' };
const PARA_CAP = 3000;
/** Word: only what is printed — <w:t> runs, tabs, line breaks (not field codes, deleted text or positions) */
const runText = xml => [...xml.matchAll(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>|<w:tab\/>|<w:br\/>|<w:cr\/>/g)]
  .map(m => m[0].startsWith('<w:tab') ? '\t' : m[1] == null ? '\n' : xmlText(m[1])).join('');
const xmlText = s => s.replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).replace(/&amp;/g, '&');

async function zipTexts(blob, want) {
  const { readZip, extractEntry } = await import('../core/zip.js');
  const z = await readZip(blob);
  const out = {};
  for (const e of z.entries) {
    if (!want(e.path)) continue;
    if (e.usize > 40 * 2 ** 20) throw new Error('too big for the quick look'); // the real pages still come
    out[e.path] = new TextDecoder().decode(await extractEntry(blob, e));
  }
  return out;
}
/** Quick look inside an OOXML file (no engine): Word paragraphs and tables, Excel's first sheet, slide text. */
export async function officeQuick(blob, kind) {
  if (kind === 'w') {
    const f = await zipTexts(blob, p => p === 'word/document.xml');
    const xml = f['word/document.xml'] || '';
    const blocks = [];
    const body = xml.replace(/<w:tbl>[\s\S]*?<\/w:tbl>/g, m => `\u0000T${blocks.push({ table: [...m.matchAll(/<w:tr[ >][\s\S]*?<\/w:tr>/g)].slice(0, 300).map(r => [...r[0].matchAll(/<w:tc>[\s\S]*?<\/w:tc>/g)].slice(0, COL_CAP).map(c => c[0].split(/<\/w:p>/).map(runText).join('\n').trim())) }) - 1}\u0000`);
    const parts = [];
    for (const seg of body.split(/\u0000/)) {
      if (/^T\d+$/.test(seg)) { parts.push(blocks[+seg.slice(1)]); continue; }
      for (const p of seg.matchAll(/<w:p[ >][\s\S]*?<\/w:p>/g)) {
        parts.push({ p: runText(p[0]) });
        if (parts.length >= PARA_CAP) return parts;
      }
    }
    return parts;
  }
  if (kind === 'x') {
    const f = await zipTexts(blob, p => p === 'xl/sharedStrings.xml' || p === 'xl/workbook.xml' || /^xl\/worksheets\/sheet1\.xml$/.test(p));
    const shared = [...(f['xl/sharedStrings.xml'] || '').matchAll(/<si>([\s\S]*?)<\/si>/g)].map(m => xmlText(m[1]));
    const rows = [];
    for (const r of (f['xl/worksheets/sheet1.xml'] || '').matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)) {
      const row = [];
      for (const c of r[1].matchAll(/<c ([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const ref = /r="([A-Z]+)\d+"/.exec(c[1])?.[1];
        const col = ref ? [...ref].reduce((s, ch) => s * 26 + ch.charCodeAt(0) - 64, 0) - 1 : row.length;
        if (col >= COL_CAP) continue; // far-right cells (often style only): not in the quick look
        const v = /<v>([\s\S]*?)<\/v>/.exec(c[2] || '')?.[1];
        const tt = /t="(\w+)"/.exec(c[1])?.[1];
        const f = /<f(?:\s[^>]*)?>([^<]*)<\/f>/.exec(c[2] || '')?.[1]; // a formula with no saved result: show it
        row[col] = tt === 's' ? shared[+v] ?? '' : tt === 'inlineStr' ? xmlText(c[2] || '') : v != null ? xmlText(v) : f ? '=' + xmlText(f) : '';
        if (rows.length > 300) break;
      }
      rows.push(Array.from(row, x => x ?? ''));
      if (rows.length >= 300) break;
    }
    const sheet = /<sheet [^>]*name="([^"]*)"/.exec(f['xl/workbook.xml'] || '')?.[1];
    return [{ sheet: sheet ? xmlText(sheet) : '', table: rows }];
  }
  if (kind === 'p') {
    const f = await zipTexts(blob, p => /^ppt\/slides\/slide\d+\.xml$/.test(p));
    return Object.keys(f).sort((a, b) => +a.match(/(\d+)\.xml/)[1] - +b.match(/(\d+)\.xml/)[1])
      .map((k, i) => ({ slide: i + 1, lines: [...f[k].matchAll(/<a:p>([\s\S]*?)<\/a:p>/g)].map(m => xmlText(m[1])).filter(Boolean) }));
  }
  return [];
}

function quickNode(parts) {
  const table = rows => h('div.pv-tablewrap', h('table.pv-table', rows.slice(0, 300).map(r => h('tr', r.map(c => h('td', text(c)))))));
  return h('div.pv-doc', parts.map(b => b.table && b.sheet !== undefined ? [b.sheet ? h('h3', text(b.sheet)) : null, table(b.table)]
    : b.table ? table(b.table)
    : b.slide ? h('section.pv-slide', h('h3', t('{0}번 슬라이드', { 0: b.slide })), b.lines.map(l => h('p', text(l))))
    : b.p.trim() ? h('p', text(b.p)) : null));
}

async function previewOffice(it, el, ctx) {
  const kind = OFFICE[it.det.ext];
  const quick = h('div');
  const status = h('div.pv-status');
  el.replaceChildren(status, quick);
  if (kind !== 'o' && it.blob.size <= 30 * 2 ** 20) {
    try {
      const parts = await officeQuick(it.blob, kind);
      if (!ctx.alive()) return;
      quick.replaceChildren(parts.length ? quickNode(parts) : h('p.hint', t('글자가 없는 문서예요.')));
    } catch (e) { console.warn('preview: quick office read failed', e); }
  }
  const { officeReady, convertOffice } = await import('./office.js');
  if (!ctx.alive()) return;
  const ready = officeReady();
  if (!ready.ok) { status.replaceChildren(h('p.hint', raw(t(ready.why)))); return; }
  const real = async () => {
    status.replaceChildren(h('p.hint', t('실제 모양으로 그리는 중… (처음 한 번은 오피스 엔진 약 77 MB를 받아요)')));
    const ac = new AbortController();
    ctx.onGone(() => ac.abort());
    try {
      const pdf = await convertOffice(new Uint8Array(await it.blob.arrayBuffer()), { from: it.det.ext, to: 'pdf', name: it.name },
        { signal: ac.signal, onProgress: m => { if (ctx.alive()) status.replaceChildren(h('p.hint', raw(t(m)))); } });
      if (!ctx.alive()) return;
      const holder = h('div', { hidden: true }); // shown only once the pages are there
      el.append(holder);
      await pdfViewer(pdf, holder, ctx);
      if (!ctx.alive()) return;
      holder.hidden = false;
      el.replaceChildren(holder);
    } catch (e) {
      if (ctx.alive() && e?.name !== 'AbortError') status.replaceChildren(h('p.flag.danger', raw(t(e.message || String(e)))));
    }
  };
  // on a PC the real pages come by themselves; on a phone only when asked (a large first download)
  if (isPhone() || it.blob.size > 50 * 2 ** 20) status.replaceChildren(h('button.btn', { type: 'button', onclick: real }, t('실제 모양으로 보기')));
  else real();
}

async function previewImage(it, el, ctx) {
  const d = it.det;
  let src, w, hgt;
  if (['png', 'jpg', 'gif', 'webp', 'bmp', 'svg', 'ico', 'avif'].includes(d.ext)) {
    src = previewUrl(new Blob([it.blob], { type: d.mime }));
  } else {
    msg(el, '그림을 푸는 중…');
    try {
      const { decodeImage } = await import('./images.js');
      const c = await decodeImage(it.blob, d.ext);
      if (!ctx.alive()) return;
      const png = await new Promise(r => c.toBlob(r, 'image/png'));
      src = previewUrl(png);
    } catch (e) { return msg(el, e.message || String(e), 'p.flag.danger'); }
  }
  const img = h('img.pv-img', { src, alt: raw(it.name), decoding: 'async' });
  const size = h('span.pv-size', '');
  let actual = false;
  const toggle = h('button.btn.ghost.small', { type: 'button', onclick: () => { actual = !actual; wrap.classList.toggle('actual', actual); toggle.textContent = actual ? t('화면에 맞춤') : t('원래 크기'); } }, t('원래 크기'));
  const wrap = h('div.pv-imgwrap', { tabindex: '0', role: 'region', 'aria-label': t('그림 미리보기') }, img);
  el.replaceChildren(h('div.pv-bar', size, h('span.pv-gap'), toggle), wrap);
  await img.decode().catch(() => {});
  if (!ctx.alive()) return;
  w = img.naturalWidth; hgt = img.naturalHeight;
  if (w) size.textContent = `${w.toLocaleString()} × ${hgt.toLocaleString()} px`;
}

async function previewArchive(it, el, ctx) {
  // .gz/.xz/… hold one stream: listing means unpacking it all
  if (['gz', 'tgz', 'bz2', 'xz', 'zst', 'lzma', 'z'].includes(it.det.ext) && it.blob.size > 100 * 2 ** 20) {
    return msg(el, "큰 단일 압축 파일은 목록을 보려면 전부 풀어야 해요. '압축 풀기'를 써 주세요.");
  }
  msg(el, '목록을 읽는 중…');
  try {
    const { openArchive } = await import('../core/archive.js');
    const a = await openArchive(it.blob, it.det, { name: it.name });
    if (!ctx.alive()) return;
    const files = a.entries.filter(e => !e.isDir);
    const total = files.reduce((s, e) => s + (e.usize || 0), 0);
    const CAP = 500;
    put(el, 
      h('p.pv-sum', t('파일 {0}개, 풀면 {1}', { 0: files.length.toLocaleString(), 1: humanSize(total) }), a.encrypted ? h('span.flag', t('암호 걸림')) : null),
      h('div.pv-tablewrap', h('table.pv-table.pv-list',
        h('thead', h('tr', h('th', t('이름')), h('th', t('크기')))),
        h('tbody', a.entries.slice(0, CAP).map(e => h('tr', h('td', text(showBidi(e.path) + (e.isDir ? '/' : ''))), h('td', e.isDir ? '' : humanSize(e.usize || 0))))))),
      a.entries.length > CAP ? h('p.hint', t('앞의 {0}개만 보여 줘요.', { 0: CAP })) : null,
    );
  } catch (e) {
    if (ctx.alive()) msg(el, e.message || String(e), e?.name === 'PasswordError' ? 'p.hint' : 'p.flag.danger');
  }
}

async function previewCsv(it, el, ctx) {
  const X = await import('../core/xlsx.js');
  const cut = it.blob.size > 2 * 2 ** 20;
  const s = (await readText(it.blob, 2 * 2 ** 20)).replace(/^\uFEFF/, '');
  if (!ctx.alive()) return;
  const all = X.parseCsv(s, it.det.ext === 'tsv' ? '\t' : X.sniffDelimiter(s));
  const rows = all.slice(0, 300);
  const wide = rows.some(r => r.length > COL_CAP);
  put(el, h('div.pv-tablewrap', h('table.pv-table', rows.map(r => h('tr', r.slice(0, COL_CAP).map(c => h('td', text(c))))))),
    cut || all.length > 300 ? h('p.hint', t('앞의 {0}줄만 보여 줘요.', { 0: rows.length })) : null,
    wide ? h('p.hint', t('앞의 {0}칸만 보여 줘요.', { 0: COL_CAP })) : null);
}

async function previewJson(it, el, ctx) {
  const s = await readText(it.blob, 2 * 2 ** 20);
  if (!ctx.alive()) return;
  if (it.blob.size > 2 * 2 ** 20) return put(el, h('p.hint', t('앞부분 2 MB만 보여 줘요.')), h('pre', text(s)));
  let out = s;
  try { out = JSON.stringify(JSON.parse(s), null, 2); } catch { /* not complete JSON: as it is */ }
  el.replaceChildren(h('pre', text(out)));
}

const ext = it => it.det?.ext;
/** The renderers, in order: basic.js tries these before its own plain ones. */
export const VIEWERS = [
  { accepts: it => ext(it) === 'pdf', render: previewPdf },
  { accepts: it => ['hwp', 'hwpx'].includes(ext(it)) && it.det.detail !== 'hwp3', render: previewHwp },
  { accepts: it => !!OFFICE[ext(it)], render: previewOffice },
  { accepts: it => it.det?.kind === 'image' && ['png', 'jpg', 'gif', 'webp', 'bmp', 'svg', 'ico', 'avif', 'heic', 'heif'].includes(ext(it)), render: previewImage },
  { accepts: it => ['csv', 'tsv'].includes(ext(it)), render: previewCsv },
  { accepts: it => ext(it) === 'json', render: previewJson },
  { accepts: it => it.det?.kind === 'archive', render: previewArchive },
];
