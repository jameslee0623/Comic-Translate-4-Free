// Round-16 HIGH regressions (both trees):
// A main: small token manual unreachable when viewer frame
//    never registered + auto small empty forgets frame.
// B newest removed tombstone. C1 conditional verified
//    stamp (offscreen + bench). C2 main queued host
//    download after delete. C3 lifetime-unique attemptId.
//    C4 delete-after-want entry capture / queue / tap.
// D1 main partial poll extension + unacked visibility.
// D2 eager-only placeholder. D3 resume tail. D4 bottom
//    stable. D5 progress identity. D6 ancestor depth.
//    D7 episode volatile query.
// Run: node hidden-audit/round16-test.mjs
import { readFileSync } from 'node:fs';

let failures = 0;
const check = (name, cond) => {
  console.log((cond ? 'PASS' : 'FAIL') + ' ' + name);
  if (!cond) failures++;
};
const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const sw = read('../src/background/service-worker.js');
const content = read('../src/content/content.js');
const offscreen = read('../src/offscreen/offscreen.js');
const bench = read('../src/background/ml-bench-worker.js');
const modelSpecs = read('../src/shared/model-specs.js');
const isMain = sw.includes('discoverDriveViewerFrame');

// ---------- A ----------
if (isMain) {
  const a = sw.indexOf('async function discoverDriveViewerFrame');
  const seg = sw.slice(a, sw.indexOf('\n// Preview-live proof', a));
  const frameSeg = sw.slice(sw.indexOf('function driveViewerFrameFor'),
    sw.indexOf('// Round16 A (branch parity): broadcast discovery'));
  const run = async (reply, register) => {
    const frames = new Map();
    const chrome = { tabs: { sendMessage: async () => {
      if (register) frames.set(1, { frameId: 7, picId: reply.picId || '' });
      return reply;
    } } };
    const fn = new Function('chrome', 'withTimeout', 'MSG_TIMEOUT_MS',
      'driveViewerFrames', 'drivePicId',
      frameSeg + '\n' + seg + '; return discoverDriveViewerFrame;')(
      chrome, async (p) => p, 1000, frames, () => '');
    return fn(1, '');
  };
  check('A discovery registers never-claimed small viewer',
    await run({ ok: true, picId: '', open: true }, true) === 7);
  check('A discovery refuses closed viewer',
    await run({ ok: true, picId: '', open: false }, true) === null);
  check('A auto small empty does not forget frame wiring',
    sw.includes('viewerSmallProven') &&
    sw.includes('if (!viewerSmallProven &&') &&
    sw.includes("viewerFrame = await discoverDriveViewerFrame(") &&
    sw.includes("msg.type === 'ct/drive-viewer-here'") &&
    content.includes("msg.type === 'ct/drive-viewer-live'"));
} else {
  check('A branch broadcast discovery already present',
    sw.includes('askViewer(null)') &&
    content.includes("msg.type === 'ct/drive-viewer-live'") &&
    sw.includes("msg.type === 'ct/drive-viewer-here'"));
}

// ---------- B: newest tombstone ----------
{
  const store = {};
  globalThis.chrome = {
    runtime: { id: 'testid',
      getURL: (p) => 'chrome-extension://testid/' + p,
      onMessage: { addListener: () => {} },
      sendMessage: async () => undefined },
    storage: { local: {
      get: async (k) => ({ [k]: store[k] }),
      set: async (o) => Object.assign(store, o),
      remove: async (k) => { delete store[k]; } } },
    permissions: { contains: async () => false,
      getAll: async () => ({ origins: [] }),
      remove: async () => true, onAdded: { addListener: () => {} } },
  };
  const sa = await import('../src/shared/site-access.js');
  const key = sa.PENDING_SITE_GRANT_KEY;
  // Parent remove at 100, sub remove at 200, listed old first:
  // intent at 150 is after parent but before sub remove.
  store[key] = [
    { token: 't1', host: 'example.com', at: 100, state: 'removed' },
    { token: 't2', host: 'sub.example.com', at: 200, state: 'removed' },
  ];
  check('B newest tombstone wins (intent between removes)',
    await sa.siteRemovedAfterIntent('sub.example.com', 150) === true &&
    await sa.siteRemovedAfterIntent('sub.example.com', 250) === false &&
    await sa.siteRemovedAfterIntent('example.com', 150) === false);
  store[key] = [...store[key]].reverse();
  check('B newest tombstone wins regardless of order',
    await sa.siteRemovedAfterIntent('sub.example.com', 150) === true);
}

