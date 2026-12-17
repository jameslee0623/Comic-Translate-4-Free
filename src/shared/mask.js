// Inference logic ported from ogkalu2/comic-translate
// (Apache License 2.0, https://github.com/ogkalu2/comic-translate).
// Text-removal mask generation. Faithful port of the comic-translate algorithm:
//   modules/detection/utils/content.py  (detect_content_mask_in_bbox)
//   modules/utils/image_utils.py        (build_block_mask_data, _select_text_like_components,
//                                        build_bubble_clip_mask, clip_mask_components_to_bubble,
//                                        generate_mask)
//
// Masks are Uint8Array 0/255 (public) — internals use 0/1.
import {
  toGrayU8, otsuThreshold, connectedComponentsWithStats,
  dilate, erode, morphClose, fillHoles, dominantBinCenter,
} from './image-ops.js';
import { adjustTextLineCoords } from './textblock.js';

function isFiniteBox(xyxy) {
  return Array.isArray(xyxy) && xyxy.length >= 4 &&
    xyxy.slice(0, 4).every(v => Number.isFinite(v));
}
function maskAny(mask) {
  for (let i = 0; i < mask.length; i++) if (mask[i]) return true;
  return false;
}

// ---- detect_content_mask_in_bbox ------------------------------------------------
// Otsu on grayscale, dual polarity (dark text + light text), CC filtering:
// keep (area > 10 OR (area >= 4 AND w,h <= 6)) AND 1px border margin AND
// (area < 50% of crop when crop > 150 px). Returns 0/255 mask.
export function detectContentMaskInBbox(cropRgba, w, h, minArea = 10, margin = 1) {
  if (!Number.isInteger(w) || !Number.isInteger(h) || w < 1 || h < 1) {
    throw new RangeError(`detectContentMaskInBbox: w/h must be positive integers, got ${w}x${h}`);
  }
  if (!cropRgba || cropRgba.length < w * h * 4) {
    throw new RangeError(`detectContentMaskInBbox: crop too short for ${w}x${h} RGBA`);
  }
  if (!Number.isFinite(minArea) || minArea < 0 || !Number.isFinite(margin) || margin < 0) {
    throw new RangeError(`detectContentMaskInBbox: bad minArea/margin ${minArea}/${margin}`);
  }
  const gray = toGrayU8(cropRgba, w, h);
  const t = otsuThreshold(gray);
  let mn = 255, mx = 0;
  for (let i = 0; i < gray.length; i++) { if (gray[i] < mn) mn = gray[i]; if (gray[i] > mx) mx = gray[i]; }
  const black = new Uint8Array(w * h), white = new Uint8Array(w * h);
  let anyB = false, anyW = false;
  for (let i = 0; i < gray.length; i++) {
    if (gray[i] < t) { black[i] = 1; anyB = true; }
    if (gray[i] > t) { white[i] = 1; anyW = true; }
  }
  if (!anyB) for (let i = 0; i < gray.length; i++) black[i] = gray[i] === mn ? 1 : 0;
  if (!anyW) for (let i = 0; i < gray.length; i++) white[i] = gray[i] === mx ? 1 : 0;
  const mb = maskFromComponentStats(black, w, h, minArea, margin);
  const mw = maskFromComponentStats(white, w, h, minArea, margin);
  const out = new Uint8Array(w * h);
  for (let i = 0; i < out.length; i++) out[i] = (mb[i] || mw[i]) ? 255 : 0;
  return out;
}

function maskFromComponentStats(binary, w, h, minArea, margin) {
  const { numLabels, labels, stats } = connectedComponentsWithStats(binary, w, h, 8);
  const out = new Uint8Array(w * h);
  if (numLabels <= 0) return out;
  const keep = new Set();
  for (let l = 1; l <= numLabels; l++) {
    const st = stats[l];
    const areaOk = st.area > minArea || (st.area >= 4 && st.width <= 6 && st.height <= 6);
    const borderOk = st.left >= margin && st.top >= margin &&
      st.left + st.width <= w - margin && st.top + st.height <= h - margin;
    let bigOk = true;
    if (w * h > 150) bigOk = st.area < 0.5 * w * h;
    if (areaOk && borderOk && bigOk) keep.add(l);
  }
  if (!keep.size) return out;
  for (let i = 0; i < labels.length; i++) if (keep.has(labels[i])) out[i] = 255;
  return out;
}

