#!/usr/bin/env python3
"""Writes subst_fonts.pdf: one line of text per font, none of the fonts has an
embedded program (standard-14 and other Type1 / TrueType simple fonts, Type0
fonts with a CIDFont without a program). Page 2 holds vertical (Identity-V)
text. Also writes boxes.json, the page-space band of each line per page.
English text only.

Usage: make_pdf.py OUT_DIR
"""

import json
import os
import sys

from pdfgen import Pdf, hex_string, pdf_string, to_unicode_cmap

FONT_SIZE = 16
LINE_GAP = 23
TOP = 760
SAMPLE = b"Sample text 0123 quick brown fox"


def widths(first, last):
    # Varied, deterministic widths (both renderers place glyphs by them).
    return [500 + (c % 7) * 30 for c in range(first, last + 1)]


def descriptor(pdf, name, flags, italic_angle=0, stem_v=80):
    return pdf.add(
        f"<< /Type /FontDescriptor /FontName /{name} /Flags {flags} "
        f"/FontBBox [-200 -250 1200 950] /ItalicAngle {italic_angle} "
        f"/Ascent 900 /Descent -220 /CapHeight 700 /StemV {stem_v} >>"
    )


def simple(body, desc=None, with_widths=True, extra=""):
    """A simple font: `desc` = (name, flags, italic angle, StemV) or None."""

    def make(pdf):
        more = extra
        if desc:
            name, flags, angle, stem_v = desc
            num = descriptor(pdf, name.replace(",", "_").replace("+", "_"), flags, angle, stem_v)
            more += f" /FontDescriptor {num} 0 R"
            if with_widths:
                ws = " ".join(str(w) for w in widths(32, 255))
                more += f" /FirstChar 32 /LastChar 255 /Widths [{ws}]"
        return pdf.add(f"<< /Type /Font {body}{more} >>")

    # PDFium advances such a font by its substitute face's widths.
    make.no_widths = not (desc and with_widths)
    return make


def type0(base_font, cmap, cid_subtype="CIDFontType2", ordering="Identity",
          to_unicode=None, flags=32, w=None):
    """A Type0 font whose CIDFont has no program. `to_unicode`: [(code, text)]."""

    def make(pdf):
        desc = descriptor(pdf, base_font.replace(",", "_"), flags)
        w_entry = f" /W [{w}]" if w else ""
        cid = pdf.add(
            f"<< /Type /Font /Subtype /{cid_subtype} /BaseFont /{base_font} "
            f"/CIDSystemInfo << /Registry (Adobe) /Ordering ({ordering}) /Supplement 0 >> "
            f"/FontDescriptor {desc} 0 R /DW 1000{w_entry} >>"
        )
        tu = ""
        if to_unicode:
            tu = f" /ToUnicode {pdf.stream(to_unicode_cmap(to_unicode, True))} 0 R"
        return pdf.add(
            f"<< /Type /Font /Subtype /Type0 /BaseFont /{base_font} /Encoding /{cmap} "
            f"/DescendantFonts [{cid} 0 R]{tu} >>"
        )

    return make


def two_byte(codes):
    return b"".join(c.to_bytes(2, "big") for c in codes)


TEXT_CODES = [100 + i for i in range(len(SAMPLE))]  # arbitrary CIDs
TU_PAIRS = sorted({(c, chr(b)) for c, b in zip(TEXT_CODES, SAMPLE)})
W_SAMPLE = " ".join(f"{c} [{500 + (c % 5) * 40}]" for c in TEXT_CODES)

