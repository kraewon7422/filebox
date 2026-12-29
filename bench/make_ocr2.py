"""v15: a harder OCR page set (bench/corpus/ocr2): many fonts, small print, two columns, a ruled table, low
contrast, dark mode, a low-resolution screenshot and phone photos with shadow. The first set (ocr/) is one clean
font; this one is closer to what people actually photograph and scan.

Fonts come from this PC's Windows fonts folder; the pages are only for local measuring (bench/corpus is not
committed). Run:  python bench/make_ocr2.py
"""
import io, json, math, os, random
from pathlib import Path

import cv2
import numpy as np
from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent
# OCR_SET=ocr3 makes a held-out set: another seed and every page kind in another font (rules fitted on ocr2/ocr
# are checked on pages they never saw)
SET = os.environ.get("OCR_SET", "ocr2")
OUT = ROOT / "corpus" / SET
WF = Path("C:/Windows/Fonts")
FONTS = {
    "batang": (WF / "batang.ttc", 0), "gulim": (WF / "gulim.ttc", 0), "dotum": (WF / "gulim.ttc", 2),
    "malgun": (WF / "malgun.ttf", 0), "malgunbd": (WF / "malgunbd.ttf", 0), "nanum": (WF / "NanumGothic.ttf", 0),
    "hanbatang": (WF / "HANBatang.ttf", 0), "hgothic": (WF / "Hancom Gothic Regular.ttf", 0),
    "h2gtrm": (WF / "H2GTRM.TTF", 0), "h2mjsm": (WF / "H2MJSM.TTF", 0),
}
SEED = 20261230 if SET == "ocr2" else 777
rng = random.Random(SEED)
nrng = np.random.default_rng(SEED)
SWAP = {} if SET == "ocr2" else {"batang": "hanbatang", "hanbatang": "batang", "gulim": "malgun", "nanum": "dotum", "hgothic": "nanum",
                                   "h2mjsm": "batang", "h2gtrm": "malgunbd", "dotum": "gulim", "malgun": "hgothic"}
F = lambda k: SWAP.get(k, k)

