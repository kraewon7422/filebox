// Tiny DOM helpers shared by the app and the tool views.
// Every string child and title/aria-label/placeholder/alt goes through tr(), so English mode needs no
// per-call wrapping. File names must be passed as text(name) so they are never "translated".
import { tr } from './i18n.js';

const TR_ATTRS = new Set(['title', 'aria-label', 'placeholder', 'alt']);
/** A text node that is shown exactly as given (file names, paths). */
export const text = s => document.createTextNode(String(s));
/** An attribute value or child shown exactly as given (already translated, or a file name). */
export const raw = s => new Raw(s);
class Raw { constructor(s) { this.s = String(s); } toString() { return this.s; } }

/** h('div.cls#id', {attr}, ...children) */
export function h(sel, attrs, ...kids) {
  if (attrs == null || typeof attrs !== 'object' || attrs instanceof Node || attrs instanceof Raw || Array.isArray(attrs)) { if (attrs != null) kids.unshift(attrs); attrs = {}; }
  const m = /^([a-z0-9-]+)?((?:[.#][\w-]+)*)$/i.exec(sel);
  const el = document.createElement(m[1] || 'div');
  for (const part of m[2].match(/[.#][\w-]+/g) || []) part[0] === '.' ? el.classList.add(part.slice(1)) : (el.id = part.slice(1));
  for (let [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (v instanceof Raw) v = v.s;
    else if (TR_ATTRS.has(k) && typeof v === 'string') v = tr(v);
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k in el && typeof v !== 'string' && k !== 'list') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat(Infinity)) if (k != null && k !== false) el.append(k instanceof Node ? k : k instanceof Raw ? k.s : tr(String(k)));
  return el;
}

const ICONS = {
  download: '<path d="M12 4v11m0 0-4.5-4.5M12 15l4.5-4.5M5 19h14" />',
  eye: '<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/>',
  x: '<path d="M6 6l12 12M18 6 6 18"/>',
  folder: '<path d="M3 7h6l2 2h10v10H3z"/>',
  file: '<path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4"/>',
  up: '<path d="M12 19V5m0 0-6 6m6-6 6 6"/>',
  down: '<path d="M12 5v14m0 0-6-6m6 6 6-6"/>',
  rotate: '<path d="M20 12a8 8 0 1 1-2.3-5.6M20 4v5h-5"/>',
  // tool icons: one 24px grid, same stroke
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7.5v.01"/>',
  tag: '<path d="M3 12V4h8l10 10-8 8z"/><circle cx="7.5" cy="7.5" r="1.4"/>',
  zip: '<rect x="5" y="3" width="14" height="18" rx="2"/><path d="M12 3v2M12 7v2M12 11v2"/><rect x="10" y="14" width="4" height="4" rx="1"/>',
  unpack: '<path d="M3 9h18v11a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z"/><path d="M3 9l2-5h14l2 5"/><path d="M12 18v-6m-3 3 3 3 3-3"/>',
  rename: '<path d="M4 7V5h11v2M9.5 5v14M7 19h5"/><path d="M15 13l4 4M19 13l-4 4"/>',
  docpdf: '<path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4"/><path d="M9 13h6m-2-2 2 2-2 2"/>',
  text: '<path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4"/><path d="M9 12h6M9 15h6M9 18h4"/>',
  table: '<rect x="3.5" y="5" width="17" height="14" rx="1.5"/><path d="M3.5 9.5h17M3.5 14h17M9 5v14"/>',
  convert: '<path d="M4 8h13l-3-3M20 16H7l3 3"/>',
  eraser: '<path d="M7 21h13"/><path d="M5.5 15.5 15 6l4 4-9.5 9.5H8z"/><path d="M10 11l4 4"/>',
  shrink: '<path d="M4 14h6v6M20 10h-6V4"/><path d="M14 10l7-7M3 21l7-7"/>',
  scan: '<path d="M4 8V4h4M16 4h4v4M20 16v4h-4M8 20H4v-4"/><path d="M7 12h10"/>',
  stitch: '<rect x="6" y="2" width="12" height="9" rx="1.5"/><rect x="6" y="13" width="12" height="9" rx="1.5"/><path d="M9 11v2M15 11v2"/>',
  merge: '<rect x="3" y="3" width="8" height="10" rx="1"/><rect x="13" y="3" width="8" height="10" rx="1"/><path d="M7 13v3a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2v-3M12 18v3"/>',
  split: '<circle cx="6" cy="6" r="2.5"/><circle cx="6" cy="18" r="2.5"/><path d="M8 7.5 20 19M8 16.5 20 5"/>',
  pages: '<rect x="3" y="3" width="7.5" height="9" rx="1"/><rect x="13.5" y="3" width="7.5" height="9" rx="1"/><rect x="3" y="15" width="7.5" height="6" rx="1"/><rect x="13.5" y="15" width="7.5" height="6" rx="1"/>',
  contrast: '<circle cx="12" cy="12" r="9"/><path d="M12 3a9 9 0 0 1 0 18z" fill="currentColor" stroke="none"/>',
  hash: '<path d="M5 9h15M4 15h15M10 3 8 21M16 3l-2 18"/>',
  stamp: '<path d="M9 13V9a3 3 0 1 1 6 0v4"/><path d="M5 13h14v4H5zM7 21h10"/>',
  lock: '<rect x="4.5" y="11" width="15" height="10" rx="2"/><path d="M8 11V7.5a4 4 0 0 1 8 0V11"/>',
  unlock: '<rect x="4.5" y="11" width="15" height="10" rx="2"/><path d="M8 11V7.5a4 4 0 0 1 7.6-1.7"/>',
  repair: '<path d="M14.5 5.5a4 4 0 0 0 4.9 4.9L21 12l-9 9-3-3 9-9"/><path d="M9.5 5.5 7 3 3 7l2.5 2.5"/>',
  pen: '<path d="M4 20l1-4L16 5l3 3L8 19z"/><path d="M14 7l3 3"/>',
  image: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="2"/><path d="M21 16l-5-5-9 9"/>',
  box: '<path d="M4 8 12 4l8 4v9l-8 4-8-4z"/><path d="M4 8l8 4 8-4M12 12v9"/>',
  music: '<path d="M9 18V5l11-2v13"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="17.5" cy="16" r="2.5"/>',
  film: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 4v16M17 4v16M3 9h4M3 15h4M17 9h4M17 15h4"/>',
  gif: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M10 10H8.5a1.5 1.5 0 0 0-1.5 1.5v1a1.5 1.5 0 0 0 1.5 1.5H10v-2M12.5 10v4M15 14v-4h2.5M15 12h2"/>',
  ocr: '<path d="M4 8V4h4M16 4h4v4M20 16v4h-4M8 20H4v-4"/><path d="M8.5 15l2.5-6 2.5 6M9.3 13h3.4M15.5 9v6"/>',
  copies: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V5.5A1.5 1.5 0 0 0 14.5 4h-9A1.5 1.5 0 0 0 4 5.5v9A1.5 1.5 0 0 0 5.5 16H8"/><path d="M11.5 14h5"/>',
  diff: '<path d="M6 3v12M6 15a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM18 21V9M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6z"/><path d="M14 18H9.5M9.5 6H14"/>',
  phone: '<rect x="3" y="5" width="7" height="14" rx="1.5"/><path d="M6 16.5h1"/><rect x="13" y="4" width="8" height="11" rx="1"/><path d="M11 21h12M17 15v6"/><path d="M10.5 9.5h2m-1-1 1 1-1 1"/>',
  redact: '<path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4"/><rect x="8.5" y="11" width="7" height="3" fill="currentColor"/><path d="M8.5 17.5h4"/>',
};
export function icon(name, cls = '') {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('fill', 'none'); s.setAttribute('stroke', 'currentColor');
  if (cls) s.setAttribute('class', cls);
  s.setAttribute('stroke-width', '1.75'); s.setAttribute('stroke-linecap', 'round'); s.setAttribute('stroke-linejoin', 'round');
  s.setAttribute('aria-hidden', 'true');
  s.innerHTML = ICONS[name] || '';
  return s;
}

export function toast(msg, kind = '') {
  const box = document.getElementById('toast');
  // an open modal dialog sits above everything else: show the message inside it
  const host = [...document.querySelectorAll('dialog[open]')].pop() || document.body;
  if (box.parentElement !== host) {
    host.append(box);
    if (host !== document.body) host.addEventListener('close', () => document.body.append(box), { once: true });
  }
  const el = h('div', { class: kind }, msg);
  box.append(el);
  setTimeout(() => el.remove(), kind === 'err' ? 7000 : 3500);
}

export function downloadBlob(blob, name) {
  const a = h('a', { href: URL.createObjectURL(blob), download: name.split('/').pop() });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
}

/** Object URLs made for previews; revoked when the sheet closes. */
const sheetUrls = [];
export function previewUrl(blob) { const u = URL.createObjectURL(blob); sheetUrls.push(u); return u; }
let sheetWired = false;
function wireSheet(d) {
  if (sheetWired) return;
  sheetWired = true;
  d.addEventListener('close', () => {
    // the close event arrives a moment later: if a new sheet opened meanwhile, it is not ours to clear
    if (d.open) return;
    runGone();
    // stop media, free memory
    document.getElementById('sheetBody').replaceChildren();
    while (sheetUrls.length) URL.revokeObjectURL(sheetUrls.pop());
  });
}

/**
 * Open the big sheet dialog; returns {body, close, dialog, alive}.
 * Views await slow work (decoding, pdf.js): after each await they must check alive() — false once the
 * sheet was closed or reopened by another tool — and stop instead of writing into someone else's sheet.
 */
let sheetGen = 0;
let goneFns = [];
const runGone = () => { const f = goneFns; goneFns = []; for (const fn of f) { try { fn(); } catch (e) { console.warn(e); } } };
export function openSheet(title, sub = '') {
  runGone(); // the previous view (if any) is being replaced
  const gen = ++sheetGen;
  const d = document.getElementById('sheet');
  wireSheet(d);
  document.getElementById('sheetTitle').textContent = tr(title);
  const subEl = document.getElementById('sheetSub');
  if (subEl) { subEl.textContent = sub; subEl.hidden = !sub; }
  const body = document.getElementById('sheetBody');
  body.replaceChildren();
  while (sheetUrls.length) URL.revokeObjectURL(sheetUrls.pop()); // previous view's previews
  body.scrollTop = 0;
  if (!d.open) d.showModal();
  const alive = () => gen === sheetGen && d.open;
  const close = () => { if (alive()) d.close(); };
  /** run fn once when this sheet goes away (closed, or replaced by another tool's sheet) */
  const onGone = fn => { if (alive()) goneFns.push(fn); else fn(); };
  return { body, close, dialog: d, alive, onGone };
}

/** Ask for a value (password etc). Resolves to the string or null. */
// automation (the command-line tool, the MCP server) answers questions itself: fn(message, opts) → answer or null
export const askHook = { fn: null };

export function ask(message, { label = '암호', type = 'password', value = '' } = {}) {
  if (askHook.fn) return Promise.resolve(askHook.fn(message, { label, type }));
  const d = document.getElementById('ask');
  document.getElementById('askMsg').textContent = tr(message);
  document.getElementById('askLabel').textContent = tr(label);
  const inp = document.getElementById('askInput');
  inp.type = type; inp.value = value;
  return new Promise(res => {
    d.addEventListener('close', () => res(d.returnValue === 'ok' ? inp.value : null), { once: true });
    d.returnValue = '';
    document.getElementById('askCancel').onclick = () => d.close('cancel');
    d.showModal();
    inp.focus();
  });
}

/** Read up to `max` bytes of a blob as text, guessing UTF-8 / UTF-16 / CP949. */
export async function readText(blob, max = 256 * 1024) {
  const { decodeCp949 } = await import('./core/names.js');
  const b = new Uint8Array(await blob.slice(0, max).arrayBuffer());
  if (b[0] === 0xFF && b[1] === 0xFE) return new TextDecoder('utf-16le').decode(b.subarray(2));
  if (b[0] === 0xFE && b[1] === 0xFF) return new TextDecoder('utf-16be').decode(b.subarray(2));
  for (let cut = 0; cut <= (blob.size > max ? 3 : 0); cut++) { // a slice may end mid-character
    try { return new TextDecoder('utf-8', { fatal: true }).decode(b.subarray(0, b.length - cut)); } catch { /* next */ }
  }
  return decodeCp949(b) ?? decodeCp949(b.subarray(0, b.length - 1)) ?? new TextDecoder().decode(b);
}
