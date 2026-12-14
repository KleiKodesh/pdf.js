/* PDFium's glyph rasterisation path for pdf.js, compiled to WebAssembly.
 *
 * Every piece below is ported from PDFium main, commit
 * 5eeb6e4bd09f3bc1823edf9e27b3ef61bfb31025 (read 2026-12-14), FreeType build
 * (pdf_enable_fontations_override = false in build_overrides/pdfium.gni, so
 * PDFium uses its FreeType branch by default):
 *
 *  core/fxge/cfx_face.cpp
 *    CFX_Face::New (L607-650): FT_New_Memory_Face + FT_Set_Pixel_Sizes(64, 64).
 *    kFTMatrixScale / ComputeFTMatrix (L493-526): FT matrix = matrix * 65536/64.
 *    ScopedFaceTransform (L530-543): FT_Set_Transform, identity afterwards.
 *    CFX_Face::IsTtOt (L713-724): face_flags & FT_FACE_FLAG_SFNT.
 *    CFX_Face::RenderGlyph, FreeType branch (L1281-1366): load flags
 *      NO_BITMAP|PEDANTIC, NO_HINTING unless IsTtOt, retry without hinting,
 *      FT_LCD_FILTER_DEFAULT, FT_Render_Glyph, kMaxGlyphDimension = 2048.
 *    CFX_Face::LoadGlyphPath, FreeType branch (L1398-1455) and the
 *      Outline_MoveTo/LineTo/ConicTo/CubicTo/CheckEmptyContour callbacks
 *      (L64-170): FT_Set_Pixel_Sizes(0, 64), NO_BITMAP, NO_HINTING unless the
 *      face is a tricky TT/OT face, coordinates / (64 * 64).
 *  core/fxge/cfx_renderdevice.cpp
 *    CFX_RenderDevice::DrawNormalText (L1094-1316): LCD anti-aliasing with
 *      normalize on a display device, glyph origin x = floor(device x) and
 *      y = round(device y), x_subpixel = int(device x * 3) % 3, bbox of the
 *      glyphs (LCD width / 3), clip to the device.
 *    kTextGammaAdjust, CalcAlpha, AverageRgb, NormalizeArgb, NormalizeDest,
 *      NormalizeSrc, DrawNormalTextHelper (L95-306): per pixel alpha =
 *      CalcAlpha(TextGammaAdjust(AverageRgb(...)), fill alpha), merged into an
 *      ARGB bitmap (CalculateDestAlpha).
 *  core/fxge/text_glyph_pos.cpp TextGlyphPos::GetOrigin (L19-35).
 *
 * Fonts with no embedded program (section "Substitute fonts" below) are
 * drawn with PDFium's built-in fonts and CFX_SubstFont rules, as PDFium does
 * when its system font info finds no installed font.
 *
 * CFX_GlyphCache: a glyph bitmap store emptied after each page render (see
 * pg_store_clear; PG_NO_GLYPH_STORE builds without it, for measurements).
 * Not ported (they do not apply): Skia / native text / printer branches, system
 * font lookup (a page has no access to installed font files).
 */
#include <ft2build.h>
#include FT_FREETYPE_H
#include FT_LCD_FILTER_H
#include FT_MULTIPLE_MASTERS_H
#include FT_OUTLINE_H
#include <math.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#define EXPORT __attribute__((visibility("default"), used))

static FT_Library lib;

/* Result block read by JS (int32): see pg_run_finish / pg_path. */
static int32_t res[8];

/* cfx_face.cpp kMaxGlyphDimension. */
#define MAX_GLYPH_DIMENSION 2048

/* cfx_renderdevice.cpp kTextGammaAdjust. */
static const uint8_t kTextGammaAdjust[256] = {
    0,   2,   3,   4,   6,   7,   8,   10,  11,  12,  13,  15,  16,  17,  18,
    19,  21,  22,  23,  24,  25,  26,  27,  29,  30,  31,  32,  33,  34,  35,
    36,  38,  39,  40,  41,  42,  43,  44,  45,  46,  47,  48,  49,  51,  52,
    53,  54,  55,  56,  57,  58,  59,  60,  61,  62,  63,  64,  65,  66,  67,
    68,  69,  71,  72,  73,  74,  75,  76,  77,  78,  79,  80,  81,  82,  83,
    84,  85,  86,  87,  88,  89,  90,  91,  92,  93,  94,  95,  96,  97,  98,
    99,  100, 101, 102, 103, 104, 105, 106, 107, 108, 109, 110, 111, 112, 113,
    114, 115, 116, 117, 118, 119, 120, 121, 122, 123, 124, 125, 126, 127, 128,
    129, 129, 130, 131, 132, 133, 134, 135, 136, 137, 138, 139, 140, 141, 142,
    143, 144, 145, 146, 147, 148, 149, 150, 151, 152, 153, 154, 155, 156, 156,
    157, 158, 159, 160, 161, 162, 163, 164, 165, 166, 167, 168, 169, 170, 171,
    172, 173, 174, 174, 175, 176, 177, 178, 179, 180, 181, 182, 183, 184, 185,
    186, 187, 188, 189, 190, 190, 191, 192, 193, 194, 195, 196, 197, 198, 199,
    200, 201, 202, 203, 204, 204, 205, 206, 207, 208, 209, 210, 211, 212, 213,
    214, 215, 216, 217, 217, 218, 219, 220, 221, 222, 223, 224, 225, 226, 227,
    228, 228, 229, 230, 231, 232, 233, 234, 235, 236, 237, 238, 239, 239, 240,
    241, 242, 243, 244, 245, 246, 247, 248, 249, 250, 250, 251, 252, 253, 254,
    255};

EXPORT int32_t* pg_res(void) { return res; }

EXPORT int pg_init(void) {
  return FT_Init_FreeType(&lib);
}

typedef struct {
  FT_Face face;
  uint8_t* data;
  /* CFX_Face::IsTtOt of the PDF's own font program. pdf.js hands over its
   * converted program (CFF / Type1 wrapped in an OpenType sfnt), so the flag
   * comes from the original file type, not from this face's face_flags. */
  int tt_ot;
  /* A substitute font (CFX_Font::LoadSubstFace): `face` is a shared built-in
   * face (owned = 0) and these are its CFX_SubstFont fields. */
  int owned;
  int subst;
  int flag_mm;      /* CFX_SubstFont::flag_mm_ (IsBuiltInGenericFont) */
  int weight;       /* CFX_SubstFont::weight_ */
  int italic_angle; /* CFX_SubstFont::italic_angle_ */
} Face;

/* CFX_Face::New. `data` was malloc'ed by JS; the face owns it from here. */
EXPORT Face* pg_face_new(uint8_t* data, int len, int tt_ot) {
  Face* f = calloc(1, sizeof(Face));
  if (!f) {
    free(data);
    return 0;
  }
  f->data = data;
  f->tt_ot = tt_ot;
  f->owned = 1;
  if (FT_New_Memory_Face(lib, data, len, 0, &f->face)) {
    free(data);
    free(f);
    return 0;
  }
  if (FT_Set_Pixel_Sizes(f->face, 64, 64)) {
    FT_Done_Face(f->face);
    free(data);
    free(f);
    return 0;
  }
  return f;
}

#ifndef PG_NO_GLYPH_STORE
static void store_drop_face(const Face* f);
#endif

EXPORT void pg_face_done(Face* f) {
  if (!f) {
    return;
  }
#ifndef PG_NO_GLYPH_STORE
  store_drop_face(f);
#endif
  if (f->owned) {
    FT_Done_Face(f->face);
    free(f->data);
  }
  free(f);
}

EXPORT int pg_char_index(Face* f, uint32_t code) {
  return (int)FT_Get_Char_Index(f->face, code);
}

static int is_tt_ot(const Face* f) { return f->tt_ot; }
static int is_tricky(FT_Face rec) { return !!(rec->face_flags & FT_FACE_FLAG_TRICKY); }