// ---------- C1/C2: fake IDB + model-specs ----------
{
  const records = new Map();
  let txQueue = Promise.resolve();
  class FakeTx {
    constructor() {
      this.reqs = [];
      const run = async () => {
        await null;
        for (let i = 0; i < this.reqs.length; i++) {
          const r = this.reqs[i];
          try { r.result = r.fn(); if (r.onsuccess) r.onsuccess(); }
          catch (e) { r.error = e; if (r.onerror) r.onerror(); }
          await null;
        }
        if (this.oncomplete) this.oncomplete();
      };
      txQueue = txQueue.then(run, run);
    }
    objectStore() {
      const mk = (fn) => {
        const r = { result: undefined, error: null, onsuccess: null, onerror: null, fn };
        this.reqs.push(r); return r;
      };
      return {
        get: (k) => mk(() => records.get(k)),
        getAllKeys: () => mk(() => [...records.keys()]),
        put: (rec) => mk(() => { records.set(rec.id, rec); }),
        delete: (k) => mk(() => { records.delete(k); }),
      };
    }
  }
  const fakeDb = { objectStoreNames: { contains: () => true },
    createObjectStore: () => {}, transaction: () => new FakeTx() };
  globalThis.indexedDB = { open: () => {
    const r = { result: fakeDb, error: null };
    queueMicrotask(() => { if (r.onsuccess) r.onsuccess(); });
    return r;
  } };
  const ms = await import('../src/shared/model-specs.js');
  const spec = ms.ALL_FILES.find(f => f.id === 'detector');
  const snap = { id: 'detector', bytes: spec.bytes, chunks: 1,
    chunkSizes: [spec.bytes], downloadedAt: 1000, attempt: 'a1',
    attemptAt: 900 };
  records.clear(); records.set('detector', { ...snap });
  check('C1 stamp lands on same manifest',
    await ms.stampVerifiedSha256(fakeDb, 'detector', snap, spec.sha256) === true &&
    records.get('detector').verifiedSha256 === spec.sha256);
  // Deleted during hash: manifest gone + tombstone.
  records.clear();
  records.set('ct-deleted~detector', { id: 'ct-deleted~detector', at: 2000 });
  check('C1 stamp does not resurrect deleted manifest',
    await ms.stampVerifiedSha256(fakeDb, 'detector', snap, spec.sha256) === false &&
    !records.has('detector'));
  // Fresh re-download manifest: stale snapshot must not overwrite.
  records.clear();
  records.set('detector', { ...snap, attempt: 'fresh', attemptAt: 3000,
    downloadedAt: 3100 });
  check('C1 stamp does not overwrite fresh manifest',
    await ms.stampVerifiedSha256(fakeDb, 'detector', snap, spec.sha256) === false &&
    records.get('detector').attempt === 'fresh' &&
    !records.get('detector').verifiedSha256);
  check('C1 offscreen+bench route conditional stamp, no idbPut stamp',
    offscreen.includes('stampVerifiedSha256(db, id, rec, spec.sha256)') &&
    bench.includes('stampVerifiedSha256(db, id, rec, spec.sha256)') &&
    !offscreen.includes('idbPut(db, { ...rec, verifiedSha256') &&
    !bench.includes('idbPut(db, { ...rec, verifiedSha256'));
  // C2 queued want: tombstone changed since trigger.
  records.clear();
  records.set('ct-deleted~detector', { id: 'ct-deleted~detector', at: 5000 });
  let err = '';
  try {
    await ms.downloadFileToIdb('detector', spec.url, null, null,
      { wantTombstoneAt: 0 });
  } catch (e) { err = String(e.message || e); }
  check('C2 queued download aborts when delete landed after want',
    /deleted during download/.test(err) &&
    !records.has('ct-download~detector') && !records.has('detector'));
  if (isMain) {
    check('C2 trigger passes tombstone/gen, host checks at dequeue',
      sw.includes('wantTombstoneAt, deleteGen: deleteGenAtTrigger') &&
      offscreen.includes('{ wantTombstoneAt }'));
  }
}

