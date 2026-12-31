// Round-7 HIGH A+B+D regressions (both trees):
// A (main) Drive viewer/identity render miss hung 30s: proven
//   holding/viewer/targeted/top always reply, unproven silent.
// B1/D3 settled failed/no-text abandoned when a translated picture
//   existed: settled picks before auto translated; cap-cut settled
//   named over-cap in the summary; manual revisit rotates.
// B2 cache-only tail grant popup: record-only, no pill/popup.
// B3 quota memory-only death: debt persisted at noteWorkDone,
//   incognito hashed, manual never.
// D1 frame probe stale cache: ct/frame-has-picture invalidates.
// D2 force-load complete placeholder/failed never listed: trigger/
//   refetch once, appended pictures triggered after scroll.
// Run: node hidden-audit/round7-abd-test.mjs
import { readFileSync } from 'node:fs';

let failures = 0;
const check = (name, cond) => {
  console.log((cond ? 'PASS' : 'FAIL') + ' ' + name);
  if (!cond) failures++;
};
const sw = readFileSync(new URL('../src/background/service-worker.js', import.meta.url), 'utf8');
const content = readFileSync(new URL('../src/content/content.js', import.meta.url), 'utf8');
const branch = content.includes('if (!frameProven) {'); // merged main+Korean: main render-gate shape
const extract = (src, start, end) => {
  const a = src.indexOf(start);
  const b = src.indexOf(end, a);
  if (a < 0 || b < 0) throw new Error('extract failed: ' + start);
  return src.slice(a, b);
};
const siteAccess = await import(new URL('../src/shared/site-access.js', import.meta.url));

// ---------- A ----------
if (!branch) {
  check('A proven holding/viewer/targeted/top may reply',
    content.includes('const canRefuse = window.top === window.self') &&
    content.includes('!!msg.targetedFrame || holdingProven || viewerProven'));
  check('A stale run replies when proven (no viewer silence)',
    content.includes("if (msg.runId !== latestRunId) { if (canRefuse) sendResponse({ ok: false, error: 'stale run' });") &&
    !content.includes('canRefuse && !isDriveViewerFrame'));
  check('A viewer mismatch/hidden/closed replies only when proven',
    content.includes("(!msg.viewerOnly || viewerProven || msg.targetedFrame)) sendResponse({ ok: false, error: 'stale Drive viewer frame'"));
  check('A render miss replies when proven (no 30s hang)',
    content.includes('if (replaced || canRefuse) sendResponse({ ok: true, replaced,'));
  check('A unproven identity frame still silent',
    content.includes('if (msg.identityOnly && !msg.targetedFrame && !identityProven) return false;'));
} else {
  check('A branch frameProven gate + always replies',
    content.includes('if (!frameProven) {') &&
    content.includes('sendResponse({ ok: true, replaced,'));
}