/* ---- Substitute fonts ----------------------------------------------------
 * A font with no embedded program is drawn with one of PDFium's built-in
 * fonts, chosen in JS (src/core/pdfium_subst.js ports
 * CFX_FontMapper::FindSubstFace for system font info that finds nothing).
 * pdfium_tables.h is generated by build.sh (extract_tables.py) from PDFium's
 * own sources at the pinned commit:
 *   core/fxge/fontdata/chromefontdata/Foxit*.cpp  font programs
 *   core/fxge/cfx_substfont.cpp   kWeightPow, kWeightPow11, kAngleSkew
 *   core/fpdfapi/font/cpdf_fontencoding.cpp  encoding name / unicode tables
 *   core/fpdfapi/parser/fpdf_parser_decode.cpp  kPDFDocEncoding
 */
#define DEFINE_PS_TABLES
#include "pstables.h"
#include "pdfium_tables.h"

/* core/fxge/cfx_standardfont.cpp kFoxitFonts (index = CFX_StandardFont::Index)
 * then kGenericSerifFont (14) and kGenericSansFont (15). */
static const struct {
  const uint8_t* data;
  size_t size;
} kBuiltinFonts[16] = {
    {kFoxitFixedFontData, sizeof(kFoxitFixedFontData)},
    {kFoxitFixedBoldFontData, sizeof(kFoxitFixedBoldFontData)},
    {kFoxitFixedBoldItalicFontData, sizeof(kFoxitFixedBoldItalicFontData)},
    {kFoxitFixedItalicFontData, sizeof(kFoxitFixedItalicFontData)},
    {kFoxitSansFontData, sizeof(kFoxitSansFontData)},
    {kFoxitSansBoldFontData, sizeof(kFoxitSansBoldFontData)},
    {kFoxitSansBoldItalicFontData, sizeof(kFoxitSansBoldItalicFontData)},
    {kFoxitSansItalicFontData, sizeof(kFoxitSansItalicFontData)},
    {kFoxitSerifFontData, sizeof(kFoxitSerifFontData)},
    {kFoxitSerifBoldFontData, sizeof(kFoxitSerifBoldFontData)},
    {kFoxitSerifBoldItalicFontData, sizeof(kFoxitSerifBoldItalicFontData)},
    {kFoxitSerifItalicFontData, sizeof(kFoxitSerifItalicFontData)},
    {kFoxitSymbolFontData, sizeof(kFoxitSymbolFontData)},
    {kFoxitDingbatsFontData, sizeof(kFoxitDingbatsFontData)},
    {kFoxitSerifMMFontData, sizeof(kFoxitSerifMMFontData)},
    {kFoxitSansMMFontData, sizeof(kFoxitSansMMFontData)},
};

/* CFX_FontMapper::standard_faces_ / generic_serif_face_ / generic_sans_face_:
 * one shared face per built-in font (CFX_Face::New: 64x64 pixel size), so a
 * charmap selected for one PDF font is seen by the next, as in PDFium. */
static FT_Face builtin_faces[16];

/* A substitute font: CFX_Font::LoadSubstFace with CFX_SubstFont fields set by
 * CFX_FontMapper::UseInternalSubst (cfx_fontmapper.cpp L418-461). */
EXPORT Face* pg_subst_face(int index, int flag_mm, int weight,
                           int italic_angle) {
  if (index < 0 || index >= 16) {
    return 0;
  }
  if (!builtin_faces[index]) {
    FT_Face rec;
    if (FT_New_Memory_Face(lib, kBuiltinFonts[index].data,
                           (FT_Long)kBuiltinFonts[index].size, 0, &rec)) {
      return 0;
    }
    if (FT_Set_Pixel_Sizes(rec, 64, 64)) {
      FT_Done_Face(rec);
      return 0;
    }
    builtin_faces[index] = rec;
  }
  Face* f = calloc(1, sizeof(Face));
  if (!f) {
    return 0;
  }
  f->face = builtin_faces[index];
  f->tt_ot = !!(f->face->face_flags & FT_FACE_FLAG_SFNT); /* IsTtOt */
  f->subst = 1;
  f->flag_mm = flag_mm;
  f->weight = weight;
  f->italic_angle = italic_angle;
  return f;
}

/* cfx_substfont.cpp GetSkewFromAngle (L59-67) / CFX_SubstFont::GetSkew. */
static int subst_skew(const Face* f) {
  int angle = f->italic_angle;
  if (angle > 0 || angle == INT32_MIN ||
      (size_t)(-angle) >= sizeof(kAngleSkew)) {
    return -58;
  }
  return kAngleSkew[-angle];
}

/* CFX_SubstFont::GetEmboldenLevelForRender (cfx_substfont.cpp L143-164),
 * charset_ is never kShiftJIS here (simple fonts, ANSI code page). */
static int subst_embolden_level_for_render(const Face* f, int32_t xx,
                                           int32_t xy) {
  if (f->flag_mm || f->weight <= 400) {
    return 0;
  }
  size_t index = (size_t)((f->weight - 400) / 10);
  if (index >= sizeof(kWeightPow11)) {
    return -1;
  }
  int64_t level = (int64_t)kWeightPow11[index] *
                  (llabs((int64_t)xx) + llabs((int64_t)xy)) / 36655;
  return level > INT32_MAX ? 0 : (int)level;
}

/* CFX_SubstFont::GetEmboldenLevelForLoad (cfx_substfont.cpp L166-176). */
static int subst_embolden_level_for_load(const Face* f) {
  if (f->flag_mm || f->weight <= 400) {
    return 0;
  }
  size_t index = (size_t)((f->weight - 400) / 10);
  if (index >= sizeof(kWeightPow)) {
    index = sizeof(kWeightPow) - 1;
  }
  return kWeightPow[index];
}

/* CFX_Face::AdjustVariationParams (cfx_face.cpp L2126-2169). */
static void adjust_variation_params(FT_Face rec, int glyph_index,
                                    int dest_width, int weight) {
  FT_MM_Var* var;
  if (FT_Get_MM_Var(rec, &var)) {
    return; /* ScopedFXFTMMVar: not a multiple-master face */
  }
  FT_Long coords[2];
  coords[0] = weight == 0 ? var->axis[0].def / 65536 : weight;
  if (dest_width == 0) {
    coords[1] = var->axis[1].def / 65536;
  } else {
    FT_Long min_param = var->axis[1].minimum / 65536;
    FT_Long max_param = var->axis[1].maximum / 65536;
    coords[1] = min_param;
    FT_Set_MM_Design_Coordinates(rec, 2, coords);
    FT_Load_Glyph(rec, glyph_index,
                  FT_LOAD_NO_SCALE | FT_LOAD_IGNORE_GLOBAL_ADVANCE_WIDTH);
    FT_Pos min_width = rec->glyph->metrics.horiAdvance * 1000 / rec->units_per_EM;
    coords[1] = max_param;
    FT_Set_MM_Design_Coordinates(rec, 2, coords);
    FT_Load_Glyph(rec, glyph_index,
                  FT_LOAD_NO_SCALE | FT_LOAD_IGNORE_GLOBAL_ADVANCE_WIDTH);
    FT_Pos max_width = rec->glyph->metrics.horiAdvance * 1000 / rec->units_per_EM;
    if (max_width == min_width) {
      FT_Done_MM_Var(lib, var);
      return;
    }
    coords[1] = min_param + (max_param - min_param) * (dest_width - min_width) /
                                (max_width - min_width);
  }
  FT_Set_MM_Design_Coordinates(rec, 2, coords);
  FT_Done_MM_Var(lib, var);
}

/* CFX_Face::UnicodeFromAdobeName -> FXFT_unicode_from_adobe_name
 * (core/fxge/freetype/fx_freetype.cpp L130-236), & 0x7FFFFFFF. */