// ---------- C3/C4 ----------
{
  check('C3 lifetime-unique attempt id wiring',
    sw.includes('modelDownloadLifetimeId') &&
    sw.includes("modelDownloadLifetimeId + '-' + (++modelDownloadAttemptSeq)"));
  const cAt = sw.indexOf('const modelDownloadCompleted');
  const cSeg = sw.slice(cAt, sw.indexOf('const modelDownloadGaveUp', cAt));
  const api = new Function('MODEL_GROUPS',
    cSeg + '; return { isLatestModelAttempt, modelDownloadLatestAttempt };')(
    [{ id: 'detector', files: [{ id: 'detector' }] }]);
  api.modelDownloadLatestAttempt.set('detector', 'life2-1');
  check('C3 previous-lifetime zombie id is not latest',
    api.isLatestModelAttempt('detector', 'life1-1') === false &&
    api.isLatestModelAttempt('detector', 'life2-1') === true);
  const idx = (s) => sw.indexOf(s);
  check('C4 entry captures before awaits (downloadAll/wait/watchdog/tap)',
    idx('const wantGenAtDownloadAll') <
      idx('async function downloadAllMissingModels') + 600 &&
    sw.includes('const wantGenAtWait') &&
    sw.includes('const wantGenAtState = wantGenAtWait') &&
    sw.includes('const wantGenAtTick') &&
    sw.includes('const wantGenAtState = wantGenAtTick') &&
    sw.includes('const wantDeleteGenAtTap') &&
    idx('check the want generation BEFORE queueing') <
      idx('Startup restore still reading'));
  if (!isMain) {
    check('C4 branch queue gen checked before queueing/restart',
      sw.includes('hayaiManualRestartGen') &&
      sw.includes('queueHayaiManualRestart(f.id, queueKind, wantDeleteGens.get(f.id))') &&
      sw.includes('delete after the queued want'));
  }
}

// ---------- D1 ----------
check('D1 poll extension + unacked visibility restart',
  content.includes('checks > POLL_MAX && !ctPartialForceLoadPending') &&
  content.includes('checks > POLL_MAX * 30') &&
  content.includes('ctPartialForceLoadPending && !autoStartAcked'));

// ---------- D2/D3 needsScroll/resume functional ----------
{
  const a = content.indexOf('    const placeholderNeedsScroll');
  const seg = content.slice(a, content.indexOf('    let containersScrolled', a));
  const mk = ({ triggeredHas, hadResume, windowDone }) => {
    const im = { isConnected: true, complete: true, dataset: {},
      src: 'https://cdn.example/placeholder.png',
      currentSrc: 'https://cdn.example/placeholder.png' };
    const api = new Function(
      'skipForceLoad', 'imgStyleHidden', 'couldBecomeListedWork',
      'dataStamp', 'translatedMarkerStale', 'forceLoadTarget',
      'allImages', 'invalidateImageCache', 'triggered',
      'hadResume', 'resumeWindowDone', 'resumeContainers', 'isPlaceholderUrl',
      seg + '; return { needsScroll, resumeHasTail };')(
      () => 'placeholder', () => false, () => true, () => 's',
      () => false, () => null, () => [im], () => {},
      new Set(triggeredHas ? [im] : []), hadResume, windowDone, [],
      (u) => /placeholder/.test(u));
    return api;
  };
  check('D2 triggered placeholder keeps needsScroll',
    mk({ triggeredHas: true, hadResume: false, windowDone: false })
      .needsScroll() === true);
  check('D3 resume unscanned tail scrolls with no DOM work',
    mk({ triggeredHas: false, hadResume: true, windowDone: false })
      .resumeHasTail() === true &&
    mk({ triggeredHas: false, hadResume: true, windowDone: true })
      .resumeHasTail() === false &&
    content.includes('(needsScroll() || resumeHasTail())'));
  check('D2 eager-only placeholder not marked triggered wiring',
    content.includes('eager-only on a placeholder') &&
    content.includes('if (liveNow && !isPlaceholderUrl(liveNow)) triggered.add(im);'));
}

