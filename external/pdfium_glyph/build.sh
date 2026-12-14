#!/usr/bin/env bash
# Builds pdfium_glyph.wasm (PDFium's glyph rasteriser over FreeType) from source.
# Needs emcc (emsdk) on PATH, curl, tar. Run by .github/workflows/kh_dist_release.yml
# and pdfium_glyph_wasm.yml; output lands next to this script.
#
# FreeType: PDFium's pin (DEPS freetype_revision) at the PDFium commit below, with
# PDFium's own FreeType configuration (third_party/freetype/include) and the
# FreeType sources PDFium builds (third_party/BUILD.gn, source_set "fx_freetype").
set -euo pipefail

PDFIUM_COMMIT=5eeb6e4bd09f3bc1823edf9e27b3ef61bfb31025
FREETYPE_COMMIT=bc3f61f410d19c9acd274f0068c292046fce0cb1

HERE="$(cd "$(dirname "$0")" && pwd)"
WORK="${PDFIUM_GLYPH_WORK:-$(mktemp -d)}"
mkdir -p "$WORK/freetype" "$WORK/inc/freetype-custom-config"

pdfium_file() { # $1 = path in the PDFium repo, $2 = destination
  curl -fsSL --retry 6 --retry-delay 10 --retry-all-errors "https://pdfium.googlesource.com/pdfium/+/$PDFIUM_COMMIT/$1?format=TEXT" | base64 -d > "$2"
}

# The FreeType pin must match the PDFium commit's DEPS.
pdfium_file DEPS "$WORK/DEPS"
grep -q "'freetype_revision': '$FREETYPE_COMMIT'" "$WORK/DEPS" || {
  echo "FreeType pin differs from PDFium $PDFIUM_COMMIT DEPS:" >&2
  grep -n "freetype_revision" "$WORK/DEPS" >&2
  exit 1
}
pdfium_file third_party/freetype/include/freetype-custom-config/ftoption.h "$WORK/inc/freetype-custom-config/ftoption.h"
pdfium_file third_party/freetype/include/freetype-custom-config/ftmodule.h "$WORK/inc/freetype-custom-config/ftmodule.h"
pdfium_file third_party/freetype/include/pstables.h "$WORK/inc/pstables.h"

# PDFium's built-in fonts and the tables of its substitute-font code, turned
# into a C header (pdfium_tables.h) by extract_tables.py.
mkdir -p "$WORK/src"
SPECS=""
for f in FoxitFixed FoxitFixedBold FoxitFixedBoldItalic FoxitFixedItalic \
         FoxitSans FoxitSansBold FoxitSansBoldItalic FoxitSansItalic \
         FoxitSerif FoxitSerifBold FoxitSerifBoldItalic FoxitSerifItalic \
         FoxitSymbol FoxitDingbats FoxitSerifMM FoxitSansMM; do
  pdfium_file "core/fxge/fontdata/chromefontdata/$f.cpp" "$WORK/src/$f.cpp"
  # The licence LICENSE_PDFIUM_FONTS states.
  grep -q "Use of this source code is governed by a BSD-style license" "$WORK/src/$f.cpp" || {
    echo "$f.cpp: unexpected licence header" >&2
    exit 1
  }
  SPECS="$SPECS uint8_t:k${f}FontData:$WORK/src/$f.cpp"
done
pdfium_file core/fxge/cfx_substfont.cpp "$WORK/src/cfx_substfont.cpp"
pdfium_file core/fpdfapi/font/cpdf_fontencoding.cpp "$WORK/src/cpdf_fontencoding.cpp"
pdfium_file core/fpdfapi/parser/fpdf_parser_decode.cpp "$WORK/src/fpdf_parser_decode.cpp"
for t in kWeightPow kWeightPow11; do
  SPECS="$SPECS uint8_t:$t:$WORK/src/cfx_substfont.cpp"
done
SPECS="$SPECS int8_t:kAngleSkew:$WORK/src/cfx_substfont.cpp"
for t in kStandardEncodingNames kAdobeWinAnsiEncodingNames kMacRomanEncodingNames \
         kMacExpertEncodingNames kPDFDocEncodingNames kAdobeSymbolEncodingNames \
         kZapfEncodingNames; do
  SPECS="$SPECS char*:$t:$WORK/src/cpdf_fontencoding.cpp"