# varied sentences: school, news, science, everyday; numbers, dates, units, brackets, a few English words
S = [
    "2027학년도 1학기 기말고사는 6월 28일 월요일부터 7월 2일 금요일까지 치러진다.",
    "시험 범위와 평가 기준은 각 교과 담당 선생님이 수업 시간에 따로 안내할 예정이다.",
    "도서관은 방학 동안 평일 오전 9시부터 오후 5시까지만 문을 연다.",
    "대출한 책은 14일 안에 반납해야 하며, 한 번에 최대 5권까지 빌릴 수 있다.",
    "광합성은 빛에너지를 이용해 이산화탄소와 물로부터 포도당을 만드는 과정이다.",
    "온도가 25℃일 때 반응 속도는 15℃일 때보다 약 2.3배 빨랐다.",
    "실험은 세 번 반복했고, 측정값의 평균과 표준편차를 함께 기록했다.",
    "서울의 하루 평균 미세먼지 농도는 지난해보다 12% 낮아졌다.",
    "정부는 내년부터 청소년 교통비 지원 대상을 만 18세까지 넓히기로 했다.",
    "버스 노선이 바뀌어 정류장 위치가 학교 정문 앞에서 후문 쪽으로 옮겨졌다.",
    "동아리 발표회는 체육관에서 열리며, 각 팀에게 10분씩 시간이 주어진다.",
    "준비물은 실내화, 필기도구, 그리고 개인 물병이다.",
    "신청서는 담임 선생님께 직접 내거나 학교 홈페이지에서 제출하면 된다.",
    "뉴턴의 제2법칙에 따르면 힘은 질량과 가속도의 곱과 같다.",
    "이 소설의 주인공은 낯선 도시에서 오래전 헤어진 동생을 찾아 나선다.",
    "작가는 짧은 문장과 담담한 묘사로 인물의 슬픔을 드러낸다.",
    "회의 결과 축제 예산 가운데 30만 원을 무대 조명에 쓰기로 정했다.",
    "급식 메뉴는 매주 금요일 오후에 다음 주 것이 미리 올라온다.",
    "운동장 공사로 인해 3월 한 달 동안 체육 수업은 강당에서 진행한다.",
    "분수의 덧셈은 분모를 통분한 뒤 분자끼리 더해서 계산한다.",
    "조선 후기에는 상업이 발달하면서 장시의 수가 크게 늘어났다.",
    "탄소 중립을 위해 학교 옥상에 태양광 패널 24장을 새로 설치했다.",
    "프로그램은 Python으로 작성했고, 결과는 CSV 파일로 저장했다.",
    "Wi-Fi 비밀번호는 교무실 앞 게시판에서 확인할 수 있다.",
    "휴대전화는 수업 시작 전에 걷어서 보관함에 넣어 둔다.",
    "우리 반은 학급 문고에 기증받은 책 47권을 새로 꽂았다.",
    "물의 끓는점은 기압이 낮아질수록 낮아진다.",
    "봉사 활동 시간은 학기마다 최소 10시간 이상 채워야 한다.",
    "독서 감상문은 원고지 8매 안팎으로, 5월 20일까지 낸다.",
    "체험 학습 장소는 국립중앙박물관과 용산 가족공원이다.",
    "세포 분열 과정에서 염색체는 복제된 뒤 두 딸세포로 나뉜다.",
    "환율이 오르면 수입 물가가 높아져 소비자 부담이 커질 수 있다.",
    "학생증을 잃어버린 경우 행정실에서 재발급 신청을 하면 된다.",
    "오늘 오후에는 소나기가 내릴 가능성이 60%라고 한다.",
    "이번 대회 참가자는 모두 128명으로 지난해보다 21명 늘었다.",
    "생태계에서 분해자는 죽은 생물을 무기물로 바꾸는 역할을 한다.",
    "발표 자료는 PDF로 바꿔서 USB에 담아 오면 된다.",
    "기숙사 점호는 매일 밤 10시 30분에 각 층 복도에서 한다.",
    "소리의 높낮이는 진동수에, 세기는 진폭에 따라 달라진다.",
    "지도 위의 등고선 간격이 좁을수록 땅의 경사가 급하다.",
]


def font(key, pt, dpi):
    path, idx = FONTS[key]
    return ImageFont.truetype(str(path), max(6, round(pt / 72 * dpi)), index=idx)


def wrap_px(text, f, width, draw):
    """break at spaces so each line fits `width` pixels"""
    out, cur = [], ""
    for w in text.split(" "):
        t = f"{cur} {w}".strip()
        if draw.textlength(t, font=f) > width and cur:
            out.append(cur); cur = w
        else:
            cur = t
    if cur: out.append(cur)
    return out


def sentences(n):
    return [rng.choice(S) for _ in range(n)]


def page(key, pt, dpi=300, cols=1, n=14, fg=0, bg=255, title=None, title_key=None, size=(8.27, 11.69)):
    W, H = int(size[0] * dpi), int(size[1] * dpi)
    img = Image.new("L", (W, H), bg)
    d = ImageDraw.Draw(img)
    f = font(key, pt, dpi)
    lh = int(pt / 72 * dpi * 1.75)
    margin = int(0.8 * dpi)
    gap = int(0.35 * dpi)
    colw = (W - 2 * margin - (cols - 1) * gap) // cols
    lines_all = []
    y0 = int(0.9 * dpi)
    if title:
        tf = font(title_key or key, pt * 1.7, dpi)
        d.text((margin, y0), title, font=tf, fill=fg)
        lines_all.append(title)
        y0 += int(pt * 1.7 / 72 * dpi * 2.0)
    body = []
    for s in sentences(n):
        body += wrap_px(s, f, colw, d)
    per = math.ceil(len(body) / cols)
    max_rows = (H - y0 - int(0.8 * dpi)) // lh
    per = min(per, max_rows)
    for c in range(cols):
        chunk = body[c * per:(c + 1) * per]
        x = margin + c * (colw + gap)
        for r, ln in enumerate(chunk):
            d.text((x, y0 + r * lh), ln, font=f, fill=fg)
        lines_all += chunk
    return img, lines_all


