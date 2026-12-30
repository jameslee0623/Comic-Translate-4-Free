// Round-4 D HIGH regressions (both trees):
// D1 translated collector / wasTranslatedEl skip a reused element
//    whose lazy/srcset identity is a NEW picture (stale marker):
//    new host must join the grant ask, old host must not, and the
//    element must inventory untranslated with the new src.
// D2 version-change replay clear wipes live run records: both
//    wipes keep records whose run is live in this worker.
// Run: node hidden-audit/round4-d-test.mjs
import { readFileSync } from 'node:fs';

let failures = 0;
const check = (name, cond) => {
  console.log((cond ? 'PASS' : 'FAIL') + ' ' + name);
  if (!cond) failures++;
};
const sw = readFileSync(new URL('../src/background/service-worker.js', import.meta.url), 'utf8');
const content = readFileSync(new URL('../src/content/content.js', import.meta.url), 'utf8');
const popup = readFileSync(new URL('../src/ui/popup.js', import.meta.url), 'utf8');
const extract = (src, start, end) => {
  const a = src.indexOf(start);
  const b = src.indexOf(end, a);
  if (a < 0 || b < 0) throw new Error('extract failed: ' + start);
  return src.slice(a, b);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- D1 collector (content + popup twins) ----------
function collectorHosts(src, imgs) {
  const code = extract(src, src === content
    ? '  function collectPageHostsInFrame(' : 'function collectPageHostsInFrame(',
    src === content ? '\n  function allImages()' : '\nlet cachedImageHosts');
  const document = { querySelectorAll: (sel) => (sel === 'img' ? imgs : []) };
  const location = { href: 'https://reader.example.com/ch1', hostname: 'reader.example.com' };
  return new Function('document', 'location', code + '\nreturn collectPageHostsInFrame;')(
    document, location)(460);
}
const fakeImg = (attrs, parentElement = null) => ({
  src: attrs.src || '', currentSrc: attrs.src || '',
  naturalWidth: 0, naturalHeight: 0, parentElement,
  getAttribute: (n) => (n in attrs ? attrs[n] : null),
  getBoundingClientRect: () => ({ width: 800, height: 1000 }),
});
const RENDER = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB';
const OLD = 'https://old.example.com/p1.jpg';
const NEW = 'https://new.example.com/p2.jpg';
for (const [name, src] of [['content', content], ['popup', popup]]) {
  const same = collectorHosts(src, [fakeImg({
    src: RENDER, 'data-ct-original': OLD, 'data-src': RENDER, 'data-srcset': RENDER,
  })]);
  check(name + ' collector: translated same identity skipped', same.length === 0);

  const staleLazy = collectorHosts(src, [fakeImg({
    src: RENDER, 'data-ct-original': OLD, 'data-src': NEW,
  })]);
  check(name + ' collector: stale marker new lazy host asked, old not',
    staleLazy.includes('https://new.example.com') && !staleLazy.some((h) => h.endsWith('://old.example.com')));

  const staleSet = collectorHosts(src, [fakeImg({
    src: RENDER, 'data-ct-original': OLD,
    srcset: NEW + ' 800w, https://new.example.com/p2-big.jpg 1600w',
  })]);
  check(name + ' collector: stale marker new srcset host asked, old not',
    staleSet.includes('https://new.example.com') && !staleSet.some((h) => h.endsWith('://old.example.com')));

  const sameSet = collectorHosts(src, [fakeImg({
    src: RENDER, 'data-ct-original': OLD,
    srcset: OLD + ' 800w, https://old.example.com/p1-big.jpg 1600w',
  })]);
  check(name + ' collector: srcset containing marker identity skipped',
    sameSet.length === 0);

  const source = { getAttribute: (n) => ({ srcset: NEW + ' 800w' }[n] ?? null) };
  const pic = { tagName: 'PICTURE', querySelectorAll: () => [source] };
  const stalePic = collectorHosts(src, [fakeImg({
    src: RENDER, 'data-ct-original': OLD, 'data-src': RENDER,
  }, pic)]);
  check(name + ' collector: stale marker new picture-source host asked',
    stalePic.includes('https://new.example.com') && !stalePic.some((h) => h.endsWith('://old.example.com')));

  const invalid = collectorHosts(src, [fakeImg({
    src: RENDER, 'data-ct-original': RENDER, 'data-src': NEW,
  })]);
  check(name + ' collector: invalid (data:) marker never skips',
    invalid.includes('https://new.example.com'));

  const liveNew = collectorHosts(src, [fakeImg({
    src: NEW, 'data-ct-original': OLD, 'data-src': RENDER,
  })]);
  check(name + ' collector: live new picture asked, stale marker host not',
    liveNew.includes('https://new.example.com') && !liveNew.some((h) => h.endsWith('://old.example.com')));

  const sameLazy = collectorHosts(src, [fakeImg({
    src: RENDER, 'data-ct-original': OLD, 'data-src': OLD,
  })]);
  check(name + ' collector: same-identity lazy (swap-back) skipped',
    sameLazy.length === 0);
}

// ---------- D1 wasTranslatedEl / realSrc ----------
{
  const code = [
    extract(content, '  function isPlaceholderUrl(', '\n  // Best (largest)'),
    extract(content, '  function srcsetBestUrl(', '\n  // Lazy-load fallback'),
    ...(content.includes('  function validOriginal(')
      ? [extract(content, '  function validOriginal(', '\n  function realSrc(')] : []),
    extract(content, '  function realSrc(', '\n  // Which picture'),
    extract(content, '  function dataStamp(', '\n  function elementIdentitySrc('),
    extract(content, '\n  const VOLATILE_Q', '\n  // Uid identity'),
  ].join('\n');
  const location = { href: 'https://reader.example.com/ch1/' };
  const api = new Function('location',
    'const pageIdentity = (u) => String(u || "");\n' + code +
    '\nreturn { realSrc, wasTranslatedEl, translatedMarkerStale, dataStamp };')(location);
  const img = (attrs, dataset = {}) => ({
    src: attrs.src || '', currentSrc: attrs.src || '',
    dataset, srcset: attrs.srcset || '', parentElement: null,
    getAttribute: (n) => (n in attrs ? attrs[n] : null),
  });
  const stamped = (attrs, dataset = {}) => {
    const im = img({ src: RENDER, ...attrs }, dataset);
    im.dataset.ctRendered = api.dataStamp(RENDER);
    return im;
  };

  let im = stamped({ 'data-src': RENDER }, { ctOriginal: OLD, src: RENDER });
  check('wasTranslated: stamped render, poisoned lazy, marker = translated',
    api.wasTranslatedEl(im, api.realSrc(im), OLD) === true);

  im = stamped({ 'data-src': NEW }, { ctOriginal: OLD, src: NEW });
  check('wasTranslated: reused element new lazy = untranslated',
    api.wasTranslatedEl(im, api.realSrc(im), OLD) === false);
  check('realSrc: reused element reports new picture', api.realSrc(im) === NEW);

  im = stamped({ 'data-src': OLD, 'data-original': NEW },
    { ctOriginal: OLD, src: OLD, original: NEW });
  check('realSrc: differing lazy wins over same-identity leftover',
    api.realSrc(im) === NEW);
  check('wasTranslated: leftover + new lazy = untranslated',
    api.wasTranslatedEl(im, api.realSrc(im), OLD) === false);

  im = img({ src: 'data:image/gif;base64,R0lGODlhAQABAAAAACw=', 'data-src': NEW },
    { ctOriginal: OLD, src: NEW });
  check('wasTranslated: small placeholder + new lazy = untranslated',
    api.wasTranslatedEl(im, api.realSrc(im), OLD) === false);

  im = stamped({ 'data-src': NEW }, { src: NEW });
  check('wasTranslated: stamped render, no marker, new lazy = untranslated',
    api.wasTranslatedEl(im, api.realSrc(im), '') === false);

  im = stamped({ srcset: NEW + ' 1600w' }, { ctOriginal: OLD });
  check('wasTranslated: new srcset identity = untranslated',
    api.wasTranslatedEl(im, api.realSrc(im), OLD) === false);

  im = stamped({ 'data-src': OLD + '?w=800' },
    { ctOriginal: OLD + '?w=1600', src: OLD + '?w=800' });
  check('wasTranslated: size-variant same identity = translated',
    api.wasTranslatedEl(im, api.realSrc(im), OLD + '?w=1600') === true);

  check('content: force-load guard is stale-aware',
    content.includes('!translatedMarkerStale(im,') &&
    /forceLoadTarget[\s\S]{0,400}translatedMarkerStale/.test(content));
  check('content: dedupe key uses wasTranslatedEl, not marker alone',
    content.includes('dedupeKey(wasTranslatedEl(im, rs,'));
}

// ---------- D2 version-change replay keeps live records ----------
{
  const code = [
    extract(sw, 'function keepLiveRunRecords(', '\nasync function clearDiagLog'),
    extract(sw, 'function queueRecordOp(', '\n// extra carries'),
    extract(sw, 'async function readDiagTrace(', '\n// Print a line'),
    extract(sw, 'async function replayDiagTraceInner(', '\n// Restore the pre-restart'),
  ].join('\n');
  const store = {
    diagTrace: ['old line'], diagLogVersion: 'old+abc',
    'ct-active-runs': { live1: { stage: 'ocr' }, stale1: { stage: 'capture' } },
  };
  const chrome = {
    runtime: { getManifest: () => ({ version: '9.9.9' }) },
    storage: { local: {
      get: async (key) => {
        await sleep(5);
        return JSON.parse(JSON.stringify(
          typeof key === 'string' ? { [key]: store[key] } : store));
      },
      set: async (obj) => { Object.assign(store, JSON.parse(JSON.stringify(obj))); },
    } },
  };
  const preamble = `
    const DIAG_TRACE_KEY = 'diagTrace';
    const ACTIVE_RUNS_KEY = 'ct-active-runs';
    const COMMIT = 'deadbeef';
    let diagGeneration = 0;
    let diagTraceChain = Promise.resolve();
    let diagTraceKnown = null; let diagTraceReplayedCount = 0;
    const runs = new Map([['live1', {}], ['live2', {}]]);
    let recordQueue = Promise.resolve();
  `;
  const api = new Function('chrome', preamble + code +
    '\nreturn { replayDiagTraceInner, queueRecordOp };')(chrome);
  // A live run record persist queued BEFORE the version clear:
  // the clear must neither wipe it nor overwrite it with a stale
  // snapshot.
  const persist = api.queueRecordOp(async () => {
    const all = (await chrome.storage.local.get('ct-active-runs'))['ct-active-runs'];
    all.live2 = { stage: 'detect' };
    await chrome.storage.local.set({ 'ct-active-runs': all });
  });
  await Promise.all([persist, api.replayDiagTraceInner()]);
  check('replay version clear: trace wiped, version stamped',
    store.diagTrace.length === 0 && store.diagLogVersion === '9.9.9+deadbeef');
  check('replay version clear: live records kept, stale gone',
    !!store['ct-active-runs'].live1 && !!store['ct-active-runs'].live2 &&
    !store['ct-active-runs'].stale1);
  const inner = extract(sw, 'async function replayDiagTraceInner(', '\n// Restore the pre-restart');
  check('replay version clear: no unconditional {} record wipe',
    !inner.includes('[ACTIVE_RUNS_KEY]: {}') &&
    (inner.match(/keepLiveRunRecords\(all\)/g) || []).length === 2);
}

console.log(failures ? failures + ' FAILURES' : 'ALL PASS');
process.exit(failures ? 1 : 0);
