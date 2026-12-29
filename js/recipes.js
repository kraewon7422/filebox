// v6: recipes. A recipe is a list of steps (a tool and its settings) run one after another on the chosen
// files. Each step works on the files that fit it and passes the others on unchanged, in their place, so a
// mixed set can flow through ("unpack → HWP to PDF → merge → shrink") and keep its order. Only the final new
// files reach the workbench. Recipes live in this browser (localStorage) and can be saved to / read from a
// .json file.
import { OPS, defaults, checkCancel, Cancelled } from './ops/registry.js';
import { detect } from './core/detect.js';
import { h, toast, raw, downloadBlob, openSheet } from './ui.js';
import { t } from './i18n.js';

const KEY = 'filebox-recipes';
const FORMAT = 'filebox-recipe';
export const MAX_STEPS = 12;

/** Tools a recipe can use: those that run without a screen and need nothing typed in at run time. */
export const stepOps = () => OPS.filter(o => typeof o.run === 'function' && o.recipe !== false);
const opById = id => stepOps().find(o => o.id === id);

export const EXAMPLE = {
  name: '과제 제출용 PDF',
  steps: [
    { op: 'unpack', params: { skipDanger: true, password: '' } },
    { op: 'hwp-to-pdf', params: {} },
    { op: 'pdf-merge', params: {} },
    { op: 'pdf-compress', params: { targetMB: 10 } },
  ],
};

/* ───────── storage + validation ───────── */

const isPlain = o => !!o && typeof o === 'object' && !Array.isArray(o);
const prim = v => (v === null || ['string', 'number', 'boolean'].includes(typeof v)) ? v : undefined;
const short = s => { s = String(s); return s.length > 40 ? `${s.slice(0, 40)}…` : s; };

/** Default settings of a tool, with default texts in the shown language (a watermark says "Confidential" in English). */
export function stepDefaults(op) {
  const p = defaults(op);
  for (const x of op.params) if (x.type === 'text' && typeof p[x.key] === 'string' && p[x.key]) p[x.key] = t(p[x.key]);
  return p;
}

/** Clean a recipe: known tools only, settings coerced to each setting's type, unknown settings dropped. */
export function cleanRecipe(r) {
  if (!isPlain(r)) throw new Error(t('레시피 형식이 아니에요.'));
  const name = String(prim(r.name) ?? '').trim().slice(0, 60);
  if (!name) throw new Error(t('레시피 이름이 없어요.'));
  if (!Array.isArray(r.steps) || !r.steps.length) throw new Error(t('레시피에 단계가 없어요.'));
  if (r.steps.length > MAX_STEPS) throw new Error(t('단계는 {0}개까지 넣을 수 있어요.', { 0: MAX_STEPS }));
  const steps = r.steps.map((s, i) => {
    const op = isPlain(s) && typeof s.op === 'string' ? opById(s.op) : null;
    if (!op) throw new Error(t('{0}번째 단계의 도구 "{1}"를 찾지 못했어요.', { 0: i + 1, 1: short(isPlain(s) ? prim(s.op) ?? '' : '') }));
    const given = isPlain(s.params) ? s.params : {};
    const params = stepDefaults(op);
    for (const p of op.params) {
      if (!Object.hasOwn(given, p.key)) continue;
      if (p.type === 'password') continue; // passwords are never kept in a recipe
      const v = prim(given[p.key]);
      if (v === undefined || v === null || v === '') continue; // empty = the tool's default
      if (p.type === 'checkbox') params[p.key] = v === true || v === 'true';
      else if (p.type === 'number' || p.type === 'range') {
        const n = Number(v);
        if (Number.isFinite(n)) params[p.key] = Math.min(p.max ?? Infinity, Math.max(p.min ?? -Infinity, n));
      } else if (p.type === 'select') { if (p.options.some(([o]) => String(o) === String(v))) params[p.key] = String(v); }
      else params[p.key] = String(v).slice(0, 500);
    }
    // a recipe saved before a choice existed: an option that only matters for one choice means that choice
    // (v9.5: hwp-to-pdf with a paper size but no "layout" = the text re-flow it always was)
    const base = stepDefaults(op);
    for (const p of op.params) if (p.when && Object.hasOwn(given, p.key) && String(params[p.key]) !== String(base[p.key]))
      for (const [k, v] of Object.entries(p.when)) if (!Object.hasOwn(given, k)) params[k] = [].concat(v)[0];
    return { op: op.id, params };
  });
  return { name, steps };
}

