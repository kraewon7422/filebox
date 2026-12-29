"""Benchmark corpus for filebox (v9). Everything here is synthetic and public; run once:

    python bench/make_corpus.py          -> bench/corpus/ (gitignored)

Needs: Pillow, OpenCV, PyMuPDF, imageio-ffmpeg (dev only, for the native ffmpeg binary).
"""
import io, json, lzma, math, os, random, subprocess, sys, tarfile, zipfile
from pathlib import Path

import cv2
import numpy as np
import pymupdf
from PIL import Image, ImageDraw, ImageFilter, ImageFont

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "bench" / "corpus"
FONT = ROOT / "vendor" / "fonts" / "Pretendard-Regular.ttf"
FONT_B = ROOT / "vendor" / "fonts" / "Pretendard-Bold.ttf"
rng = random.Random(20261229)
nrng = np.random.default_rng(20261229)


def ffmpeg():
    import imageio_ffmpeg
    return imageio_ffmpeg.get_ffmpeg_exe()


# ---------- Korean text (made up here, no outside text) ----------
SUBJ = ["실험 결과", "이번 보고서", "학생회 회의", "동아리 활동", "수행평가 계획", "물리 탐구", "생명과학 실습", "도서관 이용 안내",
        "체육대회 일정", "급식 메뉴", "봉사 시간", "진로 탐색", "영어 발표", "수학 문제집", "화학 반응 속도", "지구과학 관측"]
VERB = ["을 정리하면 다음과 같다", "은 지난주보다 크게 늘었다", "에 대한 의견을 모았다", "의 주요 내용은 세 가지이다",
        "을 바탕으로 다음 단계를 정했다", "은 예상과 달리 천천히 진행되었다", "을 위해 준비물을 확인했다", "의 기준을 새로 만들었다"]
TAIL = ["측정값은 3회 반복해 평균을 냈다.", "자세한 숫자는 표 2에 적었다.", "다음 회의는 5월 14일 오후 4시이다.",
        "참가 인원은 모두 27명이었다.", "온도는 섭씨 23.5도로 유지했다.", "예산은 120,000원 안에서 쓴다.",
        "오차는 약 2퍼센트였다.", "질문은 담당 선생님께 보낸다.", "결과 파일은 공유 폴더에 올렸다."]


def sentence():
    return f"{rng.choice(SUBJ)}{rng.choice(VERB)}. {rng.choice(TAIL)}"


def paragraph(n=4):
    return " ".join(sentence() for _ in range(n))


# ---------- 1. archives ----------
def make_archives():
    files = {}
    for i in range(600):
        kind = i % 3
        if kind == 0:   # text, compresses well
            files[f"문서/보고서_{i:04d}.txt"] = ("\n".join(paragraph() for _ in range(rng.randint(40, 200)))).encode()
        elif kind == 1: # random binary, does not compress
            files[f"자료/data_{i:04d}.bin"] = nrng.integers(0, 256, rng.randint(100_000, 600_000), dtype=np.uint8).tobytes()
        else:           # semi-structured (csv-like)
            rows = [f"{j},{nrng.integers(0, 10**6)},{rng.choice(SUBJ)},{nrng.random():.6f}" for j in range(rng.randint(2000, 12000))]
            files[f"표/table_{i:04d}.csv"] = ("\n".join(rows)).encode()
    total = sum(len(v) for v in files.values())
    with zipfile.ZipFile(OUT / "archive.zip", "w", zipfile.ZIP_DEFLATED, compresslevel=6) as z:
        for name, data in files.items():
            z.writestr(name, data)
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w") as t:
        for name, data in list(files.items())[:300]:
            ti = tarfile.TarInfo(name); ti.size = len(data); t.addfile(ti, io.BytesIO(data))
    (OUT / "archive.tar.xz").write_bytes(lzma.compress(buf.getvalue(), preset=6))
    # a folder to pack into ZIP (filebox "pack-zip" vs Python zipfile)
    d = OUT / "pack"
    d.mkdir(exist_ok=True)
    for name, data in list(files.items())[:240]:
        p = d / name.replace("/", "__")
        p.write_bytes(data)
    print(f"archives: {len(files)} files, {total/2**20:.0f} MB raw")


