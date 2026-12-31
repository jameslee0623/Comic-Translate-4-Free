// Hayai OCR via the int4 ONNX export in
// JustANormalTinkerer/hayai-ocr-v2.7-supernova-onnx
// (https://huggingface.co/JustANormalTinkerer/hayai-ocr-v2.7-supernova-onnx).
// Used here as the Korean engine (Baberu has no Korean).
//
// Two graphs plus two side files, loaded in two calls so the ~174MB of
// model buffers never have to be resident at once (the caller fetches
// prefill + tokenizer + pos embedding, builds that session, drops the
// buffers, then fetches decode):
//   hayai_prefill_int4.onnx  (112.2MB) patches + BOS -> logits + KV cache
//   hayai_decode_int4.onnx   ( 62.1MB) token + mask + pos + KV -> logits + KV
//   tokenizer.json           (  1.2MB) byte-level BPE, vocab 16000
//   pos_embedding.npy        (  0.8MB) float32 [256, 768] = 16x16 grid x 768
//
// Faithful port of the repo's inference_onnx.py (single crop, batch=1),
// config hayai_onnx_config.json: bos 16001, eos 16002, pad 16000,
// patch 16, min_patches 64, max_scale 4, pad_to_multiple_of 8:
//
//   crop -> pick max_patches (128/192/256/384) by _select_best_max_patches
//        -> NaFlex target size (aspect kept, patch-grid aligned)
//        -> PIL BILINEAR resize to that size
//        -> 16x16 patches [1, n_keep, 768] float32, x*(2/255)-1,
//           zero-padded up to a multiple of 8 patches
//        -> pos_embeds: the 16x16 pos grid resampled to the patch grid
//           with antialiased bilinear weights (the reference einsum)
//        -> prefill(pixel_values, pos_embeds, spatial_shapes, bos_ids,
//           l_vis_arange) -> logits, k_cache, v_cache, vis_valid
//        -> greedy decode, at most 128 tokens, stop at eos/pad;
//           past_attention_mask = vis_valid + one 1 per emitted token,
//           position_id = step (1-based)
//        -> byte-level BPE decode, specials skipped
//
// Deviations from the reference, all deliberate:
//   - Alpha: the reference convert("RGB") drops alpha. Crops here are
//     opaque page pixels, so that is a no-op in practice; a mostly
//     transparent cutout crop goes through baberu's compositeAlpha
//     first (dark ink on white / light ink on black) instead of
//     OCRing glyphs against the black box dropped alpha would give.
//   - Resize: PIL's triangle filter, separable, intermediate pass
//     quantized to uint8 like PIL. Remaining difference is Pillow's
//     fixed-point coefficient rounding: <= 1 LSB, 30 of 294912
//     channels on the test crop.
//   - Pos-embed einsum accumulates in float64, stored float32 (the
//     reference is float32 throughout; difference ~1e-7 relative).
//   - Batch is always 1; the reference's bucketed batching is not
//     ported. max_new_tokens is the reference default, 128.
import { compositeAlpha } from './baberu.js';

const BOS = 16001, EOS = 16002, PAD = 16000;
const PATCH = 16;
const MIN_PATCHES = 64;
const MAX_SCALE = 4.0;
const PAD_MULTIPLE = 8;
const PATCH_DIM = PATCH * PATCH * 3; // 768
const MAX_NEW_TOKENS = 128;
// Pos-embed cache: one entry per patch-grid shape, at most
// 384 patches x 768 dims x 4B = 1.2MB each. The reference caches 512
// shapes in Python; in the extension that is real memory, so keep a
// small FIFO — repeated same-size bubbles still hit.
const POS_CACHE_MAX = 8;

// Abort error with the marker the caller checks (same as baberu.js:
// offscreen.js passes e.cancelled errors through untagged).
function cancelledError() {
  const e = new Error('cancelled');
  e.cancelled = true;
  return e;
}

