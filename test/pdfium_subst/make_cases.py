#!/usr/bin/env python3
"""Writes render_cases.pdf: text drawn every way PDFium's glyph code is used
(rotated, skewed and scaled text, stroke / fill+stroke / clip render modes,
pattern-filled and transparent text, a Type3 font, glyphs larger than 50 px)
in a non-embedded standard font and in an embedded TrueType font (DejaVu
Sans, FontFile2). One case per cell; cases_boxes.json holds the cells.
English text only.

Usage: make_cases.py OUT_DIR FONT.ttf
"""

import json
import math
import os
import sys

from fontTools.ttLib import TTFont

from pdfgen import Pdf, pdf_string

W, H = 612, 792
CELL_W, CELL_H = 190, 100


def cell(c, r):
    x0 = 20 + c * (CELL_W + 5)
    y0 = H - 24 - (r + 1) * (CELL_H + 6)
    return x0, y0


def embedded_truetype(pdf, path):
    font = TTFont(path)
    upem = font["head"].unitsPerEm
    cmap = font.getBestCmap()
    hmtx = font["hmtx"]
    ws = []
    for code in range(32, 127):
        glyph = cmap.get(code)
        ws.append(round(hmtx[glyph][0] * 1000 / upem) if glyph else 0)
    with open(path, "rb") as f:
        data = f.read()
    file_num = pdf.stream(data, f" /Length1 {len(data)}", compress=True)
    desc = pdf.add(
        "<< /Type /FontDescriptor /FontName /DejaVuSans /Flags 32 "
        "/FontBBox [-1021 -463 1793 1232] /ItalicAngle 0 /Ascent 928 "
        f"/Descent -236 /CapHeight 729 /StemV 80 /FontFile2 {file_num} 0 R >>"
    )
    return pdf.add(
        "<< /Type /Font /Subtype /TrueType /BaseFont /DejaVuSans "
        "/Encoding /WinAnsiEncoding /FirstChar 32 /LastChar 126 "
        f"/Widths [{' '.join(map(str, ws))}] /FontDescriptor {desc} 0 R >>"
    )


def type3(pdf):
    procs = {
        "a": "600 0 0 0 550 700 d1 50 0 m 550 0 l 300 700 l f",
        "b": "600 0 0 0 550 700 d1 50 0 m 550 0 l 550 700 l 50 700 l h 150 100 m 150 600 l 450 600 l 450 100 l h f*",
    }
    nums = {k: pdf.stream(v) for k, v in procs.items()}
    return pdf.add(
        "<< /Type /Font /Subtype /Type3 /FontBBox [0 0 600 700] "
        "/FontMatrix [0.001 0 0 0.001 0 0] "
        f"/CharProcs << /a {nums['a']} 0 R /b {nums['b']} 0 R >> "
        "/Encoding << /Type /Encoding /Differences [97 /a /b] >> "
        "/FirstChar 97 /LastChar 98 /Widths [600 600] /Resources << >> >>"
    )


def tm(angle_deg, x, y, sx=1.0, shear=0.0):
    a = math.radians(angle_deg)
    c, s = math.cos(a), math.sin(a)
    return f"{c * sx:.5f} {s * sx:.5f} {-s + shear * c:.5f} {c + shear * s:.5f} {x} {y} Tm"


def text(font, size, matrix, string, pre=""):
    return (
        f"BT {pre} /{font} {size} Tf {matrix} ".encode("latin-1")
        + pdf_string(string)
        + b" Tj ET\n"
    )


