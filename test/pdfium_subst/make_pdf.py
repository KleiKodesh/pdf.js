#!/usr/bin/env python3
"""Writes subst_fonts.pdf: one line of text per font, none of the fonts has an
embedded program (non-embedded standard-14 Type1 fonts and non-embedded
TrueType fonts). Also writes boxes.json, the page-space band of each line.

Usage: make_pdf.py OUT_DIR
"""

import json
import os
import sys

FONT_SIZE = 20
LINE_GAP = 44
TOP = 750


def widths(first, last):
    # Varied, deterministic widths (both renderers place glyphs by them).
    return [500 + (c % 7) * 30 for c in range(first, last + 1)]


def descriptor(name, flags, italic_angle=0, stem_v=80):
    return (
        f"<< /Type /FontDescriptor /FontName /{name} /Flags {flags} "
        f"/FontBBox [-200 -250 1200 950] /ItalicAngle {italic_angle} "
        f"/Ascent 900 /Descent -220 /CapHeight 700 /StemV {stem_v} >>"
    )


# (label, font dictionary body without the descriptor, descriptor or None,
#  text bytes)
SAMPLE = b"Sample text 0123 quick brown fox"
FONTS = [
    ("Type1 Helvetica", "/Subtype /Type1 /BaseFont /Helvetica", None, SAMPLE),
    (
        "Type1 Times-Bold WinAnsi",
        "/Subtype /Type1 /BaseFont /Times-Bold /Encoding /WinAnsiEncoding",
        None,
        SAMPLE,
    ),
    ("Type1 Courier-Oblique", "/Subtype /Type1 /BaseFont /Courier-Oblique", None, SAMPLE),
    ("Type1 Times-Italic", "/Subtype /Type1 /BaseFont /Times-Italic", None, SAMPLE),
    ("Type1 Symbol", "/Subtype /Type1 /BaseFont /Symbol", None, b"abgdpqw 123"),
    ("Type1 ZapfDingbats", "/Subtype /Type1 /BaseFont /ZapfDingbats", None, b"3456 HIJ nop"),
    (
        "Type1 Helvetica Differences",
        "/Subtype /Type1 /BaseFont /Helvetica-Bold "
        "/Encoding << /BaseEncoding /WinAnsiEncoding "
        "/Differences [65 /B /A 97 /b /a] >>",
        None,
        b"ABab cab BAD",
    ),
    (
        "TrueType Arial",
        "/Subtype /TrueType /BaseFont /Arial /Encoding /WinAnsiEncoding",
        ("Arial", 32, 0, 80),
        SAMPLE,
    ),
    (
        "TrueType Arial,Bold",
        "/Subtype /TrueType /BaseFont /Arial,Bold /Encoding /WinAnsiEncoding",
        ("Arial,Bold", 32, 0, 140),
        SAMPLE,
    ),
    (
        "TrueType Verdana (generic sans)",
        "/Subtype /TrueType /BaseFont /Verdana /Encoding /WinAnsiEncoding",
        ("Verdana", 32, 0, 80),
        SAMPLE,
    ),
    (
        "TrueType Georgia italic heavy (generic serif)",
        "/Subtype /TrueType /BaseFont /Georgia /Encoding /WinAnsiEncoding",
        ("Georgia", 34 | 64, -12, 150),
        SAMPLE,
    ),
    (
        "TrueType Tahoma-Bold (generic, style suffix)",
        "/Subtype /TrueType /BaseFont /Tahoma-Bold /Encoding /WinAnsiEncoding",
        ("Tahoma-Bold", 32, 0, 140),
        SAMPLE,
    ),
    (
        "TrueType Wingdings symbolic",
        "/Subtype /TrueType /BaseFont /Wingdings",
        ("Wingdings", 4, 0, 80),
        SAMPLE,
    ),
]


def pdf_string(data):
    out = b"("
    for byte in data:
        ch = bytes([byte])
        if ch in b"()\\":
            out += b"\\" + ch
        else:
            out += ch
    return out + b")"


def main():
    out_dir = sys.argv[1]
    os.makedirs(out_dir, exist_ok=True)
    objects = []  # bytes bodies, object number = index + 1

    def add(body):
        objects.append(body if isinstance(body, bytes) else body.encode("latin-1"))
        return len(objects)

    font_refs = []
    for label, body, desc, _ in FONTS:
        extra = ""
        if desc:
            name, flags, angle, stem_v = desc
            desc_num = add(descriptor(name.replace(",", "_"), flags, angle, stem_v))
            ws = " ".join(str(w) for w in widths(32, 126))
            extra = f" /FirstChar 32 /LastChar 126 /Widths [{ws}] /FontDescriptor {desc_num} 0 R"
        font_refs.append(add(f"<< /Type /Font {body}{extra} >>"))

    content = b""
    boxes = []
    for i, (label, _, _, text) in enumerate(FONTS):
        y = TOP - i * LINE_GAP
        content += (
            f"BT /F{i} {FONT_SIZE} Tf 40 {y} Td ".encode("latin-1")
            + pdf_string(text)
            + b" Tj ET\n"
        )
        boxes.append({"label": label, "x0": 30, "x1": 600, "y0": y - 14, "y1": y + 26})
    content_num = add(
        f"<< /Length {len(content)} >>\nstream\n".encode("latin-1")
        + content
        + b"endstream"
    )
    fonts = " ".join(f"/F{i} {n} 0 R" for i, n in enumerate(font_refs))
    pages_num = len(objects) + 2
    page_num = add(
        f"<< /Type /Page /Parent {pages_num} 0 R /MediaBox [0 0 612 792] "
        f"/Resources << /Font << {fonts} >> >> /Contents {content_num} 0 R >>"
    )
    assert add(f"<< /Type /Pages /Kids [{page_num} 0 R] /Count 1 >>") == pages_num
    catalog = add(f"<< /Type /Catalog /Pages {pages_num} 0 R >>")

    pdf = b"%PDF-1.7\n%\xe2\xe3\xcf\xd3\n"
    offsets = []
    for num, body in enumerate(objects, 1):
        offsets.append(len(pdf))
        pdf += f"{num} 0 obj\n".encode("latin-1") + body + b"\nendobj\n"
    xref = len(pdf)
    pdf += f"xref\n0 {len(objects) + 1}\n0000000000 65535 f \n".encode("latin-1")
    for off in offsets:
        pdf += f"{off:010d} 00000 n \n".encode("latin-1")
    pdf += (
        f"trailer\n<< /Size {len(objects) + 1} /Root {catalog} 0 R >>\n"
        f"startxref\n{xref}\n%%EOF\n"
    ).encode("latin-1")

    with open(os.path.join(out_dir, "subst_fonts.pdf"), "wb") as f:
        f.write(pdf)
    with open(os.path.join(out_dir, "boxes.json"), "w") as f:
        json.dump({"page": [612, 792], "boxes": boxes}, f, indent=1)
    print(f"subst_fonts.pdf: {len(FONTS)} fonts, {len(pdf)} bytes")


if __name__ == "__main__":
    main()
