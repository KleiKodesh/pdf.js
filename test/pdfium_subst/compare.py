#!/usr/bin/env python3
"""Compares the ink of each text line (boxes.json) in the pdf.js and PDFium
renders: total ink, ink bounding box and ink centroid.

Usage: compare.py pdfjs.png pdfium.png boxes.json SCALE
"""

import json
import sys

import numpy as np
from PIL import Image

INK_RATIO = (0.9, 1.1)  # pdf.js ink / PDFium ink
MAX_SHIFT = 1.5  # centroid, pixels
MAX_EDGE = 3  # ink bounding box edges, pixels


def ink(path):
    gray = np.asarray(Image.open(path).convert("L"), dtype=np.float64)
    return 255.0 - gray


def stats(a):
    total = a.sum()
    if total <= 0:
        return total, None, None
    ys, xs = np.nonzero(a > 32)
    ys_all, xs_all = np.indices(a.shape)
    cx = (a * xs_all).sum() / total
    cy = (a * ys_all).sum() / total
    bbox = (xs.min(), ys.min(), xs.max(), ys.max()) if len(xs) else None
    return total, (cx, cy), bbox


def main():
    pdfjs, ref = ink(sys.argv[1]), ink(sys.argv[2])
    with open(sys.argv[3]) as f:
        spec = json.load(f)
    scale = float(sys.argv[4])
    if pdfjs.shape != ref.shape:
        print("image sizes differ:", pdfjs.shape, ref.shape)
        sys.exit(1)
    height = spec["page"][1]
    failures = 0
    print(f"{'font':48} {'ink ratio':>9} {'dx':>6} {'dy':>6} {'bbox diff':>10}  result")
    for box in spec["boxes"]:
        x0, x1 = int(box["x0"] * scale), int(box["x1"] * scale)
        y0, y1 = int((height - box["y1"]) * scale), int((height - box["y0"]) * scale)
        a, b = pdfjs[y0:y1, x0:x1], ref[y0:y1, x0:x1]
        ta, ca, ba = stats(a)
        tb, cb, bb = stats(b)
        problems = []
        if tb <= 0:
            problems.append("PDFium drew nothing")
        if ta <= 0:
            problems.append("pdf.js drew nothing")
        ratio = ta / tb if tb > 0 else float("nan")
        dx = dy = edge = float("nan")
        if ca and cb:
            dx, dy = ca[0] - cb[0], ca[1] - cb[1]
        if ba and bb:
            edge = max(abs(p - q) for p, q in zip(ba, bb))
        if tb > 0 and ta > 0:
            if not INK_RATIO[0] <= ratio <= INK_RATIO[1]:
                problems.append("ink")
            if abs(dx) > MAX_SHIFT or abs(dy) > MAX_SHIFT:
                problems.append("position")
            if edge > MAX_EDGE:
                problems.append("extent")
        result = "ok" if not problems else "FAIL " + ", ".join(problems)
        failures += bool(problems)
        print(f"{box['label']:48} {ratio:9.3f} {dx:6.2f} {dy:6.2f} {edge:10.1f}  {result}")
    whole = np.abs(pdfjs - ref)
    print(f"whole page: mean |diff| {whole.mean():.3f}, pixels differing > 64: "
          f"{int((whole > 64).sum())}")
    if failures:
        print(f"{failures} line(s) failed")
        sys.exit(1)
    print("all lines match")


if __name__ == "__main__":
    main()