function toU8(bytes) {
  if (bytes instanceof Uint8Array) return bytes;
  if (ArrayBuffer.isView(bytes)) return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return new Uint8Array(bytes); // ArrayBuffer
}

// ---------------------------------------------------------------- sizing
// Exact port of _naflex_target_size: largest scale <= max_scale whose
// patch grid fits max_patches; if that grid is under min_patches, keep
// scaling up (past max_scale) until it reaches min_patches.
export function naflexTargetSize(height, width, maxPatches) {
  const gridAt = (scale) => {
    const th = Math.max(PATCH, Math.ceil(height * scale / PATCH) * PATCH);
    const tw = Math.max(PATCH, Math.ceil(width * scale / PATCH) * PATCH);
    return [th, tw, th / PATCH, tw / PATCH];
  };
  let scaleMin = 1e-5, scaleMax = MAX_SCALE;
  while (scaleMax - scaleMin >= 1e-5) {
    const scale = 0.5 * (scaleMin + scaleMax);
    const [, , nh, nw] = gridAt(scale);
    if (nh * nw <= maxPatches) scaleMin = scale;
    else scaleMax = scale;
  }
  let [th, tw, nh, nw] = gridAt(scaleMin);
  if (nh * nw < MIN_PATCHES) {
    let sMin = scaleMin, sMax = 100.0;
    const targetMin = Math.min(MIN_PATCHES, maxPatches);
    while (sMax - sMin >= 1e-5) {
      const s = 0.5 * (sMin + sMax);
      const [, , gh, gw] = gridAt(s);
      if (gh * gw <= targetMin) sMin = s;
      else sMax = s;
    }
    [th, tw, nh, nw] = gridAt(sMin);
  }
  return { th, tw, nh, nw };
}

// Exact port of _select_best_max_patches: choose the patch budget
// (128/192/256/384) for this crop shape. Returns the budget only; the
// reference also returns patch/visual-token counts for batch bucketing,
// which batch=1 does not need.
export function selectBestMaxPatches(height, width) {
  const info = {};
  for (const mp of [128, 192, 256, 384]) {
    const { th, tw, nh, nw } = naflexTargetSize(height, width, mp);
    info[mp] = { n: nh * nw, s: Math.min(th / Math.max(1, height), tw / Math.max(1, width)) };
  }
  const { n: n128, s: s128 } = info[128];
  const { n: n192, s: s192 } = info[192];
  const { n: n256, s: s256 } = info[256];
  const { n: n384 } = info[384];

  if (n128 === n384) return 128;

  const hSafe = Math.max(1, height), wSafe = Math.max(1, width);
  const aspect = Math.max(hSafe, wSafe) / Math.min(hSafe, wSafe);
  const wOverH = wSafe / hSafe;
  const isSquare = wOverH >= 0.77 && wOverH <= 1.30;
  const isHorizontal = wOverH > 1.30;

  if (!isSquare) {
    if (!isHorizontal && s128 >= 1.65 && aspect < 3.8) return 128;
    if (isHorizontal && s128 >= 2.35 && aspect < 3.2) return 128;
  }

  if (n384 > n256) {
    if (s256 < 1.28
      || (isSquare && s256 < 2.20)
      || (isHorizontal && s256 < 1.45)
      || (aspect >= 3.8 && s256 < 1.75)
      || (aspect >= 5.0 && s256 < 2.20)) {
      return 384;
    }
  }

  if (n192 === n128) return 128;
  if (n256 === n192) return 192;
  if (!isSquare) {
    if (!isHorizontal && s192 >= 1.55 && aspect < 3.6) return 192;
    if (isHorizontal && s192 >= 1.85 && aspect < 3.0) return 192;
  }

  return 256;
}