/**
 * Saved recipes. Entries that no longer check out (a tool was renamed) are kept as they were, so saving
 * never throws them away: { list, kept }. A store that is not readable at all is copied aside once.
 */
export function loadRecipes() {
  let text = null;
  try { text = localStorage.getItem(KEY); } catch { /* site data blocked: start from the example */ }
  let data = null;
  try { data = JSON.parse(text || 'null'); } catch { /* unreadable */ }
  if (!Array.isArray(data)) {
    if (text) try { localStorage.setItem(`${KEY}-backup`, text); } catch { /* full */ }
    return { list: [cleanRecipe({ ...EXAMPLE, name: t(EXAMPLE.name) })], kept: [] };
  }
  const list = [], kept = [];
  for (const r of data) { try { list.push(cleanRecipe(r)); } catch { kept.push(r); } }
  return { list, kept };
}
/** Save; throws a readable error when the browser refuses (storage full or blocked). */
export function saveRecipes(list, kept = []) {
  try { localStorage.setItem(KEY, JSON.stringify([...list, ...kept])); }
  catch { throw new Error(t('이 브라우저에 저장하지 못했어요. 저장 공간이 꽉 찼거나 막혀 있어요.')); }
}

export const toJson = r => JSON.stringify({ format: FORMAT, version: 1, name: r.name, steps: r.steps }, null, 2);
/** Read a recipe file. Unpacking a file from elsewhere always skips dangerous files. */
export function fromJson(text) {
  let o;
  try { o = JSON.parse(text); } catch { throw new Error(t('JSON 파일을 읽지 못했어요.')); }
  if (!isPlain(o) || o.format !== FORMAT) throw new Error(t('파일상자 레시피 파일이 아니에요.'));
  const r = cleanRecipe(o);
  for (const s of r.steps) if ('skipDanger' in s.params) s.params.skipDanger = true;
  return r;
}

/* ───────── running ───────── */

/** Does one file fit this step? A tool may say so itself (recipeFits); otherwise: would it take this file alone. */
const fits = (op, it) => { try { return op.recipeFits ? !!op.recipeFits(it) : !!op.accepts([it]); } catch { return false; } };

/**
 * How a step runs on the files that fit it: all at once when the tool takes them together (merge), else one
 * file at a time (split, page edit). null: the tool takes none of them (merge with a single PDF).
 */
function batchesFor(op, mine) {
  const ok = items => { try { return !!op.accepts(items); } catch { return false; } };
  if (ok(mine)) return [mine];
  const singles = mine.filter(it => ok([it]));
  return singles.length ? singles.map(it => [it]) : null;
}

/**
 * Run a recipe on items. env: { makeCtx(op) → step context, log }. Returns the new result files
 * ({name, blob, note}) in order; the caller adds them to the workbench.
 */
export async function runRecipe(recipe, items, env, signal) {
  const r = cleanRecipe(recipe);
  let cur = items.map(it => ({ ...it, original: true }));
  let ran = 0;
  for (const [i, s] of r.steps.entries()) {
    checkCancel(signal);
    const op = opById(s.op);
    const label = t('{0}/{1} 단계: {2}', { 0: i + 1, 1: r.steps.length, 2: t(op.title) });
    const mine = cur.filter(it => fits(op, it));
    if (!mine.length) { env.log(t('{0}: 맞는 파일이 없어 건너뜀', { 0: label })); continue; }
    const batches = batchesFor(op, mine);
    if (!batches) { env.log(t('{0}: 건너뜀 (파일 수나 종류가 맞지 않음)', { 0: label })); continue; }
    const ctx = env.makeCtx(op);
    const results = new Map(); // first file of a batch → what the batch made
    let made = 0;
    for (const [bi, batch] of batches.entries()) {
      checkCancel(signal);
      ctx.progress((i + bi / batches.length) / r.steps.length, label);
      let outs;
      try { outs = (await op.run(batch, { ...s.params }, ctx)) || []; }
      catch (e) {
        if (e instanceof Cancelled || e?.name === 'AbortError' || signal?.aborted) throw new Cancelled();
        throw new Error(`${label}: ${e?.message || e}`);
      }
      checkCancel(signal);
      const list = [];
      for (const o of outs) {
        const blob = o.blob || o;
        const name = o.name || o.path || blob.name || t('이름없음');
        let det;
        try { det = await detect(blob, name); } catch { det = { ext: '', kind: 'unknown', label: '?', mime: '' }; }
        list.push({ name, blob, det, note: o.note });
      }
      results.set(batch[0], list);
      made += list.length;
    }
    ran++;
    env.log(t('{0}: {1}개 → {2}개', { 0: label, 1: mine.length, 2: made }));
    // results take the place of the first file they came from; the files they used up leave
    const used = new Set(batches.flat());
    cur = cur.flatMap(it => results.has(it) ? results.get(it) : used.has(it) ? [] : [it]);
  }
  if (!ran) throw new Error(t('레시피의 어느 단계도 이 파일들에 맞지 않았어요.'));
  return cur.filter(it => !it.original).map(({ name, blob, note }) => ({ name, blob, note }));
}

