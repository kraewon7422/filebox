// App shell: the tray (items), the tools panel, running ops, downloads.
import { detect, extMismatch } from './core/detect.js';
import { humanSize } from './core/bytes.js';
import { OPS, GROUPS, opsFor, defaults, Cancelled, ANNOTATORS } from './ops/registry.js';
import './ops/index.js';
import { renderPreview } from './ops/basic.js';
import { h, text, icon, toast, downloadBlob, openSheet, ask, askHook } from './ui.js';
import { t, tr, applyStatic, setLang, getLang } from './i18n.js';
import { writeZip } from './core/zip.js';
import { openRecipes, runRecipe } from './recipes.js';
import { initThemeMenu, setTheme, getTheme } from './theme.js';
/** v14: the running job, for the busy sign (see busyStart) */
const busy = { title: null, opId: null, frac: null, msg: '', t0: 0, timer: 0, shownPct: -1 };

const $ = s => document.querySelector(s);
const state = { items: [], sel: new Set(), nextId: 1, running: null, activeOp: null };

/* ───────────── items ───────────── */
async function addFiles(list, { from = null, note = null, select = true } = {}) {
  const added = [...list].map(f => {
    const blob = f.blob || f;
    const name = f.name || f.path || blob.name || '이름없음';
    return { id: state.nextId++, name, blob, det: null, from, note: f.note || note, head: f.head };
  });
  // detection reads a few bytes of each file: overlap 8 of them (the order of the list is kept)
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(8, added.length) }, async () => {
    while (next < added.length) {
      const it = added[next++];
      try { it.det = await detect(it.blob, it.name, it.head); } catch (e) { it.det = { ext: '', kind: 'unknown', label: '판별 실패', mime: '' }; }
      delete it.head; // only for detection: do not keep 4 KB per file alive
    }
  }));
  state.items.push(...added);
  if (select && added.length) { state.sel = new Set(added.map(x => x.id)); }
  render();
  annotate(added);
  return added;
}

/** Background checks (archive risk scan …). Re-render when each finishes. */
function annotate(items) {
  for (const it of items) {
    it.annotating = ANNOTATORS.length > 0;
    const seen = () => [it.flags, it.meta, it.det, it.note, it.name];
    const before = seen();
    Promise.allSettled(ANNOTATORS.map(fn => fn(it, { items: () => state.items }))).then(rs => {
      for (const r of rs) if (r.status === 'rejected') console.warn('annotate', it.name, r.reason);
      it.annotating = false;
      // v9.3: redraw only when a check changed what the row shows (600 unpacked text files used to cost 600 redraws)
      if (state.items.includes(it) && seen().some((v, k) => v !== before[k])) renderSoon();
    });
  }
}

function removeItems(ids) {
  for (const it of state.items) if (ids.has(it.id) && it.thumb) { URL.revokeObjectURL(it.thumb); it.thumb = null; }
  state.items = state.items.filter(it => !ids.has(it.id));
  for (const id of ids) state.sel.delete(id);
  render();
}

const selected = () => state.items.filter(it => state.sel.has(it.id));

/* ───────────── render ───────────── */
// Background checks finish one by one; redrawing the whole list for each made adding N files cost N² rows.
// They ask for one redraw per frame instead.
let soon = 0;
function renderSoon() {
  if (soon) return;
  soon = requestAnimationFrame(() => { soon = 0; render(); });
}
function render() {
  if (soon) { cancelAnimationFrame(soon); soon = 0; }
  const list = $('#items');
  list.replaceChildren(...state.items.map(itemRow));
  $('#empty').hidden = state.items.length > 0;
  document.body.classList.toggle('has-items', state.items.length > 0);
  const n = state.sel.size;
  $('#dlSel').disabled = !n; $('#rmSel').disabled = !n;
  $('#dlSel').textContent = n > 1 ? t('{n}개 저장', { n }) : t('저장');
  $('#jump').hidden = !n;
  $('#jumpBtn').textContent = t('도구 보기 ({n})', { n });
  $('#selAll').checked = n > 0 && n === state.items.length;
  $('#selAll').indeterminate = n > 0 && n < state.items.length;
  renderTools();
}