# (label, font maker, text bytes as shown with Tj)
FONTS = [
    ("Type1 Helvetica", simple("/Subtype /Type1 /BaseFont /Helvetica"), SAMPLE),
    ("Type1 Times-Bold WinAnsi",
     simple("/Subtype /Type1 /BaseFont /Times-Bold /Encoding /WinAnsiEncoding"), SAMPLE),
    ("Type1 Courier-Oblique", simple("/Subtype /Type1 /BaseFont /Courier-Oblique"), SAMPLE),
    ("Type1 Times-Italic", simple("/Subtype /Type1 /BaseFont /Times-Italic"), SAMPLE),
    ("Type1 Symbol", simple("/Subtype /Type1 /BaseFont /Symbol"), b"abgdpqw 123"),
    ("Type1 ZapfDingbats", simple("/Subtype /Type1 /BaseFont /ZapfDingbats"), b"3456 HIJ nop"),
    ("Type1 Helvetica Differences",
     simple("/Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding << /BaseEncoding "
            "/WinAnsiEncoding /Differences [65 /B /A 97 /b /a] >>"), b"ABab cab BAD"),
    ("TrueType Arial",
     simple("/Subtype /TrueType /BaseFont /Arial /Encoding /WinAnsiEncoding",
            ("Arial", 32, 0, 80)), SAMPLE),
    ("TrueType Arial,Bold",
     simple("/Subtype /TrueType /BaseFont /Arial,Bold /Encoding /WinAnsiEncoding",
            ("Arial,Bold", 32, 0, 140)), SAMPLE),
    ("TrueType Verdana (generic sans)",
     simple("/Subtype /TrueType /BaseFont /Verdana /Encoding /WinAnsiEncoding",
            ("Verdana", 32, 0, 80)), SAMPLE),
    ("TrueType Georgia italic heavy (generic serif)",
     simple("/Subtype /TrueType /BaseFont /Georgia /Encoding /WinAnsiEncoding",
            ("Georgia", 34 | 64, -12, 150)), SAMPLE),
    ("TrueType Tahoma-Bold (generic, style suffix)",
     simple("/Subtype /TrueType /BaseFont /Tahoma-Bold /Encoding /WinAnsiEncoding",
            ("Tahoma-Bold", 32, 0, 140)), SAMPLE),
    ("TrueType Wingdings symbolic",
     simple("/Subtype /TrueType /BaseFont /Wingdings", ("Wingdings", 4, 0, 80)), SAMPLE),
    # AllCap flag (1 << 16): lower-case codes drawn with the upper-case glyphs.
    ("TrueType Verdana AllCap",
     simple("/Subtype /TrueType /BaseFont /Verdana /Encoding /WinAnsiEncoding",
            ("Verdana", 32 | (1 << 16), 0, 80)), b"Small caps text 42"),
    ("Type1 Optima AllCap no Widths",
     simple("/Subtype /Type1 /BaseFont /Optima", ("Optima", 32 | (1 << 16), 0, 80),
            with_widths=False), b"all caps here"),
    # MacRoman: codes above 0x7f are MacRoman characters.
    ("TrueType Arial MacRoman",
     simple("/Subtype /TrueType /BaseFont /Arial /Encoding /MacRomanEncoding",
            ("Arial", 32, 0, 80)), b"Mac \x80\x81\x82\x83\x87\x8a\x8e\x96\x9a\xa5\xae"),
    ("Type1 Helvetica MacRoman",
     simple("/Subtype /Type1 /BaseFont /Helvetica /Encoding /MacRomanEncoding"),
     b"Mac \x80\x81\x82\x83\x87\x8a\x8e\x96\x9a\xa5\xae"),
    # Symbolic TrueType fonts: the MS-symbol / MacRoman charmap branches.
    ("TrueType Symbol symbolic",
     simple("/Subtype /TrueType /BaseFont /Symbol", ("Symbol", 4, 0, 80)), b"abgd pqw 123"),
    ("TrueType Symbol symbolic WinAnsi",
     simple("/Subtype /TrueType /BaseFont /Symbol /Encoding /WinAnsiEncoding",
            ("Symbol", 4, 0, 80)), b"abgd pqw 123"),
    ("TrueType Webdings symbolic MacRoman",
     simple("/Subtype /TrueType /BaseFont /Webdings /Encoding /MacRomanEncoding",
            ("Webdings", 4, 0, 80)), b"Mac abc \x80\x81\x82"),
    # Glyph names that are not Adobe names: the glyph comes from ToUnicode.
    ("TrueType Calibri ToUnicode glyphs",
     simple("/Subtype /TrueType /BaseFont /Calibri /Encoding << /BaseEncoding "
            "/WinAnsiEncoding /Differences [65 /g101 /g102 /g103 /g104 /g105 /g106] >>",
            ("Calibri", 32, 0, 80), extra=" /ToUnicode TU_SIMPLE"), b"ABCDEF FEDCBA"),
    # No /Widths: widths come from the substitute face.
    ("TrueType Arial no Widths",
     simple("/Subtype /TrueType /BaseFont /Arial /Encoding /WinAnsiEncoding",
            ("Arial", 32, 0, 80), with_widths=False), SAMPLE),
    ("TrueType Verdana no Widths (generic)",
     simple("/Subtype /TrueType /BaseFont /Verdana /Encoding /WinAnsiEncoding",
            ("Verdana", 32, 0, 80), with_widths=False), SAMPLE),
    # Standard face under a name that is not standard: glyph spacing heuristic.
    ("TrueType Helvetica-Regular (spacing heuristic)",
     simple("/Subtype /TrueType /BaseFont /Helvetica-Regular /Encoding /WinAnsiEncoding",
            ("Helvetica-Regular", 32, 0, 80)), SAMPLE),
    ("TrueType ABCDEF+Arial subset name (heuristic)",
     simple("/Subtype /TrueType /BaseFont /ABCDEF+Arial /Encoding /WinAnsiEncoding",
            ("ABCDEF+Arial", 32, 0, 80)), SAMPLE),
    # Type0 fonts with a CIDFont without a program.
    ("Type0 Identity-H Arial ToUnicode",
     type0("Arial", "Identity-H", to_unicode=TU_PAIRS, w=W_SAMPLE), two_byte(TEXT_CODES)),
    ("Type0 Identity-H Georgia serif ToUnicode",
     type0("Georgia", "Identity-H", to_unicode=TU_PAIRS, flags=34), two_byte(TEXT_CODES)),
    ("Type0 Identity-H no ToUnicode (code = glyph)",
     type0("Verdana", "Identity-H"), two_byte(range(36, 62))),
    ("Type0 Identity-H CourierStd (Adobe Courier Std)",
     type0("CourierStd", "Identity-H", cid_subtype="CIDFontType0"), two_byte(range(34, 60))),
    ("Type0 UniJIS-UCS2-H Japan1 ASCII",
     type0("MSGothic", "UniJIS-UCS2-H", ordering="Japan1", flags=4 | 32),
     two_byte(SAMPLE)),
    ("Type0 Identity-H Helvetica-Regular (heuristic)",
     type0("Helvetica-Regular", "Identity-H", to_unicode=TU_PAIRS, w=W_SAMPLE),
     two_byte(TEXT_CODES)),
]

