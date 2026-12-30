// Lazy long-page regression (James, myreadingmanga 2026-12-30):
// 30 pictures, 3 loaded, 27 lazy not loaded yet. The run translated
// 2, one no-text, then ended "done" — the 27 never force-loaded /
// scrolled / continued. Covers:
// 1. force-load scrolls triggered-but-incomplete lazy pictures
//    into view until all 30 load (eager alone does not load them
//    in this stub — a JS-observer lazy page).
// 2. lazyContinuationWanted: partial + unresolved + progress
//    continues; zero progress / blocked-only / clean done stop.
// 3. Batch simulation: batch 1 (3 settled, 27 unresolved) wants
//    continuation, batch 2 (27 done, 0 unresolved) stops, all 30
//    reached exactly once.
// 4. Source: manual page runs pipeline force-load too, unresolved
//    makes the result partial (never false done), worker refires
//    auto/manual continuation, late force-load settle refires.
// Run: node hidden-audit/lazy-long-page-test.mjs
import { readFileSync } from 'node:fs';
import { lazyContinuationWanted } from '../src/shared/site-access.js';

let failures = 0;
const check = (name, cond) => {
  console.log((cond ? 'PASS' : 'FAIL') + ' ' + name);
  if (!cond) failures++;
};
const content = readFileSync(new URL('../src/content/content.js', import.meta.url), 'utf8');
const sw = readFileSync(new URL('../src/background/service-worker.js', import.meta.url), 'utf8');
const extract = (src, start, end) => {
  const a = src.indexOf(start);
  const b = src.indexOf(end, a);
  if (a < 0 || b < 0) throw new Error('extract failed: ' + start);
  return src.slice(a, b);
};

// --- 1. force-load scrolls 27 triggered-but-incomplete lazy pics ---
{
  const code = extract(content, 'async function forceLoadAllImagesInner()',
    '\n  // Diagnostic for the last inventory');
  const VH = 800, PIC_H = 1200, N = 30;
  const imgs = Array.from({ length: N }, (_, i) => {
    const im = {
      isConnected: true, complete: i < 3, naturalWidth: i < 3 ? 1000 : 0,
      naturalHeight: i < 3 ? 1410 : 0, loading: i < 3 ? 'eager' : 'lazy',
      dataset: {}, srcset: '', currentSrc: '',
      src: 'https://i4.example.com/images/page-' + (i + 1) + '.jpg',
      top: i * PIC_H, attrs: { width: '1000', height: '1410' },
      getAttribute(n) { return this.attrs[n] ?? null; },
      removeAttribute() {},
      getBoundingClientRect() { return { width: 800, height: PIC_H, top: this.top }; },
    };
    im.currentSrc = im.src;
    return im;
  });
  const win = {
    innerHeight: VH, scrollY: 0, scrollX: 0,
    scrollTo({ top }) {
      win.scrollY = top;
      // JS-observer lazy: a picture loads only once scrolled into
      // (or near) the viewport. Eager alone loaded nothing.
      for (const im of imgs) {
        if (!im.complete && im.top < top + VH) {
          im.complete = true; im.naturalWidth = 1000; im.naturalHeight = 1410;
        }
      }
    },
  };
  const deps = {
    allImages: () => imgs,
    invalidateImageCache: () => {},
    realSrc: (im) => im.dataset.src || im.dataset.ctOriginal || im.src,
    isPlaceholderUrl: (u) => /^data:/.test(String(u || '')),
    translatedMarkerStale: () => false,
    validOriginal: (im) => im.dataset.ctOriginal || '',
    ensureImgUid: (im) => 'uid' + imgs.indexOf(im),
    dedupeKey: (u) => String(u || ''),
    window: win,
    document: { hidden: false, documentElement: { scrollHeight: N * PIC_H }, body: { scrollHeight: N * PIC_H } },
    getComputedStyle: () => ({ overflowY: 'visible', display: 'block', visibility: 'visible' }),
    forceLoadResume: null, ctPageKey: () => 'https://example.com/chapter',
    location: { href: 'https://example.com/chapter' },
    imgStyleHidden: () => false, imgAncestorDisplayNone: () => false,
    ctMainFloor: () => 460,
    dataStamp: () => '',
  };
  const fn = new Function(...Object.keys(deps), code + '\nreturn forceLoadAllImagesInner;')(...Object.values(deps));
  const r = await fn();
  check('30 lazy: all 30 loaded after scroll', imgs.every(im => im.complete && im.naturalWidth));
  check('30 lazy: force-load counted 30/30', r.loaded === 30 && r.total === 30);
  check('30 lazy: force-load not partial', r.partial === false);
  check('30 lazy: scroll-through ran', r.scrolled === true && r.steps > 0);
  check('30 lazy: scroll position restored', win.scrollY === 0);
}

