// Round-15 HIGH regressions (both trees):
// A1 small token manual Drive preview (400x300 < 460, no
//    file id) always threw not-ready.
// B1 proof lease-expired while guarding; reconcile granted
//    settle left no proof. B2 supersede wrong (grant kind,
//    typed/granted proof timing). B3 remove resurrect.
// C1 zombie cleanup check-then-act non-atomic IDB.
// C2 ms-equality stamps + tombstone clear reuse.
// C3 done marker zombie. C4 delete-after-want.
// D1 needsScroll eligibility. D2 pageIdentity episodes.
// D3 progress distinct/translated/stamped/hidden/dupes.
// Run: node hidden-audit/round15-test.mjs
import { readFileSync } from 'node:fs';

let failures = 0;
const check = (name, cond) => {
  console.log((cond ? 'PASS' : 'FAIL') + ' ' + name);
  if (!cond) failures++;
};
const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const sw = read('../src/background/service-worker.js');
const content = read('../src/content/content.js');
const popup = read('../src/ui/popup.js');
const options = read('../src/ui/options.js');
const offscreen = read('../src/offscreen/offscreen.js');
const modelSpecs = read('../src/shared/model-specs.js');

// ---------- A1 functional: SW viewer inventory ----------
{
  const idAt = sw.indexOf('function drivePicId(url)');
  const sameAt = sw.indexOf('function sameDrivePic', idAt);
  const idSeg = sw.slice(idAt, sw.indexOf('\nfunction ', sameAt));
  const badAt = sw.indexOf('    const viewerMainSizeOk');
  const badSeg = badAt >= 0 ? sw.slice(badAt,
    sw.indexOf('    if (viewerFrame != null && r && Array.isArray', badAt))
    : `const viewerMainSizeOk = !!(r &&
        (Math.max(r.viewerMainW || 0, r.viewerMainH || 0) >= minSize ||
         (!opts.auto && r.viewerMainSmall)));
      const viewerEmptyProof = !!(r && r.ok === true &&
        Array.isArray(r.images) && !r.images.length && r.viewerMainSrc &&
        viewerMainSizeOk);
      if (viewerFrame != null && r && !(r.images.length || viewerEmptyProof)) {
        forgetDriveViewer(tabId, viewerFrame); r = null;
      }`;
  const at = sw.indexOf('    if (drivePreviewRun) {');
  const seg = sw.slice(at, sw.indexOf('    total = r?.total', at));
  const run = ({ claimPic = '', r = null, auto = false }) => {
    let forgotten = false;
    const fn = new Function(
      'drivePreviewRun', 'expectedDriveId', 'wantPicId', 'list', 'r', 'claimPic',
      'minSize', 'opts', 'diagPush', 'viewerFrame', 'forgetDriveViewer', 'tabId',
      'inventoryFrame',
      idSeg + '\n' + badSeg +
      '\nlist = r ? r.images : [];\n' + seg +
      '; return { list, r };');
    try {
      const out = fn(true, '', '', [], r, claimPic, 460, { auto },
        () => {}, 7, () => { forgotten = true; }, 1, 7);
      return { ok: true, forgotten, ...out };
    } catch (e) {
      return { ok: false, forgotten, error: String(e.message || e) };
    }
  };
  const main = 'https://lh3.googleusercontent.com/rd-d/smallmain';
  const smallR = (images, extra = {}) => ({
    ok: true, images, total: images.length, viewerVisible: true,
    viewerMainSrc: main, viewerMainW: 400, viewerMainH: 300,
    viewerMainSmall: true, viewerMainUid: 'uid-main', ...extra });
  const thumb = { src: main, w: 160, h: 120, uid: 'uid-thumb' };
  { // manual small, empty inventory -> synthetic, frame kept
    const out = run({ r: smallR([]) });
    check('A1 manual small empty synthesizes, frame kept',
      out.ok && !out.forgotten && out.list[0].src === main &&
      out.list[0].w === 400 && out.list[0].drivePreviewClaim === true);
  }
  { // manual small, only same-src thumb listed -> synthetic, not thumb
    const out = run({ r: smallR([thumb]) });
    check('A1 manual small thumb not substituted (synthetic main dims)',
      out.ok && out.list[0].w === 400 && out.list[0].uid === undefined);
  }
  { // manual small, listed main element -> picked + stamped
    const listed = { src: main, w: 400, h: 300, uid: 'uid-main' };
    const out = run({ r: smallR([thumb, listed]) });
    check('A1 manual small listed main element picked + stamped',
      out.ok && out.list[0] === listed &&
      listed.drivePreviewClaim === true);
  }
  { // manual small, listed copy wrong uid -> synthetic
    const wrongUid = { src: main, w: 400, h: 300, uid: 'uid-other' };
    const out = run({ r: smallR([wrongUid]) });
    check('A1 manual small wrong-uid copy not picked',
      out.ok && out.list[0] !== wrongUid && out.list[0].w === 400);
  }
  { // auto small refuses, empty and listed
    const empty = run({ r: smallR([]), auto: true });
    const listed = run({ r: smallR([{ src: main, w: 400, h: 300, uid: 'uid-main' }]), auto: true });
    check('A1 auto small still refuses', !empty.ok && !listed.ok);
  }
  { // flipped claim small refuses
    const out = run({ claimPic: 'https://lh3.googleusercontent.com/rd-d/other',
      r: smallR([]) });
    check('A1 flipped claim small refuses', !out.ok);
  }
  { // eligible exemption manual only
    const eAt = sw.indexOf('  const eligible = dedupedList.filter');
    const eSeg = sw.slice(eAt, sw.indexOf('  const markerAssign', eAt));
    const elig = (auto) => new Function(
      'dedupedList', 'opts', 'minSize', 'displayedPictureEligible',
      eSeg + '; return { eligible, skippedDetail, skipped };')(
      [{ src: main, w: 400, h: 300, drivePreviewClaim: true }],
      { auto }, 460, (w, h, min) => Math.max(w, h) >= min);
    const man = elig(false), aut = elig(true);
    check('A1 eligible+skippedDetail exempt manual, not auto',
      man.eligible.length === 1 && man.skippedDetail.length === 0 &&
      aut.eligible.length === 0 && aut.skippedDetail.length === 1);
  }
  // Content naming proof: sole thumb unnamed, small main named.
  const grab = (name, next) => {
    const a = content.indexOf('function ' + name);
    return content.slice(a, content.indexOf(next, a));
  };
  const helpers = grab('largestVisibleImageEl', '\n  function belowFloorMainLike') +
    '\n' + grab('belowFloorMainLike', '\n  function findMainImage');
  const mk = (w, h, src) => ({
    isConnected: true, src, currentSrc: src, dataset: {},
    getBoundingClientRect: () => ({ width: w, height: h, top: 0, left: 0, bottom: h, right: w }),
  });
  const cand = (imgs) => new Function(
    'allImages', 'copyHidden', 'window',
    helpers + '; const c = largestVisibleImageEl();' +
    ' return { named: !!(c.el && belowFloorMainLike(c) && c.area >= 2 * c.secondArea), src: c.el && c.el.src };')(
    () => imgs, () => false, { innerWidth: 1280, innerHeight: 800 });
  check('A1 sole thumbnail unnamed',
    cand([mk(200, 150, 'thumb')]).named === false);
  check('A1 small main dominant named',
    cand([mk(400, 300, main), mk(160, 120, 'thumb')]).named === true);
  check('A1 small main not dominant unnamed',
    cand([mk(400, 300, main), mk(380, 290, 'other')]).named === false);
  check('A1 content names viewerMainSmall/Uid wiring',
    content.includes('viewerMainSmall = true') &&
    content.includes('viewerMainSmall, viewerMainUid'));
}

