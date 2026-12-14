## pdfium_glyph.wasm

PDFium's glyph rasteriser for `src/display/pdfium_glyph.js`: text is drawn the
way PDFium draws it (FreeType glyph bitmaps with PDFium's load flags, LCD
filter and DrawNormalText compositing; glyph outlines from LoadGlyphPath for
stroked, clipped, pattern and large text). `pdfium_glyph.c` cites the PDFium
functions and lines it ports.

Simple fonts with no embedded program are drawn the way PDFium substitutes
them when no installed font matches: `src/core/pdfium_subst.js` ports
CFX_FontMapper::FindSubstFace and the font dictionary reading, and
`pdfium_glyph.c` holds PDFium's built-in fonts (the 14 standard Foxit fonts
and the FoxitSerifMM / FoxitSansMM multiple-master generics), the glyph map
(CPDF_Type1Font / CPDF_TrueTypeFont::LoadGlyphMap, the Helvetica fallback)
and CFX_SubstFont's synthetic italic, weight and width (AdjustVariationParams).

## Build

`build.sh` (needs emsdk 7.0.5 and python3 on PATH) downloads FreeType at
PDFium's pin, PDFium's FreeType configuration, built-in fonts and encoding
tables (turned into a C header by `extract_tables.py`), then compiles
`pdfium_glyph.wasm` next to itself. GitHub Actions runs it in `kh_dist_release.yml`; the file is not
committed.

## Licensing

- FreeType: FreeType License (FTL), see `LICENSE_FREETYPE`.
- PDFium and the code ported from it: BSD 3-clause, see `LICENSE_PDFIUM`.
- PDFium's built-in (Foxit) fonts inside the wasm: BSD 3-clause, see
  `LICENSE_PDFIUM_FONTS`.