/* v13: small pictures in the list — images and the first page of a PDF, drawn sharp for the screen */
const THUMB_IMG = new Set(['png', 'jpg', 'gif', 'webp', 'bmp', 'avif', 'ico']);
const thumbable = it => !it.thumbTried && it.det && ((it.det.kind === 'image' && THUMB_IMG.has(it.det.ext) && it.blob.size <= 40 * 2 ** 20)
  || (it.det.ext === 'pdf' && it.blob.size <= 60 * 2 ** 20));
const thumbQueue = [];
let thumbsRunning = 0;
function queueThumb(it) {
  if (!thumbable(it)) return;
  it.thumbTried = true;
  thumbQueue.push(it);
  pumpThumbs();
}
async function pumpThumbs() {
  while (thumbsRunning < 2 && thumbQueue.length) {
    const it = thumbQueue.shift();
    if (!state.items.includes(it)) continue;
    thumbsRunning++;
    makeThumb(it).then(url => {
      if (!url) return;
      if (!state.items.includes(it)) { URL.revokeObjectURL(url); return; }
      it.thumb = url;
      const ext = document.querySelector(`.item[data-id="${it.id}"] .ext`);
      if (ext) setThumb(ext, it);
    }).catch(e => console.warn('thumbnail', it.name, e)).finally(() => { thumbsRunning--; pumpThumbs(); });
  }
}
async function makeThumb(it) {
  const side = Math.round(48 * Math.min(3, Math.max(1, devicePixelRatio || 1)));
  let src;
  if (it.det.ext === 'pdf') {
    const P = await import('./lib/pdfjs.js');
    const doc = await P.openPdf(new Uint8Array(await it.blob.arrayBuffer()));
    try {
      const pg = await doc.getPage(1);
      const vp = pg.getViewport({ scale: 1 });
      src = (await P.renderPage(doc, 1, { scale: side / Math.max(vp.width, vp.height) })).canvas;
    } finally { P.closePdf(doc); }
  } else {
    const bmp = await createImageBitmap(it.blob);
    const k = side / Math.min(bmp.width, bmp.height); // cover: the short side fills the square
    src = document.createElement('canvas');
    src.width = Math.max(1, Math.round(bmp.width * Math.min(1, k))); src.height = Math.max(1, Math.round(bmp.height * Math.min(1, k)));
    const g = src.getContext('2d'); g.imageSmoothingQuality = 'high';
    g.drawImage(bmp, 0, 0, src.width, src.height); bmp.close();
  }
  const blob = await new Promise(r => src.toBlob(r, 'image/webp', 0.9));
  return blob ? URL.createObjectURL(blob) : null;
}
function setThumb(ext, it) {
  ext.classList.add('has-thumb');
  ext.classList.toggle('doc', it.det.ext === 'pdf');
  if (!ext.querySelector('img')) ext.append(h('img', { src: it.thumb, alt: '', decoding: 'async' }));
}