VERTICAL = [
    ("Type0 Identity-V Arial ToUnicode",
     type0("Arial", "Identity-V", to_unicode=TU_PAIRS), two_byte(TEXT_CODES[:14])),
    ("Type0 Identity-V no ToUnicode",
     type0("Verdana", "Identity-V"), two_byte(range(36, 50))),
]


def main():
    out_dir = sys.argv[1]
    os.makedirs(out_dir, exist_ok=True)
    pdf = Pdf()
    tu_simple = pdf.stream(
        to_unicode_cmap([(65 + i, "Hello!"[i]) for i in range(6)], False)
    )

    refs = []
    for _, make, _ in FONTS:
        refs.append(make(pdf))
    # The ToUnicode reference of the simple font that needs it.
    for i, num in enumerate(refs):
        body = pdf.objects[num - 1]
        if b"TU_SIMPLE" in body:
            pdf.objects[num - 1] = body.replace(b"TU_SIMPLE", f"{tu_simple} 0 R".encode())

    content = b""
    boxes = []
    for i, (label, make, text) in enumerate(FONTS):
        y = TOP - i * LINE_GAP
        content += (
            f"BT /F{i} {FONT_SIZE} Tf 40 {y} Td ".encode("latin-1")
            + (hex_string(text) if label.startswith("Type0") else pdf_string(text))
            + b" Tj ET\n"
        )
        boxes.append({"label": label, "x0": 30, "x1": 600, "y0": y - 6, "y1": y + 16,
                      "noWidths": getattr(make, "no_widths", False)})
    assert TOP - len(FONTS) * LINE_GAP > 0, "page 1 is full"
    fonts = " ".join(f"/F{i} {n} 0 R" for i, n in enumerate(refs))

    vrefs = [make(pdf) for _, make, _ in VERTICAL]
    vcontent = b""
    vboxes = []
    for i, (label, _, text) in enumerate(VERTICAL):
        x = 100 + i * 150
        vcontent += (
            f"BT /V{i} {FONT_SIZE} Tf {x} 740 Td ".encode("latin-1") + hex_string(text) + b" Tj ET\n"
        )
        vboxes.append({"label": label, "x0": x - 40, "x1": x + 40, "y0": 400, "y1": 780})
    vfonts = " ".join(f"/V{i} {n} 0 R" for i, n in enumerate(vrefs))

    size = pdf.write(
        os.path.join(out_dir, "subst_fonts.pdf"),
        [
            (content, f"<< /Font << {fonts} >> >>", [612, 792]),
            (vcontent, f"<< /Font << {vfonts} >> >>", [612, 792]),
        ],
    )
    with open(os.path.join(out_dir, "boxes.json"), "w") as f:
        json.dump(
            {"pages": [{"page": [612, 792], "boxes": boxes},
                       {"page": [612, 792], "boxes": vboxes}]},
            f,
            indent=1,
        )
    print(f"subst_fonts.pdf: {len(FONTS) + len(VERTICAL)} fonts, {size} bytes")


if __name__ == "__main__":
    main()
