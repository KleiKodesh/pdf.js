"""A minimal PDF writer for the PDFium-glyph tests (objects, streams, xref)."""

import zlib


class Pdf:
    def __init__(self):
        self.objects = []  # bytes bodies, object number = index + 1

    def add(self, body):
        self.objects.append(body if isinstance(body, bytes) else body.encode("latin-1"))
        return len(self.objects)

    def reserve(self):
        self.objects.append(None)
        return len(self.objects)

    def set(self, num, body):
        self.objects[num - 1] = body if isinstance(body, bytes) else body.encode("latin-1")

    def stream(self, data, extra="", compress=False):
        if isinstance(data, str):
            data = data.encode("latin-1")
        if compress:
            data = zlib.compress(data)
            extra += " /Filter /FlateDecode"
        return self.add(
            f"<< /Length {len(data)}{extra} >>\nstream\n".encode("latin-1")
            + data
            + b"\nendstream"
        )

    def write(self, path, pages):
        """`pages`: list of (content bytes, resources string, [w, h])."""
        pages_num = self.reserve()
        kids = []
        for content, resources, size in pages:
            content_num = self.stream(content)
            kids.append(
                self.add(
                    f"<< /Type /Page /Parent {pages_num} 0 R /MediaBox [0 0 {size[0]} {size[1]}] "
                    f"/Resources {resources} /Contents {content_num} 0 R >>"
                )
            )
        self.set(
            pages_num,
            f"<< /Type /Pages /Kids [{' '.join(f'{k} 0 R' for k in kids)}] /Count {len(kids)} >>",
        )
        catalog = self.add(f"<< /Type /Catalog /Pages {pages_num} 0 R >>")
        pdf = b"%PDF-1.7\n%\xe2\xe3\xcf\xd3\n"
        offsets = []
        for num, body in enumerate(self.objects, 1):
            offsets.append(len(pdf))
            pdf += f"{num} 0 obj\n".encode("latin-1") + body + b"\nendobj\n"
        xref = len(pdf)
        pdf += f"xref\n0 {len(self.objects) + 1}\n0000000000 65535 f \n".encode("latin-1")
        for off in offsets:
            pdf += f"{off:010d} 00000 n \n".encode("latin-1")
        pdf += (
            f"trailer\n<< /Size {len(self.objects) + 1} /Root {catalog} 0 R >>\n"
            f"startxref\n{xref}\n%%EOF\n"
        ).encode("latin-1")
        with open(path, "wb") as f:
            f.write(pdf)
        return len(pdf)


def pdf_string(data):
    out = b"("
    for byte in data:
        ch = bytes([byte])
        if ch in b"()\\":
            out += b"\\" + ch
        elif byte < 32 or byte > 126:
            out += b"\\%03o" % byte
        else:
            out += ch
    return out + b")"


def hex_string(data):
    return b"<" + data.hex().upper().encode("latin-1") + b">"


def to_unicode_cmap(pairs, two_bytes):
    """A ToUnicode CMap: `pairs` = [(code, text)]."""
    width = 4 if two_bytes else 2
    lo, hi = ("0000", "FFFF") if two_bytes else ("00", "FF")
    lines = [
        "/CIDInit /ProcSet findresource begin",
        "12 dict begin",
        "begincmap",
        "/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def",
        "/CMapName /Adobe-Identity-UCS def",
        "/CMapType 2 def",
        "1 begincodespacerange",
        f"<{lo}> <{hi}>",
        "endcodespacerange",
        f"{len(pairs)} beginbfchar",
    ]
    for code, text in pairs:
        lines.append(f"<{code:0{width}X}> <{text.encode('utf-16-be').hex().upper()}>")
    lines += ["endbfchar", "endcmap", "CMapName currentdict /CMap defineresource pop", "end", "end"]
    return "\n".join(lines)