// ---------- B1-B3 functional: site-access ----------
{
  const store = {};
  const grantedPatterns = new Set();
  const listeners = [];
  globalThis.chrome = {
    runtime: {
      id: 'testid',
      getURL: (path) => 'chrome-extension://testid/' + path,
      onMessage: { addListener: (fn) => listeners.push(fn) },
      sendMessage: async (msg) => new Promise((resolve) => {
        let done = false;
        for (const fn of listeners) {
          fn(msg, { tab: { id: 1 }, url: 'chrome-extension://testid/src/ui/options.html' },
            (r) => { if (!done) { done = true; resolve(r); } });
        }
        setTimeout(() => { if (!done) resolve(undefined); }, 500);
      }),
    },
    storage: { local: {
      get: async (k) => Array.isArray(k)
        ? Object.fromEntries(k.map(x => [x, store[x]])) : { [k]: store[k] },
      set: async (obj) => { Object.assign(store, obj); },
      remove: async (k) => { delete store[k]; },
    } },
    permissions: {
      contains: async ({ origins }) => origins.every(p => grantedPatterns.has(p)),
      getAll: async () => ({ origins: [...grantedPatterns] }),
      remove: async ({ origins }) => { for (const p of origins) grantedPatterns.delete(p); return true; },
      onAdded: { addListener: () => {} },
    },
  };
  const owner = await import('../src/shared/site-access.js');
  owner.initGrantStoreOwner();
  const ui = await import('../src/shared/site-access.js?ui=15');
  const tick = () => new Promise(r => setTimeout(r, 15));
  const reset = (settings) => {
    for (const k of Object.keys(store)) delete store[k];
    grantedPatterns.clear();
    store.settings = settings;
  };
  const markers = () => owner.normalizePendingMarkers(store[owner.PENDING_SITE_GRANT_KEY]);
  const wl = () => store.settings.siteWhitelist;

  // B1a proof never expires while guarded popup unsettled.
  reset({ siteWhitelist: ['typed.example'] });
  owner.writePendingSiteGrant('typed.example', ['*://typed.example/*'], [], 'popup-allow');
  const tokOpt = owner.writePendingSiteGrant('typed.example', ['*://typed.example/*'], [], 'options-add');
  await tick();
  await ui.clearPendingSiteGrant('typed.example',
    { token: tokOpt, proof: true, outcome: 'declined' });
  let stored = store[owner.PENDING_SITE_GRANT_KEY];
  stored.find(m => m.state).leaseUntil = Date.now() - 1000;
  await ui.reconcilePendingSiteGrant(120000);
  check('B1 proof lease-expired kept while popup unsettled',
    markers().some(m => m.state === 'declined-typed'));
  stored = store[owner.PENDING_SITE_GRANT_KEY];
  const pop = stored.find(m => !m.state);
  pop.at = Date.now() - 20 * 60 * 1000;
  pop.leaseUntil = Date.now() - 1000;
  await ui.reconcilePendingSiteGrant(120000);
  check('B1 popup decline after proof expiry does not rollback typed',
    JSON.stringify(wl()) === JSON.stringify(['typed.example']) &&
    markers().length === 0);

  // B1b reconcile granted options leaves proof for popup.
  reset({ siteWhitelist: ['g.example'] });
  grantedPatterns.add('*://g.example/*');
  owner.writePendingSiteGrant('g.example',
    ['*://g.example/*', '*://cdn.example/*'], [], 'popup-allow');
  owner.writePendingSiteGrant('g.example', ['*://g.example/*'], [], 'options-add');
  await tick();
  await ui.reconcilePendingSiteGrant(120000);
  check('B1 reconcile granted settle leaves proof, popup pending',
    markers().some(m => m.state === 'declined-typed' && m.outcome === 'granted') &&
    markers().some(m => !m.state && m.kind === 'popup-allow'));
  grantedPatterns.clear();
  stored = store[owner.PENDING_SITE_GRANT_KEY];
  const pop2 = stored.find(m => !m.state);
  pop2.at = Date.now() - 20 * 60 * 1000;
  pop2.leaseUntil = Date.now() - 1000;
  await ui.reconcilePendingSiteGrant(120000);
  check('B1 left proof prevents popup rollback',
    JSON.stringify(wl()) === JSON.stringify(['g.example']));

  // B2 grant kind must not supersede.
  reset({ siteWhitelist: ['grant.example'] });
  owner.writePendingSiteGrant('grant.example', ['*://grant.example/*'], [], 'popup-allow');
  owner.writePendingSiteGrant('grant.example', ['*://grant.example/*'], [], 'grant');
  await tick();
  await ui.reconcilePendingSiteGrant(0);
  check('B2 grant kind does not supersede popup rollback',
    wl().length === 0 && markers().length === 0);

  // B2 typed proof older than popup does not supersede.
  reset({ siteWhitelist: ['old.example'] });
  const tokOld = owner.writePendingSiteGrant('old.example', ['*://old.example/*'], [], 'options-add');
  await tick();
  await ui.clearPendingSiteGrant('old.example',
    { token: tokOld, proof: true, outcome: 'declined' });
  owner.writePendingSiteGrant('old.example', ['*://old.example/*'], [], 'popup-allow');
  await tick();
  await ui.reconcilePendingSiteGrant(0);
  check('B2 typed proof at<=popup.at does not supersede',
    wl().length === 0);

  // B2 granted proof proofAt after popup supersedes; before does not.
  reset({ siteWhitelist: ['gp.example'] });
  const tokGp = owner.writePendingSiteGrant('gp.example', ['*://gp.example/*'], [], 'options-add');
  owner.writePendingSiteGrant('gp.example', ['*://gp.example/*'], [], 'popup-allow');
  await tick();
  await ui.clearPendingSiteGrant('gp.example',
    { token: tokGp, proof: true, outcome: 'granted' });
  const proof = markers().find(m => m.state);
  check('B2 proofAt+outcome stamped and preserved',
    proof && proof.outcome === 'granted' && proof.proofAt > 0);
  await ui.reconcilePendingSiteGrant(0);
  check('B2 granted proof proofAt>popup.at supersedes',
    JSON.stringify(wl()) === JSON.stringify(['gp.example']));
  reset({ siteWhitelist: ['gp2.example'] });
  const tokGp2 = owner.writePendingSiteGrant('gp2.example', ['*://gp2.example/*'], [], 'options-add');
  await tick();
  await ui.clearPendingSiteGrant('gp2.example',
    { token: tokGp2, proof: true, outcome: 'granted' });
  await tick();
  owner.writePendingSiteGrant('gp2.example', ['*://gp2.example/*'], [], 'popup-allow');
  await tick();
  await ui.reconcilePendingSiteGrant(0);
  check('B2 granted proof proofAt<popup.at does not supersede',
    wl().length === 0);

  // B3 atomic remove + tombstone.
  reset({ siteWhitelist: ['example.com', 'sub.example.com', 'keep.example'] });
  owner.writePendingSiteGrant('sub.example.com', ['*://sub.example.com/*'], [], 'popup-allow');
  owner.writePendingSiteGrant('example.com', ['*://example.com/*'], [], 'options-add');
  await tick();
  await ui.removeSiteGrant(['example.com']);
  const tomb = markers().find(m => m.state === 'removed');
  check('B3 remove-site atomic: whitelist+markers+tombstone',
    JSON.stringify(wl()) === JSON.stringify(['sub.example.com', 'keep.example']) &&
    markers().filter(m => !m.state).length === 0 && !!tomb);
  grantedPatterns.add('*://sub.example.com/*');
  let settled = await ui.reconcilePendingSiteGrant(0);
  check('B3 reconcile after remove does not resurrect',
    JSON.stringify(wl()) === JSON.stringify(['sub.example.com', 'keep.example']));
  check('B3 resolver tombstone check by intent time',
    await ui.siteRemovedAfterIntent('sub.example.com', tomb.at - 1) === true &&
    await ui.siteRemovedAfterIntent('sub.example.com', tomb.at + 1000) === false);
  // Older intent marker appearing after remove settles removed.
  store[owner.PENDING_SITE_GRANT_KEY] = [...markers(), {
    token: 'old-intent', host: 'example.com',
    origins: ['*://example.com/*'], requestedHosts: [],
    at: tomb.at - 10, kind: 'options-add', leaseUntil: Date.now() + 60000,
  }];
  grantedPatterns.add('*://example.com/*');
  settled = await ui.reconcilePendingSiteGrant(0);
  check('B3 intent at<tombstone settles removed, no re-add',
    settled.action === 'removed' &&
    !wl().includes('example.com'));
  check('B3 popup/options atomic remove + resolver wiring',
    popup.includes('await removeSiteGrant(removedEntries)') &&
    popup.includes('siteRemovedAfterIntent(host, intentAt)') &&
    popup.includes('pendingIntentSupersedesPopup(m, own)') &&
    options.includes('await removeSiteGrant([h])') &&
    options.includes('siteRemovedAfterIntent(h, intentAt)'));
}

