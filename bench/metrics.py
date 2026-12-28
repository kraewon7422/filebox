"""Native references and quality metrics for bench/bench.mjs. Prints one JSON object.

    python bench/metrics.py <command> [args...]

Commands
  unzip <zip> <dir>                 Python zipfile (C zlib): time to extract everything
  untar <tar.xz> <dir>              Python tarfile + lzma (C liblzma)
  zip <dir> <out.zip>               Python zipfile, deflate level 6
  pdf-compress <in> <out> <dpi>     PyMuPDF: re-encode only the photos to <dpi> (what Acrobat / Ghostscript do)
  pdf-info <pdf>                    pages, text length, size
  pdf-ssim <a.pdf> <b.pdf>          mean / min SSIM of every page pair at 100 dpi (grayscale)
  img-batch <dir> <out> <side> <q>  Pillow: resize the long side + JPEG quality (one core)
  hwp-ref <hwp> <out.pdf>           Hancom Office 2024 via the HWP MCP's hidden instance (time incl. warm start)
"""
import json, os, shutil, sys, tarfile, time, zipfile
from pathlib import Path

import numpy as np


def out(**kw):
    print(json.dumps(kw, ensure_ascii=False))


def ssim(a, b):
    import cv2
    a = a.astype(np.float64); b = b.astype(np.float64)
    c1, c2 = (0.01 * 255) ** 2, (0.03 * 255) ** 2
    blur = lambda x: cv2.GaussianBlur(x, (11, 11), 1.5)
    ma, mb = blur(a), blur(b)
    va, vb, cov = blur(a * a) - ma * ma, blur(b * b) - mb * mb, blur(a * b) - ma * mb
    m = ((2 * ma * mb + c1) * (2 * cov + c2)) / ((ma * ma + mb * mb + c1) * (va + vb + c2))
    return float(m.mean())


def render(pdf, dpi=100):
    import pymupdf
    doc = pymupdf.open(pdf)
    pages = []
    for p in doc:
        pix = p.get_pixmap(dpi=dpi, colorspace=pymupdf.csGRAY)
        pages.append(np.frombuffer(pix.samples, np.uint8).reshape(pix.height, pix.width))
    return pages


def main(cmd, *a):
    t = time.perf_counter()
    if cmd == "unzip":
        shutil.rmtree(a[1], ignore_errors=True)
        with zipfile.ZipFile(a[0]) as z:
            z.extractall(a[1]); n = len(z.infolist())
        return out(seconds=time.perf_counter() - t, files=n)
    if cmd == "untar":
        shutil.rmtree(a[1], ignore_errors=True)
        with tarfile.open(a[0], "r:xz") as tf:
            tf.extractall(a[1], filter="data"); n = len(tf.getmembers())
        return out(seconds=time.perf_counter() - t, files=n)
    if cmd == "zip":
        files = sorted(Path(a[0]).iterdir())
        with zipfile.ZipFile(a[1], "w", zipfile.ZIP_DEFLATED, compresslevel=6) as z:
            for f in files: z.write(f, f.name)
        return out(seconds=time.perf_counter() - t, bytes=os.path.getsize(a[1]), files=len(files))
    if cmd in ("targz", "tarxz"):
        # native references for v11 archive creation: zlib level 6 (as browser gzip) / liblzma preset 5 (as 7-Zip -mx=5)
        files = sorted(Path(a[0]).iterdir())
        mode, kw = ("w:gz", {"compresslevel": 6}) if cmd == "targz" else ("w:xz", {"preset": 5})
        with tarfile.open(a[1], mode, **kw) as tf:
            for f in files: tf.add(f, f.name)
        return out(seconds=time.perf_counter() - t, bytes=os.path.getsize(a[1]), files=len(files))
    if cmd == "bg-ref":
        # the same two models (vendor/bgremove) in native onnxruntime on the CPU: IoU against the true masks
        import onnxruntime as ort
        from PIL import Image
        cfg = {"ppm": ("person.onnx", 0.0, 1.0, False), "dis": ("object.onnx", np.array([.485, .456, .406]), np.array([.229, .224, .225]), True)}
        res, secs = {}, []
        for kind, (f, mean, std, sig) in cfg.items():
            s = ort.InferenceSession(str(Path(a[1]) / f), providers=["CPUExecutionProvider"])
            for img in sorted(Path(a[0]).glob(kind + "_*.jpg")):
                im = Image.open(img).convert("RGB"); W, H = im.size
                gt = np.asarray(Image.open(str(img)[:-4] + "_mask.png").convert("L")) > 127
                t0 = time.perf_counter()
                x = (np.asarray(im.resize((1024, 1024), Image.BILINEAR), np.float32) / 255 - mean) / std
                y = np.asarray(s.run(None, {s.get_inputs()[0].name: x.transpose(2, 0, 1)[None].astype(np.float32)})[-1], np.float32).squeeze()
                if sig: y = 1 / (1 + np.exp(-y))
                m = np.asarray(Image.fromarray((y * 255).astype(np.uint8)).resize((W, H), Image.BILINEAR)) > 127
                secs.append(time.perf_counter() - t0)
                res.setdefault(kind, []).append(float((m & gt).sum() / max(1, (m | gt).sum())))
        return out(**{k: round(float(np.mean(v)), 4) for k, v in res.items()}, seconds=round(float(np.mean(secs)), 2), n=sum(len(v) for v in res.values()))
    if cmd == "pdf-compress":
        import pymupdf
        doc = pymupdf.open(a[0])
        dpi = int(a[2])
        doc.rewrite_images(dpi_threshold=dpi + 10, dpi_target=dpi, quality=75, lossy=True, lossless=True, bitonal=True, color=True, gray=True)
        doc.save(a[1], garbage=3, deflate=True)
        return out(seconds=time.perf_counter() - t, bytes=os.path.getsize(a[1]))
    if cmd == "pdf-info":
        import pymupdf
        doc = pymupdf.open(a[0])
        text = "".join(p.get_text() for p in doc)
        return out(pages=doc.page_count, chars=len("".join(text.split())), bytes=os.path.getsize(a[0]))
    if cmd == "pdf-ssim":
        import cv2
        A, B = render(a[0]), render(a[1])
        scores = []
        for x, y in zip(A, B):
            if x.shape != y.shape: y = cv2.resize(y, (x.shape[1], x.shape[0]), interpolation=cv2.INTER_AREA)
            scores.append(ssim(x, y))
        return out(pagesA=len(A), pagesB=len(B), mean=float(np.mean(scores)) if scores else 0, min=float(np.min(scores)) if scores else 0, scores=scores)
    if cmd == "img-batch":
        from PIL import Image
        dst = Path(a[1]); shutil.rmtree(dst, ignore_errors=True); dst.mkdir(parents=True)
        side, q, total = int(a[2]), int(a[3]), 0
        files = sorted(Path(a[0]).glob("*.jpg"))
        for f in files:
            im = Image.open(f); im.thumbnail((side, side), Image.LANCZOS)
            p = dst / f.name; im.save(p, "JPEG", quality=q); total += p.stat().st_size
        return out(seconds=time.perf_counter() - t, files=len(files), bytes=total)
    if cmd == "hwp-ref":
        sys.path.insert(0, str(Path.home() / "mcp-servers" / "hwp"))
        import server  # the HWP MCP: drives a hidden Hancom Office over COM
        src = Path(a[0]).resolve()
        pdf = server._pdf_for(src)
        shutil.copyfile(pdf, a[1])
        return out(seconds=time.perf_counter() - t)
    raise SystemExit(f"unknown command {cmd}")


if __name__ == "__main__":
    main(*sys.argv[1:])
