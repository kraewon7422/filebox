"""Small media samples for the v5 tests (no ffmpeg needed): two short silent videos made with OpenCV and
a 440 Hz tone made with the standard library. The tests mux the tone into a video with the app's own engine
and check every result with the browser's own decoders.

usage: python make_media.py <out dir>
"""
import math
import struct
import sys
import wave
from pathlib import Path

import cv2
import numpy as np

out = Path(sys.argv[1])
W, H, FPS, SECONDS = 320, 240, 10, 2


def frames():
    for i in range(FPS * SECONDS):
        img = np.full((H, W, 3), (235, 225, 205), np.uint8)  # beige
        x = int(20 + i * (W - 80) / (FPS * SECONDS - 1))
        cv2.rectangle(img, (x, 90), (x + 60, 150), (40, 60, 200), -1)  # a red square moving right
        cv2.putText(img, f"{i:02d}", (10, 30), cv2.FONT_HERSHEY_SIMPLEX, 0.8, (30, 30, 30), 2)
        yield img


for name, fourcc in (("sample-mp4v.mp4", "mp4v"), ("sample-mjpg.avi", "MJPG")):
    vw = cv2.VideoWriter(str(out / name), cv2.VideoWriter_fourcc(*fourcc), FPS, (W, H))
    if not vw.isOpened():
        raise SystemExit(f"OpenCV cannot write {name} ({fourcc})")
    for f in frames():
        vw.write(f)
    vw.release()

# a short 1280x720 video, for the "make smaller" path
vw = cv2.VideoWriter(str(out / "sample-720p.mp4"), cv2.VideoWriter_fourcc(*"mp4v"), FPS, (1280, 720))
for i in range(FPS):
    img = np.full((720, 1280, 3), (200, 215, 235), np.uint8)
    cv2.circle(img, (100 + i * 100, 360), 80, (60, 120, 40), -1)
    vw.write(img)
vw.release()

RATE = 22050
with wave.open(str(out / "tone-440.wav"), "wb") as w:
    w.setnchannels(1)
    w.setsampwidth(2)
    w.setframerate(RATE)
    w.writeframes(b"".join(struct.pack("<h", int(12000 * math.sin(2 * math.pi * 440 * i / RATE))) for i in range(RATE * SECONDS)))
print("media ok")
