// Korean / English. Korean text is the key; js/i18n-en.js maps it to English.
//   t('{n}개 저장', { n: 3 })   → a known key, with values filled in
//   tr(anyDisplayedString)      → best effort for text built elsewhere (errors, notes, logs): exact key,
//                                 then "{0}" templates, then piece by piece. Unknown text stays as it is.
//                                 Captured values are only ever translated by exact key, so file names survive.
// Korean is the default; the choice is remembered in localStorage.
import EN from './i18n-en.js';

const KEY = 'filebox-lang';
let lang = 'ko';
try { if (globalThis.localStorage?.getItem(KEY) === 'en') lang = 'en'; } catch { /* storage blocked */ }
export const getLang = () => lang;

const HANGUL = /[가-힣]/;
const fill = (s, v) => v ? s.replace(/\{(\w+)\}/g, (m, k) => (k in v ? String(v[k]) : m)) : s;
const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Keys with placeholders become patterns, longest fixed text first (most specific wins).
// Output-file-name keys ("{0}_합침.pdf") are left out: a displayed string that looks like a file name
// is a file name, and must never be rewritten.
const FILEISH = /\.[a-z0-9]{2,4}$/i;
const TPL = Object.keys(EN).filter(k => /\{\w+\}/.test(k) && !FILEISH.test(k)).map(k => {
  const parts = k.split(/(\{\w+\})/);
  const names = [];
  const src = parts.map(p => { const m = /^\{(\w+)\}$/.exec(p); if (m) { names.push(m[1]); return '([\\s\\S]*?)'; } return esc(p); }).join('');
  return { re: new RegExp(`^${src}$`), names, en: EN[k], fixed: parts.filter(p => !/^\{\w+\}$/.test(p)).join('').length };
}).filter(x => x.fixed > 0).sort((a, b) => b.fixed - a.fixed);

export function t(ko, vars) {
  if (lang !== 'en') return fill(ko, vars);
  return fill(EN[ko] ?? ko, vars);
}

// exact key only (also with surrounding spaces kept): safe for anything
function exact(s) {
  if (EN[s] !== undefined) return EN[s];
  const tr = s.trim();
  return tr !== s && EN[tr] !== undefined ? s.replace(tr, EN[tr]) : undefined;
}

export function tr(s) {
  if (lang !== 'en' || typeof s !== 'string' || !HANGUL.test(s)) return s;
  return translate(s);
}
function translate(s) {
  const e = exact(s);
  if (e !== undefined) return e;
  // values are names, numbers or messages: only an exact key is translated, never a pattern,
  // so a file called "보고서_암호.pdf" inside a message stays exactly that
  const viaTpl = tpl(s);
  if (viaTpl !== undefined) return viaTpl;
  // pieces (lines, "a · b", "a: b"): each piece by exact key or one more template pass
  for (const sep of ['\n', ' · ', ': ']) {
    if (!s.includes(sep)) continue;
    const parts = s.split(sep);
    const out = parts.map(p => (HANGUL.test(p) ? (exact(p) ?? tpl(p) ?? p) : p));
    if (out.some((p, i) => p !== parts[i])) return out.join(sep);
  }
  return s;
}
function tpl(s) {
  for (const x of TPL) {
    const m = x.re.exec(s);
    if (!m) continue;
    const v = {};
    x.names.forEach((n, i) => { v[n] = exact(m[i + 1]) ?? m[i + 1]; });
    return fill(x.en, v);
  }
  return undefined;
}

/** Static page text: elements marked data-i18n (text), data-i18n-title / -aria (attributes). */
export function applyStatic(root = document) {
  for (const el of root.querySelectorAll('[data-i18n]')) {
    el.dataset.ko ??= el.textContent;
    el.textContent = t(el.dataset.ko);
  }
  for (const [data, attr] of [['i18nTitle', 'title'], ['i18nAria', 'aria-label']]) {
    for (const el of root.querySelectorAll(`[data-${data.replace(/[A-Z]/g, c => '-' + c.toLowerCase())}]`)) el.setAttribute(attr, t(el.dataset[data]));
  }
  document.documentElement.lang = lang;
  for (const b of root.querySelectorAll('[data-lang]')) b.setAttribute('aria-pressed', String(b.dataset.lang === lang));
}

export function setLang(l) {
  lang = l === 'en' ? 'en' : 'ko';
  try { localStorage.setItem(KEY, lang); } catch { /* ignore */ }
  if (typeof document === 'undefined') return; // node tests
  applyStatic();
  dispatchEvent(new CustomEvent('filebox:lang', { detail: lang }));
}