static uint32_t unicode_from_adobe_name(const char* glyph_name) {
  const uint32_t kVariantBit = 0x80000000;
  uint32_t r;
  if (glyph_name[0] == 'u' && glyph_name[1] == 'n' && glyph_name[2] == 'i') {
    int count;
    uint32_t value = 0;
    const char* p = glyph_name + 3;
    for (count = 4; count > 0; count--, p++) {
      unsigned int d = (unsigned char)*p - '0';
      if (d >= 10) {
        d = (unsigned char)*p - 'A';
        d = d >= 6 ? 16 : d + 10;
      }
      if (d >= 16) {
        break;
      }
      value = (value << 4) + d;
    }
    if (count == 0) {
      if (*p == '\0') {
        return value & 0x7FFFFFFF;
      }
      if (*p == '.') {
        return (value | kVariantBit) & 0x7FFFFFFF;
      }
    }
  }
  if (glyph_name[0] == 'u') {
    int count;
    uint32_t value = 0;
    const char* p = glyph_name + 1;
    for (count = 6; count > 0; count--, p++) {
      unsigned int d = (unsigned char)*p - '0';
      if (d >= 10) {
        d = (unsigned char)*p - 'A';
        d = d >= 6 ? 16 : d + 10;
      }
      if (d >= 16) {
        break;
      }
      value = (value << 4) + d;
    }
    if (count <= 2) {
      if (*p == '\0') {
        return value & 0x7FFFFFFF;
      }
      if (*p == '.') {
        return (value | kVariantBit) & 0x7FFFFFFF;
      }
    }
  }
  {
    const char* p = glyph_name;
    const char* dot = NULL;
    for (; *p; p++) {
      if (*p == '.' && p > glyph_name) {
        dot = p;
        break;
      }
    }
    if (!dot) {
      r = (uint32_t)ft_get_adobe_glyph_index(glyph_name, p);
    } else {
      r = (uint32_t)ft_get_adobe_glyph_index(glyph_name, dot) | kVariantBit;
    }
  }
  return r & 0x7FFFFFFF;
}

/* fxge::FontEncoding values used below (core/fxge/fx_fontencoding.h). */
enum { kFeNone, kFeUnicode, kFeOther };
/* core/fpdfapi/font/cpdf_fontencoding.h FontEncoding. */
enum {
  kBuiltin = 0,
  kWinAnsi = 1,
  kMacRoman = 2,
  kMacExpert = 3,
  kStandard = 4,
  kAdobeSymbol = 5,
  kZapfDingbats = 6,
  kPdfDoc = 7,
  kMsSymbol = 8,
};
#define FLAG_SYMBOLIC (1 << 2)
#define FLAG_NONSYMBOLIC (1 << 5)
#define FLAG_ALLCAP (1 << 16)

/* CharMapIdPairToFontEncoding (cfx_face.cpp L408-456), reduced to "is it
 * kUnicode": platform 0 / 2, or Windows encoding 1 / 10. */
static int charmap_is_unicode(const FT_CharMap cm) {
  return cm->platform_id == 0 || cm->platform_id == 2 ||
         (cm->platform_id == 3 &&
          (cm->encoding_id == 1 || cm->encoding_id == 10));
}

/* CPDF_Font::UseTTCharmap (cpdf_font.cpp L600-609). */
static int use_tt_charmap(FT_Face rec, int platform_id, int encoding_id) {
  for (int i = 0; i < rec->num_charmaps; i++) {
    if (rec->charmaps[i]->platform_id == platform_id &&
        rec->charmaps[i]->encoding_id == encoding_id) {
      FT_Set_Charmap(rec, rec->charmaps[i]);
      return 1;
    }
  }
  return 0;
}

/* CPDF_Font::UseTTCharmapUnicode (cpdf_font.cpp L571-598). */
static int use_tt_charmap_unicode(FT_Face rec) {
  int unicode_index = -1, mssymbol_found = 0;
  for (int i = 0; i < rec->num_charmaps; i++) {
    FT_CharMap cm = rec->charmaps[i];
    if (cm->platform_id == 3 && cm->encoding_id == 1) {
      FT_Set_Charmap(rec, cm);
      return 1;
    }
    if (cm->platform_id == 3 && cm->encoding_id == 0) {
      mssymbol_found = 1;
      continue;
    }
    if (unicode_index < 0 && charmap_is_unicode(cm)) {
      unicode_index = i;
    }
  }
  if (unicode_index >= 0 && !mssymbol_found) {
    FT_Set_Charmap(rec, rec->charmaps[unicode_index]);
    return 1;
  }
  return 0;
}

/* CFX_Face::SelectCharMap(kUnicode) (cfx_face.cpp L2007-2043). */
static int select_unicode(FT_Face rec) {
  return !FT_Select_Charmap(rec, FT_ENCODING_UNICODE);
}

/* UseType1Charmap (cpdf_type1font.cpp L53-75). */
static void use_type1_charmap(FT_Face rec) {
  if (rec->num_charmaps == 0) {
    return;
  }
  int first_unicode = charmap_is_unicode(rec->charmaps[0]);
  if (rec->num_charmaps == 1 && first_unicode) {
    return;
  }
  FT_Set_Charmap(rec, rec->charmaps[first_unicode ? 1 : 0]);
}

/* CharNameFromPredefinedCharSet (cpdf_fontencoding.cpp L1791-1824). */
static const char* predefined_char_name(int encoding, int charcode) {
  if (encoding == kPdfDoc) {
    return charcode < 24 ? NULL : kPDFDocEncodingNames[charcode - 24];
  }
  if (charcode < 32) {
    return NULL;
  }
  charcode -= 32;
  switch (encoding) {
    case kWinAnsi:
      return kAdobeWinAnsiEncodingNames[charcode];
    case kMacRoman:
      return kMacRomanEncodingNames[charcode];
    case kMacExpert:
      return kMacExpertEncodingNames[charcode];
    case kStandard:
      return kStandardEncodingNames[charcode];
    case kAdobeSymbol:
      return kAdobeSymbolEncodingNames[charcode];
    case kZapfDingbats:
      return kZapfEncodingNames[charcode];
    default:
      return NULL;
  }
}

/* UnicodesForPredefinedCharSet (cpdf_fontencoding.cpp L1768-1789). */
static const uint16_t* predefined_unicodes(int encoding) {
  switch (encoding) {
    case kWinAnsi:
      return kAdobeWinAnsiEncoding;
    case kMacRoman:
      return kMacRomanEncoding;
    case kMacExpert:
      return kMacExpertEncoding;
    case kStandard:
      return kStandardEncoding;
    case kAdobeSymbol:
      return kAdobeSymbolEncoding;
    case kZapfDingbats:
      return kZapfEncoding;
    case kPdfDoc:
      return kPDFDocEncoding;
    case kMsSymbol:
      return kMSSymbolEncoding;
    default:
      return NULL;
  }
}

/* The PDF font's encoding state (CPDF_SimpleFont). */
typedef struct {
  int base_encoding;          /* base_encoding_ */
  const char* names[256];     /* char_names_ (NULL = empty) */
  int has_names;              /* !char_names_.empty() */
  int has_to_unicode;         /* the font dictionary has /ToUnicode */
  uint32_t unicode[256];      /* encoding_ */
  uint32_t to_unicode[256];   /* CPDF_ToUnicodeMap, first char (0 = none) */
  int32_t glyph[256];         /* glyph_index_ (0xffff = none) */
} SimpleFont;

/* CPDF_Font::GetAdobeCharName (cpdf_font.cpp L512-534). */
static const char* adobe_char_name(int base_encoding, const SimpleFont* s,
                                   int charcode) {
  if (s->has_names && s->names[charcode]) {
    return s->names[charcode];
  }
  if (base_encoding == kBuiltin) {
    return NULL;
  }
  return predefined_char_name(base_encoding, charcode);
}

/* CPDF_SimpleFont::UnicodeFromCharCode (cpdf_simplefont.cpp L123-133). */
static uint32_t unicode_from_char_code(const SimpleFont* s, int charcode) {
  return s->to_unicode[charcode] ? s->to_unicode[charcode]
                                 : s->unicode[charcode];
}

