# Filebox (파일상자)

**A file toolbox that runs entirely in your browser. Nothing to install, nothing uploaded.**

**Live: https://kraewon7422.github.io/filebox/** · [한국어 설명은 아래에](#한국어)

Open archives (ZIP, 7Z, RAR, and the Korean ALZ and EGG), turn HWP documents and Word, Excel or PowerPoint files into PDF, work on PDFs and images, read text from scans, black out personal data, convert and edit video, and send files between your phone and computer. All of it happens in the browser tab on your own device. Once a tool has been opened, it also works offline.

## Why I made it

I kept running into the same small problems: a computer where I couldn't install Bandizip, ALZip or Hangul; an `.alz` or `.hwp` file sent by someone who assumed I had them; online converters that wanted me to upload documents with personal information in them. Each problem has a program for it, but not one place for all of them, and not one that works without installing or uploading anything. So I built one, and measured it against the native tools until it was close enough to use every day.

## What it does

| Area | Tools |
|---|---|
| Archives | Extract ZIP, 7Z, RAR, ALZ, EGG, TAR (gz, bz2, xz, zst), CAB, ISO, split and password-protected archives; broken Korean file names repaired (CP949); risky files flagged. Create ZIP, 7Z, TAR.GZ, TAR.XZ |
| Documents | HWP/HWPX to PDF, text or Word; Word, Excel, PowerPoint to PDF and between formats; text to PDF |
| PDF | Merge, split, reorder, compress, page numbers, watermark, lock/unlock, repair, grayscale, sign; PDF to images, text, Word, tables to Excel; images to PDF |
| OCR | Korean and English text from scans and photos into searchable PDF or text: PaddleOCR (PP-OCRv5) in the browser with its own word spacing and reading order, or Tesseract for speed |
| Privacy | Find and really remove (not cover) resident numbers, phone numbers, addresses, cards; strip photo location data |
| Images | Convert JPG, PNG, WebP, AVIF, HEIC (iPhone), GIF, BMP, TIFF, ICO; resize; stitch screenshots; remove backgrounds; photo of a page to a clean scan |
| Video and audio | Convert, cut exactly without re-encoding, join, rotate, crop, change speed, mute, fit to a size (e.g. 8 MB), GIF, audio extraction; SMI ↔ SRT subtitles |
| More | Recipes (several steps in one go), duplicate finder, document diff, phone ↔ PC transfer by QR code, previews of PDF, HWP, Office files, images, archives |

Interface in Korean or English (`한 | EN`, top right). Four themes (palette button).

## How fast, compared with native tools

Measured on the same files against Python's zlib/lzma, PyMuPDF, Pillow, native ffmpeg, native PaddleOCR and Hangul 2024. Full report: [`bench/REPORT.md`](bench/REPORT.md) (Korean).

| Task | Filebox | Native tool |
|---|---|---|
| Extract a ZIP of 600 files | 0.71 s | 0.70 s |
| Create a ZIP of 240 files (52 MB) | 0.60 s | 1.08 s |
| Shrink a 66 MB PDF | 3.7 s → 2.76 MB, text kept | 4.5 s → 3.79 MB |
| OCR, hard pages (character / word error) | 0.94% / 3.6% | 0.90% / 18% (PaddleOCR) |
| OCR, unseen pages | 1.00% / 4.2% | 1.03% / 17% |
| Convert 30 s of 720p video | 8–12 s, same quality and size | 2.7–3.2 s |
| HWP to PDF layout | 12 of 23 page counts match | Hangul 2024 |

Where it is slower and why: video runs as WebAssembly without the CPU's vector instructions (about 3× slower than native ffmpeg), and HWP layout still differs from Hangul on about half of real documents (the text itself is complete).

## Use it

Just open **https://kraewon7422.github.io/filebox/** in Chrome, Edge or Whale (Safari is not tested yet), and drop files in. Large engines (Office, OCR, video) download the first time you use them and are kept by the browser.

## Command line and AI tools (CLI + MCP)

The same tools from a terminal, or for an AI assistant. It runs the app in a headless Chrome or Edge on your computer: files go from your disk into that local browser and the results come back to your disk.

```
git clone https://github.com/kraewon7422/filebox
cd filebox/cli
npm install
npm install -g .          # the "filebox" command

filebox tools                              # all tools and their settings
filebox tools report.hwp                   # the tools that take this file
filebox info mystery-file                  # what a file really is
filebox hwp-to-pdf report.hwp -o out       # run a tool
filebox unpack archive.alz -p 1234         # with a password
filebox ocr scan.pdf -s output=txt         # with a setting
filebox ocr scan.pdf --json                # machine-readable
```