// ---------------------------------------------------------------- resize
// PIL BILINEAR (triangle filter) resampling weights for one axis.
// Downscaling widens the filter by the scale factor (antialiasing),
// exactly as Pillow's Resample.c: support = max(1, scale), weights are
// triangle((i + 0.5 - center) / support), normalized to sum 1.
function axisWeights(inSize, outSize) {
  const scale = inSize / outSize;
  const support = Math.max(1, scale);
  const starts = new Int32Array(outSize);
  const counts = new Int32Array(outSize);
  const offsets = new Int32Array(outSize);
  const flat = [];
  for (let x = 0; x < outSize; x++) {
    const center = (x + 0.5) * scale;
    let xmin = Math.floor(center - support + 0.5);
    if (xmin < 0) xmin = 0;
    let xmax = Math.floor(center + support + 0.5);
    if (xmax > inSize) xmax = inSize;
    starts[x] = xmin;
    counts[x] = xmax - xmin;
    offsets[x] = flat.length;
    let sum = 0;
    for (let i = xmin; i < xmax; i++) {
      const wgt = Math.max(0, 1 - Math.abs((i + 0.5 - center) / support));
      flat.push(wgt);
      sum += wgt;
    }
    // sum is never 0: the pixel nearest the center always weighs > 0.
    for (let i = offsets[x]; i < flat.length; i++) flat[i] /= sum;
  }
  return { starts, counts, offsets, weights: Float64Array.from(flat) };
}

// Bilinear (PIL triangle) resize of RGBA to dw x dh, rounded and
// clamped to uint8 like the reference's PIL image. Exported for the
// Node-side port check.
export function resizeBilinearRGBA(src, sw, sh, dw, dh) {
  const clamp255 = v => Math.min(255, Math.max(0, Math.round(v)));
  const wx = axisWeights(sw, dw);
  // Horizontal pass, quantized to uint8 between passes like PIL.
  const tmp = new Uint8Array(dw * sh * 4);
  for (let y = 0; y < sh; y++) {
    for (let x = 0; x < dw; x++) {
      const start = wx.starts[x], count = wx.counts[x], off = wx.offsets[x];
      let r = 0, g = 0, b = 0, a = 0;
      for (let i = 0; i < count; i++) {
        const wgt = wx.weights[off + i];
        const p = (y * sw + start + i) * 4;
        r += src[p] * wgt; g += src[p + 1] * wgt;
        b += src[p + 2] * wgt; a += src[p + 3] * wgt;
      }
      const q = (y * dw + x) * 4;
      tmp[q] = clamp255(r); tmp[q + 1] = clamp255(g);
      tmp[q + 2] = clamp255(b); tmp[q + 3] = clamp255(a);
    }
  }
  const wy = axisWeights(sh, dh);
  const out = new Uint8Array(dw * dh * 4);
  for (let y = 0; y < dh; y++) {
    const start = wy.starts[y], count = wy.counts[y], off = wy.offsets[y];
    for (let x = 0; x < dw; x++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let i = 0; i < count; i++) {
        const wgt = wy.weights[off + i];
        const p = ((start + i) * dw + x) * 4;
        r += tmp[p] * wgt; g += tmp[p + 1] * wgt;
        b += tmp[p + 2] * wgt; a += tmp[p + 3] * wgt;
      }
      const q = (y * dw + x) * 4;
      out[q] = clamp255(r); out[q + 1] = clamp255(g);
      out[q + 2] = clamp255(b); out[q + 3] = clamp255(a);
    }
  }
  return out;
}

// ------------------------------------------------------------ pos embed
// Antialiased bilinear weights resampling inSize -> outSize, the
// reference _aa_1d: triangle kernel widened when downscaling,
// row-normalized. Returns Float32Array(outSize * inSize), row-major.
function aaWeights(outSize, inSize) {
  const scale = inSize / outSize;
  const invScale = scale > 1 ? 1 / scale : 1;
  const w = new Float32Array(outSize * inSize);
  for (let i = 0; i < outSize; i++) {
    const center = scale * (i + 0.5);
    let sum = 0;
    for (let j = 0; j < inSize; j++) {
      const v = Math.max(0, 1 - Math.abs(j + 0.5 - center) * invScale);
      w[i * inSize + j] = v;
      sum += v;
    }
    const denom = Math.max(sum, 1e-12);
    for (let j = 0; j < inSize; j++) w[i * inSize + j] /= denom;
  }
  return w;
}