/* GetGlyphIndexForMSSymbol (cpdf_truetypefont.cpp L23-33). */
static int glyph_index_for_ms_symbol(FT_Face rec, int charcode) {
  static const uint8_t kPrefix[4] = {0x00, 0xf0, 0xf1, 0xf2};
  for (int i = 0; i < 4; i++) {
    uint16_t val = (uint16_t)FT_Get_Char_Index(rec, kPrefix[i] * 256 + charcode);
    if (val) {
      return val;
    }
  }
  return 0;
}

/* PDF_FindCode (cpdf_fontencoding.cpp L1649-1658). */
static uint32_t pdf_find_code(const uint16_t* codes, uint32_t unicode) {
  if (!unicode) {
    return 0;
  }
  for (uint32_t i = 0; i < 256; i++) {
    if (codes[i] == unicode) {
      return i;
    }
  }
  return 0;
}

static int has_any_glyph_index(const SimpleFont* s) {
  for (int c = 0; c < 256; c++) {
    if (s->glyph[c]) {
      return 1;
    }
  }
  return 0;
}

/* CPDF_Type1Font::LoadGlyphMap (cpdf_type1font.cpp L134-330), non-Apple,
 * font without a program. The `font_.IsTTFont()` branch (L155-208) needs a
 * TrueType face; PDFium's built-in fonts are Type 1, so it is never taken. */
static int type1_glyph_map(FT_Face rec, int flags, SimpleFont* s) {
  if (rec->face_flags & FT_FACE_FLAG_SFNT) {
    return -21; /* not reachable with the built-in fonts */
  }
  use_type1_charmap(rec);
  if (flags & FLAG_SYMBOLIC) {
    for (int c = 0; c < 256; c++) {
      const char* name = adobe_char_name(s->base_encoding, s, c);
      if (name) {
        s->unicode[c] = unicode_from_adobe_name(name);
        s->glyph[c] = (uint16_t)FT_Get_Name_Index(rec, name);
      } else {
        s->glyph[c] = (uint16_t)FT_Get_Char_Index(rec, c);
        if (s->glyph[c]) {
          char glyph_name[256];
          s->unicode[c] = 0;
          if (!FT_Get_Glyph_Name(rec, s->glyph[c], glyph_name,
                                 sizeof(glyph_name)) &&
              glyph_name[0]) {
            s->unicode[c] = unicode_from_adobe_name(glyph_name);
          }
        }
      }
    }
    return 0;
  }
  int unicode = select_unicode(rec);
  for (int c = 0; c < 256; c++) {
    const char* name = adobe_char_name(s->base_encoding, s, c);
    if (!name) {
      continue;
    }
    s->unicode[c] = unicode_from_adobe_name(name);
    s->glyph[c] = (uint16_t)FT_Get_Name_Index(rec, name);
    if (s->glyph[c] != 0) {
      continue;
    }
    if (strcmp(name, ".notdef") != 0 && strcmp(name, "space") != 0) {
      s->glyph[c] = (uint16_t)FT_Get_Char_Index(
          rec, unicode ? s->unicode[c] : (uint32_t)c);
    } else {
      s->unicode[c] = 0x20;
      s->glyph[c] = 0xffff;
    }
  }
  return 0;
}

/* CPDF_TrueTypeFont::LoadGlyphMap (cpdf_truetypefont.cpp L53-171), font
 * without a program (DetermineEncoding returns base_encoding_, L205-207). */
static int truetype_glyph_map(FT_Face rec, int flags, SimpleFont* s) {
  const int base_encoding = s->base_encoding;
  if (((base_encoding == kWinAnsi || base_encoding == kMacRoman) &&
       !s->has_names) ||
      (flags & FLAG_NONSYMBOLIC)) {
    if ((rec->face_flags & FT_FACE_FLAG_GLYPH_NAMES) &&
        rec->num_charmaps == 0) {
      return -22; /* SetGlyphIndicesFromFirstChar: needs FirstChar */
    }
    /* DetermineCharmapType (L182-203). */
    enum { kMSUnicode, kMSSymbol, kMacRomanCm, kOther } charmap_type;
    if (use_tt_charmap_unicode(rec)) {
      charmap_type = kMSUnicode;
    } else if (flags & FLAG_NONSYMBOLIC) {
      charmap_type = use_tt_charmap(rec, 1, 0)   ? kMacRomanCm
                     : use_tt_charmap(rec, 3, 0) ? kMSSymbol
                                                 : kOther;
    } else {
      charmap_type = use_tt_charmap(rec, 3, 0)   ? kMSSymbol
                     : use_tt_charmap(rec, 1, 0) ? kMacRomanCm
                                                 : kOther;
    }
    for (int c = 0; c < 256; c++) {
      const char* name = adobe_char_name(base_encoding, s, c);
      if (!name) {
        s->glyph[c] = 0xffff; /* font_file_ ? ... : -1 */
        continue;
      }
      s->unicode[c] = unicode_from_adobe_name(name);
      if (charmap_type == kMSSymbol) {
        s->glyph[c] = glyph_index_for_ms_symbol(rec, c);
      } else if (s->unicode[c]) {
        if (charmap_type == kMSUnicode) {
          s->glyph[c] = (uint16_t)FT_Get_Char_Index(rec, s->unicode[c]);
        } else if (charmap_type == kMacRomanCm) {
          uint32_t maccode = pdf_find_code(kMacRomanEncoding, s->unicode[c]);
          s->glyph[c] = (uint16_t)(maccode ? FT_Get_Char_Index(rec, maccode)
                                           : FT_Get_Name_Index(rec, name));
        }
      }
      if (s->glyph[c] != 0 && s->glyph[c] != 0xffff) {
        continue;
      }
      if (strcmp(name, ".notdef") == 0) {
        s->glyph[c] = (uint16_t)FT_Get_Char_Index(rec, 32);
        continue;
      }
      s->glyph[c] = (uint16_t)FT_Get_Name_Index(rec, name);
      if (s->glyph[c] != 0 || !s->has_to_unicode) {
        continue;
      }
      uint32_t u = unicode_from_char_code(s, c);
      if (u) {
        s->glyph[c] = (uint16_t)FT_Get_Char_Index(rec, u);
        s->unicode[c] = u;
      }
    }
    return 0;
  }
  if (use_tt_charmap(rec, 3, 0)) {
    for (int c = 0; c < 256; c++) {
      s->glyph[c] = glyph_index_for_ms_symbol(rec, c);
    }
    if (has_any_glyph_index(s)) {
      if (base_encoding != kBuiltin) {
        for (int c = 0; c < 256; c++) {
          const char* name = adobe_char_name(base_encoding, s, c);
          if (name) {
            s->unicode[c] = unicode_from_adobe_name(name);
          }
        }
      } else if (use_tt_charmap(rec, 1, 0)) {
        for (int c = 0; c < 256; c++) {
          s->unicode[c] = kMacRomanEncoding[c];
        }
      }
      return 0;
    }
  }
  if (use_tt_charmap(rec, 1, 0)) {
    for (int c = 0; c < 256; c++) {
      s->glyph[c] = (uint16_t)FT_Get_Char_Index(rec, c);
      s->unicode[c] = kMacRomanEncoding[c];
    }
    if (has_any_glyph_index(s)) {
      return 0;
    }
  }
  if (select_unicode(rec)) {
    const uint16_t* unicodes = predefined_unicodes(base_encoding);
    for (int c = 0; c < 256; c++) {
      const char* name = adobe_char_name(kBuiltin, s, c);
      if (name) {
        s->unicode[c] = unicode_from_adobe_name(name);
      } else if (unicodes) {
        s->unicode[c] = unicodes[c];
      }
      s->glyph[c] = (uint16_t)FT_Get_Char_Index(rec, s->unicode[c]);
    }
    if (has_any_glyph_index(s)) {
      return 0;
    }
  }
  for (int c = 0; c < 256; c++) {
    s->glyph[c] = c;
  }
  return 0;
}

static SimpleFont simple_font;