// ---- crop bounds ----------------------------------------------------------------
function resolveBlockCropBounds(imgW, imgH, blk, defaultPadding = 5) {
  let [cx1, cy1, cx2, cy2] = adjustTextLineCoords(blk.xyxy, 10, 10, imgW, imgH);
  if (blk.text_class === 'text_bubble' && isFiniteBox(blk.bubble_xyxy)) {
    const [bx1, by1, bx2, by2] = blk.bubble_xyxy.map(v => Math.round(v));
    const margin = Math.max(4, Math.min(defaultPadding + 3, 12));
    const insetY = Math.max(2, Math.min(defaultPadding + 1, 8));
    cx1 = Math.min(cx1, Math.max(0, bx1 - margin));
    cy1 = Math.min(cy1, Math.max(0, by1 + insetY));
    cx2 = Math.max(cx2, Math.min(imgW, bx2 + margin));
    cy2 = Math.max(cy2, Math.min(imgH, by2 - insetY));
  }
  return [cx1, cy1, cx2, cy2];
}

// ---- _select_text_like_components ------------------------------------------------
// Keep CCs anchored in the detector box; admit near-neighbors only on size/row/column
// similarity; reject sparse long CCs as bubble outlines. Input 0/255, output 0/255.
function selectTextLikeComponents(cropMask255, textBounds, searchPadding) {
  const w = cropMask255.w, h = cropMask255.h;
  const binary = new Uint8Array(w * h);
  for (let i = 0; i < binary.length; i++) binary[i] = cropMask255.data[i] ? 1 : 0;
  const { numLabels, labels, stats } = connectedComponentsWithStats(binary, w, h, 4);
  const out = new Uint8Array(w * h);
  if (numLabels <= 0) return { data: out, w, h };

  const [tx1, ty1, tx2, ty2] = textBounds.map(v => Math.round(v));
  const sx1 = Math.max(0, tx1 - searchPadding), sy1 = Math.max(0, ty1 - searchPadding);
  const sx2 = Math.min(w, tx2 + searchPadding), sy2 = Math.min(h, ty2 + searchPadding);
  if (sx2 <= sx1 || sy2 <= sy1) return { data: out, w, h };

  const candidateSet = new Set();
  for (let y = sy1; y < sy2; y++) for (let x = sx1; x < sx2; x++) {
    const l = labels[y * w + x];
    if (l > 0) candidateSet.add(l);
  }
  const candidates = [...candidateSet];
  if (!candidates.length) return { data: out, w, h };

  const cx1 = Math.max(0, tx1 - 2), cy1 = Math.max(0, ty1 - 2);
  const cx2 = Math.min(w, tx2 + 2), cy2 = Math.min(h, ty2 + 2);
  const coreCounts = new Map();
  for (let y = cy1; y < cy2; y++) for (let x = cx1; x < cx2; x++) {
    const l = labels[y * w + x];
    if (l > 0) coreCounts.set(l, (coreCounts.get(l) || 0) + 1);
  }

  const textW = Math.max(1, tx2 - tx1), textH = Math.max(1, ty2 - ty1);
  const outlineLenTh = Math.max(24, Math.round(0.3 * Math.max(textW, textH)));
  const isOutline = (l) => {
    const st = stats[l];
    const density = st.area / Math.max(1, st.width * st.height);
    return density < 0.08 && Math.max(st.width, st.height) > outlineLenTh;
  };

  const anchors = [];
  for (const l of candidates) {
    const st = stats[l];
    const coreCoverage = (coreCounts.get(l) || 0) / Math.max(1, st.area);
    if (coreCoverage >= 0.2 && !isOutline(l)) anchors.push(l);
  }
  if (!anchors.length) return { data: out, w, h };

  const keep = new Set(anchors);
  for (const l of candidates) {
    if (keep.has(l) || isOutline(l)) continue;
    const st = stats[l];
    const x = st.left, y = st.top, cw = st.width, ch = st.height, area = Math.max(1, st.area);
    for (const a of anchors) {
      const as = stats[a];
      const ax = as.left, ay = as.top, aw = as.width, ah = as.height;
      const areaSim = Math.min(area, as.area) / Math.max(area, as.area);
      const hSim = Math.min(ch, ah) / Math.max(ch, ah);
      const wSim = Math.min(cw, aw) / Math.max(cw, aw);
      const rowOv = Math.max(0, Math.min(y + ch, ay + ah) - Math.max(y, ay));
      const colOv = Math.max(0, Math.min(x + cw, ax + aw) - Math.max(x, ax));
      const hGap = Math.max(0, Math.max(x, ax) - Math.min(x + cw, ax + aw));
      const vGap = Math.max(0, Math.max(y, ay) - Math.min(y + ch, ay + ah));
      const sameRow = rowOv >= 0.5 * Math.min(ch, ah) && hSim >= 0.45 &&
        hGap <= Math.max(18, Math.round(0.8 * Math.max(ch, ah)));
      const sameCol = colOv >= 0.5 * Math.min(cw, aw) && wSim >= 0.45 &&
        vGap <= Math.max(18, Math.round(0.8 * Math.max(cw, aw)));
      if (areaSim >= 0.18 && (sameRow || sameCol)) { keep.add(l); break; }
    }
  }
  for (let i = 0; i < labels.length; i++) if (keep.has(labels[i])) out[i] = 255;
  return { data: out, w, h };
}

