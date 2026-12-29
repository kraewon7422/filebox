// Copies the third-party files the app needs from node_modules into vendor/.
// vendor/ is generated (gitignored): run `npm install` then `npm run vendor`.
import { cpSync, mkdirSync, rmSync, existsSync, statSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { gzipSync, constants as Z } from 'node:zlib';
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
  ['@pdf-lib/fontkit/dist/fontkit.umd.min.js', 'pdf-lib/fontkit.umd.min.js'],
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
  ['tesseract.js-core/tesseract-core-relaxedsimd-lstm.wasm.js', 'tesseract/core/tesseract-core-relaxedsimd-lstm.wasm.js'],
  ['tesseract.js-core/tesseract-core-relaxedsimd-lstm.wasm', 'tesseract/core/tesseract-core-relaxedsimd-lstm.wasm'],
  ['@tesseract.js-data/kor/4.0.0_best_int/kor.traineddata.gz', 'tesseract/lang/kor.traineddata.gz'],
  ['@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz', 'tesseract/lang/eng.traineddata.gz'],
  // media
  ['@ffmpeg/ffmpeg/dist/esm', 'ffmpeg/ffmpeg'],
  ['@ffmpeg/util/dist/esm', 'ffmpeg/util'],
  ['@ffmpeg/core/dist/esm/ffmpeg-core.js', 'ffmpeg/core/ffmpeg-core.js'],
  ['@ffmpeg/core/dist/esm/ffmpeg-core.wasm', 'ffmpeg/core/ffmpeg-core.wasm'],
  // v12: the multi-threaded build (needs a cross-origin isolated page) for high-quality video: x264 on every core
  ['@ffmpeg/core-mt/dist/esm/ffmpeg-core.js', 'ffmpeg/core-mt/ffmpeg-core.js'],
  ['@ffmpeg/core-mt/dist/esm/ffmpeg-core.wasm', 'ffmpeg/core-mt/ffmpeg-core.wasm'],
  // QR code (phone ↔ PC transfer)
  ['qrcode-generator/dist/qrcode.mjs', 'qrcode/qrcode.mjs'],
  ['@noble/secp256k1/index.js', 'noble/secp256k1.js'],
  ['mediabunny/dist/bundles/mediabunny.min.mjs', 'mediabunny/mediabunny.min.mjs'],
  ['mediabunny/LICENSE', 'mediabunny/LICENSE'],
  ['@rhwp/core/rhwp.js', 'rhwp/rhwp.js'],
  ['@rhwp/core/rhwp_bg.wasm', 'rhwp/rhwp_bg.wasm'],
  ['@rhwp/core/LICENSE', 'rhwp/LICENSE'],
  // background removal: onnxruntime-web (MIT), the WebGPU build (also runs the same models on the CPU)
  ['onnxruntime-web/dist/ort.webgpu.min.mjs', 'ort/ort.webgpu.min.mjs'],
  ['onnxruntime-web/dist/ort-wasm-simd-threaded.asyncify.mjs', 'ort/ort-wasm-simd-threaded.asyncify.mjs'],
  ['onnxruntime-web/dist/ort-wasm-simd-threaded.asyncify.wasm', 'ort/ort-wasm-simd-threaded.asyncify.wasm'],
  // Office (LibreOffice in WebAssembly, MPL-2.0): the two big files are gzipped below
  ['@matbee/libreoffice-converter/dist/browser.js', 'libreoffice/browser.js'],
  ['@matbee/libreoffice-converter/dist/browser.worker.global.js', 'libreoffice/browser.worker.global.js'],
  ['@matbee/libreoffice-converter/wasm/soffice.js', 'libreoffice/soffice.js'],
  ['@matbee/libreoffice-converter/wasm/soffice.worker.js', 'libreoffice/soffice.worker.js'],
  // fonts
  ['pretendard/dist/web/static/woff2/Pretendard-Regular.woff2', 'fonts/Pretendard-Regular.woff2'],
  ['pretendard/dist/web/static/woff2/Pretendard-SemiBold.woff2', 'fonts/Pretendard-SemiBold.woff2'],
  ['pretendard/dist/web/static/woff2/Pretendard-Bold.woff2', 'fonts/Pretendard-Bold.woff2'],
  ['pretendard/dist/public/static/alternative/Pretendard-Regular.ttf', 'fonts/Pretendard-Regular.ttf'],
  ['pretendard/dist/public/static/alternative/Pretendard-Bold.ttf', 'fonts/Pretendard-Bold.ttf'],
  ['dejavu-fonts-ttf/ttf/DejaVuSans.ttf', 'fonts/DejaVuSans.ttf'],
  ['dejavu-fonts-ttf/LICENSE', 'fonts/DejaVu-LICENSE.txt'],
  // hanja + CJK symbols (〇 ㉠ ㉡ …) that Pretendard lacks; fetched only when a document needs it
  ['@expo-google-fonts/noto-sans-kr/400Regular/NotoSansKR_400Regular.ttf', 'fonts/NotoSansKR-Regular.ttf'],
  ['@expo-google-fonts/noto-sans-kr/LICENSE_FONT', 'fonts/NotoSansKR-OFL.txt'],
  ['@expo-google-fonts/noto-sans-kr/700Bold/NotoSansKR_700Bold.ttf', 'fonts/NotoSansKR-Bold.ttf'],
  ['@kfonts/nanum-myeongjo/src/NanumMyeongjo.ttf', 'fonts/NanumMyeongjo-Regular.ttf'],
  ['@kfonts/nanum-myeongjo/src/NanumMyeongjoBold.ttf', 'fonts/NanumMyeongjo-Bold.ttf'],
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
// fontkit's ES build imports the bare name "pako", which browsers can't resolve. The UMD build
// bundles everything, so wrap it as an ES module.
{
  let umd = readFileSync(join(out, 'pdf-lib/fontkit.umd.min.js'), 'utf8');
  // Bug fix: the TrueType subsetter copies glyph data without padding. Fonts like Pretendard have
  // odd-length glyphs, and a small subset is written with the short loca format (offset / 2), so
  // every glyph after an odd one is shifted and most Hangul disappears when the PDF is drawn.
  // Pad each glyph to 4 bytes (what the spec recommends anyway).
  const FIND = 'return this.glyf.push(o),this.loca.offsets.push(this.offset)';
  if (!umd.includes(FIND)) throw new Error('fontkit subset patch: code not found (fontkit version changed?)');
  umd = umd.replace(FIND, 'return o.length%4&&(o=function(b){var p=new b.constructor(b.length+4-b.length%4);p.fill(0);p.set(b);return p}(o)),this.glyf.push(o),this.loca.offsets.push(this.offset)');
  writeFileSync(join(out, 'pdf-lib/fontkit.mjs'),
    `// Generated by scripts/vendor.mjs from @pdf-lib/fontkit (MIT) UMD build, with a glyph-padding fix.\nconst module = { exports: {} }; const exports = module.exports;\n${umd}\nexport default module.exports;\n`);
  rmSync(join(out, 'pdf-lib/fontkit.umd.min.js'));
}
// qpdf's build is CommonJS. Wrap it as an ES module that also runs under Node (tests): Node needs
// `require` for fs/path, which ES modules don't have.
{
  const src = readFileSync(join(out, 'qpdf/qpdf.js'), 'utf8');
  writeFileSync(join(out, 'qpdf/qpdf.mjs'),
    `// Generated by scripts/vendor.mjs from @neslinesli93/qpdf-wasm (Apache-2.0).\n` +
    `const require = globalThis.process?.versions?.node ? (await import('node:module')).createRequire(import.meta.url) : undefined;\n` +
    `const __dirname = globalThis.process?.versions?.node ? (await import('node:path')).dirname((await import('node:url')).fileURLToPath(import.meta.url)) : '';\n` +
    `const module = { exports: {} }; const exports = module.exports;\n${src}\nexport default module.exports;\n`);
  rmSync(join(out, 'qpdf/qpdf.js'));
}
// LibreOffice: soffice.wasm (147 MB) and soffice.data (100 MB) are stored gzipped (46 + 27 MB): GitHub refuses
// files over 100 MB, and the download is a third. The page unpacks them with DecompressionStream (js/lib/office.js).
for (const f of ['soffice.wasm', 'soffice.data']) {
  const src = join(nm, '@matbee/libreoffice-converter/wasm', f);
  if (!existsSync(src)) { console.error('MISSING', f); process.exitCode = 1; continue; }
  const gz = gzipSync(readFileSync(src), { level: 9, memLevel: 9, strategy: Z.Z_DEFAULT_STRATEGY });
  writeFileSync(join(out, 'libreoffice', f + '.gz'), gz);
  n++; bytes += gz.length;
}
writeFileSync(join(out, 'libreoffice/LICENSE.txt'),
  'LibreOffice (https://www.libreoffice.org) and @matbee/libreoffice-converter are licensed under the\n' +
  'Mozilla Public License 2.0: https://mozilla.org/MPL/2.0/\n' +
  'Source: https://www.npmjs.com/package/@matbee/libreoffice-converter (version 2.7.2).\n' +
  'The files here are unmodified; soffice.wasm and soffice.data are gzip-compressed copies.\n');
// Background-removal models, from Hugging Face at a pinned revision, checked by SHA-256 and kept in .cache/models
// (gitignored) so a rebuild does not download them again. Chosen on 24 DIS5K test photos + 14 portraits (bench/):
// person = ormbg fp16 (portraits IoU 0.989), object = BiRefNet V2 lite fp16 (objects IoU 0.892).
{
  const { createHash } = await import('node:crypto');
  const { noCeilMode, onnxMeta } = await import('./onnx-noceil.mjs');
  const cache = join(root, '.cache', 'models');
  mkdirSync(cache, { recursive: true });
  mkdirSync(join(out, 'bgremove'), { recursive: true });
  mkdirSync(join(out, 'paddleocr'), { recursive: true });
  const sha = b => createHash('sha256').update(b).digest('hex');
  const MODELS = [
    { to: 'bgremove/person.onnx', url: 'https://huggingface.co/onnx-community/ormbg-ONNX/resolve/034e2d884afbab897e10e78fc5bb566b29533fd6/onnx/model_fp16.onnx',
      sha: '06e4236d2c2fae771f56b6e4723b6ed870a554b661ea4da4a74f650bbd53cf57', patched: '017770ac431da0ae1a3505f01d8fdbc222533d644831e38fa4c61ebad968009a' },
    { to: 'bgremove/object.onnx', url: 'https://huggingface.co/ZhengPeng7/BiRefNet-V2_lite-DIS5K/resolve/d7cd1a5619e74af544957590039dcc3268f68eab/onnx/model_fp16.onnx',
      sha: 'e43369393a48ff4fd4d3ece9bc5fb42fab89a94777a2115787edae3b87891a31' },
    // v15 accurate text recognition: PaddleOCR PP-OCRv5 (Baidu, Apache-2.0) as ONNX from RapidOCR's model store
    // (Apache-2.0), the files rapidocr 3.10.1 itself pins. Text finding (mobile) + Korean reading (mobile).
    { to: 'paddleocr/det.onnx', url: 'https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.10.0/onnx/PP-OCRv5/det/ch_PP-OCRv5_det_mobile.onnx',
      sha: '4d97c44a20d30a81aad087d6a396b08f786c4635742afc391f6621f5c6ae78ae' },
    { to: 'paddleocr/rec.onnx', url: 'https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.10.0/onnx/PP-OCRv5/rec/korean_PP-OCRv5_rec_mobile.onnx',
      sha: 'cd6e2ea50f6943ca7271eb8c56a877a5a90720b7047fe9c41a2e541a25773c9b', dict: 'paddleocr/keys.txt' },
  ];
  for (const m of MODELS) {
    const file = join(cache, m.sha + '.onnx');
    let data = existsSync(file) ? readFileSync(file) : null;
    if (!data || sha(data) !== m.sha) {
      console.log('downloading', m.to, '…');
      data = null;
      for (let attempt = 1; attempt <= 3 && !data; attempt++) { // one dropped connection must not fail a deploy
        try {
          const r = await fetch(m.url, { signal: AbortSignal.timeout(300000) });
          if (!r.ok) throw new Error('HTTP ' + r.status);
          data = Buffer.from(await r.arrayBuffer());
        } catch (e) {
          console.error(`download ${m.to} attempt ${attempt} failed: ${e.message}`);
          if (attempt < 3) await new Promise(res => setTimeout(res, 5000 * attempt));
        }
      }
      if (!data) { console.error('MODEL DOWNLOAD FAILED', m.to); process.exitCode = 1; continue; }
      if (sha(data) !== m.sha) { console.error('MODEL HASH MISMATCH', m.to); process.exitCode = 1; continue; }
      writeFileSync(file, data);
    }
    const buf = new Uint8Array(data);
    if (m.patched) {
      const k = noCeilMode(buf);
      if (sha(buf) !== m.patched) { console.error('MODEL PATCH MISMATCH', m.to, k); process.exitCode = 1; continue; }
    }
    writeFileSync(join(out, m.to), buf);
    if (m.dict) { // the characters the reader can output, kept in the model's metadata
      const keys = onnxMeta(buf, 'character');
      if (!keys) { console.error('MODEL HAS NO CHARACTER LIST', m.to); process.exitCode = 1; continue; }
      writeFileSync(join(out, m.dict), keys);
    }
    n++; bytes += buf.length;
  }
  const MIT = (who) => `MIT License\n\nCopyright (c) ${who}\n\n` +
    'Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated\n' +
    'documentation files (the "Software"), to deal in the Software without restriction, including without limitation\n' +
    'the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and\n' +
    'to permit persons to whom the Software is furnished to do so, subject to the following conditions:\n\n' +
    'The above copyright notice and this permission notice shall be included in all copies or substantial portions of\n' +
    'the Software.\n\n' +
    'THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO\n' +
    'THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE\n' +
    'AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF\n' +
    'CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS\n' +
    'IN THE SOFTWARE.\n';
  // the full Apache-2.0 text, from a package that ships it (tesseract.js is Apache-2.0 too)
  const APACHE = readFileSync(join(nm, 'tesseract.js', 'LICENSE.md'), 'utf8');
  if (!/Apache License\s+Version 2\.0/.test(APACHE)) throw new Error('Apache-2.0 text not found');
  writeFileSync(join(out, 'ort/LICENSE.txt'),
    'onnxruntime-web 1.31.1 (https://github.com/microsoft/onnxruntime, npm onnxruntime-web). Files are unmodified.\n\n' +
    MIT('Microsoft Corporation'));
  writeFileSync(join(out, 'bgremove/LICENSE.txt'),
    'person.onnx: ormbg by schirrmacher, Apache License 2.0 (https://www.apache.org/licenses/LICENSE-2.0).\n' +
    '  Source: https://huggingface.co/onnx-community/ormbg-ONNX (onnx/model_fp16.onnx, revision 034e2d8).\n' +
    '  Modified: the ceil_mode attribute of every MaxPool node is set to 0 (same output for the 1024x1024 input;\n' +
    '  needed for WebGPU). See scripts/onnx-noceil.mjs.\n' +
    'object.onnx: BiRefNet V2 lite (DIS5K) by Peng Zheng et al., MIT License, Copyright (c) 2025 Peng Zheng.\n' +
    '  Source: https://huggingface.co/ZhengPeng7/BiRefNet-V2_lite-DIS5K (onnx/model_fp16.onnx, revision d7cd1a5), unmodified.\n' +
    '\n==== object.onnx ====\n' + MIT('2025 Peng Zheng') + '\n==== person.onnx ====\n' + APACHE);
  writeFileSync(join(out, 'paddleocr/LICENSE.txt'),
    'det.onnx, rec.onnx: PaddleOCR PP-OCRv5 models (ch_PP-OCRv5_det_mobile, korean_PP-OCRv5_rec_mobile),\n' +
    '  Copyright (c) Baidu / PaddlePaddle Authors, Apache License 2.0 (https://github.com/PaddlePaddle/PaddleOCR).\n' +
    '  ONNX conversion by RapidOCR (RapidAI), Apache License 2.0: https://www.modelscope.cn/models/RapidAI/RapidOCR\n' +
    '  (revision v3.10.0), unmodified. keys.txt is the character list stored in rec.onnx\'s metadata.\n' +
    '  The text-finding and reading steps in js/core/paddle.js and js/workers/paddleocr.worker.js follow RapidOCR\'s\n' +
    '  processing (Apache-2.0, https://github.com/RapidAI/RapidOCR).\n\n' + APACHE);
}
// The HWP parser is our own file (copied from hwp-mcp); it lives in js/py/, not vendor/.
console.log(`vendor: ${n}/${FILES.length + 4} entries, ${(bytes / 1048576).toFixed(1)} MB`);
