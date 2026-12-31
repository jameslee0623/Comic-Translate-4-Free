// Round-10 HIGH regressions (both trees; A2/C branch-only):
// A1 viewer main proof crowned the loaded filmstrip thumbnail
//    while the larger preview was still loading (findMainImage
//    skips incomplete): main element proven = largest displayed
//    incl. incomplete; loading larger main waits/misses, never
//    thumbnail confirm.
// A2 (branch) visible token viewer refused at render entry:
//    token viewer + run main identity entry proof, main parity.
// C (branch) Baberu deleted during Hayai OCR: garbled fallback
//    text kept + cached. Missing fallback surfaces so fg/pre
//    re-wait + retry before cache; OOM keeps.
// D1 force-load JS-observer placeholder/empty src never
//    scrolled: eligible placeholder/empty needs scroll, still
//    placeholder after = partial.
// D2 marker eviction >5000: evicting a settled marker is not
//    continuation progress (no eviction progress loop).
// Run: node hidden-audit/round10-test.mjs
import { readFileSync } from 'node:fs';

let failures = 0;
const check = (name, cond) => {
  console.log((cond ? 'PASS' : 'FAIL') + ' ' + name);
  if (!cond) failures++;
};
const sw = readFileSync(new URL('../src/background/service-worker.js', import.meta.url), 'utf8');
const content = readFileSync(new URL('../src/content/content.js', import.meta.url), 'utf8');
const branch = /hayai/i.test(sw);
const siteAccess = await import(new URL('../src/shared/site-access.js', import.meta.url));

// ---------- A1 ----------
{
  // Extract largestDisplayedImageEl and run it with stubs.
  const at = content.indexOf('function largestDisplayedImageEl');
  const end = content.indexOf('function findMainImage', at);
  check('A1 largestDisplayedImageEl exists before findMainImage', at >= 0 && end > at);
  const src = content.slice(at, end);
  const mk = (w, h, complete, hidden) => ({
    isConnected: true, complete, naturalWidth: complete ? w : 0, _hidden: !!hidden,
    getBoundingClientRect: () => ({ width: w, height: h }),
  });
  const run = (imgs) => new Function('allImages', 'copyHidden',
    src + '; return largestDisplayedImageEl();')(() => imgs, (im) => im._hidden);
  const thumb = mk(200, 200, true);
  const previewLoading = mk(900, 1200, false);
  check('A1 loading larger preview beats loaded thumbnail',
    run([thumb, previewLoading]) === previewLoading);
  check('A1 failed larger preview still largest (miss, not thumbnail)',
    run([thumb, mk(900, 1200, true)]) !== thumb);
  // Round11 A3 supersedes: thumbnail alone is below the
  // main-sized floor and never proves as main.
  check('A1 style-hidden large copy excluded, thumb below floor',
    run([thumb, mk(900, 1200, false, true)]) === null);
  check('A1 below floor excluded', run([mk(100, 100, true)]) === null);
  // Render: proof settled before any paint; bounded wait; miss
  // paints nothing; verify step cannot resurrect thumbnail.
  const probeAt = content.indexOf('const probeViewerMain = () => {');
  const paintAt = content.indexOf('replacedEl = replaceImageByUid', probeAt);
  const seg = probeAt >= 0 ? content.slice(probeAt, probeAt + 9000) : '';
  check('A1 viewer main proof before uid/src paint', probeAt >= 0 && paintAt > probeAt &&
    seg.includes('if (!driveMainMiss)'));
  check('A1 proof names largest incl incomplete',
    seg.includes('largestDisplayedImageEl()') && !seg.includes('const mainNow = findMainImage'));
  check('A1 loading unproven main waits bounded, then miss',
    seg.includes('viewerMain.mainElNow.complete') &&
    seg.includes('Date.now() - waitT0 >= 10000') &&
    seg.includes('if (!viewerMain.mainProven) driveMainMiss = true;'));
  check('A1 confirm target is proven main, never thumbnail alone',
    seg.includes('replacedEl = mainElNow') &&
    content.includes('replaced = !!replacedEl && !driveMainMiss') &&
    content.includes('thumbnail paint alone is not done'));
  check('A1 verify-main step skipped for viewer render/miss',
    content.includes("!pageChangedMidRender && !driveMainRequired && !driveMainMiss"));
}

// ---------- A2 (branch) ----------
if (branch && content.includes('const tokenViewerProven')) {
  const at = content.indexOf('const tokenViewerProven');
  const seg = at >= 0 ? content.slice(at, at + 1800) : '';
  check('A2 token viewer entry proof: visible + src/uid or run main',
    at >= 0 && seg.includes('!driveViewerPicId()') &&
    seg.includes("document.visibilityState === 'visible'") &&
    seg.includes('frameHasPicture(msg.srcUrl, msg.uid, true)') &&
    seg.includes('frameHasPicture(latestRunMainSrc, null, true)'));
  check('A2 token proof admitted in frameProven + viewerOnly gate',
    seg.includes('tokenViewerProven ||') &&
    content.includes('msg.viewerOnly && !driveViewerProvenNow() && !tokenViewerProven'));
}

// ---------- C (branch) ----------
if (branch) {
  const off = readFileSync(new URL('../src/offscreen/offscreen.js', import.meta.url), 'utf8');
  const at = off.indexOf("await ensureModel('ocr-baberu'); baberuReady = true;");
  const seg = at >= 0 ? off.slice(at, at + 1400) : '';
  check('C missing Baberu fallback surfaces (throw), OOM/other keeps',
    at >= 0 && seg.includes('/not in local cache|') && seg.includes('throw e;') &&
    seg.includes('fallbackKept = true'));
  check('C fg recovery re-waits + retries on Baberu missing',
    sw.includes('Baberu OCR deleted during OCR — re-downloading for this picture.') &&
    sw.includes('baberuOcrDeleteRecovery'));
  check('C pre recovery re-waits + retries on Baberu missing',
    sw.includes('Pre-translate: Baberu OCR deleted during OCR — re-downloading for this picture.'));
}