/* ───────── screens ───────── */

const stepsLine = r => r.steps.map(s => t(opById(s.op)?.title || s.op)).join(' → ');

/** A button that asks once more before doing something that can't be undone. */
function confirmButton(label, sure, act, cls = 'btn.ghost.small') {
  let armed = null;
  const b = h(`button.${cls}`, { type: 'button', onclick: () => {
    if (armed) { clearTimeout(armed); armed = null; act(); return; }
    b.textContent = t(sure); b.classList.add('armed');
    armed = setTimeout(() => { armed = null; b.textContent = t(label); b.classList.remove('armed'); }, 4000);
  } }, label);
  return b;
}

/**
 * The recipes sheet. env: { selected(), run(recipe) }. The sheet closes before a run starts, so the progress
 * bar and the stop button can be seen.
 */
export function openRecipes(env) {
  const { body, close, dialog, onGone } = openSheet('레시피'); // the subtitle line is for file names
  let { list, kept } = loadRecipes();
  /** Change the list only if the browser keeps it. */
  const commit = next => {
    try { saveRecipes(next, kept); list = next; return true; }
    catch (e) { toast(e.message, 'err'); return false; }
  };
  let dirty = false;
  const onCancel = e => { if (dirty) { e.preventDefault(); toast(t('저장하지 않은 단계가 있어요. 취소를 누르면 버립니다.'), 'err'); } };
  dialog.addEventListener('cancel', onCancel);
  onGone(() => dialog.removeEventListener('cancel', onCancel));

  const fileIn = h('input', { type: 'file', accept: '.json,application/json', hidden: true, onchange: async () => {
    const f = fileIn.files[0]; fileIn.value = '';
    if (!f) return;
    try {
      if (f.size > 256 * 1024) throw new Error(t('JSON 파일을 읽지 못했어요.'));
      const r = fromJson(await f.text());
      if (commit([...list, r])) { showList(); toast(t('레시피 "{0}"를 불러왔어요.', { 0: r.name })); }
    } catch (e) { toast(e.message, 'err'); }
  } });

  function showList(focusId = null) {
    dirty = false;
    const n = env.selected().length;
    body.replaceChildren(
      h('div.row.recipe-top',
        h('button.btn.primary', { type: 'button', id: 'recipeNew', onclick: () => edit(null) }, '새 레시피'),
        h('button.btn', { type: 'button', onclick: () => fileIn.click() }, '파일에서 불러오기'), fileIn),
      h('p.hint', t('도구를 순서대로 묶어 한 번에 실행'), '. ', n ? t('고른 파일 {0}개에 실행합니다.', { 0: n }) : t('작업대에서 파일을 고르면 실행할 수 있습니다.')),
      list.length ? h('ul.recipes', list.map((r, i) => h('li.recipe',
        h('div.recipe-main', h('b', raw(r.name)), h('span.recipe-steps', stepsLine(r))),
        h('div.row.recipe-actions',
          h('button.btn.primary.small', { type: 'button', disabled: !n, onclick: () => { close(); env.run(r); } }, '실행'),
          h('button.btn.small', { type: 'button', id: `recipeEdit${i}`, onclick: () => edit(i) }, '고치기'),
          h('button.btn.small', { type: 'button', onclick: () => downloadBlob(new Blob([toJson(r)], { type: 'application/json' }), `${r.name.replace(/[\\/:*?"<>|]/g, '_')}.recipe.json`) }, '파일로 저장'),
          confirmButton('레시피 삭제', '한 번 더 누르면 삭제', () => { if (commit(list.filter((_, j) => j !== i))) showList('recipeNew'); })))))
        : h('p.hint', '레시피가 없습니다.'));
    (focusId && document.getElementById(focusId))?.focus();
  }

  function edit(index) {
    const draft = structuredClone(index == null ? { name: '', steps: [] } : list[index]);
    const nameIn = h('input', { id: 'recipeName', value: draft.name, maxlength: 60, autocomplete: 'off', oninput: () => { dirty = true; } });
    const stepsEl = h('ol.recipe-edit');
    const pick = h('select', { id: 'recipeAdd' }, stepOps().map(o => h('option', { value: o.id }, t(o.title))));
    const err = h('p.flag.danger', { hidden: true });

    function stepFields(s, si) {
      const op = opById(s.op);
      const shown = p => !p.when || Object.entries(p.when).every(([k, v]) => [].concat(v).some(w => String(s.params[k]) === String(w)));
      const drives = key => op.params.some(q => q.when && Object.hasOwn(q.when, key));
      return op.params.filter(p => p.type !== 'password' && shown(p)).map(p => {
        const id = `rs${si}-${p.key}`;
        const v = s.params[p.key];
        const set = val => { s.params[p.key] = val; dirty = true; };
        const help = p.help ? h('small', p.help) : null;
        let input;
        if (p.type === 'select') input = h('select', { id, onchange: e => { set(e.target.value); if (drives(p.key)) drawSteps(id); } }, p.options.map(([o, l]) => h('option', { value: o, selected: String(o) === String(v) }, l)));
        else if (p.type === 'checkbox') return h('label.field.inline', { for: id }, h('input', { id, type: 'checkbox', checked: !!v, onchange: e => set(e.target.checked) }), h('span', p.label), help);
        else input = h('input', { id, type: p.type === 'number' ? 'number' : 'text', value: v ?? '', min: p.min, max: p.max, step: p.step, autocomplete: 'off',
          oninput: e => set(e.target.value) }); // checked and turned into a number on save; empty = default
        return h('label.field', { for: id }, h('span', p.label), input, help);
      });
    }
    function drawSteps(focusId = null) {
      const move = (si, d) => { [draft.steps[si + d], draft.steps[si]] = [draft.steps[si], draft.steps[si + d]]; dirty = true; drawSteps(`rs${si + d}-${d < 0 ? 'up' : 'down'}`); };
      stepsEl.replaceChildren(...draft.steps.map((s, si) => h('li.recipe-step',
        h('div.row.recipe-step-head', h('b', `${si + 1}. ${t(opById(s.op).title)}`),
          h('div.row',
            h('button.btn.ghost.small', { type: 'button', id: `rs${si}-up`, disabled: si === 0, 'aria-label': t('위로'), onclick: () => move(si, -1) }, '↑'),
            h('button.btn.ghost.small', { type: 'button', id: `rs${si}-down`, disabled: si === draft.steps.length - 1, 'aria-label': t('아래로'), onclick: () => move(si, 1) }, '↓'),
            h('button.btn.ghost.small', { type: 'button', onclick: () => { draft.steps.splice(si, 1); dirty = true; drawSteps('recipeAdd'); } }, '빼기'))),
        h('div.recipe-fields', stepFields(s, si)))));
      if (!draft.steps.length) stepsEl.append(h('li.hint', '아래에서 도구를 골라 단계를 넣으세요.'));
      const f = focusId && document.getElementById(focusId);
      if (f) (f.disabled ? stepsEl.querySelector(`#${focusId.replace(/-(up|down)$/, d => d === '-up' ? '-down' : '-up')}`) || pick : f).focus();
    }
    drawSteps();
    body.replaceChildren(
      h('label.field', { for: 'recipeName' }, h('span', '이름'), nameIn),
      h('h3.recipe-h', '단계'), stepsEl,
      h('div.row.recipe-add', h('label.field', { for: 'recipeAdd' }, h('span', '도구'), pick),
        h('button.btn', { type: 'button', onclick: () => {
          if (draft.steps.length >= MAX_STEPS) { toast(t('단계는 {0}개까지 넣을 수 있어요.', { 0: MAX_STEPS }), 'err'); return; }
          const op = opById(pick.value); draft.steps.push({ op: op.id, params: stepDefaults(op) }); dirty = true; drawSteps();
        } }, '단계 넣기')),
      err,
      h('div.row-end.afoot',
        h('button.btn', { type: 'button', onclick: () => showList(index == null ? 'recipeNew' : `recipeEdit${index}`) }, '취소'),
        h('button.btn.primary', { type: 'button', onclick: () => {
          try {
            const r = cleanRecipe({ ...draft, name: nameIn.value });
            const next = [...list];
            if (index == null) next.push(r); else next[index] = r;
            if (commit(next)) showList(index == null ? 'recipeNew' : `recipeEdit${index}`);
          } catch (e) { err.textContent = e.message; err.hidden = false; }
        } }, '저장')));
    nameIn.focus();
  }

  showList();
}
