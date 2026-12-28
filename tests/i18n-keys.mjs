// Collects every Korean string the app can show: string literals and template literals (with ${…}
// turned into {0}, {1} …) from js/, plus data-i18n text in index.html. The English dictionary must
// cover all of them except INTERNAL (strings that are never shown, or must stay Korean).
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const HANGUL = /[가-힣]/;

// never shown to the user, or deliberately Korean (font subset, PDF producer, sample default values)
export const INTERNAL = new Set([
  '□- 0123456789주석', '파일상자 (filebox)', '파일상자 HWP→PDF', '주석',
  '한글', // the language-switch button label stays Korean in both languages
  '함초롬돋움', '바탕글', '맑은 고딕', // font and style names written inside HWPX/DOCX files
]);

function files(dir) {
  return readdirSync(dir).flatMap(n => {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) return files(p);
    return n.endsWith('.js') && n !== 'i18n-en.js' ? [p] : [];
  });
}

export function extractKeys() {
  const keys = new Set();
  const add = k => { if (HANGUL.test(k) && !INTERNAL.has(k) && !k.includes('(?:')) keys.add(k); }; // regex sources are not text
  for (const f of files(join(ROOT, 'js'))) {
    let s = readFileSync(f, 'utf8');
    s = s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    // template literals
    s = s.replace(/`((?:[^`\\]|\\.)*)`/g, (m, body) => {
      let out = '', n = 0;
      for (let j = 0; j < body.length;) {
        if (body.startsWith('${', j)) {
          let d = 1, k = j + 2;
          while (k < body.length && d) { if (body[k] === '{') d++; else if (body[k] === '}') d--; k++; }
          for (const q of body.slice(j + 2, k - 1).matchAll(/'((?:[^'\\]|\\.)*)'/g)) add(q[1]);
          out += `{${n++}}`; j = k;
        } else out += body[j++];
      }
      if (!out.includes('(?:')) add(out.replace(/\\n/g, '\n')); // regex sources are not text
      return '``';
    });
    for (const q of s.matchAll(/'((?:[^'\\\n]|\\.)*)'/g)) add(q[1].replace(/\\'/g, "'").replace(/\\n/g, '\n'));
    for (const q of s.matchAll(/"((?:[^"\\\n]|\\.)*)"/g)) add(q[1]);
  }
  // HWP parser errors (Python), shown after the worker's clean-up
  const py = readFileSync(join(ROOT, 'js', 'py', 'hwp_fast.py'), 'utf8');
  for (const q of py.matchAll(/HwpError\(f?"([^"]*)"/g)) {
    add(q[1].replace(/\{[^}]*\}/g, '{0}').replace(/\s*\(hwp_[^)]*\)/g, '').replace(/한글 프로그램으로 열어야 합니다/, '한글 프로그램에서 열어 일반 문서로 저장한 뒤 다시 넣어 주세요').replace(/ — /g, '. '));
  }
  const html = readFileSync(join(ROOT, 'index.html'), 'utf8');
  for (const q of html.matchAll(/data-i18n(?:-title|-aria)?="([^"]+)"/g)) add(q[1]);
  for (const q of html.matchAll(/data-i18n[^>]*>([^<]+)</g)) add(q[1]);
  return [...keys];
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { default: EN } = await import('../js/i18n-en.js').catch(() => ({ default: {} }));
  const missing = extractKeys().filter(k => EN[k] === undefined && EN[k.trim()] === undefined);
  console.log(JSON.stringify(missing, null, 0));
}
