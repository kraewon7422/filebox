// Tiny DOM helpers shared by the app and the tool views.

/** h('div.cls#id', {attr}, ...children) */
export function h(sel, attrs, ...kids) {
  if (attrs == null || typeof attrs !== 'object' || attrs instanceof Node || Array.isArray(attrs)) { if (attrs != null) kids.unshift(attrs); attrs = {}; }
  const m = /^([a-z0-9-]+)?((?:[.#][\w-]+)*)$/i.exec(sel);
  const el = document.createElement(m[1] || 'div');
  for (const part of m[2].match(/[.#][\w-]+/g) || []) part[0] === '.' ? el.classList.add(part.slice(1)) : (el.id = part.slice(1));
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k in el && typeof v !== 'string' && k !== 'list') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat(Infinity)) if (k != null && k !== false) el.append(k instanceof Node ? k : String(k));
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
};
export function icon(name) {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('fill', 'none'); s.setAttribute('stroke', 'currentColor');
  s.setAttribute('stroke-width', '2'); s.setAttribute('stroke-linecap', 'round'); s.setAttribute('stroke-linejoin', 'round');
  s.setAttribute('aria-hidden', 'true');
  s.innerHTML = ICONS[name] || '';
  return s;
}

export function toast(msg, kind = '') {
  const box = document.getElementById('toast');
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
export function openSheet(title) {
  runGone(); // the previous view (if any) is being replaced
  const gen = ++sheetGen;
  const d = document.getElementById('sheet');
  wireSheet(d);
  document.getElementById('sheetTitle').textContent = title;
  const body = document.getElementById('sheetBody');
  body.replaceChildren();
  body.scrollTop = 0;
  if (!d.open) d.showModal();
  const alive = () => gen === sheetGen && d.open;
  const close = () => { if (alive()) d.close(); };
  /** run fn once when this sheet goes away (closed, or replaced by another tool's sheet) */
  const onGone = fn => { if (alive()) goneFns.push(fn); else fn(); };
  return { body, close, dialog: d, alive, onGone };
}

/** Ask for a value (password etc). Resolves to the string or null. */
export function ask(message, { label = '암호', type = 'password', value = '' } = {}) {
  const d = document.getElementById('ask');
  document.getElementById('askMsg').textContent = message;
  document.getElementById('askLabel').textContent = label;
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
