// v7: tidy-up tools. Duplicate finder (on the workbench, or a whole folder on this computer) and document
// compare (HWP, PDF, text: what changed between two versions).
//
// Deleting from a folder can't be undone (no recycle bin), so it is careful on purpose:
// - nothing is deleted unless a kept copy in the same group still exists, unchanged, with the same content
//   (both are read again right before deleting);
// - every ticked file is read again too and must still have that same content;
// - the screen is locked while deleting, the button asks twice (a fast double click does not count), and
//   closing the sheet stops the work.
import { defineOp, checkCancel } from './registry.js';
import { humanSize, splitName } from '../core/bytes.js';
import { h, toast, raw, readText, downloadBlob } from '../ui.js';
import { t } from '../i18n.js';

const lazy = { dupes: () => import('../core/dupes.js'), diff: () => import('../core/diff.js'), pdfjs: () => import('../lib/pdfjs.js') };
const MAX_FILES = 100_000;
const GROUP_CAP = 500; // groups shown at once
// folders never walked: version control, packages, Windows system folders
const SKIP_DIRS = /^(\.git|\.svn|\.hg|node_modules|\$recycle\.bin|system volume information|__pycache__|\.venv|venv)$/i;

/* ───────────── duplicates ───────────── */

defineOp({
  id: 'dupes', group: '정리', icon: 'copies', title: '중복 파일 찾기',
  desc: '내용이 같은 파일을 찾아 정리. 폴더 통째로도',
  standalone: true, // usable with nothing chosen: it can scan a folder
  accepts: () => true,
  view: dupesView,
});

/** Every file under a folder picked with the File System Access API. Unreadable parts are skipped and counted. */
async function walkDir(dir, w, prefix = '', out = [], skipped = { n: 0 }) {
  let it;
  try { it = dir.entries(); } catch { skipped.n++; return { out, skipped }; }
  try {
    for await (const [name, handle] of it) {
      if (w.signal.aborted) throw new DOMException('cancelled', 'AbortError');
      if (out.length >= MAX_FILES) break;
      const path = prefix + name;
      if (handle.kind === 'directory') {
        if (SKIP_DIRS.test(name)) continue;
        await walkDir(handle, w, `${path}/`, out, skipped);
      } else {
        try {
          const f = await handle.getFile();
          out.push({ path, size: f.size, lastModified: f.lastModified, handle, parent: dir, name });
        } catch { skipped.n++; }
        if (out.length % 200 === 0) w.say(null, t('파일 목록 읽는 중: {0}개', { 0: out.length }));
      }
    }
  } catch (e) { if (e?.name === 'AbortError') throw e; skipped.n++; } // a protected folder
  return { out, skipped };
}