function itemRow(it) {
  const d = it.det;
  const mm = extMismatch(it.name, d);
  const flags = [];
  if (mm) flags.push(h('span.flag.danger', t('확장자 불일치: 실제 .{ext}', { ext: mm.expected })));
  if (d.kind === 'executable') flags.push(h('span.flag', '실행 파일'));
  if (d.detail === 'broken') flags.push(h('span.flag.danger', '손상됨'));
  if (d.detail === 'distribution') flags.push(h('span.flag', '배포용 문서'));
  if (d.detail === 'hwp3') flags.push(h('span.flag', '구버전 한글'));
  if (it.flags) for (const [lvl, msg] of it.flags) flags.push(h(`span.flag${lvl === 'warn' ? '' : `.${lvl}`}`, msg));
  const cb = h('input', { type: 'checkbox', checked: state.sel.has(it.id), 'aria-label': t('{name} 선택', { name: it.name }),
    onchange: e => { e.target.checked ? state.sel.add(it.id) : state.sel.delete(it.id); render(); } });
  return h('li.item', { class: state.sel.has(it.id) ? 'item sel' : 'item', dataset: { id: it.id } },
    cb,
    (() => { const ext = h('span.ext', { dataset: { kind: d.kind } }, h('span.ext-t', d.ext || '?')); if (it.thumb) setThumb(ext, it); else queueThumb(it); return ext; })(),
    h('div.item-main',
      h('div.item-name', text(it.name.replace(/[\u202A-\u202E\u2066-\u2069]/g, c => `⟦U+${c.charCodeAt(0).toString(16).toUpperCase()}⟧`))),
      h('div.item-meta', h('span', d.label), h('span', humanSize(it.blob.size)),
        it.from ? h('span.from', '← ', text(it.from)) : null, it.note ? h('span.from', it.note) : null)),
    h('div.item-actions',
      h('button.icon-btn', { type: 'button', title: t('미리보기'), 'aria-label': t('{name} 미리보기', { name: it.name }), onclick: () => runView(OPS.find(o => o.id === 'inspect'), [it]) }, icon('eye')),
      h('button.icon-btn', { type: 'button', title: t('저장'), 'aria-label': t('{name} 저장', { name: it.name }), onclick: () => downloadBlob(it.blob, it.name) }, icon('download')),
      h('button.icon-btn', { type: 'button', title: t('목록에서 빼기'), 'aria-label': t('{name} 목록에서 빼기', { name: it.name }), onclick: () => removeItems(new Set([it.id])) }, icon('x'))),
    flags.length ? h('div.flags', flags) : null,
  );
}

function renderTools() {
  const items = selected();
  const tools = $('#tools');
  const ops = opsFor(items);
  const preview = !items.length; // nothing picked: show the whole toolbox, dimmed
  $('#panelHint').textContent = !state.items.length ? t('파일을 올리고 고르면 쓸 수 있는 도구만 남습니다.')
    : !items.length ? t('파일을 하나 이상 고르세요.')
    : t('{n}개 선택. 쓸 수 있는 도구 {m}개', { n: items.length, m: ops.length });
  if (state.activeOp && !ops.includes(state.activeOp)) closeForm();
  tools.replaceChildren(...GROUPS.map(g => {
    const os = (preview ? OPS : ops).filter(o => o.group === g);
    if (!os.length) return null;
    return h('section.drawer',
      h('header.drawer-front', h('span.handle', { 'aria-hidden': 'true' }), h('h3', t(g)), h('span.count', String(os.length))),
      h('ul', os.map(o => {
        let sug = false;
        if (!preview) try { sug = !!o.suggest?.(items); } catch { /* ignore */ }
        return h('li', h('button.tool', {
          type: 'button', class: sug ? 'tool suggest' : 'tool', dataset: { op: o.id },
          'aria-disabled': preview && !o.standalone ? 'true' : null, 'aria-current': state.activeOp === o ? 'true' : null,
          'aria-busy': busy.title && busy.opId === o.id ? 'true' : null,
          onclick: () => preview && !o.standalone ? toast(t('먼저 작업대에서 파일을 고르세요.')) : openOp(o),
        }, icon(o.icon || 'box', 'ti'), h('b', t(o.title), busy.title && busy.opId === o.id ? h('em.running', t('도는 중')) : null), h('span', t(o.desc)), h('i', { 'aria-hidden': 'true' }, '›')));
      })));
  }).filter(Boolean));
}

/* ───────────── op form + running ───────────── */
function closeForm() { const had = state.activeOp; state.activeOp = null; $('#opForm').hidden = true; $('#opForm').replaceChildren(); if (had) renderTools(); }

