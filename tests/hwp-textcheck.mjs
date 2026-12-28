// Private check: render parsed HWP JSON files to PDF and confirm no text is lost.
// Usage: node tests/hwp-textcheck.mjs <dir with *.json>   (prints counts only, never document text)
//        PDF_OUT=<dir> also writes the PDFs there (keep them outside the repo: they are private)
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as PDFLib from 'pdf-lib';
import fontkit from '../vendor/pdf-lib/fontkit.mjs';
import { textToPdf } from '../js/core/textpdf.js';
const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');

const dir = process.argv[2];
const F = n => new Uint8Array(readFileSync(new URL(`../vendor/fonts/${n}`, import.meta.url)));
const fonts = { main: F('Pretendard-Regular.ttf'), bold: F('Pretendard-Bold.ttf'), fallbacks: [F('DejaVuSans.ttf'), F('NotoSansKR-Regular.ttf')] };
const norm = s => [...s.normalize('NFC')].filter(c => !/[\s\u00AD\u200B-\u200F\u2060\uFEFF]/.test(c) && c.codePointAt(0) >= 0x20);
let bad = 0, total = 0;
for (const f of readdirSync(dir).filter(f => f.endsWith('.json')).sort()) {
  const doc = JSON.parse(readFileSync(join(dir, f), 'utf8'));
  const t0 = Date.now();
  const { bytes, pages, missing } = await textToPdf(PDFLib, fontkit, fonts, doc, { title: 't' });
  if (process.env.PDF_OUT) writeFileSync(join(process.env.PDF_OUT, f.replace('.json', '.pdf')), bytes);
  const src = norm([...doc.blocks.flatMap(b => b.type === 'p' ? [b.text] : b.cells.flat()), ...doc.footnotes].join(''));
  const pdf = await pdfjs.getDocument({ data: bytes, verbosity: 0 }).promise;
  let got = '';
  for (let i = 1; i <= pdf.numPages; i++) got += (await (await pdf.getPage(i)).getTextContent()).items.map(x => x.str).join('');
  const out = norm(got);
  // multiset compare: every source char must appear in the output at least as often
  const cnt = new Map();
  for (const c of out) cnt.set(c, (cnt.get(c) || 0) + 1);
  let lost = 0;
  const lostSet = new Map();
  for (const c of src) { const n = cnt.get(c) || 0; if (n) cnt.set(c, n - 1); else if (!missing.has(c)) { lost++; lostSet.set(c, (lostSet.get(c) || 0) + 1); } }
  if (lost && process.env.CODES) console.log("  lost code points:", [...lostSet].map(([c, n]) => `U+${c.codePointAt(0).toString(16).toUpperCase()}x${n}`).join(" "));
  const miss = [...missing.values()].reduce((a, b) => a + b, 0);
  total++;
  if (lost) bad++;
  console.log(`${f}: pages ${pages}, chars ${src.length}, lost ${lost}, undrawable ${miss}, ${Date.now() - t0} ms`);
}
console.log(`\n${total - bad}/${total} files with no lost text`);
