// App shell: the tray (items), the tools panel, running ops, downloads.
import { detect, extMismatch } from './core/detect.js';
import { humanSize } from './core/bytes.js';
import { OPS, GROUPS, opsFor, defaults, Cancelled, ANNOTATORS } from './ops/registry.js';
import './ops/index.js';
import { renderPreview } from './ops/basic.js';
import { h, icon, toast, downloadBlob, openSheet, ask } from './ui.js';
import { writeZip } from './core/zip.js';

const $ = s => document.querySelector(s);
const state = { items: [], sel: new Set(), nextId: 1, running: null, activeOp: null };

/* ───────────── items ───────────── */
async function addFiles(list, { from = null, note = null, select = true } = {}) {
  const added = [];
  for (const f of list) {
    const blob = f.blob || f;
    const name = f.name || f.path || blob.name || '이름없음';
    const it = { id: state.nextId++, name, blob, det: null, from, note: f.note || note };
    try { it.det = await detect(blob, name); } catch (e) { it.det = { ext: '', kind: 'unknown', label: '판별 실패', mime: '' }; }
    state.items.push(it);
    added.push(it);
  }
  if (select && added.length) { state.sel = new Set(added.map(x => x.id)); }
  render();
  annotate(added);
  return added;
}

/** Background checks (archive risk scan …). Re-render when each finishes. */
function annotate(items) {
  for (const it of items) {
    it.annotating = ANNOTATORS.length > 0;
    Promise.allSettled(ANNOTATORS.map(fn => fn(it, { items: () => state.items }))).then(rs => {
      for (const r of rs) if (r.status === 'rejected') console.warn('annotate', it.name, r.reason);
      it.annotating = false;
      if (state.items.includes(it)) render();
    });
  }
}

function removeItems(ids) {
  state.items = state.items.filter(it => !ids.has(it.id));
  for (const id of ids) state.sel.delete(id);
  render();
}

const selected = () => state.items.filter(it => state.sel.has(it.id));

/* ───────────── render ───────────── */
function render() {
  const list = $('#items');
  list.replaceChildren(...state.items.map(itemRow));
  $('#empty').hidden = state.items.length > 0;
  document.body.classList.toggle('has-items', state.items.length > 0);
  const n = state.sel.size;
  $('#dlSel').disabled = !n; $('#rmSel').disabled = !n;
  $('#dlSel').textContent = n > 1 ? `${n}개 받기` : '받기';
  $('#jump').hidden = !n;
  $('#jumpBtn').textContent = `고른 ${n}개로 할 수 있는 일 보기`;
  $('#selAll').checked = n > 0 && n === state.items.length;
  $('#selAll').indeterminate = n > 0 && n < state.items.length;
  renderTools();
}