function openOp(op, { keep = null, scroll = true } = {}) {
  const items = selected();
  if (op.view && !op.run) return runView(op, items);
  state.activeOp = op;
  const form = $('#opForm');
  const p = keep || localDefaults(op);
  const fields = op.params.map(x => field(x, p));
  form.replaceChildren(
    h('h3', { tabindex: '-1' }, t(op.title)), h('p.desc', t(op.desc)), ...fields,
    h('div.row-end',
      h('button.btn.ghost', { type: 'button', onclick: closeForm }, t('닫기')),
      op.view ? h('button.btn', { type: 'button', onclick: () => runView(op, items) }, t('미리 보며 하기')) : null,
      h('button.btn.primary', { type: 'submit' }, t('실행'))),
  );
  form.hidden = false;
  form.onsubmit = e => { e.preventDefault(); runOp(op, selected(), readForm(op)); };
  // fields that only matter for one choice of another field (param.when = { key: value })
  const syncWhen = () => {
    const now = readForm(op);
    for (const x of op.params) if (x.when) {
      const el = document.getElementById(`f-${x.key}`)?.closest('label');
      if (el) el.hidden = !Object.entries(x.when).every(([k, v]) => [].concat(v).some(w => String(now[k]) === String(w)));
    }
  };
  if (op.params.some(x => x.when)) { form.onchange = syncWhen; syncWhen(); } else form.onchange = null;
  renderTools();
  if (scroll) { form.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); form.querySelector('h3').focus({ preventScroll: true }); }
}

/** Defaults, with Korean sample text ("대외비", "묶음.zip") in the current language. */
function localDefaults(op) {
  const p = defaults(op);
  for (const x of op.params) if (x.type === 'text' && typeof p[x.key] === 'string') p[x.key] = tr(p[x.key]);
  return p;
}

function field(x, p) {
  const id = `f-${x.key}`;
  const v = p[x.key];
  let input;
  if (x.type === 'select') input = h('select', { id, name: x.key }, x.options.map(([val, lab]) => h('option', { value: val, selected: String(val) === String(v) }, lab)));
  else if (x.type === 'checkbox') return h('label.field.inline', { for: id }, h('input', { id, name: x.key, type: 'checkbox', checked: !!v }), h('span', x.label), x.help ? h('small', { style: { gridColumn: '1 / -1' } }, x.help) : null);
  else if (x.type === 'textarea') input = h('textarea', { id, name: x.key, rows: 4 }, v ?? '');
  else input = h('input', { id, name: x.key, type: x.type === 'password' ? 'password' : x.type === 'number' ? 'number' : x.type === 'range' ? 'range' : 'text',
    value: v ?? '', min: x.min, max: x.max, step: x.step, autocomplete: 'off', inputmode: x.type === 'number' ? 'decimal' : null });
  return h('label.field', { for: id }, h('span', x.label), input, x.help ? h('small', x.help) : null);
}

function readForm(op) {
  const p = {};
  for (const x of op.params) {
    const el = document.getElementById(`f-${x.key}`);
    if (!el) continue;
    p[x.key] = x.type === 'checkbox' ? el.checked : x.type === 'number' || x.type === 'range' ? Number(el.value) : el.value;
  }
  return p;
}

const ctx_items = () => selected();

function makeCtx(op, ctrl) {
  const bar = $('#progress');
  const fill = bar.querySelector('.bar');
  return {
    signal: ctrl.signal,
    progress(f, msg) {
      bar.hidden = false;
      if (f == null || !Number.isFinite(f)) fill.classList.add('indet');
      else { fill.classList.remove('indet'); fill.querySelector('i').style.width = `${Math.max(0, Math.min(1, f)) * 100}%`; }
      if (msg) $('#progMsg').textContent = tr(msg);
      busyStep(f, msg);
    },
    log,
    ask,
    sheet: (title, sub) => openSheet(title, sub),
    add: (outs, fromName) => addFiles(outs, { from: fromName || t(op.title) }),
    items: () => state.items,
    remove: ids => removeItems(new Set(ids)),
    /** a view hands its choices to the tool itself: the normal run (progress, stop, results, busy sign) */
    runOp: (params, its) => runOp(op, its || ctx_items(), params),
    running: () => !!state.running,
    /** a view's slow part is over: hide the bar under the sheet */
    idle: () => { if (!state.running) bar.hidden = true; },
  };
}