// pos_embeds for an nh x nw patch grid: einsum("ih,jw,hwd->ijd",
// wh, ww, posGrid) flattened to [nh*nw, dim]. posGrid is the raw
// [side*side, dim] float32 array (row-major h, w, d).
function posEmbed(nh, nw, posGrid, posSide, posDim) {
  const wh = aaWeights(nh, posSide);
  const ww = aaWeights(nw, posSide);
  // Contract h first: tmp[i, w, d] = sum_h wh[i,h] * grid[h,w,d].
  const tmp = new Float32Array(nh * posSide * posDim);
  for (let i = 0; i < nh; i++) {
    for (let hIdx = 0; hIdx < posSide; hIdx++) {
      const wgt = wh[i * posSide + hIdx];
      if (!wgt) continue;
      const srcBase = hIdx * posSide * posDim;
      const dstBase = i * posSide * posDim;
      for (let k = 0; k < posSide * posDim; k++) tmp[dstBase + k] += wgt * posGrid[srcBase + k];
    }
  }
  // Then w: out[i, j, d] = sum_w ww[j,w] * tmp[i,w,d].
  const out = new Float32Array(nh * nw * posDim);
  for (let i = 0; i < nh; i++) {
    for (let j = 0; j < nw; j++) {
      const dstBase = (i * nw + j) * posDim;
      for (let wIdx = 0; wIdx < posSide; wIdx++) {
        const wgt = ww[j * posSide + wIdx];
        if (!wgt) continue;
        const srcBase = (i * posSide + wIdx) * posDim;
        for (let d = 0; d < posDim; d++) out[dstBase + d] += wgt * tmp[srcBase + d];
      }
    }
  }
  return out;
}

// ------------------------------------------------------------- .npy file
// Parse a .npy v1/v2/v3 file holding a 2D little-endian float array.
// Returns { data: Float32Array (row-major), rows, cols }.
export function parseNpy(bytes) {
  const u8 = toU8(bytes);
  const magic = [0x93, 0x4e, 0x55, 0x4d, 0x50, 0x59]; // \x93NUMPY
  if (u8.length < 10 || magic.some((b, i) => u8[i] !== b)) {
    throw new Error('hayai pos_embedding: not a .npy file');
  }
  const major = u8[6];
  const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  let headerLen, dataOff;
  if (major === 1) { headerLen = view.getUint16(8, true); dataOff = 10 + headerLen; }
  else if (major === 2 || major === 3) { headerLen = view.getUint32(8, true); dataOff = 12 + headerLen; }
  else throw new Error(`hayai pos_embedding: unsupported .npy version ${major}`);
  const header = new TextDecoder('utf-8').decode(u8.subarray(dataOff - headerLen, dataOff));
  const descr = /'descr':\s*'([^']+)'/.exec(header)?.[1];
  const fortran = /'fortran_order':\s*(True|False)/.exec(header)?.[1] === 'True';
  const shapeText = /'shape':\s*\(([^)]*)\)/.exec(header)?.[1];
  const shape = shapeText ? shapeText.split(',').map(s => s.trim()).filter(Boolean).map(Number) : [];
  if (shape.length !== 2 || shape.some(n => !Number.isInteger(n) || n <= 0)) {
    throw new Error(`hayai pos_embedding: expected a 2D shape, got (${shapeText})`);
  }
  const [rows, cols] = shape;
  const itemSize = descr === '<f4' || descr === '|f4' ? 4
    : descr === '<f8' || descr === '|f8' ? 8
    : descr === '<f2' || descr === '|f2' ? 2 : 0;
  if (!itemSize) throw new Error(`hayai pos_embedding: unsupported dtype ${descr} (want little-endian float)`);
  const count = rows * cols;
  if (u8.length < dataOff + count * itemSize) {
    throw new Error('hayai pos_embedding: file shorter than its header shape');
  }
  // DataView reads: the payload offset is not guaranteed 4-byte aligned,
  // so a Float32Array view over the bytes is not safe.
  const raw = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    const off = dataOff + i * itemSize;
    raw[i] = itemSize === 4 ? view.getFloat32(off, true)
      : itemSize === 8 ? view.getFloat64(off, true)
      : view.getFloat16 ? view.getFloat16(off, true) : NaN;
  }
  if (!fortran) return { data: raw, rows, cols };
  const data = new Float32Array(count);
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) data[r * cols + c] = raw[c * rows + r];
  }
  return { data, rows, cols };
}