function itemRow(it) {
  const d = it.det;
  const mm = extMismatch(it.name, d);
  const flags = [];
  if (mm) flags.push(h('span.flag.danger', `확장자 위장? 내용은 .${mm.expected}`));
  if (d.kind === 'executable') flags.push(h('span.flag', '실행 파일'));
  if (d.detail === 'broken') flags.push(h('span.flag.danger', '손상됨'));
  if (d.detail === 'distribution') flags.push(h('span.flag', '배포용 문서'));
  if (d.detail === 'hwp3') flags.push(h('span.flag', '구버전 한글'));
  if (it.flags) for (const [lvl, msg] of it.flags) flags.push(h(`span.flag${lvl === 'warn' ? '' : `.${lvl}`}`, msg));
  const cb = h('input', { type: 'checkbox', checked: state.sel.has(it.id), 'aria-label': `${it.name} 고르기`,
    onchange: e => { e.target.checked ? state.sel.add(it.id) : state.sel.delete(it.id); render(); } });
  return h('li.item', { class: state.sel.has(it.id) ? 'item sel' : 'item', dataset: { id: it.id } },
    cb,
    h('span.ext', { dataset: { kind: d.kind } }, d.ext || '?'),
    h('div.item-main',
      h('div.item-name', it.name.replace(/[\u202A-\u202E\u2066-\u2069]/g, c => `⟦U+${c.charCodeAt(0).toString(16).toUpperCase()}⟧`)),
      h('div.item-meta', h('span', d.label), h('span', humanSize(it.blob.size)),
        it.from ? h('span.from', `← ${it.from}`) : null, it.note ? h('span.from', it.note) : null)),
    h('div.item-actions',
      h('button.icon-btn', { type: 'button', title: '미리보기', 'aria-label': `${it.name} 미리보기`, onclick: () => runView(OPS.find(o => o.id === 'inspect'), [it]) }, icon('eye')),
      h('button.icon-btn', { type: 'button', title: '받기', 'aria-label': `${it.name} 받기`, onclick: () => downloadBlob(it.blob, it.name) }, icon('download')),
      h('button.icon-btn', { type: 'button', title: '치우기', 'aria-label': `${it.name} 치우기`, onclick: () => removeItems(new Set([it.id])) }, icon('x'))),
    flags.length ? h('div.flags', flags) : null,
  );
}

function renderTools() {
  const items = selected();
  const tools = $('#tools');
  const ops = opsFor(items);
  $('#panelHint').textContent = !state.items.length ? '작업대에 파일을 올리면 쓸 수 있는 도구가 여기에 나와요.'
    : !items.length ? '파일을 하나 이상 고르세요.'
    : `고른 파일 ${items.length}개로 할 수 있는 일이에요.`;
  if (state.activeOp && !ops.includes(state.activeOp)) closeForm();
  tools.replaceChildren(...GROUPS.map(g => {
    const os = ops.filter(o => o.group === g);
    if (!os.length) return null;
    return h('section.group', h('h3', g), os.map(o => {
      let sug = false;
      try { sug = !!o.suggest?.(items); } catch { /* ignore */ }
      return h('button.tool', { type: 'button', class: sug ? 'tool suggest' : 'tool', dataset: { op: o.id }, onclick: () => openOp(o) },
        h('b', o.title), h('span', o.desc), h('i', o.view ? '열기 ›' : '›'));
    }));
  }).filter(Boolean));
}

/* ───────────── op form + running ───────────── */
function closeForm() { state.activeOp = null; $('#opForm').hidden = true; $('#opForm').replaceChildren(); }

