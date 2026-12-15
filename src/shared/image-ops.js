// Low-level image ops for the ML host. All typed-array based, no DOM needed.
// Binary masks are Uint8Array with values 0/1 unless noted.
//
// Input validation (audit L14): dims/kernels/bins are programmer-supplied,
// so a bad shape throws instead of silently producing a wrong mask (a
// negative kernel used to dilate to all-zero / erode to all-one, bins<=0
// indexed hist[-1], a short buffer read as background). Current callers
// all pass sane values; these guards only fire on a future caller bug.
function checkDims(fn, w, h) {
  if (!Number.isInteger(w) || !Number.isInteger(h) || w < 1 || h < 1) {
    throw new RangeError(`${fn}: w/h must be positive integers, got ${w}x${h}`);
  }
}
function checkLen(fn, arr, need) {
  if (!arr || typeof arr.length !== 'number' || arr.length < need) {
    throw new RangeError(`${fn}: buffer too short, need ${need} elements, got ${arr ? arr.length : arr}`);
  }
}

export function resizeBilinearRGBA(src, sw, sh, dw, dh) {
  checkDims('resizeBilinearRGBA src', sw, sh);
  checkDims('resizeBilinearRGBA dst', dw, dh);
  checkLen('resizeBilinearRGBA', src, sw * sh * 4);
  const out = new Uint8ClampedArray(dw * dh * 4);
  const xr = sw / dw, yr = sh / dh;
  for (let y = 0; y < dh; y++) {
    // center-aligned sampling: dst pixel center -> src coords
    let sy = (y + 0.5) * yr - 0.5;
    sy = sy < 0 ? 0 : sy > sh - 1 ? sh - 1 : sy;
    const y0 = Math.floor(sy), y1 = Math.min(y0 + 1, sh - 1), wy = sy - y0;
    for (let x = 0; x < dw; x++) {
      let sx = (x + 0.5) * xr - 0.5;
      sx = sx < 0 ? 0 : sx > sw - 1 ? sw - 1 : sx;
      const x0 = Math.floor(sx), x1 = Math.min(x0 + 1, sw - 1), wx = sx - x0;
      const o = (y * dw + x) * 4;
      for (let c = 0; c < 4; c++) {
        const a = src[(y0 * sw + x0) * 4 + c], b = src[(y0 * sw + x1) * 4 + c];
        const cc = src[(y1 * sw + x0) * 4 + c], d = src[(y1 * sw + x1) * 4 + c];
        out[o + c] = a * (1 - wx) * (1 - wy) + b * wx * (1 - wy) + cc * (1 - wx) * wy + d * wx * wy;
      }
    }
  }
  return out;
}

// RGBA Uint8 -> Float32 NCHW RGB, /255
export function toNCHW(rgba, w, h) {
  checkDims('toNCHW', w, h);
  checkLen('toNCHW', rgba, w * h * 4);
  const out = new Float32Array(3 * h * w);
  for (let i = 0; i < w * h; i++) {
    const s = i * 4;
    out[i] = rgba[s] / 255;
    out[w * h + i] = rgba[s + 1] / 255;
    out[2 * w * h + i] = rgba[s + 2] / 255;
  }
  return out;
}

export function toGrayU8(rgba, w, h) {
  checkDims('toGrayU8', w, h);
  checkLen('toGrayU8', rgba, w * h * 4);
  const out = new Uint8ClampedArray(w * h);
  for (let i = 0; i < w * h; i++) {
    out[i] = 0.299 * rgba[i * 4] + 0.587 * rgba[i * 4 + 1] + 0.114 * rgba[i * 4 + 2];
  }
  return out;
}

// Otsu's method -> threshold in [0,255]
export function otsuThreshold(gray) {
  if (!gray || !gray.length) throw new RangeError('otsuThreshold: empty input');
  const hist = new Uint32Array(256);
  for (let i = 0; i < gray.length; i++) hist[Math.max(0, Math.min(255, gray[i] | 0))]++;
  const total = gray.length;
  let sum = 0;
  for (let t = 0; t < 256; t++) sum += t * hist[t];
  let sumB = 0, wB = 0, best = 0, thresh = 127;
  for (let t = 0; t < 256; t++) {
    wB += hist[t];
    if (!wB) continue;
    const wF = total - wB;
    if (!wF) break;
    sumB += t * hist[t];
    const mB = sumB / wB, mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > best) { best = between; thresh = t; }
  }
  return thresh;
}