// -------------------------------------------------------------- tokenizer
// GPT-2 byte-level alphabet: printable bytes map to themselves, the
// rest to code points 256+. Built once; decode maps each token
// character back to its byte.
const BYTE_DECODER = (() => {
  const printable = [];
  for (let b = 33; b <= 126; b++) printable.push(b);
  for (let b = 161; b <= 172; b++) printable.push(b);
  for (let b = 174; b <= 255; b++) printable.push(b);
  const map = new Map();
  const seen = new Set(printable);
  for (const b of printable) map.set(String.fromCodePoint(b), b);
  let n = 0;
  for (let b = 0; b < 256; b++) {
    if (!seen.has(b)) map.set(String.fromCodePoint(256 + n++), b);
  }
  return map;
})();

// Parse tokenizer.json bytes into an id -> token-string array.
// Vocab ids 0..15999 plus added specials 16000..16003.
function parseTokenizer(bytes) {
  const text = typeof bytes === 'string' ? bytes : new TextDecoder('utf-8').decode(toU8(bytes));
  const parsed = JSON.parse(text);
  const vocab = parsed?.model?.vocab;
  if (!vocab || typeof vocab !== 'object') throw new Error('hayai tokenizer: no model.vocab');
  const id2token = [];
  for (const [token, id] of Object.entries(vocab)) {
    if (Number.isInteger(id) && id >= 0) id2token[id] = token;
  }
  for (const added of parsed.added_tokens || []) {
    if (Number.isInteger(added.id) && added.id >= 0) id2token[added.id] = added.content;
  }
  if (!id2token.length) throw new Error('hayai tokenizer: empty vocab');
  return id2token;
}

