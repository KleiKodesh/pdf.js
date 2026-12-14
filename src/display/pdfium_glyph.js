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

// Text drawn the way PDFium draws it: glyphs rasterised by PDFium's FreeType
// path (external/pdfium_glyph/pdfium_glyph.c, compiled to pdfium_glyph.wasm)
// and composited like CFX_RenderDevice::DrawNormalText; outlines for stroked,
// clipped, pattern-filled and large text come from CFX_Face::LoadGlyphPath.
// Every glyph is rendered on each draw: there is no glyph store.
//
// A simple font with no embedded program is drawn with PDFium's built-in
// fonts (compiled into the wasm), chosen by src/core/pdfium_subst.js and
// mapped per character code by pg_glyph_map: see `addSubstFont`.

const WASM_FILE = "pdfium_glyph.wasm";

const LOAD_TIMEOUT_MS = 30000;

// One compile per URL: the compiled code, not any document data.
const compiledModules = new Map();

function compileModule(wasmUrl) {
  const url = new URL(WASM_FILE, wasmUrl).href;
  let promise = compiledModules.get(url);
  if (!promise) {
    promise = (async () => {
      // A request that never settles would hold every font (and page) back.
      const response = await fetch(url, {
        signal: AbortSignal.timeout(LOAD_TIMEOUT_MS),
      });
      if (!response.ok) {
        throw new Error(
          `PDFium glyphs: fetching ${url} failed: ${response.status} ${response.statusText}`
        );
      }
      return WebAssembly.compile(await response.arrayBuffer());
    })();
    compiledModules.set(url, promise);
    promise.catch(() => compiledModules.delete(url));
  }
  return promise;
}