def table_page(dpi=300):
    W, H = int(8.27 * dpi), int(6 * dpi)
    img = Image.new("L", (W, H), 255)
    d = ImageDraw.Draw(img)
    f = font("malgun", 10, dpi)
    fb = font("malgunbd", 10, dpi)
    head = ["과목", "담당 교사", "시험 날짜", "시간", "장소"]
    subj = ["국어", "수학", "영어", "한국사", "통합과학", "통합사회", "정보", "음악"]
    names = ["김민수", "이서연", "박지훈", "최유진", "정하늘", "강도윤", "윤서아", "임현우"]
    rows = [head] + [[s, names[i], f"6월 {28 + i // 3 if 28 + i // 3 <= 30 else 1}일", f"{9 + i % 3}:{'00' if i % 2 == 0 else '30'}", f"{rng.randint(1, 4)}층 {rng.randint(1, 9)}반"] for i, s in enumerate(subj)]
    colx = [int(0.7 * dpi)]
    for w in [1.0, 1.4, 1.5, 1.0, 1.3]:
        colx.append(colx[-1] + int(w * dpi))
    rh = int(0.42 * dpi)
    y = int(0.7 * dpi)
    for r, row in enumerate(rows):
        for c, cell in enumerate(row):
            d.text((colx[c] + int(0.1 * dpi), y + int(0.1 * dpi)), cell, font=fb if r == 0 else f, fill=0)
        y += rh
    for r in range(len(rows) + 1):
        yy = int(0.7 * dpi) + r * rh
        d.line([(colx[0], yy), (colx[-1], yy)], fill=0, width=3 if r in (0, 1, len(rows)) else 1)
    for x in colx:
        d.line([(x, int(0.7 * dpi)), (x, int(0.7 * dpi) + len(rows) * rh)], fill=0, width=1)
    return img, [" ".join(r) for r in rows]


def screenshot():
    """a phone/PC screen capture: small UI text at screen resolution, grey cards, coloured header"""
    W, H = 1080, 1500
    img = Image.new("RGB", (W, H), (242, 243, 245))
    d = ImageDraw.Draw(img)
    d.rectangle([0, 0, W, 110], fill=(36, 99, 235))
    tf = ImageFont.truetype(str(WF / "malgunbd.ttf"), 38)
    d.text((40, 32), "학교 알림장", font=tf, fill=(255, 255, 255))
    lines = ["학교 알림장"]
    f = ImageFont.truetype(str(WF / "malgun.ttf"), 27)
    sf = ImageFont.truetype(str(WF / "malgun.ttf"), 22)
    y = 140
    for k in range(5):
        txt = wrap_px(" ".join(sentences(2)), f, W - 120, d)[:3]
        meta = f"{rng.randint(1, 12)}월 {rng.randint(1, 28)}일 · 담임 선생님"
        hgt = 40 + 38 * len(txt) + 34
        d.rounded_rectangle([30, y, W - 30, y + hgt], radius=18, fill=(255, 255, 255))
        for i, ln in enumerate(txt):
            d.text((60, y + 24 + i * 38), ln, font=f, fill=(25, 25, 28))
        d.text((60, y + 26 + len(txt) * 38), meta, font=sf, fill=(120, 124, 130))
        lines += txt + [meta]
        y += hgt + 22
    return img, lines