// Two-pass connected components with stats (union-find). Returns labels Int32Array
// (0 = background, 1..N) and stats array indexed by label.
export function connectedComponentsWithStats(binary, w, h, connectivity = 8) {
  checkDims('connectedComponentsWithStats', w, h);
  checkLen('connectedComponentsWithStats', binary, w * h);
  if (connectivity !== 4 && connectivity !== 8) {
    throw new RangeError(`connectedComponentsWithStats: connectivity must be 4 or 8, got ${connectivity}`);
  }
  const labels = new Int32Array(w * h);
  const parent = [0];
  const find = (a) => { while (parent[a] !== a) { parent[a] = parent[parent[a]]; a = parent[a]; } return a; };
  const union = (a, b) => { a = find(a); b = find(b); if (a !== b) parent[Math.max(a, b)] = Math.min(a, b); };

  const nb4 = [[-1, 0], [0, -1]];
  const nb8 = [[-1, -1], [-1, 0], [-1, 1], [0, -1]];
  const nbs = connectivity === 8 ? nb8 : nb4;

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (!binary[i]) continue;
      const neighborLabels = [];
      for (const [dy, dx] of nbs) {
        const ny = y + dy, nx = x + dx;
        if (ny < 0 || nx < 0 || ny >= h || nx >= w) continue;
        const li = ny * w + nx;
        if (binary[li] && labels[li] > 0) neighborLabels.push(labels[li]);
      }
      if (!neighborLabels.length) {
        parent.push(parent.length);
        labels[i] = parent.length - 1;
      } else {
        const m = Math.min(...neighborLabels.map(find));
        labels[i] = m;
        for (const l of neighborLabels) union(m, l);
      }
    }
  }
  // second pass: flatten + relabel + stats
  const remap = new Int32Array(parent.length);
  const stats = [{ left: 0, top: 0, width: 0, height: 0, area: 0 }]; // index 0 = bg
  let n = 0;
  for (let i = 0; i < w * h; i++) {
    if (!labels[i]) continue;
    const r = find(labels[i]);
    if (!remap[r]) {
      remap[r] = ++n;
      stats.push({ left: w, top: h, width: 0, height: 0, area: 0, _right: -1, _bottom: -1 });
    }
    const nl = remap[r];
    labels[i] = nl;
    const st = stats[nl], x = i % w, y = (i / w) | 0;
    st.area++;
    if (x < st.left) st.left = x;
    if (y < st.top) st.top = y;
    if (x > st._right) st._right = x;
    if (y > st._bottom) st._bottom = y;
  }
  for (let k = 1; k < stats.length; k++) {
    const st = stats[k];
    st.width = st._right - st.left + 1;
    st.height = st._bottom - st.top + 1;
    delete st._right;
    delete st._bottom;
  }
  return { numLabels: n, labels, stats };
}

// Normalize a morphology kernel size. Kernels are odd squares centred on
// the pixel, so an even k has no centre: round UP to the next odd size,
// which is the effective kernel the old r=floor(k/2) code already applied
// (k=4 ran a 5-wide kernel) — now explicit instead of accidental. k<=1 is
// the identity. A non-finite k is a caller bug and throws: the old code
// turned k<0 into an empty loop (dilate all-zero, erode all-one).
function kernelRadius(fn, src, w, h, k, iterations) {
  checkDims(fn, w, h);
  checkLen(fn, src, w * h);
  if (!Number.isFinite(k)) throw new RangeError(`${fn}: kernel size must be finite, got ${k}`);
  if (!Number.isInteger(iterations) || iterations < 0) {
    throw new RangeError(`${fn}: iterations must be an integer >= 0, got ${iterations}`);
  }
  let kk = Math.floor(k);
  if (kk > 1 && kk % 2 === 0) kk++;
  return kk <= 1 ? 0 : (kk - 1) / 2;
}

// Binary dilate with square kernel kx×ky, iterations. Input/output Uint8 0/1.
// Border: replicate (clamped coordinates). Always returns a fresh array
// (the old iterations=0 path returned `src` itself, aliasing the caller).
export function dilate(src, w, h, k, iterations = 1) {
  const r = kernelRadius('dilate', src, w, h, k, iterations);
  if (r === 0 || iterations === 0) return Uint8Array.from(src.slice(0, w * h));
  let cur = src;
  for (let it = 0; it < iterations; it++) {
    const out = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let v = 0;
        for (let dy = -r; dy <= r && !v; dy++) {
          const ny = dy < -y ? 0 : dy > h - 1 - y ? h - 1 : y + dy;
          for (let dx = -r; dx <= r; dx++) {
            const nx = dx < -x ? 0 : dx > w - 1 - x ? w - 1 : x + dx;
            if (cur[ny * w + nx]) { v = 1; break; }
          }
        }
        out[y * w + x] = v;
      }
    }
    cur = out;
  }
  return cur;
}

export function erode(src, w, h, k, iterations = 1) {
  const r = kernelRadius('erode', src, w, h, k, iterations);
  if (r === 0 || iterations === 0) return Uint8Array.from(src.slice(0, w * h));
  let cur = src;
  for (let it = 0; it < iterations; it++) {
    const out = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let v = 1;
        for (let dy = -r; dy <= r && v; dy++) {
          const ny = y + dy;
          // Out of bounds counts as 0 (background), unlike dilate which
          // replicates the border: an edge-touching component must erode
          // on its edge side too, or morphClose is asymmetric at the crop
          // edge (a 3-wide block at x=0..2 would erode to 2-wide, not 1).
          if (ny < 0 || ny >= h) { v = 0; break; }
          for (let dx = -r; dx <= r; dx++) {
            const nx = x + dx;
            if (nx < 0 || nx >= w) { v = 0; break; }
            if (!cur[ny * w + nx]) { v = 0; break; }
          }
        }
        out[y * w + x] = v;
      }
    }
    cur = out;
  }
  return cur;
}