// ---- build_bubble_clip_mask ------------------------------------------------------
// Returns boolean clip mask (crop coords) for the bubble interior, or an inset ellipse
// fallback. Flood-fills the bubble background color from the text seed bbox.
function buildBubbleClipMask(cropW, cropH, bounds, bubbleXyxy, inset, pageGray, pageW, pageH, seedBbox) {
  const [x1, y1] = bounds;
  const [bx1r, by1r, bx2r, by2r] = bubbleXyxy.map(v => Math.round(v));
  // fallback ellipse in crop coords
  const ex1 = bx1r + inset - x1, ey1 = by1r + inset - y1;
  const ex2 = bx2r - inset - x1, ey2 = by2r - inset - y1;
  const ecx = (ex1 + ex2) / 2, ecy = (ey1 + ey2) / 2;
  const erx = Math.max(1, (ex2 - ex1) / 2), ery = Math.max(1, (ey2 - ey1) / 2);
  const ellipse = new Uint8Array(cropW * cropH);
  for (let y = 0; y < cropH; y++) for (let x = 0; x < cropW; x++) {
    const dx = (x - ecx) / erx, dy = (y - ecy) / ery;
    if (dx * dx + dy * dy <= 1) ellipse[y * cropW + x] = 1;
  }

  try {
    const margin = 5;
    const cyy1 = Math.max(0, by1r - margin), cyy2 = Math.min(pageH, by2r + margin);
    const cxx1 = Math.max(0, bx1r - margin), cxx2 = Math.min(pageW, bx2r + margin);
    const cw = cxx2 - cxx1, ch = cyy2 - cyy1;
    if (cw <= 0 || ch <= 0) return ellipse;
    const crop = new Uint8ClampedArray(cw * ch);
    for (let y = 0; y < ch; y++) crop.set(pageGray.subarray((cyy1 + y) * pageW + cxx1, (cyy1 + y) * pageW + cxx2), y * cw);

    let sx1, sy1, sx2, sy2;
    if (seedBbox) [sx1, sy1, sx2, sy2] = seedBbox.map(v => Math.round(v));
    else { const mcx = (bx1r + bx2r) >> 1, mcy = (by1r + by2r) >> 1; sx1 = mcx - 5; sx2 = mcx + 5; sy1 = mcy - 5; sy2 = mcy + 5; }
    const sry1 = Math.max(0, sy1 - cyy1), sry2 = Math.min(ch, sy2 - cyy1);
    const srx1 = Math.max(0, sx1 - cxx1), srx2 = Math.min(cw, sx2 - cxx1);
    if (sry2 <= sry1 || srx2 <= srx1) return ellipse;

    const seedRegion = [];
    for (let y = sry1; y < sry2; y++) for (let x = srx1; x < srx2; x++) seedRegion.push(crop[y * cw + x]);
    if (!seedRegion.length) return ellipse;
    const bgVal = dominantBinCenter(Uint8ClampedArray.from(seedRegion));
    const bgMask = new Uint8Array(cw * ch);
    for (let i = 0; i < bgMask.length; i++) bgMask[i] = Math.abs(crop[i] - bgVal) <= 20 ? 1 : 0;
    const { labels } = connectedComponentsWithStats(bgMask, cw, ch, 4);
    const seedLabels = new Set();
    for (let y = sry1; y < sry2; y++) for (let x = srx1; x < srx2; x++) {
      if (bgMask[y * cw + x]) { const l = labels[y * cw + x]; if (l > 0) seedLabels.add(l); }
    }
    if (!seedLabels.size) return ellipse;
    const bubbleMask = new Uint8Array(cw * ch);
    for (let i = 0; i < bubbleMask.length; i++) bubbleMask[i] = seedLabels.has(labels[i]) ? 1 : 0;

    // Segmentation validation. The old check sampled ON the detector box
    // edge: for a bordered rectangular narration box that edge is the black
    // border itself, so touch was ~0, validation always failed, and the
    // ellipse fallback clipped the box corners out of the mask — corner
    // text was never inpainted (reproduced synthetically 2026-12-15:
    // corner glyphs 0/256 masked, center 256/256). Sample 3px INSIDE the
    // box instead, and also accept a rectangle-like component outright:
    // a filled rectangle covers ~all of its bbox, an ellipse pi/4 = 0.785,
    // so fill >= 0.88 separates them. A component touching the crop edge
    // leaked into the page background (crop is bubble + 5px margin) and
    // is rejected either way.
    // Fill must be measured AFTER hole-filling (2026-12-16, nhentai
    // 643595 p5 on James's screen): glyph holes are not background, so
    // measuring the raw component gave fill 0.815-0.851 for dense
    // rectangular boxes — under 0.88, ellipse fallback, corner glyphs
    // survived. Hole-filled, the same boxes measure 0.996-1.000 and the
    // page's oval bubble 0.867, so the threshold separates as intended.
    // (Touch stayed 0 even sampled inside: the detector bubble box is
    // ~8-11px larger than the drawn box, so 3px inside the detector box
    // is still outside the interior. Rect-like acceptance carries it.)
    let filled = fillHoles(bubbleMask, cw, ch);
    const bRY1 = by1r - cyy1, bRY2 = by2r - cyy1, bRX1 = bx1r - cxx1, bRX2 = bx2r - cxx1;
    let compArea = 0, compX1 = cw, compY1 = ch, compX2 = -1, compY2 = -1;
    for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) {
      if (!filled[y * cw + x]) continue;
      compArea++;
      if (x < compX1) compX1 = x; if (x > compX2) compX2 = x;
      if (y < compY1) compY1 = y; if (y > compY2) compY2 = y;
    }
    if (!compArea) return ellipse;
    const leaked = compX1 <= 0 || compY1 <= 0 || compX2 >= cw - 1 || compY2 >= ch - 1;
    const compFill = compArea / Math.max(1, (compX2 - compX1 + 1) * (compY2 - compY1 + 1));
    const rectLike = compFill >= 0.88 &&
      compX1 >= bRX1 - 6 && compY1 >= bRY1 - 6 && compX2 <= bRX2 + 6 && compY2 <= bRY2 + 6;
    let touch = 0, total = 0;
    const si = 3;
    const sample = (yy, xx) => { if (yy >= 0 && yy < ch && xx >= 0 && xx < cw) { total++; if (filled[yy * cw + xx]) touch++; } };
    for (let x = Math.max(0, bRX1 + si); x < Math.min(cw, bRX2 - si); x++) { sample(bRY1 + si, x); sample(bRY2 - 1 - si, x); }
    for (let y = Math.max(0, bRY1 + si); y < Math.min(ch, bRY2 - si); y++) { sample(y, bRX1 + si); sample(y, bRX2 - 1 - si); }
    const touchOk = total > 0 && touch / total >= 0.5;
    if (leaked || (!touchOk && !rectLike)) return ellipse;

    const segInset = Math.min(2, inset);
    if (segInset > 0) {
      // cross-shaped 3x3 erode
      let cur = filled;
      for (let it = 0; it < segInset; it++) {
        const out = new Uint8Array(cw * ch);
        for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) {
          const i = y * cw + x;
          out[i] = (cur[i] && (x > 0 ? cur[i - 1] : 0) && (x < cw - 1 ? cur[i + 1] : 0) &&
            (y > 0 ? cur[i - cw] : 0) && (y < ch - 1 ? cur[i + cw] : 0)) ? 1 : 0;
        }
        cur = out;
      }
      filled = cur;
    }
    // map back to bounds coords
    const finalClip = new Uint8Array(cropW * cropH);
    const oy1 = Math.max(y1, cyy1), oy2 = Math.min(bounds[3], cyy2);
    const ox1 = Math.max(bounds[0], cxx1), ox2 = Math.min(bounds[2], cxx2);
    if (oy2 > oy1 && ox2 > ox1) {
      for (let y = oy1; y < oy2; y++) for (let x = ox1; x < ox2; x++) {
        if (filled[(y - cyy1) * cw + (x - cxx1)]) finalClip[(y - y1) * cropW + (x - x1)] = 1;
      }
    }
    if (seedBbox) {
      const sp = 2;
      const enx1 = Math.max(0, sx1 - sp - x1), eny1 = Math.max(0, sy1 - sp - y1);
      const enx2 = Math.min(cropW, sx2 + sp - x1), eny2 = Math.min(cropH, sy2 + sp - y1);
      for (let y = eny1; y < eny2; y++) for (let x = enx1; x < enx2; x++) {
        const i = y * cropW + x;
        if (ellipse[i]) finalClip[i] = 1;
      }
    }
    return finalClip;
  } catch { return ellipse; }
}