def photo(img, strong=False, seed=0):
    a = np.array(img.convert("L"))
    h, w = a.shape
    k = 0.38 if strong else 0.45
    small = cv2.resize(a, (int(w * k), int(h * k)), interpolation=cv2.INTER_AREA)
    h, w = small.shape
    pad = int(0.06 * w)
    canvas = np.full((h + 2 * pad, w + 2 * pad), 90, np.uint8)  # the desk around the sheet
    canvas[pad:pad + h, pad:pad + w] = small
    H, W = canvas.shape
    src = np.float32([[0, 0], [W, 0], [W, H], [0, H]])
    j = 0.07 if strong else 0.04
    dst = np.float32([[W * j, H * j * .6], [W * (1 - j * .5), H * j * .2], [W, H * (1 - j * .3)], [W * j * .3, H * (1 - j)]])
    m = cv2.getPerspectiveTransform(src, dst)
    warped = cv2.warpPerspective(canvas, m, (W, H), borderValue=80).astype(np.float32)
    y, x = np.mgrid[0:H, 0:W]
    light = 0.62 + 0.38 * np.clip(np.cos((x / W - .25) * math.pi * .9) * np.cos((y / H - .35) * math.pi * .8), 0, 1)
    if strong:  # the shadow of the phone over one corner
        light *= np.where((x / W + y / H) > 1.25, 0.62, 1.0)
        light = cv2.GaussianBlur(light.astype(np.float32), (0, 0), 25)
    shaded = warped * light
    shaded = cv2.GaussianBlur(shaded, (0, 0), 0.7 if strong else 0.5)
    shaded = shaded + nrng.normal(0, 5, shaded.shape)
    ok, jpg = cv2.imencode(".jpg", np.clip(shaded, 0, 255).astype(np.uint8), [cv2.IMWRITE_JPEG_QUALITY, 55 if strong else 70])
    return Image.open(io.BytesIO(jpg.tobytes()))


def tint(img, fg, bg):
    """grey page → coloured: text in `fg`, paper in `bg` (RGB)"""
    a = np.array(img.convert("L")).astype(np.float32) / 255
    out = np.stack([bg[i] * a + fg[i] * (1 - a) for i in range(3)], -1)
    return Image.fromarray(out.clip(0, 255).astype(np.uint8))


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    truth = {}
    def put(name, img, lines, fmt="png"):
        fn = f"{name}.{fmt}"
        if fmt == "jpg": img.convert("RGB").save(OUT / fn, quality=88)
        else: img.save(OUT / fn)
        truth[fn] = "\n".join(lines)
    for i in range(2):
        img, ls = page(F("batang"), 9, n=16, title="가정통신문", title_key=F("hanbatang")); put(f"p{i}-serif-small", img, ls)
        img, ls = page(F("gulim"), 10, cols=2, n=18, title="주간 학습 안내"); put(f"p{i}-twocol", img, ls)
        img, ls = table_page(); put(f"p{i}-table", img, ls)
        img, ls = page(F("nanum"), 10, n=14, title="안내 말씀"); put(f"p{i}-lowcontrast", tint(img, (120, 112, 100), (236, 226, 200)), ls)
        img, ls = page(F("hgothic"), 11, n=12, title="오늘의 기록"); put(f"p{i}-dark", tint(img, (225, 225, 230), (30, 32, 38)), ls)
        img, ls = screenshot(); put(f"p{i}-screen", img, ls)
        img, ls = page(F("h2mjsm"), 10, n=14, title="탐구 보고서", title_key=F("h2gtrm")); put(f"p{i}-photo", photo(img, seed=i), ls, "jpg")
        img, ls = page(F("dotum"), 10, n=14, title="실험 결과 정리"); put(f"p{i}-photo-shadow", photo(img, strong=True, seed=i), ls, "jpg")
        img, ls = page(F("malgun"), 8, dpi=150, n=16, title="회의록"); put(f"p{i}-lowres-small", img, ls)
    (OUT / "truth.json").write_text(json.dumps(truth, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"{SET}: {len(truth)} pages → {OUT}")


if __name__ == "__main__":
    main()
