# 파일상자 (Filebox)

브라우저에서 돌아가는 파일 도구 모음. 압축 풀기(ZIP, 7Z, RAR, ALZ, EGG 등), HWP를 PDF로, Word·Excel·PowerPoint를 PDF로(형식 바꾸기도), PDF와 이미지 도구, 글자 인식과 개인정보 가리기, 영상과 소리 변환, 레시피(여러 작업 한 번에), 중복 파일 찾기와 문서 비교, 폰 ↔ PC 전송.
모든 처리는 이 기기의 브라우저 안에서 하고, 파일을 서버로 보내지 않습니다. 한 번 연 도구는 오프라인에서도 작동합니다.
화면 언어: 한국어 / English (오른쪽 위 `한 | EN`).

## 쓰는 사람

설치할 것 없음. 아래 "실행"으로 띄운 주소를 크롬, 엣지, 웨일 등에서 열면 됩니다.

## 개발 환경 준비 (처음 한 번)

필요한 것:

| 도구 | 확인한 버전 | 용도 |
|---|---|---|
| Node.js | 24 | 라이브러리 설치, `vendor/` 만들기, 테스트 |
| Python + Pillow + OpenCV | 3.14 + Pillow 12 + opencv-python 4 | 테스트용 샘플 파일 만들기 (그림, 짧은 영상) |
| Google Chrome | 설치된 것 | 브라우저 테스트 (puppeteer-core가 사용) |

```
git clone <저장소> filebox
cd filebox
npm ci              # package-lock.json 그대로 설치 (약 15초)
npm run vendor      # node_modules → vendor/ 로 앱이 쓰는 파일 복사 + fontkit 패치, 오피스 엔진 압축 (약 160MB, 10초)
npm run samples     # 테스트 샘플 생성. HEIC 예제와 libarchive 테스트 파일은 GitHub에서 한 번 받아 samples/.cache에 둠
```

`vendor/`, `samples/generated/`, `samples/.cache/`는 git에 넣지 않습니다. 위 명령으로 언제든 다시 만들 수 있습니다.

## 실행

```
npm run serve       # http://localhost:8790
```

오피스 변환 엔진(LibreOffice)은 여러 스레드를 쓰기 때문에 페이지가 "cross-origin isolated" 상태여야 합니다. `npm run serve`(scripts/serve.mjs)와 `npm run share`는 필요한 헤더(COOP/COEP)를 보내고, GitHub Pages처럼 헤더를 못 정하는 곳에서는 `sw.js`가 대신 붙입니다. 그래서 처음 방문 때는 서비스 워커가 자리 잡자마자 페이지를 한 번 새로 고칩니다(작업대가 비어 있을 때만). `python -m http.server`로 띄우면 오피스 변환만 안 됩니다.

### 폰 ↔ PC 전송

두 가지 방법이 있습니다. 어느 쪽이든 파일은 폰과 PC 사이로 바로 갑니다.

**공개된 사이트(GitHub Pages)에서:** 서버가 필요 없습니다. "폰 ↔ PC 전송"을 누르고 폰으로 QR을 찍으면 됩니다. 두 기기가 서로를 찾는 짧은 연결 메시지만 공개 Nostr 중계 서버를 거치는데, 방 코드로 만든 키로 암호화돼 있어서 중계 서버는 내용을 읽을 수 없습니다. 같은 와이파이면 가장 잘 되고, 다른 네트워크끼리는 공유기 종류에 따라 안 될 수 있습니다.

**이 컴퓨터에서 직접:** 작은 서버를 켭니다. 직접 연결이 안 될 때 이 서버가 파일을 흘려보내 줍니다(저장하지 않음).

```
npm run share       # 0.0.0.0:8790 에서 앱 + 전송 서버. 폰에서 열 주소를 출력함
```

1. PC 브라우저에서 `http://localhost:8790` 을 열고 도구 목록의 "폰 ↔ PC 전송"을 누릅니다.
2. 폰 카메라로 QR을 찍습니다. 폰과 PC가 같은 와이파이여야 합니다.
3. 처음 켤 때 Windows 방화벽이 물으면 "개인 네트워크"만 허용합니다. 학교나 카페 와이파이(공용)에서는 켜지 마세요.
4. 다 쓰면 서버 창에서 Ctrl+C.

## 배포 (GitHub Pages)

`main` 브랜치에 올리면 `.github/workflows/pages.yml` 이 사이트를 만들어 올립니다. 순서는 이렇습니다.

1. `npm ci`, `npm run vendor`: 엔진(`vendor/`, 약 160MB. 오피스 엔진의 큰 두 파일은 gzip으로 줄여 각각 100MB 아래)을 `package-lock.json` 그대로 새로 받습니다. `vendor/` 는 git에 넣지 않습니다.
2. `npm run samples`, `npm test`, 전송 테스트, 배포 점검. 하나라도 실패하면 올리지 않습니다.
3. `node scripts/site.mjs _site`: 앱에 필요한 파일만 모읍니다. 테스트, 샘플, 벤치마크, 메모는 빠집니다(목록은 `server/share.mjs` 의 `PUBLIC`).

처음 한 번은 GitHub 저장소의 Settings → Pages → Source 를 "GitHub Actions" 로 바꿔야 합니다.

올리기 전에 이 컴퓨터에서 확인하려면:

```
node tests/deploy-check.mjs          # 마지막 커밋을 새 폴더에 받아 처음부터 만들고, /filebox/ 아래에서 엔진과 전송을 확인
node tests/deploy-check.mjs --here   # 지금 폴더 그대로 (빠름)
```

## 테스트

```
npm test            # Node 단위 테스트
npm run e2e         # 크롬으로 실제 화면 테스트 (스크린샷: tests/out/)
node tests/e2e.mjs i18n    # 한 묶음만 (파일 이름 일부로 고름)
node tests/i18n-keys.mjs   # 영어 번역이 빠진 문구 목록 (비어 있어야 정상)
node tests/smoke-public-relays.mjs   # 진짜 공개 중계 서버로 연결되는지 (인터넷 필요, npm run serve 켜 두고)
```

## 폴더

- `index.html`, `app.css`, `js/app.js`: 화면
- `js/ops/`: 도구 (도구 하나 = `defineOp({...})` 하나)
- `js/core/`: 형식 판별, ZIP/TAR/ALZ/EGG, PDF 처리 등 화면과 무관한 코드
- `js/workers/`: 무거운 엔진 (7-Zip, HWP용 Pyodide, qpdf)
- `js/py/hwp_fast.py`: HWP 파서 (hwp-mcp와 같은 파일. 고치면 양쪽 맞추기)
- `js/i18n.js`, `js/i18n-en.js`: 한/영 전환. 한국어 문구가 키, 영어가 값
- `server/share.mjs`: 폰 ↔ PC 전송 서버 (Node 기본 모듈만, 패키지 없음). 공개 파일 목록 `PUBLIC` 도 여기
- `js/lib/nostr.js`: 서버 없는 전송의 연결 메시지 (공개 Nostr 중계 서버)
- `assets/marble.webp`: 대리석 테마 무늬 (`node scripts/make-marble.mjs` 로 다시 만듦)
- `scripts/`: vendor, 샘플 생성
- `tests/`: 단위(`unit-*.mjs`), 브라우저(`e2e-*.mjs`)

라이선스와 출처: `THIRD_PARTY_NOTICES.md`.
