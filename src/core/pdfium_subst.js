/* Copyright 2026 KleiKodesh
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

// What PDFium needs to draw a simple font that has no embedded program, read
// from the font dictionary the way PDFium reads it. Ported from PDFium main,
// commit 5eeb6e4bd09f3bc1823edf9e27b3ef61bfb31025 (BSD 3-clause, see
// external/pdfium_glyph/LICENSE_PDFIUM):
//
//  core/fpdfapi/font/cpdf_font.cpp
//    CPDF_Font::Create (L314-347): Subtype -> Type1 / TrueType font class,
//      kChineseFontNames (L41-47) TrueType fonts become CID fonts.
//    CPDF_Font::LoadFontDescriptor (L122-167): Flags, ItalicAngle, StemV,
//      FontWeight, kFontUseExternAttr.
//    CPDF_Font::GetFontWeight (L611-625).
//  core/fpdfapi/font/cpdf_type1font.cpp CPDF_Type1Font::Load (L93-122).
//  core/fpdfapi/font/cpdf_facebasedsimplefont.cpp
//    LoadCommon (L127-151), LoadCharWidths (L80-110), LoadSubstFont (L188-216).
//  core/fpdfapi/font/cpdf_simplefont.cpp
//    GetPredefinedEncoding (L20-30), LoadDifferences (L40-64),
//    LoadPDFEncoding (L66-115).
//  core/fxge/cfx_fontmapper.cpp CFX_FontMapper::FindSubstFace (L507-756) with
//    system font info that finds no installed font (PDFium always has a
//    SystemFontInfoIface; a page cannot read the system's font files), so it
//    ends in UseInternalSubst (L418-461); GetSubstName (L260-274),
//    kFontStyles / GetStyleType / ParseStyles (L94-180),
//    CheckSupportThirdPartFont, GetStyleFromBaseFont,
//    GetPitchFamilyFromBaseFont, GetPitchFamilyFromFlags,
//    AdjustBaseFontForStyle, GetCharset (L182-258).
//  core/fxge/cfx_standardfont.cpp kBase14FontNames, kAltFontNames,
//    GetStandardFontIndex (FXSYS_stricmp lookup).
//  core/fxge/cfx_substfont.cpp CFX_SubstFont::UseChromeSerif (weight * 4/5).
//  core/fxge/fx_font.cpp MaybeRemoveSubsettedFontPrefix (L211-217).
//
// The glyph of each character code is chosen later, against the built-in
// face, by pg_glyph_map in external/pdfium_glyph/pdfium_glyph.c.

import { Dict, Name } from "./primitives.js";
import { BaseStream } from "./base_stream.js";

// pdfium::kFontStyle* (core/fxge/fx_font.h).
const FIXED_PITCH = 1 << 0;
const SERIF = 1 << 1;
const SYMBOLIC = 1 << 2;
const SCRIPT = 1 << 3;
const NON_SYMBOLIC = 1 << 5;
const ITALIC = 1 << 6;
const FORCE_BOLD = 1 << 18;
// CPDF_Font::kFontUseExternAttr (cpdf_font.h).
const USE_EXTERN_ATTR = 0x80000;
// pdfium::kFontPitchFamily*.
const PITCH_FIXED = 1 << 0;
const PITCH_ROMAN = 1 << 4;
const PITCH_SCRIPT = 1 << 6;

// FontEncoding (cpdf_fontencoding.h).
const Enc = {
  Builtin: 0,
  WinAnsi: 1,
  MacRoman: 2,
  MacExpert: 3,
  Standard: 4,
  AdobeSymbol: 5,
  ZapfDingbats: 6,
  PdfDoc: 7,
  MsSymbol: 8,
};

// CFX_StandardFont::Index.
const kCourier = 0,
  kHelvetica = 4,
  kSymbol = 12,
  kDingbats = 13;
// Built-in generic faces in pdfium_glyph.c's kBuiltinFonts.
const GENERIC_SERIF = 14,
  GENERIC_SANS = 15;

const BASE14_NAMES = [
  "Courier",
  "Courier-Bold",
  "Courier-BoldOblique",
  "Courier-Oblique",
  "Helvetica",
  "Helvetica-Bold",
  "Helvetica-BoldOblique",
  "Helvetica-Oblique",
  "Times-Roman",
  "Times-Bold",
  "Times-BoldItalic",
  "Times-Italic",
  "Symbol",
  "ZapfDingbats",
];

// cfx_standardfont.cpp kAltFontNames.
const ALT_FONT_NAMES = new Map(
  Object.entries({
    Arial: 4,
    "Arial,Bold": 5,
    "Arial,BoldItalic": 6,
    "Arial,Italic": 7,
    "Arial-Bold": 5,
    "Arial-BoldItalic": 6,
    "Arial-BoldItalicMT": 6,
    "Arial-BoldMT": 5,
    "Arial-Italic": 7,
    "Arial-ItalicMT": 7,
    ArialBold: 5,
    ArialBoldItalic: 6,
    ArialItalic: 7,
    ArialMT: 4,
    "ArialMT,Bold": 5,
    "ArialMT,BoldItalic": 6,
    "ArialMT,Italic": 7,
    ArialRoundedMTBold: 5,
    Courier: 0,
    "Courier,Bold": 1,
    "Courier,BoldItalic": 2,
    "Courier,Italic": 3,
    "Courier-Bold": 1,
    "Courier-BoldOblique": 2,
    "Courier-Oblique": 3,
    CourierBold: 1,
    CourierBoldItalic: 2,
    CourierItalic: 3,
    CourierNew: 0,
    "CourierNew,Bold": 1,
    "CourierNew,BoldItalic": 2,
    "CourierNew,Italic": 3,
    "CourierNew-Bold": 1,
    "CourierNew-BoldItalic": 2,
    "CourierNew-Italic": 3,
    CourierNewBold: 1,
    CourierNewBoldItalic: 2,
    CourierNewItalic: 3,
    "CourierNewPS-BoldItalicMT": 2,
    "CourierNewPS-BoldMT": 1,
    "CourierNewPS-ItalicMT": 3,
    CourierNewPSMT: 0,
    CourierStd: 0,
    "CourierStd-Bold": 1,
    "CourierStd-BoldOblique": 2,
    "CourierStd-Oblique": 3,
    Helvetica: 4,
    "Helvetica,Bold": 5,
    "Helvetica,BoldItalic": 6,
    "Helvetica,Italic": 7,
    "Helvetica-Bold": 5,
    "Helvetica-BoldItalic": 6,
    "Helvetica-BoldOblique": 6,
    "Helvetica-Italic": 7,
    "Helvetica-Oblique": 7,
    HelveticaBold: 5,
    HelveticaBoldItalic: 6,
    HelveticaItalic: 7,
    Symbol: 12,
    SymbolMT: 12,
    "Times-Bold": 9,
    "Times-BoldItalic": 10,
    "Times-Italic": 11,
    "Times-Roman": 8,
    TimesBold: 9,
    TimesBoldItalic: 10,
    TimesItalic: 11,
    TimesNewRoman: 8,
    "TimesNewRoman,Bold": 9,
    "TimesNewRoman,BoldItalic": 10,
    "TimesNewRoman,Italic": 11,
    "TimesNewRoman-Bold": 9,
    "TimesNewRoman-BoldItalic": 10,
    "TimesNewRoman-Italic": 11,
    TimesNewRomanBold: 9,
    TimesNewRomanBoldItalic: 10,
    TimesNewRomanItalic: 11,
    TimesNewRomanPS: 8,
    "TimesNewRomanPS-Bold": 9,
    "TimesNewRomanPS-BoldItalic": 10,
    "TimesNewRomanPS-BoldItalicMT": 10,
    "TimesNewRomanPS-BoldMT": 9,
    "TimesNewRomanPS-Italic": 11,
    "TimesNewRomanPS-ItalicMT": 11,
    TimesNewRomanPSMT: 8,
    "TimesNewRomanPSMT,Bold": 9,
    "TimesNewRomanPSMT,BoldItalic": 10,
    "TimesNewRomanPSMT,Italic": 11,
    ZapfDingbats: 13,
  }).map(([name, index]) => [name.toLowerCase(), index])
);

// FXSYS_stricmp is an ASCII case-insensitive compare.
function asciiLower(s) {
  return s.replaceAll(/[A-Z]/g, c => String.fromCharCode(c.charCodeAt(0) + 32));
}

function standardFontIndex(name) {
  return ALT_FONT_NAMES.get(asciiLower(name)) ?? null;
}

// CPDF_Object::GetInteger for a number (FX_Number::GetSigned truncates).
function toInteger(value, defaultValue = 0) {
  if (typeof value === "number") {
    return Number.isFinite(value) ? Math.trunc(value) | 0 : 0;
  }
  return value === undefined ? defaultValue : 0;
}

function integerFor(dict, key, defaultValue = 0) {
  return dict.has(key) ? toInteger(dict.get(key)) : defaultValue;
}

// CPDF_Dictionary::GetByteStringFor: a name's or a string's bytes.
function byteStringFor(dict, key) {
  const value = dict.get(key);
  if (value instanceof Name) {
    return value.name;
  }
  return typeof value === "string" ? value : "";
}

// MaybeRemoveSubsettedFontPrefix: "ABCDEF+Name" -> "Name".
function removeSubsetPrefix(name) {
  return name.length > 6 &&
    name[6] === "+" &&
    /^[A-Z]{6}$/.test(name.slice(0, 6))
    ? name.slice(7)
    : name;
}

// cfx_fontmapper.cpp kFontStyles.
const FONT_STYLES = [
  ["Regular", 0],
  ["Reg", 0],
  ["BoldItalic", FORCE_BOLD | ITALIC],
  ["Italic", ITALIC],
  ["Bold", FORCE_BOLD],
];

function getStyleType(fontName, reverseSearch) {
  if (!fontName) {
    return null;
  }
  for (const [name, style] of FONT_STYLES) {
    if (name.length > fontName.length) {
      continue;
    }
    const view = reverseSearch
      ? fontName.slice(fontName.length - name.length)
      : fontName.slice(0, name.length);
    if (view === name) {
      return { len: name.length, style };
    }
  }
  return null;
}

// ParseStyles (cfx_fontmapper.cpp L127-180); `st` holds its in/out
// arguments is_style_available, weight and style.
function parseStyles(styleStr, st) {
  if (!styleStr) {
    return false;
  }
  let isFirstItem = true;
  let i = 0;
  while (i < styleStr.length) {
    const region = styleStr.slice(i);
    const comma = region.indexOf(",");
    const buf = comma < 0 ? region : region.slice(0, comma);
    const result = getStyleType(buf, /* reverseSearch = */ false);
    if ((i && !st.isStyleAvailable) || (!i && !result)) {
      return true;
    }
    let parsed = 0;
    if (result) {
      st.isStyleAvailable = true;
      parsed = result.style;
    }
    if (parsed & FORCE_BOLD) {
      // If we're already bold, then we're double bold, use special weight.
      if (st.style & FORCE_BOLD) {
        st.weight = 900;
      } else {
        st.weight = 700;
        st.style |= FORCE_BOLD;
      }
      isFirstItem = false;
    }
    if (parsed & ITALIC && parsed & FORCE_BOLD) {
      st.style |= ITALIC;
    } else if (parsed & ITALIC) {
      if (!isFirstItem) {
        return true;
      }
      st.style |= ITALIC;
      break;
    }
    i += buf.length + 1;
  }
  return false;
}

