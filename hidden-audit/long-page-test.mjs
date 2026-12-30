// Long-page regression tests (James: translate every picture above
// the size limit, never stop after no-text).
// 1. A slice displayed 800x100 (one dimension < 120) is eligible and
//    lists; thumbnails/icons below the limit stay out.
// 2. A head of >= 50 no-text/failed pictures cannot block the tail:
//    settled pictures are skipped by the pick, each batch newly
//    settles pictures (continuation progress), tail reached, and
//    the loop terminates.
// Run: node hidden-audit/long-page-test.mjs
import { readFileSync } from 'node:fs';
import {
  displayedPictureEligible, inventoryListedSize,
  pickRunImages, overCapContinuationWanted,
} from '../src/shared/site-access.js';

let failures = 0;
const check = (name, cond) => {
  console.log((cond ? 'PASS' : 'FAIL') + ' ' + name);
  if (!cond) failures++;
};

// --- eligibility by long dimension ---
check('800x100 slice eligible @460', displayedPictureEligible(800, 100, 460));
check('100x800 slice eligible @460', displayedPictureEligible(100, 800, 460));
check('460x20 strip eligible @460 (above limit)', displayedPictureEligible(460, 20, 460));
check('200x150 thumbnail not eligible', !displayedPictureEligible(200, 150, 460));
check('48x48 icon not eligible', !displayedPictureEligible(48, 48, 460));
check('800x0 not displayed', !displayedPictureEligible(800, 0, 460));
check('150x50 eligible when limit lowered to 100', displayedPictureEligible(150, 50, 100));
check('800x100 slice lists in inventory', inventoryListedSize(800, 100, 460));
check('300x300 below-min still lists (reported skipped)', inventoryListedSize(300, 300, 460));
check('119x119 does not list', !inventoryListedSize(119, 119, 460));

// --- pick simulation: 120 no-text pictures, batches of 50 ---
{
  const pics = Array.from({ length: 120 }, (_, i) => ({ src: 'p' + i, translated: false }));
  const markers = new Map();
  const seen = [];
  let batches = 0;
  for (;;) {
    batches++;
    if (batches > 10) break;
    const pick = pickRunImages(pics, { cap: 50, manual: false, markerKind: (im) => markers.get(im.src) || null });
    let settledNew = 0;
    for (const im of pick.picked) {
      seen.push(im.src);
      if (!markers.has(im.src)) settledNew++;
      markers.set(im.src, 'noText');
    }
    const cont = overCapContinuationWanted({ ok: true, overCap: pick.unmarkedOverCap, progress: settledNew });
    if (!cont) break;
  }
  check('120 no-text: tail reached in 3 batches', batches === 3 && seen.length === 120);
  check('120 no-text: no picture repeated', new Set(seen).size === 120);
  check('120 no-text: last picture ran', seen.includes('p119'));
}

// --- failed head: auto advances, manual retries after tail ---
{
  const pics = Array.from({ length: 60 }, (_, i) => ({ src: 'p' + i, translated: false }));
  const markers = new Map(pics.slice(0, 50).map((im) => [im.src, 'failed']));
  const auto = pickRunImages(pics, { cap: 50, manual: false, markerKind: (im) => markers.get(im.src) || null });
  check('failed head auto: picks only the 10 tail pictures',
    auto.picked.length === 10 && auto.picked[0].src === 'p50' && auto.unmarkedOverCap === 0);
  check('failed head auto: settled failed counted for done-record block',
    auto.settledFailedSkipped === 50);
  const manual = pickRunImages(pics, { cap: 50, manual: true, markerKind: (im) => markers.get(im.src) || null });
  check('failed head manual: tail first, then failed retry fills batch',
    manual.picked.length === 50 && manual.picked[0].src === 'p50' && manual.picked[10].src === 'p0');
}

// --- translated + settled: done record must not earn over failed ---
{
  const pics = [
    ...Array.from({ length: 5 }, (_, i) => ({ src: 't' + i, translated: true })),
    { src: 'f0', translated: false },
    { src: 'n0', translated: false },
  ];
  const markers = new Map([['f0', 'failed'], ['n0', 'noText']]);
  const pick = pickRunImages(pics, { cap: 50, manual: false, markerKind: (im) => markers.get(im.src) || null });
  check('translated+settled auto: settled picks before translated (round7 B1)',
    pick.picked.length === 7 && pick.picked[0].src === 'f0');
  check('translated+settled auto: no settled skipped', pick.settledFailedSkipped === 0);
}

// --- only settled left: re-pick (fresh visit re-check / failed retry) ---
{
  const pics = Array.from({ length: 60 }, (_, i) => ({ src: 'p' + i, translated: false }));
  const markers = new Map(pics.map((im) => [im.src, 'noText']));
  const pick = pickRunImages(pics, { cap: 50, manual: false, markerKind: (im) => markers.get(im.src) || null });
  check('only settled: re-picks a batch, no unmarked tail', pick.picked.length === 50 && pick.unmarkedOverCap === 0);
}

// --- continuation guard ---
check('continuation: settled progress refires', overCapContinuationWanted({ ok: true, overCap: 10, progress: 50 }));
check('continuation: zero progress stops', !overCapContinuationWanted({ ok: true, overCap: 10, progress: 0 }));
check('continuation: no tail stops', !overCapContinuationWanted({ ok: true, overCap: 0, progress: 50 }));

// --- source twins stay in sync ---
const content = readFileSync(new URL('../src/content/content.js', import.meta.url), 'utf8');
const popup = readFileSync(new URL('../src/ui/popup.js', import.meta.url), 'utf8');
const sw = readFileSync(new URL('../src/background/service-worker.js', import.meta.url), 'utf8');
for (const [name, src] of [['content', content], ['popup', popup]]) {
  check(name + ' collector: slice-eligible formula', src.includes('if (w > 0 && h > 0 && Math.max(w, h) >= min) return true;'));
  check(name + ' collector: no 120x120 eligibility gate', !src.includes('w >= 120 && h >= 120 && Math.max(w, h) >= min'));
}
check('content inventory: listedSize slice floor', content.includes('const listedSize = (w, h) =>'));
check('content inventory: inList uses listedSize', content.includes('listedSize(r.width, r.height)'));
check('content findMainImage: slice floor', content.includes('Math.max(r.width, r.height) >= min'));
check('sw: list-images passes minImageSize', sw.includes("type: 'ct/list-images'") && sw.includes('minImageSize: minSize'));
check('sw: cache-only never marks settled (cacheMiss rotation only, round8 B1)', sw.includes("notePageProgress(tabId, tabUrl, img, 'cacheMiss')") && !sw.includes("opts.cacheOnlyAuto) return;\n      if (notePageProgress(tabId, tabUrl, img, kind)"));
check('sw: no-text progress is settledNew', sw.includes('progress: settledNew'));
check('sw: done record not blocked by no-text', !sw.includes('!missedDetail.length && !noTextImgs'));
check('sw: failed marker blocks done record (scoped to current picture/inventory)',
  sw.includes('!pageHasFailedMarker(tabId, tabUrl, failedMarkerScope('));

console.log(failures ? failures + ' FAILURES' : 'ALL PASS');
process.exit(failures ? 1 : 0);