function openOp(op) {
  const items = selected();
  if (op.view && !op.run) return runView(op, items);
  state.activeOp = op;
  const form = $('#opForm');
  const p = defaults(op);
  const fields = op.params.map(x => field(x, p));
  form.replaceChildren(
    h('h3', op.title), h('p.desc', op.desc), ...fields,
    h('div.row-end',
      h('button.btn.ghost', { type: 'button', onclick: closeForm }, '닫기'),
      op.view ? h('button.btn', { type: 'button', onclick: () => runView(op, items) }, '직접 고르기') : null,
      h('button.btn.primary', { type: 'submit' }, '실행')),
  );
  form.hidden = false;
  form.onsubmit = e => { e.preventDefault(); runOp(op, selected(), readForm(op)); };
  form.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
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

function makeCtx(op, ctrl) {
  const bar = $('#progress');
  const fill = bar.querySelector('.bar');
  return {
    signal: ctrl.signal,
    progress(f, msg) {
      bar.hidden = false;
      if (f == null || !Number.isFinite(f)) fill.classList.add('indet');
      else { fill.classList.remove('indet'); fill.querySelector('i').style.width = `${Math.max(0, Math.min(1, f)) * 100}%`; }
      if (msg) $('#progMsg').textContent = msg;
    },
    log,
    ask,
    sheet: title => openSheet(title),
    add: (outs, fromName) => addFiles(outs, { from: fromName || op.title }),
    items: () => state.items,
    remove: ids => removeItems(new Set(ids)),
  };
}

async function runOp(op, items, params, { quiet = false } = {}) {
  if (state.running) { toast('다른 작업이 아직 돌고 있어요.', 'err'); return null; }
  const ctrl = new AbortController();
  state.running = ctrl;
  const ctx = makeCtx(op, ctrl);
  ctx.progress(null, `${op.title} 준비 중…`);
  $('#cancelBtn').onclick = () => ctrl.abort();
  const t0 = performance.now();
  try {
    const outs = await op.run(items, params, ctx);
    const from = items.length === 1 ? items[0].name : `${items.length}개 파일`;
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
  }
}

async function runView(op, items) {
  const ctrl = new AbortController();
  const ctx = makeCtx(op, ctrl);
  $('#cancelBtn').onclick = () => ctrl.abort();
  try { await op.view(items, ctx); }
  catch (e) { console.error(e); log(`${op.title}: ${e.message}`, 'err'); toast(e.message, 'err'); }
  finally { if (!state.running) $('#progress').hidden = true; }
}

function log(msg, kind = '') {
  const li = h('li', { class: kind }, `${new Date().toLocaleTimeString('ko-KR', { hour12: false })}  ${msg}`);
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
  document.getElementById('sheet').addEventListener('click', e => { if (e.target.closest('[data-close]') || e.target.id === 'sheet') e.currentTarget.close(); });
  $('#aboutBtn').addEventListener('click', about);
  $('#jumpBtn').addEventListener('click', () => $('.panel').scrollIntoView({ behavior: 'smooth', block: 'start' }));
  $('#recipesBtn').addEventListener('click', () => {
    const op = OPS.find(o => o.id === 'recipes');
    if (op) runView(op, selected()); else toast('레시피는 v6에서 열려요.');
  });
  const net = () => { $('#net').textContent = navigator.onLine ? '온라인' : '오프라인'; $('#net').classList.toggle('off', !navigator.onLine); };
  addEventListener('online', net); addEventListener('offline', net); net();
}

function about() {
  const { body } = openSheet('파일상자 도움말');
  body.append(
    h('p', '파일상자는 설치 없이 브라우저에서 돌아가는 파일 도구 모음이에요. 모든 처리가 이 컴퓨터 안에서 일어나서 파일이 서버로 올라가지 않아요. 한 번 열어 두면 인터넷이 끊겨도 써요.'),
    h('ol', h('li', '파일을 작업대에 끌어다 놓아요. 폴더째 넣어도 돼요.'), h('li', '파일을 고르면 오른쪽에 쓸 수 있는 도구가 나와요. 테두리가 진한 도구가 추천이에요.'), h('li', '결과는 작업대에 새 파일로 올라가요. 받기를 누르면 저장돼요. 여러 개를 고르고 받으면 ZIP 하나로 받아요.')),
    h('p.hint', '큰 엔진(한글 변환, OCR, 영상)은 처음 쓸 때 한 번만 내려받아요.'),
  );
}

/* ───────────── offline ───────────── */
if ('serviceWorker' in navigator && location.protocol.startsWith('http') && !new URLSearchParams(location.search).has('nosw')) {
  navigator.serviceWorker.register('sw.js').catch(e => console.warn('SW', e));
}

wireInput();
render();

// Test/automation hook (used by tests/e2e.mjs; harmless for users).
window.filebox = {
  state, addFiles, runOp: async (id, ids, params = {}) => {
    const op = OPS.find(o => o.id === id);
    const items = ids ? state.items.filter(it => ids.includes(it.id)) : selected();
    return runOp(op, items, { ...defaults(op), ...params }, { quiet: true });
  },
  openView: (id, ids) => runView(OPS.find(o => o.id === id), state.items.filter(it => ids.includes(it.id))),
  ops: OPS, select: ids => { state.sel = new Set(ids); render(); }, renderPreview,
};