// ---------- D1 ----------
{
  const at = content.indexOf('const placeholderNeedsScroll = (im) => {');
  const end = content.indexOf('const needsScroll = () => {', at);
  check('D1 placeholderNeedsScroll exists', at >= 0 && end > at);
  const couldAt = content.indexOf('    const couldBecomeListedWork = (im) => {');
  const couldSeg = content.slice(couldAt,
    content.indexOf('    const countPending', couldAt));
  const src = couldSeg + content.slice(at, end);
  const isPlaceholderUrl = (u) => !u || /^data:/i.test(u) || /placeholder|spacer|1x1/i.test(u);
  const run = (im) => new Function(
    'translatedMarkerStale', 'isPlaceholderUrl', 'dataStamp', 'skipForceLoad', 'imgStyleHidden',
    'ctMainFloor', 'imgAncestorDisplayNone',
    src + '; return placeholderNeedsScroll;')(
    () => false, isPlaceholderUrl, (s) => 'stamp:' + s,
    (x) => x._skip || null, (x) => !!x._hidden,
    () => 460, () => false)(im);
  const mk = (o) => ({
    dataset: {}, currentSrc: '', src: '', _skip: null, _hidden: false,
    getBoundingClientRect: () => ({ width: o.boxW || 0, height: o.boxH || 0 }),
    getAttribute: (n) => (n === 'width' ? o.attrW : o.attrH) || null,
    ...o,
  });
  check('D1 big placeholder (JS observer, no data-*) needs scroll',
    run(mk({ src: 'https://x/placeholder.gif', boxW: 800, boxH: 1000, _skip: 'placeholder' })) === true);
  check('D1 empty src big box needs scroll',
    run(mk({ src: '', boxW: 800, boxH: 1000 })) === true);
  check('D1 declared size eligible with collapsed box',
    run(mk({ src: '', boxW: 800, boxH: 0, attrW: '800', attrH: '1000' })) === true);
  check('D1 unknown size (0 box, no attrs) cannot prove tiny',
    run(mk({ src: '' })) === true);
  check('D1 provably tiny attrs excluded',
    run(mk({ src: '', _skip: 'tiny-attrs', attrW: '16', attrH: '16' })) === false);
  check('D1 small displayed spacer excluded',
    run(mk({ src: 'https://x/1x1.gif', boxW: 1, boxH: 1 })) === false);
  check('D1 real src excluded',
    run(mk({ src: 'https://x/page1.jpg', boxW: 800, boxH: 1000 })) === false);
  check('D1 style-hidden excluded',
    run(mk({ src: '', boxW: 800, boxH: 1000, _hidden: true })) === false);
  check('D1 already-translated excluded',
    run(mk({ src: 'data:image/webp;base64,AAAA', boxW: 800, boxH: 1000,
      dataset: { ctOriginal: 'https://x/page1.jpg' } })) === false);
  check('D1 needsScroll + containers consult placeholder eligibility',
    content.includes('placeholderNeedsScroll(im) ||') &&
    content.includes('if (scrollWorkPic(im)) return true;') &&
    content.includes('!scrollWorkPic(im)) continue;'));
  check('D1 still placeholder after scroll = partial (needsScroll in partial)',
    /(partial:|const partial =).*needsScroll\(\)/.test(content));
}

// ---------- D2 ----------
{
  const { createProgressMarkers, overCapContinuationWanted } = siteAccess;
  const img = (n) => ({ src: 'https://x/' + n + '.jpg', uid: 'u' + n });
  const m = createProgressMarkers({ identityKey: (im) => im.src, maxEntriesPerPage: 3 });
  check('D2 settling within cap is progress',
    m.note('p', img(1), 'noText') === true &&
    m.note('p', img(2), 'failed') === true &&
    m.note('p', img(3), 'noText') === true);
  check('D2 note evicting settled marker is NOT progress',
    m.note('p', img(4), 'noText') === false);
  check('D2 re-settling evicted head still not progress (no loop)',
    m.note('p', img(1), 'noText') === false &&
    m.note('p', img(2), 'failed') === false);
  // Continuation simulation: >cap page, batches of 2, progress
  // gate — must terminate.
  const m2 = createProgressMarkers({ identityKey: (im) => im.src, maxEntriesPerPage: 4 });
  let batches = 0, settled = new Set();
  for (;;) {
    batches++;
    if (batches > 20) break;
    const assigned = m2.assign('p', [1, 2, 3, 4, 5, 6].map(img));
    const work = [1, 2, 3, 4, 5, 6].map(img).filter((im) => !assigned.has(im));
    if (!work.length) break;
    let progress = 0;
    for (const im of work.slice(0, 2)) if (m2.note('p', im, 'noText')) progress++;
    const overCap = Math.max(0, work.length - 2);
    if (!overCapContinuationWanted({ ok: true, overCap, progress })) break;
  }
  check('D2 over-cap continuation terminates past marker cap', batches <= 20);
  // Evicting done/cacheMiss still counts (no settled resurrection).
  const m3 = createProgressMarkers({ identityKey: (im) => im.src, maxEntriesPerPage: 2 });
  m3.note('p', img(1), 'done');
  m3.note('p', img(2), 'done');
  check('D2 note evicting done marker still progress',
    m3.note('p', img(3), 'noText') === true);
}

console.log(failures ? failures + ' FAILURES' : 'ALL PASS');
process.exit(failures ? 1 : 0);
