// Round-14 HIGH regressions (both trees):
// A1 token synthetic unreachable on empty inventory
//    (viewerBad nulled r + forgot frame before synthetic).
// A2 manual token failed/hung never synthesized (claimPic
//    '' — viewerMainSrc names the main instead).
// A3 viewerPics substitution identity-unbound + render
//    latest-exact proof not binding msg.srcUrl.
// B1 Firefox options grant store locked (moz-extension
//    UUID sender vs gecko runtime.id; getURL('') prefix).
// B2 owner-kind transition blocks revoke forever
//    (allow-all:x + site:x accumulation, orphan pattern).
// B3 pending marker single-slot host-only (overwrite,
//    host-only clear, parent-remove sub resurrect,
//    reconcile unconditional delete).
// B4 reconcile settles marker while prompt still open
//    (age guards only; prompt-alive lease/heartbeat).
// D1 progress mark counts every img (DOM churn resets cap).
// D2 raw href keying (anchor/scrollspy resets cap, drops
//    resume inventory window).
// D3 needsScroll eligibility-blind hung tiny image.
// Run: node hidden-audit/round14-test.mjs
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

// ---------- A1/A2/A3 functional: SW viewer inventory ----------
{
  const idAt = sw.indexOf('function drivePicId(url)');
  const sameAt = sw.indexOf('function sameDrivePic', idAt);
  const idSeg = sw.slice(idAt, sw.indexOf('\nfunction ', sameAt));
  const badAt = sw.indexOf('    let viewerMainSizeOk');
  const badSeg = sw.slice(badAt,
    sw.indexOf('    if (viewerFrame != null && r && Array.isArray', badAt));
  const at = sw.indexOf('    if (drivePreviewRun) {');
  // Round17: manual bind block is covered by round17-test;
  // strip it from this claim/manual synthetic extraction.
  const round17ManualStrip = (segIn) => segIn.replace(
    /[ ]*\/\/ Round17 A: (inventory failed|stale registered frame)[\s\S]*?(?=[ ]*const viewerEmptyProof)/, '')
    // Round19 A1 rediscovery is async; covered by round19-test.
    .replace(/[ ]*\/\/ Round19 A1:[\s\S]*?(?=[ ]*if \(viewerBad\) \{)/, '');
  const seg = sw.slice(at, sw.indexOf('    total = r?.total', at));
  const run = ({ claimPic = '', expectedDriveId = '', r = null, minSize = 460 }) => {
    let forgotten = false;
    const fn = new Function(
      'drivePreviewRun', 'expectedDriveId', 'list', 'r', 'claimPic',
      'minSize', 'opts', 'diagPush', 'viewerFrame', 'forgetDriveViewer', 'tabId',
      idSeg + '\n' + round17ManualStrip(badSeg) +
      '\nlist = r ? r.images : [];\n' + seg +
      '; return { list, r };');
    try {
      const out = fn(true, expectedDriveId, [], r, claimPic, minSize, {},
        () => {}, 7, () => { forgotten = true; }, 1);
      return { ok: true, forgotten, ...out };
    } catch (e) {
      return { ok: false, forgotten, error: String(e.message || e) };
    }
  };
  const claim = 'https://lh3.googleusercontent.com/rd-d/tokenmain';
  const wrong = 'https://lh3.googleusercontent.com/rd-d/wrongpic';
  const thumbs = [{ src: 'https://drive.google.com/u/0/drive-usercontent/FILEID123456=w200', w: 200, h: 150 }];
  const viewerR = (images, mainSrc, w = 900, h = 1200, extra = {}) => ({
    ok: true, images, total: images.length, viewerVisible: true,
    viewerMainSrc: mainSrc, viewerMainW: w, viewerMainH: h, ...extra });
  { // A1: empty inventory, viewerMainSrc proof -> synthetic, frame kept
    const out = run({ claimPic: claim, r: viewerR([], claim) });
    check('A1 empty inventory token claim synthesizes, frame kept',
      out.ok && !out.forgotten && out.list[0].src === claim &&
      out.list[0].drivePreviewClaim === true);
  }
  { // A1: empty, no main proof -> bad leg, frame forgotten, throw
    const out = run({ claimPic: claim, r: viewerR([], '', 0, 0) });
    check('A1 empty no-proof forgets frame + throws', !out.ok && out.forgotten);
  }
  { // A1: empty but viewer hidden -> bad leg preserved
    const out = run({ claimPic: claim,
      r: viewerR([], claim, 900, 1200, { viewerVisible: false }) });
    check('A1 hidden viewer still bad + forgotten', !out.ok && out.forgotten);
  }
  { // A1: wrong file id leg preserved (file-id synthetic still runs)
    const out = run({ claimPic: 'https://lh3.googleusercontent.com/u/0/d/FILEID123456',
      expectedDriveId: 'FILEID123456',
      r: viewerR([], claim, 900, 1200, { viewerPicId: 'OTHERID123456' }) });
    check('A1 wrong viewerPicId forgets frame, file-id synthetic preserved',
      out.ok && out.forgotten &&
      out.list[0].src === 'https://lh3.googleusercontent.com/u/0/d/FILEID123456');
  }
  { // A2: manual, no claim, failed main + thumbnails -> synthetic viewerMainSrc
    const out = run({ r: viewerR([...thumbs], claim) });
    check('A2 manual failed/hung token synthesizes viewerMainSrc',
      out.ok && out.list.length === 1 && out.list[0].src === claim &&
      out.list[0].w === 900);
  }
  { // A2: manual empty inventory -> synthetic
    const out = run({ r: viewerR([], claim) });
    check('A2 manual empty inventory synthesizes', out.ok && out.list[0].src === claim);
  }
  { // A2: manual blob/canvas main still throws
    const blob = run({ r: viewerR([...thumbs], 'blob:https://drive.google.com/abc') });
    const canvas = run({ r: viewerR([...thumbs], '', 0, 0) });
    check('A2 manual blob/canvas main still throws', !blob.ok && !canvas.ok);
  }
  { // A3: wrong usable element + claim main failed -> synthetic claim, never wrong
    const out = run({ claimPic: claim,
      r: viewerR([{ src: wrong, w: 1000, h: 1400 }, ...thumbs], claim) });
    check('A3 wrong usable not substituted (claim synthetic)',
      out.ok && out.list[0].src === claim);
  }
  { // A3: wrong usable + manual main failed -> synthetic viewerMainSrc
    const out = run({ r: viewerR([{ src: wrong, w: 1000, h: 1400 }], claim) });
    check('A3 wrong usable not substituted (manual synthetic)',
      out.ok && out.list[0].src === claim);
  }
  { // A3: usable copy of the bound picture still serves
    const main = { src: claim, w: 900, h: 1200 };
    const out = run({ claimPic: claim,
      r: viewerR([main, { src: wrong, w: 1000, h: 1400 }], claim) });
    check('A3 identity-bound usable copy preserved', out.ok && out.list[0] === main);
  }
  { // A3: flipped claim, usable other picture -> throw, no substitute
    const out = run({ claimPic: claim,
      r: viewerR([{ src: wrong, w: 900, h: 1200 }], wrong) });
    check('A3 flipped claim refuses substitute', !out.ok);
  }
}

// ---------- A3 render proof binds srcUrl ----------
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
  const mainSrc = 'https://lh3.googleusercontent.com/rd-d/tokenmain';
  const wrongSrc = 'https://lh3.googleusercontent.com/rd-d/wrongpic';
  const byId = 'https://lh3.googleusercontent.com/u/0/d/FILEID123456';
  {
    const main = mk(900, 1200, { src: mainSrc });
    const r = probe([main], { srcUrl: wrongSrc }, mainSrc, false);
    check('A3 render wrong srcUrl + unchanged latest main misses', !r.mainProven);
  }
  {
    const main = mk(900, 1200, { src: mainSrc });
    check('A3 render srcUrl = main paints',
      probe([main], { srcUrl: mainSrc }, mainSrc, false).mainProven);
    check('A3 render no srcUrl latest main paints',
      probe([main], {}, mainSrc, false).mainProven);
  }
  {
    const main = mk(400, 300, { src: mainSrc });
    const thumbs = [0, 1, 2].map(i =>
      mk(160, 120, { src: 'https://drive.google.com/u/0/drive-usercontent/FILEID123456=w200-' + i }));
    check('A3 small main by-id file-proven paints (preserved)',
      probe([main, ...thumbs], { srcUrl: byId }, mainSrc, true).mainProven);
    check('A3 small main wrong srcUrl misses',
      !probe([main, ...thumbs], { srcUrl: wrongSrc }, mainSrc, true).mainProven);
  }
}