// ---------- B1/D3 ----------
{
  const { pickRunImages } = siteAccess;
  const pics = [
    ...Array.from({ length: 5 }, (_, i) => ({ src: 't' + i, translated: true })),
    { src: 'f0', translated: false }, { src: 'n0', translated: false },
  ];
  const mk = new Map([['f0', 'failed'], ['n0', 'noText']]);
  const r = pickRunImages(pics, { cap: 50, manual: false, markerKind: (im) => mk.get(im.src) || null });
  check('B1 translated+settled auto: settled picked first, none skipped',
    r.picked[0].src === 'f0' && r.picked[1].src === 'n0' &&
    r.picked.length === 7 && r.settledSkipped === 0 && r.settledFailedSkipped === 0);
  const many = [...Array.from({ length: 60 }, (_, i) => ({ src: 'f' + i, translated: false })),
    { src: 't', translated: true }];
  const b = pickRunImages(many, { cap: 50, manual: false, markerKind: () => 'failed' });
  check('B1/D3 60 settled+translated: cap batch + 10 named over-cap',
    b.picked.length === 50 && b.overCapList.length === 10 && b.settledFailedSkipped === 10);
  const head = Array.from({ length: 60 }, (_, i) => ({ src: 'p' + i, translated: false }));
  const mk2 = new Map(head.slice(0, 50).map((im) => [im.src, 'failed']));
  const a = pickRunImages(head, { cap: 50, manual: false, markerKind: (im) => mk2.get(im.src) || null });
  check('B1 failed head + unmarked tail: tail only, settled wait',
    a.picked.length === 10 && a.picked[0].src === 'p50' && a.overCapList.length === 0);
  const man = [...Array.from({ length: 40 }, (_, i) => ({ src: 't' + i, translated: true })),
    ...Array.from({ length: 40 }, (_, i) => ({ src: 'n' + i, translated: false }))];
  const seq = new Map(man.map((im, i) => [im, i + 1]));
  const c = pickRunImages(man, { cap: 50, manual: true,
    markerKind: (im) => (im.translated ? null : 'noText'), markerSeq: (im) => seq.get(im) });
  check('B1 manual revisit fills cap, no-text not abandoned, tail over-cap',
    c.picked.length === 50 && c.picked.some((im) => !im.translated) && c.overCapList.length === 30);
}

// ---------- B2 ----------
{
  check('B2 cache-only tail surfaces record-only',
    sw.includes('recordOnly: !!opts.cacheOnlyAuto'));
  const seg = extract(sw, 'async function surfaceMissingHosts(', '\nasync function checkImageHostPermissions(');
  const recordAt = seg.indexOf('await recordMissingHosts(ownerHost, cumulative);');
  const returnAt = seg.indexOf('if (opts.drivePre || opts.recordOnly) return cumulative;');
  const pillAt = seg.indexOf('MSG.PILL_NOTICE');
  const popupAt = seg.indexOf('openPopup');
  check('B2 record-only returns after recording, before pill/popup',
    recordAt >= 0 && returnAt > recordAt && pillAt > returnAt && popupAt > returnAt);
}

// ---------- B3 ----------
{
  const store = new Map();
  globalThis.chrome = { storage: { local: {
    get: async (k) => {
      const keys = Array.isArray(k) ? k : [k];
      const out = {};
      for (const key of keys) if (store.has(key)) out[key] = store.get(key);
      return out;
    },
    set: async (obj) => { for (const [k, v] of Object.entries(obj)) store.set(k, v); },
    remove: async (k) => { store.delete(k); },
  } } };
  const pro = await import(new URL('../src/shared/pro.js', import.meta.url));
  check('B3 recordPendingProUsage exported', typeof pro.recordPendingProUsage === 'function');
  const entry = { key: 'https://example.com/secret-page.jpg', w: 800, h: 1200, incognito: true };
  await pro.recordPendingProUsage([entry]);
  const pend = store.get('ct-pro-usage-pending');
  const pendText = JSON.stringify(pend || {});
  check('B3 debt persisted at work-done, incognito hashed (no raw URL)',
    !!pend && /incog2?:/.test(pendText) && !pendText.includes('secret-page'));
  const added = await pro.addProUsageForImages([entry]);
  check('B3 run-end count lands debt exactly once', added === 1);
  const again = await pro.addProUsageForImages([entry]);
  check('B3 same picture never double-counts', again === 0);
  check('B3 SW persists debt in pushDoneCountEntry, auto-only',
    sw.includes('const pushDoneCountEntry = (img) => {') &&
    sw.includes('if (opts.auto && settings && !proIsActive(settings) && anyProFeatureOn(settings)') &&
    (sw.match(/pushDoneCountEntry\(img\)/g) || []).length === 3 &&
    !sw.includes('doneCountEntries.push({ key: quotaKeyFor(img)'));
}

// ---------- D1 ----------
check('D1 frame probe invalidates image cache',
  /msg\.type === 'ct\/frame-has-picture' \|\|/.test(
    extract(content, 'Fresh image scan per image-reading message', 'invalidateImageCache();')));