// ---- clip_mask_components_to_bubble ------------------------------------------------
function clipMaskComponentsToBubble(cropMask255, cropW, cropH, bounds, bubbleXyxy, inset,
    pageGray, pageW, pageH, seedBbox, dilateK, dilateIt) {
  const clip = buildBubbleClipMask(cropW, cropH, bounds, bubbleXyxy, inset, pageGray, pageW, pageH, seedBbox);
  if (!clip) {
    const d = dilate(to01(cropMask255), cropW, cropH, dilateK, dilateIt);
    return from01(d);
  }
  const binary = to01(cropMask255);
  const { numLabels, labels } = connectedComponentsWithStats(binary, cropW, cropH, 4);
  const overlapping = new Set();
  for (let i = 0; i < labels.length; i++) {
    if (labels[i] > 0 && clip[i]) overlapping.add(labels[i]);
  }
  if (!overlapping.size) return new Uint8Array(cropW * cropH);
  const kept = new Uint8Array(cropW * cropH);
  for (let i = 0; i < labels.length; i++) {
    if (overlapping.has(labels[i])) kept[i] = clip[i] ? 255 : 0;
  }
  if (dilateK > 0) {
    const d = dilate(to01(kept), cropW, cropH, dilateK, dilateIt);
    const out = new Uint8Array(cropW * cropH);
    for (let i = 0; i < out.length; i++) out[i] = (clip[i] && d[i]) || (kept[i] === 255) ? 255 : 0;
    return out;
  }
  return kept;
}

