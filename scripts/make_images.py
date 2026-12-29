"""Image fixtures for filebox tests (Pillow). Usage: python make_images.py OUT_DIR"""
import sys
from pathlib import Path
from PIL import Image, ImageDraw

out = Path(sys.argv[1])
img = Image.new("RGB", (320, 200), (240, 236, 228))
d = ImageDraw.Draw(img)
d.rectangle((20, 20, 300, 180), outline=(200, 40, 30), width=6)
d.text((40, 90), "filebox", fill=(20, 20, 20))
for fmt, name in [("PNG", "img.png"), ("GIF", "img.gif"), ("WEBP", "img.webp"), ("BMP", "img.bmp"), ("TIFF", "img.tiff"), ("ICO", "img.ico")]:
    img.save(out / name, fmt)

# JPEG with EXIF incl. GPS (for the "strip location" tests)
exif = Image.Exif()
exif[0x010F] = "TestCam"          # Make
exif[0x0110] = "Model X"          # Model
exif[0x0132] = "2026:12:28 10:00:00"
gps = {1: "N", 2: (37.0, 33.0, 59.0), 3: "E", 4: (126.0, 58.0, 41.0)}  # Seoul City Hall (a public landmark)
exif[0x8825] = gps
img.save(out / "img-gps.jpg", "JPEG", exif=exif.tobytes(), quality=90)
img.save(out / "img.jpg", "JPEG", quality=90)
# a PNG renamed to .jpg (extension mismatch)
img.save(out / "really-png.jpg", "PNG")
try:
    img.save(out / "img.avif", "AVIF")
except Exception as e:  # older Pillow builds lack AVIF
    print("avif skipped:", e)
# PNG with a text chunk + EXIF-in-PNG (metadata strip tests)
from PIL import PngImagePlugin
meta = PngImagePlugin.PngInfo()
meta.add_text("Author", "secret-author")
img.save(out / "img-meta.png", "PNG", pnginfo=meta, exif=exif.tobytes())
img.save(out / "img-gps.webp", "WEBP", exif=exif.tobytes())

# A big noisy "photo" (compress-to-size tests): noise doesn't compress, so size really depends on quality
import random
random.seed(7)
big = Image.effect_noise((1600, 1200), 60).convert("RGB")
grad = Image.linear_gradient("L").resize((1600, 1200)).convert("RGB")
big = Image.blend(big, grad, 0.5)
big.save(out / "photo-big.jpg", "JPEG", quality=95)