async function runOp(op, items, params, { quiet = false } = {}) {
  if (state.running) { toast('다른 작업이 아직 돌고 있어요.', 'err'); return null; }
  const ctrl = new AbortController();
  state.running = ctrl;
  busyStart(t(op.title), op.id, ctrl);
  const ctx = makeCtx(op, ctrl);
  ctx.progress(null, `${op.title} 준비 중…`);
  $('#cancelBtn').onclick = () => ctrl.abort();
  const t0 = performance.now();
  try {
    const outs = await op.run(items, params, ctx);
    const from = items.length === 1 ? items[0].name : t('{0}개 파일', { 0: items.length });
    const added = outs?.length ? await addFiles(outs, { from }) : [];
    log(`${op.title}: ${added.length}개 결과 (${((performance.now() - t0) / 1000).toFixed(1)}초)`, 'ok');
    if (!quiet) toast(added.length ? `${op.title} 끝. 결과 ${added.length}개가 작업대에 올라갔어요.` : `${op.title} 끝.`);
    return added;
  } catch (e) {
    if (e instanceof Cancelled || ctrl.signal.aborted) { log(`${op.title}: 멈춤`); toast('멈췄어요.'); }
    else { console.error(e); log(`${op.title}: ${e.message}`, 'err'); toast(e.message || String(e), 'err'); }
    if (quiet) throw e;
    return null;
  } finally {
    state.running = null;
    $('#progress').hidden = true;
    busyEnd(ctrl.signal.aborted);
  }
}

/** Run a recipe on items, like a tool: progress bar, stop button, results added to the workbench at the end. */
async function runRecipeOn(recipe, items, { quiet = false } = {}) {
  if (state.running) { toast('다른 작업이 아직 돌고 있어요.', 'err'); return null; }
  if (!items.length) { toast(t('작업대에서 파일을 고르면 실행할 수 있습니다.'), 'err'); return null; }
  const ctrl = new AbortController();
  state.running = ctrl;
  $('#cancelBtn').onclick = () => ctrl.abort();
  const t0 = performance.now();
  const title = t('레시피 "{0}"', { 0: recipe.name });
  busyStart(title, null, ctrl);
  try {
    const outs = await runRecipe(recipe, items, { makeCtx: op => makeCtx(op, ctrl), log }, ctrl.signal);
    const added = outs.length ? await addFiles(outs, { from: title }) : [];
    log(t('{0}: {1}개 결과 ({2}초)', { 0: title, 1: added.length, 2: ((performance.now() - t0) / 1000).toFixed(1) }), 'ok');
    if (!quiet) toast(t('{0} 끝. 결과 {1}개가 작업대에 올라갔어요.', { 0: title, 1: added.length }));
    return added;
  } catch (e) {
    if (e instanceof Cancelled || ctrl.signal.aborted) { log(`${title}: 멈춤`); toast('멈췄어요.'); }
    else { console.error(e); log(`${title}: ${e.message}`, 'err'); toast(e.message || String(e), 'err'); }
    if (quiet) throw e;
    return null;
  } finally {
    state.running = null;
    $('#progress').hidden = true;
    busyEnd(ctrl.signal.aborted);
  }
}