// ---------- B1-B4 functional: site-access grant store ----------
{
  const store = {};
  const grantedPatterns = new Set();
  const listeners = [];
  const onAddedListeners = [];
  let containsHook = null;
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
      contains: async ({ origins }) => {
        if (containsHook) { const h = containsHook; containsHook = null; h(); }
        return origins.every(p => grantedPatterns.has(p));
      },
      getAll: async () => ({ origins: [...grantedPatterns] }),
      remove: async ({ origins }) => { for (const p of origins) grantedPatterns.delete(p); return true; },
      onAdded: { addListener: (fn) => onAddedListeners.push(fn) },
    },
  };
  const owner = await import('../src/shared/site-access.js');
  owner.initGrantStoreOwner();
  const ui = await import('../src/shared/site-access.js?ui=14');
  const tick = () => new Promise(r => setTimeout(r, 15));
  const reset = (settings) => {
    for (const k of Object.keys(store)) delete store[k];
    grantedPatterns.clear();
    store.settings = settings;
  };
  const markers = () => owner.normalizePendingMarkers(store[owner.PENDING_SITE_GRANT_KEY]);

  // B1 real Firefox shape.
  globalThis.chrome.runtime.id = 'comic-translate-4-free@jameslee0623.github.io';
  globalThis.chrome.runtime.getURL = (path) =>
    'moz-extension://123e4567-e89b-12d3-a456-426614174000/' + path;
  check('B1 FF options uuid sender accepted via getURL',
    owner.grantStoreSenderAllowed({ tab: { id: 1 }, url: 'moz-extension://123e4567-e89b-12d3-a456-426614174000/src/ui/options.html' }) === true);
  check('B1 FF other extension uuid rejected',
    owner.grantStoreSenderAllowed({ tab: { id: 1 }, url: 'moz-extension://999e4567-e89b-12d3-a456-426614174999/src/ui/options.html' }) === false);
  check('B1 FF gecko-id sender shape rejected (not a real sender)',
    owner.grantStoreSenderAllowed({ tab: { id: 1 }, url: 'moz-extension://comic-translate-4-free@jameslee0623.github.io/src/ui/options.html' }) === false);
  globalThis.chrome.runtime.id = 'testid';
  globalThis.chrome.runtime.getURL = (path) => 'chrome-extension://testid/' + path;
  check('B1 Chrome options accepted, content/other rejected',
    owner.grantStoreSenderAllowed({ tab: { id: 1 }, url: 'chrome-extension://testid/src/ui/options.html' }) === true &&
    owner.grantStoreSenderAllowed({ tab: { id: 1 }, url: 'https://example.com/' }) === false &&
    owner.grantStoreSenderAllowed({ tab: { id: 1 }, url: 'chrome-extension://otherid/src/ui/options.html' }) === false);

  const CDN = '*://shared-cdn.example/*';
  // B2 transition: allow-all:x then whitelisted site:x, remove x revokes.
  reset({ siteWhitelist: [], allowAllSites: true });
  await owner.recordGrantOwners([CDN], 'site:x.example');
  let owners = await owner.readGrantOwners();
  check('B2 allow-all record classified allow-all:x',
    JSON.stringify(owners[CDN]) === JSON.stringify(['allow-all:x.example']));
  store.settings = { siteWhitelist: ['x.example'], allowAllSites: true };
  await owner.recordGrantOwners([CDN], 'site:x.example');
  owners = await owner.readGrantOwners();
  check('B2 transition replaces allow-all:x with site:x only',
    JSON.stringify(owners[CDN]) === JSON.stringify(['site:x.example']));
  grantedPatterns.add(CDN);
  store.settings = { siteWhitelist: [], allowAllSites: true };
  await ui.revokeRemovedOrigins(['x.example'], [], {});
  check('B2 remove x revokes transitioned pattern (no orphan)',
    !grantedPatterns.has(CDN));
  // B2 manual:x then site:x.
  reset({ siteWhitelist: [], allowAllSites: false });
  await owner.recordGrantOwners([CDN], 'site:x.example');
  store.settings = { siteWhitelist: ['x.example'], allowAllSites: false };
  await owner.recordGrantOwners([CDN], 'site:x.example');
  owners = await owner.readGrantOwners();
  check('B2 manual->site transition single owner',
    JSON.stringify(owners[CDN]) === JSON.stringify(['site:x.example']));
  // B2 legacy both-kind record coalesced at revoke; unrelated live kept.
  reset({ siteWhitelist: ['x.example'], allowAllSites: true });
  store[owner.GRANT_OWNERS_KEY] = {
    [CDN]: ['allow-all:x.example', 'site:x.example', 'allow-all:z.example'],
  };
  grantedPatterns.add(CDN);
  store.settings = { siteWhitelist: [], allowAllSites: true };
  await ui.revokeRemovedOrigins(['x.example'], [], {});
  owners = await owner.readGrantOwners();
  check('B2 legacy both-kind coalesced, live allow-all:z keeps CDN',
    grantedPatterns.has(CDN) &&
    JSON.stringify(owners[CDN]) === JSON.stringify(['allow-all:z.example']));
  reset({ siteWhitelist: ['x.example'], allowAllSites: true });
  store[owner.GRANT_OWNERS_KEY] = { [CDN]: ['manual:x.example', 'site:x.example'] };
  grantedPatterns.add(CDN);
  store.settings = { siteWhitelist: [], allowAllSites: false };
  await ui.revokeRemovedOrigins(['x.example'], [], {});
  check('B2 legacy manual+site remove x revokes', !grantedPatterns.has(CDN));
  // B2 shared CDN sequential preserved.
  reset({ siteWhitelist: ['a.example', 'b.example'], allowAllSites: false });
  await owner.recordGrantOwners([CDN], 'site:a.example');
  await owner.recordGrantOwners([CDN], 'site:b.example');
  grantedPatterns.add(CDN);
  store.settings = { siteWhitelist: ['b.example'], allowAllSites: false };
  await ui.revokeRemovedOrigins(['a.example'], ['b.example'], {});
  const keptForB = grantedPatterns.has(CDN);
  store.settings = { siteWhitelist: [], allowAllSites: false };
  await ui.revokeRemovedOrigins(['b.example'], [], {});
  check('B2 shared CDN sequential revoke preserved',
    keptForB && !grantedPatterns.has(CDN));

  // B3 multi-intent: popup decline A + options add B both settle.
  reset({ siteWhitelist: ['a.example', 'keep.example'] });
  owner.writePendingSiteGrant('a.example', ['*://a.example/*'], [], 'popup-allow');
  owner.writePendingSiteGrant('b.example', ['*://b.example/*'], [], 'options-add');
  await tick();
  check('B3 two intents coexist (no overwrite)', markers().length === 2);
  let settled = await ui.reconcilePendingSiteGrant(0);
  check('B3 both settle: A rolled back, B declined, no orphan',
    settled.action === 'rolled-back' &&
    JSON.stringify(store.settings.siteWhitelist) === JSON.stringify(['keep.example']) &&
    markers().length === 0);
  // B3 granted B + decline A.
  reset({ siteWhitelist: ['a.example'] });
  grantedPatterns.add('*://b.example/*');
  owner.writePendingSiteGrant('a.example', ['*://a.example/*'], [], 'popup-allow');
  owner.writePendingSiteGrant('b.example', ['*://b.example/*'], [], 'options-add');
  await tick();
  settled = await ui.reconcilePendingSiteGrant(0);
  owners = await owner.readGrantOwners();
  // Round20 B2: the granted proof marker is kept for
  // its lease (non-popup resolvers check it); no pending
  // intent may remain.
  check('B3 decline A + grant B: rollback + add + provenance',
    JSON.stringify(store.settings.siteWhitelist) === JSON.stringify(['b.example']) &&
    (owners['*://b.example/*'] || []).includes('site:b.example') &&
    markers().every(m => m.state === 'declined-typed' &&
      m.outcome === 'granted'));
  // B3 token clear same host different kind; kind clear; parent clear.
  reset({ siteWhitelist: ['site.example'] });
  const tokGrant = owner.writePendingSiteGrant('site.example', ['*://site.example/*'], [], 'grant');
  const tokOptions = owner.writePendingSiteGrant('site.example', ['*://site.example/*'], [], 'options-add');
  await tick();
  await ui.clearPendingSiteGrant('site.example', tokGrant);
  check('B3 token clear leaves newer same-host different kind',
    markers().length === 1 && markers()[0].token === tokOptions);
  await ui.clearPendingSiteGrant('site.example', 'options-add');
  check('B3 kind clear removes that kind exact host', markers().length === 0);
  owner.writePendingSiteGrant('sub.example.com', ['*://sub.example.com/*'], [], 'popup-allow');
  owner.writePendingSiteGrant('example.com', ['*://example.com/*'], [], 'grant');
  owner.writePendingSiteGrant('other.example', ['*://other.example/*'], [], 'grant');
  await tick();
  await ui.clearPendingSiteGrant('example.com');
  check('B3 remove parent clears sub markers, unrelated kept',
    markers().filter(m => !m.state).length === 1 &&
    markers().some(m => m.state === 'removed' && m.host === 'example.com'));
  // B3 sub marker cannot resurrect removed parent.
  reset({ siteWhitelist: [] });
  owner.writePendingSiteGrant('sub.example.com', ['*://sub.example.com/*'], [], 'popup-allow');
  await tick();
  await ui.clearPendingSiteGrant('example.com');
  settled = await ui.reconcilePendingSiteGrant(0);
  check('B3 removed parent: sub marker gone, no resurrect',
    settled.action === 'none' && store.settings.siteWhitelist.length === 0);
  // B3 marker written during reconcile survives compare-delete.
  reset({ siteWhitelist: ['a.example'] });
  owner.writePendingSiteGrant('a.example', ['*://a.example/*'], [], 'popup-allow');
  await tick();
  containsHook = () => {
    ui.writePendingSiteGrant('c.example', ['*://c.example/*'], [], 'options-add');
  };
  settled = await ui.reconcilePendingSiteGrant(0);
  await tick();
  check('B3 marker written during reconcile preserved',
    settled.action === 'rolled-back' &&
    markers().length === 1 && markers()[0].host === 'c.example');
  // B3/B4 typed proof: options decline guards popup rollback.
  reset({ siteWhitelist: ['typed.example'] });
  owner.writePendingSiteGrant('typed.example', ['*://typed.example/*'], [], 'popup-allow');
  const tokTyped = owner.writePendingSiteGrant('typed.example', ['*://typed.example/*'], [], 'options-add');
  await tick();
  await ui.clearPendingSiteGrant('typed.example', { token: tokTyped, proof: true });
  settled = await ui.reconcilePendingSiteGrant(0);
  check('B4 typed proof: popup decline does not prune typed entry',
    JSON.stringify(store.settings.siteWhitelist) === JSON.stringify(['typed.example']) &&
    markers().length === 0);

  // B4 lease: prompt open >2min, reconcile defers; grant then settles.
  reset({ siteWhitelist: ['prompt.example'] });
  owner.writePendingSiteGrant('prompt.example', ['*://prompt.example/*'], [], 'popup-allow');
  await tick();
  settled = await ui.reconcilePendingSiteGrant(120000);
  check('B4 fresh lease defers not-granted settlement (no rollback/delete)',
    settled.action === 'pending' &&
    JSON.stringify(store.settings.siteWhitelist) === JSON.stringify(['prompt.example']) &&
    markers().length === 1);
  grantedPatterns.add('*://prompt.example/*');
  settled = await ui.reconcilePendingSiteGrant(120000);
  owners = await owner.readGrantOwners();
  check('B4 grant after defer settles provenance + keeps site',
    settled.action === 'granted' &&
    JSON.stringify(store.settings.siteWhitelist) === JSON.stringify(['prompt.example']) &&
    (owners['*://prompt.example/*'] || []).includes('site:prompt.example') &&
    markers().every(m => m.state === 'declined-typed' &&
      m.outcome === 'granted'));
  // B4 decline eventually reconciles after lease expiry.
  reset({ siteWhitelist: ['declined.example', 'keep.example'] });
  owner.writePendingSiteGrant('declined.example', ['*://declined.example/*'], [], 'popup-allow');
  await tick();
  const stored = store[owner.PENDING_SITE_GRANT_KEY];
  stored[0].at = Date.now() - 20 * 60 * 1000;
  stored[0].leaseUntil = Date.now() - 1000;
  settled = await ui.reconcilePendingSiteGrant(120000);
  check('B4 decline rolls back after lease expiry',
    settled.action === 'rolled-back' &&
    JSON.stringify(store.settings.siteWhitelist) === JSON.stringify(['keep.example']) &&
    markers().length === 0);
  // B4 onAdded settles granted marker promptly.
  reset({ siteWhitelist: [] });
  grantedPatterns.add('*://added.example/*');
  owner.writePendingSiteGrant('added.example', ['*://added.example/*'], [], 'options-add');
  await tick();
  check('B4 onAdded listener registered', onAddedListeners.length >= 1);
  for (const fn of onAddedListeners) fn({ origins: ['*://added.example/*'] });
  await tick(); await tick();
  check('B4 onAdded grant settles site add despite fresh lease',
    JSON.stringify(store.settings.siteWhitelist) === JSON.stringify(['added.example']) &&
    markers().every(m => m.state === 'declined-typed' &&
      m.outcome === 'granted'));
  check('B4 heartbeat + lease wired',
    siteAccess.includes('PENDING_HEARTBEAT_MS') &&
    siteAccess.includes("grantStoreOp('touch-pending'") &&
    popup.includes('stopPendingSiteGrantHeartbeat(markerToken)') &&
    options.includes('stopPendingSiteGrantHeartbeat(markerToken)'));
  check('B3 token clears at entry points, remove clears host+sub',
    popup.includes('clearPendingSiteGrant(host, markerToken)') &&
    options.includes("{ token: markerToken, proof: true, outcome: 'declined' }") &&
    options.includes('await removeSiteGrant([h])'));
}

