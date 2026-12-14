#!/usr/bin/env python3
"""Checks that two pdf.js render sets are pixel-identical (the shipped build
with the glyph store vs the measurement build without it).

Usage: same_pixels.py TEST_DIR JOBS.json TAG
  Compares TEST_DIR/<name>.pdfjs.png with TEST_DIR/<name>.pdfjs-<TAG>.png.

A difference can also be PDFium-faithful: the store keys the matrix as
saturated_cast<int>(x * 10000) (CFX_GlyphCache UniqueKeyGen), so two draws of
a glyph whose matrices differ below 1e-4 share one bitmap, as in PDFium. The
test PDFs use one matrix per font size and angle, so they must match exactly.

Lines drawn with a generic multiple-master substitute and no /Widths are left
out: their widths come from the face (pg_glyph_width = LoadCharMetrics), read
at the design coordinates the last rendered glyph left on the shared face
(CFX_Face::AdjustVariationParams sets them per render; CFX_FontMapper shares
one generic face, cfx_fontmapper.cpp UseInternalSubst L418-461). A store hit
skips a render, so the widths follow the store, as in PDFium with its
CFX_GlyphCache; the build without the store is the one that differs there.
"""

import json
import os
import sys

import numpy as np
from PIL import Image

test_dir, jobs_path, tag = sys.argv[1:4]
with open(jobs_path) as f:
    jobs = json.load(f)
# Generic multiple-master substitutes without /Widths (make_pdf.py).
MM_NO_WIDTHS = ("Type1 Optima AllCap no Widths", "TrueType Verdana no Widths (generic)")
bad = 0
for job in jobs:
    a = np.asarray(Image.open(os.path.join(test_dir, f"{job['name']}.pdfjs.png")).convert("RGBA"))
    b = np.asarray(Image.open(os.path.join(test_dir, f"{job['name']}.pdfjs-{tag}.png")).convert("RGBA"))
    if a.shape != b.shape:
        print(f"{job['name']}: sizes differ {a.shape} {b.shape}")
        bad += 1
        continue
    mask = (a != b).any(axis=2)
    if "boxes" in job and not job.get("rotation"):
        with open(os.path.join(test_dir, job["boxes"])) as f:
            boxes = json.load(f)["pages"][job["page"]]["boxes"]
        k = job["scale"] * job.get("dpr", 1)
        for box in boxes:
            if box["label"] in MM_NO_WIDTHS:
                top = max(0, int(mask.shape[0] - box["y1"] * k) - 2)
                mask[top : int(mask.shape[0] - box["y0"] * k) + 2, :] = False
    diff = int(mask.sum())
    print(f"{job['name']}: {diff} pixels differ")
    bad += diff > 0
print("pixel-identical" if not bad else f"{bad} job(s) differ")
sys.exit(1 if bad else 0)