def main():
    out_dir, ttf = sys.argv[1], sys.argv[2]
    os.makedirs(out_dir, exist_ok=True)
    pdf = Pdf()
    helv = pdf.add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>")
    helvb = pdf.add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>")
    deja = embedded_truetype(pdf, ttf)
    t3 = type3(pdf)
    shading = pdf.add(
        "<< /ShadingType 2 /ColorSpace /DeviceRGB /Coords [0 0 190 0] "
        "/Function << /FunctionType 2 /Domain [0 1] /C0 [0.9 0 0] /C1 [0 0 0.8] /N 1 >> "
        "/Extend [true true] >>"
    )
    pattern = pdf.add(f"<< /Type /Pattern /PatternType 2 /Shading {shading} 0 R >>")
    gs = pdf.add("<< /Type /ExtGState /ca 0.5 /CA 0.5 >>")

    cases = []  # (label, content builder(x0, y0) -> bytes)

    def add(label, fn):
        cases.append((label, fn))

    add("rotated 30 Helvetica", lambda x, y: text("H", 18, tm(30, x + 10, y + 12), b"Rotated 30"))
    add("rotated 90 Helvetica", lambda x, y: text("H", 14, tm(90, x + 90, y + 8), b"Up 90 text"))
    add("rotated -45 DejaVu", lambda x, y: text("D", 16, tm(-45, x + 20, y + 95), b"Down 45 deg"))
    add("stroke Helvetica (Tr 1)",
        lambda x, y: text("H", 30, tm(0, x + 8, y + 35), b"Stroke", "1 Tr 0.8 w 0 0 0.6 RG"))
    add("fill+stroke Helvetica-Bold (Tr 2)",
        lambda x, y: text("B", 30, tm(0, x + 8, y + 35), b"Both", "2 Tr 1.2 w 0.9 0.6 0 rg 0 0 0 RG"))
    add("stroke DejaVu (Tr 1)",
        lambda x, y: text("D", 30, tm(0, x + 8, y + 35), b"Stroke", "1 Tr 0.8 w"))
    add("clip Helvetica (Tr 7)",
        lambda x, y: text("B", 40, tm(0, x + 8, y + 30), b"Clip", "7 Tr")
        + f"0 0.4 0 rg {x} {y} {CELL_W} {CELL_H} re f\n".encode())
    add("clip DejaVu (Tr 7)",
        lambda x, y: text("D", 40, tm(0, x + 8, y + 30), b"Clip", "7 Tr")
        + f"0.5 0 0.5 rg {x} {y} {CELL_W} {CELL_H} re f\n".encode())
    add("fill+clip Helvetica (Tr 4)",
        lambda x, y: text("H", 34, tm(0, x + 8, y + 30), b"Fill4", "4 Tr 0 0 0 rg")
        + f"0 0 0.8 rg {x} {y + 40} {CELL_W} 10 re f\n".encode())
    add("pattern fill Helvetica-Bold",
        lambda x, y: text("B", 34, tm(0, x + 8, y + 35), b"Pattern", "/Pattern cs /P0 scn"))
    add("pattern fill DejaVu",
        lambda x, y: text("D", 34, tm(0, x + 8, y + 35), b"Pattern", "/Pattern cs /P0 scn"))
    add("alpha 0.5 Helvetica",
        lambda x, y: b"q /GS0 gs\n" + text("H", 24, tm(0, x + 8, y + 40), b"Alpha half") + b"Q\n")
    add("Type3 font",
        lambda x, y: text("T", 28, tm(0, x + 8, y + 35), b"abba ab", "0 0 0.5 rg"))
    add("alpha 0.5 DejaVu",
        lambda x, y: b"q /GS0 gs\n" + text("D", 24, tm(0, x + 8, y + 40), b"Alpha half") + b"Q\n")
    add("large 60pt Helvetica", lambda x, y: text("H", 60, tm(0, x + 8, y + 30), b"Agj"))
    add("large 60pt DejaVu", lambda x, y: text("D", 60, tm(0, x + 8, y + 30), b"Agj"))
    add("skewed Helvetica", lambda x, y: text("H", 22, tm(0, x + 8, y + 40, shear=0.35), b"Skewed text"))
    add("horizontal scale 150 Helvetica",
        lambda x, y: text("H", 18, tm(0, x + 8, y + 40), b"Wide text", "150 Tz"))
    add("DejaVu 14pt", lambda x, y: text("D", 14, tm(0, x + 8, y + 45), b"Embedded sample 0123"))
    add("Helvetica 6pt", lambda x, y: text("H", 6, tm(0, x + 8, y + 45), b"Tiny text sample 0123 quick brown fox"))
    add("char spacing Helvetica",
        lambda x, y: text("H", 14, tm(0, x + 8, y + 45), b"Spaced out", "2 Tc 4 Tw"))

    content = b""
    boxes = []
    for i, (label, fn) in enumerate(cases):
        x0, y0 = cell(i % 3, i // 3)
        assert y0 >= 0, "page is full"
        content += b"q\n" + fn(x0, y0) + b"Q\n"
        boxes.append({"label": label, "x0": x0, "x1": x0 + CELL_W, "y0": y0, "y1": y0 + CELL_H})
    resources = (
        f"<< /Font << /H {helv} 0 R /B {helvb} 0 R /D {deja} 0 R /T {t3} 0 R >> "
        f"/Pattern << /P0 {pattern} 0 R >> /ExtGState << /GS0 {gs} 0 R >> >>"
    )
    size = pdf.write(os.path.join(out_dir, "render_cases.pdf"), [(content, resources, [W, H])])
    with open(os.path.join(out_dir, "cases_boxes.json"), "w") as f:
        json.dump({"pages": [{"page": [W, H], "boxes": boxes}]}, f, indent=1)
    print(f"render_cases.pdf: {len(cases)} cases, {size} bytes")


if __name__ == "__main__":
    main()
