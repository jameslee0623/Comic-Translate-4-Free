// Baberu OCR via the official ONNX exports in genshiai-daichi/baberu-ocr
// (Apache License 2.0, https://huggingface.co/genshiai-daichi/baberu-ocr).
//
// Character-level OCR trained specifically on modern manga speech bubbles
// (EN/ZH/JA). Three ONNX graphs, smallest tier:
//   vision_int4.onnx           (52.3MB)  crop -> vision_embeds
//   decoder_prefill_int8.onnx  (35.1MB)  vision_embeds + BOS -> logits + KV cache
//   decoder_step_int8.onnx     (33.9MB)  token + pos + KV cache -> logits + KV cache
//
// Faithful port of the repo's onnx_infer.py (pure-numpy host loop), verified
// against it on 2026-09-28:
//
//   crop -> RGB BICUBIC resize to 224x224 (whole crop, aspect NOT preserved)
//        -> (x/255 - mean) / std, ImageNet mean/std, CHW
//        -> vision [1,3,224,224] -> vision_embeds
//        -> prefill(vision_embeds, input_ids=[[BOS]]) -> logits + 12 past tensors
//        -> autoregressive step loop:
//             repetition_penalty 1.2 on all previously emitted ids
//             symbol-aware content-run cap: a letter/number id emitted 12 times
//               in a row gets -inf (kills repetition loops)
//             stop at EOS or 128 tokens
//        -> decode: ids 0..3 are <pad>/<bos>/<eos>/<unk>, id>=4 -> charset[id-4]
import { detectBlockLang } from '../../shared/lang-detect.js';
export const BABERU_IMG = 224;
const BOS = 1, EOS = 2;
// NOTE (2026-10-06): Baberu v1.1 (genshiai-daichi/baberu-ocr, 2026-10-06)
// fixed the ~64-character training cap. v1.0 trained labels were cut at 64
// chars (with EOS after the cut), so the model learned to stop at char 64;
// v1.1 was retrained on labels up to 256 chars with no EOS after a cut, and
// the ONNX step graph's RoPE now covers 2,048 positions (was 512 — a read
// past 255 tokens would have failed in a Gather). Upstream numbers on our
// tier (vision_int4 + decoder_*_int8): English bubbles of 65–256 chars,
// lCER 0.381 → 0.031, exact match 12% → 72%. Up to ~128 chars it reads
// almost everything; past ~190 the tail garbles (letters too small at
// 224×224). The chunked re-OCR below is now a rare fallback (only for
// >254-token decodes), not the primary path.
const MAX_NEW_TOKENS = 256;
const REPETITION_PENALTY = 1.2;
const MAX_CONTENT_RUN = 12;
// Upstream onnx_infer.py: stop a run of one symbol (ー/～/・) at 16 — now that
// a read can go past 64, an over-stretched ー could otherwise run to the 256
// cap. The ids are derived from the vocab in setVocab (audit L8): hardcoding
// them (・=1472, ー=1473, ～=14239 in the current vocab) would silently cap
// the wrong tokens after a vocab update.
const SYMBOL_RUN_CHARS = new Set(['・', 'ー', '～']);
const MAX_SYMBOL_RUN = 16;
const NUM_LAYERS = 6;
// v1.1 ceiling: emitted text is truncated at ~this many chars. CEILING_TOKENS
// is the point at which we treat a decode as clipped and re-OCR the crop in
// chunks (256 minus room for a trailing space/EOS). Rarely hit now.
const BABERU_MAX_CHARS = 256;
const CEILING_TOKENS = BABERU_MAX_CHARS - 2;
const SPLIT_OVERLAP = 0.15;  // fraction of the split axis duplicated at the seam
const MIN_CHUNK_PX = 40;     // don't split a crop whose split axis is smaller
const MAX_SPLIT_DEPTH = 2;   // up to 4 leaves -> ~4x256 chars of capacity
// Pre-split trigger (2026-12-03, reworked 2026-12-04): a crop is too big
// for one 224x224 pass when its glyphs render too small on the model input,
// measured PER AXIS from the image itself. Glyph readability is per-axis
// (glyph_px x 224 / axis_len): the old trigger (min(w,h) > 448) measured the
// wrong dimension — a 400x900 tall crop has a 4x vertical downscale yet
// never split, while a 500x500 crop of huge glyphs split pointlessly, and
// splitting halves the stacking axis, which never reduces min(w,h) when
// that axis is the long one (a 500x2000 crop splits to 500x1000, then
// 500x500, still "oversized" with depth-2 exhausted — the fix defeated
// itself for tall crops).
//
// The floor is one ViT patch: the vision encoder emits 16x16 = 256 tokens
// for a 224x224 input (measured: vision_embeds is [1,256,512]), so each
// token covers a 14x14 model-pixel patch. A glyph smaller than one patch
// cannot be resolved as a distinct token at all. The trigger therefore
// splits while the glyph size along the SPLIT axis is below 14 model px —
// the axis the split actually improves (a y-split doubles glyph height,
// an x-split doubles glyph width). Each split doubles the model glyph size
// on that axis, so depth-2 covers up to a 4x downscale. Normal speech
// bubbles are far smaller (baseline page's largest block is 282px on its
// long side, glyphs ~20px -> ~16 model px), so this does not fire on
// ordinary bubbles.
// Glyph size is estimated from the ink bands (text lines/columns) in the
// crop's own ink projection; when no bands can be measured the old
// min-side rule is kept as a conservative fallback.
const PRE_SPLIT_MIN_SIDE = 2 * BABERU_IMG; // 448 — fallback only, see preSplitPlan
const VIT_PATCH_PX = BABERU_IMG / 16; // 14 — one vision token's patch, measured (see above)
const INK_BAND_THRESHOLD = 0.02; // a text row/col carries >= a few % ink; a gap row ~0%
const MIN_BAND_PX = 3; // ignore 1-2px speckle bands: they are noise, not glyphs

const MEAN = [0.485, 0.456, 0.406];
const STD = [0.229, 0.224, 0.225];

// Bicubic (Catmull-Rom) resize of RGBA, like PIL BICUBIC which the reference
// preprocessing uses. Output is clamped to 0..255 (audit L6): PIL stores the
// resized image as uint8, so the kernel's negative-lobe overshoot at sharp
// edges (measured -19..274 on a black/white step) never reaches the model
// in the reference; unclamped, our input distribution differed at exactly
// those edges. distil.js already rounded+clamped this output, so it is
// unaffected.
export function resizeBicubicRGBA(src, sw, sh, dw, dh) {
  const out = new Float32Array(dw * dh * 4);
  const xr = sw / dw, yr = sh / dh;
  const kernel = t => {
    const a = Math.abs(t);
    if (a <= 1) return 1.5 * a * a * a - 2.5 * a * a + 1;
    if (a <= 2) return -0.5 * a * a * a + 2.5 * a * a - 4 * a + 2;
    return 0;
  };
  for (let y = 0; y < dh; y++) {
    const gy = (y + 0.5) * yr - 0.5;
    const y0 = Math.floor(gy);
    for (let x = 0; x < dw; x++) {
      const gx = (x + 0.5) * xr - 0.5;
      const x0 = Math.floor(gx);
      for (let c = 0; c < 4; c++) {
        let acc = 0;
        for (let j = -1; j <= 2; j++) {
          const yy = Math.min(sh - 1, Math.max(0, y0 + j));
          const wy = kernel(gy - (y0 + j));
          for (let i = -1; i <= 2; i++) {
            const xx = Math.min(sw - 1, Math.max(0, x0 + i));
            acc += src[(yy * sw + xx) * 4 + c] * wy * kernel(gx - (x0 + i));
          }
        }
        out[(y * dw + x) * 4 + c] = acc < 0 ? 0 : acc > 255 ? 255 : acc;
      }
    }
  }
  return out;
}

// Transparent-background crops (audit L6): a cutout SFX/title PNG captured
// through canvas arrives with alpha 0 (RGB 0) where the page background was,
// so dropping alpha OCRs the glyphs against a black box the model never saw
// in training — dark glyphs vanish into it. When fully-transparent pixels
// are the MAJORITY of the crop, the background is absent (not merely
// translucent: a uniform-alpha image has no alpha-0 pixels and is left
// untouched, as is a mostly-opaque crop with a transparent patch), and the
// opaque minority is the ink. The ink must have contrasted with the page it
// sat on, so composite over the opposite extreme: dark ink on white, light
// ink on black (the ink mean decides; 128 is the same polarity midpoint
// inkProfiles uses). Partial-alpha edge pixels blend by their alpha, as
// rendering over that background would. Opaque crops return the input
// unchanged. Exported for the harness.
export function compositeAlpha(rgba, w, h) {
  const n = w * h;
  let transparent = 0, inkSum = 0, inkCount = 0;
  for (let i = 0; i < n; i++) {
    const a = rgba[i * 4 + 3];
    if (a === 0) transparent++;
    else if (a >= 128) {
      inkSum += (rgba[i * 4] + rgba[i * 4 + 1] + rgba[i * 4 + 2]) / 3;
      inkCount++;
    }
  }
  if (transparent * 2 <= n) return rgba;
  const bg = inkCount && inkSum / inkCount >= 128 ? 0 : 255;
  const out = new Uint8ClampedArray(rgba.length);
  for (let i = 0; i < n; i++) {
    const a = rgba[i * 4 + 3] / 255;
    for (let c = 0; c < 3; c++) out[i * 4 + c] = rgba[i * 4 + c] * a + bg * (1 - a);
    out[i * 4 + 3] = 255;
  }
  return out;
}

function preprocessCrop(rgba, w, h) {
  const small = resizeBicubicRGBA(compositeAlpha(rgba, w, h), w, h, BABERU_IMG, BABERU_IMG);
  const chw = new Float32Array(3 * BABERU_IMG * BABERU_IMG);
  const plane = BABERU_IMG * BABERU_IMG;
  for (let i = 0; i < plane; i++) {
    chw[i] = (small[i * 4] / 255 - MEAN[0]) / STD[0];
    chw[plane + i] = (small[i * 4 + 1] / 255 - MEAN[1]) / STD[1];
    chw[2 * plane + i] = (small[i * 4 + 2] / 255 - MEAN[2]) / STD[2];
  }
  return chw;
}

const EXCLUDED_RUN = new Set(['ー', 'ｰ', '〜', '~']);
// onnx_infer.py content_ids: single char, not in "ーｰ〜~", unicodedata
// category L* or N*. JS approximation via unicode property escapes.
function isContentChar(ch) {
  if ([...ch].length !== 1 || EXCLUDED_RUN.has(ch)) return false;
  return /\p{L}|\p{N}/u.test(ch);
}

// ---------------------------------------------------------------- chunking
// v1.1 reads up to ~256 chars natively, so the ceiling path below is now a
// rare fallback for crops whose text runs past the new ceiling (only extreme
// cases hit it). Since 2026-12-03 the same split machinery also handles
// OVERSIZED crops (glyphs too small for one 224x224 pass — see preSplitPlan,
// item 7): a single pass downscales the glyphs below readability, and the
// decoder emits short generic filler that never hits the ceiling — so the
// ceiling trigger alone never fires there. To recover the rest we split an
// oversized crop into two overlapping sub-crops along the axis its text
// lines STACK on (so concatenating the halves keeps reading order), OCR
// each, and stitch the pieces with the duplicated seam removed.

// Straight rectangle copy of an RGBA buffer (mirrors cropRGBA in
// service-worker.js). Returns { rgba, w, h }.
function cropRegion(rgba, w, h, x1, y1, x2, y2) {
  const ox = Math.max(0, Math.min(w - 1, Math.round(x1)));
  const oy = Math.max(0, Math.min(h - 1, Math.round(y1)));
  const cw = Math.max(1, Math.min(w, Math.round(x2)) - ox);
  const ch = Math.max(1, Math.min(h, Math.round(y2)) - oy);
  const out = new Uint8ClampedArray(cw * ch * 4);
  for (let r = 0; r < ch; r++) {
    const s = ((oy + r) * w + ox) * 4;
    out.set(rgba.subarray(s, s + cw * 4), r * cw * 4);
  }
  return { rgba: out, w: cw, h: ch };
}

// Which axis the text lines stack on, so a split preserves reading order.
//   en / zh (horizontal writing): lines stack vertically -> split by y, top
//     half first.
//   ja: may be vertical writing, where columns stack right-to-left -> split by
//     x, RIGHT half first. The pipeline never fills in TextBlock.direction, so
//     fall back to the crop aspect as a proxy.
function splitAxisFor(w, h, lang, forced) {
  if (forced === 'x') return { axis: 'x', rightFirst: lang === 'ja' };
  if (forced === 'y') return { axis: 'y', rightFirst: false };
  if (lang === 'ja') {
    if (h >= w * 1.2) return { axis: 'y', rightFirst: false }; // multi-line horizontal
    return { axis: 'x', rightFirst: true };                    // vertical writing
  }
  return { axis: 'y', rightFirst: false };
}

// Ink profile of a crop: per-row and per-column ink FRACTIONS (ink pixels
// / axis length), the polarity, and the total ink count. One scan serves
// both the projection direction and the glyph-size estimate below.
// `inkThreshold` (default 128) is the luminance cut for ink; `darkText`
// (default: mean luminance >= 128) says which side of it is the text.
// Both are overridable for the faint-text re-measure in measureCrop,
// which derives them from the crop's own luminance PERCENTILES (1st/5th
// /95th) and its HISTOGRAM, not its global min/max: a single black
// pixel anywhere in the crop would otherwise drag the midpoint to
// ~127.5 and the faint text would never count as ink. The percentiles
// (lumP1/lumP5/lumP95), the histogram, and the mean are reported so
// callers can derive that re-measure without another scan. lumMin/lumMax
// are still reported (global extrema, for the record) but must not drive
// the threshold.
// One ink profile per spec, from ONE shared scan: the histogram/mean
// pass and the pixel pass run once however many specs there are — the
// specs differ only in the ink predicate, so each pixel's luminance is
// computed once and tested against every predicate. A spec is
// { threshold, darkText, range } with the old defaults (128, null,
// null); `range` (optional [lo, hi]) replaces the half-line threshold
// with a luminance BAND: only pixels whose luminance falls inside the
// band count as ink (2.4.39, M2-F1/F3). A half-line threshold past a
// cluster midpoint counts everything on the far side of the cluster as
// ink — the white margin past a grey-paper cluster, the tone past a
// faint cluster — which is exactly the flipped-polarity failure; the
// band keeps only pixels near the cluster's own luminance. The
// histogram and luminance stats are the crop's own, so they are shared
// (one object) across the returned profiles; each profile has its own
// rowFrac/colFrac/total/darkText. The faint-text retry in measureCrop
// scores one attempt per cluster candidate plus the percentile
// fallback, and each attempt used to cost its own full scan (a faint
// depth-2 tree cost 3 scans for 1 + 1 candidate + 1 fallback); now the
// whole retry is one call here, so the tree costs 2 (R5).
function inkProfiles(rgba, w, h, specs = [{}]) {
  if (!specs.length) return [];
  // Mean luminance first, to decide which polarity is the text.
  let sum = 0, lumMin = 255, lumMax = 0;
  const hist = new Uint32Array(256);
  const n = w * h;
  for (let i = 0; i < n; i++) {
    const lum = (rgba[i * 4] + rgba[i * 4 + 1] + rgba[i * 4 + 2]) / 3;
    sum += lum;
    if (lum < lumMin) lumMin = lum;
    if (lum > lumMax) lumMax = lum;
    hist[Math.min(255, Math.floor(lum))]++;
  }
  const lumMean = sum / n;
  // 5th/95th percentile luminances from the histogram: robust to a few
  // outlier pixels (a SINGLE pixel — not a border — is <1% of a crop
  // over 100 px; a 1px border is 2w+2h-4 pixels — the 2(w+h) count
  // double-counts the 4 corners — so it CAN move the 1st
  // percentile on a small crop — M1-F3, 2.4.39 — while a few JPEG-noise
  // pixels are far less), unlike the global extrema.
  const percentile = (q) => {
    const target = q * n;
    let cum = 0;
    for (let b = 0; b < 256; b++) {
      cum += hist[b];
      if (cum >= target) return b;
    }
    return 255;
  };
  const lumP1 = percentile(0.01), lumP5 = percentile(0.05), lumP95 = percentile(0.95);
  // One resolved predicate per spec (darkText null means "from the
  // crop's mean", as before) and one output profile per spec.
  const resolved = specs.map(s => ({
    darkText: s.darkText ?? null,
    threshold: s.threshold ?? 128,
    range: s.range ?? null,
  }));
  for (const r of resolved) if (r.darkText === null) r.darkText = lumMean >= 128;
  const outs = resolved.map(r => ({
    rowFrac: new Float64Array(h), colFrac: new Float64Array(w),
    darkText: r.darkText, total: 0,
    lumMin, lumMax, lumMean, lumP1, lumP5, lumP95, hist,
  }));
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const lum = (rgba[i] + rgba[i + 1] + rgba[i + 2]) / 3;
      for (let k = 0; k < resolved.length; k++) {
        const r = resolved[k];
        const ink = r.range
          ? (lum >= r.range[0] && lum <= r.range[1])
          : (r.darkText ? lum < r.threshold : lum >= r.threshold);
        if (ink) { outs[k].rowFrac[y]++; outs[k].colFrac[x]++; outs[k].total++; }
      }
    }
  }
  for (const o of outs) {
    for (let y = 0; y < h; y++) o.rowFrac[y] /= w;
    for (let x = 0; x < w; x++) o.colFrac[x] /= h;
  }
  return outs;
}