done
for t in kMSSymbolEncoding kStandardEncoding kMacRomanEncoding kAdobeWinAnsiEncoding \
         kMacExpertEncoding kAdobeSymbolEncoding kZapfEncoding; do
  SPECS="$SPECS uint16_t:$t:$WORK/src/cpdf_fontencoding.cpp"
done
SPECS="$SPECS uint16_t:kPDFDocEncoding:$WORK/src/fpdf_parser_decode.cpp"
# shellcheck disable=SC2086
python3 "$HERE/extract_tables.py" "$WORK/inc/pdfium_tables.h" $SPECS

curl -fsSL --retry 6 --retry-delay 10 --retry-all-errors "https://chromium.googlesource.com/chromium/src/third_party/freetype2/+archive/$FREETYPE_COMMIT.tar.gz" \
  | tar -xz -C "$WORK/freetype"

F="$WORK/freetype/src"
SRCS=""
for s in base/ftbase.c base/ftbitmap.c base/ftdebug.c base/ftfstype.c base/ftglyph.c \
         base/ftinit.c base/ftmm.c base/ftsystem.c cff/cff.c cid/type1cid.c psaux/psaux.c \
         pshinter/pshinter.c psnames/psmodule.c raster/raster.c sfnt/sfnt.c smooth/smooth.c \
         truetype/truetype.c type1/type1.c base/fttype1.c; do
  SRCS="$SRCS $F/$s"
done

EXPORTS="_pg_init,_pg_res,_pg_face_new,_pg_face_done,_pg_char_index,_pg_run_begin,_pg_set_color,_pg_run_add,_pg_run_finish,_pg_path,_pg_path_buf,_pg_subst_face,_pg_glyph_map,_pg_glyph_width,_pg_cid_glyph,_pg_store_clear,_pg_store_bytes,_malloc,_free"

# PG_NO_GLYPH_STORE=1 builds the never-shipped measurement variant without the
# glyph bitmap store (pdfium_glyph_nostore.wasm): speed and pixel comparisons.
OUT="$HERE/pdfium_glyph.wasm"
DEFS=""
if [ "${PG_NO_GLYPH_STORE:-}" = "1" ]; then
  OUT="$HERE/pdfium_glyph_nostore.wasm"
  DEFS="-DPG_NO_GLYPH_STORE"
fi
# Measurement variants (never shipped): PG_VARIANT names the output
# (pdfium_glyph_<variant>.wasm), PG_OPT replaces -O2, PG_EXTRA_FLAGS is added
# (e.g. --profiling-funcs for function names in CPU profiles).
OPT="${PG_OPT:--O2}"
if [ -n "${PG_VARIANT:-}" ]; then
  if [ -n "$DEFS" ]; then
    echo "PG_VARIANT cannot be combined with PG_NO_GLYPH_STORE" >&2
    exit 1
  fi
  OUT="$HERE/pdfium_glyph_${PG_VARIANT}.wasm"
fi

# shellcheck disable=SC2086
emcc $OPT ${PG_EXTRA_FLAGS:-} -DFT2_BUILD_LIBRARY $DEFS \
  '-DFT_CONFIG_MODULES_H="freetype-custom-config/ftmodule.h"' \
  '-DFT_CONFIG_OPTIONS_H="freetype-custom-config/ftoption.h"' \
  -I"$WORK/inc" -I"$WORK/freetype/include" \
  $SRCS "$HERE/pdfium_glyph.c" \
  -o "$OUT" \
  --no-entry -sSTANDALONE_WASM=1 -sFILESYSTEM=0 -sSUPPORT_LONGJMP=wasm \
  -sALLOW_MEMORY_GROWTH=1 -sINITIAL_MEMORY=2MB -sSTACK_SIZE=256KB \
  -sEXPORTED_FUNCTIONS="$EXPORTS"

ls -l "$OUT"
echo "gzip: $(gzip -9c "$OUT" | wc -c) bytes"
sha256sum "$OUT"