# ---------- 2. video ----------
def make_video():
    out = OUT / "video-1080p.mp4"
    cmd = [ffmpeg(), "-y", "-loglevel", "error",
           "-f", "lavfi", "-i", "testsrc2=size=1920x1080:rate=30:duration=30",
           "-f", "lavfi", "-i", "sine=frequency=440:duration=30",
           # tagged BT.709 (and really converted with it), as phone and camera HD videos are: an untagged file is
           # read as BT.601 by ffmpeg but as BT.709 by browsers, which made the same file decode to different colours
           "-vf", "noise=alls=3:allf=t,scale=out_color_matrix=bt709:out_range=tv",
           "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
           "-c:v", "libx264", "-preset", "medium", "-crf", "23", "-pix_fmt", "yuv420p",
           "-c:a", "aac", "-b:a", "128k", "-shortest", str(out)]
    subprocess.run(cmd, check=True)
    print(f"video: {out.stat().st_size/2**20:.1f} MB")


# ---------- 3. a PDF heavy with photos (and real text) ----------
def photo(w, h, seed):
    r = np.random.default_rng(seed)
    y, x = np.mgrid[0:h, 0:w].astype(np.float32)
    base = np.stack([
        128 + 100 * np.sin(x / (w / (2 + seed % 5)) + seed) * np.cos(y / (h / 3)),
        128 + 90 * np.cos((x + y) / (w / 4)),
        128 + 80 * np.sin(y / (h / (1 + seed % 3)))], axis=-1)
    for _ in range(30):  # shapes, like objects in a photo
        cx, cy, rad = r.integers(0, w), r.integers(0, h), r.integers(w // 30, w // 6)
        col = r.integers(0, 255, 3)
        cv2.circle(base, (int(cx), int(cy)), int(rad), col.tolist(), -1)
    base = cv2.GaussianBlur(base, (0, 0), 6)
    base += r.normal(0, 9, base.shape)  # sensor noise
    return np.clip(base, 0, 255).astype(np.uint8)


def make_pdf():
    doc = pymupdf.open()
    font = pymupdf.Font(fontfile=str(FONT))
    for p in range(12):
        page = doc.new_page(width=595, height=842)
        img = photo(4000, 3000, p)
        ok, jpg = cv2.imencode(".jpg", cv2.cvtColor(img, cv2.COLOR_RGB2BGR), [cv2.IMWRITE_JPEG_QUALITY, 95])
        page.insert_image(pymupdf.Rect(50, 60, 545, 431), stream=jpg.tobytes())
        tw = pymupdf.TextWriter(page.rect)
        tw.fill_textbox(pymupdf.Rect(50, 450, 545, 800), f"{p + 1}. " + paragraph(9), font=font, fontsize=11)
        tw.write_text(page)
    doc.save(OUT / "photos.pdf", deflate=True)
    print(f"pdf: {(OUT / 'photos.pdf').stat().st_size/2**20:.1f} MB")


# ---------- 4. OCR pages with known text ----------
def text_page(lines, dpi=300, bold_title=None):
    w, h = int(8.27 * dpi), int(11.69 * dpi)
    img = Image.new("L", (w, h), 255)
    d = ImageDraw.Draw(img)
    size = int(11 / 72 * dpi)
    f = ImageFont.truetype(str(FONT), size)
    y = int(1 * dpi)
    if bold_title:
        d.text((int(0.9 * dpi), y), bold_title, font=ImageFont.truetype(str(FONT_B), int(size * 1.5)), fill=0)
        y += int(size * 2.6)
    for ln in lines:
        d.text((int(0.9 * dpi), y), ln, font=f, fill=0)
        y += int(size * 1.7)
    return img


def wrap(text, n=34):
    out, cur = [], ""
    for word in text.split(" "):
        if len(cur) + len(word) + 1 > n:
            out.append(cur); cur = word
        else:
            cur = f"{cur} {word}".strip()
    if cur: out.append(cur)
    return out


def degrade(img, kind):
    a = np.array(img.convert("L"))
    if kind == "clean":
        return Image.fromarray(a)
    if kind == "lowres":   # 150 dpi
        return Image.fromarray(cv2.resize(a, None, fx=0.5, fy=0.5, interpolation=cv2.INTER_AREA))
    if kind == "blur":
        return Image.fromarray(cv2.GaussianBlur(a, (0, 0), 1.6))
    if kind == "noise":
        n = a.astype(np.float32) + nrng.normal(0, 28, a.shape)
        return Image.fromarray(np.clip(n, 0, 255).astype(np.uint8))
    if kind == "skew":
        return img.rotate(3.0, expand=True, fillcolor=255, resample=Image.BICUBIC)
    if kind == "photo":    # phone photo of a page: smaller, perspective, uneven light, jpeg
        h, w = a.shape
        small = cv2.resize(a, (w * 2 // 5, h * 2 // 5), interpolation=cv2.INTER_AREA)
        h, w = small.shape
        src = np.float32([[0, 0], [w, 0], [w, h], [0, h]])
        dst = np.float32([[w * .04, h * .03], [w * .97, 0], [w, h * .98], [0, h * .95]])
        m = cv2.getPerspectiveTransform(src, dst)
        warped = cv2.warpPerspective(small, m, (w, h), borderValue=200).astype(np.float32)
        y, x = np.mgrid[0:h, 0:w]
        light = 0.75 + 0.25 * np.cos((x / w - .3) * math.pi) * np.cos((y / h - .4) * math.pi)
        shaded = np.clip(warped * light, 0, 255).astype(np.uint8)
        ok, jpg = cv2.imencode(".jpg", shaded, [cv2.IMWRITE_JPEG_QUALITY, 70])
        return Image.open(io.BytesIO(jpg.tobytes()))
    raise ValueError(kind)


def make_ocr():
    d = OUT / "ocr"
    d.mkdir(exist_ok=True)
    truth = {}
    for i in range(4):
        title = f"{rng.choice(SUBJ)} 보고서 {i + 1}"
        lines = []
        for _ in range(6):
            lines += wrap(paragraph(3))
        lines = lines[:34]
        page = text_page(lines, bold_title=title)
        for kind in ["clean", "lowres", "blur", "noise", "skew", "photo"]:
            name = f"page{i + 1}-{kind}.{'jpg' if kind == 'photo' else 'png'}"
            degrade(page, kind).save(d / name)
            truth[name] = "\n".join([title] + lines)
    # v9.4: English and mixed pages, so the language choice is judged fairly (added after the Korean pages:
    # those stay identical)
    EN_S = ["The results were checked", "Each sample was measured", "The server returned the file", "The team reviewed the plan",
            "The library was updated", "The test passed on every device", "The report lists the main steps", "The file was compressed"]
    EN_T = ["three times before lunch.", "with a new tool.", "in less than two seconds.", "after the meeting on May 14.",
            "and saved to the shared folder.", "without any errors.", "at 23.5 degrees.", "for about 120 users."]
    TERMS = ["Python", "API", "CPU", "GitHub", "JSON", "Wi-Fi", "PDF", "OCR", "USB-C", "HTML"]
    for i in range(2):
        title = f"Weekly Report {i + 1}"
        lines = []
        for _ in range(14):
            lines += wrap(" ".join(f"{rng.choice(EN_S)} {rng.choice(EN_T)}" for _ in range(3)), n=64)
        for kind in ["clean", "photo"]:
            name = f"page{5 + i}-en-{kind}.{'jpg' if kind == 'photo' else 'png'}"
            degrade(text_page(lines[:34], bold_title=title), kind).save(d / name)
            truth[name] = "\n".join([title] + lines[:34])
    for i in range(2):
        title = f"{rng.choice(TERMS)} 실습 보고서 {i + 1}"
        lines = []
        for _ in range(8):
            lines += wrap(" ".join(f"{rng.choice(TERMS)} {rng.choice(SUBJ)}{rng.choice(VERB)}. {rng.choice(TAIL)}" for _ in range(2)))
        for kind in ["clean", "photo"]:
            name = f"page{7 + i}-mix-{kind}.{'jpg' if kind == 'photo' else 'png'}"
            degrade(text_page(lines[:34], bold_title=title), kind).save(d / name)
            truth[name] = "\n".join([title] + lines[:34])
    (d / "truth.json").write_text(json.dumps(truth, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"ocr: {len(truth)} pages")


# ---------- 5. photos for batch image work ----------
def make_images():
    d = OUT / "photos"
    d.mkdir(exist_ok=True)
    for i in range(24):
        img = photo(4032, 3024, 100 + i)
        cv2.imwrite(str(d / f"IMG_{i:04d}.jpg"), cv2.cvtColor(img, cv2.COLOR_RGB2BGR), [cv2.IMWRITE_JPEG_QUALITY, 92])
    print("images: 24 photos 12 MP")


if __name__ == "__main__":
    OUT.mkdir(parents=True, exist_ok=True)
    only = set(sys.argv[1:])
    for name, fn in [("archives", make_archives), ("video", make_video), ("pdf", make_pdf), ("ocr", make_ocr), ("images", make_images)]:
        if not only or name in only:
            fn()