/* ───────────── busy sign (v14): what is running, how far, for how long; in the tab title too ───────────── */
const appTitle = () => t('파일상자');
function busyStart(title, opId, ctrl) {
  Object.assign(busy, { title, opId, frac: null, msg: '', t0: performance.now(), etaT0: 0, shownPct: -1 });
  clearInterval(busy.timer);
  busy.timer = setInterval(renderBusy, 1000);
  $('#busyStop').onclick = () => ctrl.abort();
  document.body.classList.add('is-busy');
  $('#busy').hidden = false;
  renderBusy();
  renderTools();
}
function busyStep(f, msg) {
  if (!busy.title) return;
  const nf = f == null || !Number.isFinite(f) ? null : Math.max(0, Math.min(1, f));
  // a new file or step starts again from 0: time the remaining part from here, or the guess runs away
  if (nf != null && busy.frac != null && nf < busy.frac - 0.05) busy.etaT0 = performance.now();
  busy.frac = nf;
  if (msg) busy.msg = tr(msg);
  renderBusy(false);
}
/** "1:05" */
const mmss = s => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
function renderBusy(tick = true) {
  if (!busy.title) return;
  const el = (performance.now() - busy.t0) / 1000, f = busy.frac;
  const pct = f == null ? null : Math.floor(f * 100);
  $('#busyTitle').textContent = busy.title;
  $('#busyMsg').textContent = busy.msg && busy.msg !== busy.title ? busy.msg : '';
  // time left only once it can be guessed (some progress, a few seconds in)
  const since = (performance.now() - (busy.etaT0 || busy.t0)) / 1000;
  const left = f != null && f > 0.04 && since > 3 ? since * (1 - f) / f : null;
  $('#busyTime').textContent = [pct == null ? null : `${pct}%`, mmss(el), left == null ? null : t('약 {0} 남음', { 0: mmss(left + 0.5) })].filter(Boolean).join(' · ');
  const bar = $('#busy .busy-bar');
  bar.classList.toggle('indet', f == null);
  bar.querySelector('i').style.width = f == null ? '' : `${f * 100}%`;
  // the tab title changes only when the number does (titles are cheap, but screen readers may read them)
  const shown = pct == null ? -2 : pct;
  if (shown !== busy.shownPct || tick) {
    busy.shownPct = shown;
    document.title = `⏳ ${pct == null ? '' : `${pct}% `}${busy.title} · ${appTitle()}`;
  }
}
function busyEnd(stopped) {
  clearInterval(busy.timer);
  const title = busy.title;
  busy.title = null;
  $('#busy').hidden = true;
  document.body.classList.remove('is-busy');
  renderTools();
  // finished while the person was in another tab: say so in the title until they come back
  if (document.hidden && title) {
    document.title = `${stopped ? '■' : '✓'} ${title} ${stopped ? t('멈춤') : t('완료')} · ${appTitle()}`;
    document.addEventListener('visibilitychange', () => { if (!busy.title) document.title = appTitle(); }, { once: true });
  } else document.title = appTitle();
}
// closing or reloading the tab in the middle of a job loses it: ask first
addEventListener('beforeunload', e => { if (state.running) { e.preventDefault(); e.returnValue = ''; } });

async function runView(op, items, opts) {
  const ctrl = new AbortController();
  const ctx = makeCtx(op, ctrl);
  $('#cancelBtn').onclick = () => ctrl.abort();
  try { await op.view(items, ctx, opts); }
  catch (e) { console.error(e); log(`${op.title}: ${e.message}`, 'err'); toast(e.message, 'err'); }
  finally { if (!state.running) $('#progress').hidden = true; }
}

function log(msg, kind = '') {
  const li = h('li', { class: kind }, text(`${new Date().toLocaleTimeString('ko-KR', { hour12: false })}  ${tr(msg)}`));
  $('#logList').prepend(li);
  while ($('#logList').children.length > 60) $('#logList').lastChild.remove();
}

/* ───────────── downloads ───────────── */
async function downloadSelected() {
  const items = selected();
  if (items.length === 1) return downloadBlob(items[0].blob, items[0].name);
  const total = items.reduce((s, it) => s + it.blob.size, 0);
  if (total > 3.5 * 2 ** 30) {
    toast('합쳐서 3.5 GB가 넘어서 하나씩 받을게요.');
    for (const it of items) downloadBlob(it.blob, it.name);
    return;
  }
  const used = new Set();
  const files = [];
  for (const it of items) {
    let p = it.name;
    for (let n = 2; used.has(p); n++) p = it.name.replace(/(\.[^./]+)?$/, ` (${n})$1`);
    used.add(p);
    files.push({ path: p, data: new Uint8Array(await it.blob.arrayBuffer()) });
  }
  downloadBlob(new Blob([await writeZip(files)], { type: 'application/zip' }), `파일상자_${items.length}개.zip`);
}

/* ───────────── input: picker, drag & drop (folders too), paste ───────────── */
async function entriesToFiles(entries) {
  const out = [];
  const walk = async (entry, prefix) => {
    if (entry.isFile) {
      const f = await new Promise((res, rej) => entry.file(res, rej));
      out.push({ name: prefix + f.name, blob: f });
    } else if (entry.isDirectory) {
      const reader = entry.createReader();
      for (;;) {
        const batch = await new Promise((res, rej) => reader.readEntries(res, rej));
        if (!batch.length) break;
        for (const e of batch) await walk(e, `${prefix}${entry.name}/`);
      }
    }
  };
  for (const e of entries) if (e) await walk(e, '');
  return out;
}

