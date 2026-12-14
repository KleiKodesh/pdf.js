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
 * Not ported (pdf.js handles these before calling here, or they do not apply):
 * substitute-font skew / embolden / variation (CFX_SubstFont: pdf.js has no
 * system-font program to hand over), CFX_GlyphCache (no glyph store: every
 * glyph is rendered on each draw), Skia / native text / printer branches.
 */
#include <ft2build.h>
#include FT_FREETYPE_H
#include FT_LCD_FILTER_H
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

#ifdef PG_REFERENCE_GLYPH_STORE
static void store_drop_face(const Face* f);
#endif

EXPORT void pg_face_done(Face* f) {
  if (!f) {
    return;
  }
#ifdef PG_REFERENCE_GLYPH_STORE
  store_drop_face(f);
#endif
  FT_Done_Face(f->face);
  free(f->data);
  free(f);
}

EXPORT int pg_char_index(Face* f, uint32_t code) {
  return (int)FT_Get_Char_Index(f->face, code);
}

static int is_tt_ot(const Face* f) { return f->tt_ot; }
static int is_tricky(FT_Face rec) { return !!(rec->face_flags & FT_FACE_FLAG_TRICKY); }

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
  const uint8_t* ext; /* reference build only: bitmap held by the store */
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
#ifdef PG_REFERENCE_GLYPH_STORE
/* REFERENCE MEASUREMENT BUILD ONLY (pdfium_glyph_store_reference.wasm, never
 * shipped): a glyph bitmap store in the spirit of PDFium's CFX_GlyphCache
 * (key: glyph index + matrix), kept until the face is freed. */
typedef struct StoreEntry {
  const Face* face;
  int gid, ia, ib, ic, id;
  int left, top, width, rows, pitch;
  uint8_t* bits;
  struct StoreEntry* next;
} StoreEntry;
#define STORE_BUCKETS 65536
static StoreEntry* store[STORE_BUCKETS];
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
static void store_drop_face(const Face* f) {
  for (int i = 0; i < STORE_BUCKETS; i++) {
    StoreEntry** pp = &store[i];
    while (*pp) {
      StoreEntry* e = *pp;
      if (e->face == f) {
        *pp = e->next;
        free(e->bits);
        free(e);
      } else {
        pp = &e->next;
      }
    }
  }
}
#endif

static int render_glyph(Face* f, int glyph_index, float a, float b, float c,
                        float d, float device_x, float device_y);

EXPORT int pg_run_add(Face* f, int glyph_index, float a, float b, float c,
                      float d, float device_x, float device_y) {
#ifdef PG_REFERENCE_GLYPH_STORE
  int ia = (int)lroundf(a * 10000), ib = (int)lroundf(b * 10000),
      ic = (int)lroundf(c * 10000), id = (int)lroundf(d * 10000);
  unsigned h = store_hash(f, glyph_index, ia, ib, ic, id);
  StoreEntry* e = store[h];
  while (e && !(e->face == f && e->gid == glyph_index && e->ia == ia &&
                e->ib == ib && e->ic == ic && e->id == id)) {
    e = e->next;
  }
  if (!e) {
    int before = nglyphs;
    int r = render_glyph(f, glyph_index, a, b, c, d, device_x, device_y);
    if (r < 0) {
      return r;
    }
    e = calloc(1, sizeof(StoreEntry));
    if (!e) {
      return -5;
    }
    e->face = f;
    e->gid = glyph_index;
    e->ia = ia;
    e->ib = ib;
    e->ic = ic;
    e->id = id;
    if (nglyphs > before) {
      Glyph* g = &glyphs[nglyphs - 1];
      size_t n = (size_t)g->pitch * g->rows;
      e->bits = malloc(n);
      if (!e->bits) {
        free(e);
        return -5;
      }
      memcpy(e->bits, arena + g->offset, n);
      e->left = g->left;
      e->top = g->top;
      e->width = g->width;
      e->rows = g->rows;
      e->pitch = g->pitch;
    }
    e->next = store[h];
    store[h] = e;
    return 0;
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
  int r = render_glyph(f, glyph_index, a, b, c, d, device_x, device_y);
  return r < 0 ? r : arena_len > ARENA_FLUSH_BYTES;
#endif
}

static int render_glyph(Face* f, int glyph_index, float a, float b, float c,
                        float d, float device_x, float device_y) {
  FT_Face rec = f->face;
  /* ComputeFTMatrix: validate every component against int32 range. */
  const float k = 65536.0f / 64.0f;
  float m[4] = {a * k, c * k, b * k, d * k};
  for (int i = 0; i < 4; i++) {
    if (!(m[i] > -2147483648.0f && m[i] < 2147483647.0f)) {
      return -10;
    }
  }
  FT_Matrix ft_matrix = {(FT_Fixed)m[0], (FT_Fixed)m[1], (FT_Fixed)m[2],
                         (FT_Fixed)m[3]};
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

EXPORT int pg_path(Face* f, int glyph_index) {
  FT_Face rec = f->face;
  path_len = 0;
  path_oom = 0;
  cur_x = cur_y = 0;
  FT_Set_Pixel_Sizes(rec, 0, 64);
  FT_Matrix ft_matrix = {65536, 0, 0, 65536};
  FT_Set_Transform(rec, &ft_matrix, NULL);
  int load_flags = FT_LOAD_NO_BITMAP;
  if (!is_tt_ot(f) || !is_tricky(rec)) {
    load_flags |= FT_LOAD_NO_HINTING;
  }
  int ret;
  if (FT_Load_Glyph(rec, glyph_index, load_flags)) {
    ret = -1;
  } else {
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