// Single-profile convenience over inkProfiles (one scan, one profile).
function inkProfile(rgba, w, h, threshold = 128, darkText = null, range = null) {
  return inkProfiles(rgba, w, h, [{ threshold, darkText, range }])[0];
}

// Union of two ink profiles of the same crop: a row/col counts as ink
// if EITHER profile sees ink there. The retry profile alone omits ink
// the fixed threshold saw (dark bars sit outside the faint cluster's
// band), and the first-pass profile alone omits the faint text —
// children inheriting slices of either one alone misread the crop
// (t237 l1-m1b: the bottom child, holding three black bars, inherited
// the faint-only retry profile and split on the faint glyph instead of
// trusting the bars' 20px). The luminance stats are the crop's own and
// identical across attempts, so they come from the first profile;
// total is the larger side's count (only its truthiness is consumed).
// Junction nick (union LOW): the element-wise max fuses a bar and an
// abutting faint line into one band (a 20px bar + a 16px faint line
// reads glyph 36 from the union, vs 16 retry-alone / 20 first-alone).
// For each union band that strictly exceeds every overlapping side
// band AND is formed by bands from different sides abutting (one ends
// where the other starts, ±1px — not overlapping bands, which are
// genuine shared ink), zero the junction-edge row of the longer
// adjacent band, restoring the two side bands. A 3px band is never
// nicked below MIN_BAND_PX: the nick is skipped when the longer band
// is 3px or shorter — and on a 1px overlap, when EITHER adjacent band
// is 3px or shorter, since the nicked row is shared and zeroing it
// would shrink both bands (2.4.41, L1). On a 0px overlap the nicked
// row belongs to the longer band alone, so the short band is untouched
// and the nick still fires there.
function nickAbutments(union, aFrac, bFrac) {
  const uSpans = inkBandSpans(union, union.length);
  const aSpans = inkBandSpans(aFrac, aFrac.length);
  const bSpans = inkBandSpans(bFrac, bFrac.length);
  for (const u of uSpans) {
    const uEnd = u.start + u.len;
    const covering = [];
    for (const s of aSpans) if (s.start < uEnd && s.start + s.len > u.start) covering.push({ ...s, side: 'a' });
    for (const s of bSpans) if (s.start < uEnd && s.start + s.len > u.start) covering.push({ ...s, side: 'b' });
    covering.sort((x, y) => x.start - y.start);
    if (!covering.length) continue;
    const longest = Math.max(...covering.map(s => s.len));
    if (u.len <= longest) continue; // the union band equals a side band
    for (let i = 0; i + 1 < covering.length; i++) {
      const s1 = covering[i], s2 = covering[i + 1];
      if (s1.side === s2.side) continue;
      const overlap = Math.min(s1.start + s1.len, s2.start + s2.len) - Math.max(s1.start, s2.start);
      if (overlap < 0 || overlap > 1) continue; // a gap, or genuine shared ink
      // On a 1px overlap the nicked row is SHARED, so zeroing it
      // shrinks BOTH bands: a 3px band becomes 2px and inkBandSpans
      // drops it entirely (2.4.41, L1). Skip the nick when either
      // adjacent band is at most MIN_BAND_PX — the short band's ink
      // survives, fused into the union, instead of being erased.
      // (On a 0px overlap the nicked row belongs to the longer band
      // alone, so the short band is untouched and the nick still fires.)
      if (overlap === 1 && (s1.len <= MIN_BAND_PX || s2.len <= MIN_BAND_PX)) continue;
      const longer = s1.len >= s2.len ? s1 : s2;
      if (longer.len <= MIN_BAND_PX) continue;
      const idx = longer === s1 ? s1.start + s1.len - 1 : s2.start;
      union[idx] = 0;
    }
  }
}
export function mergeInkProfiles(a, b) {
  const rowFrac = new Float64Array(a.rowFrac.length);
  const colFrac = new Float64Array(a.colFrac.length);
  for (let i = 0; i < rowFrac.length; i++) rowFrac[i] = Math.max(a.rowFrac[i], b.rowFrac[i]);
  for (let i = 0; i < colFrac.length; i++) colFrac[i] = Math.max(a.colFrac[i], b.colFrac[i]);
  nickAbutments(rowFrac, a.rowFrac, b.rowFrac);
  nickAbutments(colFrac, a.colFrac, b.colFrac);
  return { ...a, rowFrac, colFrac, total: Math.max(a.total, b.total) };
}

const varOf = (arr, m) => {
  let mean = 0;
  for (let i = 0; i < m; i++) mean += arr[i];
  mean /= m;
  let v = 0;
  for (let i = 0; i < m; i++) { const d = arr[i] - mean; v += d * d; }
  return v / m;
};

// Writing direction from ink profiles: horizontal text has strong ROW
// structure (ink bands = lines, gaps between), vertical text has strong
// COLUMN structure. Returns 'y' (lines stack vertically), 'x' (columns
// stack horizontally), or null when the two are too close to call.
// (Fractions, not raw counts, so a wide crop and a tall crop are on the
// same scale — identical to the old count/variance form, since
// var(count/len) = var(count)/len^2.)
function profileDirection(rowFrac, colFrac, w, h) {
  // Require a clear margin so noise doesn't flip it.
  const rv = varOf(rowFrac, h);
  const cv = varOf(colFrac, w);
  if (rv > cv * 1.5) return 'y';
  if (cv > rv * 1.5) return 'x';
  return null;
}

// Ink bands: runs of rows/cols carrying text, from a per-line ink-fraction
// profile. Returns the band spans { start, len } (1-2px speckle bands
// dropped: they are noise, not glyphs). inkBands is the thicknesses-only
// view used by bandStats; the spans are used by the retry scoring in
// measureCrop, which needs each band's own ink fullness.
function inkBandSpans(frac, len) {
  const spans = [];
  let start = -1;
  for (let i = 0; i < len; i++) {
    if (frac[i] > INK_BAND_THRESHOLD) { if (start < 0) start = i; }
    else if (start >= 0) {
      if (i - start >= MIN_BAND_PX) spans.push({ start, len: i - start });
      start = -1;
    }
  }
  if (start >= 0 && len - start >= MIN_BAND_PX) spans.push({ start, len: len - start });
  return spans;
}
function inkBands(frac, len) {
  return inkBandSpans(frac, len).map(s => s.len);
}

function quantile(values, q) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * (s.length - 1)))];
}

// Glyph size along one axis from an ink-fraction profile: the 90th
// percentile of its ink-band thicknesses (see estimateGlyphPx).
function axisGlyphPx(frac) {
  return bandStats(frac).glyph;
}

// Band statistics for one ink-fraction profile: the glyph size (90th
// percentile band thickness), the fraction of the axis covered by bands,
// the largest band as a fraction of the axis, and the band count. A band
// covering more than half its axis is not a glyph band — it is a merged
// blob (background texture counted as ink, a solid bar, a tone region) —
// so it is DROPPED individually and the remaining bands are kept (2.4.39,
// M2-F4): the old rule discarded the whole axis measurement, so one big
// mid-grey region (a 500px tone patch on a 900px axis) hid the faint text
// bands beside it and the crop measured nothing at all. A measurement
// whose bands are ALL dropped keeps the LARGEST band instead of measuring
// nothing (2.4.40, M2-F4): in 2.4.38 the >50% distrust applied only to
// retry acceptance and the first pass returned the band, so a crop whose
// ONLY band exceeds 50% of its axis (a 70px title on a 120px crop, a
// single 500px band on a 900px crop) measured its band — 2.4.39 measured
// null. The kept band must stay below MAX_KEPT_BAND_FRAC of the axis: a
// band spanning (nearly) the whole axis is a region, not a glyph, and
// keeping it would make the first pass report a background region as a
// glyph and — worse — suppress the retry that could read the faint text
// beside it (M1-F4: a 60% black bar + white margin reads a 400px col
// band; kept, w is non-null and no retry runs).
// The per-band drop has one hole: a texture cut by a real line leaves
// smaller spans that are still texture — a checkerboard cut by one
// black line leaves a 100px span that then reads as a glyph (t237
// l1-low-b: h=100 for a 10px line). So the axis is also discarded
// whole when it has no real gap, or when ink covers almost all of it:
// genuine text always has leading gaps between lines (or margins
// between columns), so an axis whose longest sub-threshold run is
// shorter than MIN_BAND_PX cannot hold lines — it is a region or a
// texture, and no band inside it is a glyph — UNLESS it holds a
// SINGLE band, whose only gaps are its top/bottom margins: a tight
// single line with 2px margins is still a line (2.4.41, L2). The
// same single-band exemption applies to the 85% kept cap below, but
// only when the crop is tight around the band (no real gap anywhere):
// a tight crop's only line spans 88% of its short axis and is still
// a glyph, while a tall bar with a real margin below it is still a
// region, not a glyph — reporting it would suppress the retry that
// reads the faint text beside it. A single band spanning (nearly) the
// whole axis is still distrusted downstream (scoreOf / pickAxis /
// mergeAxis require maxFrac < 0.85, 2.4.41 M1), and the 0.97 clause above still
// discards a texture outright. (2.4.40, HIGH: the old
// >= 85% inked-fraction cutoff sat just above normal leading — 71-83%
// inked at pitch 1.2-1.4x glyph — so any pitch below ~1.18x glyph
// tripped it and dense text measured null; the gap rule keeps dense
// text whose leading gaps are >= 3px). The inked-fraction clause
// stays, raised to 0.97: a texture cut by a line still inks ~99% of
// its axis (the line itself is the only gap), so the gap rule alone
// would keep its spans — the l1-low-b texture is 100% inked and stays
// discarded — while dense text at 71-88% stays well clear of it. A
// dense real text block stays well under the old cutoff's rationale,
// and the M2-F4 tone case stays under it too (its tone patch is 56%
// of the axis, the faint bands beside it a further ~13%).
const MAX_GLYPH_BAND_FRAC = 0.5;
const MAX_KEPT_BAND_FRAC = 0.85;
const TEXTURE_COVERAGE = 0.97;
function bandStats(frac) {
  let inked = 0, longestGap = 0, gap = 0;
  for (let i = 0; i < frac.length; i++) {
    if (frac[i] > INK_BAND_THRESHOLD) { inked++; gap = 0; }
    else if (++gap > longestGap) longestGap = gap;
  }
  const rawBands = inkBands(frac, frac.length);
  // The gap clause needs at least TWO bands (2.4.41, L2): it is about
  // leading gaps BETWEEN lines, but a single band has no inter-line
  // gaps — its only gaps are its top/bottom margins — so a single
  // tight line with 2px margins was discarded whole. The 0.97
  // inked-fraction clause still discards textures (a texture cut by a
  // line inks ~99% of its axis), and the gap clause still applies to
  // multi-band axes.
  if (frac.length && (inked / frac.length >= TEXTURE_COVERAGE || (rawBands.length >= 2 && longestGap < MIN_BAND_PX))) {
    return { glyph: null, coverage: 0, maxFrac: 0, count: 0 };
  }
  // A single band IS the measurement (2.4.41, L2) — but only when the
  // crop is TIGHT around it: a single band spanning 85%+ of its axis
  // with no real gap anywhere (longestGap < MIN_BAND_PX, so both
  // margins are under 3px) is a tight crop's only line, still a glyph
  // at 88% of a 34px axis. A single band WITH a real gap (a tall bar
  // with a 110px margin below it) sits in a larger crop, and the cap's
  // original rationale applies: reporting it as the glyph would
  // suppress the retry that reads the faint text beside it (probe H4:
  // an 88% bar + faint text must still give h=30, not h=790). A
  // single band spanning (nearly) the whole axis is still distrusted
  // downstream in any case: scoreOf / pickAxis / mergeAxis require
  // maxFrac < 0.85 (2.4.41, M1), and a lone solid rule or bar is condemned by
  // loneBandCondemned in the retry path.)
  const bands = rawBands.filter(b => b <= MAX_GLYPH_BAND_FRAC * frac.length);
  const kept = bands.length ? bands
    : (rawBands.length === 1 && longestGap < MIN_BAND_PX ? rawBands
    : (rawBands.length && Math.max(...rawBands) < MAX_KEPT_BAND_FRAC * frac.length ? [Math.max(...rawBands)] : []));
  let total = 0, max = 0;
  for (const b of kept) { total += b; if (b > max) max = b; }
  return {
    glyph: quantile(kept, 0.9),
    coverage: frac.length ? total / frac.length : 0,
    maxFrac: frac.length ? max / frac.length : 0,
    count: kept.length,
  };
}