function wireInput() {
  $('#file').addEventListener('change', async e => { await addFiles([...e.target.files]); e.target.value = ''; });
  let depth = 0;
  const cover = $('#dragcover');
  addEventListener('dragenter', e => { if (e.dataTransfer?.types.includes('Files')) { depth++; cover.hidden = false; } });
  addEventListener('dragleave', () => { if (--depth <= 0) { depth = 0; cover.hidden = true; } });
  addEventListener('dragover', e => e.preventDefault());
  addEventListener('drop', async e => {
    e.preventDefault(); depth = 0; cover.hidden = true;
    const dt = e.dataTransfer;
    const entries = [...(dt.items || [])].map(i => i.webkitGetAsEntry?.()).filter(Boolean);
    if (entries.some(en => en.isDirectory)) await addFiles(await entriesToFiles(entries));
    else await addFiles([...dt.files]);
  });
  addEventListener('paste', e => { const fs = [...(e.clipboardData?.files || [])]; if (fs.length) addFiles(fs); });
  $('#selAll').addEventListener('change', e => { state.sel = e.target.checked ? new Set(state.items.map(i => i.id)) : new Set(); render(); });
  $('#dlSel').addEventListener('click', downloadSelected);
  $('#rmSel').addEventListener('click', () => removeItems(new Set(state.sel)));
  // the close button and a click beside the sheet ask first, like Escape does (a view may hold unsaved work)
  document.getElementById('sheet').addEventListener('click', e => {
    if (!e.target.closest('[data-close]') && e.target.id !== 'sheet') return;
    const d = e.currentTarget;
    if (d.dispatchEvent(new Event('cancel', { cancelable: true }))) d.close();
  });
  $('#aboutBtn').addEventListener('click', about);
  $('#jumpBtn').addEventListener('click', () => $('.panel').scrollIntoView({ behavior: 'smooth', block: 'start' }));
  $('#recipesBtn').addEventListener('click', () => openRecipes({ selected, run: r => runRecipeOn(r, selected()) }));
  const net = () => { $('#net').textContent = navigator.onLine ? t('온라인') : t('오프라인'); $('#net').classList.toggle('off', !navigator.onLine); };
  addEventListener('online', net); addEventListener('offline', net); net();
  for (const b of document.querySelectorAll('[data-lang]')) b.addEventListener('click', () => setLang(b.dataset.lang));
  addEventListener('filebox:lang', () => {
    const op = state.activeOp, keep = op ? readForm(op) : null;
    net(); render();
    if (op && state.activeOp === op) openOp(op, { keep, scroll: false });
  });
}

function about() {
  const { body } = openSheet('도움말', t('파일상자 v{0}', { 0: 14 }));
  body.append(
    h('ol.steps',
      h('li', '파일이나 폴더를 작업대에 놓습니다.'),
      h('li', '파일을 고르면 쓸 수 있는 도구만 남습니다. 점이 붙은 도구는 추천 도구입니다.'),
      h('li', '결과는 작업대에 새 파일로 추가됩니다. 여러 개를 저장하면 ZIP 하나로 받습니다.')),
    h('dl.kv',
      h('dt', '처리 위치'), h('dd', '이 기기의 브라우저. 폰 ↔ PC 전송도 파일은 두 기기 사이로 바로 감.'),
      h('dt', '오프라인'), h('dd', '한 번 연 도구는 인터넷 없이 작동.'),
      h('dt', '큰 엔진'), h('dd', '영상 약 34MB, 글자 인식 약 24MB, HWP 약 30MB(+글꼴 8~20MB), 압축 약 2MB. 쓸 때 처음 한 번만 내려받음.'),
      h('dt', '오픈소스'), h('dd', h('a', { href: 'THIRD_PARTY_NOTICES.md', target: '_blank', rel: 'noopener' }, '쓰는 라이브러리와 라이선스')),
      h('dt', '만든 사람'), h('dd', 'GitHub ', h('a', { href: 'https://github.com/kraewon7422', target: '_blank', rel: 'noopener' }, '@kraewon7422'))),
  );
}