// ---------- D2 ----------
{
  const code = extract(content,
    content.includes('async function forceLoadAllImagesInner()')
      ? 'async function forceLoadAllImagesInner()' : 'async function forceLoadAllImages()',
    '\n  // Diagnostic for the last inventory');
  const mkImg = (o) => {
    const im = {
      isConnected: true, complete: true, naturalWidth: 0, loading: 'eager',
      dataset: {}, srcset: '', _src: '', box: 800, attrs: {},
      get src() { return this._src; },
      set src(v) {
        this._src = v;
        if (v && !/^data:/.test(v)) { this.complete = true; this.naturalWidth = 800; }
      },
      getAttribute(n) { return this.attrs[n] ?? null; },
      removeAttribute(n) { if (n === 'src') { this._src = ''; this.complete = false; this.naturalWidth = 0; } },
      getBoundingClientRect() { return { width: this.box, height: this.box }; },
      ...o,
    };
    if (o && o.src) im._src = o.src;
    // Spread copied src as a plain property; restore the accessor
    // so trigger assignments simulate a load.
    Object.defineProperty(im, 'src', {
      get() { return this._src; },
      set(v) {
        this._src = v;
        if (v && !/^data:/.test(v)) { this.complete = true; this.naturalWidth = 800; }
      },
    });
    return im;
  };
  const placeholder = mkImg({ src: 'data:image/gif;base64,R0', naturalWidth: 1,
    dataset: { src: 'https://example.com/page1.jpg' } });
  const failed = mkImg({ src: 'https://example.com/page2.jpg' });
  const translated = mkImg({ src: 'data:image/webp;base64,AAAA', naturalWidth: 800,
    dataset: { ctOriginal: 'https://example.com/page3.jpg' } });
  const icon = mkImg({ src: 'https://example.com/icon.png', box: 16 });
  const loaded = mkImg({ src: 'https://example.com/page4.jpg', naturalWidth: 800 });
  const imgs = [placeholder, failed, translated, icon, loaded];
  const deps = {
    allImages: () => imgs,
    invalidateImageCache: () => {},
    realSrc: (im) => im.dataset.src || im.dataset.ctOriginal || im.src,
    isPlaceholderUrl: (u) => /^data:/.test(String(u || '')),
    translatedMarkerStale: () => false,
    validOriginal: (im) => im.dataset.ctOriginal || '',
    window: { innerHeight: 800, scrollY: 0, scrollX: 0, scrollTo: () => {} },
    document: { hidden: false, documentElement: { scrollHeight: 800 }, body: { scrollHeight: 800 } },
    getComputedStyle: () => ({ overflowY: 'visible' }),
    ctPartialForceLoadPending: false, ctPartialRefireCount: 0,
    forceLoadResume: null, ctPageKey: () => 'https://example.com/',
    location: { href: 'https://example.com/' },
    imgStyleHidden: () => false, ctMainFloor: () => 460,
    dataStamp: () => '',
  };
  const fnName = code.includes('forceLoadAllImagesInner') ? 'forceLoadAllImagesInner' : 'forceLoadAllImages';
  const fn = new Function(...Object.keys(deps), code + '\nreturn ' + fnName + ';')(...Object.values(deps));
  const r = await fn();
  check('D2 complete placeholder triggered to real URL',
    placeholder.src === 'https://example.com/page1.jpg' && placeholder.naturalWidth === 800);
  check('D2 complete failed picture refetched and loaded',
    failed.src === 'https://example.com/page2.jpg' && failed.naturalWidth === 800);
  check('D2 translated picture never touched',
    translated.src === 'data:image/webp;base64,AAAA');
  check('D2 broken icon not refetched', icon.naturalWidth === 0);
  check('D2 force-load not partial after triggers', r.partial === false && r.directTriggered >= 2);
}

console.log(failures ? failures + ' FAILURES' : 'ALL PASS');
process.exit(failures ? 1 : 0);