// ---------- C1-C4: fake IDB + model-specs ----------
{
  const records = new Map();
  let txQueue = Promise.resolve();
  class FakeTx {
    constructor() {
      this.reqs = [];
      this.done = new Promise((res, rej) => { this._res = res; this._rej = rej; });
      const run = async () => {
        await null; // let caller attach handlers + queue requests
        for (let i = 0; i < this.reqs.length; i++) {
          const r = this.reqs[i];
          try { r.result = r.fn(); if (r.onsuccess) r.onsuccess(); }
          catch (e) { r.error = e; if (r.onerror) r.onerror(); }
          await null;
        }
        if (this.oncomplete) this.oncomplete();
        this._res();
      };
      txQueue = txQueue.then(run, run);
    }
    objectStore() {
      const mk = (fn) => {
        const r = { result: undefined, error: null, onsuccess: null, onerror: null, fn };
        this.reqs.push(r);
        return r;
      };
      return {
        get: (k) => mk(() => records.get(k)),
        getAllKeys: () => mk(() => [...records.keys()]),
        put: (rec) => mk(() => { records.set(rec.id, rec); }),
        delete: (k) => mk(() => { records.delete(k); }),
      };
    }
  }
  const fakeDb = {
    objectStoreNames: { contains: () => true },
    createObjectStore: () => {},
    transaction: () => new FakeTx(),
  };
  globalThis.indexedDB = {
    open: () => {
      const r = { result: fakeDb, error: null };
      queueMicrotask(() => { if (r.onsuccess) r.onsuccess(); });
      return r;
    },
  };
  const ms = await import('../src/shared/model-specs.js');
  const spec = ms.ALL_FILES.find(f => f.id === 'detector');
  const seedFresh = (at) => {
    records.clear();
    records.set('detector', { id: 'detector', bytes: spec.bytes, chunks: 1,
      chunkSizes: [spec.bytes], downloadedAt: at, attempt: 'fresh-token',
      attemptAt: at, verifiedSha256: spec.sha256 });
    records.set('detector#0', { id: 'detector#0', data: new ArrayBuffer(spec.bytes) });
    records.set('detector#99', { id: 'detector#99', data: new ArrayBuffer(8) });
    records.set('ct-download~detector', { id: 'ct-download~detector', at, token: 'fresh-token' });
  };
  // C1 zombie stray sweep must not delete fresh records.
  seedFresh(Date.now() + 100000);
  const zombieRes = await ms.downloadFileToIdb('detector', spec.url, null, null);
  check('C1 zombie conditional sweep leaves fresh manifest+stray',
    zombieRes === spec.bytes && records.has('detector') &&
    records.has('detector#99') &&
    records.get('detector').attempt === 'fresh-token');
  // C2 delete stamps strictly ordered, one tx deletes all.
  const priorAt = Date.now() + 100000;
  seedFresh(priorAt);
  await ms.deleteModelGroup('detector');
  const tomb = records.get('ct-deleted~detector');
  check('C2 delete tombstone strictly above attempt/manifest, records gone',
    tomb && tomb.at > priorAt && !records.has('detector') &&
    !records.has('detector#0') && !records.has('detector#99'));
  // C2 attempt stamp strictly ordered same-ms.
  const realNow = Date.now;
  const T = realNow();
  seedFresh(T - 1000);
  records.delete('detector#99');
  records.set('ct-download~detector', { id: 'ct-download~detector', at: T, token: 'prior' });
  Date.now = () => T;
  try { await ms.downloadFileToIdb('detector', spec.url, null, null); }
  finally { Date.now = realNow; }
  const attemptRec = records.get('ct-download~detector');
  check('C2 attempt stamp max(now,prior+1) in tx',
    attemptRec && attemptRec.at === T + 1 && attemptRec.token !== 'prior');
  // Fresh download: manifest attemptAt, tombstone snapshot
  // cleared, attempt record cleared only own token.
  records.clear();
  records.set('ct-deleted~detector', { id: 'ct-deleted~detector', at: Date.now() - 1000 });
  const hashBytes = new Uint8Array(spec.sha256.match(/../g).map(h => parseInt(h, 16)));
  const realCrypto = globalThis.crypto;
  Object.defineProperty(globalThis, 'crypto', {
    value: { subtle: { digest: async () => hashBytes.buffer }, randomUUID: () => 'x' },
    configurable: true,
  });
  const realFetch = globalThis.fetch;
  let deleteDuring = false;
  globalThis.fetch = async () => {
    let sent = false;
    return {
      ok: true, status: 200,
      headers: { get: (n) => n === 'content-length' ? String(spec.bytes)
        : n === 'content-type' ? 'application/octet-stream' : null },
      body: { getReader: () => ({
        read: async () => {
          if (sent) return { done: true };
          sent = true;
          if (deleteDuring) await ms.deleteModelGroup('detector');
          return { done: false, value: new Uint8Array(spec.bytes) };
        },
        cancel: async () => {},
      }) },
    };
  };
  try {
    const n = await ms.downloadFileToIdb('detector', spec.url, null, null);
    const man = records.get('detector');
    check('C2 fresh download manifest attemptAt, tombstone+attempt cleared',
      n === spec.bytes && man && man.attemptAt > 0 &&
      man.downloadedAt > man.attemptAt &&
      !records.has('ct-deleted~detector') &&
      !records.has('ct-download~detector'));
    // C1/C2 delete during download: conditional manifest
    // put refuses, records cleaned, tombstone remains.
    records.clear();
    deleteDuring = true;
    let err = '';
    try { await ms.downloadFileToIdb('detector', spec.url, null, null); }
    catch (e) { err = String(e.message || e); }
    check('C1 delete during download: no manifest/chunks resurrect',
      /deleted during download/.test(err) && !records.has('detector') &&
      !records.has('detector#0') && records.has('ct-deleted~detector'));
  } finally {
    globalThis.fetch = realFetch;
    Object.defineProperty(globalThis, 'crypto', { value: realCrypto, configurable: true });
  }
  check('C1 conditional tx routes guarded sites wiring',
    modelSpecs.includes('function idbConditionalFile') &&
    (modelSpecs.match(/conditionalOwns\(/g) || []).length >= 5 &&
    modelSpecs.includes('idbConditionalFile(db, f.id'));
  // C3/C4 SW attempt identity + delete generation.
  const cAt = sw.indexOf('const modelDownloadCompleted');
  const cSeg = sw.slice(cAt, sw.indexOf('const modelDownloadGaveUp', cAt));
  const cApi = new Function('MODEL_GROUPS',
    cSeg + '; return { isLatestModelAttempt, modelDownloadLatestAttempt,' +
    ' modelGroupDeleteGen, modelDeleteGenFor };')(
    [{ id: 'detector', files: [{ id: 'detector' }] }]);
  cApi.modelDownloadLatestAttempt.set('detector', 5);
  check('C3 latest attempt only',
    cApi.isLatestModelAttempt('detector', 5) === true &&
    cApi.isLatestModelAttempt('detector', 4) === false &&
    cApi.isLatestModelAttempt('detector', null) === false &&
    cApi.isLatestModelAttempt('other', null) === true);
  cApi.modelGroupDeleteGen.set('detector', 3);
  check('C4 delete generation per group',
    cApi.modelDeleteGenFor('detector') === 3);
  check('C3/C4 threading wiring',
    sw.includes('callMl({ type: MSG.ML_DOWNLOAD, fileId, attemptId: attempt') &&
    sw.includes('modelDeleteGenFor(fileId) !== deleteGenAtTrigger') &&
    sw.includes('wantDeleteGens.get(f.id) !== modelDeleteGenFor(f.id)') &&
    (sw.includes('modelGroupDeleteGen.set(msg.id,') ||
     sw.includes('modelGroupDeleteGen.set(groupId,')) &&
    offscreen.includes('__ctModelDone(fileId, attemptId)') &&
    offscreen.includes('__ctModelError(fileId, payload.error, attemptId)') &&
    offscreen.includes('attemptId, ...payload'));
}

// ---------- D1-D3 functional: content ----------
{
  // D1 couldBecomeListedWork + skipForceLoad
  const sAt = content.indexOf('    const skipForceLoad = (im) => {');
  const sSeg = content.slice(sAt, content.indexOf('    const countPending', sAt));
  const img = (boxW, boxH, attrW, attrH, o = {}) => ({
    isConnected: true, complete: false, dataset: {},
    src: o.src || 'https://cdn.example/x.jpg',
    _ancestorHidden: !!o.ancestorHidden,
    getBoundingClientRect: () => ({ width: boxW, height: boxH }),
    getAttribute: (n) => n === 'width' ? (attrW == null ? null : String(attrW))
      : n === 'height' ? (attrH == null ? null : String(attrH)) : null,
  });
  const d1 = new Function(
    'realSrc', 'isPlaceholderUrl', 'ctMainFloor', 'imgAncestorDisplayNone',
    sSeg + '; return { skipForceLoad, couldBecomeListedWork };')(
    (im) => im.src, () => false, () => 460, (im) => im._ancestorHidden);
  check('D1 tiny-attrs displayed-big not vetoed',
    d1.skipForceLoad(img(900, 1200, 50, 50)) === null &&
    d1.skipForceLoad(img(50, 50, 50, 50)) === 'tiny-attrs');
  check('D1 couldBecomeListedWork size/unknown/ancestor-hidden',
    d1.couldBecomeListedWork(img(200, 150, 200, 150)) === true &&
    d1.couldBecomeListedWork(img(100, 80, 100, 80)) === false &&
    d1.couldBecomeListedWork(img(0, 0, null, null)) === true &&
    d1.couldBecomeListedWork(img(0, 0, 900, 1200, { ancestorHidden: true })) === false &&
    d1.couldBecomeListedWork(img(0, 0, 900, 1200)) === true);
  // D2 episode keying
  const idAt = content.indexOf('  function pageIdentity(url) {');
  const idEnd = content.indexOf('\n  // Stale original marker', idAt);
  const idSeg = content.slice(idAt,
    idEnd > idAt ? idEnd : content.indexOf('\n  // Largest displayed', idAt));
  const at = content.indexOf('let ctPartialProgressMark = null;');
  const seg = content.slice(at, content.indexOf('let ctLatestRunActive', at));
  const mkApi = (href) => {
    const holder = { href };
    const api = new Function(
      'ctPartialForceLoadPending', 'ctPartialRefireCount', 'forceLoadResume', 'location',
      idSeg + '\n' + seg + `; return { notePartialProgress, pageIdentity,
        ctEpisodeKey, ctPageKey,
        get count() { return ctPartialRefireCount; },
        set count(v) { ctPartialRefireCount = v; },
        setResume(v) { forceLoadResume = v; } };`)(
      false, 0, null, holder);
    return { api, holder };
  };
  {
    const { api, holder } = mkApi('https://x.example/read?id=chapter-a&b=2&a=1#intro');
    api.notePartialProgress({ partial: true, loaded: 10, total: 100 });
    api.count = 3;
    holder.href = 'https://x.example/read?a=1&utm_source=ad&b=2&id=chapter-a#section-9';
    api.notePartialProgress({ partial: true, loaded: 10, total: 100 });
    check('D2 tracking/anchor/query-order same episode keeps cap',
      api.count === 3);
    holder.href = 'https://x.example/read?id=chapter-b&a=1&b=2';
    api.notePartialProgress({ partial: true, loaded: 10, total: 100 });
    check('D2 query episode change resets cap', api.count === 0);
    api.count = 3;
    holder.href = 'https://x.example/read?id=chapter-b&a=1&b=2#/chapter/2';
    api.notePartialProgress({ partial: true, loaded: 10, total: 100 });
    check('D2 route hash episode change resets cap', api.count === 0);
    check('D2 pageIdentity not widened',
      api.pageIdentity('https://x.example/read?id=chapter-a') ===
      api.pageIdentity('https://x.example/read?id=chapter-b') &&
      api.ctEpisodeKey('https://x.example/read?id=chapter-a') !==
      api.ctEpisodeKey('https://x.example/read?id=chapter-b'));
  }
  check('D2 onUrlChange episode reset wiring',
    content.includes('ctEpisodeKey(prevUrl) !== ctEpisodeKey(u)') &&
    content.includes('ctResetEpisodeState()'));
  // D3 progress count
  const cAt = content.indexOf('    let loaded = 0, total = 0;');
  const cSeg = content.slice(cAt, content.indexOf('    // Round16 D3/D4:', cAt));
  const pimg = (w, h, o = {}) => ({
    isConnected: true, complete: o.complete !== false,
    naturalWidth: o.complete === false ? 0 : w,
    src: o.src || 'https://cdn.example/pic.jpg',
    currentSrc: o.src || 'https://cdn.example/pic.jpg',
    dataset: o.dataset || {}, _hidden: !!o.hidden,
    _ancestorHidden: !!o.ancestorHidden,
    getBoundingClientRect: () => ({ width: w, height: h }),
    getAttribute: (n) => o.attrs && o.attrs[n] != null ? String(o.attrs[n]) : null,
  });
  const count = (imgs) => new Function(
    'allImages', 'ctMainFloor', 'translatedMarkerStale', 'imgStyleHidden',
    'isPlaceholderUrl', 'dataStamp', 'realSrc', 'imgAncestorDisplayNone',
      'dedupeKey', 'ensureImgUid',
    cSeg + '; return { loaded, total };')(
    () => imgs, () => 460, () => false, (im) => im._hidden,
    (u) => /placeholder/.test(u), (s) => 'stamp:' + s,
    (im) => im.src, (im) => im._ancestorHidden,
    (u) => String(u).split('?')[0],
    (im) => im.dataset.ctUid || (im.dataset.ctUid = 'uid-' + Math.random()));
  const dup = count([
    pimg(900, 1200, { src: 'https://cdn.example/a.jpg' }),
    pimg(900, 1200, { src: 'https://cdn.example/a.jpg' }),
    pimg(900, 1200, { src: 'https://cdn.example/b.jpg' }),
  ]);
  check('D3 duplicates once', dup.total === 2 && dup.loaded === 2);
  const trans = count([
    pimg(900, 1200, { src: 'data:image/png;base64,xx',
      dataset: { ctOriginal: 'https://cdn.example/a.jpg', ctRendered: 'stamp:data:image/png;base64,xx' } }),
    pimg(900, 1200, { src: 'https://cdn.example/a.jpg', complete: false }),
  ]);
  check('D3 translated counts total+loaded, identity once',
    trans.total === 1 && trans.loaded === 1);
  const stamped = count([
    pimg(900, 1200, { src: 'data:image/png;base64,yy',
      dataset: { ctRendered: 'stamp:data:image/png;base64,yy' } }),
  ]);
  check('D3 stamped-no-marker excluded',
    stamped.total === 0 && stamped.loaded === 0);
  const hidden = count([
    pimg(0, 0, { attrs: { width: 900, height: 1200 }, ancestorHidden: true, src: 'https://cdn.example/h.jpg' }),
    pimg(900, 1200, { hidden: true, src: 'https://cdn.example/v.jpg' }),
  ]);
  check('D3 ancestor-hidden declared excluded, visibility-hidden displayed kept',
    hidden.total === 1 && hidden.loaded === 1);
}

console.log(failures ? failures + ' FAILURES' : 'ALL PASS');
process.exit(failures ? 1 : 0);
