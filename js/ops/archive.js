// v1 tools: archive browser (preview, pick, risk scan, passwords), unpack, repack with fixed names.
import { defineOp, defineAnnotator, checkCancel, Cancelled } from './registry.js';
import { openArchive, canOpen, setSevenZip, setAlzip, PasswordError } from '../core/archive.js';
import { openAlzip, abortAlzip } from '../lib/alzip-client.js';
import { scanEntries } from '../core/risk.js';
import { safePath, hasDecomposedHangul } from '../core/names.js';
import { humanSize, splitName } from '../core/bytes.js';
import { writeZip } from '../core/zip.js';
import { detect } from '../core/detect.js';
import { sevenZipClient } from '../lib/sevenzip-client.js';
import { h, text, raw, icon, downloadBlob } from '../ui.js';
import { t } from '../i18n.js';
import { renderPreview } from './basic.js';

setSevenZip(sevenZipClient);
if (typeof Worker !== 'undefined') setAlzip(openAlzip);

const TRAY_LIMIT = 400; // more than this many files → suggest a ZIP instead of flooding the tray
const ENC_LABEL = { cp949: 'CP949(한국어 Windows)', shift_jis: 'Shift-JIS(일본어)', gbk: 'GBK(중국어)' };

/* ───────── split ALZip archives: name.alz + name.a00, name.a01 … / name.vol1.egg, name.vol2.egg … ───────── */
const EGG_VOL = /^(.*)\.vol(\d+)\.egg$/i;
const ALZ_PART = /^(.*)\.([a-z])(\d\d)$/i; // .a00 … .a99, then .b00 (part 101) …
/** Which part of a split archive this item is: {base, n} (n = 1 for the first part), or null. */
export function splitPart(it) {
  let m = EGG_VOL.exec(it.name);
  if (m) return { kind: 'egg', base: m[1].toLowerCase(), n: Number(m[2]) };
  m = ALZ_PART.exec(it.name);
  // ALZ continuation parts carry the ALZ signature too, so "report.c01" that isn't ALZ is left alone
  if (m && it.det?.ext === 'alz') return { kind: 'alz', base: m[1].toLowerCase(), n: (m[2].toLowerCase().charCodeAt(0) - 97) * 100 + Number(m[3]) + 2 };
  if (it.det?.ext === 'alz') return { kind: 'alz', base: splitName(it.name).stem.toLowerCase(), n: 1 };
  return null;
}
/** The other parts of a split archive found on the tray, in order (may be empty). */
function volumesFor(it, items = []) {
  const me = splitPart(it);
  if (!me || me.n !== 1) return [];
  // one item per part number, and stop at the first gap (the reader then names the missing part)
  const byN = new Map();
  for (const o of items) {
    if (o === it) continue;
    const p = splitPart(o);
    if (p && p.kind === me.kind && p.base === me.base && p.n > 1 && !byN.has(p.n)) byN.set(p.n, o.blob);
  }
  const out = [];
  for (let n = 2; byN.has(n); n++) out.push(byN.get(n));
  return out;
}
/** A later part (.a00, .vol2.egg): not opened on its own. */
const isLaterPart = it => (splitPart(it)?.n ?? 1) > 1;

/** Open an archive, asking for a password when the listing itself is locked. Caches on the item. */
// A tar decoded from .tar.gz/.tar.xz… is held in memory (MemBlob): never keep it on the item between uses,
// or every such file on the workbench would hold its whole unpacked size.
const cacheable = a => !/^tar\./.test(a.type);

async function openItem(it, ctx, password) {
  const volumes = volumesFor(it, ctx?.items?.());
  if (it._archive && password === undefined && (it._archiveVols ?? 0) === volumes.length) return it._archive;
  for (let pw = password, tries = 0; ; tries++) {
    try {
      const a = await openArchive(it.blob, it.det, { name: it.name, password: pw, volumes });
      a.password = pw;
      it._archive = cacheable(a) ? a : null;
      it._archiveVols = volumes.length;
      return a;
    } catch (e) {
      if (!(e instanceof PasswordError) || !ctx?.ask || tries > 4) throw e;
      pw = await ctx.ask(tries ? '암호가 틀렸어요. 다시 넣어 주세요.' : '파일 목록까지 잠긴 압축이에요. 암호를 넣어 주세요.');
      if (pw == null) throw e;
    }
  }
}

function riskOf(a) {
  return scanEntries(a.entries, { overlaps: a.overlaps });
}

