// Every tool is an "op": items in → items out. That one shape is what lets recipes (v6) chain anything.
//
// defineOp({
//   id, group, title, desc,
//   accepts(items) → boolean        which selections it works on (items carry .det = detect() result)
//   suggest?(items) → boolean       highlight as the obvious next step
//   params?: [{key,label,type:'number'|'text'|'select'|'checkbox'|'password'|'range', default, options:[[v,label]], min,max,step, help}]
//   run(items, params, ctx) → Promise<[{name, blob, note?}]>     non-interactive (usable in recipes)
//   view?(items, ctx) → Promise<void>                            interactive tool in the big sheet; adds items via ctx.add()
//   recipe?: boolean                                             default true when run() exists
//   standalone?: boolean           usable with nothing chosen (its screen finds its own files)
//   recipeFits?(item) → boolean     in a recipe: which single files this step takes (default: accepts([item]))
// })
// ctx: { progress(f, msg), log(msg, kind), signal, ask(msg, opts), add(outItems, fromItem), sheet(title) }

export const GROUPS = ['정보', '압축', '문서', 'PDF', '이미지', '개인정보', '미디어', '정리', '전송'];
export const OPS = [];

export function defineOp(op) {
  if (OPS.some(o => o.id === op.id)) throw new Error(`duplicate op ${op.id}`);
  if (!GROUPS.includes(op.group)) throw new Error(`unknown group ${op.group}`);
  op.params ||= [];
  if (op.recipe === undefined) op.recipe = !!op.run;
  OPS.push(op);
  return op;
}

export function opsFor(items) {
  if (!items.length) return [];
  return OPS.filter(o => { try { return o.accepts(items); } catch { return false; } });
}

export function defaults(op) {
  const p = {};
  for (const x of op.params) p[x.key] = typeof x.default === 'function' ? x.default() : x.default;
  return p;
}

/* Helpers for accepts() */
export const all = (items, f) => items.length > 0 && items.every(f);
export const one = (items, f) => items.length === 1 && f(items[0]);
export const isExt = (...exts) => it => exts.includes(it.det?.ext);
export const isKind = (...kinds) => it => kinds.includes(it.det?.kind);

export class Cancelled extends Error { constructor() { super('멈췄어요.'); } }
export function checkCancel(signal) { if (signal?.aborted) throw new Cancelled(); }

/** Annotators run once per new item in the background (e.g. archive risk scan) and may set
 *  item.flags = [[level, message]] and item.meta = {...}. Signature: async (item) => void */
export const ANNOTATORS = [];
export function defineAnnotator(fn) { ANNOTATORS.push(fn); }
