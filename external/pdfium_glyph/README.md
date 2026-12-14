## pdfium_glyph.wasm

PDFium's glyph rasteriser for `src/display/pdfium_glyph.js`: text is drawn the
way PDFium draws it (FreeType glyph bitmaps with PDFium's load flags, LCD
filter and DrawNormalText compositing; glyph outlines from LoadGlyphPath for
stroked, clipped, pattern and large text). `pdfium_glyph.c` cites the PDFium
functions and lines it ports.

## Build

`build.sh` (needs emsdk 7.0.5 on PATH) downloads FreeType at PDFium's pin and
PDFium's FreeType configuration, then compiles `pdfium_glyph.wasm` next to
itself. GitHub Actions runs it in `kh_dist_release.yml`; the file is not
committed.

## Licensing

- FreeType: FreeType License (FTL), see `LICENSE_FREETYPE`.
- PDFium and the code ported from it: BSD 3-clause, see `LICENSE_PDFIUM`.