async function dupesView(items, ctx) {
  const { body, close, alive, onGone } = ctx.sheet('중복 파일 찾기');
  const canPick = typeof window.showDirectoryPicker === 'function';
  const pool = items.length >= 2 ? items : ctx.items();
  let job = null;                 // the running scan or delete (its AbortController)
  onGone(() => job?.abort());     // closing the sheet stops it
  const folderIn = h('input', { type: 'file', webkitdirectory: '', multiple: true, hidden: true, onchange: () => {
    const files = [...folderIn.files];
    folderIn.value = '';
    if (files.length) scan('input', files.map(f => ({ path: f.webkitRelativePath || f.name, size: f.size, lastModified: f.lastModified, file: f })));
  } });

  /** Run slow work with its status and a stop button inside the sheet (the page's own bar is behind it). */
  async function busy(msg, fn, { before = null } = {}) {
    const ctrl = new AbortController();
    const stop = () => ctrl.abort();
    ctx.signal.addEventListener('abort', stop, { once: true });
    job = ctrl;
    const fill = h('i');
    const label = h('span', msg);
    const line = h('div.busy-line', { role: 'status' }, h('div.bar', fill), label, h('button.btn.small', { type: 'button', id: 'dupeStop', onclick: stop }, '중지'));
    if (before) { before.before(line); line.scrollIntoView({ block: 'nearest' }); } else body.replaceChildren(line);
    const say = (f, m) => {
      if (m) label.textContent = m;
      fill.parentElement.classList.toggle('indet', f == null);
      if (f != null) fill.style.width = `${Math.round(f * 100)}%`;
    };
    try { return await fn({ signal: ctrl.signal, say }); }
    finally { ctx.signal.removeEventListener('abort', stop); if (job === ctrl) job = null; line.remove(); ctx.idle(); }
  }
  const stopped = e => e?.name === 'AbortError';

  function start() {
    body.replaceChildren(
      h('p.hint', '크기가 같은 파일만 골라 내용을 비교합니다. 이름이 달라도 내용이 같으면 찾습니다.'),
      h('div.dupe-sources',
        h('button.btn.primary', { type: 'button', id: 'dupeWork', disabled: pool.length < 2, onclick: () => scan('work', pool.map(it => ({ path: it.name, size: it.blob.size, lastModified: it.blob.lastModified, item: it }))) },
          t('작업대 파일 {0}개에서 찾기', { 0: pool.length })),
        h('button.btn', { type: 'button', id: 'dupeFolder', onclick: pickFolder }, '폴더에서 찾기'), folderIn),
      h('p.hint', canPick ? t('폴더에서 찾으면 남길 것만 두고 나머지를 바로 지울 수 있습니다. 지운 파일은 휴지통으로 가지 않습니다.')
        : t('이 브라우저에서는 폴더를 찾기만 하고 지우지는 못합니다. 지우려면 크롬이나 엣지를 쓰세요.')));
  }

  async function pickFolder() {
    if (!canPick) { folderIn.click(); return; }
    let dir;
    try { dir = await window.showDirectoryPicker({ id: 'filebox-dupes', mode: 'read' }); }
    catch (e) { if (!stopped(e)) toast(e.message, 'err'); return; }
    let walked;
    try { walked = await busy(t('파일 목록 읽는 중: {0}개', { 0: 0 }), w => walkDir(dir, w)); }
    catch (e) { if (stopped(e)) toast(t('멈췄어요.')); else toast(e.message, 'err'); if (alive()) start(); return; }
    if (!alive()) return;
    if (walked.out.length >= MAX_FILES) toast(t('파일이 너무 많아 앞의 {0}개만 봅니다.', { 0: MAX_FILES.toLocaleString() }), 'err');
    await scan('folder', walked.out, dir, walked.skipped.n);
  }

  async function scan(source, entries, root = null, skippedBefore = 0) {
    const D = await lazy.dupes();
    const msg = t('{0}개 파일 비교 중', { 0: entries.length });
    const ents = entries.map(e => ({ ...e, key: e.path, file: async () => e.item?.blob ?? e.file ?? await e.handle.getFile() }));
    let res;
    try { res = await busy(msg, w => D.findDuplicates(ents, { signal: w.signal, onProgress: f => w.say(f) })); }
    catch (e) { if (stopped(e)) toast(t('멈췄어요.')); else toast(e.message, 'err'); if (alive()) start(); return; }
    if (!alive()) return;
    res.skipped = (res.skipped || 0) + skippedBefore;
    ctx.log(t('중복 찾기: 파일 {0}개 중 같은 내용 {1}묶음', { 0: entries.length, 1: res.groups.length }));
    // first look: in a folder, tick only plain copies ("사진 (1).jpg" next to "사진.jpg"); the rest is the user's call
    const remove = new Set();
    for (const g of res.groups.slice(0, GROUP_CAP)) {
      const keep = D.pickKeeper(g.entries);
      for (const e of g.entries) if (e !== keep && (source !== 'folder' || D.isCopyIn(e, g.entries))) remove.add(e);
    }
    show(source, entries.length, res, root, D, remove);
  }

  function show(source, total, res, root, D, remove) {
    if (!alive()) return;
    const skippedNote = res.skipped ? h('p.hint', t('읽을 수 없어 건너뛴 파일이나 폴더 {0}개', { 0: res.skipped })) : null;
    if (!res.groups.length) {
      body.replaceChildren(...[h('p.flag.ok', t('파일 {0}개 중 내용이 같은 파일이 없습니다.', { 0: total.toLocaleString() })), skippedNote,
        h('div.row-end.afoot', h('button.btn', { type: 'button', onclick: start }, '다시 찾기'), h('button.btn', { type: 'button', onclick: close }, '닫기'))].filter(Boolean));
      return;
    }
    const canDelete = source === 'folder';
    const summary = h('p.dupe-sum');
    const err = h('p.flag.danger', { hidden: true });
    const act = h('button.btn.primary', { type: 'button', id: 'dupeAct' });
    let armedAt = 0, armTimer = null;
    const disarm = () => { armedAt = 0; clearTimeout(armTimer); act.classList.remove('armed'); };
    const refresh = () => {
      const n = remove.size, bytes = [...remove].reduce((s, e) => s + e.size, 0);
      summary.textContent = t('같은 내용 {0}묶음, 파일 {1}개. 고른 {2}개를 정리하면 {3} 줄어듭니다.', { 0: res.groups.length, 1: res.groups.reduce((s, g) => s + g.entries.length, 0), 2: n, 3: humanSize(bytes) });
      act.textContent = canDelete ? t('고른 {0}개 지우기', { 0: n }) : source === 'work' ? t('고른 {0}개 작업대에서 빼기', { 0: n }) : t('목록 저장 (CSV)');
      act.disabled = canDelete || source === 'work' ? !n : false;
      disarm();
      err.hidden = true;
    };
    const fmtDate = ms => ms ? new Date(ms).toLocaleString('ko-KR', { dateStyle: 'short', timeStyle: 'short' }) : '';
    const shownGroups = res.groups.slice(0, GROUP_CAP);
    // only what is on screen can be acted on
    const onScreen = new Set(shownGroups.flatMap(g => g.entries));
    for (const e of [...remove]) if (!onScreen.has(e)) remove.delete(e);
    const list = h('fieldset.dupe-groups', shownGroups.map((g, gi) => h('section.dupe-group',
      h('header', h('b', t('{0}개, 하나에 {1}', { 0: g.entries.length, 1: humanSize(g.size) }))),
      h('ul', g.entries.map((e, ei) => {
        const id = `dp${gi}-${ei}`;
        return h('li', h('input', { type: 'checkbox', id, checked: remove.has(e), onchange: ev => { if (ev.target.checked) remove.add(e); else remove.delete(e); refresh(); } }),
          h('label', { for: id }, h('span.dupe-path', raw(e.path)), h('small', fmtDate(e.lastModified))));
      })))));
    const more = res.groups.length > GROUP_CAP ? h('p.hint', t('묶음이 많아 앞의 {0}개만 보여 줍니다. 정리한 뒤 다시 찾으세요.', { 0: GROUP_CAP })) : null;
    const again = h('button.btn', { type: 'button', onclick: start }, '다시 찾기');
    const csv = h('button.btn', { type: 'button', onclick: () => saveCsv(res) }, '목록 저장 (CSV)');
    const foot = h('div.row-end.afoot', again, source !== 'input' ? csv : null, act);
    body.replaceChildren(...[summary, skippedNote,
      h('p.hint', canDelete ? t('체크한 파일을 지웁니다. 묶음마다 하나는 남겨야 합니다.') : t('체크한 파일을 정리합니다. 묶음마다 하나는 남겨야 합니다.')),
      more, list, err, foot].filter(Boolean));
    refresh();
    const lock = on => { list.disabled = on; again.disabled = on; csv.disabled = on; act.disabled = on || !remove.size; };

    act.addEventListener('keydown', e => { if (e.repeat) e.preventDefault(); });
    act.addEventListener('click', async ev => {
      if (job) return; // already working
      if (source === 'input') { saveCsv(res); return; }
      const visible = new Set(shownGroups);
      const empty = res.groups.find(g => visible.has(g) && g.entries.every(e => remove.has(e)));
      if (empty) { err.textContent = t('묶음마다 하나는 남겨야 해요: {0}', { 0: empty.entries[0].path }); err.hidden = false; return; }
      if (source === 'work') {
        const n = remove.size;
        ctx.remove([...remove].map(e => e.item.id));
        toast(t('{0}개를 작업대에서 뺐어요.', { 0: n }));
        close();
        return;
      }
      // folder: arm first; the confirming press must be a separate, deliberate one
      if (!armedAt) {
        armedAt = performance.now();
        act.textContent = t('한 번 더 누르면 {0}개를 지웁니다', { 0: remove.size }); act.classList.add('armed');
        armTimer = setTimeout(refresh, 6000);
        return;
      }
      if (ev.detail > 1 || performance.now() - armedAt < 600) return;
      disarm();
      lock(true);
      job = new AbortController(); // claimed now, so closing the sheet during the permission prompt stops it too
      const claim = job;
      let report = null;
      try {
        if (root.requestPermission && await root.requestPermission({ mode: 'readwrite' }) !== 'granted') throw new Error(t('폴더에 쓸 권한을 받지 못했어요.'));
        if (claim.signal.aborted || !alive()) return;
        job = null;
        report = await busy(t('지우는 중: {0}개', { 0: 0 }), w => deleteChecked(w, res, remove, D), { before: foot });
      } catch (e) {
        if (alive()) { refresh(); err.textContent = e.message; err.hidden = false; }
      } finally { if (job === claim) job = null; if (alive()) lock(false); }
      if (!report) return;
      for (const p of report.deleted) ctx.log(t('지운 파일: {0}', { 0: p }));
      // the log keeps 60 lines and there is no recycle bin: the full list goes on the workbench as a file
      if (report.deleted.length) {
        const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
        await ctx.add([{ name: t('지운파일목록_{0}.txt', { 0: stamp }), blob: new Blob(['\uFEFF' + report.deleted.join('\r\n') + '\r\n'], { type: 'text/plain;charset=utf-8' }) }], root.name || '');
      }
      ctx.log(t('중복 찾기: {0}개 지움', { 0: report.done }), 'ok');
      if (report.failed.length) ctx.log(report.failed.join('\n'), 'err');
      if (report.stopped) toast(t('멈췄어요. {0}개를 지웠어요.', { 0: report.done }), 'err');
      else if (report.failed.length) toast(t('{0}개 지움, {1}개 건너뜀', { 0: report.done, 1: report.failed.length }), 'err');
      else toast(t('{0}개를 지웠어요.', { 0: report.done }));
      res.groups = res.groups.filter(g => g.entries.length > 1);
      show(source, total - report.done, res, root, D, remove); // what was left ticked stays ticked, nothing new
    });
  }

  /** Delete the ticked files, group by group, only next to a verified kept copy. */
  async function deleteChecked(w, res, remove, D) {
    const failed = [], deleted = [];
    let done = 0;
    const todo = remove.size;
    const result = (stopped = false) => ({ done, failed, deleted, stopped });
    const fresh = async e => { const f = await e.handle.getFile(); return f.size === e.size && f.lastModified === e.lastModified ? f : null; };
    for (const g of res.groups) {
      const doomed = g.entries.filter(e => remove.has(e));
      if (!doomed.length) continue;
      if (w.signal.aborted) return result(true);
      // a kept copy that is still there, unchanged, and still has the group's content
      let keeper = null, hash = null;
      for (const k of g.entries.filter(e => !remove.has(e))) {
        try {
          const f = await fresh(k);
          if (!f) continue;
          const hk = await D.contentHash(f, { signal: w.signal });
          if (hk === g.hash) { keeper = k; hash = hk; break; }
        } catch (x) { if (stopped(x)) return result(true); }
      }
      if (!keeper) { for (const e of doomed) failed.push(`${e.path}: ${t('남길 파일이 바뀌었거나 없어서 이 묶음은 지우지 않았어요')}`); continue; }
      for (const e of doomed) {
        if (w.signal.aborted) return result(true);
        try {
          if (await e.handle.isSameEntry?.(keeper.handle)) throw new Error(t('남길 파일과 같은 파일이에요'));
          const f = await fresh(e);
          if (!f) throw new Error(t('비교한 뒤에 바뀌었어요'));
          if (await D.contentHash(f, { signal: w.signal }) !== hash) throw new Error(t('내용이 남길 파일과 달라요'));
          // the kept copy once more, right before (hashing a big file takes a while)
          if (!await fresh(keeper).catch(() => null)) { failed.push(`${keeper.path}: ${t('남길 파일이 사라져서 멈췄어요')}`); return result(); }
          if (w.signal.aborted) return result(true);
          await e.parent.removeEntry(e.name);
          deleted.push(e.path);
          done++;
          remove.delete(e);
          g.entries = g.entries.filter(x => x !== e);
          // the kept copy must still be there (guards against two paths that are one file)
          if (!await fresh(keeper).catch(() => null)) { failed.push(`${keeper.path}: ${t('남길 파일이 사라져서 멈췄어요')}`); return result(); }
        } catch (x) { if (stopped(x)) return result(true); failed.push(`${e.path}: ${x.message}`); }
        w.say(done / todo, t('지우는 중: {0}개', { 0: done }));
      }
    }
    return result();
  }

  function saveCsv(res) {
    // a cell starting with = + - @ would run as a formula in a spreadsheet
    const q = s => { s = String(s); if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; return `"${s.replace(/"/g, '""')}"`; };
    const rows = [['group', 'path', 'size', 'modified', 'sha256'].join(',')];
    res.groups.forEach((g, i) => g.entries.forEach(e => rows.push([i + 1, q(e.path), e.size, q(e.lastModified ? new Date(e.lastModified).toISOString() : ''), g.hash].join(','))));
    downloadBlob(new Blob(['\uFEFF' + rows.join('\r\n')], { type: 'text/csv' }), t('중복파일.csv'));
  }

  start();
}

