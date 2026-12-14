#!/usr/bin/env python3
"""Renders the pages of the jobs file with PDFium (pypdfium2) as the
reference.

PDFium is given system font info that finds no font (every callback answers
"nothing"), the case src/core/pdfium_subst.js ports: substitutes then come
from PDFium's built-in fonts, as in pdf.js where a page cannot read the
system's font files.

Usage: render_pdfium.py TEST_DIR JOBS.json
  Each job: {"name", "pdf", "page", "scale", "dpr", "rotation", "intent"};
  writes TEST_DIR/<name>.pdfium.png at scale * dpr device pixels per unit.
"""

import ctypes
import json
import os
import sys

import pypdfium2 as pdfium
import pypdfium2.raw as c

_keep = []


def install_empty_font_info():
    info = c.FPDF_SYSFONTINFO()
    info.version = 1
    types = dict(c.FPDF_SYSFONTINFO._fields_)

    def set_cb(name, fn):
        cb = types[name](fn)
        _keep.append(cb)
        setattr(info, name, cb)

    set_cb("Release", lambda this: None)
    set_cb("EnumFonts", lambda this, mapper: None)
    set_cb("MapFont", lambda this, w, it, cs, pf, face, exact: None)
    set_cb("GetFont", lambda this, face: None)
    set_cb("GetFontData", lambda this, font, table, buf, size: 0)
    set_cb("GetFaceName", lambda this, font, buf, size: 0)
    set_cb("GetFontCharset", lambda this, font: 0)
    set_cb("DeleteFont", lambda this, font: None)
    _keep.append(info)
    c.FPDF_SetSystemFontInfo(ctypes.byref(info))


def main():
    test_dir, jobs_path = sys.argv[1], sys.argv[2]
    print("pypdfium2", getattr(pdfium, "PYPDFIUM_INFO", ""), getattr(pdfium, "PDFIUM_INFO", ""))
    install_empty_font_info()
    with open(jobs_path) as f:
        jobs = json.load(f)
    docs = {}
    for job in jobs:
        doc = docs.get(job["pdf"])
        if doc is None:
            doc = docs[job["pdf"]] = pdfium.PdfDocument(os.path.join(test_dir, job["pdf"]))
        page = doc[job["page"]]
        # FPDF_LCD_TEXT for the screen; FPDF_PRINTING for print renders.
        mode = "print" if job.get("intent") == "print" else "lcd"
        image = page.render(
            scale=job["scale"] * job.get("dpr", 1),
            rotation=job.get("rotation", 0),
            optimize_mode=mode,
        ).to_pil().convert("RGB")
        out = os.path.join(test_dir, f"{job['name']}.pdfium.png")
        image.save(out)
        print("PDFium render", job["name"], image.size, "->", out)


if __name__ == "__main__":
    main()
