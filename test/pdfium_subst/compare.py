#!/usr/bin/env python3
"""Compares the ink of each box (a text line or case cell, from a boxes JSON
file) in the pdf.js and PDFium renders of one page: total ink, ink bounding
box and ink centroid.

Usage: compare.py pdfjs.png pdfium.png boxes.json PAGE_INDEX SCALE ROTATION [TOL]
  SCALE = device pixels per PDF unit; ROTATION = 0 / 90 / 180 / 270 (the
  render's rotation, clockwise); TOL multiplies the position / extent limits
  (thumbnail-size renders).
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


def to_pixels(x, y, width, height, scale, rotation):
    u, v = x, height - y  # unrotated, y down
    if rotation == 90:
        u, v = height - v, u
    elif rotation == 180:
        u, v = width - u, height - v
    elif rotation == 270:
        u, v = v, width - u
    return u * scale, v * scale


def main():
    pdfjs, ref = ink(sys.argv[1]), ink(sys.argv[2])
    with open(sys.argv[3]) as f:
        spec = json.load(f)["pages"][int(sys.argv[4])]
    scale, rotation = float(sys.argv[5]), int(sys.argv[6])
    tol = float(sys.argv[7]) if len(sys.argv) > 7 else 1.0
    if pdfjs.shape != ref.shape:
        print("image sizes differ:", pdfjs.shape, ref.shape)
        sys.exit(1)
    width, height = spec["page"]
    failures = 0
    print(f"{'box':48} {'ink ratio':>9} {'dx':>6} {'dy':>6} {'bbox diff':>10}  result")
    for box in spec["boxes"]:
        corners = [
            to_pixels(x, y, width, height, scale, rotation)
            for x in (box["x0"], box["x1"])
            for y in (box["y0"], box["y1"])
        ]
        x0 = max(0, int(min(c[0] for c in corners)))
        x1 = int(max(c[0] for c in corners))
        y0 = max(0, int(min(c[1] for c in corners)))
        y1 = int(max(c[1] for c in corners))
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
            if abs(dx) > MAX_SHIFT * tol or abs(dy) > MAX_SHIFT * tol:
                problems.append("position")
            if edge > MAX_EDGE * tol:
                problems.append("extent")
        result = "ok" if not problems else "FAIL " + ", ".join(problems)
        failures += bool(problems)
        print(f"{box['label']:48} {ratio:9.3f} {dx:6.2f} {dy:6.2f} {edge:10.1f}  {result}")
    whole = np.abs(pdfjs - ref)
    print(f"whole page: mean |diff| {whole.mean():.3f}, pixels differing > 64: "
          f"{int((whole > 64).sum())}")
    if failures:
        print(f"{failures} box(es) failed")
        sys.exit(1)
    print("all boxes match")


if __name__ == "__main__":
    main()
