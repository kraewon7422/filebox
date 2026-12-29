// Score another engine's texts on an OCR page set: node bench/score-ocr.mjs <corpus dir> <texts.json>
// (texts.json: { name: text } or { name: { text, s } }) — same scores as the bench's ocr2 section.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cer, bagErr, summarize } from './bench.mjs';
const [dir, file] = process.argv.slice(2);
const truth = JSON.parse(readFileSync(join(dir, 'truth.json'), 'utf8'));
const got = JSON.parse(readFileSync(file, 'utf8'));
const pages = {};
let secs = 0;
for (const n of Object.keys(truth)) {
  const g = got[n], text = typeof g === 'string' ? g : g?.text ?? '';
  secs += g?.s || 0;
  pages[n] = { cer: +cer(truth[n], text).toFixed(4), bag: +bagErr(truth[n], text).toFixed(4) };
}
console.log(JSON.stringify({ secondsPerPage: +(secs / Object.keys(truth).length).toFixed(2), ...summarize(pages) }, null, 1));