Needs Node.js 20+ and Chrome or Edge. By default it loads the app from the live site (only the app's code comes from there); `--local` uses this repository's copy instead (after `npm ci && npm run vendor` in the repository root), fully offline.

**MCP server** (stdio) with three tools: `filebox_tools`, `filebox_inspect`, `filebox_run`. For Claude Code:

```
claude mcp add filebox -- node /path/to/filebox/cli/filebox.mjs mcp
```

Other MCP clients: command `node`, arguments `["/path/to/filebox/cli/filebox.mjs", "mcp"]` (on macOS and Linux the installed `filebox mcp` works too). Text results (OCR, HWP text) also come back in the answer.

## Develop

Needs Node.js 24, Python 3 with Pillow and OpenCV (to generate test samples), and Chrome.

```
npm ci              # exact dependencies (package-lock.json)
npm run vendor      # copy the engines the app uses into vendor/ (~160 MB)
npm run samples     # generate test files
npm run serve       # http://localhost:8790
```

The Office engine needs a cross-origin isolated page: `npm run serve` sends the headers, and on GitHub Pages the service worker adds them (the first visit reloads once).

Tests:

```
npm test                          # unit tests (Node)
npm run e2e                       # browser tests (screenshots in tests/out/)
node tests/e2e.mjs ocr            # one group
node tests/soak.mjs 3             # heavy tools in one tab, 3 rounds: memory must not grow
node tests/deploy-check.mjs       # fresh clone, built and served under /filebox/
node cli/check.mjs                # command line + MCP server
```

Every push to `main` runs the unit tests and the deployment check on GitHub Actions and publishes the site only if they pass.

Layout: `js/ops/` tools (one `defineOp` each), `js/core/` file formats (ZIP, TAR, ALZ, EGG, PDF…), `js/lib/` engines, `js/workers/` heavy work off the main thread, `server/share.mjs` optional local transfer server, `cli/` command line and MCP, `bench/` benchmarks, `tests/`.

## License

MIT for this project's code. The bundled engines and models keep their own licenses (LibreOffice MPL-2.0, ffmpeg.wasm GPL-2.0-or-later, 7-Zip LGPL-2.1, PaddleOCR Apache-2.0, and others): see [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).

---

## 한국어

**브라우저 안에서만 돌아가는 파일 도구 모음. 설치도, 업로드도 없습니다.**

**바로 쓰기: https://kraewon7422.github.io/filebox/**

압축 풀기(ZIP, 7Z, RAR, ALZ, EGG), HWP와 Word·Excel·PowerPoint를 PDF로, PDF와 이미지 도구, 스캔본 글자 인식, 개인정보 가리기, 영상 변환과 편집, 폰 ↔ PC 전송을 한곳에서 합니다. 모든 처리는 내 기기의 브라우저 탭 안에서 하고, 한 번 연 도구는 인터넷 없이도 됩니다.

### 만든 이유

반디집, 알집, 한글을 깔 수 없는 컴퓨터에서 `.alz`나 `.hwp` 파일을 받는 일이 자주 있었습니다. 온라인 변환 사이트는 개인정보가 든 문서를 올려야 했고요. 문제마다 프로그램은 있지만, 설치도 업로드도 없이 한곳에서 되는 건 없었습니다. 그래서 직접 만들고, 매일 쓸 만해질 때까지 기존 프로그램과 나란히 재며 고쳤습니다.

### 할 수 있는 것

- **압축**: ZIP, 7Z, RAR, ALZ, EGG, TAR, CAB, ISO 등 풀기(분할, 암호 포함), 깨진 한글 파일 이름 복구, 위험한 파일 표시. ZIP, 7Z, TAR.GZ, TAR.XZ 만들기
- **문서**: HWP/HWPX를 PDF, 텍스트, Word로. Word·Excel·PowerPoint를 PDF로, 형식끼리 바꾸기
- **PDF**: 합치기, 나누기, 쪽 정리, 용량 줄이기, 쪽 번호, 워터마크, 암호, 복구, 흑백, 서명, 이미지·텍스트·Word로, 표를 엑셀로
- **글자 인식(OCR)**: 한국어+영어. PaddleOCR(PP-OCRv5)을 브라우저에서 돌리고 띄어쓰기와 읽는 순서는 직접 만든 방식으로 잡음. 빠른 Tesseract도 고를 수 있음
- **개인정보**: 주민번호, 전화, 주소, 카드 번호를 찾아 실제로 지움(검은 상자만 덮지 않음). 사진 위치 정보 지우기
- **이미지**: HEIC(아이폰) 포함 형식 바꾸기, 크기 줄이기, 스크린샷 이어 붙이기, 배경 지우기, 문서 사진을 스캔본으로
- **영상·소리**: 변환, 다시 압축 없이 정확하게 자르기, 합치기, 돌리기, 화면 자르기, 속도, 소리 빼기, 용량 맞추기, GIF, 소리 추출, SMI ↔ SRT 자막
- **그 밖에**: 레시피(여러 작업 한 번에), 중복 파일 찾기, 문서 비교, QR로 폰 ↔ PC 전송, 미리보기

### 속도

기존 프로그램과 같은 파일로 잰 결과는 위 표와 [`bench/REPORT.md`](bench/REPORT.md)에 있습니다. 압축, PDF, 사진, 글자 인식은 같거나 더 낫고, 영상은 약 3배 느리며, HWP 쪽 모양은 한글과 아직 다를 때가 있습니다(글자는 빠짐없이 나옵니다).

### 명령줄과 AI 도구 (CLI, MCP)

```
git clone https://github.com/kraewon7422/filebox
cd filebox/cli
npm install
npm install -g .

filebox hwp-to-pdf 보고서.hwp -o out
filebox unpack 자료.alz -p 1234
filebox ocr 스캔.pdf -s output=txt
claude mcp add filebox -- node <폴더>/filebox/cli/filebox.mjs mcp      # Claude Code에 MCP로 등록
```

내 컴퓨터의 크롬이나 엣지를 화면 없이 켜서 같은 앱으로 처리합니다. 파일은 밖으로 나가지 않습니다. Node.js 20 이상과 크롬 또는 엣지가 필요합니다.

### 개발

`npm ci`, `npm run vendor`, `npm run samples`, `npm run serve` 순서로 실행합니다. 테스트 명령은 위 영어 부분과 같습니다.

### 라이선스

이 프로젝트 코드는 MIT. 함께 쓰는 엔진과 모델의 라이선스는 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)에 있습니다.
