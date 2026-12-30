// Round-13 HIGH regressions (both trees):
// A1 token-viewer failed/hung preview claim escapes content
//    but the run could not use it (viewerPics empty -> throw,
//    no synthetic list from claimPic unlike the file-id
//    branch). Synthetic claim inventory, guarded by current-
//    viewer identity/size/fetchable src; flip/stale/below-
//    floor/thumbnail-only claims refuse; file-id preserved.
// A2 below-floor dominance vacuous for a sole/tiny-runner-up
//    thumbnail (capture fallback crowned it latestRunMainSrc,
//    or uid+file-id identity): preview-scale proof required,
//    capture fallback cannot crown a thumbnail, uid file-id
//    is not exact below the floor. Small manual main preserved.
// B1 options page (in a tab) locked out of the grant store by
//    the sender.tab check: extension-page sender accepted,
//    web content-script sender still rejected.
// B2 revoke owner-prune deleted live allow-all/manual/pending
//    owners sharing a CDN: only proven-stale owners prune;
//    sequential shared-CDN leak + lmstudio preserved.
// B3 pending marker only on popup Allow: grant-row/Translate
//    and options-add intents persist + reconcile on popup/SW/
//    options start; decline leaves no orphan/whitelist change.
// B4 decline marker pruned a later Settings-typed same host:
//    options reconcile on start + typed add overwrites the
//    popup-allow marker; typed entry never pruned.
// C1 zombie chunk writes unguarded: ownership/delete-stamp
//    check before chunk flush, resume delete, verified stamp,
//    manifest put, stray sweep/tombstone; fresh result wins.
// D1 progress refire cap looped forever on a never-loading
//    placeholder long page: per-episode high-water mark, only
//    exceeding best-ever resets; genuine tail progress resets.
// Run: node hidden-audit/round13-test.mjs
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
const siteAccess = read('../src/shared/site-access.js');
const modelSpecs = read('../src/shared/model-specs.js');