/* ───────────── document compare ───────────── */

const isHwp = it => (it.det?.ext === 'hwp' && it.det.detail !== 'hwp3') || it.det?.ext === 'hwpx';
const isPdf = it => it.det?.ext === 'pdf';
const isText = it => it.det?.kind === 'text' && it.blob.size <= 20 * 2 ** 20;
const comparable = it => isHwp(it) || isPdf(it) || isText(it);

defineOp({
  id: 'doc-diff', group: '정리', icon: 'diff', title: '문서 비교',
  desc: '두 문서에서 바뀐 곳 표시. HWP, PDF, TXT',
  accepts: items => items.length === 2 && items.every(comparable),
  suggest: items => items.length === 2 && items[0].det.ext === items[1].det.ext,
  view: diffView,
});

/** Plain text of a document, for comparing. */
export async function docText(it, ctx) {
  if (isHwp(it)) {
    const [{ hwpClient }, { docToText }] = await Promise.all([import('../lib/hwp-client.js'), import('./docs.js')]);
    ctx.signal?.addEventListener('abort', () => hwpClient.abort(), { once: true });
    const doc = await hwpClient.parse(new Uint8Array(await it.blob.arrayBuffer()), (f, note) => ctx.progress(f, `${it.name}: ${note}`));
    doc.headers = [];
    return docToText(doc, 'txt');
  }
  if (isPdf(it)) {
    const { pdfText } = await lazy.pdfjs();
    const pages = await pdfText(new Uint8Array(await it.blob.arrayBuffer()), (i, n) => ctx.progress(i / n, t('{0}: {1}/{2}쪽', { 0: it.name, 1: i, 2: n })));
    const text = pages.join('\n');
    if (!text.trim()) throw new Error(t('{0}: 글자가 없는 PDF예요. 먼저 "글자 인식 (OCR)"을 하세요.', { 0: it.name }));
    return text;
  }
  return readText(it.blob, 20 * 2 ** 20);
}