// One shared measurement of a crop: glyph sizes, writing direction, and
// the ink profiles they were read from — one inkProfiles scan, not one
// per question. Faint text (item 7): at the fixed 128 threshold faint
// glyphs (light grey on white, grey on black) count as no ink at all,
// so no bands are measurable and the old code silently fell back to the
// min-side rule — a 400x900 faint crop never split and returned filler.
// When either axis has no bands, re-measure with adaptive thresholds —
// one attempt per luminance-cluster candidate (see clusterCandidates),
// reading the ink as the band around the cluster, plus the percentile
// midpoint (M1's fallback) as one more attempt — and keep the attempt
// whose bands look most like text (see the scoring in measureCrop).
// The old code trusted ONE cluster (the nearest window in the direction
// the mean implied) and its half-line midpoint; the mode it scanned from
// is not the background on a grey-paper crop, so it scanned the wrong
// way and measured the white margin as text (M2-F1, 2.4.39). Percentiles,
// not the global min/max: a single dark pixel anywhere (a 1px border, a
// black speck) would drag a min/max midpoint to ~127.5 and defeat the
// retry on exactly the realistic crops that always contain black. The
// range gate (>= 20, on the 1st/95th percentile range) keeps blank or
// merely noisy crops unmeasured: a uniform crop has range 0, JPEG noise
// in a flat area far less than 20, while faint glyphs at 230 on white
// span 25 (faded print / light pencil at contrast 25 is plausible real
// input). The 1st percentile — not the 5th — is the gate's low end:
// faint text covering under 5% of the crop sits above the 5th
// percentile, so the old 5th-percentile gate never opened for it and the
// text was discarded entirely (M1, 2.4.38). A single dark pixel is under
// 1% of a crop over 100 px, so it cannot move the 1st percentile either —
// on a crop of 100 px or fewer 1 px is >= 1% and CAN move it (M1-F3,
// 2.4.40). The
// fallback threshold's text end is the nearest text-like mass in the
// first pass's direction — a cluster candidate, or a sub-cluster window
// when that is nearer (M1-F1, 2.4.40) — the 5th percentile
// cannot tell faint text from a dark element, so P5 is never trusted for
// it — and its background end is the histogram mode, not the 95th
// percentile (M1-F4). See fallbackThreshold. The old gate (>= 32 on the
// GLOBAL range) excluded exactly that, and the global range was itself
// noise-sensitive: a few JPEG-noise pixels could push it over 32 and
// trigger a retry whose midpoint was then set by noise extremes.
// Percentiles are robust to both.
// A retry attempt is kept only if its bands look like text (see the
// scoring in measureCrop); otherwise the first measurement stands. A
// retry whose bands merge into a blob spanning most of an axis (dense
// background texture counted as ink) is discarded instead — see
// bandStats. Returns { h, w, direction, profiles } with nulls when
// unmeasurable, as before.
//
// The retry also runs when the first pass measured something, but only a
// small fraction of an axis (SPARSE_BAND_COVERAGE): a black title bar, a
// rule, or a bold word can be the ONLY thing visible at the fixed 128
// threshold, and the glyph then reflects that element's band thickness,
// not the faint body text's — a thick title overestimates (no split when
// the faint body needs one), a thin rule underestimates (spurious split).
// Sparse bands are a minority element, so the adaptive re-measure runs
// and the two measurements are merged PER AXIS (the L1-LOW merge): each
// axis keeps the measurement that reads more bands — the retry wins ties,
// since it already won the band-structure contest — so a good axis the
// first pass measured is never discarded by a retry that only found the
// other one, and a lone title bar never out-votes the faint body text
// (see pickAxis in measureCrop).
const FAINT_RANGE_MIN = 20;
const SPARSE_BAND_COVERAGE = 0.15;
// Luminance clusters that hold a real mass of pixels (M2, 2.4.38,
// reworked 2.4.39). The mode bin is only a scan anchor — it is NOT
// trusted as the background, and it sets no polarity (M2-F1): on a
// grey-paper crop with a white margin the mode is the paper tone, the
// mean sits above it, and the old code scanned the wrong way, found the
// white margin, and measured the margin as "text". Instead the scan runs
// in BOTH directions from the mode and collects EVERY 8-bin window
// holding a real cluster — the faint band, the dark element, the margin
// — and each candidate is tried as a re-measure and scored on the bands
// it produces (see measureCrop). A single dark pixel, a 1px border, or a
// few JPEG-noise pixels never reach the floor; a real glyph band does
// even when it covers under 1% of the crop — the floor is max(16,
// 0.05% of the crop), so this also completes M1's sub-1% tail down to
// 0.05% (M1-F2) instead of stopping at the old 0.2%/64px floor, and the
// 16px floor (not 64px) keeps the sub-1% claim true on small crops
// (M2-F6). The windows overlap (stride 4, M2-F3): a cluster straddling a
// fixed 8-bin grid boundary was missed by the old aligned scan, which
// then fell through to the black bar. The cluster's luminance is the
// window's centroid, not its peak bin (M2-F6) — the peak is off by a few
// bins for a spread cluster. The scan starts FAINT_RANGE_MIN away from
// the mode: the anti-aliased fringe and JPEG noise hug the background,
// and a cluster nearer than that is below the contrast the gate measures
// anyway. Returns candidates ordered nearest the mode first, each
// { lum, bg, darkText } where darkText says which side of the mode the
// cluster sits on.
const CLUSTER_WINDOW = 8;
const CLUSTER_STRIDE = 4;
const CLUSTER_MIN_FRAC = 0.0005;
const CLUSTER_MIN_FLOOR = 16;
const CLUSTER_MAX_CANDIDATES = 8;
// Ink is read as the luminance band around a cluster (M2-F1): pixels
// within this many bins of the cluster centroid count as ink. A half-line
// threshold past a cluster midpoint counts the background region on the
// far side as ink; the band keeps only the cluster's own pixels.
const CLUSTER_BAND_HALF = 12;
// Background anchor for fallbackThreshold: the histogram peak.
// On an EXACT count tie the bin farther from 128 wins (M2-F6): the
// more extreme bin is the more likely background — a near-mid-grey
// peak is more likely ink or tone — and an exact tie is arbitrary
// anyway. Limit: this breaks exact ties only. A NEAR-tie between
// mid-range peaks (e.g. 100 vs 200, counts a few px apart) resolves
// by count alone — the near-50/50 bright-preference below only
// covers the extreme bins (0-32 / 223-255) — and a wrong anchor here
// feeds fallbackThreshold's background end, so a mid-range near-tie
// can still degenerate the fallback the way M1-F4 did. The
// tail-derived attempts in measureCrop are the backstop: they do not
// trust the mode alone.
function modeBin(hist) {
  let bg = 0, best = -1;
  for (let b = 0; b < 256; b++) {
    if (hist[b] > best || (hist[b] === best && Math.abs(b - 128) > Math.abs(bg - 128))) {
      best = hist[b]; bg = b;
    }
  }
  // Near-50/50 tie between the two extremes: the mode is arbitrary
  // between them, so prefer the brighter extreme as the anchor
  // (dark-on-light is the common case). The scan tries both directions
  // anyway, so this only orders the candidates (M2-F6).
  let darkBin = -1, darkCount = -1, brightBin = -1, brightCount = -1;
  for (let b = 0; b <= 32; b++) if (hist[b] > darkCount) { darkCount = hist[b]; darkBin = b; }
  for (let b = 223; b < 256; b++) if (hist[b] > brightCount) { brightCount = hist[b]; brightBin = b; }
  if (darkBin >= 0 && brightBin >= 0 && (bg === darkBin || bg === brightBin)
      && Math.min(darkCount, brightCount) >= 0.98 * Math.max(darkCount, brightCount)) {
    bg = brightBin;
  }
  return bg;
}
function clusterCandidates(profiles, n) {
  const { hist } = profiles;
  const bg = modeBin(hist);
  const minCount = Math.max(CLUSTER_MIN_FLOOR, Math.ceil(CLUSTER_MIN_FRAC * n));
  const found = [];
  for (const step of [-1, 1]) {
    // Window [lo, lo+7] in the light direction, [lo-7, lo] in the dark
    // direction; lo starts FAINT_RANGE_MIN from the mode and moves by
    // CLUSTER_STRIDE, so neighbouring windows overlap by 4 bins.
    for (let lo = bg + step * FAINT_RANGE_MIN; step < 0 ? lo >= 0 : lo <= 255; lo += step * CLUSTER_STRIDE) {
      let total = 0, weighted = 0;
      for (let k = 0; k < CLUSTER_WINDOW; k++) {
        const b = lo + step * k;
        if (b < 0 || b > 255) break;
        total += hist[b];
        weighted += b * hist[b];
      }
      if (total >= minCount) found.push({ lum: Math.round(weighted / total), bg, darkText: step < 0, count: total });
    }
  }
  // Overlapping windows report the same cluster twice: keep the heavier
  // window when two candidates on one side sit within a window of each
  // other, then order nearest the mode first.
  found.sort((a, b) => b.count - a.count);
  const kept = [];
  for (const c of found) {
    if (kept.some(k => k.darkText === c.darkText && Math.abs(k.lum - c.lum) <= CLUSTER_WINDOW)) continue;
    kept.push(c);
  }
  kept.sort((a, b) => Math.abs(a.lum - a.bg) - Math.abs(b.lum - b.bg));
  return kept.slice(0, CLUSTER_MAX_CANDIDATES);
}
// The luminance of the 8th pixel out from the background on one side
// (M1-F4): robust to a few outlier pixels, unlike the global extremum.
// Null when fewer than TAIL_MIN_PX pixels sit on that side at all.
const TAIL_MIN_PX = 8;
function tailEnd(hist, bg, step) {
  let cum = 0;
  for (let b = bg + step; step > 0 ? b < 256 : b >= 0; b += step) {
    cum += hist[b];
    if (cum >= TAIL_MIN_PX) return b;
  }
  return null;
}
// The top bin of the mass below the far extreme on one side of the
// background (M1-F4, 2.4.40; off-white fix, 2.4.41, M2): scan inward
// from the far extreme, skip the leading bins below the mass floor
// (off-white paper at 240 leaves bins 241-255 empty, dark paper at 15
// leaves bins 0-14 empty — the background mass must be skipped from
// where it actually sits, not from the extreme), skip the far peak
// itself (the background mass contiguous with the extreme), then return
// the first bin below it where the cumulative count reaches
// TAIL_MIN_PX. That is the top edge of the highest non-background mass
// on that side — the faint text's top when the mode is a dark element
// and the far extreme is the white background. When no second mass
// sits on that side, the outermost mass is the text itself extending
// to the extreme (there is no background mass there), so its far edge
// is returned when the mass is small; a large mass is background with
// no text beside it, so there is no tail to read and null is returned.
// Null when no such mass sits on that side.
const TAIL_BG_MASS_FRAC = 0.05;
function tailTopEnd(hist, bg, step) {
  let total = 0;
  for (let i = 0; i < hist.length; i++) total += hist[i];
  // Skip leading bins below the mass floor from the far extreme.
  let b = step > 0 ? 255 : 0;
  while ((step > 0 ? b > bg : b < bg) && hist[b] < TAIL_MIN_PX) b -= step;
  if (step > 0 ? b <= bg : b >= bg) return null;
  // The far edge of the outermost mass (farthest from the background),
  // and the mass itself: the far-side background peak.
  const outer = b;
  let mass = 0;
  while ((step > 0 ? b > bg : b < bg) && hist[b] >= TAIL_MIN_PX) { mass += hist[b]; b -= step; }
  // The first bin inward holding TAIL_MIN_PX pixels cumulatively: the
  // faint text's far edge.
  let cum = 0;
  for (; step > 0 ? b > bg : b < bg; b -= step) {
    cum += hist[b];
    if (cum >= TAIL_MIN_PX) return b;
  }
  // No second mass: the outermost mass is the only thing on this side.
  // Text that triggers a retry is sparse, so its mass is a small share
  // of the crop, while a background region is the dominant mass on its
  // side — and either way it is the only thing there is to read, so
  // the separator is coarse, not tuned: below it the mass is read as
  // text, above it there is no tail to read.
  return mass < TAIL_BG_MASS_FRAC * total ? outer : null;
}
// The first bin from the far extreme inward holding at least
// TAIL_MIN_PX pixels cumulatively (M1-F4, 2.4.40): the far end of the
// histogram tail on one side of the background. Null when fewer than
// TAIL_MIN_PX pixels sit on that side at all.
function farTailEnd(hist, bg, step) {
  let cum = 0;
  const start = step > 0 ? 255 : 0;
  for (let b = start; step > 0 ? b > bg : b < bg; b -= step) {
    cum += hist[b];
    if (cum >= TAIL_MIN_PX) return b;
  }
  return null;
}
// The centroid of the nearest 8-bin window holding at least TAIL_MIN_PX
// pixels, scanning outward from the background in one direction (M1-F1,
// 2.4.40): a diffuse faint tail holds too few pixels per window for a
// cluster candidate, but its nearest window still holds a real mass of
// text pixels. Same scan shape as clusterCandidates (start
// FAINT_RANGE_MIN from the mode so the anti-aliased fringe hugging the
// background is not mistaken for text, stride 4), only the floor is
// TAIL_MIN_PX instead of the cluster floor. Null when no window on that
// side holds that many pixels.
function nearestWindowCentroid(hist, bg, step) {
  for (let lo = bg + step * FAINT_RANGE_MIN; step < 0 ? lo >= 0 : lo <= 255; lo += step * CLUSTER_STRIDE) {
    let total = 0, weighted = 0;
    for (let k = 0; k < CLUSTER_WINDOW; k++) {
      const b = lo + step * k;
      if (b < 0 || b > 255) break;
      total += hist[b];
      weighted += b * hist[b];
    }
    if (total >= TAIL_MIN_PX) return Math.round(weighted / total);
  }
  return null;
}
// The percentile fallback's threshold (M1, reworked 2.4.39). The text
// end is the nearest cluster in the first pass's direction when one
// exists (M1-F1) — the 5th percentile cannot tell faint text from a
// dark element: a black bar covering 1-5% drags P5 to black, so a P5
// midpoint measures the bar, not the faint text, while the cluster
// nearest the background IS the faint text — else the 1st percentile
// for dark text, or the tail end for light text (M1-F4). The background
// end is the histogram mode, not the 95th percentile, which is only the
// bright end for dark-on-light crops; on an inverted crop P95 IS the
// dark background, so a P95 midpoint degenerates to 0. Returns
// { threshold, darkText } or null when the ends coincide (no usable
// threshold — the gate already shut uniform crops).
function fallbackThreshold(profiles, candidates) {
  const { lumP1, lumP95, lumMean, hist } = profiles;
  const bg = modeBin(hist);
  const firstDark = lumMean >= 128;
  const dirCands = candidates.filter(c => (c.lum < bg) === firstDark);
  // The text end is the NEAREST text-like mass in the first-pass
  // direction, whether it holds a full cluster or only a sub-cluster
  // window: the nearest in-direction candidate, or the nearest 8-bin
  // window holding >= TAIL_MIN_PX pixels. A large dark element is a
  // candidate (a 6% black bar holds far more than the cluster floor),
  // so "no candidate exists" is the wrong test — in probe D the bar is
  // the only candidate and the old code trusted it, measuring the bar
  // (h=60) while the diffuse faint text, nearer the mode but below the
  // cluster floor, was never read. The window scan finds the faint
  // text at ~24 bins from the mode; the bar sits ~255 away. When the
  // candidate is the nearer mass it still wins (a tie keeps it), so
  // the plain-text, K, D2 and P2 cases are unchanged.
  let textEnd = null;
  if (dirCands.length) textEnd = dirCands[0].lum;
  const windowEnd = nearestWindowCentroid(hist, bg, firstDark ? -1 : 1);
  if (windowEnd !== null && (textEnd === null || Math.abs(windowEnd - bg) < Math.abs(textEnd - bg))) {
    textEnd = windowEnd;
  }
  if (textEnd === null) {
    // No candidate and no window: the old percentile/tail fallback.
    // lumP1 is 0 whenever a dark element covers > 1% of the crop, so
    // it measures the dark element, not the faint text — but with no
    // window at all there is no faint text to find either.
    if (firstDark) textEnd = lumP1;
    else textEnd = tailEnd(hist, bg, 1) ?? lumP95;
  }
  if (textEnd === null || Math.abs(textEnd - bg) < FAINT_RANGE_MIN) {
    const tail = tailEnd(hist, bg, firstDark ? -1 : 1);
    if (tail === null || Math.abs(tail - bg) < FAINT_RANGE_MIN) return null;
    textEnd = tail;
  }
  return { threshold: (bg + textEnd) / 2, darkText: textEnd < bg };
}
function measureCrop(rgba, w, h) {
  const read = (profiles) => {
    const row = profiles.total ? bandStats(profiles.rowFrac) : { glyph: null, coverage: 0, maxFrac: 0, count: 0 };
    const col = profiles.total ? bandStats(profiles.colFrac) : { glyph: null, coverage: 0, maxFrac: 0, count: 0 };
    const direction = profiles.total ? profileDirection(profiles.rowFrac, profiles.colFrac, w, h) : null;
    return { h: row.glyph, w: col.glyph, direction, profiles, row, col };
  };
  // Per axis, merge the first pass with the retry that won the
  // band-structure contest in measureCrop. A measurement is valid when
  // it found a band whose largest band is not a merged blob (see
  // bandStats). The retry wins when it reads at least as many bands as
  // the first pass — a title bar alone (1 band) must lose to the faint
  // body text, and a thin rule alone must lose to the text (M2-F4) —
  // and on a tie it still wins: it already beat every other attempt on
  // band structure, so its glyph is the trusted one, and coverage alone
  // would keep the bar, whose one thick band out-covers several thin
  // text bands. Only when the first pass reads MORE bands (dark body
  // text the retry's band-ink missed) does it keep its glyph.
  // A bandStats measurement is valid when it kept a band at all (2.4.41,
  // M1): bandStats keeps bands up to MAX_KEPT_BAND_FRAC of the axis, so
  // validity is maxFrac < MAX_KEPT_BAND_FRAC, not <= 0.5 — the old 0.5
  // gate dropped kept bands (0.5-0.85) in pickAxis, scoreOf and
  // mergeAxis, so a 70px title the first pass measured was lost through
  // the retry merge (probe A1). The 0.85 bound itself is unchanged: a
  // band spanning >= 85% of its axis is a region, not a glyph, and
  // bandStats never keeps it — keeping the bound keeps the retry alive
  // for the M1-F4 case (a 60% black bar + white margin must still
  // re-measure the faint text beside it) and for the tight single band
  // L2 exempts in bandStats (probe H4: an 88% bar + faint text must
  // still give h=30, not the bar).
  const validBand = (s) => s.glyph !== null && s.maxFrac < MAX_KEPT_BAND_FRAC;
  // A band is corroborated as text only if the perpendicular axis
  // shows glyph structure (2.4.41, N6b): a real text line's columns
  // are its glyphs, so the perpendicular axis holds several bands —
  // or none, when dense glyphs wipe it (see loneBandCondemned) — but
  // a single perpendicular band much narrower than this band is a
  // bar, not a glyph column: the N6b bar reads a 540px row band
  // corroborated only by its own 40px width (13.5x), while the A1
  // title's 70px row band has 3 glyph columns and the A3 title's
  // 350px band has 6, so neither is touched. The span guard keeps
  // the aspect test from false-positiving on real text (round-3
  // N6b): a band spanning less than half its axis cannot be a bar
  // crossing the crop — the same 0.5 line bandStats already uses —
  // so the aspect test only condemns a band that both spans >= half
  // its axis and is far longer than the perpendicular glyph is wide.
  // That saves a lone narrow glyph ('l', 30x6 in a 200 crop,
  // maxFrac 0.15) and a vertical column of narrow glyphs (30x7,
  // 4.29:1, past the 4x cap — narrow Latin glyphs l/i/1/! are
  // routinely 4-6:1 tall, so the old "Latin at most ~3:1" claim
  // does not hold), while the N6b bar (540px, maxFrac 0.6, 13.5:1)
  // is still condemned. The round-3 count guard (count >= 2) is
  // gone (round-4): bandStats keeps only bands <= 0.5x the axis
  // except single-band fallbacks, so count >= 2 already implies
  // maxFrac <= 0.5 and the span guard covers it — the count guard's
  // only independent effect was at exactly maxFrac == 0.5, where it
  // saved a segmented bar (two-segment bar 450+350x40, largest
  // segment exactly half the axis, read w=350; now null).
  // Known limit (round-4, accepted, not chased): the span guard
  // also exempts a SHORT thick bar that spans less than half its
  // axis — a 300x40 bar in 900x900 reads w=300, a dashed bar
  // (3x 200x20) reads w=200 — because nothing below half the axis
  // tells a short bar from a lone narrow glyph, which the guard
  // exists to save. It is contained, not fixed: a bar alone never
  // reaches the split (preSplitPlan consults only the split-axis
  // glyph, and a bar-dominated crop's split lands on the bar's short
  // axis, so the wrong long-axis value is never read), and a bar
  // beside real text still loses to it — the combined fallback
  // attempt reads bar+glyph together and out-bands the bar-only
  // attempt in the retry contest (bar + one faint 30x30 glyph
  // still gives h=30 w=30). The remaining accepted casualty is a
  // lone very tall thin glyph in a tight crop ('|' spanning >= half
  // its axis): with no other ink there is nothing to tell it from
  // a bar. The same ambiguity condemns FLAT giant glyphs at exactly
  // maxFrac 0.5 (round-4 F1, accepted, not chased): two 450x80 +
  // 350x80 glyphs read h=80 w=null, because the aspect test cannot
  // tell a 5.6:1 glyph pair from bar segments, and any exemption at
  // exactly 0.5 would re-save the C1 segmented bar too. h survives,
  // a 2-glyph crop never hits the ceiling path, and preSplitPlan
  // falls back benignly on a null split-axis glyph.
  // This is a contest-level check, not a gate: a per-attempt gate
  // cannot tell the A1 title (70px, 0.58 of its axis) from the N6b
  // bar (540px, 0.6 of its axis) — both are single kept bands at
  // ~0.6 — but their perpendicular structure differs.
  const BAR_ASPECT_MAX = 4;
  const bandCorroborated = (s, other) => {
    if (!validBand(s)) return false;
    if (s.maxFrac < MAX_GLYPH_BAND_FRAC) return true;
    if (other.count !== 1 || other.glyph === null) return true;
    return s.glyph <= BAR_ASPECT_MAX * other.glyph;
  };
  const pickAxis = (a, b) => {
    const validA = validBand(a);
    const validB = validBand(b);
    if (validA && validB) return b.count >= a.count ? b : a;
    if (validB) return b;
    if (validA) return a;
    return { glyph: null, coverage: 0, maxFrac: 0, count: 0 };
  };
  const first = read(inkProfile(rgba, w, h));
  const sparse = first.row.coverage < SPARSE_BAND_COVERAGE || first.col.coverage < SPARSE_BAND_COVERAGE;
  const needRetry = first.h === null || first.w === null || sparse;
  // The cluster opens the gate too: faint text under 1% of the crop
  // reaches no percentile, but its window still holds a real cluster.
  // The tail opens it as well (M1-F4): on an inverted crop the faint
  // text can sit above every percentile (P95 is the black background),
  // so neither the percentile range nor any cluster range opens the
  // gate; a real tail of >= TAIL_MIN_PX pixels >= FAINT_RANGE_MIN from
  // the mode does.
  const candidates = needRetry ? clusterCandidates(first.profiles, w * h) : [];
  const clusterRange = candidates.reduce((m, c) => Math.max(m, Math.abs(c.bg - c.lum)), 0);
  const bg = modeBin(first.profiles.hist);
  const tailRange = [tailEnd(first.profiles.hist, bg, -1), tailEnd(first.profiles.hist, bg, 1)]
    .reduce((m, e) => e === null ? m : Math.max(m, Math.abs(e - bg)), 0);
  if (!needRetry || (first.profiles.lumP95 - first.profiles.lumP1 < FAINT_RANGE_MIN && clusterRange < FAINT_RANGE_MIN && tailRange < FAINT_RANGE_MIN)) {
    return first;
  }
  // A retry attempt is scored on the bands it produces, not on the
  // threshold that produced it (M2-F1/F5): valid axes first — a
  // threshold that reads glyph-like bands on both axes beats one that
  // only reads a rule or a background region — then text-band count
  // (bars and background regions excluded — see textBands), then
  // whether its ink fills its rows/cols (a bar or a tone block fills
  // them; text does not), then the smaller glyph (a thick band is a bar
  // or the background, not the body text — M2-F4), then coverage.
  // "Greater coverage wins" systematically rewarded the retry for
  // counting non-text ink (the white margin in M2-F1, the stripes in
  // M2-F3), so coverage is only the last tie-break, between attempts
  // that already read text structure.
  const maxFracOf = (arr) => {
    let m = 0;
    for (let i = 0; i < arr.length; i++) if (arr[i] > m) m = arr[i];
    return m;
  };
  // The bands bandStats keeps on this profile: bands <= 50% of the
  // axis, or the largest band alone when all would be dropped and it
  // is below 85% of the axis — or a single tight band past 85% when
  // the crop is tight around it (see bandStats, 2.4.41 L2) — the
  // density/ink tests below must judge the same bands bandStats kept,
  // not the raw spans, or a dropped bar would condemn the faint text
  // beside it.
  const keptBandSpans = (frac) => {
    const spans = inkBandSpans(frac, frac.length);
    const kept = spans.filter(s => s.len <= MAX_GLYPH_BAND_FRAC * frac.length);
    if (kept.length) return kept;
    if (!spans.length) return [];
    // Mirror bandStats (2.4.41, L2): a single tight band is kept past
    // the 85% cap when the crop is tight around it (no sub-threshold
    // run of MIN_BAND_PX or more anywhere).
    if (spans.length === 1) {
      let longestGap = 0, gap = 0;
      for (let i = 0; i < frac.length; i++) {
        if (frac[i] > INK_BAND_THRESHOLD) gap = 0;
        else if (++gap > longestGap) longestGap = gap;
      }
      if (longestGap < MIN_BAND_PX) return spans;
    }
    const largest = Math.max(...spans.map(s => s.len));
    if (largest >= MAX_KEPT_BAND_FRAC * frac.length) return [];
    return [spans.find(s => s.len === largest)];
  };
  // Longest run of consecutive entries holding >= 2 ink pixels
  // (M2-F2): a glyph is at most about as wide as it is tall, so a
  // lone band whose ink runs much wider than the band is thick is a
  // rule, a dash, or a blob — not a line of glyphs. The >= 2px floor
  // is the same noise floor as inkSpan: a single stray pixel must
  // not extend a run. Density cannot separate them — a genuine
  // single faint line covers 60% of its rows while a 50%-duty dashed
  // rule covers 50% — and neither can the other axis's inked
  // fraction: a 30px rule's columns are 100% inked, exactly like a
  // dense line's. The run width can: the line's runs are its glyphs
  // (6px on a 10px band, 29px on a 30px dense line, 2px on a 4px
  // faint band), the rule's runs are its dashes (20px on a 4px band,
  // 400px on a 30px band) or its whole width.
  const maxInkRun = (frac, perpLen) => {
    let best = 0, run = 0;
    for (let i = 0; i < frac.length; i++) {
      if (frac[i] * perpLen >= 2) { run++; if (run > best) best = run; }
      else run = 0;
    }
    return best;
  };
  // Total ink pixels inside the kept bands (M1-F2).
  const keptBandInk = (frac, axisLen) => {
    let n = 0;
    for (const s of keptBandSpans(frac)) {
      for (let i = s.start; i < s.start + s.len; i++) n += frac[i] * axisLen;
    }
    return n;
  };
  // Extent, along the other axis, of the entries holding >= 2 ink
  // pixels, as a fraction of that axis (M1-F2): a single stray pixel
  // must not extend the span. A smudge spans a few percent; a text
  // line spans most of the axis.
  const inkSpan = (frac, perpLen) => {
    let first = -1, last = -1;
    for (let i = 0; i < frac.length; i++) {
      if (frac[i] * perpLen >= 2) { if (first < 0) first = i; last = i; }
    }
    return first < 0 ? 0 : (last - first + 1) / frac.length;
  };
  // Bands that are real text on one axis: a band whose rows/cols are
  // ~fully ink is a bar, a rule, or a background region, not a text
  // line — it must not inflate an attempt's band count. The percentile
  // fallback counts the title bar as a band and out-counts the
  // faint-text attempt 2-1, and then q90 lands on the bar (K: h=18
  // instead of 30). Text bands never fill their rows/cols.
  const textBands = (frac) => {
    let n = 0;
    for (const s of inkBandSpans(frac, frac.length)) {
      let m = 0;
      for (let i = s.start; i < s.start + s.len; i++) if (frac[i] > m) m = frac[i];
      if (m < 0.85) n++;
    }
    return n;
  };
  // Total ink pixels inside the text bands on one axis (M2-F3/F5):
  // the same spans textBands counts, weighted by their ink. Two
  // attempts can tie on band count while reading very different
  // amounts of text — a body dominates a caption by pixel mass — so
  // the mass breaks the tie before the smaller-glyph rule. It must
  // stay AFTER the band count: a thick title band holds more ink
  // than the faint body beside it, and mass-before-bands would pick
  // the title over the body.
  const textBandMass = (frac, axisLen) => {
    let n = 0;
    for (const s of inkBandSpans(frac, frac.length)) {
      let m = 0;
      for (let i = s.start; i < s.start + s.len; i++) if (frac[i] > m) m = frac[i];
      if (m >= 0.85) continue;
      for (let i = s.start; i < s.start + s.len; i++) n += frac[i] * axisLen;
    }
    return n;
  };
  const scoreOf = (m) => {
    const rowOk = bandCorroborated(m.row, m.col);
    const colOk = bandCorroborated(m.col, m.row);
    const glyphs = [m.row.glyph, m.col.glyph].filter(g => g !== null);
    return {
      axes: (rowOk ? 1 : 0) + (colOk ? 1 : 0),
      bands: (rowOk ? textBands(m.profiles.rowFrac) : 0) + (colOk ? textBands(m.profiles.colFrac) : 0),
      fullSpan: (rowOk && maxFracOf(m.profiles.rowFrac) >= 0.85)
        || (colOk && maxFracOf(m.profiles.colFrac) >= 0.85),
      mass: (rowOk ? textBandMass(m.profiles.rowFrac, m.profiles.colFrac.length) : 0)
        + (colOk ? textBandMass(m.profiles.colFrac, m.profiles.rowFrac.length) : 0),
      glyph: glyphs.length ? Math.min(...glyphs) : Infinity,
      coverage: (rowOk ? m.row.coverage : 0) + (colOk ? m.col.coverage : 0),
    };
  };
  // Two masses within 25% of each other are a tie on mass — the
  // smaller glyph decides, as before. A mass of 0 against a positive
  // mass is not a tie: the attempt that reads text beats the one
  // that reads only bars or background (P11's stripes hold 0
  // text-band mass).
  const MASS_TIE_RATIO = 1.25;
  const massCmp = (a, b) => {
    if (a === b) return 0;
    const lo = Math.min(a, b), hi = Math.max(a, b);
    if (lo === 0 || hi / lo >= MASS_TIE_RATIO) return a > b ? 1 : -1;
    return 0;
  };
  const betterScore = (a, b) => {
    if (a.axes !== b.axes) return a.axes > b.axes;
    if (a.bands !== b.bands) return a.bands > b.bands;
    if (a.fullSpan !== b.fullSpan) return !a.fullSpan;
    const mc = massCmp(a.mass, b.mass);
    if (mc !== 0) return mc > 0;
    if (a.glyph !== b.glyph) return a.glyph < b.glyph;
    return a.coverage > b.coverage;
  };
  // A lone band (one band on one axis, none on the other) is text
  // only if its own ink says so (M1-F2 / M2-F2 / M2-F1 LOW). The old
  // test — condemn a lone band only when its rows are ~fully ink —
  // let every gapped or short rule through the escape hatch meant to
  // save lone text lines, and let small contiguous smudges through
  // too. A lone band is condemned when its ink runs along the other
  // axis much wider than the band is thick (a rule, a dash, or a
  // blob — a glyph is at most about as wide as it is tall), or when
  // it has too little ink over too little of the axis (a tone
  // fragment / small grey smudge: < max(180, 0.1% of the crop) ink
  // pixels and < half the axis spanned). A dense single line whose
  // glyph columns leave < 3px gaps needs no exception here: its
  // column profile is 94% inked, so bandStats' texture discard wipes
  // the whole column axis and no column band survives — but its ink
  // runs are its glyphs (29px on a 30px band), so the run test keeps
  // it, while a 30px rule's runs are its whole width (400px).
  // Multi-band cases are exempt: they have bands on the other axis,
  // so this test never applies.
  const LONE_BAND_RUN_MULT = 2;
  const LONE_BAND_MIN_INK = 180;
  const LONE_BAND_MIN_INK_FRAC = 0.001;
  const LONE_BAND_MIN_SPAN = 0.5;
  const loneBandCondemned = (m, axis) => {
    const a = axis === 'row' ? m.row : m.col;
    const b = axis === 'row' ? m.col : m.row;
    if (a.glyph === null || a.count >= 2 || b.count > 0) return false;
    const aFrac = axis === 'row' ? m.profiles.rowFrac : m.profiles.colFrac;
    const bFrac = axis === 'row' ? m.profiles.colFrac : m.profiles.rowFrac;
    const axisLen = axis === 'row' ? m.profiles.colFrac.length : m.profiles.rowFrac.length;
    const perpLen = axis === 'row' ? m.profiles.rowFrac.length : m.profiles.colFrac.length;
    // Rule / dash / blob (M2-F2): the ink runs much wider than the
    // band is thick.
    const thickness = keptBandSpans(aFrac).reduce((t, s) => Math.max(t, s.len), 0);
    if (maxInkRun(bFrac, perpLen) > LONE_BAND_RUN_MULT * thickness) return true;
    // Smudge (M1-F2): too little ink over too little of the axis.
    const cropPx = m.profiles.rowFrac.length * m.profiles.colFrac.length;
    const minInk = Math.max(LONE_BAND_MIN_INK, Math.ceil(LONE_BAND_MIN_INK_FRAC * cropPx));
    if (keptBandInk(aFrac, axisLen) < minInk && inkSpan(bFrac, perpLen) < LONE_BAND_MIN_SPAN) return true;
    return false;
  };
  const filterRetry = (m) => {
    const row = loneBandCondemned(m, 'row') ? { ...m.row, glyph: null } : m.row;
    const col = loneBandCondemned(m, 'col') ? { ...m.col, glyph: null } : m.col;
    return { ...m, h: row.glyph, w: col.glyph, row, col };
  };
  let best = null, bestScore = null;
  const consider = (m) => {
    const f = filterRetry(m);
    const s = scoreOf(f);
    if (s.axes === 0) return;
    if (!bestScore || betterScore(s, bestScore)) { best = f; bestScore = s; }
  };
  // One attempt per cluster candidate, reading band ink around the
  // cluster (M2-F1/F3). The percentile midpoint (M1's fallback) is one
  // more scored attempt, not the default the cluster overrides
  // (M2-F5): it wins only if its bands score better than every cluster
  // attempt, and it is the only attempt when no cluster exists.
  // All attempts share ONE inkProfiles call (R5): they differ only in
  // the ink predicate, so one scan serves the whole retry.
  const retrySpecs = candidates.map(cand => {
    const lo = Math.max(0, cand.lum - CLUSTER_BAND_HALF);
    const hi = Math.min(255, cand.lum + CLUSTER_BAND_HALF);
    return { threshold: 128, darkText: null, range: [lo, hi] };
  });
  // (M1-F4, 2.4.40) Two more scored attempts, so the fallback never
  // has to trust the nearest cluster alone:
  //  - the cluster-ignoring fallback: the tail end in the first-pass
  //    direction against the mode (what fallbackThreshold returns when
  //    no candidate exists). When the nearest candidate is a large
  //    full-span element (a 40% black bar), this reads the faint text
  //    beside it instead of the bar. It duplicates the fallback when
  //    the fallback already took the window/tail end, and is scored
  //    like any other attempt, so the duplicate is harmless.
  //  - the tail-band attempt: ink read as the luminance band covering
  //    the tail mass on either side of the mode (its near edge from
  //    tailEnd, its far edge from tailTopEnd, widened by
  //    CLUSTER_BAND_HALF, and kept below the far extreme so the
  //    background peak itself never counts). When the mode itself is a
  //    dark element (a 60% black bar), the tail mass between the bar
  //    and the white background IS the faint text, and this band reads
  //    it without the bar and without the white — which no half-line
  //    threshold can do (any threshold below the faint also counts the
  //    bar, any threshold above it counts the white). A threshold
  //    between the tail's bottom edge and white was tried first: it
  //    cuts a diffuse faint band (180-235) partway, fragments it, and
  //    the fragments out-count the true bands. The dark-side mirror
  //    is included by the same loop: its band likewise reads only the
  //    tail mass (a 40% bar's faint text beside it), never the bar.
  {
    const { hist, lumMean } = first.profiles;
    const firstDark = lumMean >= 128;
    const tailTextEnd = tailEnd(hist, bg, firstDark ? -1 : 1);
    if (tailTextEnd !== null && Math.abs(tailTextEnd - bg) >= FAINT_RANGE_MIN) {
      retrySpecs.push({ threshold: (bg + tailTextEnd) / 2, darkText: tailTextEnd < bg, range: null });
    }
    for (const step of [1, -1]) {
      const nearEdge = tailEnd(hist, bg, step);
      const farEdge = tailTopEnd(hist, bg, step);
      const farExtreme = farTailEnd(hist, bg, step);
      if (nearEdge === null || farEdge === null) continue;
      const top = Math.max(nearEdge, farEdge);
      const lo = Math.max(0, Math.min(nearEdge, farEdge) - CLUSTER_BAND_HALF);
      let hi = top + CLUSTER_BAND_HALF;
      if (farExtreme !== null && farExtreme > top) hi = Math.min(hi, farExtreme - 1);
      hi = Math.min(255, hi);
      if (hi < lo) continue;
      retrySpecs.push({ threshold: 128, darkText: null, range: [lo, hi] });
    }
  }
  {
    const fb = fallbackThreshold(first.profiles, candidates);
    if (fb) retrySpecs.push({ threshold: fb.threshold, darkText: fb.darkText, range: null });
  }
  for (const profile of inkProfiles(rgba, w, h, retrySpecs)) consider(read(profile));
  if (!best) return first;
  // Merge per axis. Where the first pass measured nothing, a retry axis
  // is trusted only if it reads text structure: bands on the other axis
  // too, or ink that does not fill its rows/cols (M2-F2/F4 — a tone
  // block or a set of stripes spans the axis and fills it; text does
  // not). Where both measured, the old coverage rule stands: the retry
  // reaching this point already won the band-structure contest, so its
  // coverage no longer rewards non-text ink.
  const rowOk = bandCorroborated(best.row, best.col);
  const colOk = bandCorroborated(best.col, best.row);
  const mergeAxis = (f, b, otherOk, profFrac, otherProfFrac, firstOther, bestOther) => {
    const validF = bandCorroborated(f, firstOther);
    const validB = bandCorroborated(b, bestOther);
    if (validF && validB) return pickAxis(f, b);
    if (validB) {
      // A lone retry band counts only if its ink runs are glyph-wide
      // (same test as filterRetry — see loneBandCondemned): the raw
      // profile maximum is the wrong test here, because a band
      // bandStats dropped still inflates it, and a 30px rule's other
      // axis is 100% inked, exactly like a dense line's.
      const thickness = keptBandSpans(profFrac).reduce((t, s) => Math.max(t, s.len), 0);
      if (otherOk || maxInkRun(otherProfFrac, profFrac.length) <= LONE_BAND_RUN_MULT * thickness) return b;
      return { glyph: null, coverage: 0, maxFrac: 0, count: 0 };
    }
    if (validF) return f;
    return { glyph: null, coverage: 0, maxFrac: 0, count: 0 };
  };
  const row = mergeAxis(first.row, best.row, colOk, best.profiles.rowFrac, best.profiles.colFrac, first.col, best.col);
  const col = mergeAxis(first.col, best.col, rowOk, best.profiles.colFrac, best.profiles.rowFrac, first.row, best.row);
  const useRetry = row === best.row || col === best.col;
  // The profile handed down is the UNION of the first pass and the
  // winning retry (mergeInkProfiles): the retry's narrow band omits
  // the dark ink the fixed threshold saw, so children inheriting the
  // retry profile alone lose the bars and split on the faint glyph
  // where the bars said not to (t237 l1-m1b). The glyph/direction
  // above still come from the per-axis merge; only the inherited ink
  // map is the union.
  return {
    h: row.glyph, w: col.glyph,
    direction: useRetry ? best.direction : first.direction,
    profiles: useRetry ? mergeInkProfiles(first.profiles, best.profiles) : first.profiles,
    row, col,
  };
}

