# Third-party notices

## ALZip formats (.egg / .alz / AZO) — unegg, unalz, libazo

The EGG and ALZ readers and the AZO decompressor are JavaScript ports of three Rust projects
by GitHub user alkegi, all under the MIT License:

- unegg — https://github.com/alkegi/unegg → `js/core/egg.js`, `js/core/lea.js`, `js/core/lzma.js` (EGG header handling), `js/core/aes.js` (AE-2 counter mode)
- unalz — https://github.com/alkegi/unalz → `js/core/alz.js`, `js/core/bzip2.js` (ALZ "DLZ" framing)
- libazo — https://github.com/alkegi/libazo → `js/core/azo.js`

The ports are modified versions (rewritten in JavaScript for the browser); they are not the
original software.

```
MIT License

Copyright (c) 2026 Sungjoon Moon

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### Test samples

- `samples/public/egg/*.egg` (from unegg `tests/data/`) and `samples/public/alz/*` (from unalz
  `tests/data/`) are dedicated to the public domain under CC0 1.0 — see the `README.md` next to them.
- `samples/public/egg/libazo/*.azo` (from libazo `tests/data/`, originally from
  https://github.com/kippler/xunazo, Copyright (C) 2018 kippler@gmail.com) are redistributed
  unmodified under the zlib-style license in `samples/public/egg/libazo/LICENSE`.

## Other components (copied into vendor/ by `npm run vendor`, not stored in this repo)

| Component | License | Used for |
|---|---|---|
| 7-Zip 24.09 via 7z-wasm | LGPL-2.1 (+ unRAR restriction) | 7z, rar, cab, iso, xz, bz2, zst… |
| pdf-lib, @pdf-lib/fontkit | MIT | building PDFs. fontkit's TrueType subsetter is patched at vendor time to pad glyph data (see scripts/vendor.mjs) |
| pdf.js (pdfjs-dist) | Apache-2.0 | reading/drawing PDFs |
| Pyodide | MPL-2.0 | running the HWP parser (js/py/hwp_fast.py, the author's own code) in the browser |
| Pretendard | OFL-1.1 | UI font and main PDF font |
| onnxruntime-web 1.31.1 | MIT | running the background-removal models (WebGPU, or the CPU) |
| ormbg (onnx-community/ormbg-ONNX, fp16) | Apache-2.0 | background removal, "person". Modified at build time: MaxPool ceil_mode set to 0 (scripts/onnx-noceil.mjs; same output) |
| BiRefNet V2 lite DIS5K (ZhengPeng7) | MIT | background removal, "object", unmodified |
| DejaVu Sans | Bitstream Vera / public-domain style license | math and symbol fallback in PDFs |
| Noto Sans KR (regular, bold) | OFL-1.1 | hanja and CJK symbol fallback in PDFs (〇 ㉠ …) and the sans font for HWP → PDF, downloaded only when needed |
| tesseract.js 7 + tesseract.js-core 7 | Apache-2.0 | text recognition (OCR) |
| Tesseract language data kor + eng (4.0.0_best_int, via @tesseract.js-data) | Apache-2.0 | Korean and English OCR models |
| libheif-js | LGPL-3.0 | reading iPhone HEIC photos |
| qpdf-wasm | Apache-2.0 | PDF passwords |
| @ffmpeg/ffmpeg, @ffmpeg/util (ffmpegwasm) | MIT | media (v5): the loader |
| @ffmpeg/core (ffmpegwasm; FFmpeg with x264, x265, libvpx, lame …) | GPL-2.0-or-later | media (v5): the engine, a separate file (vendor/ffmpeg). Source: https://github.com/ffmpegwasm/ffmpeg.wasm (tag v0.12.x / core 0.13.0) and https://ffmpeg.org |
| qrcode-generator (Kazuhiko Arase) | MIT | QR code for phone ↔ PC transfer (v8) |
| Mediabunny (Vanilagy) | MPL-2.0 | video conversion on the browser's own codecs (v9.2); unmodified file vendor/mediabunny, source https://github.com/Vanilagy/mediabunny |
| @noble/secp256k1 (Paul Miller) | MIT | Signs the connection messages for transfer without a server (v9) |
| rhwp / @rhwp/core 0.9.3 (Edward Kim) | MIT (bundled Rust crates MIT / Apache-2.0 / BSD-3-Clause, listed in its notices) | HWP/HWPX page layout for HWP → PDF (v9.5); unmodified files vendor/rhwp, source https://github.com/edwardkim/rhwp. js/core/svgpdf.js ports its equation-glyph table (src/renderer/equation/hancom_glyphs.rs) |
| Nanum Myeongjo (NAVER, via @kfonts/nanum-myeongjo) | OFL-1.1 | serif font for HWP → PDF (stands in for 함초롬바탕), downloaded only when needed |
| LibreOffice in WebAssembly via @matbee/libreoffice-converter 2.7.2 | MPL-2.0 | Office documents → PDF and between Office formats (v10); unmodified files in vendor/libreoffice, soffice.wasm and soffice.data stored gzip-compressed. Source: https://www.libreoffice.org and https://www.npmjs.com/package/@matbee/libreoffice-converter |

## Command line and MCP server (`cli/`, installed by `npm install` there, not stored in this repo)

| Component | License | Used for |
|---|---|---|
| puppeteer-core | Apache-2.0 | running the app in a headless Chrome or Edge |
| @modelcontextprotocol/sdk | MIT | the MCP server (stdio) |
| zod | MIT | MCP tool input checks |
