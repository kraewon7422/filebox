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
| DejaVu Sans | Bitstream Vera / public-domain style license | math and symbol fallback in PDFs |
| Noto Sans KR | OFL-1.1 | hanja and CJK symbol fallback in PDFs (〇 ㉠ …), downloaded only when needed |
| tesseract.js 7 + tesseract.js-core 7 | Apache-2.0 | text recognition (OCR) |
| Tesseract language data kor + eng (4.0.0_best_int, via @tesseract.js-data) | Apache-2.0 | Korean and English OCR models |
| libheif-js | LGPL-3.0 | reading iPhone HEIC photos |
| qpdf-wasm | Apache-2.0 | PDF passwords |
| ffmpeg.wasm | LGPL-2.1+ | media (v5) |
| qrcode-generator (Kazuhiko Arase) | MIT | QR code for phone ↔ PC transfer (v8) |
