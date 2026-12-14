#!/usr/bin/env python3
"""Checks that two pdf.js render sets are pixel-identical (the shipped build
with the glyph store vs the measurement build without it).

Usage: same_pixels.py TEST_DIR JOBS.json TAG
  Compares TEST_DIR/<name>.pdfjs.png with TEST_DIR/<name>.pdfjs-<TAG>.png.

A difference can also be PDFium-faithful: the store keys the matrix as
saturated_cast<int>(x * 10000) (CFX_GlyphCache UniqueKeyGen), so two draws of
a glyph whose matrices differ below 1e-4 share one bitmap, as in PDFium. The
test PDFs use one matrix per font size and angle, so they must match exactly.
"""

import json
import os
import sys

import numpy as np
from PIL import Image

test_dir, jobs_path, tag = sys.argv[1:4]
with open(jobs_path) as f:
    jobs = json.load(f)
bad = 0
for job in jobs:
    a = np.asarray(Image.open(os.path.join(test_dir, f"{job['name']}.pdfjs.png")).convert("RGBA"))
    b = np.asarray(Image.open(os.path.join(test_dir, f"{job['name']}.pdfjs-{tag}.png")).convert("RGBA"))
    if a.shape != b.shape:
        print(f"{job['name']}: sizes differ {a.shape} {b.shape}")
        bad += 1
        continue
    diff = int((a != b).any(axis=2).sum())
    print(f"{job['name']}: {diff} pixels differ")
    bad += diff > 0
print("pixel-identical" if not bad else f"{bad} job(s) differ")
sys.exit(1 if bad else 0)
