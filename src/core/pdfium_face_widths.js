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

// The widths of a substituted simple font without /Widths, as PDFium uses
// them: CPDF_TextObject::CalcPositionData (cpdf_textobject.cpp L288-...)
// advances by CPDF_Font::GetCharWidthF, which for such a font is the built-in
// face's glyph width (CPDF_FaceBasedSimpleFont::GetCharWidth L118-130 ->
// LoadCharMetrics L46-85, `use_font_width_` from LoadCharWidths L88-94).
// Worked out here, in the worker, with the same pdfium_glyph.wasm the display
// layer draws with, so the text layer (getTextContent) and the canvas advance
// by the same widths: the display reads them back from `pdfiumSubst`.

import {
  pdfiumAllCapsWidths,
  pdfiumCharWidth,
  pdfiumGlyphImports,
  pdfiumGlyphMap,
} from "../shared/pdfium_glyph_utils.js";
import { WasmLoader } from "./wasm_loader.js";

const WASM_FILE = "pdfium_glyph.wasm";

// One instance per worker; only built-in faces are loaded into it, and each
// is freed after its widths are read.
let exportsPromise = null;

async function getExports(context) {
  exportsPromise ||= (async () => {
    const module = await WasmLoader.compile(context, WASM_FILE);
    const instance = await WebAssembly.instantiate(
      module,
      pdfiumGlyphImports(module)
    );
    const ex = instance.exports;
    ex._initialize?.();
    const err = ex.pg_init();
    if (err) {
      throw new Error(`PDFium glyphs: FT_Init_FreeType failed (${err})`);
    }
    return ex;
  })();
  exportsPromise.catch(() => {
    exportsPromise = null;
  });
  return exportsPromise;
}

/**
 * For a font whose `pdfiumSubst` (`info`, parsed) has no /Widths: fills
 * `info.widths` with the 256 widths PDFium advances by and returns true.
 * Returns false (and logs) when pdfium_glyph.wasm is not available.
 * @param {object} context - The evaluator (handler and options).
 */
async function fillPdfiumFaceWidths(context, info) {
  // useWasm false: no wasm in the worker (the text layer keeps pdf.js widths).
  if (!info.useFontWidth || info.cid || !context.options.useWasm) {
    return false;
  }
  let ex;
  try {
    ex = await getExports(context);
  } catch (reason) {
    // No silent fallback: the text layer then keeps pdf.js widths.
    // eslint-disable-next-line no-console
    console.error(
      `PDFium glyphs: ${WASM_FILE} failed to load in the worker (face ` +
        `widths for the text layer): "${reason}".`
    );
    return false;
  }
  const face = ex.pg_subst_face(info.face, info.mm, info.weight, info.italic);
  // CPDF_Font::FallbackFontFromCharcode: the built-in Helvetica (4).
  const fallbackFace = face ? ex.pg_subst_face(4, 0, 0, 0) : 0;
  try {
    if (!face || !fallbackFace) {
      throw new Error(`built-in font ${info.face} failed to load`);
    }
    const glyphs = pdfiumGlyphMap(ex, face, fallbackFace, info);
    const widths = Int32Array.from(info.widths);
    pdfiumAllCapsWidths(info.flags, widths);
    for (let code = 0; code < 256; code++) {
      pdfiumCharWidth(ex, face, glyphs, widths, true, code);
    }
    info.widths = Array.from(widths);
    return true;
  } catch (reason) {
    // eslint-disable-next-line no-console
    console.error(`PDFium glyphs: face widths failed: "${reason}".`);
    return false;
  } finally {
    if (face) {
      ex.pg_face_done(face);
    }
    if (fallbackFace) {
      ex.pg_face_done(fallbackFace);
    }
  }
}

export { fillPdfiumFaceWidths };