// ---------- D1/D2/D3 functional: content ----------
{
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
        get count() { return ctPartialRefireCount; },
        set count(v) { ctPartialRefireCount = v; },
        setResume(v) { forceLoadResume = v; } };`)(
      false, 0, null, holder);
    return { api, holder };
  };
  { // D2 anchor/scrollspy + tracking churn: same episode, cap kept
    const { api, holder } = mkApi('https://x.example/chapter/1#intro');
    const key = api.pageIdentity(holder.href);
    api.setResume({ href: key, windowY: 5000, windowDone: false, containers: [] });
    api.notePartialProgress({ partial: true, loaded: 10, total: 100 });
    api.count = 3;
    holder.href = 'https://x.example/chapter/1?utm_source=ad#section-9';
    api.setResume({ href: key, windowY: 5000, windowDone: false, containers: [] });
    api.notePartialProgress({ partial: true, loaded: 10, total: 100 });
    check('D2 anchor/tracking churn keeps cap + resume episode', api.count === 3);
    // Genuine route change resets.
    holder.href = 'https://x.example/chapter/2';
    api.setResume({ href: api.pageIdentity(holder.href), windowY: 0, windowDone: false, containers: [] });
    api.notePartialProgress({ partial: true, loaded: 1, total: 5 });
    check('D2 genuine route change resets cap', api.count === 0);
    // Genuine tail progress past best-ever resets (wfwf/>50 shape).
    const tail = mkApi('https://x.example/long');
    const tkey = tail.api.pageIdentity(tail.holder.href);
    tail.api.setResume({ href: tkey, windowY: 9000, windowDone: false, containers: [] });
    tail.api.notePartialProgress({ partial: true, loaded: 55, total: 80 });
    tail.api.count = 3;
    tail.api.notePartialProgress({ partial: true, loaded: 56, total: 80 });
    check('D genuine tail loaded progress resets cap', tail.api.count === 0);
  }
  check('D2 resume + inventory window keyed by ctPageKey',
    content.includes('forceLoadResume.href === ctPageKey()') &&
    content.includes('forceLoadResume = { href: ctPageKey()') &&
    (content.match(/inventoryPageWindow = \{ href: ctPageKey\(\)/g) || []).length >= 1 &&
    content.includes('const href = ctPageKey();'));
  { // D1 eligible-only loaded/total count
    const cAt = content.indexOf('    let loaded = 0, total = 0;');
    const cSeg = content.slice(cAt, content.indexOf('    // Round16 D3/D4:', cAt));
    const img = (w, h, o = {}) => ({
      isConnected: true, complete: o.complete !== false,
      naturalWidth: o.naturalWidth ?? (o.complete === false ? 0 : w),
      src: o.src || 'https://cdn.example/pic.jpg',
      currentSrc: o.src || 'https://cdn.example/pic.jpg',
      dataset: o.dataset || {}, _hidden: !!o.hidden,
      getBoundingClientRect: () => ({ width: w, height: h }),
      getAttribute: (n) => o.attrs && o.attrs[n] != null ? String(o.attrs[n]) : null,
    });
    const count = (imgs) => new Function(
      'allImages', 'ctMainFloor', 'translatedMarkerStale', 'imgStyleHidden',
      'isPlaceholderUrl', 'dataStamp', 'realSrc', 'imgAncestorDisplayNone',
      'dedupeKey', 'ensureImgUid',
      cSeg + '; return { loaded, total };')(
      () => imgs, () => 460, () => false, (im) => im._hidden,
      (u) => /placeholder/.test(u), () => 'stamp',
      (im) => im.src, () => false,
      (u) => String(u).split('?')[0],
      (im) => im.dataset.ctUid || (im.dataset.ctUid = 'uid-' + Math.random()));
    const churn = count([
      img(32, 32), img(200, 150), img(300, 250), // icon/thumb/ad below minimum
      img(900, 1200, { dataset: { ctOriginal: 'https://cdn.example/old.jpg' } }),
      img(0, 0, { hidden: true, attrs: { width: 900, height: 1200 } }),
    ]);
    // Round15 D3 deliberate change: a translated picture
    // counts total+loaded; churn/hidden-declared do not.
    check('D1 churn/hidden-declared not counted, translated counts',
      churn.total === 1 && churn.loaded === 1);
    const genuine = count([
      img(900, 1200, { src: 'https://cdn.example/a.jpg' }),
      img(800, 100, { src: 'https://cdn.example/b.jpg' }),
      img(900, 1200, { complete: false, src: 'https://cdn.example/c.jpg' }),
      img(0, 0, { attrs: { width: 900, height: 1200 }, complete: false, src: 'https://cdn.example/d.jpg' }),
      ...Array.from({ length: 55 }, (_, i) =>
        img(700, 1000, { src: 'https://cdn.example/tail' + i + '.jpg' })),
    ]);
    check('D1 eligible loaded/total incl slice/declared/>50 tail',
      genuine.total === 59 && genuine.loaded === 57);
  }
  { // D3 needsScroll eligibility gates (wiring)
    const nAt = content.indexOf('    const incompleteNeedsScroll');
    const nSeg = content.slice(nAt, content.indexOf('    let containersScrolled', nAt));
    const img = (o = {}) => ({
      isConnected: true, complete: !!o.complete, dataset: o.dataset || {},
      _skip: o.skip || null, _hidden: !!o.hidden, _placeholder: !!o.placeholder,
      _target: o.target !== false,
    });
    const needs = (imgs) => new Function(
      'allImages', 'invalidateImageCache', 'triggered', 'translatedMarkerStale',
      'imgStyleHidden', 'skipForceLoad', 'placeholderNeedsScroll', 'forceLoadTarget',
      'couldBecomeListedWork',
      nSeg + '; return needsScroll();')(
      () => imgs, () => {}, new Set(), () => false,
      (im) => im._hidden, (im) => im._skip,
      (im) => !!im._placeholder, (im) => im._target ? {} : null,
      (im) => im._could !== false);
    check('D3 hung tiny-attrs does not scroll',
      needs([img({ skip: 'tiny-attrs' })]) === false);
    check('D3 hung style-hidden does not scroll',
      needs([img({ hidden: true })]) === false);
    check('D3 hung translated does not scroll',
      needs([img({ dataset: { ctOriginal: 'https://x/old.jpg' } })]) === false);
    check('D3 displayed-big incomplete placeholder still scrolls',
      needs([img({ skip: 'placeholder', placeholder: true })]) === true);
    check('D3 tiny incomplete placeholder does not scroll',
      needs([img({ skip: 'placeholder', placeholder: false })]) === false);
    check('D3 eligible incomplete real picture still scrolls',
      needs([img({})]) === true);
    check('D3 complete style-hidden target does not scroll',
      needs([img({ complete: true, hidden: true })]) === false);
    check('D3 countPending + containers share eligibility gate',
      content.includes('couldBecomeListedWork(im) &&\n            (!im.complete || !triggered.has(im))') &&
      content.includes('!scrollWorkPic(im)) continue;'));
  }
}

console.log(failures ? failures + ' FAILURES' : 'ALL PASS');
process.exit(failures ? 1 : 0);