/* ───────── background annotation: risk + name repair flags on the tray row ───────── */
defineAnnotator(annotateArchive);
async function annotateArchive(it, env) {
  if (isLaterPart(it)) {
    it.flags = [['info', `분할 압축 ${splitPart(it).n}번째 조각. 첫 조각과 함께 넣기`]];
    // a part arrived after the first one: check the first part again so its flag stops asking
    const me = splitPart(it);
    const first = env?.items?.().find(o => { const p = splitPart(o); return p && p.n === 1 && p.kind === me.kind && p.base === me.base; });
    if (first) { first._archive = null; await annotateArchive(first, env); }
    return;
  }
  if (!canOpen(it.det) || it.det.kind !== 'archive') return;
  // Cheap for zip/tar (central directory / headers only). Others go through the worker.
  // Single-stream compressors must be fully decompressed to look inside: only do that for small ones.
  if (['gz', 'xz', 'bz2', 'zst', 'lzma', 'z'].includes(it.det.ext) && it.blob.size > 8 * 2 ** 20) return;
  let a;
  const volumes = volumesFor(it, env?.items?.());
  try { a = await openArchive(it.blob, it.det, { name: it.name, volumes }); }
  catch (e) {
    const missingPart = /조각/.test(e.message);
    it.flags = [[e instanceof PasswordError || missingPart ? 'warn' : 'danger', e instanceof PasswordError ? '목록까지 암호로 잠김' : missingPart ? e.message : `열 수 없음: ${e.message}`]];
    return;
  }
  it._archive = cacheable(a) ? a : null;
  it._archiveVols = volumes.length;
  const r = riskOf(a);
  const flags = [];
  // ALZip always stores CP949 names on purpose: decoding them is normal, not a repair
  const repaired = ['alz', 'egg'].includes(a.type) ? 0 : a.entries.filter(e => e.repaired).length;
  if (r.level === 'danger') flags.push(['danger', r.summary.find(s => s[0] === 'danger')?.[1] || '위험한 파일이 있어요']);
  else if (r.level === 'warn') flags.push(['warn', r.summary.find(s => s[0] === 'warn')?.[1] || '주의할 파일이 있어요']);
  if (repaired) flags.push(['ok', `깨진 한글 이름 ${repaired}개 복구`]);
  if (a.encrypted) flags.push(['warn', '암호 걸림']);
  flags.push(['info', `파일 ${r.totals.files.toLocaleString()}개 · 풀면 ${humanSize(r.totals.usize)}`]);
  it.flags = flags;
  it.meta = { ...(it.meta || {}), repaired, risk: r.level, files: r.totals.files };
}

/** Turn entry paths into safe, unique output names. */
function uniqueNames(entries, prefix = '') {
  const used = new Set(), next = new Map(); // next suffix per base name: linear even with 100k copies of one name
  return entries.map(e => {
    const base = prefix + (safePath(e.path) || 'file');
    let path = base, n = next.get(base.toLowerCase()) || 2;
    while (used.has(path.toLowerCase())) path = base.replace(/(\.[^./]+)?$/, ` (${n++})$1`);
    next.set(base.toLowerCase(), n);
    used.add(path.toLowerCase());
    return path;
  });
}

const MAX_TOTAL = 2 * 2 ** 30;
/** Archive-level bomb checks that per-entry flags can't express. Throws a plain explanation. */
function guardArchive(a, pick) {
  if (a.overlaps > 0) throw new Error('같은 데이터를 여러 파일이 겹쳐 쓰는 압축 폭탄이라 풀지 않았어요.');
  const total = pick.reduce((s, e) => s + (e.usize || 0), 0);
  if (total > MAX_TOTAL) throw new Error(`다 풀면 ${(total / 2 ** 30).toFixed(1)} GB라 브라우저 메모리를 넘어요. '직접 고르기'로 필요한 것만 꺼내세요.`);
}

/** Make ctx.signal stop the 7-Zip worker too. */
function wireCancel(ctx) {
  ctx.signal?.addEventListener('abort', () => { sevenZipClient.abort(); abortAlzip(); }, { once: true });
}

const fileEntries = (a, r, skipDanger) => a.entries.filter(e => !e.isDir && !e.isLink && !(skipDanger && r.perEntry.get(e.path)?.level === 'danger'));

