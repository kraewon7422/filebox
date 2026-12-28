// Copies the third-party files the app needs from node_modules into vendor/.
// vendor/ is generated (gitignored): run `npm install` then `npm run vendor`.
import { cpSync, mkdirSync, rmSync, existsSync, statSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const nm = join(root, 'node_modules');
const out = join(root, 'vendor');

// [from (relative to node_modules), to (relative to vendor)]
const FILES = [
  // archives
  ['7z-wasm/7zz.es6.js', '7z/7zz.es6.js'],
  ['7z-wasm/7zz.wasm', '7z/7zz.wasm'],
  ['7z-wasm/License.txt', '7z/License.txt'],
  ['7z-wasm/unRarLicense.txt', '7z/unRarLicense.txt'],
  ['fflate/esm/browser.js', 'fflate/fflate.js'],
  // pdf
  ['pdf-lib/dist/pdf-lib.esm.min.js', 'pdf-lib/pdf-lib.esm.min.js'],
  ['@pdf-lib/fontkit/dist/fontkit.es.min.js', 'pdf-lib/fontkit.es.min.js'],
  ['pdfjs-dist/build/pdf.min.mjs', 'pdfjs/pdf.min.mjs'],
  ['pdfjs-dist/build/pdf.worker.min.mjs', 'pdfjs/pdf.worker.min.mjs'],
  ['pdfjs-dist/cmaps', 'pdfjs/cmaps'],
  ['pdfjs-dist/standard_fonts', 'pdfjs/standard_fonts'],
  ['@neslinesli93/qpdf-wasm/dist/qpdf.js', 'qpdf/qpdf.js'],
  ['@neslinesli93/qpdf-wasm/dist/qpdf.wasm', 'qpdf/qpdf.wasm'],
  // python (HWP parser runs on Pyodide)
  ['pyodide/pyodide.mjs', 'pyodide/pyodide.mjs'],
  ['pyodide/pyodide.js', 'pyodide/pyodide.js'],
  ['pyodide/pyodide.asm.mjs', 'pyodide/pyodide.asm.mjs'],
  ['pyodide/pyodide.asm.wasm', 'pyodide/pyodide.asm.wasm'],
  ['pyodide/python_stdlib.zip', 'pyodide/python_stdlib.zip'],
  ['pyodide/pyodide-lock.json', 'pyodide/pyodide-lock.json'],
  // images
  ['libheif-js/libheif-wasm/libheif-bundle.mjs', 'libheif/libheif-bundle.mjs'],
  // OCR
  ['tesseract.js/dist/tesseract.esm.min.js', 'tesseract/tesseract.esm.min.js'],
  ['tesseract.js/dist/worker.min.js', 'tesseract/worker.min.js'],
  ['tesseract.js-core/tesseract-core-lstm.wasm.js', 'tesseract/core/tesseract-core-lstm.wasm.js'],
  ['tesseract.js-core/tesseract-core-simd-lstm.wasm.js', 'tesseract/core/tesseract-core-simd-lstm.wasm.js'],
  ['tesseract.js-core/tesseract-core-lstm.wasm', 'tesseract/core/tesseract-core-lstm.wasm'],
  ['tesseract.js-core/tesseract-core-simd-lstm.wasm', 'tesseract/core/tesseract-core-simd-lstm.wasm'],
  ['@tesseract.js-data/kor/4.0.0_best_int/kor.traineddata.gz', 'tesseract/lang/kor.traineddata.gz'],
  // media
  ['@ffmpeg/ffmpeg/dist/esm', 'ffmpeg/ffmpeg'],
  ['@ffmpeg/util/dist/esm', 'ffmpeg/util'],
  ['@ffmpeg/core/dist/esm/ffmpeg-core.js', 'ffmpeg/core/ffmpeg-core.js'],
  ['@ffmpeg/core/dist/esm/ffmpeg-core.wasm', 'ffmpeg/core/ffmpeg-core.wasm'],
  // fonts
  ['pretendard/dist/web/static/woff2/Pretendard-Regular.woff2', 'fonts/Pretendard-Regular.woff2'],
  ['pretendard/dist/web/static/woff2/Pretendard-SemiBold.woff2', 'fonts/Pretendard-SemiBold.woff2'],
  ['pretendard/dist/web/static/woff2/Pretendard-Bold.woff2', 'fonts/Pretendard-Bold.woff2'],
  ['pretendard/dist/public/static/alternative/Pretendard-Regular.ttf', 'fonts/Pretendard-Regular.ttf'],
  ['pretendard/dist/public/static/alternative/Pretendard-Bold.ttf', 'fonts/Pretendard-Bold.ttf'],
];

rmSync(out, { recursive: true, force: true });
let n = 0, bytes = 0;
const size = p => statSync(p).isDirectory()
  ? readdirSync(p).reduce((s, f) => s + size(join(p, f)), 0) : statSync(p).size;
for (const [from, to] of FILES) {
  const src = join(nm, from);
  if (!existsSync(src)) { console.error('MISSING', from); process.exitCode = 1; continue; }
  const dst = join(out, to);
  mkdirSync(dirname(dst), { recursive: true });
  cpSync(src, dst, { recursive: true });
  n++; bytes += size(src);
}
// The HWP parser is our own file (copied from hwp-mcp); it lives in js/py/, not vendor/.
console.log(`vendor: ${n}/${FILES.length} entries, ${(bytes / 1048576).toFixed(1)} MB`);
