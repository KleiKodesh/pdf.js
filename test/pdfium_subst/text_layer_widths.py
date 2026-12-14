#!/usr/bin/env python3
"""The text layer agrees with the drawn text for fonts without /Widths: for
each such line (boxes JSON "noWidths") of every job with "textLayer", the
left and right edges of the text layer's items (<name>.text.json, written by
render_pdfjs.mjs) must lie within MAX_EM of the ink extent in the pdf.js
render (<name>.pdfjs.png). PDFium advances these fonts by the substitute
face's widths; the text layer must use the same ones, or selection and find
boxes drift from the drawn text. Unrotated renders only.

Usage: text_layer_widths.py TEST_DIR JOBS.json
"""

import json
import os
import sys

import numpy as np
from PIL import Image

# The ink starts at the first glyph's left side bearing and ends at the last
# glyph's right side bearing; neither is far from the advance box.
MAX_EM = 0.15
FONT_SIZE = 16  # make_pdf.py


def main():
    test_dir, jobs_path = sys.argv[1], sys.argv[2]
    with open(jobs_path) as f:
        jobs = [j for j in json.load(f) if j.get("textLayer")]
    if not jobs:
        print("no job has textLayer")
        sys.exit(1)
    failed = checked = 0
    for job in jobs:
        scale = job["scale"] * job.get("dpr", 1)
        assert not job.get("rotation"), "unrotated renders only"
        gray = np.asarray(
            Image.open(os.path.join(test_dir, f"{job['name']}.pdfjs.png")).convert("L"),
            dtype=np.float64,
        )
        ink = 255.0 - gray
        with open(os.path.join(test_dir, job["boxes"])) as f:
            spec = json.load(f)["pages"][job["page"]]
        with open(os.path.join(test_dir, f"{job['name']}.text.json")) as f:
            items = json.load(f)
        height = spec["page"][1]
        limit = MAX_EM * FONT_SIZE * scale
        print(f"=== {job['name']}: limit {limit:.1f} px")
        for box in spec["boxes"]:
            if not box.get("noWidths"):
                continue
            checked += 1
            mine = [i for i in items if box["y0"] <= i["y"] <= box["y1"]
                    and box["x0"] <= i["x"] <= box["x1"]]
            if not mine:
                print(f"FAIL {box['label']}: no text layer item")
                failed += 1
                continue
            text_left = min(i["x"] for i in mine) * scale
            text_right = max(i["x"] + i["width"] for i in mine) * scale
            rows = ink[int((height - box["y1"]) * scale):int((height - box["y0"]) * scale),
                       int(box["x0"] * scale):int(box["x1"] * scale)]
            xs = np.nonzero((rows > 32).any(axis=0))[0]
            if not len(xs):
                print(f"FAIL {box['label']}: no ink")
                failed += 1
                continue
            ink_left = box["x0"] * scale + xs.min()
            ink_right = box["x0"] * scale + xs.max() + 1
            dl, dr = text_left - ink_left, text_right - ink_right
            ok = abs(dl) <= limit and abs(dr) <= limit
            failed += not ok
            print(f"{'ok  ' if ok else 'FAIL'} {box['label']}: text layer "
                  f"{text_left:.1f}-{text_right:.1f}, ink {ink_left:.1f}-{ink_right:.1f} "
                  f"(left {dl:+.1f}, right {dr:+.1f} px)")
    print(f"{checked - failed} of {checked} lines without /Widths agree")
    sys.exit(1 if failed or not checked else 0)


if __name__ == "__main__":
    main()