// Decode token ids to text: skip specials (0-3 and 16000-16003),
// map every other token's characters back to bytes, UTF-8 decode
// non-fatally (a truncated multi-byte sequence becomes U+FFFD, same
// as the reference tokenizer). Verified against Python `tokenizers`.
function decodeIds(id2token, ids) {
  const bytes = [];
  const utf8 = new TextEncoder();
  for (const id of ids) {
    if (id <= 3 || (id >= 16000 && id <= 16003)) continue;
    const token = id2token[id];
    if (token === undefined) continue;
    for (const ch of token) {
      const b = BYTE_DECODER.get(ch);
      // A character outside the byte alphabet cannot occur in this
      // vocab; if a future vocab has one, keep it as its UTF-8 bytes
      // instead of dropping it.
      if (b !== undefined) bytes.push(b);
      else for (const eb of utf8.encode(ch)) bytes.push(eb);
    }
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(Uint8Array.from(bytes));
}

// ------------------------------------------------------------ preprocess
// Build the prefill inputs for one crop. rgba is Uint8ClampedArray
// (w*h*4). Returns the feed arrays plus grid info. Exported for the
// Node-side port check (compares against the Python reference).
export function preprocess(rgba, w, h, pos) {
  const maxPatches = selectBestMaxPatches(h, w);
  const { th, tw, nh, nw } = naflexTargetSize(h, w, maxPatches);
  const composited = compositeAlpha(rgba, w, h);
  const img = (tw === w && th === h) ? composited : resizeBilinearRGBA(composited, w, h, tw, th);
  const nValid = nh * nw;
  const nKeep = Math.max(PAD_MULTIPLE, Math.ceil(nValid / PAD_MULTIPLE) * PAD_MULTIPLE);
  // Patches [nKeep, 768]: within a patch (y, x, c) row-major, matching
  // reshape(nh,16,nw,16,3).transpose(0,2,1,3,4). Padding patches stay
  // 0.0, as in the reference (not -1).
  const pixelValues = new Float32Array(nKeep * PATCH_DIM);
  for (let pr = 0; pr < nh; pr++) {
    for (let pc = 0; pc < nw; pc++) {
      const dst = (pr * nw + pc) * PATCH_DIM;
      for (let y = 0; y < PATCH; y++) {
        const rowBase = ((pr * PATCH + y) * tw + pc * PATCH) * 4;
        for (let x = 0; x < PATCH; x++) {
          const p = rowBase + x * 4;
          const q = dst + (y * PATCH + x) * 3;
          pixelValues[q] = img[p] * (2 / 255) - 1;
          pixelValues[q + 1] = img[p + 1] * (2 / 255) - 1;
          pixelValues[q + 2] = img[p + 2] * (2 / 255) - 1;
        }
      }
    }
  }
  const posEmbeds = new Float32Array(nKeep * pos.dim);
  posEmbeds.set(pos.embed(nh, nw), 0);
  const lVis = Math.ceil(nh / 2) * Math.ceil(nw / 2);
  const lVisArange = new BigInt64Array(lVis);
  for (let i = 0; i < lVis; i++) lVisArange[i] = BigInt(i);
  return {
    pixelValues, posEmbeds,
    spatialShapes: BigInt64Array.from([BigInt(nh), BigInt(nw)]),
    lVisArange, nKeep, nh, nw, th, tw, maxPatches,
  };
}

// Argmax of the last logits row (dims [1, vocab]); first maximum wins,
// like numpy argmax.
function argmaxLastRow(logits) {
  const data = logits.data;
  const vocab = logits.dims[logits.dims.length - 1];
  const off = data.length - vocab;
  let best = 0;
  for (let i = 1; i < vocab; i++) {
    if (data[off + i] > data[off + best]) best = i;
  }
  return best;
}

function disposeTensor(t) { try { t?.dispose?.(); } catch {} }

// Pick an output by name, falling back to the documented position
// (prefill: logits, k_cache, v_cache, vis_valid; decode: logits,
// k_cache_out, v_cache_out — verified against the int4 graphs).
function pickOutput(out, session, name, index) {
  return out[name] ?? out[session.outputNames[index]];
}

export class HayaiOCR {
  constructor() {
    this.prefill = null;
    this.decode = null;
    this.id2token = null;
    this.posGrid = null; // Float32Array [side*side, dim]
    this.posSide = 0;
    this.posDim = 0;
    this.posCache = new Map(); // "nh,nw" -> Float32Array, FIFO-capped
  }

  // Both graphs AND tokenizer AND pos embedding: reporting loaded on
  // one graph alone would hide a half-loaded set (same rule as baberu).
  get loaded() {
    return !!(this.prefill && this.decode && this.id2token && this.posGrid);
  }

  // Release frees the sessions' blocks for reuse; the WASM heap itself
  // never shrinks. Callers must await reset(). See baberu.js.
  async reset() {
    for (const s of [this.prefill, this.decode]) { try { await s?.release?.(); } catch {} }
    this.prefill = null;
    this.decode = null;
    this.id2token = null;
    this.posGrid = null;
    this.posSide = 0;
    this.posDim = 0;
    this.posCache.clear();
  }

  // Prefill graph + tokenizer + pos embedding in one call, decode in
  // the other, so the caller can drop each model buffer before
  // fetching the next. Each piece no-ops when already built, so a
  // retry after a partial load completes the set.
  async loadPrefill(prefillBytes, tokenizerBytes, posEmbeddingBytes, executionProviders = ['wasm']) {
    // Parse the side files first: a bad tokenizer/pos file fails
    // before the 112MB session is built.
    const id2token = this.id2token ?? parseTokenizer(tokenizerBytes);
    let pos = null;
    if (!this.posGrid) {
      const { data, rows, cols } = parseNpy(posEmbeddingBytes);
      const side = Math.round(Math.sqrt(rows));
      if (side * side !== rows) {
        throw new Error(`hayai pos_embedding: ${rows} rows is not a square grid`);
      }
      pos = { data, side, dim: cols };
    }
    if (!this.prefill) {
      this.prefill = await ort.InferenceSession.create(toU8(prefillBytes), { executionProviders });
    }
    this.id2token = id2token;
    if (pos) {
      this.posGrid = pos.data;
      this.posSide = pos.side;
      this.posDim = pos.dim;
      this.posCache.clear();
    }
  }

  async loadDecode(decodeBytes, executionProviders = ['wasm']) {
    if (this.decode) return;
    this.decode = await ort.InferenceSession.create(toU8(decodeBytes), { executionProviders });
  }

  _posEmbedCached(nh, nw) {
    const key = `${nh},${nw}`;
    let hit = this.posCache.get(key);
    if (!hit) {
      hit = posEmbed(nh, nw, this.posGrid, this.posSide, this.posDim);
      this.posCache.set(key, hit);
      if (this.posCache.size > POS_CACHE_MAX) {
        this.posCache.delete(this.posCache.keys().next().value);
      }
    }
    return hit;
  }

  // One crop -> { text, chunks: 1, hitCeiling, stopped }.
  // stopped: 'eos' when the model ended the text (eos or pad token),
  // 'cap' when all 128 tokens were emitted without a stop token —
  // then hitCeiling is true and the text may be cut off.
  // opts.shouldAbort is checked before prefill and at every decode
  // step; aborting throws Error('cancelled') with .cancelled = true.
  async ocr(rgba, w, h, opts = {}) {
    if (!this.loaded) throw new Error('hayai OCR not loaded');
    if (!(w > 0) || !(h > 0) || rgba.length < w * h * 4) {
      throw new Error(`hayai OCR: bad crop ${w}x${h}`);
    }
    const shouldAbort = opts.shouldAbort || null;
    if (shouldAbort && shouldAbort()) throw cancelledError();

    const pre = preprocess(rgba, w, h, {
      dim: this.posDim,
      embed: (nh, nw) => this._posEmbedCached(nh, nw),
    });
    const feeds = {
      pixel_values: new ort.Tensor('float32', pre.pixelValues, [1, pre.nKeep, PATCH_DIM]),
      pos_embeds: new ort.Tensor('float32', pre.posEmbeds, [1, pre.nKeep, this.posDim]),
      spatial_shapes: new ort.Tensor('int64', pre.spatialShapes, [1, 2]),
      bos_ids: new ort.Tensor('int64', BigInt64Array.from([BigInt(BOS)]), [1, 1]),
      l_vis_arange: new ort.Tensor('int64', pre.lVisArange, [pre.lVisArange.length]),
    };
    // Tensors hold WASM-heap buffers — dispose every feed/output once
    // its data is copied out, or they accumulate until the browser
    // crashes (same leak baberu/distil fixed). The KV cache is the
    // one output carried between steps; it is disposed in the
    // finally below on every exit, cancel included.
    let kCache = null, vCache = null;
    try {
      let nxt;
      let pastMask;
      {
        let out = null;
        try {
          out = await this.prefill.run(feeds);
          const logits = pickOutput(out, this.prefill, 'logits', 0);
          kCache = pickOutput(out, this.prefill, 'k_cache', 1);
          vCache = pickOutput(out, this.prefill, 'v_cache', 2);
          const visValid = pickOutput(out, this.prefill, 'vis_valid', 3);
          nxt = argmaxLastRow(logits);
          // past_attention_mask = vis_valid + [1] for the BOS position.
          pastMask = new BigInt64Array(visValid.data.length + 1);
          for (let i = 0; i < visValid.data.length; i++) pastMask[i] = BigInt(visValid.data[i]);
          pastMask[visValid.data.length] = 1n;
        } finally {
          for (const t of Object.values(feeds)) disposeTensor(t);
          if (out) {
            for (const t of Object.values(out)) {
              if (t !== kCache && t !== vCache) disposeTensor(t);
            }
          }
        }
      }

      const seq = [nxt];
      let stopped = (nxt === EOS || nxt === PAD) ? 'eos' : 'cap';
      for (let step = 1; step < MAX_NEW_TOKENS && stopped === 'cap'; step++) {
        if (shouldAbort && shouldAbort()) throw cancelledError();
        const stepFeeds = {
          input_ids: new ort.Tensor('int64', BigInt64Array.from([BigInt(nxt)]), [1, 1]),
          past_attention_mask: new ort.Tensor('int64', pastMask, [1, pastMask.length]),
          position_id: new ort.Tensor('int64', BigInt64Array.from([BigInt(step)]), [1]),
          k_cache_in: kCache,
          v_cache_in: vCache,
        };
        let out = null;
        try {
          out = await this.decode.run(stepFeeds);
        } finally {
          disposeTensor(stepFeeds.input_ids);
          disposeTensor(stepFeeds.past_attention_mask);
          disposeTensor(stepFeeds.position_id);
        }
        // The run consumed the old cache; the outputs replace it.
        // (If run() threw, we never get here and the outer finally
        // disposes the still-current cache.)
        const oldK = kCache, oldV = vCache;
        const logits = pickOutput(out, this.decode, 'logits', 0);
        kCache = pickOutput(out, this.decode, 'k_cache_out', 1);
        vCache = pickOutput(out, this.decode, 'v_cache_out', 2);
        nxt = argmaxLastRow(logits);
        for (const t of Object.values(out)) {
          if (t !== kCache && t !== vCache) disposeTensor(t);
        }
        disposeTensor(oldK);
        disposeTensor(oldV);
        // The mask grows by one 1 for the token just fed.
        const grown = new BigInt64Array(pastMask.length + 1);
        grown.set(pastMask);
        grown[pastMask.length] = 1n;
        pastMask = grown;
        seq.push(nxt);
        if (nxt === EOS || nxt === PAD) stopped = 'eos';
      }

      return {
        text: decodeIds(this.id2token, seq),
        chunks: 1,
        hitCeiling: stopped === 'cap',
        stopped,
      };
    } finally {
      disposeTensor(kCache);
      disposeTensor(vCache);
    }
  }
}

// ---------------------------------------------------------- Korean guard
// Conservative garble check for Korean reads. Hayai also reads
// Japanese, so a Korean crop misread as Japanese comes back as kana.
// Flag only the clear case: the text contains kana (hiragana
// U+3040-309F, katakana U+30A0-30FF, halfwidth U+FF66-FF9D) AND
// Hangul syllables are a minority (< 50%) of the Hangul+kana+CJK
// letters. Real Korean — even with a kana SFX or a hanja word mixed
// in — stays unflagged; the caller decides what to do with a flag
// (log/drop), this never edits the text.
export function koreanGuard(text) {
  let hangul = 0, kana = 0, cjk = 0;
  for (const ch of text || '') {
    const cp = ch.codePointAt(0);
    if (cp >= 0xac00 && cp <= 0xd7a3) hangul++;
    else if ((cp >= 0x3040 && cp <= 0x309f)
      || (cp >= 0x30a0 && cp <= 0x30ff)
      || (cp >= 0xff66 && cp <= 0xff9d)) kana++;
    else if ((cp >= 0x4e00 && cp <= 0x9fff) || (cp >= 0x3400 && cp <= 0x4dbf)) cjk++;
  }
  const letters = hangul + kana + cjk;
  const bad = !!text && kana > 0 && hangul * 2 < letters;
  return {
    text,
    bad,
    reason: bad
      ? `kana ${kana}, hangul ${hangul} of ${letters} hangul+kana+cjk letters`
      : '',
  };
}