// Glyph size measured from the image itself: the 90th percentile of the
// ink-band thicknesses along each axis. For horizontal writing the row
// bands are text lines, so their thickness is the glyph height; for
// vertical writing the column bands are the glyph width. The 90th
// percentile — not the median — because a real crop's bands are a mix of
// full text lines and thin fragments (dots, partial overlaps, bubble
// outlines): on the p07 baseline page the median of a one-line vertical
// bubble is 4px (fragments) while its glyphs are 18px, so the median
// split it pointlessly and duplicated the seam. The 90th percentile lands
// on a real line (p07 blocks 0/12: 23/18px, true ~22-25/18px) while staying
// below the rare merged band (p04 block 2: 33px, true ~32px; its one
// 42px merged band stays above the 90th percentile). Returns { h, w,
// direction } with nulls when unmeasurable (no ink bands — blank crop, or
// text too faint even for the adaptive re-measure in measureCrop).
// Exported for the harness tests (no src/ caller; audit L7).
export function estimateGlyphPx(rgba, w, h) {
  const m = measureCrop(rgba, w, h);
  return { h: m.h, w: m.w, direction: m.direction };
}

// Ink-projection direction detection (2026-12-03). The aspect heuristic in
// splitAxisFor fails for roughly-square crops: a horizontal Japanese profile
// block (596x536) is wider than tall, so it is misread as vertical writing
// and split on x, which cuts every line in half and scrambles the reading
// order. Read the direction from the image instead (see profileDirection).
// Ink is dark-on-light or light-on-dark depending on the crop's mean
// luminance, so inverted text still works.
function projectionAxis(rgba, w, h) {
  const { rowFrac, colFrac, total } = inkProfile(rgba, w, h);
  if (total === 0) return null;
  return profileDirection(rowFrac, colFrac, w, h);
}

