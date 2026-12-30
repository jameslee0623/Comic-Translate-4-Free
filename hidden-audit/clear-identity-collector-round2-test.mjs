// Round-2 slice D HIGH regressions:
// 1. Clear-log race: in-flight trace flush / queued run-record
//    persist must not resurrect cleared log/records; diagEarlyBuf
//    cleared; live run record preserved; post-clear lines survive.
//    Options writes ct-active-runs as an object, via the worker.
// 2. Collapsed identity: imgix content params (crop/blend/txt/rot/
//    flip/mask/trim/fp/orient) and generic ?token=pageN stay
//    distinct in SW/content/pro identity; signed token merges;
//    relative lazy URLs get the same stable-query identity;
//    data-lazy/data-url resolve in realSrc/force-load/pre
//    extraction (shared sprite placeholder never collapses pages).
// 3. Collector asks the real host only (placeholder/sprite/empty/
//    pixel hosts never fetched are not asked), content + popup.
// 4. Failed marker blocks a done record only for the current
//    picture/inventory, not a different Drive picture / removed
//    picture in the same tab bucket.
// Run: node hidden-audit/clear-identity-collector-round2-test.mjs
import { readFileSync } from 'node:fs';
import { createProgressMarkers } from '../src/shared/site-access.js';
import { proUsageKey } from '../src/shared/pro.js';