// UseInternalSubst (cfx_fontmapper.cpp L418-461): a standard face, or a
// generic multiple-master one with CFX_SubstFont weight / italic angle
// (SetWeight only when non-zero; UseChromeSerif scales it by 4/5).
function useInternalSubst(baseFont, weight, italicAngle, pitchFamily) {
  if (baseFont !== null) {
    return { face: baseFont, mm: 0, weight: 0, italic: 0 };
  }
  if (pitchFamily & PITCH_ROMAN) {
    return {
      face: GENERIC_SERIF,
      mm: 1,
      weight: Math.trunc((weight * 4) / 5),
      italic: italicAngle,
    };
  }
  return { face: GENERIC_SANS, mm: 1, weight, italic: italicAngle };
}

// AdjustBaseFontForStyle (cfx_fontmapper.cpp L218-233).
function adjustBaseFontForStyle(baseFont, style) {
  if (!style || (baseFont !== 0 && baseFont !== 4 && baseFont !== 8)) {
    return baseFont;
  }
  if (style & FORCE_BOLD && style & ITALIC) {
    return baseFont + 2;
  }
  if (style & FORCE_BOLD) {
    return baseFont + 1;
  }
  return style & ITALIC ? baseFont + 3 : baseFont;
}

/**
 * CFX_FontMapper::FindSubstFace (cfx_fontmapper.cpp L507-756) with system
 * font info that finds no installed font (a page cannot read the system's
 * font files): the built-in face (index into pdfium_glyph.c's kBuiltinFonts)
 * and its CFX_SubstFont fields.
 */