// Split axis for a PRE-split, decided from the image alone — no decode has
// run yet, so no text (and no filler) exists to detect a language from.
// `forced` wins; else the ink projection from the already-measured
// profiles (no second scan); else the caller's reliable language setting
// (an explicit source language, never 'auto'); else the long axis, which
// always reduces the worst downscale.
function preSplitAxis(profiles, w, h, lang, forced) {
  if (forced === 'x' || forced === 'y') return forced;
  const proj = profiles.total ? profileDirection(profiles.rowFrac, profiles.colFrac, w, h) : null;
  if (proj) return proj;
  if (lang !== 'auto') return splitAxisFor(w, h, lang, null).axis;
  return h >= w ? 'y' : 'x';
}

// Pre-split decision (item 7): returns { axis, profile } when this crop needs
// splitting before any decode, else null. `profile` is the ink-fraction
// profile along the split axis (rowFrac for a y-split, colFrac for an
// x-split), for the children to slice — see ocrChunked. The glyph size
// along the split axis is what matters — a y-split doubles model glyph
// height, an x-split doubles model glyph width, so the trigger measures
// the glyph on the axis the split improves and compares it against one
// ViT patch (14 model px). When glyphs cannot be measured (no ink bands),
// falls back to the old min-side rule rather than inventing a split.
function preSplitPlan(rgba, w, h, lang, forced, axisProfile = null) {
  // Axis: forced (from the parent split) needs no measurement at all.
  // Otherwise one measureCrop serves both the axis decision and the
  // glyph estimate below — the old code scanned once for the axis
  // (preSplitAxis -> projectionAxis) and once for the glyphs.
  let measured = null;
  let axis;
  if (forced === 'x' || forced === 'y') {
    axis = forced;
  } else {
    measured = measureCrop(rgba, w, h);
    axis = preSplitAxis(measured.profiles, w, h, lang, null);
  }
  const len = axis === 'x' ? w : h;
  if (len < MIN_CHUNK_PX * 2) return null; // too small to split usefully
  // Glyph on the split axis: the inherited profile slice is exact — a
  // y-split child's row profile IS the parent's row-fraction slice (same
  // rows, same width), so no re-scan. Only when there is no slice, or
  // the slice has no bands (parent split on the min-side fallback),
  // measure this crop directly. The same applies when the slice's bands
  // cover only a small fraction of the slice (SPARSE_BAND_COVERAGE):
  // the parent's threshold was chosen for the parent's ink mix, not the
  // child's — a slice holding one black title bar and faint body text
  // would otherwise trust the bar's thickness and never re-measure.
  let glyph, profile;
  if (axisProfile) {
    const slice = bandStats(axisProfile);
    glyph = slice.glyph;
    profile = axisProfile;
    if (glyph == null || slice.coverage < SPARSE_BAND_COVERAGE) {
      measured = measureCrop(rgba, w, h);
      glyph = axis === 'x' ? measured.w : measured.h;
      profile = axis === 'x' ? measured.profiles.colFrac : measured.profiles.rowFrac;
    }
  } else {
    if (!measured) measured = measureCrop(rgba, w, h);
    glyph = axis === 'x' ? measured.w : measured.h;
    profile = axis === 'x' ? measured.profiles.colFrac : measured.profiles.rowFrac;
  }
  if (glyph != null) {
    if (glyph * BABERU_IMG / len >= VIT_PATCH_PX) return null;
    return { axis, profile };
  }
  if (Math.min(w, h) > PRE_SPLIT_MIN_SIDE) return { axis, profile: null };
  return null;
}

// The two halves' axis profiles, sliced from the node's own profile
// along the split axis. splitHalves cuts the same ranges (see
// splitRanges), so each slice is exactly the child's profile on that
// axis — no scan at the child. Null when the node has no profile
// (min-side fallback split): the child then measures itself.
function childAxisProfiles(profile, len) {
  if (!profile) return [null, null];
  const { mid, ov } = splitRanges(len);
  return [profile.subarray(0, mid + ov), profile.subarray(mid - ov, len)];
}

// Stacking axis for a split, preferring the image's own ink structure and
// falling back to splitAxisFor's aspect heuristic when the projection is
// ambiguous. `forced` ('x'/'y') still wins outright. `profiles` (optional)
// is a precomputed inkProfiles result for this crop — the ceiling path
// passes its own scan so the axis decision costs no second scan.
function stackAxisFor(rgba, w, h, lang, forced, profiles = null) {
  if (forced === 'x' || forced === 'y') return splitAxisFor(w, h, lang, forced);
  const proj = profiles
    ? (profiles.total ? profileDirection(profiles.rowFrac, profiles.colFrac, w, h) : null)
    : projectionAxis(rgba, w, h);
  if (proj === 'y') return { axis: 'y', rightFirst: false };
  if (proj === 'x') return { axis: 'x', rightFirst: lang === 'ja' || lang === 'auto' };
  return splitAxisFor(w, h, lang, forced);
}

// Comparison key for the seam: case-insensitive, internal whitespace runs
// collapsed. Deliberately does NOT trim — trimming would let an off-by-one
// window (leading space on one side, trailing space on the other) compare equal
// and then splice at the wrong offset. Whitespace differences at the seam
// therefore fall through to the conservative space-join below.
const overlapNorm = s => s.toUpperCase().replace(/\s+/g, ' ');

