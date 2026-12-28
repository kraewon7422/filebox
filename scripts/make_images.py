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
gps = {1: "N", 2: (37.0, 20.0, 15.0), 3: "E", 4: (127.0, 6.0, 30.0)}
exif[0x8825] = gps
img.save(out / "img-gps.jpg", "JPEG", exif=exif.tobytes(), quality=90)
img.save(out / "img.jpg", "JPEG", quality=90)
# a PNG renamed to .jpg (extension mismatch)
img.save(out / "really-png.jpg", "PNG")
try:
    img.save(out / "img.avif", "AVIF")
except Exception as e:  # older Pillow builds lack AVIF
    print("avif skipped:", e)
print("images ok")