function findSubstFace(name, isTrueType, flags, weight, italicAngle) {
  if (weight === 0) {
    weight = 400;
  }
  if (!(flags & USE_EXTERN_ATTR)) {
    weight = 400;
    italicAngle = 0;
  }
  // GetSubstName.
  let substName =
    isTrueType && name[0] === "@" ? name.slice(1) : name.replaceAll(" ", "");
  substName = removeSubsetPrefix(substName);
  const std = standardFontIndex(substName);
  if (std !== null) {
    substName = BASE14_NAMES[std];
  }
  if (substName === "Symbol" && !isTrueType) {
    return useInternalSubst(kSymbol, weight, italicAngle, 0);
  }
  if (substName === "ZapfDingbats") {
    return useInternalSubst(kDingbats, weight, italicAngle, 0);
  }
  let family,
    style = "";
  let hasComma = false;
  let stdFont;
  const comma = substName.indexOf(",");
  if (comma >= 0) {
    family = substName.slice(0, comma);
    stdFont = standardFontIndex(family);
    if (stdFont !== null) {
      family = BASE14_NAMES[stdFont];
    }
    style = substName.slice(comma + 1);
    hasComma = true;
  } else {
    family = substName;
    stdFont = standardFontIndex(family);
  }
  let pitchFamily;
  let nStyle;
  let hasHyphen = false;
  let baseFont = null;
  if (stdFont !== null && stdFont < kSymbol) {
    baseFont = stdFont;
    // GetStyleFromBaseFont / GetPitchFamilyFromBaseFont.
    const pos = baseFont % 4;
    nStyle =
      (pos === 1 || pos === 2 ? FORCE_BOLD : 0) | (pos >> 1 ? ITALIC : 0);
    if (baseFont < 4) {
      pitchFamily = PITCH_FIXED;
    } else {
      pitchFamily = baseFont >= 8 ? PITCH_ROMAN : 0;
    }
  } else {
    nStyle = 0;
    if (!hasComma) {
      const hyphen = family.lastIndexOf("-");
      if (hyphen >= 0) {
        style = family.slice(hyphen + 1);
        family = family.slice(0, hyphen);
        hasHyphen = true;
      }
    }
    if (!hasHyphen) {
      const result = getStyleType(family, /* reverseSearch = */ true);
      if (result) {
        family = family.slice(0, family.length - result.len);
        nStyle |= result.style;
      }
    }
    // GetPitchFamilyFromFlags.
    pitchFamily =
      (flags & SERIF ? PITCH_ROMAN : 0) |
      (flags & SCRIPT ? PITCH_SCRIPT : 0) |
      (flags & FIXED_PITCH ? PITCH_FIXED : 0);
  }
  const oldWeight = weight;
  if (nStyle & FORCE_BOLD) {
    weight = 700;
  }
  const st = { isStyleAvailable: false, weight, style: nStyle };
  if (parseStyles(style, st)) {
    family = substName;
    baseFont = null;
  }
  ({ weight, style: nStyle } = st);

  // From here on `font_info_` is set but finds nothing: no installed font
  // matches (MatchInstalledFonts is empty, MapFont / GetFont return null).
  // GetCharset(kDefANSI, base_font, flags).
  const symbolCharset = !!(flags & SYMBOLIC) && baseFont === null;
  if (baseFont === null) {
    // `match` is empty and the charset is not CJK.
    if (family === "MyriadPro") {
      // CheckSupportThirdPartFont.
      pitchFamily &= ~PITCH_ROMAN;
    } else {
      weight = oldWeight; // skip_font_enumeration_ is false.
    }
  } else {
    italicAngle = 0;
    if (nStyle === 0) {
      weight = 400;
    }
    baseFont = adjustBaseFontForStyle(baseFont, nStyle);
    family = BASE14_NAMES[baseFont];
  }
  if (symbolCharset) {
    // Not a Windows build (the wasm target is not BUILDFLAG(IS_WIN)).
    if (substName === "Symbol") {
      return useInternalSubst(kSymbol, oldWeight, italicAngle, pitchFamily);
    }
    return findSubstFace(
      family,
      isTrueType,
      flags & ~SYMBOLIC,
      weight,
      italicAngle
    );
  }
  return useInternalSubst(baseFont, oldWeight, italicAngle, pitchFamily);
}