/* ───────── unpack everything (recipe-friendly) ───────── */
defineOp({
  id: 'unpack', group: '압축', icon: 'unpack', title: '압축 풀기',
  desc: 'ZIP, 7Z, RAR, ALZ, EGG 등. 골라서 꺼내기',
  // a whole split set may be selected: later parts ride along with the first one
  accepts: items => items.some(it => canOpen(it.det) && !isLaterPart(it)) && items.every(it => canOpen(it.det) || isLaterPart(it)),
  suggest: items => items.every(it => it.det.kind === 'archive' || isLaterPart(it)),
  // in a recipe, only real archives are unpacked: HWPX, DOCX and XLSX are ZIPs inside but are documents
  recipeFits: it => it.det?.kind === 'archive' || isLaterPart(it),
  params: [
    { key: 'skipDanger', label: '위험한 파일은 빼고 풀기', type: 'checkbox', default: true, help: '위장한 실행 파일, 압축 밖으로 나가는 경로' },
    { key: 'password', label: '암호 (있으면)', type: 'password', default: '' },
  ],
  async view(items, ctx) { return browse(items.find(it => !isLaterPart(it)), ctx); },
  async run(items, p, ctx) {
    wireCancel(ctx);
    const out = [];
    items = items.filter(it => !isLaterPart(it));
    for (const it of items) {
      checkCancel(ctx.signal);
      const a = await openItem(it, ctx, p.password || undefined);
      const r = riskOf(a);
      const pick = fileEntries(a, r, p.skipDanger);
      guardArchive(a, pick);
      const prefix = items.length > 1 ? `${splitName(it.name).stem}/` : '';
      const files = await extractWithPassword(a, pick, p.password || a.password, ctx, (done) => ctx.progress(done / pick.length, `${it.name} 푸는 중 (${done}/${pick.length})`));
      const names = uniqueNames(pick, prefix);
      pick.forEach((e, i) => { const d = files.get(e); out.push({ name: names[i], blob: new Blob([d]), head: d.slice(0, 4096) }); });
      const skipped = a.entries.filter(e => !e.isDir).length - pick.length;
      if (skipped) ctx.log(`${it.name}: 위험한 파일 ${skipped}개는 빼고 풀었어요.`);
    }
    if (out.length > TRAY_LIMIT) ctx.log(`파일이 ${out.length}개라 작업대가 길어져요. 다음엔 '이름 고쳐 다시 묶기'로 ZIP 하나로 받는 것도 방법이에요.`);
    return out;
  },
});

/** Extract with password retry. onProgress(count) */
async function extractWithPassword(a, entries, password, ctx, onProgress) {
  let pw = password;
  for (let tries = 0; ; tries++) {
    let done = 0;
    try {
      const m = await a.extractMany(entries, { password: pw, signal: ctx.signal, onEach: () => { checkCancel(ctx.signal); onProgress?.(++done); } });
      a.password = pw;
      return m;
    } catch (e) {
      if (ctx.signal?.aborted) throw new Cancelled();
      if (!(e instanceof PasswordError) || tries > 4) throw e;
      pw = await ctx.ask(tries || pw ? '암호가 틀렸어요. 다시 넣어 주세요.' : '암호가 걸린 파일이 있어요. 암호를 넣어 주세요.');
      if (pw == null) throw e;
    }
  }
}

/* ───────── repack with fixed (UTF-8) names ───────── */
defineOp({
  id: 'repack-utf8', group: '압축', icon: 'rename', title: '이름 고쳐 다시 압축',
  desc: '깨진 한글 파일 이름을 고친 ZIP으로',
  accepts: items => items.length === 1 && canOpen(items[0].det),
  suggest: items => (items[0].meta?.repaired || 0) > 0,
  params: [
    { key: 'skipDanger', label: '위험한 파일은 빼기', type: 'checkbox', default: true },
    { key: 'password', label: '원본 암호 (있으면)', type: 'password', default: '' },
  ],
  async run([it], p, ctx) {
    wireCancel(ctx);
    const a = await openItem(it, ctx, p.password || undefined);
    const r = riskOf(a);
    const pick = fileEntries(a, r, p.skipDanger);
    guardArchive(a, pick);
    const files = await extractWithPassword(a, pick, p.password || a.password, ctx, d => ctx.progress(d / pick.length * 0.7, `푸는 중 ${d}/${pick.length}`));
    ctx.progress(0.8, 'ZIP으로 묶는 중');
    const names = uniqueNames(pick);
    const list = pick.map((e, i) => ({ path: names[i], data: files.get(e) }));
    const z = await writeZip(list);
    const fixed = a.entries.filter(e => e.repaired).length;
    return [{ name: `${splitName(it.name).stem} (이름 고침).zip`, blob: new Blob([z], { type: 'application/zip' }), note: fixed ? `이름 ${fixed}개 고침` : 'UTF-8 ZIP' }];
  },
});