/* The glyph of every character code of a font without a program, as
 * CPDF_Font::GetCharPosList picks it (cpdf_font.cpp L392-445):
 *   out[c]       glyph index in `f` (-1 = none, PDFium skips the glyph);
 *   out[256 + c] 1 when the glyph comes from the fallback font, which is
 *                CPDF_Font::FallbackFontFromCharcode's LoadSubstFace("Arial")
 *                = the built-in Helvetica (`fallback`);
 *   out[512 + c] glyph_index_ itself (0xffff = none), for LoadCharMetrics.
 * `names`: 256 NUL-terminated glyph names (Differences, "" = none);
 * `to_unicode`: 256 code points (0 = none). bits of `info`: 1 = char_names_
 * is not empty, 2 = the font dictionary has a ToUnicode key (KeyExist),
 * 4 = TrueType, 8 = ToUnicode is a stream (GetCharPosList has_to_unicode). */
EXPORT int pg_glyph_map(Face* f, Face* fallback, int flags, int base_encoding,
                        int info, const char* names, const uint32_t* to_unicode,
                        int32_t* out) {
  SimpleFont* s = &simple_font;
  memset(s, 0, sizeof(*s));
  s->base_encoding = base_encoding;
  s->has_names = info & 1;
  s->has_to_unicode = !!(info & 2);
  for (int c = 0; c < 256; c++) {
    s->names[c] = *names ? names : NULL;
    names += strlen(names) + 1;
    s->to_unicode[c] = to_unicode[c];
    s->glyph[c] = 0xffff;
  }
  FT_Face rec = f->face;
  int r = (info & 4) ? truetype_glyph_map(rec, flags, s)
                     : type1_glyph_map(rec, flags, s);
  if (r < 0) {
    return r;
  }
  /* CPDF_FaceBasedSimpleFont::LoadCommon (L152-176): all-caps fonts show
   * lower-case codes with the upper-case glyphs. */
  if (flags & FLAG_ALLCAP) {
    static const uint8_t kLowercases[3][2] = {
        {'a', 'z'}, {0xe0, 0xf6}, {0xf8, 0xfd}};
    for (int k = 0; k < 3; k++) {
      for (int i = kLowercases[k][0]; i <= kLowercases[k][1]; i++) {
        s->glyph[i] = s->glyph[i - 32];
      }
    }
  }
  for (int c = 0; c < 256; c++) {
    out[512 + c] = s->glyph[c];
    /* CPDF_FaceBasedSimpleFont::GlyphFromCharCode: 0xffff -> -1. */
    int glyph = s->glyph[c] == 0xffff ? -1 : s->glyph[c];
    /* CPDF_Font::ShouldUseFont (L368-390): for a TrueType font without a
     * program, glyph 0 is invalid unless there is a ToUnicode entry. */
    int use_font = glyph != -1 &&
                   (!(info & 4) || glyph != 0 || (info & 8));
    if (use_font) {
      out[c] = glyph;
      out[256 + c] = 0;
      continue;
    }
    /* CPDF_Font::FallbackGlyphFromCharcode (L549-562). */
    uint32_t u = unicode_from_char_code(s, c);
    if (!u) {
      u = c;
    }
    int g = (int)FT_Get_Char_Index(fallback->face, u);
    out[c] = g == 0 ? -1 : g;
    out[256 + c] = 1;
  }
  return 0;
}

/* CPDF_FaceBasedSimpleFont::LoadCharMetrics width part (L64-78):
 * CFX_Face::LoadGlyph(scale = false) then GetGlyphTTWidth. */
EXPORT int pg_glyph_width(Face* f, int glyph_index) {
  FT_Face rec = f->face;
  if (f->flag_mm) {
    /* PDFium reads char widths while parsing the page
     * (CPDF_TextObject::CalcPositionData), before its first glyph render
     * moves the shared generic face's design coordinates
     * (CFX_Face::AdjustVariationParams); a freshly loaded face is at the
     * axis defaults. Reset them so the width does not depend on what was
     * rendered last (or on glyph store hits). */
    FT_MM_Var* var;
    if (!FT_Get_MM_Var(rec, &var)) {
      if (var->num_axis >= 2) {
        FT_Long coords[2] = {var->axis[0].def / 65536,
                             var->axis[1].def / 65536};
        FT_Set_MM_Design_Coordinates(rec, 2, coords);
      }
      FT_Done_MM_Var(lib, var);
    }
  }
  if (FT_Load_Glyph(rec, glyph_index,
                    FT_LOAD_IGNORE_GLOBAL_ADVANCE_WIDTH | FT_LOAD_NO_SCALE)) {
    return 0;
  }
  int upem = rec->units_per_EM;
  if (!upem) {
    return (int)rec->glyph->metrics.horiAdvance;
  }
  return (int)((rec->glyph->metrics.horiAdvance * 1000.0 + upem / 2) / upem);
}

/* CPDF_CIDFont::GlyphFromCharCode (cpdf_cidfont.cpp L657-765) for a CID
 * font without a program, after its `unicode` is known (worked out in JS by
 * src/core/pdfium_subst.js makePdfiumCidUnicodes; 0 = none). Returns the
 * glyph index in `f`, -1 = none, or -3 when the face has no Unicode charmap
 * (the charmap loop at L748-760 is not ported: every built-in face has one). */
EXPORT int pg_cid_glyph(Face* f, uint32_t unicode, uint32_t charcode,
                        int courier_std) {
  FT_Face rec = f->face;
  if (unicode == 0) {
    if (!courier_std) {
      return charcode ? (int)charcode : -1;
    }
    /* adobe_courier_std_ (L692-735). */
    charcode += 31;
    int ms_unicode = use_tt_charmap_unicode(rec);
    int mac_roman = !ms_unicode && use_tt_charmap(rec, 1, 0);
    int base_encoding = ms_unicode ? kWinAnsi : mac_roman ? kMacRoman
                                                          : kStandard;
    /* GetAdobeCharName with no char names (cpdf_font.cpp L512-534). */
    const char* name =
        charcode < 256 ? predefined_char_name(base_encoding, (int)charcode)
                       : NULL;
    if (!name) {
      return charcode ? (int)charcode : -1;
    }
    uint16_t name_unicode = (uint16_t)unicode_from_adobe_name(name);
    if (!name_unicode) {
      return charcode ? (int)charcode : -1;
    }
    if (base_encoding == kStandard) {
      return (int)FT_Get_Char_Index(rec, name_unicode);
    }
    int index;
    if (base_encoding == kWinAnsi) {
      index = (int)FT_Get_Char_Index(rec, name_unicode);
    } else {
      /* CharCodeFromUnicodeForEncoding(kAppleRoman) = the MacRoman code. */
      uint32_t maccode = pdf_find_code(kMacRomanEncoding, name_unicode);
      index = maccode ? (int)FT_Get_Char_Index(rec, maccode)
                      : (int)FT_Get_Name_Index(rec, name);
    }
    if (index == 0 || index == 0xffff) {
      return charcode ? (int)charcode : -1;
    }
    return index;
  }
  if (!select_unicode(rec) && rec->num_charmaps) {
    return -3;
  }
  if (rec->num_charmaps) {
    /* GetGlyphIndex (L620-642): the built-in faces have no GSUB table, so
     * vertical writing changes nothing. */
    int index = (int)FT_Get_Char_Index(rec, unicode);
    return index != 0 ? index : -1;
  }
  return (int)unicode;
}

/* ---- One DrawNormalText call (= one pdf.js showText) ---------------------
 * Glyph bitmaps are rendered into `arena` as they are added; pg_run_finish
 * composites them like DrawNormalText into one ARGB bitmap. */
typedef struct {
  int ox, oy;        /* TextGlyphPos::origin_ */
  int left, top;     /* CFX_GlyphBitmap top_left_origin */
  int width, rows;   /* LCD bitmap: width = 3 * ncols */
  int pitch;
  int x_subpixel;
  size_t offset;     /* into arena */
  const uint8_t* ext; /* bitmap held by the glyph store, else NULL */
  uint8_t r, g, b, a; /* fill colour of the DrawNormalText call */
} Glyph;

static Glyph* glyphs;
static int nglyphs;
static size_t glyph_cap;
static uint8_t* arena;
static size_t arena_len, arena_cap;
static uint8_t* out;
static size_t out_cap;