let failures = 0;
const check = (name, cond) => {
  console.log((cond ? 'PASS' : 'FAIL') + ' ' + name);
  if (!cond) failures++;
};
const sw = readFileSync(new URL('../src/background/service-worker.js', import.meta.url), 'utf8');
const content = readFileSync(new URL('../src/content/content.js', import.meta.url), 'utf8');
const popup = readFileSync(new URL('../src/ui/popup.js', import.meta.url), 'utf8');
const options = readFileSync(new URL('../src/ui/options.js', import.meta.url), 'utf8');
const extract = (src, start, end) => {
  const a = src.indexOf(start);
  const b = src.indexOf(end, a);
  if (a < 0 || b < 0) throw new Error('extract failed: ' + start);
  return src.slice(a, b);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- 2. identity parity (SW picIdentityKey + pro) ----------
const swIdentity = new Function(
  extract(sw, 'function isPlaceholderPicUrl(', '\nfunction samePageUrl') +
  '\nreturn { picIdentityKey, extractNextPageImages, isPlaceholderPicUrl };')();
const { picIdentityKey, extractNextPageImages } = swIdentity;

const imgix = (q) => 'https://demo.imgix.net/pic.jpg?' + q;
for (const [name, a, b] of [
  ['crop', 'crop=top&w=800', 'crop=bottom&w=800'],
  ['blend', 'blend=/a.png&w=800', 'blend=/b.png&w=800'],
  ['txt', 'txt=Hello&w=800', 'txt=World&w=800'],
  ['rot', 'rot=90&w=800', 'rot=180&w=800'],
  ['flip', 'flip=h&w=800', 'flip=v&w=800'],
  ['mask', 'mask=ellipse&w=800', 'mask=circle&w=800'],
  ['trim', 'trim=color&w=800', 'w=800'],
  ['fp', 'fit=crop&fp-x=0.1&w=800', 'fit=crop&fp-x=0.9&w=800'],
  ['orient', 'orient=6&w=800', 'orient=3&w=800'],
]) {
  check('identity imgix ' + name + ' distinct (sw)',
    picIdentityKey(imgix(a)) !== picIdentityKey(imgix(b)));
  check('identity imgix ' + name + ' distinct (pro)',
    proUsageKey(imgix(a)) !== proUsageKey(imgix(b)));
}
check('identity imgix size/format merge (sw)',
  picIdentityKey(imgix('w=800&q=80&fm=webp')) === picIdentityKey(imgix('w=1600&q=60&fm=jpg')));
check('identity imgix size/format merge (pro)',
  proUsageKey(imgix('w=800&q=80')) === proUsageKey(imgix('w=1600&q=60')));
check('identity generic token=page distinct (sw)',
  picIdentityKey('https://cdn.example.com/img?token=page1') !==
  picIdentityKey('https://cdn.example.com/img?token=page2'));
check('identity generic token=page distinct (pro)',
  proUsageKey('https://cdn.example.com/img?token=page1') !==
  proUsageKey('https://cdn.example.com/img?token=page2'));
check('identity signed token merges (sw)',
  picIdentityKey('https://cdn.example.com/img?token=aaa&expires=111') ===
  picIdentityKey('https://cdn.example.com/img?token=bbb&expires=222'));
check('identity relative token distinct, size merges (sw)',
  picIdentityKey('/img?token=page1&w=800') !== picIdentityKey('/img?token=page2&w=800') &&
  picIdentityKey('/img?token=page1&w=800') === picIdentityKey('/img?token=page1&w=1600'));
check('identity relative token distinct, size merges (pro)',
  proUsageKey('/img?token=page1&w=800') !== proUsageKey('/img?token=page2&w=800') &&
  proUsageKey('/img?token=page1&w=800') === proUsageKey('/img?token=page1&w=1600'));
// Content identity sets are the same strings as pro (parity by source).
for (const setName of ['VOLATILE_Q', 'IMGIX_Q']) {
  const grab = (src) => {
    const m = new RegExp('const ' + setName + '\\s*=\\s*new Set\\(\\[([^\\]]+)\\]\\)').exec(src);
    return m && m[1];
  };
  check('identity ' + setName + ' content == pro', grab(content) === grab(
    readFileSync(new URL('../src/shared/pro.js', import.meta.url), 'utf8')));
  check('identity ' + setName + ' content has no content params/token',
    !/'(crop|blend|txt|rot|flip|mask|trim|orient|fp-x|token)'/.test(grab(content) || ''));
}

// Pre extraction: data-lazy/data-url real pages, shared sprite src.
{
  const html = [1, 2, 3].map((n) =>
    `<img src="https://ph.example.com/sprite.png" data-lazy="/pages/p${n}.jpg" width="800" height="1000">`).join('') +
    '<img src="https://ph.example.com/empty.gif" data-url="https://cdn.example.com/p4.jpg">' +
    '<img src="https://ph.example.com/sprite.png">' +
    '<img src="https://cdn.example.com/sprite-sheet.jpg" width="1200" height="900">';
  const out = extractNextPageImages(html, 'https://reader.example.com/ch1');
  const urls = out.map((o) => o.url);
  check('pre extract: data-lazy pages distinct, sprite not collapsed',
    urls.includes('https://reader.example.com/pages/p1.jpg') &&
    urls.includes('https://reader.example.com/pages/p2.jpg') &&
    urls.includes('https://reader.example.com/pages/p3.jpg'));
  check('pre extract: data-url page extracted',
    urls.includes('https://cdn.example.com/p4.jpg'));
  check('pre extract: placeholder-only small sprite skipped',
    !urls.includes('https://ph.example.com/sprite.png'));
  check('pre extract: big declared sprite sheet kept',
    urls.includes('https://cdn.example.com/sprite-sheet.jpg'));
}

// ---------- 2b. content realSrc lazy attrs + relative ----------
{
  const code = [
    extract(content, '  function isPlaceholderUrl(', '\n  // Best (largest)'),
    extract(content, '  function srcsetBestUrl(', '\n  // Lazy-load fallback'),
    // Branch realSrc reads the marker through validOriginal.
    ...(content.includes('  function validOriginal(')
      ? [extract(content, '  function validOriginal(', '\n  function realSrc(')] : []),
    extract(content, '  function realSrc(', '\n  // Which picture'),
    extract(content, '  function dataStamp(', '\n  // Showing OUR render'),
  ].join('\n');
  const location = { href: 'https://reader.example.com/ch1/' };
  const realSrc = new Function('location', code + '\nreturn realSrc;')(location);
  const img = (attrs, dataset = {}) => ({
    src: attrs.src || '', currentSrc: attrs.src || '',
    dataset, srcset: attrs.srcset || '',
    getAttribute: (n) => (n in attrs ? attrs[n] : null),
  });
  const sprite = 'https://ph.example.com/sprite.png';
  check('realSrc: data-lazy wins over sprite',
    realSrc(img({ src: sprite }, { lazy: '/p1.jpg' })) === 'https://reader.example.com/p1.jpg');
  check('realSrc: data-url wins over empty placeholder',
    realSrc(img({ src: 'https://ph.example.com/empty.gif', 'data-url': 'https://cdn.example.com/p2.jpg' })) ===
      'https://cdn.example.com/p2.jpg');
  check('realSrc: relative data-src absolutized',
    realSrc(img({ src: sprite }, { src: 'pages/p3.jpg?token=page3' })) ===
      'https://reader.example.com/ch1/pages/p3.jpg?token=page3');
  check('realSrc: placeholder lazy attr never beats real data-url',
    realSrc(img({ src: sprite }, { src: sprite, url: 'https://cdn.example.com/p4.jpg' })) ===
      'https://cdn.example.com/p4.jpg');
  check('realSrc: placeholder-only fallback kept',
    realSrc(img({ src: sprite }, { src: sprite })) === sprite);
  check('content: force-load hasDataSrc covers data-lazy/data-url',
    content.includes('im.dataset.lazy || im.dataset.url'));
  check('content: stick neutralizes data-lazy/data-url',
    content.includes("'data-lazy-srcset', 'data-lazy', 'data-url'"));
}

// ---------- 3. collector real host only (content + popup) ----------
function collectorHosts(src, imgs) {
  const code = extract(src, src === content
    ? '  function collectPageHostsInFrame(' : 'function collectPageHostsInFrame(',
    src === content ? '\n  function allImages()' : '\nlet cachedImageHosts');
  const document = { querySelectorAll: (sel) => (sel === 'img' ? imgs : []) };
  const location = { href: 'https://reader.example.com/ch1' };
  return new Function('document', 'location', code + '\nreturn collectPageHostsInFrame;')(
    document, location)(460);
}
const fakeImg = (attrs, w, h) => ({
  src: attrs.src || '', currentSrc: attrs.src || '',
  naturalWidth: 0, naturalHeight: 0, parentElement: null,
  getAttribute: (n) => (n in attrs ? attrs[n] : null),
  getBoundingClientRect: () => ({ width: w, height: h }),
});
for (const [name, src] of [['content', content], ['popup', popup]]) {
  const hosts = collectorHosts(src, [
    fakeImg({ src: 'https://ph.example.com/sprite.png', 'data-src': 'https://cdn.example.com/p1.jpg' }, 800, 1000),
    fakeImg({ src: 'https://ph2.example.com/empty.gif', 'data-lazy': 'https://cdn2.example.com/p2.jpg' }, 800, 1000),
    fakeImg({ src: 'https://ph3.example.com/pixel-1.png', 'data-url': '/p3.jpg' }, 800, 1000),
    fakeImg({ src: 'https://cdn.example.com/blank-page.jpg' }, 800, 1000),
    // Page-width, height unknown, placeholder only: not eligible.
    fakeImg({ src: 'https://ph4.example.com/sprite.png' }, 800, 0),
    fakeImg({ src: 'https://ph5.example.com/empty.png' }, 800, 0),
  ]);
  check(name + ' collector: real hosts asked',
    hosts.includes('https://cdn.example.com') && hosts.includes('https://cdn2.example.com') &&
    hosts.includes('https://reader.example.com'));
  check(name + ' collector: placeholder/sprite/empty/pixel hosts not asked',
    !hosts.some((h) => /^(https?:\/\/)?ph\d?\.example\.com$/.test(h)));
}

// ---------- 4. scoped failed marker ----------
{
  const identityKey = (im) => picIdentityKey(im.src);
  const markers = createProgressMarkers({ identityKey });
  const page = '1|https://drive.google.com/drive/folders/f1';
  const picA = { src: 'https://lh3.googleusercontent.com/u/0/d/fileAAAAAA01', uid: 'a' };
  const picB = { src: 'https://lh3.googleusercontent.com/u/0/d/fileBBBBBB02', uid: 'b', translated: true };
  markers.note(page, picA, 'failed');
  check('failed scope: different Drive picture not blocked',
    !markers.hasFailed(page, [{ src: picB.src }]));
  check('failed scope: same Drive picture blocked',
    markers.hasFailed(page, [{ src: picA.src }]));
  check('failed scope: removed picture not in inventory not blocked',
    !markers.hasFailed(page, [{ src: 'https://cdn.example.com/other.jpg', uid: 'x' }]));
  check('failed scope: translated inventory not blocked',
    !markers.hasFailed(page, [{ ...picA, translated: true }]));
  check('failed scope: unknown scope keeps bucket check (fail-closed)',
    markers.hasFailed(page) === true);
  check('sw: all done sites scope the failed check',
    (sw.match(/pageHasFailedMarker\(tabId, tabUrl, failedMarkerScope\(/g) || []).length === 4);
}

// ---------- 1. clear-log race simulation ----------
{
  const code = [
    extract(sw, 'function diagTimestamp()', '\n// One quota count'),
    extract(sw, 'function diagTraceNoteKnown(', '\nfunction diagTraceFlush'),
    extract(sw, 'function diagTraceFlush()', '\nasync function readDiagTrace'),
    extract(sw, 'function queueRecordOp(', '\n// extra carries'),
  ].join('\n');
  const store = {
    diagTrace: ['old line'],
    'ct-active-runs': { live1: { stage: 'ocr' }, stale1: { stage: 'capture' } },
  };
  let getDelay = 0;
  const chrome = { storage: { local: {
    get: async (key) => {
      const snap = JSON.parse(JSON.stringify(
        typeof key === 'string' ? { [key]: store[key] } : store));
      if (getDelay) await sleep(getDelay);
      return snap;
    },
    set: async (obj) => { Object.assign(store, JSON.parse(JSON.stringify(obj))); },
  } } };
  const preamble = `
    const diagLogBuf = []; // diagEarlyBuf/diagReplayDone come with the extract
    const DIAG_TRACE_KEY = 'diagTrace';
    let diagTraceChain = Promise.resolve();
    const diagTracePending = [];
    let diagGeneration = 0; let diagTraceBarrierGen = null;
    let diagTraceFlushTimer = null; let diagTraceFlushQueued = false;
    const diagTraceRetry = { failures: 0, retryAt: 0 };
    let diagTraceKnown = null; let diagTraceReplayedCount = 7;
    const ACTIVE_RUNS_KEY = 'ct-active-runs';
    const runs = new Map([['live1', {}]]);
    let recordQueue = Promise.resolve();
  `;
  const api = new Function('chrome', preamble + code +
    '\nreturn { diagPush, diagTraceFlush, clearDiagLog, queueRecordOp,' +
    ' diagLogBuf, diagEarlyBuf, setReplay: (v) => { diagReplayDone = v; } };')(chrome);

  api.setReplay(true);
  // In-flight flush (slow read) + queued stale record persist,
  // then clear, then a post-clear line.
  api.diagPush('pre-clear line');
  getDelay = 60;
  const flushP = api.diagTraceFlush();
  const stalePersist = api.queueRecordOp(async () => {
    const all = (await chrome.storage.local.get('ct-active-runs'))['ct-active-runs'];
    all.stale2 = { stage: 'capture' };
    await chrome.storage.local.set({ 'ct-active-runs': all });
  });
  await sleep(10);
  const clearP = api.clearDiagLog();
  api.diagPush('post-clear line');
  getDelay = 0;
  await Promise.all([flushP, stalePersist, clearP]);
  await sleep(400); // post-clear flush timer (250ms)
  check('clear: trace holds post-clear line only',
    store.diagTrace.length === 1 && /post-clear line$/.test(store.diagTrace[0]));
  check('clear: buffer holds post-clear line only',
    api.diagLogBuf.length === 1 && /post-clear line$/.test(api.diagLogBuf[0]));
  check('clear: live run record preserved, stale records gone',
    !!store['ct-active-runs'].live1 && !store['ct-active-runs'].stale1 &&
    !store['ct-active-runs'].stale2);
  check('clear: run records stay an object',
    store['ct-active-runs'] && !Array.isArray(store['ct-active-runs']));

  // Early buffer: lines before replay finishes must not resurrect.
  api.setReplay(false);
  api.diagPush('early pre-clear line');
  check('clear: early line buffered before clear', api.diagEarlyBuf.length === 1);
  await api.clearDiagLog();
  check('clear: diagEarlyBuf emptied', api.diagEarlyBuf.length === 0);
  api.setReplay(true);
  await sleep(300);
  check('clear: early line never reaches trace',
    !store.diagTrace.some((l) => l.includes('early pre-clear')));
}
check('options: no array ct-active-runs write',
  !options.includes("'ct-active-runs': []") && options.includes("'ct-active-runs': {}"));
check('options: clear goes through the worker first',
  options.indexOf("sendMessage({ type: 'ct/clear-diag-log' })") <
  options.indexOf("storage.local.set({ diagTrace: []"));

console.log(failures ? failures + ' FAILURES' : 'ALL PASS');
process.exit(failures ? 1 : 0);