/** Make hidden direction-override characters visible so a name can't disguise itself on screen. */
const showBidi = s => s.replace(/[\u202A-\u202E\u2066-\u2069\u200E\u200F]/g, c => `⟦U+${c.charCodeAt(0).toString(16).toUpperCase()}⟧`);

/* ───────── the archive browser sheet ───────── */
async function browse(it, ctx) {
  const { body, close, alive } = ctx.sheet('압축 내용', it.name);
  wireCancel(ctx);
  body.append(h('p.hint', '목록을 읽는 중…'));
  let a;
  try { a = await openItem(it, ctx); }
  catch (e) { if (alive()) body.replaceChildren(h('p.flag.danger', e.message)); return; }
  if (!alive()) return; // closed (or another tool opened) while reading
  const r = riskOf(a);
  const files = a.entries.filter(e => !e.isDir && !e.isLink);
  let peekSeq = 0;
  const sel = new Set(files.filter(e => r.perEntry.get(e.path)?.level !== 'danger'));
  let filter = '';

  // summary
  const repaired = a.entries.filter(e => e.repaired);
  const encs = [...new Set(repaired.map(e => e.encoding))];
  const nfd = repaired.filter(e => e.encoding === 'utf-8' || e.encoding === 'ascii').length;
  const banner = h(`div.risk.${r.level}`,
    h('b', { ok: '위험 요소를 찾지 못했어요', info: '참고할 점이 있어요', warn: '주의해서 여세요', danger: '위험한 파일이 있어요' }[r.level]),
    r.summary.length ? h('ul', r.summary.map(([l, m]) => h('li', { class: l }, m))) : null);
  const facts = h('dl.kv',
    h('dt', '형식'), h('dd', it.det.label, ` (${a.type})`),
    h('dt', '파일'), h('dd', t('파일 {0}개 · 풀면 {1}', { 0: files.length.toLocaleString(), 1: humanSize(r.totals.usize) }),
      Number.isFinite(r.totals.ratio) && r.totals.ratio > 0 ? ` · ${t('압축률 {0}배', { 0: r.totals.ratio.toFixed(1) })}` : null),
    repaired.length ? [h('dt', '한글 이름'), h('dd', h('span.flag.ok', `${repaired.length}개 복구`), ' ',
      encs.filter(x => ENC_LABEL[x]).map(x => t('{0}로 저장된 이름', { 0: t(ENC_LABEL[x]) })).join(', '), nfd ? t(' 맥에서 자소가 분리된 이름 {0}개', { 0: nfd }) : '')] : null,
    a.encrypted ? [h('dt', '암호'), h('dd', '암호 걸린 파일이 있어요. 꺼낼 때 물어볼게요.')] : null,
    a.comment ? [h('dt', '설명'), h('dd', text(a.comment))] : null,
  );

  // toolbar
  const count = h('span.count');
  const search = h('input.search', { type: 'search', placeholder: '이름으로 찾기', 'aria-label': '압축 안 파일 이름으로 찾기',
    oninput: e => { filter = e.target.value.trim().toLowerCase(); drawList(); } });
  const bar = h('div.abar',
    h('button.btn.small', { type: 'button', onclick: () => { visible().forEach(e => sel.add(e)); drawList(); } }, '보이는 것 모두'),
    h('button.btn.small', { type: 'button', onclick: () => { visible().forEach(e => sel.delete(e)); drawList(); } }, '모두 해제'),
    search, count);

  const listEl = h('ul.alist.scroll', { role: 'list' });
  const pv = h('div.apreview.preview', { dataset: { hint: t('눈 모양 단추를 누르면 여기서 미리 볼 수 있어요.') } });
  const out1 = h('button.btn.primary', { type: 'button', onclick: () => takeOut() });
  const out2 = h('button.btn', { type: 'button', onclick: () => takeOut(true) }, '고른 것 ZIP으로 받기');
  body.replaceChildren(banner, facts, bar, h('div.agrid', listEl, pv), h('div.row-end.afoot', out2, out1));

  function visible() {
    return filter ? files.filter(e => e.path.toLowerCase().includes(filter)) : files;
  }
  function drawList() {
    const vis = visible();
    const shown = vis.slice(0, 1500);
    listEl.replaceChildren(...shown.map(row));
    if (vis.length > shown.length) listEl.append(h('li.more', `…그리고 ${vis.length - shown.length}개 더 (이름으로 찾아 보세요)`));
    if (!vis.length) listEl.append(h('li.more', '찾는 이름이 없어요.'));
    const bytes = [...sel].reduce((s, e) => s + e.usize, 0);
    count.textContent = t('{0}개 고름 · {1}', { 0: sel.size.toLocaleString(), 1: humanSize(bytes) });
    out1.textContent = t('고른 {0}개 작업대로 꺼내기', { 0: sel.size.toLocaleString() });
    out1.disabled = out2.disabled = sel.size === 0;
  }
  function row(e) {
    const risk = r.perEntry.get(e.path);
    const { dir, base } = splitName(showBidi(e.path));
    const cb = h('input', { type: 'checkbox', checked: sel.has(e), 'aria-label': raw(t('{0} 고르기', { 0: e.path })),
      onchange: ev => { ev.target.checked ? sel.add(e) : sel.delete(e); drawList(); } });
    return h('li.arow', { class: risk ? `arow ${risk.level}` : 'arow' },
      cb,
      h('div.apath', dir ? h('span.adir', text(dir)) : null, h('span.abase', text(base)),
        e.repaired ? h('span.flag.ok', '이름 복구') : null, e.encrypted ? h('span.flag', '암호') : null,
        risk ? risk.reasons.map(x => h(`span.flag${risk.level === 'danger' ? '.danger' : ''}`, x)) : null),
      h('span.asize', humanSize(e.usize)),
      h('button.icon-btn', { type: 'button', title: '미리보기', 'aria-label': raw(t('{0} 미리보기', { 0: e.path })), onclick: () => peek(e) }, icon('eye')));
  }
  async function peek(e) {
    const my = ++peekSeq;
    const stale = () => my !== peekSeq;
    pv.replaceChildren(h('p.hint', raw(t('{0} 꺼내는 중…', { 0: e.path }))));
    if (e.usize > 80 * 2 ** 20) { pv.replaceChildren(h('p.hint', '80 MB가 넘는 파일은 꺼낸 다음 작업대에서 보세요.')); return; }
    // a solid archive has to decode everything to reach one file
    const solidTotal = a.solid ? a.entries.reduce((s, x) => s + (x.usize || 0), 0) : 0;
    if (solidTotal > 512 * 2 ** 20) { pv.replaceChildren(h('p.hint', `통째 압축(solid)이라 미리 보려면 ${humanSize(solidTotal)}를 다 풀어야 해요. '압축 풀기'로 꺼내 주세요.`)); return; }
    try {
      const m = await extractWithPassword(a, [e], a.password, ctx);
      if (stale()) return;
      const blob = new Blob([m.get(e)]);
      const name = splitName(e.path).base;
      const det = await detect(blob, name);
      pv.replaceChildren(h('h3.apv-title', text(name)), h('p.hint', t(det.label), ` · ${humanSize(blob.size)}`));
      await renderPreview({ name, blob, det }, pv);
    } catch (err) { if (!stale()) pv.replaceChildren(h('p.flag.danger', err.message)); }
  }
  async function takeOut(asZip = false) {
    const pick = files.filter(e => sel.has(e));
    if (!asZip && pick.length > TRAY_LIMIT) {
      const go = await ctx.ask(`${pick.length.toLocaleString()}개는 작업대에 올리기엔 많아요. 그래도 올릴까요? (취소하면 ZIP으로 받아요)`, { label: '"올리기"라고 쓰면 올려요', type: 'text' });
      if (!['올리기', 'add'].includes(String(go ?? '').trim().toLowerCase())) asZip = true;
    }
    out1.disabled = out2.disabled = true;
    ctx.progress(0, '꺼내는 중…');
    try {
      guardArchive(a, pick);
      const m = await extractWithPassword(a, pick, a.password, ctx, d => ctx.progress(d / pick.length, `꺼내는 중 ${d}/${pick.length}`));
      if (asZip) {
        const names = uniqueNames(pick);
        const z = await writeZip(pick.map((e, i) => ({ path: names[i], data: m.get(e) })));
        downloadBlob(new Blob([z], { type: 'application/zip' }), `${splitName(it.name).stem} (고른 것).zip`);
      } else {
        const names = uniqueNames(pick);
        await ctx.add(pick.map((e, i) => ({ name: names[i], blob: new Blob([m.get(e)]), head: m.get(e).slice(0, 4096) })), it.name);
        close();
      }
      ctx.log(`${it.name}: ${pick.length}개 꺼냄`, 'ok');
    } catch (err) {
      ctx.log(`${it.name}: ${err.message}`, 'err');
      pv.replaceChildren(h('p.flag.danger', err.message));
    } finally {
      ctx.progress(1); document.getElementById('progress').hidden = true;
      out1.disabled = out2.disabled = sel.size === 0;
    }
  }
  drawList();
}

export { hasDecomposedHangul };
export const _test = { splitPart, volumesFor, uniqueNames };