/* Glyphs of consecutive DrawNormalText calls (pdf.js showText operators with
 * no other drawing in between) are composited together; each keeps its own
 * fill colour. */
static uint8_t cur_r, cur_g, cur_b, cur_a = 255;

/* Pending glyph bitmaps above this size: pg_run_add asks for a flush. */
#define ARENA_FLUSH_BYTES (8u << 20)

EXPORT void pg_run_begin(void) {
  nglyphs = 0;
  arena_len = 0;
}

EXPORT void pg_set_color(int r, int g, int b, int a) {
  cur_r = (uint8_t)r;
  cur_g = (uint8_t)g;
  cur_b = (uint8_t)b;
  cur_a = (uint8_t)a;
}

static void set_glyph_color(Glyph* g) {
  g->r = cur_r;
  g->g = cur_g;
  g->b = cur_b;
  g->a = cur_a;
}

static int reserve(void** buf, size_t* cap, size_t need) {
  if (need <= *cap) {
    return 1;
  }
  size_t n = *cap ? *cap : 4096;
  while (n < need) {
    n *= 2;
  }
  void* p = realloc(*buf, n);
  if (!p) {
    return 0;
  }
  *buf = p;
  *cap = n;
  return 1;
}

/* CFX_Face::RenderGlyph (FreeType branch) for one glyph, LCD mode, then the
 * DrawNormalText origin rules. (a, b, c, d) = PDFium's char2device matrix:
 * x' = a x + c y, y' = b x + d y, glyph space y up, device y up.
 * Returns 0 when drawn (or empty), < 0 on a FreeType error. */
#ifndef PG_NO_GLYPH_STORE
/* The glyph bitmap store, PDFium's CFX_GlyphCache (core/fxge/cfx_glyphcache.cpp
 * at 5eeb6e4b): CFX_GlyphCache::LoadGlyphBitmap (L144-197) looks a bitmap up
 * by face (one cache per CFX_Face), UniqueKeyGen (L63-98: the char2device
 * matrix a, b, c, d each saturated_cast<int>(x * 10000), dest_width,
 * anti-alias mode, and for a substitute font its weight, italic angle and
 * vertical flag) and the glyph index (LookUpGlyphBitmap L213-240, which also
 * keeps a failed render as nullptr). Here a substitute's weight and angle are
 * fields of its own Face, so the Face pointer covers them; the anti-alias mode
 * is always LCD; vertical is not used. The bitmap does not depend on the
 * glyph's position (DrawNormalText places it), so a hit is drawn at the new
 * origin. Unlike PDFium's per-face cache, which lives as long as the font,
 * this store is emptied at the end of every page render (pg_store_clear,
 * called by PdfiumGlyphRasterizer.endPage) so memory stays bounded. */
typedef struct StoreEntry {
  const Face* face;
  int gid, ia, ib, ic, id, dw;
  int error; /* render_glyph's error: PDFium keeps the nullptr bitmap */
  int left, top, width, rows, pitch;
  uint8_t* bits; /* NULL: nothing to draw */
  struct StoreEntry* next;
} StoreEntry;
#define STORE_BUCKETS 4096
static StoreEntry* store[STORE_BUCKETS];
static size_t store_bytes;
/* pdfium::saturated_cast<int>(float): truncation, NaN -> 0, clamped. */
static int saturated_int(float v) {
  if (!(v == v)) {
    return 0;
  }
  if (v >= 2147483647.0f) {
    return INT32_MAX;
  }
  if (v <= -2147483648.0f) {
    return INT32_MIN;
  }
  return (int)v;
}
static unsigned store_hash(const Face* f, int gid, int ia, int ib, int ic,
                           int id) {
  unsigned h = (unsigned)(uintptr_t)f * 2654435761u;
  h ^= (unsigned)gid * 40503u;
  h = h * 31 + (unsigned)ia;
  h = h * 31 + (unsigned)ib;
  h = h * 31 + (unsigned)ic;
  h = h * 31 + (unsigned)id;
  return h & (STORE_BUCKETS - 1);
}
static void store_free_entry(StoreEntry* e) {
  if (e->bits) {
    store_bytes -= (size_t)e->pitch * e->rows;
    free(e->bits);
  }
  store_bytes -= sizeof(StoreEntry);
  free(e);
}
static void store_drop_face(const Face* f) {
  for (int i = 0; i < STORE_BUCKETS; i++) {
    StoreEntry** pp = &store[i];
    while (*pp) {
      StoreEntry* e = *pp;
      if (e->face == f) {
        *pp = e->next;
        store_free_entry(e);
      } else {
        pp = &e->next;
      }
    }
  }
}
#endif

/* Empties the glyph store (end of a page render). Pending glyphs of a run
 * may point into it: call it only after pg_run_finish. */
EXPORT void pg_store_clear(void) {
#ifndef PG_NO_GLYPH_STORE
  for (int i = 0; i < STORE_BUCKETS; i++) {
    StoreEntry* e = store[i];
    while (e) {
      StoreEntry* next = e->next;
      store_free_entry(e);
      e = next;
    }
    store[i] = NULL;
  }
#endif
}

/* Bytes held by the glyph store (measurements). */
EXPORT int pg_store_bytes(void) {
#ifndef PG_NO_GLYPH_STORE
  return (int)store_bytes;
#else
  return 0;
#endif
}

static int render_glyph(Face* f, int glyph_index, float a, float b, float c,
                        float d, float device_x, float device_y,
                        int dest_width);

/* `dest_width` = TextCharPos::font_char_width_ (the PDF width of a character
 * of a font without a program, else 0): the width axis of PDFium's generic
 * multiple-master substitutes. */
EXPORT int pg_run_add(Face* f, int glyph_index, float a, float b, float c,
                      float d, float device_x, float device_y,
                      int dest_width) {
#ifndef PG_NO_GLYPH_STORE
  int ia = saturated_int(a * 10000), ib = saturated_int(b * 10000),
      ic = saturated_int(c * 10000), id = saturated_int(d * 10000);
  unsigned h = store_hash(f, glyph_index, ia, ib, ic, id);
  StoreEntry* e = store[h];
  while (e && !(e->face == f && e->gid == glyph_index && e->ia == ia &&
                e->ib == ib && e->ic == ic && e->id == id &&
                e->dw == dest_width)) {
    e = e->next;
  }
  if (!e) {
    int before = nglyphs;
    int r = render_glyph(f, glyph_index, a, b, c, d, device_x, device_y,
                         dest_width);
    if (r == -5) {
      return r; /* out of memory: not a property of the glyph */
    }
    int flush = r < 0 ? r : arena_len > ARENA_FLUSH_BYTES;
    e = calloc(1, sizeof(StoreEntry));
    if (!e) {
      return flush; /* not stored; the glyph is drawn all the same */
    }
    store_bytes += sizeof(StoreEntry);
    e->error = r < 0 ? r : 0;
    e->face = f;
    e->gid = glyph_index;
    e->ia = ia;
    e->ib = ib;
    e->ic = ic;
    e->id = id;
    e->dw = dest_width;
    if (nglyphs > before) {
      Glyph* g = &glyphs[nglyphs - 1];
      size_t n = (size_t)g->pitch * g->rows;
      e->bits = malloc(n);
      if (!e->bits) {
        store_bytes -= sizeof(StoreEntry);
        free(e);
        return flush;
      }
      store_bytes += n;
      memcpy(e->bits, arena + g->offset, n);
      e->left = g->left;
      e->top = g->top;
      e->width = g->width;
      e->rows = g->rows;
      e->pitch = g->pitch;
    }
    e->next = store[h];
    store[h] = e;
    return flush;
  }
  if (e->error) {
    return e->error;
  }
  if (!e->bits) {
    return 0;
  }
  if (!reserve((void**)&glyphs, &glyph_cap,
               (size_t)(nglyphs + 1) * sizeof(Glyph))) {
    return -5;
  }
  Glyph* g = &glyphs[nglyphs++];
  g->ox = (int)floorf(device_x);
  g->oy = (int)lroundf(device_y);
  g->x_subpixel = (int)(device_x * 3) % 3;
  g->left = e->left;
  g->top = e->top;
  g->width = e->width;
  g->rows = e->rows;
  g->pitch = e->pitch;
  g->offset = 0;
  g->ext = e->bits;
  set_glyph_color(g);
  return 0;
#else
  int r = render_glyph(f, glyph_index, a, b, c, d, device_x, device_y,
                       dest_width);
  return r < 0 ? r : arena_len > ARENA_FLUSH_BYTES;
#endif
}