// Levenshtein edit distance (two-row DP). Used only on short strings
// (<= 40 chars) for the seam-overlap measurement below.
function editDistance(a, b) {
  let prev = new Array(b.length + 1), cur = new Array(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;
  for (let i = 1; i <= a.length; i++) {
    cur[0] = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    const t = prev; prev = cur; cur = t;
  }
  return prev[b.length];
}

// Largest k (8..40) such that the last k chars of `a` and the first k chars
// of `b` are the same text re-read (edit distance within 10% — two reads
// of the same seam differ by OCR noise, a few chars, not a rewrite).
// 0 when the seam windows share no such overlap. The 8-char floor is
// above chance matches of common short words; the 40-char cap is the
// seam window. This MEASURES the duplicated seam for the guard; it never
// splices — dropping an unaligned copy could lose text or misorder it
// (e.g. B starts "the quick brown fox" while A ends "quick brown fox":
// the "the" belongs before the match, so neither copy is safely droppable).
//
// Fuzzy occurrences of a run in a haystack (L1-F3/R4): windows of the
// run's length, edit distance at most the approxSeamDup tolerance for
// that length (10%, at least 1), scanned non-overlapping — advance by
// the run length after a match so one occurrence is never counted
// twice. The length guard uses it to tell a re-read duplication (the
// run occurs once in the first pass) from two distinct utterances
// (it occurs twice, differing in a particle or a char).
function countFuzzyOccurrences(needle, haystack) {
  const k = needle.length;
  if (!k || k > haystack.length) return 0;
  const tol = Math.max(1, Math.floor(k / 10));
  let count = 0, i = 0;
  while (i + k <= haystack.length) {
    if (editDistance(needle, haystack.slice(i, i + k)) <= tol) {
      count++;
      i += k;
    } else {
      i++;
    }
  }
  return count;
}
// Shortest seam agreement that counts as evidence the halves re-read the
// same text, rather than a chance match of common short words. This is the
// approxSeamDup floor below; the exact-splice path still splices shorter
// overlaps (3+ chars, stitchHalves), but a short exact match must not by
// itself flip the join order (audit M4) or arm the ceiling-path rescue
// (audit M3) — both now require this floor, the same evidence bar the
// approximate path has always used.
const SEAM_AGREE_MIN = 8;
function approxSeamDup(a, b) {
  // Window cuts must not split a surrogate pair (audit L10): the vocab has
  // 2 astral chars, and a window starting/ending mid-pair compares lone
  // surrogates as if they were chars. Drop the split half; the window is
  // then 39 units, which the k loop below already tolerates.
  let aWin = a.slice(-40), bWin = b.slice(0, 40);
  if (aWin.length && aWin.charCodeAt(0) >= 0xdc00 && aWin.charCodeAt(0) <= 0xdfff) aWin = aWin.slice(1);
  if (bWin.length && bWin.charCodeAt(bWin.length - 1) >= 0xd800 && bWin.charCodeAt(bWin.length - 1) <= 0xdbff) bWin = bWin.slice(0, -1);
  const A = overlapNorm(aWin), B = overlapNorm(bWin);
  const maxK = Math.min(A.length, B.length, 40);
  for (let k = maxK; k >= SEAM_AGREE_MIN; k--) {
    if (editDistance(A.slice(-k), B.slice(0, k)) <= Math.max(1, Math.floor(k / 10))) return k;
  }
  // A true overlap longer than the 40-char window misaligns the
  // anchored windows by the excess, so the aligned loop never
  // matches it (a 45-char overlap reads as 0). Slide the 40-char
  // window along B: for shift s the window covers the overlap's last
  // 40 chars when s is the excess, so a match at shift s is an
  // overlap of 40 + s chars. The alignment is the shift with the
  // MINIMAL edit distance, not the largest matching shift (2.4.41,
  // L3): Levenshtein absorbs a 1-char shift (delete+insert, 2 edits)
  // plus the seam's own noise (1-2 edits) within the tolerance of 4,
  // so the largest-shift scan over-reported the overlap by 1 (a true
  // 43-char overlap read as 44, 44 as 45). Ties resolve
  // conservatively to the smaller shift (the smaller reported
  // overlap); periodic text ties at many shifts and likewise resolves
  // to the smallest one. Tolerance 4 is the k=40 tolerance (10% of
  // the window).
  const AN = overlapNorm(a), BN = overlapNorm(b);
  const minLen = Math.min(AN.length, BN.length);
  let bestS = 0, bestD = Infinity;
  for (let s = 1; s <= minLen - 40; s++) {
    const d = editDistance(AN.slice(-40), BN.slice(s, s + 40));
    if (d < bestD) { bestD = d; bestS = s; }
  }
  return bestD <= 4 ? 40 + bestS : 0;
}

// Raw end index in s covering the first k normalised chars, for
// k = 0..overlapNorm(s).length (L1-F1 LOW): overlapNorm collapses
// each whitespace run to one space, so a normalised length is not a
// raw length when a run sits inside the overlap — the exact splice
// must cut B at the raw end of the matched normalised run, not n
// raw chars in. (Assumes toUpperCase is length-preserving, as it is
// for the Latin/CJK text the halves hold.)
function normEndMap(s) {
  const ends = [0];
  let i = 0;
  while (i < s.length) {
    if (/\s/.test(s[i])) {
      while (i < s.length && /\s/.test(s[i])) i++;
    } else {
      i++;
    }
    ends.push(i);
  }
  return ends;
}

// Join two chunk texts, dropping the run the overlapping crops read twice.
// Conservative: only removes a >=3-char exact (normalised) overlap; if the two
// crops read the seam differently it keeps both copies rather than losing text.
// Returns { text, seamDup }: `seamDup` counts the duplicated seam chars
// still in `text`, plus the space the join adds when it space-joins, so
// text.length - seamDup is the split's non-duplicated content length. It is
// 0 when the exact overlap was removed (no duplication, no space added).
// The guard discounts seamDup instead of counting duplicated chars as new
// content — the old length-only guard rewarded exactly that inflation.
// The exact splice compares NORMALISED lengths (L1-F1 LOW): it used to
// compare equal-RAW-length slices, so a double space inside the overlap
// defeated every n — the slices were cut one char out of alignment —
// and the join kept both copies. Now the match is on the normalised
// strings and the cut is at B's raw end for the matched run.
export function stitchHalves(first, second) {
  const A = first.replace(/\s+$/, ''), B = second.replace(/^\s+/, '');
  // An empty half joins as the other half alone (audit L4): the old
  // unconditional space-join returned ' ' for two blank halves and a
  // leading/trailing space for one. seamDup 1 (no agreement) is kept, not
  // 0: an empty half is no evidence the halves re-read the same seam, so
  // it must not arm the agreement guards.
  if (!A || !B) return { text: A || B, seamDup: 1 };
  const AN = overlapNorm(A), BN = overlapNorm(B);
  const endsB = normEndMap(B);
  // No 40-char cap on the exact loop (L1-F1): the windows it
  // compared were anchored at the ends, so for a true overlap above
  // 40 they were misaligned by the excess and never matched — a
  // 41-char overlap read as 40 (via the approx path's shift
  // tolerance) and a 45-char one as 0. Comparing up to the full
  // overlap costs O(N^2) char comparisons (~33k for N=256), fine.
  const max = Math.min(AN.length, BN.length);
  for (let n = max; n >= 3; n--) {
    // Never splice at a cut that splits a surrogate pair in B (audit L10):
    // B's remainder would start with a lone low surrogate. Well-formed
    // halves cannot match at such a cut (A's slice ends with the pair's
    // low half, B's with its high half), so this only guards ill-formed
    // input and changes nothing for real reads.
    const cut = BN.charCodeAt(n - 1);
    if (cut >= 0xd800 && cut <= 0xdbff) continue;
    if (AN.slice(-n) === BN.slice(0, n)) {
      return { text: A + B.slice(endsB[n]), seamDup: 0 };
    }
  }
  return { text: A + ' ' + B, seamDup: approxSeamDup(A, B) + 1 };
}

// Strength of the seam agreement stitchHalves found, in chars. An exact
// splice reports seamDup 0 for ANY overlap >= 3 chars without its length,
// so the length is recovered as lenA + lenB - text.length (the exact path
// adds no space and drops exactly the overlapped chars); an approximate
// agreement is seamDup - 1 (0 when the halves share nothing). Comparing
// strengths — not just presence — is what lets a genuine seam beat a short
// spurious coincidence in the detected order (L1-F1).
function seamOverlapOf(first, second, stitched) {
  if (stitched.seamDup === 0) {
    // Normalised lengths: raw lengths count dropped whitespace runs
    // as agreement chars and inflate a short splice past the floors.
    const A = overlapNorm(first.replace(/\s+$/, '')), B = overlapNorm(second.replace(/^\s+/, ''));
    return A.length + B.length - overlapNorm(stitched.text).length;
  }
  return stitched.seamDup - 1;
}
// Exported for the harness tests (no src/ caller; audit L7).
export function seamOverlap(first, second) {
  return seamOverlapOf(first, second, stitchHalves(first, second));
}

// Which join order to return: the detected order, or the reversed one
// when its seam agreement is genuinely stronger. An EXACT overlap is
// evidence of the true seam; an APPROXIMATE one is only evidence the
// halves re-read the same words — "SHARED" / "HALF" agree approximately
// in EITHER order, so an approx overlap must never outrank an exact
// one. (The first version of this comparison ranked approx against
// exact directly, and a rev approx 8 beat a fwd exact 6/4, flipping
// short halves to the wrong order — R1/R2/R3.) So the reversed order
// wins in three cases: both orders splice exactly and rev's overlap
// is strictly longer (the L1-F1 probes: exact 14 vs 5, exact 34 vs 8),
// or the detected order agrees not at all and the reversed order agrees
// somehow, exact or approx (the old rule — and the F3 case, where fwd
// has nothing and rev has an approx 10), or the kinds are mixed and
// rev's approx overlap beats fwd's minimal exact one by a margin (see
// MIXED_KIND_* below — the P-A case: one noisy char in the true 14-char
// seam demotes it to approx, while a 5-char outer-end coincidence
// stays exact). A tie keeps the detected order.
// A much longer APPROX overlap beats a minimal EXACT one (L1-F1):
// one noisy char in the true seam is the normal case (it is why
// approxSeamDup exists), and a 3-5 char outer-end coincidence (common
// sentence-enders like と言った。) is routine. So when the kinds are
// mixed — exactly one side splices exactly — the reversed order wins
// if its overlap is at least 8 chars, the detected order's is at most
// 5, and the margin is at least 6. The margin is essential: the
// c094e6a regressions were rev approx 8 beating fwd exact 6/4
// (margins 2 and 4), so a bare "fwd <= 5 and rev >= 8" would re-flip
// them. The P-A case has margin 9.
const MIXED_KIND_MAX_EXACT = 5;
const MIXED_KIND_MIN_APPROX = 8;
const MIXED_KIND_MIN_MARGIN = 6;
// Exported for the harness tests.
export function chooseJoinOrder(first, second) {
  const fwd = stitchHalves(first, second);
  const rev = stitchHalves(second, first);
  const fwdOv = seamOverlapOf(first, second, fwd);
  const revOv = seamOverlapOf(second, first, rev);
  const bothExact = fwd.seamDup === 0 && rev.seamDup === 0;
  const mixedKind = (fwd.seamDup === 0) !== (rev.seamDup === 0);
  const approxBeatsExact = mixedKind && fwdOv <= MIXED_KIND_MAX_EXACT
    && revOv >= MIXED_KIND_MIN_APPROX && revOv - fwdOv >= MIXED_KIND_MIN_MARGIN;
  // `flipped` tells the caller which order won: the length guard's
  // needle is the run at the end of the CHOSEN first half, which is
  // the second half when the order flipped.
  // The reversed agreement must clear SEAM_AGREE_MIN (audit M4): below
  // that floor an exact match is within chance (a 3-char sentence-ender
  // like です。 at the outer ends), and chance must not overturn the
  // detected order — the old rule flipped on rev exact 4 vs fwd exact 3.
  // An approximate rev agreement already clears the floor by construction
  // (approxSeamDup), so this only gates short exact coincidences. A flip
  // where BOTH orders agree strongly (fwd >= floor, rev longer) is still
  // possible and still ambiguous — that needs seam-overlap statistics
  // from real splits, not a threshold guess.
  if ((((bothExact && revOv > fwdOv) || (fwdOv === 0 && revOv > 0)) && revOv >= SEAM_AGREE_MIN) || approxBeatsExact) return { ...rev, flipped: true };
  return { ...fwd, flipped: false };
}

// Fraction of `needle`'s 5-char runs (normalised) that appear in
// `haystack`. A genuine re-read of the same crop agrees with the first
// pass on most 5-char runs — only OCR noise differs — while an unrelated
// hallucination shares only chance short runs. 5 chars is shorter than a
// word (noise breaks only nearby runs) but long enough that chance matches
// are rare.
export function shingleContainment(needle, haystack, n = 5) {
  const nn = overlapNorm(needle), hh = overlapNorm(haystack);
  if (nn.length < n) return nn.length === 0 || hh.includes(nn) ? 1 : 0;
  const seen = new Set();
  for (let i = 0; i + n <= hh.length; i++) seen.add(hh.slice(i, i + n));
  let hit = 0, total = 0;
  for (let i = 0; i + n <= nn.length; i++) { total++; if (seen.has(nn.slice(i, i + n))) hit++; }
  return total ? hit / total : 0;
}

// The split must keep at least half the first pass's 5-char runs: a
// genuine re-read keeps ~3/4 or more, an unrelated hallucination ~1/5 or
// less. 0.5 sits between, with margin on both sides.
const PRESERVE_MIN = 0.5;
// Two joins of the same image that differ only across the garbled head
// still share the tail: a genuine second read keeps ~3/4 or more of the
// shared stretch's runs (see PRESERVE_MIN), so with the head taking
// about half the text the floor is ~2/5; an unrelated read shares ~1/5
// or less. 0.25 sits between those bands — measured 0.41-0.43 for a
// shared tail, 0.00 for unrelated texts (2.4.41, N4 round-6).
// Calibration range (round-7): the agreement falls with the shared-tail
// length, so the rule only discriminates while the shared tail is
// >= ~85 chars (head <= ~2/3 of a ~260-char text). Past that the
// agreement of a genuine shared tail drops under 0.25 and the rule flips
// to the challenger — a true original with a long garbled head (r6a
// H>=~180) then loses, while a true challenger with a long misread head
// wins. The long-head pair is indistinguishable (r6a-H180 vs r5a-H180:
// agreement 0.25 vs 0.23, same detections and ranks), and a 34-observable
// sweep (probes-241-n4-r7a-observables.mjs) finds no observable that
// separates the pair at any H: every apparent gap traces to
// probe-construction parameters (first-pass corruption rate, echo
// fidelity, extra-char position), whose ranges overlap across the
// shapes. So SOME side must be picked for long heads, and 0.25 is that
// judgment call — it trades long-head true-original for long-head
// true-challenger. No rule on (first, original, challenger) + ranks can
// beat 5/10 on the H sweep (all three rounds score 5/10); the rule's
// edge is the wholly-different-original case (R5A, agreement 0.00),
// which it gets right at every head length.
const JOIN_AGREE_MIN = 0.25;
// Only this prefix of a clipped first pass is reliable: the header
// documents that the model reads "almost everything" up to ~128 chars
// and garbles past ~190, so the tail of a ~254-char first pass is
// noise. The preservation check (item 8) is measured on this prefix,
// not the whole clipped pass — a genuine re-read of the reliable part
// keeps most of its runs even when the tail is garbled, while an
// unrelated hallucination shares ~none of either.
const CEILING_RELIABLE_CHARS = 128;

// A 12-char phrase occurring 3+ times: the decoder's own repetition caps
// (12 identical content ids, 16 identical symbols) already suppress
// single-token loops, so a longer phrase looping 3 times is a degenerate
// decode, not dialogue.
export function hasRepeatLoop(text) {
  const n = 12;
  if (text.length < n * 3) return false;
  for (let i = 0; i + n <= text.length; i++) {
    const sub = text.slice(i, i + n);
    let count = 0, pos = -1;
    while ((pos = text.indexOf(sub, pos + 1)) !== -1) { if (++count >= 3) return true; }
  }
  return false;
}

// Split ranges along one axis: two overlapping halves, each the middle
// plus SPLIT_OVERLAP on its inner side. Shared by splitHalves and
// childAxisProfiles so the pixel halves and the profile slices always
// cut the same ranges.
function splitRanges(len) {
  const mid = Math.round(len / 2), ov = Math.round(len * SPLIT_OVERLAP);
  return { mid, ov };
}

// Split a crop into two overlapping halves along `ax`, in storage order
// (top then bottom, left then right). Callers order the halves for reading
// at join time — the decode order does not matter, the join order does.
function splitHalves(rgba, w, h, ax) {
  const len = ax === 'x' ? w : h;
  const { mid, ov } = splitRanges(len);
  if (ax === 'x') {
    return [
      cropRegion(rgba, w, h, 0, 0, mid + ov, h),
      cropRegion(rgba, w, h, mid - ov, 0, w, h),
    ];
  }
  return [
    cropRegion(rgba, w, h, 0, 0, w, mid + ov),
    cropRegion(rgba, w, h, 0, mid - ov, w, h),
  ];
}

// Abort error with the marker the caller checks (audit L14): offscreen.js
// passes e.cancelled errors through untagged; a bare Error('cancelled')
// was wrapped as an OCR error instead.
function cancelledError() {
  const e = new Error('cancelled');
  e.cancelled = true;
  return e;
}

export class BaberuOCR {
  constructor() {
    this.vis = null; this.pre = null; this.stp = null;
    this.id2ch = null; this.contentIds = null; this.symbolRunIds = new Set();
  }

  // All three graphs AND the vocab (audit L7): reporting loaded on the
  // vision graph alone hid a half-loaded set whose _decode then crashed
  // on this.pre. The caller's load gate (!loaded) now re-runs the
  // per-graph loads, which no-op for the graphs already built.
  get loaded() { return !!(this.vis && this.pre && this.stp && this.id2ch); }

  // Release frees the sessions' blocks for reuse (dispose does not exist
  // on sessions — the old dispose calls were no-ops). The WASM heap
  // itself never shrinks; callers must await reset(). See detector.js.
  async reset() {
    for (const s of [this.vis, this.pre, this.stp]) { try { await s?.release?.(); } catch {} }
    this.vis = null; this.pre = null; this.stp = null;
  }

  // One graph at a time: the caller fetches each buffer, we build its session,
  // and the buffer is releasable before the next fetch. Holding all three
  // (121MB) at once — plus their blobs, pre-fix — spiked the transient peak.
  async loadVis(visBytes, executionProviders = ['wasm'], sessionOptions = {}) {
    if (this.vis) return;
    const u8 = visBytes instanceof Uint8Array ? visBytes : new Uint8Array(visBytes);
    this.vis = await ort.InferenceSession.create(u8, { executionProviders, ...sessionOptions });
  }

  async loadPre(preBytes, executionProviders = ['wasm'], sessionOptions = {}) {
    if (this.pre) return;
    const u8 = preBytes instanceof Uint8Array ? preBytes : new Uint8Array(preBytes);
    this.pre = await ort.InferenceSession.create(u8, { executionProviders, ...sessionOptions });
  }

  async loadStep(stepBytes, executionProviders = ['wasm'], sessionOptions = {}) {
    if (this.stp) return;
    const u8 = stepBytes instanceof Uint8Array ? stepBytes : new Uint8Array(stepBytes);
    this.stp = await ort.InferenceSession.create(u8, { executionProviders, ...sessionOptions });
  }

  setVocab(vocabJson) {
    const charset = JSON.parse(vocabJson);
    this.id2ch = new Map();
    this.contentIds = new Set();
    this.symbolRunIds = new Set();
    for (let i = 0; i < charset.length; i++) {
      this.id2ch.set(i + 4, charset[i]);
      if (isContentChar(charset[i])) this.contentIds.add(i + 4);
      if (SYMBOL_RUN_CHARS.has(charset[i])) this.symbolRunIds.add(i + 4);
    }
  }

  // Legacy combined entry point (bytes go straight to ORT — no Blob URLs).
  // No early return on this.vis (audit L7): each per-graph load already
  // no-ops when its graph exists, so a retry after a partial load (vision
  // built, prefill failed) completes the set instead of trapping it.
  async load(visBytes, preBytes, stepBytes, vocabJson, executionProviders = ['wasm']) {
    await this.loadVis(visBytes, executionProviders);
    await this.loadPre(preBytes, executionProviders);
    await this.loadStep(stepBytes, executionProviders);
    this.setVocab(vocabJson);
  }

  _feed(session, obj) {
    // Map by name so graph renames don't silently misfeed.
    const feed = {};
    for (const n of session.inputNames) {
      if (n in obj) feed[n] = obj[n];
    }
    return feed;
  }

  // Every graph input must be fed (audit L12): _feed silently omits names
  // it does not know, so a graph input rename surfaced as ORT's generic
  // "missing input" at run time. Name the missing inputs instead. Called
  // on the assembled feed (the step feed gains its past tensors after
  // _feed), before run().
  _checkFeed(session, feed, graph) {
    const missing = session.inputNames.filter(n => !(n in feed));
    if (missing.length) throw new Error(`baberu ${graph} graph input(s) not fed: ${missing.join(', ')}`);
  }

  _pastNames() {
    const names = [];
    for (const n of this.stp.inputNames) {
      if (/past/i.test(n)) names.push(n);
    }
    // Fall back to the documented order if names don't match.
    if (names.length !== 2 * NUM_LAYERS) {
      names.length = 0;
      for (let i = 0; i < NUM_LAYERS; i++) names.push(`past_k${i}`);
      for (let i = 0; i < NUM_LAYERS; i++) names.push(`past_v${i}`);
    }
    return names;
  }

  // One crop -> one decode. Returns { text, nTok, stopped }: the generated
  // text, how many character tokens were emitted (1 char per token, so == text
  // length for valid ids), and whether the loop ended on EOS or the
  // MAX_NEW_TOKENS safety cap.
  async _decode(rgba, w, h, shouldAbort = null) {
    const chw = preprocessCrop(rgba, w, h);
    const i64 = (v) => new ort.Tensor('int64', BigInt64Array.from([BigInt(v)]), [1, 1]);
    const tPixel = new ort.Tensor('float32', chw, [1, 3, BABERU_IMG, BABERU_IMG]);
    const visIn = this._feed(this.vis, { pixel_values: tPixel });
    if (!visIn || Object.keys(visIn).length === 0) {
      // Extremely defensive: feed positionally if no name matched.
      visIn[this.vis.inputNames[0]] = tPixel;
    }
    // Tensors hold WASM-heap buffers — every undisposed run leaks, and this
    // loop does up to 256 runs per crop. That leak was the 10~40-image
    // browser crash: dispose every input/output once its data is copied out.
    // try/finally: a throwing run() must not leak the inputs.
    let visEmbeds;
    try {
      this._checkFeed(this.vis, visIn, 'vision');
      const visOut = await this.vis.run(visIn);
      try {
        visEmbeds = visOut[this.vis.outputNames[0]];
        for (const n of Object.keys(visOut)) if (n !== this.vis.outputNames[0]) visOut[n].dispose();
      } catch (e) {
        for (const n of Object.keys(visOut)) try { visOut[n].dispose(); } catch {}
        throw e;
      }
    } finally {
      tPixel.dispose();
    }

    const tBos = i64(BOS);
    const preIn = this._feed(this.pre, {
      vision_embeds: visEmbeds,
      input_ids: tBos,
    });
    let preOut;
    // 2.2.12: capture seqLen BEFORE disposing visEmbeds — the old code
    // read visEmbeds.dims[1] after the dispose below, which only works
    // because ORT keeps dims metadata after dispose().
    const seqLen = visEmbeds.dims[1];
    try {
      this._checkFeed(this.pre, preIn, 'prefill');
      preOut = await this.pre.run(preIn);
    } finally {
      tBos.dispose();
      visEmbeds.dispose(); // consumed by the prefill run above
    }
    const preNames = this.pre.outputNames;
    const preLogits = preOut[preNames[0]];
    // prefill logits are [1, 257, vocab] (256 vision + 1 BOS): take the last row.
    const pv = preLogits.dims[preLogits.dims.length - 1];
    let logits = preLogits.data.slice(preLogits.data.length - pv);
    preLogits.dispose();
    let present = preNames.slice(1).map(n => preOut[n]);

    const pastNames = this._pastNames();
    let pos = seqLen + 1;
    const seq = [BOS], toks = [];
    const vocabSize = this.id2ch.size + 4;
    let stopped = 'limit';

    // 2.2.12: the step loop is wrapped in try/finally so the KV cache
    // (`present`, 12 tensors) is disposed on ANY exit — the old code only
    // disposed it after the loop, so a cancel abort mid-loop leaked it.
    try {
    for (let step = 0; step < MAX_NEW_TOKENS; step++) {
      // Bail every few steps when the run was cancelled — the 256-step loop
      // is seconds of WASM per crop that would otherwise burn after a page
      // change.
      if (shouldAbort && (step & 7) === 0 && shouldAbort()) throw cancelledError();
      // repetition_penalty 1.2 over previously emitted ids (incl. BOS).
      const seen = new Set(seq);
      for (const tid of seen) {
        if (tid < vocabSize) {
          const s = logits[tid];
          logits[tid] = s < 0 ? s * REPETITION_PENALTY : s / REPETITION_PENALTY;
        }
      }
      // Symbol-aware content-run cap: 12 identical letter/number ids in a row
      // -> -inf (matches onnx_infer.py; kills repetition loops).
      if (toks.length && this.contentIds.has(toks[toks.length - 1])) {
        const last = toks[toks.length - 1];
        let run = 0;
        for (let i = toks.length - 1; i >= 0 && toks[i] === last; i--) run++;
        if (run >= MAX_CONTENT_RUN && last < vocabSize) logits[last] = -Infinity;
      }
      // v1.1: stop a run of one symbol (ー/～/・) at 16 (matches onnx_infer.py).
      // Now that reads can go past 64, an over-stretched ー could otherwise
      // run all the way to the 256 cap.
      if (toks.length && this.symbolRunIds.has(toks[toks.length - 1])) {
        const last = toks[toks.length - 1];
        let run = 0;
        for (let i = toks.length - 1; i >= 0 && toks[i] === last; i--) run++;
        if (run >= MAX_SYMBOL_RUN && last < vocabSize) logits[last] = -Infinity;
      }
      // Mask the non-emittable specials (audit L3): PAD(0)/BOS(1)/UNK(3)
      // never occur in a training label after BOS, produce no character,
      // and feeding one back puts the decoder in a state it never saw —
      // while inflating nTok toward the ceiling trigger. EOS(2) stays
      // emittable; it is the stop. The decode space is then exactly the
      // label space: EOS plus charset ids.
      logits[0] = -Infinity;
      if (logits.length > 1) logits[1] = -Infinity;
      if (logits.length > 3) logits[3] = -Infinity;
      let nxt = 0;
      for (let i = 1; i < vocabSize && i < logits.length; i++) {
        if (logits[i] > logits[nxt]) nxt = i;
      }
      if (nxt === EOS) { stopped = 'eos'; break; }
      toks.push(nxt);
      seq.push(nxt);
      if (toks.length >= MAX_NEW_TOKENS) break;
      const tId = i64(nxt), tPos = i64(pos);
      const feed = this._feed(this.stp, {
        input_ids: tId,
        position_ids: tPos,
      });
      for (let i = 0; i < pastNames.length && i < present.length; i++) {
        feed[pastNames[i]] = present[i];
      }
      const prevPresent = present;
      let out;
      try {
        this._checkFeed(this.stp, feed, 'step');
        out = await this.stp.run(feed);
      } catch (e) {
        // run() threw: prevPresent was never consumed — free it to avoid leak.
        for (const t of prevPresent) try { t.dispose(); } catch {}
        throw e;
      } finally {
        tId.dispose();
        tPos.dispose();
      }
      for (const t of prevPresent) t.dispose(); // consumed by the run above
      const names = this.stp.outputNames;
      const flat = out[names[0]];
      // logits layout [1, 1, vocab] -> last row.
      const n = flat.data.length, v = flat.dims[flat.dims.length - 1];
      logits = flat.data.slice(n - v);
      flat.dispose();
      present = names.slice(1).map(nm => out[nm]);
      pos++;
    }
    } finally {
      for (const t of present) { try { t.dispose(); } catch {} }
    }
    let text = '';
    for (const id of toks) {
      const ch = this.id2ch.get(id);
      if (ch !== undefined) text += ch;
    }
    // nTok is what decides "clipped": an EOS landing at >= CEILING_TOKENS chars
    // is the v1.1 256-char ceiling showing through, not a real ending.
    return { text, nTok: toks.length, stopped };
  }

  async ocrSingle(rgba, w, h, shouldAbort = null) {
    return (await this._decode(rgba, w, h, shouldAbort)).text;
  }

  // NOTE (2026-09-30): batched multi-crop decode was prototyped here and
  // reverted. The Baberu ONNX graphs bake batch=1 into every input
  // (decoder_step: input_ids [1,1], past_* [1,2,'past_len',64]; vision and
  // prefill likewise — verified by parsing the model files, only past_len is
  // symbolic). Batching needs a re-export with dynamic batch axes, which is
  // a model-side project, not a code change.

  // Chunked OCR for crops whose text runs past the model's ~256-char ceiling
  // (v1.1), and — since 2026-12-03 — for crops too big for one 224x224 pass.
  // Returns { text, chunks, hitCeiling, firstPass, stopped }: `chunks` is
  // how many decodes produced `text` (1 = no split), `firstPass` is the plain
  // single-crop decode (the fallback; '' on the pre-split path, where no
  // single-pass decode runs — see item 21), and `stopped` is 'eos' | 'limit'.
  // Two paths: an oversized crop splits FIRST (dimensions + glyphs are
  // known before any decode, so the single pass would only return filler);
  // a ceiling hit splits AFTER the single pass, which is a genuine read
  // and the guard baseline. A leaf that hits the ceiling at max depth
  // returns its clipped text, as before.
  async ocrChunked(rgba, w, h, opts = {}) {
    const { lang = 'ja', axis = null, shouldAbort = null, depth = 0, axisProfile = null } = opts;
    // Composite a transparent background once at the root (audit L6, see
    // compositeAlpha) so the ink measurement and every child slice see the
    // same pixels the decoder does; children inherit composited slices.
    if (depth === 0) rgba = compositeAlpha(rgba, w, h);
    // (Item 21) The oversized check runs BEFORE any decode: the crop
    // dimensions and ink are known beforehand, so a crop whose glyphs are
    // too small for one 224x224 pass splits first instead of wasting a
    // decode on a pass known to return filler. The old code decoded first
    // and recursion re-ran ocrChunked per half, so a depth-2 oversized crop
    // cost 1 + 2 + 4 = 7 full decodes; now it costs at most 4 (the leaf
    // decodes). There is no single-pass fallback here by design: the
    // skipped decode is the known-useless one (filler), and a fallback
    // decode would cost a 5th decode. `firstPass` is '' to say honestly
    // that no single-pass decode ran (nothing consumes it — see grep).
    // `hitCeiling` propagates from the leaves, so a clipped leaf is still
    // visible to the caller.
    if (depth < MAX_SPLIT_DEPTH) {
      const plan = preSplitPlan(rgba, w, h, lang, axis, axisProfile);
      if (plan) {
        const ax = plan.axis;
        const [a, b] = splitHalves(rgba, w, h, ax);
        // Each child's axis profile is the slice of this node's profile
        // over the child's range — exact, no re-scan at the child (item 7).
        const [profA, profB] = childAxisProfiles(plan.profile, ax === 'x' ? w : h);
        if (shouldAbort && shouldAbort()) throw cancelledError();
        const ra = await this.ocrChunked(a.rgba, a.w, a.h, { lang, axis: ax, shouldAbort, depth: depth + 1, axisProfile: profA });
        // (Item 21) Check again between halves: a run cancelled while
        // the first half was decoding must not pay for the second half.
        if (shouldAbort && shouldAbort()) throw cancelledError();
        const rb = await this.ocrChunked(b.rgba, b.w, b.h, { lang, axis: ax, shouldAbort, depth: depth + 1, axisProfile: profB });
        // (Item 22) Join order comes from the halves' own text, which the
        // split made readable — never from a failed single pass's filler.
        // The old code detected the language from the single pass's generic
        // filler, so an English/Chinese block misread as Japanese filler
        // was classified 'ja', and the split then assumed vertical Japanese
        // writing and cut every line in half. For 'auto', detect from the
        // halves' combined text (undetectable -> 'ja', the old default);
        // an explicit source language is the user's setting, not a guess.
        // Only an x-split of Japanese reads right-to-left.
        const halvesLang = lang === 'auto' ? (detectBlockLang(ra.text + ' ' + rb.text) || 'ja') : lang;
        const rightFirst = ax === 'x' && halvesLang === 'ja';
        // No guard baseline here (no single pass ran — item 21): the
        // stitched halves are the result. seamDup is measured but has
        // nothing to compare against on this path.
        const firstHalf = rightFirst ? rb.text : ra.text;
        const secondHalf = rightFirst ? ra.text : rb.text;
        // The join order comes from language detection, which can
        // mis-order the halves: a kanji-only Japanese block misdetected
        // as Chinese joins left-to-right instead of right-to-left, so
        // the compared ends are the outer ends, not the seam, and a
        // genuine split is rejected. chooseJoinOrder tries both orders
        // and takes the reversed one only when its agreement is
        // genuinely stronger — exact-vs-exact strength, or the detected
        // order agreeing not at all (L1-F1). An approx agreement never
        // outranks an exact one. When neither agrees the detected order
        // stands (the guard below decides), so an exemption (clipped
        // half, empty seam band) never flips the reading order. A fluent
        // hallucination whose seam happens to continue plausibly still
        // passes: no seam signal distinguishes it from genuine text, so
        // that part is not fixable here.
        const { text, seamDup, flipped } = chooseJoinOrder(firstHalf, secondHalf);
        // (Item 8, pre-split guard) The pre-split path is where the
        // decoder is most likely to hallucinate (glyphs too small to
        // read), so it gets the same quality checks as the ceiling
        // path, minus the baseline it has none of — reusing the same
        // helpers (hasRepeatLoop; the seam measurement stitchHalves
        // already returns). A genuine split re-reads its 30%-of-axis
        // seam (2 x 15% overlap), so long halves that share nothing
        // at the seam did not read the same crop; a repeat loop is a
        // degenerate decode either way. Either failure rejects the
        // split: there is no single-pass text to fall back to (item
        // 21), so '' says honestly that no usable read exists, rather
        // than returning hallucinated text for translation. The seam
        // check only fires when both halves hold >= 8 chars — the
        // approxSeamDup floor, below which the seam window cannot judge
        // agreement at all. (The old 40-char gate let two 39-char
        // hallucinated halves through entirely unguarded.) A genuine
        // split whose seam text is shorter than 8 chars while ink crosses
        // the seam can still be rejected — that needs ink in the band but
        // almost no shared text, which the 30%-of-axis overlap makes
        // rare — and the paragraph-break exemption above covers the
        // common genuine no-agreement case. A rejected child returns ''
        // to its parent, which then stitches the surviving half
        // (short-half exemption), so a bad subtree does not poison a
        // good sibling.
        // half is truncated BEFORE its tail — and the seam text lives in
        // the tail. So a clipped half cannot contain the seam, and the
        // guard would reject genuine text and discard the fallback the
        // ceiling path preserved. The seam check is therefore exempt
        // when either half hit the ceiling (a leaf that clipped at max
        // depth, or a subtree that returned its clipped-but-correct
        // first pass). The repeat-loop check still applies.
        const clippedHalf = ra.hitCeiling || rb.hitCeiling;
        // The guard also assumes the seam region always contains readable
        // text. It does not: a split on a paragraph break, a gap between
        // text blocks, or sparse text legitimately shares nothing at the
        // seam. plan.profile is the ink profile along the split axis, so
        // the overlap band can be checked directly — if no row/column in
        // it carries ink, there is no seam text to agree on and the check
        // is skipped. When there is no profile (min-side fallback split)
        // the band cannot be checked and the old behaviour stands.
        const seamBandHasInk = (() => {
          if (!plan.profile) return true;
          const len = ax === 'x' ? w : h;
          const { mid, ov } = splitRanges(len);
          for (let i = Math.max(0, mid - ov); i < Math.min(len, mid + ov); i++) {
            if (plan.profile[i] > INK_BAND_THRESHOLD) return true;
          }
          return false;
        })();
        const noSeamAgreement = seamDup === 1 && firstHalf.length >= SEAM_AGREE_MIN && secondHalf.length >= SEAM_AGREE_MIN && !clippedHalf && seamBandHasInk;
        // 'limit' means some piece ran into the MAX_NEW_TOKENS safety cap
        // without EOS — a degenerate (looping) output, worth flagging.
        const stopped = (ra.stopped === 'limit' || rb.stopped === 'limit') ? 'limit' : 'eos';
        if (hasRepeatLoop(text) || noSeamAgreement) {
          // (Audit M2) A repeat loop alone must not delete a genuine block:
          // chanting/lyrics and periodic SFX repeat a 12-char phrase 3+
          // times, and the old path returned '' even when both halves and
          // the single pass read the text correctly. The single-pass
          // fallback below still runs first at the root — a clean single
          // read beats the joined halves — and its acceptance no longer
          // rejects a repeat loop, because containment agreement with
          // the halves is what proves the repeat is content, not a
          // degenerate decode. If the single pass fails and the halves
          // agreed at the seam (or were exempt from the seam check), the
          // joined text is a corroborated read and is returned instead
          // of '': read text cannot be worse than empty. When the seam
          // ALSO disagreed, the halves are uncorroborated and '' stands.
          // Children (depth > 0) still return '' on a repeat loop:
          // returning loop text to the parent could poison a good
          // sibling's join (see the rejected-child note above), and the
          // sibling survives, so the loss there is partial, not the
          // whole block.
          // (2.4.42) The guard above rejects a genuine split when the cut
          // falls between text lines: the halves re-read the same lines in
          // the overlap, but the shared text sits mid-half, not at the
          // tail/head the seam compares, so seamDup is 1 and both good
          // reads are discarded (Asura ch.14: 10 of 150 blocks). The
          // single pass was skipped on this path (item 21) as
          // known-useless filler — but the probe shows it reads such a
          // crop fine (12px glyphs at 8.7 model px). Run it now as the
          // fallback, and accept it only when it agrees with the halves'
          // own reads: non-empty, EOS before the ceiling, and at least
          // JOIN_AGREE_MIN of its 5-char runs appear in
          // the halves' combined text (measured 0.75 for the genuine
          // Asura block against 0.03 for an unrelated hallucination).
          // The bar is JOIN_AGREE_MIN, not PRESERVE_MIN (2026-12-16,
          // nhentai 643595 p8/p10): when the split axis itself was wrong
          // (a y-cut through vertical Japanese columns), the halves are
          // garbled fragments of the true text, so a perfect single
          // pass only shares 0.375-0.423 of its runs with them — under
          // the 0.5 preserve bar, and the block returned empty. 0.25 is
          // the already-calibrated genuine-vs-unrelated line (see
          // JOIN_AGREE_MIN); filler still shares ~none. A
          // filler single pass shares ~none of its runs with the halves
          // and is still rejected; an empty single pass scores 1 by the
          // containment rule, so it is excluded explicitly.
          // Root only (depth === 0): the trace of Asura ch.14 p18 id6/id11
          // showed a child fallback REGRESSES the parent — the child's
          // accepted text turns the parent's join from one empty half
          // (guard passes) into two non-empty halves that share nothing
          // at the seam (x-split: the seam is mid-line, so tail/head are
          // different lines' fragments), the parent rejects, and the
          // parent's own single read of the wider crop is genuinely
          // worse (containment 0.333), so the block comes back empty
          // where it read before. Children therefore behave exactly as
          // before this fix; the fallback can only add text at the root,
          // never remove it. The x-split parent-seam case needs a better
          // seam measure — a separate design item, not this fix.
          if (depth === 0) {
            // (Re-audit LOW 2) Bail before the extra decode if the run was
            // cancelled while the second half decoded.
            if (shouldAbort && shouldAbort()) throw cancelledError();
            const single = await this._decode(rgba, w, h, shouldAbort);
            // (Re-audit LOW 1) A whitespace-only single must not be
            // accepted: overlapNorm never trims, so a ' ' single scores
            // containment 1 against the ' '-joined halves and would
            // replace the halves' text with a space.
            // A looping single pass is accepted only when the halves
            // loop too: containment alone lets a degenerate single
            // looping one genuine phrase from the halves score ~1
            // and win over the fuller joined text (tail lost, repeat
            // never corroborated). Genuine chant loops in both reads.
            // Short singles (<20 chars) judge containment on 3-char runs,
            // not 5: a 12-char genuine read has only 8 five-char runs and
            // garbled halves break nearly all of them (681857 p8:
            // な、なに！？今のおッ！？ scored 0.125 at n=5, under the bar,
            // block empty; 0.70 at n=3). Unrelated/filler Japanese scores
            // 0 at n=3 against the same halves, so JOIN_AGREE_MIN still
            // separates genuine from hallucination at this length.
            const singleTrim = single.text.trim();
            const shingleN = singleTrim.length < 20 ? 3 : 5;
            const singleOk = singleTrim.length > 0 && single.stopped === 'eos'
              && single.nTok < CEILING_TOKENS
              && (!hasRepeatLoop(single.text) || hasRepeatLoop(text))
              && shingleContainment(single.text, firstHalf + ' ' + secondHalf, shingleN) >= JOIN_AGREE_MIN;
            if (singleOk) {
              // hitCeiling is the RETURNED text's flag (audit L9): the
              // accepted single pass ended on EOS below the ceiling by
              // construction, so the halves' clipped flag must not
              // report this block as ceiling-clipped.
              return { text: single.text, chunks: ra.chunks + rb.chunks + 1, hitCeiling: false, firstPass: single.text, stopped: single.stopped };
            }
            // (Audit M2) Seam-corroborated halves whose only fault is a
            // repeat loop: return the read text, not ''. Corroboration
            // must be positive seam agreement — the seam-check
            // exemptions (clipped half, empty seam band, short/empty
            // half) prove nothing about the loop, and a degenerate
            // loop from one half rode them back in. Exact splice
            // beyond the minimal-exact floor (MIXED_KIND_MAX_EXACT)
            // or approximate agreement at SEAM_AGREE_MIN counts;
            // a 3-5 char exact coincidence does not.
            const seamOverlapChars = seamOverlapOf(
              flipped ? secondHalf : firstHalf,
              flipped ? firstHalf : secondHalf,
              { text, seamDup });
            const seamCorroborated = !clippedHalf && seamBandHasInk
              && firstHalf.length >= SEAM_AGREE_MIN && secondHalf.length >= SEAM_AGREE_MIN
              && (seamDup === 0 ? seamOverlapChars > MIXED_KIND_MAX_EXACT
                : seamOverlapChars >= SEAM_AGREE_MIN);
            if (hasRepeatLoop(text) && seamCorroborated) {
              return { text, chunks: ra.chunks + rb.chunks + 1, hitCeiling: ra.hitCeiling || rb.hitCeiling, firstPass: '', stopped };
            }
            return { text: '', chunks: ra.chunks + rb.chunks + 1, hitCeiling: ra.hitCeiling || rb.hitCeiling, firstPass: '', stopped };
          }
          return { text: '', chunks: ra.chunks + rb.chunks, hitCeiling: ra.hitCeiling || rb.hitCeiling, firstPass: '', stopped };
        }
        return { text, chunks: ra.chunks + rb.chunks, hitCeiling: ra.hitCeiling || rb.hitCeiling, firstPass: '', stopped };
      }
    }
    const first = await this._decode(rgba, w, h, shouldAbort);
    // this late is the symptom, not a natural sentence end. Length is the
    // trigger, not the stop reason (MAX_NEW_TOKENS is only a safety cap that a
    // real bubble never reaches).
    const hitCeiling = first.nTok >= CEILING_TOKENS;
    const plain = { text: first.text, chunks: 1, hitCeiling, firstPass: first.text, stopped: first.stopped };
    // Split when the decode hit the ceiling: the single pass clipped real
    // text at ~256 chars, so re-read in overlapping halves. (The oversized
    // case never reaches here — it takes the pre-split path above, before
    // any decode — so this path always has a genuine first pass to guard
    // with, never filler.)
    if (!hitCeiling || depth >= MAX_SPLIT_DEPTH) return plain;
    // 'auto' source: detect the script from the first-pass decode so the
    // split axis matches the text (vertical Japanese splits on x, everything
    // else on y). Undetectable -> 'ja', the old default. This decode is a
    // genuine ~254-char read, not filler, so detecting from it is sound.
    const effLang = lang === 'auto' ? (detectBlockLang(first.text) || 'ja') : lang;
    // The split AXIS comes from stackAxisFor (see below); the join order
    // (rightFirst) is decided after the children decode, from the halves'
    // own text — not from effLang (L1-F2). Only an x-split of Japanese
    // reads right-to-left.
    // One ink scan serves the axis decision and both children: the
    // children inherit this node's profile slices along the split axis
    // (the pre-split path already did this; the ceiling path did a fresh
    // scan per node). A faint child still re-measures itself — its slice
    // has no bands at the 128 threshold, which preSplitPlan treats as
    // "measure directly".
    const profiles = inkProfile(rgba, w, h);
    let ax = stackAxisFor(rgba, w, h, effLang, axis, profiles).axis;
    const len = ax === 'x' ? w : h;
    if (len < MIN_CHUNK_PX * 2) return plain; // too small to split usefully
    const [a, b] = splitHalves(rgba, w, h, ax);
    const [profA, profB] = childAxisProfiles(ax === 'x' ? profiles.colFrac : profiles.rowFrac, len);
    if (shouldAbort && shouldAbort()) throw cancelledError();
    let ra = await this.ocrChunked(a.rgba, a.w, a.h, { lang: effLang, axis: ax, shouldAbort, depth: depth + 1, axisProfile: profA });
    // (Item 21) Check again between halves: a run cancelled while the
    // first half was decoding must not pay for the second half.
    if (shouldAbort && shouldAbort()) throw cancelledError();
    let rb = await this.ocrChunked(b.rgba, b.w, b.h, { lang: effLang, axis: ax, shouldAbort, depth: depth + 1, axisProfile: profB });
    // (L1-F2) The JOIN ORDER for 'auto' comes from the halves' own text,
    // not the clipped first pass: detectBlockLang(first.text) misdetects
    // a kanji-only Japanese block as Chinese (its tail garbles past ~190
    // chars), while the halves' re-read carries the kana that identifies
    // it as Japanese — the pre-split path already detects from the halves,
    // so the same crop ordered differently per path whenever both orders
    // agreed or neither did. effLang still feeds child
    // decoding above, so only the ordering decision is re-detected here;
    // an explicit source language is the user's setting, not a guess.
    const orderLang = lang === 'auto' ? (detectBlockLang(ra.text + ' ' + rb.text) || 'ja') : effLang;
    // (2.4.41, M3) Evaluate ONE candidate pair of halves: join them and
    // run the Item-8 guards. Returns null when the guards fail, else
    // the join plus its quality rank for comparing two candidate pairs:
    // [preservesFirst, preservesTail, new content, halvesAgree] — a
    // join that preserves more of the first pass wins; then the one
    // recovering more new text; then the one whose halves agree at the
    // seam. betterJoin prefers the re-split halves only when strictly
    // better on that rank; a tie keeps the ORIGINAL halves, so a
    // re-split can never discard a good join for a worse one. One
    // exception to the rank order (2.4.41, N4 round-5): when the
    // original join is trusted only via the splitTrusted rescue, a
    // 1-char new-content margin is broken by language agreement
    // between the challenger and the first pass, not by the rank —
    // see betterJoin.
    const evaluateJoin = (candAx, candRa, candRb) => {
      const rightFirst = candAx === 'x' && orderLang === 'ja';
      // (L1, 2.4.38) The join order comes from language detection, which
      // can mis-order the halves — the same failure the pre-split path
      // already guards with the both-orders seam check (H4-LOW-2): a
      // kanji-only Japanese block misdetected as Chinese joins an
      // x-split left-to-right instead of right-to-left, so the compared
      // ends are the outer ends, not the seam, and a genuine split is
      // kept in the wrong order. chooseJoinOrder tries both orders and
      // takes the reversed one only when its agreement is genuinely
      // stronger — exact-vs-exact strength, or the detected order
      // agreeing not at all (L1-F1: the old "flip only when the detected
      // order agrees not at all" rule let a short spurious agreement
      // suppress a genuine seam). When neither agrees the detected order
      // stands, so a no-agreement case never flips the reading order. The
      // seamDup below is the chosen order's, so the Item 8 guard and
      // the L2-M2 halves-agree rescue judge the join that is actually
      // returned.
      const firstHalf = rightFirst ? candRb.text : candRa.text;
      const secondHalf = rightFirst ? candRa.text : candRb.text;
      const { text, seamDup, flipped } = chooseJoinOrder(firstHalf, secondHalf);
      // (Item 8) The split must EARN its place against the first pass — the
      // old length-only guard (split longer than first) rewarded the worst
      // failure mode: a hallucinated split is always longer, and a duplicated
      // seam inflates length. Now the split must (a) beat the first pass on
      // NEW content — duplicated seam chars don't count (an exact splice
      // duplicated none; an approximate agreement is uncertain, so only the
      // added space is discounted — see L1-F3 below), (b)
      // preserve at least half the first pass's RELIABLE PREFIX — the
      // clipped first pass garbles past ~190 chars, so a genuine re-read
      // can share fewer than half of the whole pass's 5-char runs even
      // while agreeing on the part that was actually read well (see
      // CEILING_RELIABLE_CHARS), and (c) not loop a phrase. Any failure
      // keeps the clipped-but-correct first pass.
      // The tail is checked too, at a lower threshold: the split exists to
      // recover text past the first pass, and a split correct for 128
      // chars and hallucinated after would otherwise pass all three
      // checks. The first pass's tail (chars 128..254) is known-noisy, so
      // the threshold is 0.25, not 0.5 — and the check only runs when the
      // tail looks like real text at all. A garbled tail of spaceless
      // random runs cannot validate anything, so it is skipped (the
      // garbled-tail case keeps passing on the prefix alone); CJK text
      // has no spaces either, so its tail is never checkable this way and
      // the check is skipped there too (fail-open).
      const TAIL_PRESERVE_MIN = 0.25;
      const tail = first.text.slice(CEILING_RELIABLE_CHARS);
      const tailSpaces = (tail.match(/ /g) || []).length;
      const tailCheckable = tail.length >= 32 && tailSpaces / tail.length >= 0.08;
      const preservesTail = !tailCheckable || shingleContainment(tail, text) >= TAIL_PRESERVE_MIN;
      const preservesFirst = shingleContainment(first.text.slice(0, CEILING_RELIABLE_CHARS), text) >= PRESERVE_MIN;
      // "First 128 chars are reliable" is assumed, never checked: if a
      // crop's first pass garbles early (stylised first line, drop cap,
      // leading symbols), the trusted prefix is itself wrong and a genuine
      // re-read is rejected. When the prefix check fails, agreement
      // between the two halves at the seam is evidence the FIRST pass is
      // wrong, not the split — two independent re-reads agreeing on the
      // overlap they both read is not explained by the split being wrong.
      // The rescue still requires the tail check (when checkable): a
      // split that agrees at the seam but hallucinates after it is the
      // L2-M1 case, and the rescue must not reopen it. Length and loop
      // failures are never rescued.
      // The agreement must clear SEAM_AGREE_MIN (audit M3): an exact
      // splice of 3-7 chars is within chance in CJK (です。 is a word),
      // and seamDup 0 used to arm this rescue on that coincidence. The
      // splice itself is unchanged — only its value as agreement
      // evidence is gated, at the same floor approxSeamDup uses (an
      // approximate agreement, seamDup > 1, already clears it). A
      // rejected rescue keeps the clipped first pass, never ''.
      const joinFirst = flipped ? secondHalf : firstHalf;
      const joinSecond = flipped ? firstHalf : secondHalf;
      const halvesAgree = seamDup > 1
        || (seamDup === 0 && seamOverlapOf(joinFirst, joinSecond, { text, seamDup }) >= SEAM_AGREE_MIN);
      // The rescue branch: the first pass garbled early, so the split
      // is trusted on seam agreement + tail despite the failed prefix.
      const rescued = !preservesFirst && halvesAgree && preservesTail;
      const splitTrusted = (preservesFirst && preservesTail) || rescued;
      // (L1-F3/R4) The length check discounts only CERTAIN duplication:
      // an exact splice duplicated nothing (seamDup 0), and no agreement
      // discounts just the added space (seamDup 1), as before. An
      // approximate agreement is uncertain — the seam chars may be real
      // distinct text (two utterances differing in one particle), not a
      // duplicated seam — so the guard asks the first pass: does the
      // overlapping run occur there once (a re-read duplication — the
      // whole seamDup is discounted) or twice (two distinct utterances
      // — only the added space is discounted)? The count is fuzzy, with
      // the approxSeamDup tolerance, because the two utterances differ
      // in a particle (the F3 case: へ vs に). This replaces the fixed
      // 20-char cliff, which had no evidence behind it: a 19-char shared
      // run between distinct utterances was accepted while the same text
      // with a 20-char run was rejected, and the whole 11-39 range was
      // unprobed. halvesAgree above still uses seamDup unchanged, and
      // the preserves checks still guard quality.
      const approxLen = seamDup === 0 ? 0 : seamDup - 1;
      let lengthSeamDup;
      if (seamDup === 0) lengthSeamDup = 0;
      else if (approxLen === 0) lengthSeamDup = 1;
      else {
        // The run is the end of the CHOSEN first half (joinFirst above)
        // — firstHalf is the detected order's, which is the second half
        // when the order flipped (the F3 case: the detected first half
        // is A3, the chosen first half is B3, and the run sits at B3's
        // end).
        const needle = overlapNorm(joinFirst.replace(/\s+$/, '')).slice(-approxLen);
        const occursTwice = needle.length === approxLen
          && countFuzzyOccurrences(needle, overlapNorm(first.text)) >= 2;
        lengthSeamDup = occursTwice ? 1 : seamDup;
      }
      if (text.length - lengthSeamDup <= first.text.length || !splitTrusted || hasRepeatLoop(text)) return null;
      return {
        ax: candAx, ra: candRa, rb: candRb, text, rescued,
        rank: [preservesFirst ? 1 : 0, preservesTail ? 1 : 0, text.length - lengthSeamDup, halvesAgree ? 1 : 0],
      };
    };
    const betterJoin = (a, b) => {
      if (!a) return b;
      if (!b) return a;
      // (2.4.41, N4 round-5) Rescue-aware, with a discriminator beyond
      // the rank. The round-4 rule (preservesFirst discounted, a 1-char
      // new-content margin treated as a tie) trades the longer1
      // wrong-winner for its mirror image: longer1 and R4A share the
      // IDENTICAL rank signature (a=[0,1,260,1], b=[1,1,261,0]) with
      // the truth swapped, so no rank-only rule can fix both --
      // a.rescued proves only that the original disagrees with the
      // first pass, not that the first pass is wrong. The tie is
      // therefore broken by LANGUAGE agreement, not by the rank: when
      // the challenger preserves the first pass, that preservation is
      // genuine evidence only if the challenger speaks the first
      // pass's language. A challenger in another language reproduces
      // a garbled (wrong-script) prefix, not the true text -- its
      // head is in the first pass's script while its tail, which
      // fixes the joined text's language, is in another (longer1:
      // first zh-TW, challenger ja) -- so the original wins. When the
      // challenger and the first pass agree in language, the
      // preservation is genuine agreement on the same text (R4A:
      // both ja) and the challenger wins. The check uses the whole
      // joined texts, not the prefix: the prefix is what the
      // challenger claims to preserve, so it cannot corroborate
      // itself. When either language is undetectable (kanji-only
      // text with no distinctive chars), the language test has no
      // answer and the two joins are compared with each other
      // instead (round-6, below): agreement means the same text read
      // twice, disagreement means a wholly different read. When the
      // challenger preserves nothing of the first pass, there is no
      // echo to discount: rank[2] already discounts the splice
      // space exactly (lengthSeamDup is 0 or 1 for an exact or clean
      // splice), so a 1-char margin there is genuine recovery (R4B)
      // and decides. Known limit: a WITHIN-language echo -- the first
      // pass garbled in the same script, so the challenger reproduces
      // its wrong chars in the first pass's own language -- is not
      // caught by this test; only a cross-script garble changes the
      // detected language. (The dead rank[1] check from round-4 is
      // gone too: every non-null evaluateJoin has rank[1]==1.)
      if (a.rescued) {
        if (Math.abs(b.rank[2] - a.rank[2]) > 1) return b.rank[2] > a.rank[2] ? b : a;
        if (b.rank[0] === 1) {
          const bLang = detectBlockLang(b.text);
          const firstLang = detectBlockLang(first.text);
          if (bLang && firstLang) return bLang === firstLang ? b : a;
          // (2.4.41, N4 round-6) Either side undetectable (kanji-only):
          // the language test has no answer, so compare the two joins
          // with each other instead. Both are fresh re-reads of the
          // same image: if the original shares a substantial stretch
          // with the challenger they are the same text read twice with
          // a different head, and the rescued original stands (fall
          // through to the seam tiebreak below); if they share
          // ~nothing the original is a wholly different read and the
          // challenger — which agrees with the first pass — wins.
          // (R5A: 0.00, challenger true; longer1-null: 0.43, original
          // true; threshold JOIN_AGREE_MIN, see its comment.) Known
          // limit: the mirror case, where only the original's head is
          // misread and the tail is shared (0.41), is indistinguishable
          // from longer1-null by detection, rank, or this agreement —
          // only the head's truth differs, and no observable captures
          // it — so it keeps the wrong original. (Round-7 calibration
          // range: the rule holds while the shared tail is >= ~85
          // chars; past that a true original with a long garbled head
          // loses — the long-head pair is indistinguishable on every
          // observable, so the switch point is a judgment call; see
          // JOIN_AGREE_MIN.)
          if (shingleContainment(b.text, a.text) < JOIN_AGREE_MIN) return b;
        } else if (b.rank[2] !== a.rank[2]) {
          return b.rank[2] > a.rank[2] ? b : a;
        }
        if (b.rank[3] !== a.rank[3]) return b.rank[3] > a.rank[3] ? b : a;
        return a; // tie keeps the original halves
      }
      for (let i = 0; i < a.rank.length; i++) {
        if (b.rank[i] !== a.rank[i]) return b.rank[i] > a.rank[i] ? b : a;
      }
      return a; // tie keeps the original halves
    };
    // (L1-F2, F7) The split AXIS still followed the first pass: when
    // the ink projection is null the axis falls back to
    // splitAxisFor(effLang), and effLang can misdetect (kanji-only
    // Japanese as Chinese), so the children decode on the wrong axis
    // even though the halves' own language is known by then. When the
    // axis came from that fallback — not from ink projection, not
    // forced — and the halves' language would split on the other axis,
    // re-split there and re-decode both halves once. The re-split
    // children get the new axis's profile slices from this node's
    // profiles, and orderLang as their language, so they decode as
    // the halves' language, not the misdetected one. One re-split
    // only: the children get an explicit language, so their own
    // ceiling path cannot re-split again. The re-split halves are
    // then compared against the ORIGINAL halves by the Item-8 guard
    // criteria (evaluateJoin / betterJoin above) — the re-split wins
    // only when its join is strictly better, so a re-split that reads
    // garbage can no longer discard a good join (2.4.41, M3). The
    // axis is splitAxisFor(orderLang)'s, not blindly the other one:
    // a language change that prefers the same axis (zh-CN to ko) must
    // not flip the split.
    let chosen = evaluateJoin(ax, ra, rb);
    const proj = profiles.total ? profileDirection(profiles.rowFrac, profiles.colFrac, w, h) : null;
    const axForOrder = splitAxisFor(w, h, orderLang, null).axis;
    if (axis == null && lang === 'auto' && proj === null && axForOrder !== ax) {
      const lenNew = axForOrder === 'x' ? w : h;
      if (lenNew >= MIN_CHUNK_PX * 2) {
        const [a2, b2] = splitHalves(rgba, w, h, axForOrder);
        const [profA2, profB2] = childAxisProfiles(axForOrder === 'x' ? profiles.colFrac : profiles.rowFrac, lenNew);
        if (shouldAbort && shouldAbort()) throw cancelledError();
        const ra2 = await this.ocrChunked(a2.rgba, a2.w, a2.h, { lang: orderLang, axis: axForOrder, shouldAbort, depth: depth + 1, axisProfile: profA2 });
        if (shouldAbort && shouldAbort()) throw cancelledError();
        const rb2 = await this.ocrChunked(b2.rgba, b2.w, b2.h, { lang: orderLang, axis: axForOrder, shouldAbort, depth: depth + 1, axisProfile: profB2 });
        chosen = betterJoin(chosen, evaluateJoin(axForOrder, ra2, rb2));
      }
    }
    if (!chosen) return plain;
    ({ ax, ra, rb } = chosen);
    const { text } = chosen;
    // 'limit' means some piece ran into the MAX_NEW_TOKENS safety cap without
    // EOS — a degenerate (looping) output, worth flagging in the panel.
    const stopped = (ra.stopped === 'limit' || rb.stopped === 'limit') ? 'limit' : 'eos';
    return { text, chunks: ra.chunks + rb.chunks, hitCeiling, firstPass: first.text, stopped };
  }
  // No ocrCrops batch helper (audit L7): it had no caller and no abort
  // path; callers loop ocrChunked per crop with their own cancellation.
}