const ROW_CAP = 4000;

async function diffView(items, ctx) {
  const [A, B] = items;
  const { body, alive } = ctx.sheet('문서 비교', `${A.name} → ${B.name}`);
  body.replaceChildren(h('p.hint', '글자를 읽는 중…'));
  const D = await lazy.diff();
  let ta, tb;
  try {
    ta = await docText(A, ctx); checkCancel(ctx.signal);
    tb = await docText(B, ctx); checkCancel(ctx.signal);
  } catch (e) {
    ctx.idle();
    if (alive()) body.replaceChildren(h('p.flag.danger', raw(e.message || String(e))));
    throw e;
  }
  ctx.idle();
  if (!alive()) return;
  let ignoreSpace = false, onlyChanges = true;
  const cache = new Map(); // ignoreSpace → result (switching "changes only" does not recompute)
  let result;
  const listEl = h('div.diff', { role: 'table', 'aria-label': t('비교 결과') });
  const stats = h('p.diff-stats');
  const note = h('p.hint', { hidden: true });

  // document text is shown as it is: never passed through the interface translation
  const cell = (cls, parts, plain) => h(`div.${cls}`, { role: 'cell' },
    parts ? parts.filter(p => p.op !== (cls.includes('a') ? '+' : '-')).map(p => p.op === '=' ? raw(p.text) : h(p.op === '-' ? 'del' : 'ins', raw(p.text))) : raw(plain ?? ''));
  function rowEl(r, i) {
    const a = r.type === 'add' ? null : r.a, b = r.type === 'del' ? null : r.b;
    return h(`div.drow.${r.type}`, { role: 'row', dataset: { i } },
      h('div.dn', { role: 'cell' }, raw(String(r.an ?? ''))), r.type === 'change' ? cell('dt.a', r.parts) : cell('dt.a', null, a),
      h('div.dn.b', { role: 'cell' }, raw(String(r.bn ?? ''))), r.type === 'change' ? cell('dt.b', r.parts) : cell('dt.b', null, b));
  }
  function render() {
    if (!cache.has(ignoreSpace)) cache.set(ignoreSpace, D.diffText(ta, tb, { ignoreSpace }));
    result = cache.get(ignoreSpace);
    const s = result.stats;
    stats.replaceChildren(
      h('span.dchip.change', t('바뀜 {0}', { 0: s.changed })), h('span.dchip.del', t('빠짐 {0}', { 0: s.removed })),
      h('span.dchip.add', t('추가 {0}', { 0: s.added })), h('span.dchip', t('같음 {0}', { 0: s.same })));
    const rows = result.rows;
    const keep = new Set();
    if (onlyChanges) rows.forEach((r, i) => { if (r.type !== 'same') for (let j = i - 2; j <= i + 2; j++) keep.add(j); });
    const out = [];
    let skipped = 0, shown = 0;
    rows.forEach((r, i) => {
      if (onlyChanges && !keep.has(i)) { skipped++; return; }
      if (skipped) { out.push(h('div.dgap', { role: 'row' }, h('span', { role: 'cell' }, t('같은 줄 {0}개', { 0: skipped })))); skipped = 0; }
      if (shown++ < ROW_CAP) out.push(rowEl(r, i));
    });
    if (skipped) out.push(h('div.dgap', { role: 'row' }, h('span', { role: 'cell' }, t('같은 줄 {0}개', { 0: skipped }))));
    listEl.replaceChildren(...out);
    const notes = [];
    if (shown > ROW_CAP) notes.push(t('너무 길어 앞의 {0}줄만 보여 줍니다. 전체는 보고서로 저장하세요.', { 0: ROW_CAP }));
    if (result.truncated) notes.push(t('줄이 너무 많아 앞의 5만 줄만 비교했어요.'));
    if (result.pairCapped) notes.push(t('바뀐 줄이 많아 일부는 글자 단위 표시 없이 빠짐과 추가로 보여 줍니다.'));
    note.hidden = !notes.length;
    note.textContent = notes.join(' ');
    if (!s.changed && !s.removed && !s.added) listEl.replaceChildren(h('p.flag.ok', result.truncated ? t('비교한 부분(앞의 5만 줄)은 글자가 같습니다.') : t('두 문서의 글자가 같습니다.')));
  }
  let at = -1;
  const jump = d => {
    const rows = [...listEl.querySelectorAll('.drow:not(.same)')];
    if (!rows.length) return;
    at = (at + d + rows.length) % rows.length;
    rows.forEach(r => r.classList.remove('here'));
    rows[at].classList.add('here');
    rows[at].scrollIntoView({ block: 'center' });
  };
  const toggle = (id, label, init, set) => h('label.field.inline', { for: id }, h('input', { type: 'checkbox', id, checked: init, onchange: e => { set(e.target.checked); at = -1; render(); } }), h('span', label));
  body.replaceChildren(
    h('div.diff-bar', stats,
      h('div.row', toggle('ddSpace', '공백 차이 무시', false, v => { ignoreSpace = v; }), toggle('ddOnly', '바뀐 곳만', true, v => { onlyChanges = v; }),
        h('button.btn.small', { type: 'button', 'aria-label': t('이전 바뀐 곳'), onclick: () => jump(-1) }, '↑'),
        h('button.btn.small', { type: 'button', id: 'diffNext', 'aria-label': t('다음 바뀐 곳'), onclick: () => jump(1) }, '↓'))),
    h('div.diff-head', { 'aria-hidden': 'true' }, h('span', raw(A.name)), h('span', raw(B.name))),
    note, listEl,
    h('div.row-end.afoot', h('button.btn.primary', { type: 'button', id: 'diffSave', onclick: async () => {
      const name = t('비교_{0}_{1}.txt', { 0: splitName(A.name).stem, 1: splitName(B.name).stem });
      await ctx.add([{ name, blob: new Blob([D.diffReport(result, A.name, B.name)], { type: 'text/plain;charset=utf-8' }), note: t('바뀜 {0}', { 0: result.stats.changed + result.stats.added + result.stats.removed }) }], A.name);
      toast(t('비교 보고서를 작업대에 올렸어요.'));
    } }, '보고서 저장')));
  render();
}