# A phone photo of a paper page: tilted white sheet with "text" lines on a dark, unevenly lit desk
W, H = 1200, 1600
desk = Image.linear_gradient("L").resize((W, H)).point(lambda v: 40 + v // 4).convert("RGB")
paper = Image.new("RGB", (850, 1100), (236, 232, 222))
pd = ImageDraw.Draw(paper)
for i in range(18):
    y = 90 + i * 52
    pd.rectangle((80, y, 80 + 620 - (i % 4) * 90, y + 16), fill=(35, 35, 40))
pd.rectangle((80, 40, 500, 70), fill=(150, 30, 30))
# perspective: map paper corners onto a tilted quad (TL, TR, BR, BL)
quad = [(230, 180), (1010, 260), (1080, 1420), (140, 1330)]
def coeffs(src, dst):
    import numpy as np
    A, b = [], []
    for (x, y), (u, v) in zip(dst, src):
        A.append([x, y, 1, 0, 0, 0, -u * x, -u * y]); b.append(u)
        A.append([0, 0, 0, x, y, 1, -v * x, -v * y]); b.append(v)
    return np.linalg.solve(np.array(A, float), np.array(b, float)).tolist()
try:
    c = coeffs([(0, 0), (850, 0), (850, 1100), (0, 1100)], quad)
    warped = paper.transform((W, H), Image.PERSPECTIVE, c, Image.BICUBIC)
    mask = Image.new("L", (850, 1100), 255).transform((W, H), Image.PERSPECTIVE, c, Image.BICUBIC)
    desk.paste(warped, (0, 0), mask)
    shade = Image.linear_gradient("L").rotate(90).resize((W, H)).point(lambda v: 255 - v // 5)
    desk = Image.composite(desk, Image.new("RGB", (W, H), (0, 0, 0)), shade)
    desk.save(out / "doc-photo.jpg", "JPEG", quality=88)
    (out / "doc-photo.quad.txt").write_text(" ".join(f"{x},{y}" for x, y in quad))
    # raw RGBA of the same photo (decoded by Pillow) so Node tests need no image decoder
    (out / "doc-photo.rgba").write_bytes(Image.open(out / "doc-photo.jpg").convert("RGBA").tobytes())
except ImportError as e:
    print("doc-photo skipped (numpy):", e)
print("images ok")

# ── v4: a document full of FAKE personal data (for OCR + redaction tests) ──
from PIL import ImageFont
root = Path(__file__).resolve().parent.parent
font = ImageFont.truetype(str(root / "vendor" / "fonts" / "Pretendard-Regular.ttf"), 40)

def rrn_fake(front, back6):
    """A made-up resident number with a valid check digit (not a real person)."""
    digits = [int(c) for c in front + back6]
    s = sum(d * w for d, w in zip(digits, [2, 3, 4, 5, 6, 7, 8, 9, 2, 3, 4, 5]))
    return f"{front}-{back6}{(11 - s % 11) % 10}"

PII_LINES = [
    "개인정보 시험 문서 (모두 지어낸 정보)",
    "이름: 홍길동",
    "주민등록번호: " + rrn_fake("900101", "123456"),
    "휴대폰: 010-1234-5678",
    "이메일: hong.gildong@example.com",
    "주소: 경기도 가상시 행복구 꿈나무로 12-3",
    "카드: 1234-5678-9012-3456",
    "이 줄은 지우면 안 되는 평범한 문장입니다.",
]
doc = Image.new("RGB", (1500, 80 + 90 * len(PII_LINES)), (255, 255, 255))
dd = ImageDraw.Draw(doc)
for i, line in enumerate(PII_LINES):
    dd.text((70, 50 + 90 * i), line, font=font, fill=(15, 15, 15))
doc.save(out / "pii-doc.png", "PNG")
(out / "pii-doc.txt").write_text("\n".join(PII_LINES), encoding="utf-8")

# a phone photo stored sideways: pixels 300x200, EXIF Orientation 6 → shown upright as 200x300
rot = Image.new("RGB", (300, 200), (30, 110, 200))
ImageDraw.Draw(rot).rectangle((0, 0, 60, 200), fill=(220, 40, 30))  # red strip on the stored left = shown top
ex6 = Image.Exif(); ex6[0x0112] = 6; ex6[0x010F] = "RotCam"
rot.save(out / "img-rot6.jpg", "JPEG", exif=ex6.tobytes(), quality=92)
# the same, big and noisy (a real phone photo): 1600x1200 stored, shown 1200x1600 (v9.1 PDF shrink test)
import random as _r
_g = _r.Random(6)
big = Image.effect_noise((1600, 1200), 40).convert("RGB")
ImageDraw.Draw(big).rectangle((0, 0, 320, 1200), fill=(220, 40, 30))
big.save(out / "photo-rot6.jpg", "JPEG", exif=ex6.tobytes(), quality=90)

# v11 screenshot stitching: a long chat, shot 3 times while scrolling (phone 540x960: status bar with a clock that
# changes, a fixed input bar at the bottom). stitch-truth.png = what the joined picture must look like.
_cf = ImageFont.truetype(str(root / "vendor" / "fonts" / "Pretendard-Regular.ttf"), 22)
CW, CH, TOPB, BOTB = 540, 960, 64, 96
chat = Image.new("RGB", (CW, 2600), (178, 199, 218))
cd_ = ImageDraw.Draw(chat)
_rc = _r.Random(11)
y = 20
for i in range(40):
    mine = i % 3 == 1
    words = "".join(_rc.choice("가나다라마바사아자차카타파하 ") for _ in range(_rc.randint(6, 30))).strip() or "네"
    text = f"{i + 1:02d}. {words}"
    w = min(380, 30 + 22 * len(text) // 2)
    x0 = CW - w - 20 if mine else 20
    cd_.rounded_rectangle((x0, y, x0 + w, y + 46), 12, fill=(255, 235, 51) if mine else (255, 255, 255))
    cd_.text((x0 + 14, y + 10), text[: (w - 20) // 11], font=_cf, fill=(20, 20, 20))
    y += 62
chat = chat.crop((0, 0, CW, y + 10))
body = CH - TOPB - BOTB
def _shot(s, clock):
    im = Image.new("RGB", (CW, CH))
    im.paste(chat.crop((0, s, CW, s + body)), (0, TOPB))
    d = ImageDraw.Draw(im)
    d.rectangle((0, 0, CW - 1, TOPB - 1), fill=(40, 40, 40))  # PIL includes the end pixel; d.text((20, 18), f"오후 9:{clock:02d}", font=_cf, fill=(255, 255, 255))
    d.rectangle((0, CH - BOTB, CW, CH), fill=(250, 250, 250)); d.rounded_rectangle((20, CH - 76, CW - 100, CH - 20), 20, outline=(200, 200, 200), width=2)
    return im
starts = [0, 610, 1215]
for k, s in enumerate(starts):
    _shot(s, 10 + k).save(out / f"stitch_{k + 1}.png", "PNG")
_shot(starts[1], 11).save(out / "stitch_2.jpg", "JPEG", quality=85)
truth = Image.new("RGB", (CW, TOPB + starts[-1] + body + BOTB))
truth.paste(_shot(0, 10).crop((0, 0, CW, TOPB)), (0, 0))
truth.paste(chat.crop((0, 0, CW, starts[-1] + body)), (0, TOPB))
truth.paste(_shot(starts[-1], 12).crop((0, CH - BOTB, CW, CH)), (0, TOPB + starts[-1] + body))
truth.save(out / "stitch-truth.png", "PNG")

# v11 background removal: a shaded mug and a ball on a wooden table with a patterned wall; bg-object_mask.png = truth
import numpy as _np
_W, _H = 900, 700
_yy, _xx = _np.mgrid[0:_H, 0:_W].astype(_np.float32)
_rg = _r.Random(21)
_wall = _np.stack([200 + 20 * _np.sin(_xx / 23) * _np.sin(_yy / 31), 190 + 15 * _np.cos(_xx / 41), 170 + 10 * _np.sin(_yy / 17)], -1)
_table = _np.stack([150 + 30 * _np.sin(_xx / 9 + _np.sin(_yy / 40) * 3), 100 + 20 * _np.sin(_xx / 9 + 1), 60 + 10 * _np.sin(_xx / 13)], -1)
_bg = _np.where((_yy > 430)[..., None], _table, _wall)
_mask = _np.zeros((_H, _W), _np.float32)
# mug body: a shaded cylinder 300..520 x, 250..560 y; handle: a ring on the right
_body = (_xx >= 300) & (_xx <= 520) & (_yy >= 250) & (_yy <= 560)
_ring = (((_xx - 545) / 70) ** 2 + ((_yy - 390) / 85) ** 2 <= 1) & (((_xx - 545) / 40) ** 2 + ((_yy - 390) / 55) ** 2 > 1) & (_xx > 520)
_shade = 0.55 + 0.45 * _np.cos((_xx - 380) / 140)
_mug = _np.stack([40 + 160 * _shade, 90 + 120 * _shade, 170 + 70 * _shade], -1)
# ball: a shaded sphere
_d2 = ((_xx - 690) ** 2 + (_yy - 500) ** 2)
_ball = _d2 <= 85 ** 2
_lit = _np.clip(1 - ((_xx - 665) ** 2 + (_yy - 470) ** 2) / (2 * 85 ** 2), 0.15, 1)
_ballc = _np.stack([230 * _lit + 20, 60 * _lit, 50 * _lit], -1)
_img = _bg.copy()
_img[_body | _ring] = _mug[_body | _ring]
_img[_ball] = _ballc[_ball]
_mask[_body | _ring | _ball] = 1
# soft shadow on the table (background, must stay out of the mask)
_sh = _np.exp(-(((_xx - 430) / 150) ** 2 + ((_yy - 575) / 18) ** 2)) * 0.5
_img = _np.where((_mask == 0)[..., None] & (_yy > 430)[..., None], _img * (1 - _sh[..., None]), _img)
_img = _np.clip(_img + _np.array([_rg.gauss(0, 3) for _ in range(3)]), 0, 255).astype(_np.uint8)
Image.fromarray(_img).save(out / "bg-object.png", "PNG")
Image.fromarray((_mask * 255).astype(_np.uint8)).save(out / "bg-object_mask.png", "PNG")
