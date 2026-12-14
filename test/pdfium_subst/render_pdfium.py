#!/usr/bin/env python3
"""Renders subst_fonts.pdf with PDFium (pypdfium2) as the reference.

PDFium is given system font info that finds no font (every callback answers
"nothing"), the case src/core/pdfium_subst.js ports: substitutes then come
from PDFium's built-in fonts, as in pdf.js where a page cannot read the
system's font files.

Usage: render_pdfium.py PDF SCALE OUT.png
"""

import ctypes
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
    pdf_path, scale, out = sys.argv[1], float(sys.argv[2]), sys.argv[3]
    print("pypdfium2", getattr(pdfium, "PYPDFIUM_INFO", ""), getattr(pdfium, "PDFIUM_INFO", ""))
    install_empty_font_info()
    doc = pdfium.PdfDocument(pdf_path)
    page = doc[0]
    image = page.render(scale=scale, optimize_mode="lcd").to_pil().convert("RGB")
    image.save(out)
    print("PDFium render", image.size, "->", out)


if __name__ == "__main__":
    main()