const CHINESE_FONT_NAMES = [
  "\xCB\xCE\xCC\xE5",
  "\xBF\xAC\xCC\xE5",
  "\xBA\xDA\xCC\xE5",
  "\xB7\xC2\xCB\xCE",
  "\xD0\xC2\xCB\xCE",
];

function getPredefinedEncoding(value, current) {
  switch (value) {
    case "WinAnsiEncoding":
      return Enc.WinAnsi;
    case "MacRomanEncoding":
      return Enc.MacRoman;
    case "MacExpertEncoding":
      return Enc.MacExpert;
    case "PDFDocEncoding":
      return Enc.PdfDoc;
  }
  return current;
}

/**
 * @param {Dict} dict - The simple font dictionary.
 * @param {XRef} xref
 * @param {object} [toUnicode] - pdf.js's ToUnicode map of the font.
 * @returns {string|null} JSON for the display layer (FontInfo
 *   `pdfiumSubst`), or null when PDFium would not substitute this font.
 */
function getPdfiumSubstInfo(dict, xref, toUnicode) {
  const subtype = byteStringFor(dict, "Subtype");
  if (subtype === "Type3" || subtype === "Type0") {
    return null;
  }
  const isTrueType = subtype === "TrueType";
  let baseFontName = byteStringFor(dict, "BaseFont");
  let desc = dict.get("FontDescriptor");
  if (!(desc instanceof Dict)) {
    desc = null;
  }
  if (isTrueType) {
    const tag = baseFontName.slice(0, 4);
    if (CHINESE_FONT_NAMES.includes(tag) && (!desc || !desc.has("FontFile2"))) {
      return null; // A CPDF_CIDFont.
    }
  }
  if (desc) {
    for (const key of ["FontFile", "FontFile2", "FontFile3"]) {
      if (desc.get(key) instanceof BaseStream) {
        return null; // Embedded.
      }
    }
  }

  let flags = 0,
    italicAngle = 0,
    stemV = 0,
    fontWeight = null,
    baseEncoding = Enc.Builtin;
  const charWidth = new Array(256).fill(0xffff);

  // CPDF_Type1Font::Load.
  if (!isTrueType) {
    const base14 = standardFontIndex(baseFontName);
    if (base14 !== null) {
      baseFontName = BASE14_NAMES[base14];
      const symbolic = base14 === kSymbol || base14 === kDingbats;
      if (desc?.has("Flags")) {
        flags = integerFor(desc, "Flags");
      } else {
        flags = symbolic ? SYMBOLIC : NON_SYMBOLIC;
      }
      if (base14 >= kCourier && base14 < kHelvetica) {
        charWidth.fill(600);
      }
      if (base14 === kSymbol) {
        baseEncoding = Enc.AdobeSymbol;
      } else if (base14 === kDingbats) {
        baseEncoding = Enc.ZapfDingbats;
      } else if (flags & NON_SYMBOLIC) {
        baseEncoding = Enc.Standard;
      }
    }
  }

  // LoadCommon -> LoadFontDescriptor.
  if (desc) {
    flags = integerFor(desc, "Flags", NON_SYMBOLIC);
    let existItalicAngle = false,
      existStemV = false,
      validFontWeight = false;
    let angle = 0;
    if (desc.has("ItalicAngle")) {
      angle = integerFor(desc, "ItalicAngle");
      existItalicAngle = true;
    }
    if (angle < 0) {
      flags |= ITALIC;
      italicAngle = angle;
    }
    if (desc.has("StemV")) {
      stemV = integerFor(desc, "StemV");
      existStemV = true;
    }
    if (desc.has("FontWeight")) {
      const w = integerFor(desc, "FontWeight");
      validFontWeight = w > 0;
      if (validFontWeight) {
        fontWeight = w;
      }
    }
    if (
      existItalicAngle &&
      desc.has("Ascent") &&
      desc.has("CapHeight") &&
      desc.has("Descent") &&
      (existStemV || validFontWeight)
    ) {
      flags |= USE_EXTERN_ATTR;
    }
  }

  // LoadCharWidths.
  const widthArray = dict.get("Widths");
  const useFontWidth = !Array.isArray(widthArray);
  if (!useFontWidth) {
    if (desc?.has("MissingWidth")) {
      charWidth.fill(integerFor(desc, "MissingWidth") & 0xffff);
    }
    const start = integerFor(dict, "FirstChar");
    let end = integerFor(dict, "LastChar");
    if (start >= 0 && start <= 255) {
      // LastChar is read into a size_t: a negative value is huge.
      if (end <= 0 || end >= start + widthArray.length) {
        end = start + widthArray.length - 1;
      }
      end = Math.min(end, 255);
      for (let i = start; i <= end; i++) {
        charWidth[i] =
          toInteger(xref.fetchIfRef(widthArray[i - start])) & 0xffff;
      }
    }
  }

  // LoadSubstFont.
  if (!useFontWidth && !(flags & FIXED_PITCH)) {
    let width = 0,
      i;
    for (i = 0; i < 256; i++) {
      const w = charWidth[i];
      if (w === 0 || w === 0xffff) {
        continue;
      }
      if (width === 0) {
        width = w;
      } else if (width !== w) {
        break;
      }
    }
    if (i === 256 && width) {
      flags |= FIXED_PITCH;
    }
  }
  // GetFontWeight (FX_SAFE_INT32: an overflow gives no value).
  let weight = fontWeight;
  if (weight === null) {
    weight = stemV < 140 ? stemV * 5 : stemV * 4 + 140;
    if (weight > 0x7fffffff || weight < -0x80000000) {
      weight = null;
    }
  }
  weight ??= 400;
  if (weight < 100 || weight > 900) {
    weight = 400;
  }
  const subst = findSubstFace(
    baseFontName,
    isTrueType,
    flags,
    weight,
    italicAngle
  );

  if (!(flags & SYMBOLIC)) {
    baseEncoding = Enc.Standard;
  }

  // LoadPDFEncoding(bEmbedded = false, bTrueType = font_.IsTTFont(), which
  // is false: the built-in fonts are Type 1 programs).
  let names = null;
  const encoding = dict.get("Encoding");
  if (!encoding) {
    if (baseFontName === "Symbol") {
      baseEncoding = Enc.AdobeSymbol;
    } else if (baseEncoding === Enc.Builtin) {
      baseEncoding = Enc.WinAnsi;
    }
  } else if (encoding instanceof Name) {
    if (baseEncoding !== Enc.AdobeSymbol && baseEncoding !== Enc.ZapfDingbats) {
      if (flags & SYMBOLIC && baseFontName === "Symbol") {
        baseEncoding = Enc.AdobeSymbol;
      } else {
        let value = encoding.name;
        if (value === "MacExpertEncoding") {
          value = "WinAnsiEncoding";
        }
        baseEncoding = getPredefinedEncoding(value, baseEncoding);
      }
    }
  } else if (encoding instanceof Dict) {
    if (baseEncoding !== Enc.AdobeSymbol && baseEncoding !== Enc.ZapfDingbats) {
      baseEncoding = getPredefinedEncoding(
        byteStringFor(encoding, "BaseEncoding"),
        baseEncoding
      );
    }
    if (baseEncoding === Enc.Builtin) {
      baseEncoding = Enc.Standard;
    }
    // LoadDifferences.
    const diffs = encoding.get("Differences");
    if (Array.isArray(diffs)) {
      names = new Array(256).fill("");
      let code = 0;
      for (const item of diffs) {
        const element = xref.fetchIfRef(item);
        if (element instanceof Name) {
          if (code >= 0 && code < 256) {
            names[code] = element.name;
          }
          code++;
        } else {
          code = toInteger(element);
        }
      }
    }
  }

  // CPDF_Font::UnicodeFromCharCode's ToUnicode map, first character.
  const hasToUnicodeKey = dict.has("ToUnicode");
  const hasToUnicodeStream = dict.get("ToUnicode") instanceof BaseStream;
  let toUni = null;
  if (hasToUnicodeStream && toUnicode) {
    toUni = new Array(256).fill(0);
    for (let c = 0; c < 256; c++) {
      const s = toUnicode.get(c);
      if (typeof s === "string" && s.length) {
        toUni[c] = s.codePointAt(0);
      }
    }
  }

  return JSON.stringify({
    tt: isTrueType,
    face: subst.face,
    mm: subst.mm,
    weight: subst.weight,
    italic: subst.italic,
    flags,
    enc: baseEncoding,
    names,
    toUnicodeKey: hasToUnicodeKey,
    toUnicodeStream: hasToUnicodeStream,
    toUni,
    widths: charWidth,
    useFontWidth,
  });
}

export { getPdfiumSubstInfo };