static int render_glyph(Face* f, int glyph_index, float a, float b, float c,
                        float d, float device_x, float device_y,
                        int dest_width) {
  FT_Face rec = f->face;
  /* ComputeFTMatrix: validate every component against int32 range. */
  const float k = 65536.0f / 64.0f;
  float m[4] = {a * k, c * k, b * k, d * k};
  for (int i = 0; i < 4; i++) {
    if (!(m[i] > -2147483648.0f && m[i] < 2147483647.0f)) {
      return -10;
    }
  }
  FT_Matrix ft_matrix = {(FT_Fixed)(int32_t)m[0], (FT_Fixed)(int32_t)m[1],
                         (FT_Fixed)(int32_t)m[2], (FT_Fixed)(int32_t)m[3]};
  int embolden_level = 0;
  if (f->subst) {
    /* ComputeFTMatrix: synthetic italic (horizontal writing). */
    int skew = subst_skew(f);
    if (skew) {
      int64_t xy = (int64_t)ft_matrix.xy - (int64_t)ft_matrix.xx * skew / 100;
      if (xy < INT32_MIN || xy > INT32_MAX) {
        return -10;
      }
      ft_matrix.xy = (FT_Fixed)xy;
    }
    /* CFX_Face::RenderGlyph (cfx_face.cpp L1290-1301). */
    if (f->flag_mm) {
      adjust_variation_params(rec, glyph_index, dest_width, f->weight);
    }
    embolden_level = subst_embolden_level_for_render(f, (int32_t)ft_matrix.xx,
                                                     (int32_t)ft_matrix.xy);
    if (embolden_level < 0) {
      return -11;
    }
  }
  rec->glyph->format = FT_GLYPH_FORMAT_OUTLINE;
  FT_Set_Transform(rec, &ft_matrix, NULL); /* ScopedFaceTransform */
  int ret = 0;
  int load_flags = FT_LOAD_NO_BITMAP | FT_LOAD_PEDANTIC;
  if (!is_tt_ot(f)) {
    load_flags |= FT_LOAD_NO_HINTING;
  }
  int error = FT_Load_Glyph(rec, glyph_index, load_flags);
  if (error) {
    if (load_flags & FT_LOAD_NO_HINTING) {
      ret = -1;
      goto done;
    }
    load_flags |= FT_LOAD_NO_HINTING;
    load_flags &= ~FT_LOAD_PEDANTIC;
    if (FT_Load_Glyph(rec, glyph_index, load_flags)) {
      ret = -2;
      goto done;
    }
  }
  if (embolden_level > 0) {
    FT_Outline_Embolden(&rec->glyph->outline, embolden_level);
  }
  FT_Library_SetLcdFilter(lib, FT_LCD_FILTER_DEFAULT);
  if (FT_Render_Glyph(rec->glyph, FT_RENDER_MODE_LCD)) {
    ret = -3;
    goto done;
  }
  {
    const FT_Bitmap* bm = &rec->glyph->bitmap;
    if (bm->width > MAX_GLYPH_DIMENSION || bm->rows > MAX_GLYPH_DIMENSION) {
      ret = -4;
      goto done;
    }
    if (bm->width < 3 || bm->rows == 0) {
      goto done; /* nothing to draw */
    }
    int pitch = abs(bm->pitch);
    size_t n = (size_t)pitch * bm->rows;
    if (!reserve((void**)&arena, &arena_cap, arena_len + n) ||
        !reserve((void**)&glyphs, &glyph_cap,
                 (size_t)(nglyphs + 1) * sizeof(Glyph))) {
      ret = -5;
      goto done;
    }
    /* PopulateFromSpan: rows copied top-down. */
    for (unsigned r = 0; r < bm->rows; r++) {
      const uint8_t* src = bm->pitch >= 0
                               ? bm->buffer + (size_t)r * bm->pitch
                               : bm->buffer + (size_t)(bm->rows - 1 - r) * pitch;
      memcpy(arena + arena_len + (size_t)r * pitch, src, pitch);
    }
    Glyph* g = &glyphs[nglyphs++];
    /* DrawNormalText: LCD -> origin x = floor, y = round. */
    g->ox = (int)floorf(device_x);
    g->oy = (int)lroundf(device_y);
    g->x_subpixel = (int)(device_x * 3) % 3;
    g->left = rec->glyph->bitmap_left;
    g->top = rec->glyph->bitmap_top;
    g->width = bm->width;
    g->rows = bm->rows;
    g->pitch = pitch;
    g->offset = arena_len;
    g->ext = NULL;
    set_glyph_color(g);
    arena_len += n;
  }
done: {
    FT_Matrix id = {0x10000L, 0, 0, 0x10000L};
    FT_Set_Transform(rec, &id, NULL);
  }
  return ret;
}

static int average_rgb(const uint8_t* s) { return (s[0] + s[1] + s[2]) / 3; }

/* core/fxge/dib/fx_dib.h AlphaMerge (L225-227) */
static int alpha_merge(int back, int src, int alpha) {
  return (back * (255 - alpha) + src * alpha) / 255;
}

/* NormalizeArgb / ApplyDestAlpha / CalculateDestAlpha / ApplyAlpha, on RGBA
 * (ImageData order) instead of PDFium's BGRA. */
static void normalize_argb(uint8_t* dest, const Glyph* gl, int src_alpha) {
  int back_alpha = dest[3];
  if (back_alpha == 0) {
    dest[0] = gl->r;
    dest[1] = gl->g;
    dest[2] = gl->b;
    dest[3] = (uint8_t)src_alpha;
  } else if (src_alpha != 0) {
    int dest_alpha = back_alpha + src_alpha - back_alpha * src_alpha / 255;
    int alpha = src_alpha * 255 / dest_alpha;
    dest[0] = (uint8_t)alpha_merge(dest[0], gl->r, alpha);
    dest[1] = (uint8_t)alpha_merge(dest[1], gl->g, alpha);
    dest[2] = (uint8_t)alpha_merge(dest[2], gl->b, alpha);
    dest[3] = (uint8_t)dest_alpha;
  }
}

/* DrawNormalText from GetGlyphsBBox on, LCD + normalize, ARGB bitmap,
 * per-glyph fill colour. clip_w/clip_h = device size (clip_box_).
 * Returns the RGBA pixels (non-premultiplied, ImageData order); res[0..3] =
 * left, top, width, height of the bitmap in device pixels. */