export function morphClose(src, w, h) {
  return erode(dilate(src, w, h, 3, 1), w, h, 3, 1);
}

// Fill holes in a binary mask (0/1): flood fill background from borders, invert.
export function fillHoles(src, w, h) {
  if (!Number.isInteger(w) || !Number.isInteger(h) || w < 0 || h < 0) {
    throw new RangeError(`fillHoles: w/h must be integers >= 0, got ${w}x${h}`);
  }
  // An empty mask has no holes; the old border seeding pushed negative
  // indices ((h-1)*w+x with h=0) into the flood stack.
  if (w === 0 || h === 0) return new Uint8Array(0);
  checkLen('fillHoles', src, w * h);
  const visited = new Uint8Array(w * h);
  const stack = [];
  for (let x = 0; x < w; x++) { stack.push(x); stack.push((h - 1) * w + x); }
  for (let y = 0; y < h; y++) { stack.push(y * w); stack.push(y * w + w - 1); }
  while (stack.length) {
    const i = stack.pop();
    if (visited[i] || src[i]) continue;
    visited[i] = 1;
    const x = i % w, y = (i / w) | 0;
    if (x > 0) stack.push(i - 1);
    if (x < w - 1) stack.push(i + 1);
    if (y > 0) stack.push(i - w);
    if (y < h - 1) stack.push(i + w);
  }
  const out = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) out[i] = src[i] || !visited[i] ? 1 : 0;
  return out;
}

export function padToMod(rgba, w, h, mod) {
  checkDims('padToMod', w, h);
  if (!Number.isInteger(mod) || mod < 1) {
    throw new RangeError(`padToMod: mod must be a positive integer, got ${mod}`);
  }
  checkLen('padToMod', rgba, w * h * 4);
  if (typeof rgba.subarray !== 'function') throw new TypeError('padToMod: rgba must be a typed array');
  const pw = Math.ceil(w / mod) * mod, ph = Math.ceil(h / mod) * mod;
  if (pw === w && ph === h) return { data: rgba, w, h };
  const out = new Uint8ClampedArray(pw * ph * 4).fill(0);
  for (let y = 0; y < h; y++) {
    out.set(rgba.subarray(y * w * 4, (y + 1) * w * 4), y * pw * 4);
  }
  return { data: out, w: pw, h: ph };
}

// Histogram of u8 data -> {bgVal} dominant bin center over `bins` bins in [0,256)
export function dominantBinCenter(data, bins = 16) {
  // bins is a histogram over the 256 gray levels: 1..256. bins<=0 used to
  // index hist[-1] and return a centre from an empty histogram.
  if (!Number.isInteger(bins) || bins < 1 || bins > 256) {
    throw new RangeError(`dominantBinCenter: bins must be an integer in 1..256, got ${bins}`);
  }
  if (!data || !data.length) throw new RangeError('dominantBinCenter: empty input');
  const hist = new Uint32Array(bins);
  for (let i = 0; i < data.length; i++) hist[Math.min(bins - 1, (data[i] * bins) >> 8)]++;
  let bi = 0;
  for (let b = 1; b < bins; b++) if (hist[b] > hist[bi]) bi = b;
  return (bi + 0.5) * (256 / bins);
}

// Mean brightness of RGBA pixels in [0,1]. Used to catch blank captures:
// an all-black (or empty) capture fed to the detector yields 2 bogus
// full-page boxes, so the pipeline validates this before detecting.
export function meanBrightness(rgba) {
  if (!rgba || !rgba.length) return 0;
  const n = rgba.length >>> 2;
  if (!n) return 0;
  let sum = 0;
  for (let i = 0; i < rgba.length; i += 4) sum += rgba[i] + rgba[i + 1] + rgba[i + 2];
  return sum / (n * 3 * 255);
}

// Browser canvas size guards. Canvas limits vary (Chrome ~16384px side,
// Firefox ~11180, Safari ~4096-8192); staying under 16MP / 8192px side avoids
// toBlob/getImageData failures everywhere. NOTE: content.js is a classic
// script (no modules) — it duplicates these constants; keep in sync.
export const MAX_RENDER_MP = 16;
export const MAX_RENDER_SIDE = 8192;
// Scale factor (<=1) to fit w,h within the canvas guards.
export function renderScale(w, h) {
  if (!(w > 0 && h > 0)) return 1;
  return Math.min(1,
    Math.sqrt(MAX_RENDER_MP * 1e6 / (w * h)),
    MAX_RENDER_SIDE / Math.max(w, h));
}