function to01(m255) { const o = new Uint8Array(m255.length); for (let i = 0; i < o.length; i++) o[i] = m255[i] ? 1 : 0; return o; }
function from01(m01) { const o = new Uint8Array(m01.length); for (let i = 0; i < o.length; i++) o[i] = m01[i] ? 255 : 0; return o; }

function cropPageRgba(pageRgba, pageW, x1, y1, x2, y2) {
  const w = x2 - x1, h = y2 - y1;
  const out = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    out.set(pageRgba.subarray(((y1 + y) * pageW + x1) * 4, ((y1 + y) * pageW + x2) * 4), y * w * 4);
  }
  return out;
}

// ---- build_block_mask_data ----------------------------------------------------------
// Returns {mask: 0/255 Uint8Array, w, h, bounds:[x1,y1,x2,y2]} or null.
export function buildBlockMaskData(pageRgba, pageW, pageH, pageGray, blk, defaultPadding = 5) {
  if (!blk || (!blk.text && !blk.translation)) return null;
  // No text box: resolveBlockCropBounds -> adjustTextLineCoords would
  // throw destructuring null, killing the whole mask stage for every
  // block. Skip this block instead. Non-finite coords are the same
  // class: NaN comparisons used to return null only by accident, after
  // NaN crop bounds had flowed through the arithmetic (audit L14).
  if (!isFiniteBox(blk.xyxy)) return null;
  if (!Number.isInteger(pageW) || !Number.isInteger(pageH) || pageW < 1 || pageH < 1 ||
      !pageRgba || pageRgba.length < pageW * pageH * 4 ||
      !pageGray || pageGray.length < pageW * pageH) {
    throw new RangeError(`buildBlockMaskData: bad page shape ${pageW}x${pageH}`);
  }
  if (!Number.isFinite(defaultPadding) || defaultPadding < 0) defaultPadding = 5;
  const [cx1, cy1, cx2, cy2] = resolveBlockCropBounds(pageW, pageH, blk, defaultPadding);
  const cw = cx2 - cx1, ch = cy2 - cy1;
  if (cw <= 0 || ch <= 0) return null;
  const crop = cropPageRgba(pageRgba, pageW, cx1, cy1, cx2, cy2);

  let cropMask = detectContentMaskInBbox(crop, cw, ch);
  if (!maskAny(cropMask)) return null;
  cropMask = from01(morphClose(to01(cropMask), cw, ch));

  const isBubble = blk.text_class === 'text_bubble' && isFiniteBox(blk.bubble_xyxy);
  const [tx1, ty1, tx2, ty2] = blk.xyxy.map(v => Math.round(v));
  const textBounds = [tx1 - cx1, ty1 - cy1, tx2 - cx1, ty2 - cy1];
  const searchPadding = Math.max(16, Math.min(defaultPadding + 23, 32));
  // Filter to text-like components for BOTH bubble and free text. Free text
  // on textured/photo backgrounds otherwise masks huge non-text areas,
  // producing giant LaMa patches (slow, blurry, OOM-prone).
  const preSelectMask = cropMask;
  const sel = selectTextLikeComponents({ data: cropMask, w: cw, h: ch }, textBounds, searchPadding);
  cropMask = sel.data;
  // Anchor failure: selectTextLikeComponents returns an all-zero mask when
  // no component reaches the core-coverage anchor threshold. The pre-select
  // `any` check above ran before selection, so without this re-check the
  // empty mask would be returned as a valid entry and the original text
  // would never be inpainted. Fall back to the pre-select mask, which is
  // known non-empty.
  if (!maskAny(cropMask)) cropMask = preSelectMask;

  const k = Math.min(defaultPadding, 3), iters = 2;
  let dilated;
  if (isBubble) {
    const inset = Math.max(1, k);
    dilated = clipMaskComponentsToBubble(cropMask, cw, ch, [cx1, cy1, cx2, cy2],
      blk.bubble_xyxy, inset, pageGray, pageW, pageH, blk.xyxy, k, iters);
    // final envelope: detector envelope + 2px, plus 5x5x1 halo of admitted components
    const fp = 2;
    const ex1 = Math.max(0, tx1 - cx1 - fp), ey1 = Math.max(0, ty1 - cy1 - fp);
    const ex2 = Math.min(cw, tx2 - cx1 + fp), ey2 = Math.min(ch, ty2 - cy1 + fp);
    const halo = dilate(to01(cropMask), cw, ch, 5, 1);
    const applyEnvelope = (m) => {
      const out = new Uint8Array(cw * ch);
      for (let y = 0; y < ch; y++) for (let x = 0; x < cw; x++) {
        const inEnv = x >= ex1 && x < ex2 && y >= ey1 && y < ey2;
        out[y * cw + x] = (inEnv || halo[y * cw + x]) ? m[y * cw + x] : 0;
      }
      return out;
    };
    dilated = applyEnvelope(dilated);
    // Audit M25: the bubble clip can zero the mask (no component overlaps
    // the clip when the bubble segmentation misfires, e.g. background
    // colour matches the page), and the envelope can finish the job.
    // Returning that as a valid entry inpaints nothing and leaves the
    // original text under the translation, silently. Fall back to the
    // pre-clip mask (known non-empty) through the same envelope — the
    // envelope+halo still bounds it to the detector box neighbourhood.
    if (!maskAny(dilated)) {
      console.warn('[mask] bubble clip produced an empty mask; falling back to pre-clip mask');
      dilated = applyEnvelope(from01(dilate(to01(cropMask), cw, ch, k, iters)));
    }
  } else {
    dilated = from01(dilate(to01(cropMask), cw, ch, k, iters));
  }
  // Final invariant: never hand back an all-zero mask as a valid entry.
  if (!maskAny(dilated)) {
    console.warn('[mask] empty mask after all stages; dropping block mask');
    return null;
  }
  return { mask: dilated, w: cw, h: ch, bounds: [cx1, cy1, cx2, cy2] };
}