/* ───────────── offline ───────────── */
if ('serviceWorker' in navigator && location.protocol.startsWith('http') && !new URLSearchParams(location.search).has('nosw')) {
  navigator.serviceWorker.register('sw.js').catch(e => console.warn('SW', e));
  // v10: the Office engine needs a cross-origin isolated page, and on a static host (GitHub Pages) only the
  // service worker can add those headers. The very first visit is not isolated yet: when the worker takes over,
  // reload once, but never while files are on the workbench (they would be lost; the Office tool asks then).
  // Only right after opening, with nothing on screen to lose: no files, no open screen or dialog, nothing running,
  // and not a phone that came from a transfer QR code (its join code is read from the address once).
  const opened = performance.now(), fromQr = new URLSearchParams(location.search).has('join');
  // files being dropped, pasted or picked are not on the workbench yet while they are read: count the gesture
  let touched = false;
  for (const ev of ['drop', 'paste', 'change']) document.addEventListener(ev, () => { touched = true; }, { capture: true, once: true });
  if (!self.crossOriginIsolated && !navigator.serviceWorker.controller && !fromQr) {
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      const idle = !touched && !state.items.length && !state.running && !document.querySelector('dialog[open]') && performance.now() - opened < 8000;
      if (idle && !sessionStorage.getItem('fb-isolate-reload')) {
        sessionStorage.setItem('fb-isolate-reload', '1'); // once per tab: a browser that ignores the headers must not loop
        location.reload();
      }
    }, { once: true });
  }
}

applyStatic();
initThemeMenu();

// The toolbox is sticky and scrolls on its own. Its height follows where it really starts on screen (below the
// header at first, 12 px from the top once the page has scrolled), so its last drawer is always inside the window.
function fitPanel() {
  const panel = document.querySelector('.panel');
  if (!panel) return;
  const narrow = matchMedia('(max-width: 860px)'); // there the toolbox is not sticky and needs no height
  let raf = 0, last = '';
  const fit = () => {
    raf = 0;
    if (narrow.matches) return;
    const v = `${Math.max(12, Math.round(panel.getBoundingClientRect().top))}px`;
    if (v !== last) { last = v; panel.style.setProperty('--panel-top', v); } // on the panel only: no restyle of the page
  };
  const soon = () => { if (!raf) raf = requestAnimationFrame(fit); };
  addEventListener('scroll', soon, { passive: true });
  addEventListener('resize', soon);
  narrow.addEventListener('change', soon);
  new ResizeObserver(soon).observe(document.querySelector('.top') || document.body); // header wraps on narrow windows
  fit();
}
fitPanel();
wireInput();
render();

// a phone that scanned the PC's QR code opens with ?join=CODE: go straight to the transfer screen
import('./ops/transfer.js').then(({ takeJoinCode }) => {
  const join = takeJoinCode();
  if (join) runView(OPS.find(o => o.id === 'transfer'), [], { join });
});

// Test/automation hook (used by tests/e2e.mjs; harmless for users).
window.filebox = {
  state, addFiles, runOp: async (id, ids, params = {}) => {
    const op = OPS.find(o => o.id === id);
    const items = ids ? state.items.filter(it => ids.includes(it.id)) : selected();
    return runOp(op, items, { ...defaults(op), ...params }, { quiet: true });
  },
  runRecipe: (recipe, ids) => runRecipeOn(recipe, state.items.filter(it => ids.includes(it.id)), { quiet: true }),
  openView: (id, ids, opts) => runView(OPS.find(o => o.id === id), state.items.filter(it => ids.includes(it.id)), opts),
  ops: OPS, select: ids => { state.sel = new Set(ids); render(); }, remove: ids => removeItems(new Set(ids)), renderPreview, theme: { set: setTheme, get: getTheme },
  setAsk: fn => { askHook.fn = fn; }, // automation answers the questions a tool asks (a password); null = ask on screen
};