// --- 2. continuation guard ---
check('continue: partial+unresolved+progress',
  lazyContinuationWanted({ ok: true, partial: true, unresolved: 27, progress: 3 }));
check('continue: partial+forceLoadPartial+progress',
  lazyContinuationWanted({ ok: true, partial: true, forceLoadPartial: true, progress: 2 }));
check('continue: over-cap tail+progress',
  lazyContinuationWanted({ ok: true, partial: true, overCap: 10, progress: 50 }));
check('stop: zero progress (never-loading tail)',
  !lazyContinuationWanted({ ok: true, partial: true, unresolved: 27, progress: 0 }));
check('stop: blocked-only, nothing unresolved',
  !lazyContinuationWanted({ ok: true, partial: true, blockedBig: 27, progress: 3 }));
check('stop: clean done', !lazyContinuationWanted({ ok: true, progress: 30 }));
check('stop: cancelled',
  !lazyContinuationWanted({ ok: true, cancelled: true, partial: true, unresolved: 27, progress: 3 }));
check('stop: failed run',
  !lazyContinuationWanted({ ok: false, partial: true, unresolved: 27, progress: 3 }));

// --- 3. batch simulation: 3 settled + 27 unresolved, then tail ---
{
  const seen = [];
  let batches = 0, unresolved = 27, remaining = 30;
  for (;;) {
    batches++;
    if (batches > 5) break;
    const settled = Math.min(remaining, batches === 1 ? 3 : 27);
    for (let i = 0; i < settled; i++) seen.push(seen.length);
    remaining -= settled;
    const result = { ok: true, partial: unresolved > 0, unresolved, progress: settled };
    unresolved = 0; // force-load in the continuation batch loads the tail
    if (!lazyContinuationWanted(result)) break;
  }
  check('batches: tail reached in 2 batches, all 30 once',
    batches === 2 && seen.length === 30 && new Set(seen).size === 30);
}

// --- 4. source wiring ---
check('sw: manual page run pipelines force-load (not auto-only)',
  sw.includes('const isPipelined = !!(!manualSrc && !opts.drivePre);'));
check('sw: force-load starts for manual page run too',
  sw.includes('if (!manualSrc && !opts.drivePre) {'));
check('sw: manual translated pictures stay in the queue',
  sw.includes('pipe.keepTranslated'));
check('sw: unresolved tail makes result partial + named',
  sw.includes('unresolvedTail') && sw.includes('still loading'));
check('sw: auto continuation uses lazy guard',
  (sw.match(/lazyContinuationWanted\(/g) || []).length >= 3);
check('sw: manual continuation helper used by manual page sites',
  sw.includes('async function runManualPageWithContinuation') &&
  (sw.match(/runManualPageWithContinuation\(/g) || []).length >= 3);
check('content: late force-load settle refires after terminal',
  content.includes('ctLastRunOutcome') &&
  /notePartialProgress\(r\);[\s\S]{0,900}ctPartialRefire\(\)/.test(content));

console.log(failures ? failures + ' FAILURES' : 'ALL PASS');
process.exit(failures ? 1 : 0);