// ---------- D4 ----------
check('D4 bottom stable window + height-growth tail',
  content.includes('BOTTOM_STABLE_CHECKS = 10') &&
  content.includes('bottomStable >= BOTTOM_STABLE_CHECKS') &&
  content.includes('boxBottomStable >= BOTTOM_STABLE_CHECKS') &&
  content.includes('heightGrewTail') &&
  content.includes('tailLeft || countPending()'));

// ---------- D5 progress identity ----------
{
  const cAt = content.indexOf('    let loaded = 0, total = 0;');
  const cSeg = content.slice(cAt,
    content.indexOf('    // Round16 D3/D4:', cAt));
  const pimg = (src, uid) => ({
    isConnected: true, complete: true, naturalWidth: 900,
    src, currentSrc: src, dataset: uid ? { ctUid: uid } : {},
    getBoundingClientRect: () => ({ width: 900, height: 1200 }),
    getAttribute: () => null,
  });
  let seq = 0;
  const count = (imgs) => new Function(
    'allImages', 'ctMainFloor', 'translatedMarkerStale', 'imgStyleHidden',
    'isPlaceholderUrl', 'dataStamp', 'realSrc', 'imgAncestorDisplayNone',
    'dedupeKey', 'ensureImgUid',
    cSeg + '; return { loaded, total };')(
    () => imgs, () => 460, () => false, () => false,
    (u) => /placeholder/.test(u), () => 'stamp',
    (im) => im.src, () => false,
    (u) => String(u).split('?')[0],
    (im) => im.dataset.ctUid || (im.dataset.ctUid = 'uid-' + (++seq)));
  const variants = count([
    pimg('https://cdn.example/a.jpg?w=800&sig=1'),
    pimg('https://cdn.example/a.jpg?w=1600&sig=2'),
    pimg('https://cdn.example/b.jpg'),
  ]);
  check('D5 signed/size variants count once', variants.total === 2);
  const placeholders = count([
    pimg('https://cdn.example/placeholder.png'),
    pimg('https://cdn.example/placeholder.png'),
    pimg('https://cdn.example/placeholder.png'),
  ]);
  check('D5 placeholders count per element', placeholders.total === 3);
}

// ---------- D6 ancestor depth/shadow ----------
{
  const a = content.indexOf('  function imgAncestorDisplayNone');
  const seg = content.slice(a, content.indexOf('  function imgOpacityZero', a));
  const mkChain = (depth, hiddenAt, shadowAt) => {
    let el = null;
    for (let i = depth; i >= 1; i--) {
      const node = { _hidden: i === hiddenAt, parentElement: el,
        getRootNode: () => ({ host: null }) };
      if (i === shadowAt && el) {
        node.parentElement = null;
        const hostEl = el;
        node.getRootNode = () => ({ host: hostEl });
      }
      el = node;
    }
    return { parentElement: el };
  };
  const fn = new Function('getComputedStyle',
    seg + '; return imgAncestorDisplayNone;')(
    (el) => ({ display: el._hidden ? 'none' : 'block' }));
  check('D6 display:none beyond depth 20 found',
    fn(mkChain(35, 30, -1)) === true &&
    fn(mkChain(35, -1, -1)) === false);
  check('D6 shadow host crossed',
    fn(mkChain(10, 8, 5)) === true);
}

// ---------- D7 episode volatile ----------
{
  const a = content.indexOf('  function ctEpisodeKey');
  const seg = content.slice(a, content.indexOf('  function ctPageKey', a));
  const key = new Function('location',
    seg + '; return ctEpisodeKey;')({ href: 'https://x.example/read?id=1' });
  const base = key('https://x.example/read?id=chapter-a&chapter=3');
  check('D7 volatile query churn same episode',
    key('https://x.example/read?id=chapter-a&chapter=3&_=123&ts=9&timestamp=9&cb=x&rand=1&nocache=1&sessionid=abc&_t=5') === base &&
    key('https://x.example/read?session=zz&chapter=3&id=chapter-a') === base);
  check('D7 id/chapter kept distinct',
    key('https://x.example/read?id=chapter-b&chapter=3') !== base &&
    key('https://x.example/read?id=chapter-a&chapter=4') !== base);
}

console.log(failures ? failures + ' FAILURES' : 'ALL PASS');
process.exit(failures ? 1 : 0);
