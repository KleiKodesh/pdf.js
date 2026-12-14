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

// pdfium_glyph.wasm helpers used by both the worker (src/core/
// pdfium_face_widths.js: the widths the text layer gets) and the display
// layer (src/display/pdfium_glyph.js: the glyphs drawn), so both read a
// substituted font from one place.

// The standalone module imports a few WASI / emscripten functions it never
// needs for in-memory fonts (stdio, environment); they report "nothing
// done". FreeType's setjmp/longjmp is built as wasm exceptions
// (-sSUPPORT_LONGJMP=wasm), so it needs no JS helpers.
function pdfiumGlyphImports(module) {
  const imports = Object.create(null);
  for (const { module: mod, name, kind } of WebAssembly.Module.imports(
    module
  )) {
    if (kind !== "function") {
      throw new Error(
        `PDFium glyphs: unexpected ${kind} import ${mod}.${name}`
      );
    }
    imports[mod] ||= Object.create(null);
    imports[mod][name] =
      name === "proc_exit"
        ? code => {
            throw new Error(`PDFium glyphs: proc_exit(${code})`);
          }
        : () => 0;
  }
  return imports;
}

/**
 * pg_glyph_map for a simple font without a program (`info` = its parsed
 * `pdfiumSubst`, src/core/pdfium_subst.js): 768 ints, [0, 256) the drawn
 * glyph, [256, 512) 1 = from the fallback face, [512, 768) the face's
 * glyph_index_ (0xffff = none). Throws when the map fails.
 */
function pdfiumGlyphMap(ex, face, fallbackFace, info) {
  // 256 NUL-terminated glyph names (PDF names are byte strings).
  const names = info.names ?? [];
  let namesLength = 256;
  for (const name of names) {
    namesLength += name.length;
  }
  const namesPtr = ex.malloc(namesLength);
  const uniPtr = ex.malloc(256 * 4);
  const outPtr = ex.malloc(768 * 4);
  let result = -100;
  const glyphs = new Int32Array(768);
  if (namesPtr && uniPtr && outPtr) {
    const bytes = new Uint8Array(ex.memory.buffer, namesPtr, namesLength);
    let k = 0;
    for (let c = 0; c < 256; c++) {
      const name = names[c] ?? "";
      for (let j = 0; j < name.length; j++) {
        bytes[k++] = name.charCodeAt(j) & 0xff;
      }
      bytes[k++] = 0;
    }
    new Uint32Array(ex.memory.buffer, uniPtr, 256).set(
      info.toUni ?? new Uint32Array(256)
    );
    const bits =
      (info.names ? 1 : 0) |
      (info.toUnicodeKey ? 2 : 0) |
      (info.tt ? 4 : 0) |
      (info.toUnicodeStream ? 8 : 0);
    result = ex.pg_glyph_map(
      face,
      fallbackFace,
      info.flags,
      info.enc,
      bits,
      namesPtr,
      uniPtr,
      outPtr
    );
    if (result === 0) {
      // Re-read the buffer: the call may have grown the memory.
      glyphs.set(new Int32Array(ex.memory.buffer, outPtr, 768));
    }
  }
  ex.free(namesPtr);
  ex.free(uniPtr);
  ex.free(outPtr);
  if (result !== 0) {
    throw new Error(
      `PDFium glyphs: pg_glyph_map failed (${result}) for built-in font ` +
        `${info.face}, flags ${info.flags}, encoding ${info.enc}`
    );
  }
  return glyphs;
}

/**
 * CPDF_FaceBasedSimpleFont::LoadCommon (cpdf_facebasedsimplefont.cpp
 * L166-183): an all-caps font gives the lower-case codes the upper-case
 * widths (the glyphs are copied by pg_glyph_map). `widths` in place.
 */
function pdfiumAllCapsWidths(flags, widths) {
  if (!(flags & 0x10000)) {
    return;
  }
  for (const [from, to] of [
    [0x61, 0x7a],
    [0xe0, 0xf6],
    [0xf8, 0xfd],
  ]) {
    for (let i = from; i <= to; i++) {
      if (widths[i - 32]) {
        widths[i] = widths[i - 32];
      }
    }
  }
}

/**
 * CPDF_FaceBasedSimpleFont::GetCharWidth (L118-130) with LoadCharMetrics'
 * width part (L46-85) for a font without a program (`font_file_` null):
 * a code still at 0xffff reads the face's glyph width (GetGlyphTTWidth,
 * pg_glyph_width) when the font has no /Widths (`use_font_width_`); a code
 * without a glyph takes the width of code 32. `widths` is filled in place.
 */
function pdfiumCharWidth(ex, face, glyphs, widths, useFontWidth, code) {
  if (widths[code] === 0xffff && useFontWidth) {
    const glyph = glyphs[512 + code];
    if (glyph === 0xffff) {
      if (code !== 32) {
        widths[code] = pdfiumCharWidth(
          ex,
          face,
          glyphs,
          widths,
          useFontWidth,
          32
        );
      }
    } else {
      widths[code] = ex.pg_glyph_width(face, glyph);
    }
  }
  if (widths[code] === 0xffff) {
    widths[code] = 0;
  }
  return widths[code];
}

export {
  pdfiumAllCapsWidths,
  pdfiumCharWidth,
  pdfiumGlyphImports,
  pdfiumGlyphMap,
};