// ---------- A1 functional: extracted SW preview inventory ----------
{
  const idAt = sw.indexOf('function drivePicId(url)');
  const sameAt = sw.indexOf('function sameDrivePic', idAt);
  const idSeg = sw.slice(idAt, sw.indexOf('\nfunction ', sameAt));
  const at = sw.indexOf('    if (drivePreviewRun) {');
  const end = sw.indexOf('    total = r?.total', at);
  const badAt = sw.indexOf('    let viewerMainSizeOk');
  const badSeg = sw.slice(badAt,
    sw.indexOf('    if (viewerFrame != null && r && Array.isArray', badAt));
  // Round17: manual bind block is covered by round17-test;
  // strip it from this claim/manual synthetic extraction.
  const round17ManualStrip = (segIn) => segIn.replace(
    /[ ]*\/\/ Round17 A: (inventory failed|stale registered frame)[\s\S]*?(?=[ ]*const viewerEmptyProof)/, '')
    // Round19 A1 rediscovery is async; covered by round19-test.
    .replace(/[ ]*\/\/ Round19 A1:[\s\S]*?(?=[ ]*if \(viewerBad\) \{)/, '');
  const seg = round17ManualStrip(badSeg) + sw.slice(at, end);
  const run = async ({ claimPic = '', expectedDriveId = '', list = [], r = null, minSize = 460 }) => {
    const state = { list, r };
    const fn = new Function(
      'drivePreviewRun', 'expectedDriveId', 'wantPicId', 'list', 'r', 'claimPic',
      'minSize', 'opts', 'diagPush', 'viewerFrame', 'inventoryFrame',
      idSeg + '\n' + seg + '; return { list, r };');
    try {
      const out = fn(true, expectedDriveId, expectedDriveId, state.list, state.r, claimPic,
        minSize, {}, () => {}, 7, 7);
      return { ok: true, ...out };
    } catch (e) { return { ok: false, error: String(e.message || e) }; }
  };
  const claim = 'https://lh3.googleusercontent.com/rd-d/tokenmain';
  const thumbs = [{ src: 'https://drive.google.com/u/0/drive-usercontent/FILEID123456=w200', w: 200, h: 150 }];
  const viewerR = (mainSrc, w, h) => ({ ok: true, images: thumbs, total: 1,
    viewerMainSrc: mainSrc, viewerMainW: w, viewerMainH: h });
  { // failed/hung token main: only thumbnails listed, claim synthetic
    const out = await run({ claimPic: claim, list: [...thumbs], r: viewerR(claim, 900, 1200) });
    check('A1 failed/hung token claim runs synthetic claim src',
      out.ok && out.list.length === 1 && out.list[0].src === claim &&
      out.list[0].w === 900 && out.list[0].drivePreviewClaim === true &&
      out.r.bigHosts.includes('lh3.googleusercontent.com'));
  }
  { // flipped viewer: current main is another picture, claim stale
    const other = 'https://lh3.googleusercontent.com/rd-d/othermain';
    const out = await run({ claimPic: claim,
      list: [{ src: other, w: 900, h: 1200 }], r: viewerR(other, 900, 1200) });
    check('A1 flipped/stale claim refuses, no substitute picture', !out.ok);
  }
  { // below-floor auto minimum: claim main 400x300 < 460 refuses
    const out = await run({ claimPic: claim, list: [...thumbs], r: viewerR(claim, 400, 300) });
    check('A1 below-floor auto minimum preserved', !out.ok);
  }
  { // thumbnail-only viewer: no main-sized viewerMainSrc named
    const out = await run({ claimPic: thumbs[0].src, list: [...thumbs], r: viewerR('', 0, 0) });
    check('A1 thumbnail-only claim cannot run', !out.ok);
  }
  { // non-Google claim src is not fetchable synthetic inventory
    const evil = 'https://evil.example/tokenmain';
    const out = await run({ claimPic: evil, list: [...thumbs], r: viewerR(evil, 900, 1200) });
    check('A1 non-Google claim src refuses', !out.ok);
  }
  { // file-id branch preserved
    const out = await run({ claimPic: 'https://lh3.googleusercontent.com/u/0/d/FILEID123456',
      expectedDriveId: 'FILEID123456', list: [...thumbs], r: viewerR('', 0, 0) });
    check('A1 file-id synthetic preserved',
      out.ok && out.list[0].src === 'https://lh3.googleusercontent.com/u/0/d/FILEID123456');
  }
  { // manual live preview, no claim: usable viewer picture serves
    const main = { src: claim, w: 900, h: 1200 };
    const out = await run({ list: [main, ...thumbs], r: viewerR(claim, 900, 1200) });
    check('A1 manual token viewer picture preserved', out.ok && out.list[0] === main);
    const empty = await run({ list: [...thumbs], r: viewerR('', 0, 0) });
    check('A1 manual canvas/blob preview still not-ready, no thumbnail run', !empty.ok);
  }
  check('A1 content names main-sized viewer main only',
    content.includes('const main0 = largestDisplayedImageEl(msg.minImageSize);') &&
    content.includes('viewerMainSrc, viewerMainW, viewerMainH'));
}

// ---------- A2 functional: extracted probe + capture ----------
{
  const grab = (name, next) => {
    const at = content.indexOf('function ' + name);
    return content.slice(at, content.indexOf(next, at));
  };
  const helpers = grab('largestDisplayedImageEl', '\n  function largestVisibleImageEl') + '\n' +
    grab('largestVisibleImageEl', '\n  function belowFloorMainLike') + '\n' +
    grab('belowFloorMainLike', '\n  function findMainImage');
  const probeAt = content.indexOf('const probeViewerMain = () => {');
  const probeSrc = content.slice(probeAt, content.indexOf('driveMainRequired =', probeAt));
  const mk = (w, h, o = {}) => ({
    isConnected: true, complete: o.complete !== false, _hidden: !!o.hidden,
    src: o.src || '', currentSrc: o.src || '', dataset: o.dataset || {},
    getBoundingClientRect: () => ({ width: w, height: h, top: o.top || 0, left: 0,
      bottom: (o.top || 0) + h, right: w }),
  });
  const probe = (imgs, msg, latestRunMainSrc, fileIdProven) => new Function(
    'allImages', 'copyHidden', 'window', 'ctMainFloor', 'msg',
    'latestRunMainSrc', 'driveViewerProvenNow', 'uidIdentityMatches',
    'sameSrcUrl', 'identityMatch', 'realSrc', 'wasTranslatedEl',
    'elementIdentitySrc', 'validOriginal', 'driveWantId',
    helpers + probeSrc + '; return probeViewerMain();')(
    () => imgs, (im) => im._hidden, { innerWidth: 1280, innerHeight: 800 },
    () => 460, msg, latestRunMainSrc, () => !!fileIdProven,
    (im, src) => !src || im.src === src ||
      (im.src.includes('FILEID123456') && String(src).includes('FILEID123456')),
    (a, b) => a === b,
    (a, b) => !!a && !!b && (a === b ||
      (a.includes('FILEID123456') && b.includes('FILEID123456'))),
    (im) => im.src, () => false, (im) => im.src, () => null,
    fileIdProven ? 'FILEID123456' : '');
  const thumbSrc = 'https://drive.google.com/u/0/drive-usercontent/FILEID123456=w200';
  const byId = 'https://lh3.googleusercontent.com/u/0/d/FILEID123456';
  const thumbs = () => [0, 1, 2].map(i => mk(160, 120, { src: thumbSrc + '-' + i }));
  {
    const main = mk(400, 300, { src: 'https://lh3.googleusercontent.com/rd-d/smallmain' });
    const r = probe([main, ...thumbs()], { srcUrl: byId }, main.src, true);
    check('A2 small main 400x300 exact+dominant paints', r.mainElNow === main && r.mainProven);
  }
  {
    const sole = mk(200, 150, { src: thumbSrc });
    const r = probe([sole], { srcUrl: byId }, thumbSrc, true);
    check('A2 sole thumbnail exact capture misses (vacuous dominance)', !r.mainProven);
  }
  {
    const sole = mk(200, 150, { src: thumbSrc });
    const icons = [mk(32, 32, { src: 'https://x/i1' }), mk(24, 24, { src: 'https://x/i2' })];
    const r = probe([sole, ...icons], { srcUrl: thumbSrc }, thumbSrc, false);
    check('A2 sole thumbnail tiny runner-up exact src misses', !r.mainProven);
  }
  {
    const sole = mk(200, 150, { src: thumbSrc, dataset: { ctUid: 'u1' } });
    const r = probe([sole], { uid: 'u1', srcUrl: byId }, '', true);
    check('A2 sole thumbnail uid+file-id identity misses', !r.mainProven);
  }
  {
    const main = mk(400, 300, { src: 'https://lh3.googleusercontent.com/rd-d/smallmain', dataset: { ctUid: 'u1' } });
    const r = probe([main, ...thumbs()], { uid: 'u1', srcUrl: main.src }, '', false);
    check('A2 small main uid exact src paints', r.mainElNow === main && r.mainProven);
  }
  {
    const main = mk(900, 1200, { src: 'https://lh3.googleusercontent.com/rd-d/bigmain' });
    const r = probe([main, ...thumbs()], { srcUrl: byId }, '', true);
    check('A2 main-sized file-id proof preserved', r.mainElNow === main && r.mainProven);
  }
  {
    const main = mk(400, 300, { src: 'https://lh3.googleusercontent.com/rd-d/smallmain' });
    const hiddenBig = mk(1100, 1400, { hidden: true, src: 'https://x/hidden' });
    const offBig = mk(1100, 1400, { top: 2000, src: 'https://x/off' });
    const r = probe([main, hiddenBig, offBig, ...thumbs()],
      { srcUrl: main.src }, main.src, false);
    check('A2 hidden/offscreen excluded below floor', r.mainElNow === main && r.mainProven);
  }
  // Capture fallback: sole thumbnail never crowned, small main is.
  const capAt = content.indexOf('        const big0 = largestDisplayedImageEl();');
  const capSeg = content.slice(capAt, content.indexOf('      openTabKeepAlive', capAt));
  const capture = (imgs) => new Function(
    'allImages', 'copyHidden', 'window', 'ctMainFloor',
    'elementIdentitySrc', 'latestRunMainSrc',
    helpers + 'try {' + capSeg + '; return latestRunMainSrc;')(
    () => imgs, (im) => im._hidden, { innerWidth: 1280, innerHeight: 800 },
    () => 460, (im) => im.src, '');
  check('A2 capture fallback does not crown sole thumbnail',
    capture([mk(200, 150, { src: thumbSrc })]) === '');
  {
    const main = mk(400, 300, { src: 'https://lh3.googleusercontent.com/rd-d/smallmain' });
    check('A2 capture fallback keeps small dominant main',
      capture([main, ...thumbs()]) === main.src);
    const big = mk(900, 1200, { src: 'https://lh3.googleusercontent.com/rd-d/bigmain' });
    check('A2 capture main-sized preserved', capture([big, ...thumbs()]) === big.src);
  }
}

// ---------- B1-B4 functional: site-access grant store ----------
{
  const store = {};
  const grantedPatterns = new Set();
  const listeners = [];
  let senderForUi = { tab: { id: 1 }, url: 'chrome-extension://testid/src/ui/options.html' };
  globalThis.chrome = {
    runtime: {
      id: 'testid',
      getURL: (path) => 'chrome-extension://testid/' + path,
      onMessage: { addListener: (fn) => listeners.push(fn) },
      sendMessage: async (msg) => new Promise((resolve) => {
        let done = false;
        for (const fn of listeners) {
          fn(msg, senderForUi, (r) => { if (!done) { done = true; resolve(r); } });
        }
        setTimeout(() => { if (!done) resolve(undefined); }, 500);
      }),
    },
    storage: { local: {
      get: async (k) => {
        if (Array.isArray(k)) return Object.fromEntries(k.map(x => [x, store[x]]));
        return { [k]: store[k] };
      },
      set: async (obj) => { Object.assign(store, obj); },
      remove: async (k) => { delete store[k]; },
    } },
    permissions: {
      contains: async ({ origins }) => origins.every(p => grantedPatterns.has(p)),
      getAll: async () => ({ origins: [...grantedPatterns] }),
      remove: async ({ origins }) => { for (const p of origins) grantedPatterns.delete(p); return true; },
    },
  };
  const owner = await import('../src/shared/site-access.js');
  owner.initGrantStoreOwner();
  const ui = await import('../src/shared/site-access.js?ui=13');

  // B1 sender distinction.
  check('B1 options page in tab accepted',
    owner.grantStoreSenderAllowed({ tab: { id: 1 }, url: 'chrome-extension://testid/src/ui/options.html' }) === true);
  // Real Firefox shape (round14 B1): sender host is the
  // per-install moz-extension UUID, runtime.id is the
  // gecko id — only getURL('') names the sender base.
  globalThis.chrome.runtime.id = 'comic-translate-4-free@jameslee0623.github.io';
  globalThis.chrome.runtime.getURL = (path) =>
    'moz-extension://123e4567-e89b-12d3-a456-426614174000/' + path;
  check('B1 Firefox options page accepted (uuid sender, gecko id)',
    owner.grantStoreSenderAllowed({ tab: { id: 1 }, url: 'moz-extension://123e4567-e89b-12d3-a456-426614174000/src/ui/options.html' }) === true);
  check('B1 Firefox other extension rejected',
    owner.grantStoreSenderAllowed({ tab: { id: 1 }, url: 'moz-extension://999e4567-e89b-12d3-a456-426614174999/src/ui/options.html' }) === false);
  globalThis.chrome.runtime.id = 'testid';
  globalThis.chrome.runtime.getURL = (path) => 'chrome-extension://testid/' + path;
  check('B1 web content script rejected',
    owner.grantStoreSenderAllowed({ tab: { id: 1 }, url: 'https://example.com/page' }) === false);
  check('B1 other extension page rejected',
    owner.grantStoreSenderAllowed({ tab: { id: 1 }, url: 'chrome-extension://otherid/src/ui/options.html' }) === false);
  check('B1 tab sender without URL fails closed',
    owner.grantStoreSenderAllowed({ tab: { id: 1 } }) === false);
  check('B1 popup (no tab) accepted', owner.grantStoreSenderAllowed({}) === true);
  check('B1 owner listener uses sender distinction',
    siteAccess.includes('if (!grantStoreSenderAllowed(sender)) return false;'));

  const CDN = '*://shared-cdn.example/*';
  const reset = (settings) => {
    for (const k of Object.keys(store)) delete store[k];
    grantedPatterns.clear();
    store.settings = settings;
  };
  // B2 allow-all X + whitelist A share CDN; remove A keeps CDN.
  reset({ siteWhitelist: ['a.example'], allowAllSites: true });
  await owner.recordGrantOwners([CDN], 'site:x.example');
  await owner.recordGrantOwners([CDN, '*://a.example/*'], 'site:a.example');
  let owners = await owner.readGrantOwners();
  check('B2 allow-all grant records allow-all owner',
    (owners[CDN] || []).includes('allow-all:x.example'));
  grantedPatterns.add(CDN); grantedPatterns.add('*://a.example/*');
  store.settings = { siteWhitelist: [], allowAllSites: true };
  await ui.revokeRemovedOrigins(['a.example'], [], {});
  owners = await owner.readGrantOwners();
  check('B2 remove A keeps shared CDN + allow-all owner, revokes A page',
    grantedPatterns.has(CDN) && !grantedPatterns.has('*://a.example/*') &&
    (owners[CDN] || []).includes('allow-all:x.example'));
  // B2 manual owner (allow-all off, host not whitelisted).
  reset({ siteWhitelist: ['a.example'], allowAllSites: false });
  await owner.recordGrantOwners([CDN], 'site:manual.example');
  await owner.recordGrantOwners([CDN, '*://a.example/*'], 'site:a.example');
  owners = await owner.readGrantOwners();
  check('B2 manual grant records manual owner',
    (owners[CDN] || []).includes('manual:manual.example'));
  grantedPatterns.add(CDN); grantedPatterns.add('*://a.example/*');
  store.settings = { siteWhitelist: [], allowAllSites: false };
  await ui.revokeRemovedOrigins(['a.example'], [], {});
  check('B2 remove A keeps shared CDN for manual owner', grantedPatterns.has(CDN));
  // B2 pending-save owner (options provenance before whitelist save).
  reset({ siteWhitelist: ['a.example'], allowAllSites: false });
  owner.writePendingSiteGrant('new.example', [CDN], [], 'options-add');
  await new Promise(r => setTimeout(r, 10));
  await owner.recordGrantOwners([CDN], 'site:new.example');
  await owner.recordGrantOwners([CDN, '*://a.example/*'], 'site:a.example');
  owners = await owner.readGrantOwners();
  check('B2 pending-save grant records site owner',
    (owners[CDN] || []).includes('site:new.example'));
  grantedPatterns.add(CDN); grantedPatterns.add('*://a.example/*');
  store.settings = { siteWhitelist: [], allowAllSites: false };
  await ui.revokeRemovedOrigins(['a.example'], [], {});
  check('B2 remove A keeps shared CDN for pending-save owner', grantedPatterns.has(CDN));
  // B2 sequential shared-CDN leak fix preserved (round12).
  reset({ siteWhitelist: ['a.example', 'b.example'], allowAllSites: false });
  await owner.recordGrantOwners([CDN], 'site:a.example');
  await owner.recordGrantOwners([CDN], 'site:b.example');
  grantedPatterns.add(CDN);
  store.settings = { siteWhitelist: ['b.example'], allowAllSites: false };
  await ui.revokeRemovedOrigins(['a.example'], ['b.example'], {});
  check('B2 sequential revoke A keeps CDN for B', grantedPatterns.has(CDN));
  store.settings = { siteWhitelist: [], allowAllSites: false };
  await ui.revokeRemovedOrigins(['b.example'], [], {});
  check('B2 sequential revoke B removes CDN (stale A pruned)', !grantedPatterns.has(CDN));
  // B2 lmstudio preserved.
  reset({ siteWhitelist: ['a.example'], allowAllSites: false });
  await owner.recordGrantOwners([CDN], 'lmstudio');
  await owner.recordGrantOwners([CDN, '*://a.example/*'], 'site:a.example');
  grantedPatterns.add(CDN); grantedPatterns.add('*://a.example/*');
  store.settings = { siteWhitelist: [], allowAllSites: false };
  await ui.revokeRemovedOrigins(['a.example'], [], {});
  check('B2 lmstudio owner keeps pattern', grantedPatterns.has(CDN));

  // B3 grant-row/Translate marker: decline changes nothing.
  reset({ siteWhitelist: ['site.example'] });
  owner.writePendingSiteGrant('site.example', ['*://site.example/*', CDN], ['shared-cdn.example'], 'grant');
  await new Promise(r => setTimeout(r, 10));
  let settled = await ui.reconcilePendingSiteGrant(0);
  check('B3 grant decline: whitelist untouched, no orphan marker',
    settled.action === 'declined' &&
    JSON.stringify(store.settings.siteWhitelist) === JSON.stringify(['site.example']) &&
    !store[owner.PENDING_SITE_GRANT_KEY]);
  // B3 grant landed, popup died: provenance recorded.
  grantedPatterns.add('*://site.example/*'); grantedPatterns.add(CDN);
  owner.writePendingSiteGrant('site.example', ['*://site.example/*', CDN], ['shared-cdn.example'], 'grant');
  await new Promise(r => setTimeout(r, 10));
  settled = await ui.reconcilePendingSiteGrant(0);
  owners = await owner.readGrantOwners();
  check('B3 grant landed: provenance reconciled',
    settled.action === 'granted' && (owners[CDN] || []).includes('site:site.example'));
  // B3 options-add tab closed after grant: site added + provenance.
  reset({ siteWhitelist: [] });
  grantedPatterns.add('*://typed.example/*');
  owner.writePendingSiteGrant('typed.example', ['*://typed.example/*'], [], 'options-add');
  await new Promise(r => setTimeout(r, 10));
  settled = await ui.reconcilePendingSiteGrant(0);
  owners = await owner.readGrantOwners();
  check('B3 options-add grant reconciles site add + provenance',
    settled.action === 'granted' &&
    JSON.stringify(store.settings.siteWhitelist) === JSON.stringify(['typed.example']) &&
    (owners['*://typed.example/*'] || []).includes('site:typed.example'));
  // B3 options-add decline: site never added.
  reset({ siteWhitelist: [] });
  owner.writePendingSiteGrant('typed.example', ['*://typed.example/*'], [], 'options-add');
  await new Promise(r => setTimeout(r, 10));
  settled = await ui.reconcilePendingSiteGrant(0);
  check('B3 options-add decline adds nothing',
    settled.action === 'declined' && store.settings.siteWhitelist.length === 0);
  // B4 typed entry overwrote popup-allow marker: decline never prunes.
  reset({ siteWhitelist: ['typed.example'] });
  owner.writePendingSiteGrant('typed.example', ['*://typed.example/*'], [], 'options-add');
  await new Promise(r => setTimeout(r, 10));
  settled = await ui.reconcilePendingSiteGrant(0);
  check('B4 Settings-typed entry never pruned by decline marker',
    settled.action === 'declined' &&
    JSON.stringify(store.settings.siteWhitelist) === JSON.stringify(['typed.example']));
  // Popup-allow decline still rolls back optimistic entry.
  reset({ siteWhitelist: ['opt.example', 'keep.example'] });
  owner.writePendingSiteGrant('opt.example', ['*://opt.example/*'], [], 'popup-allow');
  await new Promise(r => setTimeout(r, 10));
  settled = await ui.reconcilePendingSiteGrant(0);
  check('B4 popup-allow decline rolls back only optimistic entry',
    settled.action === 'rolled-back' &&
    JSON.stringify(store.settings.siteWhitelist) === JSON.stringify(['keep.example']));

  check('B3 popup grant-row/Translate write grant marker',
    (popup.match(/requestSiteAccessNow\(host, 'grant'\)/g) || []).length === 2 &&
    popup.includes("requestSiteAccessNow(currentHost, 'grant')") &&
    popup.includes('writePendingSiteGrant(host, unique, requestedHosts, markerKind)'));
  check('B3/B4 options marker + startup reconcile + typed overwrite',
    options.includes("writePendingSiteGrant(h, origins, [], 'options-add')") &&
    options.includes('reconcilePendingSiteGrant(Date.now() - optionsOpenedAt + 1)') &&
    options.includes('typedOverPopupMarker') &&
    options.includes('await removeSiteGrant([h])'));
  check('B3 SW + popup startup reconcile preserved',
    sw.includes('reconcilePendingSiteGrant(120000)') &&
    popup.includes('reconcilePendingSiteGrant(Date.now() - popupOpenedAt + 1)'));
}

// ---------- C1 zombie writes ----------
{
  const fnAt = modelSpecs.indexOf('export async function downloadFileToIdb');
  const fn = modelSpecs.slice(fnAt);
  const segAt = fn.indexOf('const isForeignFresh');
  const seg = fn.slice(segAt, fn.indexOf('const assertNotDeleted', segAt));
  const run = async (records, deleteStamp = 0) => {
    const deleted = [];
    const api = new Function(
      'idbGet', 'db', 'fileId', 'spec', 'attemptToken', 'attemptStartedAt',
      'attemptKey', 'deleteChunksByPrefix', 'idbDel', 'deletedAt',
      'deleteStampAtStart', 'attemptStart0', 'manifestOrderingOf',
      'idbConditionalFile',
      seg + '; return { assertAttemptOwns, deleteOwnRecords };')(
      async (_db, k) => records[k] || null, {}, 'f1', { bytes: 100 },
      'mine', 1000, 'ct-download~f1',
      async () => deleted.push('chunks'), async () => deleted.push('manifest'),
      async () => deleteStamp, 0, 1000,
      (rec) => rec ? (Number(rec.attemptAt) || Number(rec.downloadedAt) || 0) : 0,
      async (_db, fid, decide) => {
        const plan = decide({ attempt: records['ct-download~f1'] || null,
          manifest: records[fid] || null,
          tombstone: deleteStamp ? { at: deleteStamp } : null,
          keys: Object.keys(records) }) || {};
        for (const k of plan.deletes || []) deleted.push(k);
        return plan.result;
      });
    try { return { result: await api.assertAttemptOwns(), deleted }; }
    catch (e) { return { error: String(e.message || e), deleted }; }
  };
  let r = await run({ f1: { bytes: 100, chunks: 2, downloadedAt: 2000, attempt: 'fresh' } });
  check('C1 zombie write check returns fresh completed result', r.result === 'fresh');
  r = await run({ 'ct-download~f1': { at: 2000, token: 'fresh' } });
  check('C1 zombie write check aborts on newer attempt', /superseded/.test(r.error || ''));
  r = await run({ 'ct-download~f1': { at: 1000, token: 'mine' } }, 5000);
  check('C1 zombie write check aborts on delete stamp', /deleted during download/.test(r.error || ''));
  r = await run({ 'ct-download~f1': { at: 1000, token: 'mine' } });
  check('C1 own attempt write check passes (resume preserved)', r.result === null);
  // Extracted flushChunk: fresh ownership = no chunk put.
  const flushAt = fn.indexOf('const flushChunk = async () => {');
  const flushSeg = fn.slice(flushAt, fn.indexOf('let streamError', flushAt));
  const flushRun = async (owns) => {
    const puts = [];
    let pending = [new Uint8Array([1, 2, 3])], pendingLen = 3, idx = 0;
    const chunkSizes = [];
    const flush = new Function(
      'pending', 'pendingLen', 'idx', 'chunkSizes', 'conditionalOwns',
      'supersededError', 'db', 'chunkKey', 'fileId',
      flushSeg + '; return flushChunk;')(
      pending, pendingLen, idx, chunkSizes,
      async (planFn) => {
        if (owns) return owns;
        const plan = planFn({});
        for (const rec of plan.puts || []) puts.push(rec.id);
        return plan.result;
      },
      () => new Error('download superseded by a newer attempt for f1'),
      {}, (f, i) => f + '#' + i, 'f1');
    return { result: await flush(), puts };
  };
  r = await flushRun('fresh');
  check('C1 zombie flush writes no chunk over fresh download',
    r.result === 'fresh' && r.puts.length === 0);
  r = await flushRun(null);
  check('C1 own flush still writes chunk', r.result === null && r.puts.length === 1);
  check('C1 every write/delete site ownership-guarded',
    (fn.match(/conditionalOwns\(/g) || []).length >= 5 &&
    fn.includes('nowManifest.attempt !== attemptToken') &&
    fn.includes('idbConditionalFile(db, fileId') &&
    !fn.includes('await idbPut(db, { id: chunkKey(fileId, idx)'));
  check('C1 delete no resurrect + main signal stop preserved',
    fn.includes('await assertNotDeleted();') &&
    (!fn.includes('signal.aborted') || fn.includes('throw stoppedError(fileId)')));
}

// ---------- D1 high-water refire cap ----------
{
  const at = content.indexOf('let ctPartialProgressMark = null;');
  const end = content.indexOf('let ctLatestRunActive', at);
  const seg = content.slice(at, end);
  const mkApi = () => {
    const holder = { resume: null, href: 'https://x.example/long' };
    const api = new Function(
      'ctPartialForceLoadPending', 'ctPartialRefireCount', 'forceLoadResume', 'location',
      seg + `; return { notePartialProgress,
        get count() { return ctPartialRefireCount; },
        set count(v) { ctPartialRefireCount = v; },
        get pending() { return ctPartialForceLoadPending; },
        setResume(v) { forceLoadResume = v; } };`)(
      false, 0, null, holder);
    return { api, holder };
  };
  const resumeAt = (y, done = false) => ({ href: 'https://x.example/long',
    windowY: y, windowDone: done, containers: [] });
  { // never-loading placeholder cycle: regress + re-cover never resets
    const { api } = mkApi();
    api.setResume(resumeAt(5000, true));
    api.notePartialProgress({ partial: true, loaded: 10, total: 100 });
    for (let cycle = 0; cycle < 5; cycle++) {
      api.count = 3; // cap reached
      api.setResume(null); // completed scroll cleared resume
      api.notePartialProgress({ partial: true, loaded: 10, total: 100 });
      if (api.count !== 3) break;
      api.setResume(resumeAt(5000, true)); // re-cover same ground
      api.notePartialProgress({ partial: true, loaded: 10, total: 100 });
      if (api.count !== 3) break;
    }
    check('D1 placeholder regress/re-cover cycle never resets cap', api.count === 3 && api.pending);
    // Genuine tail progress past best-ever resets.
    api.setResume(resumeAt(9000));
    api.notePartialProgress({ partial: true, loaded: 10, total: 100 });
    check('D1 genuine offset past best-ever resets cap', api.count === 0);
    api.count = 3;
    api.notePartialProgress({ partial: true, loaded: 25, total: 100 });
    check('D1 genuine new loaded pictures reset cap', api.count === 0);
    api.count = 3;
    api.notePartialProgress({ partial: true, loaded: 25, total: 140 });
    check('D1 genuine new total past best-ever resets cap', api.count === 0);
    api.count = 3;
    api.notePartialProgress({ partial: false, loaded: 140, total: 140 });
    check('D1 completed force-load clears pending+cap', api.count === 0 && !api.pending);
  }
  { // href change is a new episode
    const { api, holder } = mkApi();
    api.setResume(resumeAt(5000));
    api.notePartialProgress({ partial: true, loaded: 10, total: 100 });
    api.count = 3;
    holder.href = 'https://x.example/other';
    api.setResume({ href: holder.href, windowY: 0, windowDone: false, containers: [] });
    api.notePartialProgress({ partial: true, loaded: 1, total: 5 });
    check('D1 new href episode resets cap', api.count === 0);
  }
}

console.log(failures ? failures + ' FAILURES' : 'ALL PASS');
process.exit(failures ? 1 : 0);