// ---- generate_mask ------------------------------------------------------------------
// Full-page 0/255 mask from all blocks.
export function generateMask(pageRgba, pageW, pageH, pageGray, blkList, defaultPadding = 5) {
  if (!Number.isInteger(pageW) || !Number.isInteger(pageH) || pageW < 1 || pageH < 1 ||
      !pageRgba || pageRgba.length < pageW * pageH * 4 ||
      !pageGray || pageGray.length < pageW * pageH) {
    throw new RangeError(`generateMask: bad page shape ${pageW}x${pageH}`);
  }
  const full = new Uint8Array(pageW * pageH);
  const entries = [];
  // No blocks is a valid page (nothing to mask), not a crash (audit L14:
  // a null list used to throw). A non-array truthy value is a caller bug.
  if (blkList == null) return { mask: full, entries };
  if (!Array.isArray(blkList)) throw new TypeError('generateMask: blkList must be an array');
  for (const blk of blkList) {
    const e = buildBlockMaskData(pageRgba, pageW, pageH, pageGray, blk, defaultPadding);
    if (!e) continue;
    entries.push({ block: blk, ...e });
    const [cx1, cy1] = e.bounds;
    for (let y = 0; y < e.h; y++) {
      for (let x = 0; x < e.w; x++) {
        if (e.mask[y * e.w + x]) full[(cy1 + y) * pageW + (cx1 + x)] = 255;
      }
    }
  }
  return { mask: full, entries };
}