// The standalone module imports a few WASI / emscripten functions it never
// needs for in-memory fonts (stdio, environment); they report "nothing
// done". FreeType's setjmp/longjmp is built as wasm exceptions
// (-sSUPPORT_LONGJMP=wasm), so it needs no JS helpers.
function stubImports(module) {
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

function parseColor(style) {
  if (typeof style !== "string") {
    return null;
  }
  // CanvasRenderingContext2D serialises opaque colours as #rrggbb and the
  // others as rgba(r, g, b, a).
  if (style.length === 7 && style[0] === "#") {
    const v = parseInt(style.slice(1), 16);
    return [v >> 16, (v >> 8) & 0xff, v & 0xff, 255];
  }
  const m = /^rgba\((\d+), (\d+), (\d+), ([\d.]+)\)$/.exec(style);
  return m ? [+m[1], +m[2], +m[3], Math.round(Math.min(1, +m[4]) * 255)] : null;
}

class PdfiumGlyphRasterizer {
  #exports;

  #faces = new Set();

  #layer = null;

  #res;

  // Glyphs whose failure was already logged ("face:glyph").
  #loggedFailures = new Set();

  // Glyphs added since `begin`.
  #runGlyphs = 0;

  constructor(instance) {
    this.#exports = instance.exports;
    this.#exports._initialize?.();
    const err = this.#exports.pg_init();
    if (err) {
      throw new Error(`PDFium glyphs: FT_Init_FreeType failed (${err})`);
    }
    this.#res = this.#exports.pg_res() >> 2;
  }

  static async create(wasmUrl) {
    const module = await compileModule(wasmUrl);
    const instance = await WebAssembly.instantiate(module, stubImports(module));
    return new PdfiumGlyphRasterizer(instance);
  }

  get #heap() {
    // Re-read after every call that may grow the memory.
    return this.#exports.memory.buffer;
  }

  /**
   * Loads the font program pdf.js produced for `font` (TrueType kept as glyf,
   * CFF / Type1 wrapped in OpenType). `hinted` = the PDF's own font file is a
   * TrueType / OpenType (sfnt) program: PDFium's CFX_Face::IsTtOt on it.
   */
  addFont(data, hinted) {
    const ex = this.#exports;
    const ptr = ex.malloc(data.length);
    if (!ptr) {
      throw new Error(
        `PDFium glyphs: out of memory for a ${data.length} byte font`
      );
    }
    new Uint8Array(this.#heap, ptr, data.length).set(data);
    // Owns `ptr` from here.
    const face = ex.pg_face_new(ptr, data.length, hinted ? 1 : 0);
    if (!face) {
      throw new Error(
        `PDFium glyphs: FreeType rejected the font program (${data.length} bytes)`
      );
    }
    const handle = { face, hinted };
    this.#faces.add(handle);
    return handle;
  }

  /**
   * A font without a program, as PDFium substitutes it: `json` is the font's
   * `pdfiumSubst` (src/core/pdfium_subst.js). Its glyphs are picked by
   * character code (`addChar` / `charPath`).
   */
  addSubstFont(json) {
    const info = JSON.parse(json);
    const ex = this.#exports;
    const face = ex.pg_subst_face(info.face, info.mm, info.weight, info.italic);
    // CPDF_Font::FallbackFontFromCharcode: LoadSubstFace("Arial") is the
    // built-in Helvetica (CFX_StandardFont kHelvetica = 4), no style.
    const fallbackFace = face ? ex.pg_subst_face(4, 0, 0, 0) : 0;
    if (!face || !fallbackFace) {
      if (face) {
        ex.pg_face_done(face);
      }
      throw new Error(
        `PDFium glyphs: built-in font ${info.face} failed to load`
      );
    }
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
      const bytes = new Uint8Array(this.#heap, namesPtr, namesLength);
      let k = 0;
      for (let c = 0; c < 256; c++) {
        const name = names[c] ?? "";
        for (let j = 0; j < name.length; j++) {
          bytes[k++] = name.charCodeAt(j) & 0xff;
        }
        bytes[k++] = 0;
      }
      new Uint32Array(this.#heap, uniPtr, 256).set(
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
        glyphs.set(new Int32Array(this.#heap, outPtr, 768));
      }
    }
    ex.free(namesPtr);
    ex.free(uniPtr);
    ex.free(outPtr);
    if (result !== 0) {
      ex.pg_face_done(face);
      ex.pg_face_done(fallbackFace);
      throw new Error(
        `PDFium glyphs: pg_glyph_map failed (${result}) for built-in font ` +
          `${info.face}, flags ${info.flags}, encoding ${info.enc}`
      );
    }
    const widths = Int32Array.from(info.widths);
    // CPDF_FaceBasedSimpleFont::LoadCommon (L152-171): all-caps fonts give
    // the lower-case codes the upper-case widths.
    if (info.flags & 0x10000) {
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
    const fallback = { face: fallbackFace, hinted: false, subst: null };
    const handle = {
      face,
      hinted: false,
      subst: { glyphs, widths, fallback, useFontWidth: !!info.useFontWidth },
    };
    this.#faces.add(handle);
    this.#faces.add(fallback);
    return handle;
  }

  /**
   * CPDF_FaceBasedSimpleFont::GetCharWidth (L112-123) with LoadCharMetrics'
   * width part (L39-79): TextCharPos::font_char_width_ of a substituted font.
   */
  #charWidth(handle, code) {
    const { widths, glyphs, useFontWidth } = handle.subst;
    // Widths are only read from the face when the font has no /Widths.
    if (widths[code] === 0xffff && useFontWidth) {
      const glyph = glyphs[512 + code];
      if (glyph === 0xffff) {
        if (code !== 32) {
          widths[code] = this.#charWidth(handle, 32);
        }
      } else {
        widths[code] = this.#exports.pg_glyph_width(handle.face, glyph);
      }
      if (widths[code] === 0xffff) {
        widths[code] = 0;
      }
    }
    return widths[code];
  }

  /**
   * The face, glyph index and font_char_width_ of a character:
   * CPDF_Font::GetCharPosList for a substituted font (by character code),
   * else the glyph of `character` in the font's own program.
   * Returns null when PDFium has no glyph to draw (glyph index -1).
   */
  #resolve(handle, character, code) {
    const { subst } = handle;
    if (!subst) {
      return [handle, this.glyphIndex(handle, character), 0];
    }
    // GlyphFromCharCode: codes above 0xff have no glyph.
    if (!(code >= 0 && code <= 0xff)) {
      return null;
    }
    const glyph = subst.glyphs[code];
    if (glyph < 0) {
      return null;
    }
    const width = this.#charWidth(handle, code);
    return [subst.glyphs[256 + code] ? subst.fallback : handle, glyph, width];
  }

  /** `addGlyph` for a character (`code` = its PDF character code). */
  addChar(handle, character, code, a, b, c, d, x, y) {
    const r = this.#resolve(handle, character, code);
    return r ? this.addGlyph(r[0], r[1], a, b, c, d, x, y, r[2]) : false;
  }

  /** `glyphPath` for a character (`code` = its PDF character code). */
  charPath(handle, character, code) {
    const r = this.#resolve(handle, character, code);
    return r ? this.glyphPath(r[0], r[1], r[2]) : null;
  }

  /** Frees every font (document cleanup); their handles become unusable. */
  clear() {
    for (const handle of this.#faces) {
      this.#exports.pg_face_done(handle.face);
      handle.face = 0;
    }
    this.#faces.clear();
    this.#loggedFailures.clear();
    this.#layer = null;
  }

  glyphIndex(handle, character) {
    if (!handle.face) {
      throw new Error("PDFium glyphs: the font was released.");
    }
    return this.#exports.pg_char_index(handle.face, character.codePointAt(0));
  }

  /**
   * Starts collecting glyphs: those of consecutive showText operators, with
   * no other drawing in between, are composited into one bitmap and drawn
   * with one drawImage (`finish`).
   */
  begin() {
    this.#runGlyphs = 0;
    this.#exports.pg_run_begin();
  }

  /**
   * Fill colour of the following glyphs (one DrawNormalText call). Returns
   * false when the fill style is not a plain colour; the caller then draws
   * outlines, as PDFium does for patterns.
   */
  setColor(fillStyle) {
    const color = parseColor(fillStyle);
    if (!color) {
      return false;
    }
    this.#exports.pg_set_color(color[0], color[1], color[2], color[3]);
    return true;
  }

  /**
   * (a, b, c, d) = PDFium's char2device matrix (glyph space y up, device y
   * up); (x, y) = glyph origin in device pixels; `destWidth` =
   * TextCharPos::font_char_width_ (substituted fonts, else 0). Returns true
   * when the pending glyphs should be drawn now (`finish`) to bound their
   * memory.
   */
  addGlyph(handle, glyphIndex, a, b, c, d, x, y, destWidth = 0) {
    if (!handle.face) {
      throw new Error("PDFium glyphs: the font was released.");
    }
    const r = this.#exports.pg_run_add(
      handle.face,
      glyphIndex,
      a,
      b,
      c,
      d,
      x,
      y,
      destWidth
    );
    if (r < 0) {
      // PDFium skips a glyph LoadGlyphBitmap could not make (nullptr).
      this.#logFailure(
        handle,
        glyphIndex,
        `CFX_Face::RenderGlyph failed (${r})`
      );
      return false;
    }
    this.#runGlyphs++;
    return r === 1;
  }

  /** Draws the collected glyphs on `ctx` (device space, current clip). */
  finish(ctx) {
    const count = this.#runGlyphs;
    this.#runGlyphs = 0;
    if (count === 0) {
      return;
    }
    const { canvas } = ctx;
    const ptr = this.#exports.pg_run_finish(canvas.width, canvas.height);
    const [left, top, width, height] = new Int32Array(
      this.#heap,
      this.#res << 2,
      4
    );
    if (!ptr) {
      if (left < 0) {
        throw new Error("PDFium glyphs: out of memory for a text bitmap.");
      }
      return; // Clipped away.
    }
    const pixels = new Uint8ClampedArray(this.#heap, ptr, width * height * 4);
    const image = new ImageData(pixels, width, height);
    let layer = this.#layer;
    if (!layer || layer.width < width || layer.height < height) {
      layer = this.#layer = new OffscreenCanvas(
        Math.max(width, layer?.width ?? 0),
        Math.max(height, layer?.height ?? 0)
      );
    }
    layer.getContext("2d").putImageData(image, 0, 0);
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(layer, 0, 0, width, height, left, top, width, height);
    ctx.restore();
  }

  #logFailure(handle, glyphIndex, what) {
    const key = `${handle.face}:${glyphIndex}`;
    if (!this.#loggedFailures.has(key)) {
      this.#loggedFailures.add(key);
      // eslint-disable-next-line no-console
      console.error(
        `PDFium glyphs: ${what} for glyph ${glyphIndex}; the glyph is not drawn.`
      );
    }
  }

  /** CFX_Face::LoadGlyphPath as a Path2D in em units, y up; null if empty. */
  glyphPath(handle, glyphIndex, destWidth = 0) {
    if (!handle.face) {
      throw new Error("PDFium glyphs: the font was released.");
    }
    const ex = this.#exports;
    const n = ex.pg_path(handle.face, glyphIndex, destWidth);
    if (n < 0) {
      // PDFium draws nothing for a glyph without a path.
      this.#logFailure(
        handle,
        glyphIndex,
        `CFX_Face::LoadGlyphPath failed (${n})`
      );
      return null;
    }
    if (n === 0) {
      return null;
    }
    const p = new Float32Array(this.#heap, ex.pg_path_buf(), n * 3);
    const path = new Path2D();
    for (let i = 0; i < n; i++) {
      const j = i * 3;
      switch (p[j]) {
        case 0:
          path.moveTo(p[j + 1], p[j + 2]);
          break;
        case 1:
          path.lineTo(p[j + 1], p[j + 2]);
          break;
        case 2:
          path.bezierCurveTo(
            p[j + 1],
            p[j + 2],
            p[j + 4],
            p[j + 5],
            p[j + 7],
            p[j + 8]
          );
          i += 2;
          break;
        default:
          path.closePath();
      }
    }
    return path;
  }
}

export { PdfiumGlyphRasterizer };