EXPORT uint8_t* pg_run_finish(int clip_w, int clip_h) {
  res[0] = res[1] = res[2] = res[3] = 0;
  /* The batch ends here, drawn or not; its bitmaps stay readable until the
   * next pg_run_add. */
  const int count = nglyphs;
  nglyphs = 0;
  arena_len = 0;
  if (!count) {
    return 0;
  }
  /* GetGlyphsBBox (LCD: bitmap width / 3). */
  int l = 0x7fffffff, t = 0x7fffffff, rr = -0x7fffffff, bb = -0x7fffffff;
  for (int i = 0; i < count; i++) {
    Glyph* gl = &glyphs[i];
    int x0 = gl->ox + gl->left, y0 = gl->oy - gl->top;
    int x1 = x0 + gl->width / 3, y1 = y0 + gl->rows;
    if (x0 < l) l = x0;
    if (y0 < t) t = y0;
    if (x1 > rr) rr = x1;
    if (y1 > bb) bb = y1;
  }
  /* bmp_rect.Intersect(clip_box_) */
  if (l < 0) l = 0;
  if (t < 0) t = 0;
  if (rr > clip_w) rr = clip_w;
  if (bb > clip_h) bb = clip_h;
  if (rr <= l || bb <= t) {
    return 0;
  }
  int w = rr - l, h = bb - t;
  size_t n = (size_t)w * h * 4;
  if (!reserve((void**)&out, &out_cap, n)) {
    res[0] = -1;
    return 0;
  }
  memset(out, 0, n);
  for (int i = 0; i < count; i++) {
    Glyph* gl = &glyphs[i];
    /* TextGlyphPos::GetOrigin({pixel_left, pixel_top}) */
    int px = gl->ox + gl->left - l, py = gl->oy - gl->top - t;
    int ncols = gl->width / 3;
    int start_col = px > 0 ? px : 0;
    int end_col = px + ncols < w ? px + ncols : w;
    if (start_col >= end_col) {
      continue;
    }
    /* DrawNormalTextHelper, normalize = true, has_alpha = true. */
    for (int row = 0; row < gl->rows; row++) {
      int dest_row = row + py;
      if (dest_row < 0 || dest_row >= h) {
        continue;
      }
      const uint8_t* src_scan = (gl->ext ? gl->ext : arena + gl->offset) +
                                (size_t)row * gl->pitch + (start_col - px) * 3;
      uint8_t* dest = out + ((size_t)dest_row * w + start_col) * 4;
      int xs = gl->x_subpixel;
      for (int col = start_col; col < end_col; col++, src_scan += 3, dest += 4) {
        int src_value;
        if (xs == 0) {
          src_value = average_rgb(src_scan);
        } else if (xs == 1) {
          src_value = col == start_col
                          ? (start_col > px ? average_rgb(src_scan - 1)
                                            : (src_scan[0] + src_scan[1]) / 3)
                          : average_rgb(src_scan - 1);
        } else {
          src_value = col == start_col
                          ? (start_col > px ? average_rgb(src_scan - 2)
                                            : src_scan[0] / 3)
                          : average_rgb(src_scan - 2);
        }
        /* CalcAlpha(TextGammaAdjust(src_value), bgra.alpha) */
        int src_alpha = kTextGammaAdjust[src_value] * gl->a / 255;
        normalize_argb(dest, gl, src_alpha);
      }
    }
  }
  res[0] = l;
  res[1] = t;
  res[2] = w;
  res[3] = h;
  return out;
}

/* ---- CFX_Face::LoadGlyphPath --------------------------------------------
 * Path in em units (glyph space, y up) as float triples (type, x, y):
 * type 0 = move, 1 = line, 2 = bezier point (three in a row), 3 = close.
 * Returns the number of triples, 0 for an empty path, < 0 on error. */
static float* path_buf;
static size_t path_cap;
static int path_len;
static int path_oom;
static FT_Pos cur_x, cur_y;
static const float kCoordUnit = 64 * 64.0f;

static int path_push(float type, float x, float y) {
  if (!reserve((void**)&path_buf, &path_cap,
               (size_t)(path_len + 1) * 3 * sizeof(float))) {
    path_oom = 1;
    return 0;
  }
  float* p = path_buf + (size_t)path_len * 3;
  p[0] = type;
  p[1] = x;
  p[2] = y;
  path_len++;
  return 1;
}

/* CFX_Path::ClosePath: marks the last point as closing a figure. */
static void path_close(void) {
  if (path_len && path_buf[(size_t)(path_len - 1) * 3] != 3) {
    path_push(3, 0, 0);
  }
}

/* Outline_CheckEmptyContour */
static void check_empty_contour(void) {
  int size = path_len;
  float* p = path_buf;
#define PT(i, k) p[(size_t)(i) * 3 + (k)]
  if (size >= 2 && PT(size - 2, 0) == 0 && PT(size - 1, 0) != 3 &&
      PT(size - 2, 1) == PT(size - 1, 1) && PT(size - 2, 2) == PT(size - 1, 2)) {
    size -= 2;
  }
  if (size >= 4 && PT(size - 4, 0) == 0 && PT(size - 3, 0) == 2 &&
      PT(size - 3, 1) == PT(size - 4, 1) && PT(size - 3, 2) == PT(size - 4, 2) &&
      PT(size - 2, 1) == PT(size - 4, 1) && PT(size - 2, 2) == PT(size - 4, 2) &&
      PT(size - 1, 1) == PT(size - 4, 1) && PT(size - 1, 2) == PT(size - 4, 2)) {
    size -= 4;
  }
#undef PT
  path_len = size;
}

static int outline_move_to(const FT_Vector* to, void* user) {
  (void)user;
  check_empty_contour();
  path_close();
  path_push(0, to->x / kCoordUnit, to->y / kCoordUnit);
  cur_x = to->x;
  cur_y = to->y;
  return 0;
}

static int outline_line_to(const FT_Vector* to, void* user) {
  (void)user;
  path_push(1, to->x / kCoordUnit, to->y / kCoordUnit);
  cur_x = to->x;
  cur_y = to->y;
  return 0;
}

static int outline_conic_to(const FT_Vector* control, const FT_Vector* to,
                            void* user) {
  (void)user;
  path_push(2, (cur_x + (control->x - cur_x) * 2 / 3) / kCoordUnit,
            (cur_y + (control->y - cur_y) * 2 / 3) / kCoordUnit);
  path_push(2, (control->x + (to->x - control->x) / 3) / kCoordUnit,
            (control->y + (to->y - control->y) / 3) / kCoordUnit);
  path_push(2, to->x / kCoordUnit, to->y / kCoordUnit);
  cur_x = to->x;
  cur_y = to->y;
  return 0;
}

static int outline_cubic_to(const FT_Vector* c1, const FT_Vector* c2,
                            const FT_Vector* to, void* user) {
  (void)user;
  path_push(2, c1->x / kCoordUnit, c1->y / kCoordUnit);
  path_push(2, c2->x / kCoordUnit, c2->y / kCoordUnit);
  path_push(2, to->x / kCoordUnit, to->y / kCoordUnit);
  cur_x = to->x;
  cur_y = to->y;
  return 0;
}

EXPORT float* pg_path_buf(void) { return path_buf; }

EXPORT int pg_path(Face* f, int glyph_index, int dest_width) {
  FT_Face rec = f->face;
  path_len = 0;
  path_oom = 0;
  cur_x = cur_y = 0;
  FT_Set_Pixel_Sizes(rec, 0, 64);
  FT_Matrix ft_matrix = {65536, 0, 0, 65536};
  if (f->subst) {
    /* CFX_Face::LoadGlyphPath (cfx_face.cpp L1406-1417). */
    int skew = subst_skew(f);
    if (skew) {
      ft_matrix.xy -= ft_matrix.xx * skew / 100;
    }
    if (f->flag_mm) {
      adjust_variation_params(rec, glyph_index, dest_width, f->weight);
    }
  }
  FT_Set_Transform(rec, &ft_matrix, NULL);
  int load_flags = FT_LOAD_NO_BITMAP;
  if (!is_tt_ot(f) || !is_tricky(rec)) {
    load_flags |= FT_LOAD_NO_HINTING;
  }
  int ret;
  if (FT_Load_Glyph(rec, glyph_index, load_flags)) {
    ret = -1;
  } else {
    if (f->subst) {
      int level = subst_embolden_level_for_load(f);
      if (level > 0) {
        FT_Outline_Embolden(&rec->glyph->outline, level);
      }
    }
    FT_Outline_Funcs funcs = {outline_move_to, outline_line_to,
                              outline_conic_to, outline_cubic_to, 0, 0};
    FT_Outline_Decompose(&rec->glyph->outline, &funcs, NULL);
    if (path_oom) {
      ret = -2;
    } else if (!path_len) {
      ret = 0;
    } else {
      check_empty_contour();
      path_close();
      ret = path_oom ? -2 : path_len;
    }
  }
  /* CFX_Face::New sized the face 64x64; LoadGlyphPath's (0, 64) is equal. */
  return ret;
}
