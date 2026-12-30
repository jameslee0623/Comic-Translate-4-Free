// Round-12 HIGH regressions (both trees):
// A1 failed/hung Drive preview main: claim escapes by file id
//    (or the main element's own src, token viewer), never the
//    filmstrip thumbnail; loading waits first; below-floor auto
//    (user minimum) still waits.
// A2 main-proof floor vetoed manual/small main: exact identity
//    + dominance proves below-floor main; thumbnail alone
//    (file-id identity only, or exact but not dominant) misses.
// B1 popup Allow decline rollback lost when the prompt kills
//    the popup: pending-grant marker reconciled vs permission;
//    Settings-typed entries without a marker never pruned.
// B2 incognito quota identity fail-open on tabs.get failure.
// B3 grant-provenance + missing-host storage serialized
//    through the background owner (popup/options via message).
// C1 zombie download cleanup deleted a fresh re-download's
//    chunks/manifest (hash/oversize cleanups too).
// D1 long-page partial-refire cap defeated resume: progress
//    resets the cap, no-progress keeps it.
// D2 grant collector full-query identity vs stable identity.
// Run: node hidden-audit/round12-test.mjs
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

// ---------- A1 functional: extracted fireViewer ----------
{
  const at = content.indexOf('const fireViewer = () => {');
  const end = content.indexOf('\n    fireViewer();', at);
  const seg = content.slice(at, end);
  const mkImg = (w, h, o = {}) => ({
    isConnected: true, complete: o.complete !== false,
    naturalWidth: o.naturalWidth ?? w,
    currentSrc: o.src || '', src: o.src || '',
    getBoundingClientRect: () => ({ width: w, height: h, top: 0, left: 0, bottom: h, right: w }),
  });
  const run = (imgs, href) => {
    const sent = [];
    let now = 1000000;
    const holder = { now };
    const fn2 = new Function(
      'document', 'window', 'getComputedStyle', 'ctMainFloor', 'chrome',
      'location', 'ctLastRunOutcome', 'ctLastRunOutcomeAt', 'Date',
      'lastPic', 'viewerRetryAt', 'viewerFiredAt', 'viewerServed',
      'viewerAttemptSrc', 'viewerAttempts', 'viewerPendingRetry',
      'viewerDedupeRetryAt', 'viewerSeenSrc',
      'viewerMainWaitSrc', 'viewerMainWaitSince',
      seg + '; return fireViewer;');
    const fire = fn2(
      { images: imgs, visibilityState: 'visible' },
      { innerWidth: 1280, innerHeight: 800 },
      () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
      () => 460,
      { runtime: { lastError: null, sendMessage: (m) => sent.push(m) } },
      { href, hostname: 'drive.google.com', pathname: '/viewer/x' },
      null, 0, { now: () => holder.now },
      '', 0, 0, false, '', 0, false, 0, '', '', 0);
    return { fire, sent, advance: (ms) => { holder.now += ms; } };
  };
  const thumb = () => mkImg(200, 150, { src: 'https://drive.google.com/u/0/drive-usercontent/FILEID123456=w200' });
  const idHref = 'https://drive.google.com/viewer/d/FILEID123456/view';
  { // failed main escapes by file id, never thumbnail src
    const main = mkImg(900, 1200, { complete: true, naturalWidth: 0, src: 'https://lh3.googleusercontent.com/rd-d/tokenmain' });
    const { fire, sent } = run([thumb(), main], idHref);
    fire();
    check('A1 failed main claims by file id', sent.length === 1 &&
      decodeURIComponent(sent[0].url).includes('#pic=https://lh3.googleusercontent.com/u/0/d/FILEID123456'));
  }
  { // token viewer, no file id: claims main element's own src
    const main = mkImg(900, 1200, { complete: true, naturalWidth: 0, src: 'https://lh3.googleusercontent.com/rd-d/tokenmain' });
    const { fire, sent } = run([thumb(), main], 'https://drive.google.com/viewer/tokenonly');
    fire();
    check('A1 failed token main claims own src, not thumbnail', sent.length === 1 &&
      decodeURIComponent(sent[0].url).includes('#pic=https://lh3.googleusercontent.com/rd-d/tokenmain'));
  }
  { // loading main waits first (thumbnail cannot claim), hung escapes
    const main = mkImg(900, 1200, { complete: false, naturalWidth: 0, src: 'https://lh3.googleusercontent.com/rd-d/tokenmain' });
    const { fire, sent, advance } = run([thumb(), main], idHref);
    fire(); advance(5000); fire();
    check('A1 loading main waits, thumbnail does not claim', sent.length === 0);
    advance(11000); fire();
    check('A1 hung loading main escapes by file id', sent.length === 1 &&
      decodeURIComponent(sent[0].url).includes('/d/FILEID123456'));
  }
  { // below-floor loaded preview: auto minimum preserved, no claim
    const main = mkImg(400, 300, { src: 'https://lh3.googleusercontent.com/rd-d/smallmain' });
    const { fire, sent, advance } = run([thumb(), main], idHref);
    fire(); advance(60000); fire();
    check('A1 below-floor auto still waits (user minimum)', sent.length === 0);
  }
  { // loaded main-sized preview claims as before
    const main = mkImg(900, 1200, { src: 'https://lh3.googleusercontent.com/rd-d/tokenmain' });
    const { fire, sent } = run([thumb(), main], idHref);
    fire();
    check('A1 loaded main claims', sent.length === 1);
  }
}

// ---------- A2 functional: extracted probe + largest helpers ----------
{
  const grab = (name, next) => {
    const at = content.indexOf('function ' + name);
    return content.slice(at, content.indexOf(next, at));
  };
  const largestSrc = grab('largestDisplayedImageEl', '\n  function largestVisibleImageEl') + '\n' +
    grab('largestVisibleImageEl', '\n  function findMainImage');
  const probeAt = content.indexOf('const probeViewerMain = () => {');
  const probeEnd = content.indexOf('driveMainRequired =', probeAt);
  const probeSrc = content.slice(probeAt, probeEnd);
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
    largestSrc + probeSrc + '; return probeViewerMain();')(
    () => imgs, (im) => im._hidden, { innerWidth: 1280, innerHeight: 800 },
    () => 460, msg, latestRunMainSrc, () => !!fileIdProven,
    (im, src) => !src || im.src === src,
    (a, b) => a === b,
    (a, b) => !!a && !!b && (a === b ||
      (a.includes('FILEID123456') && b.includes('FILEID123456'))),
    (im) => im.src, () => false, (im) => im.src, () => null,
    fileIdProven ? 'FILEID123456' : '');
  const thumbs = () => [0, 1, 2].map(i =>
    mk(160, 120, { src: 'https://drive.google.com/u/0/drive-usercontent/FILEID123456=w200-' + i }));
  const smallMain = () => mk(400, 300, { src: 'https://lh3.googleusercontent.com/rd-d/smallmain' });
  {
    const main = smallMain();
    const r = probe([main, ...thumbs()], { srcUrl: 'https://lh3.googleusercontent.com/u/0/d/FILEID123456' },
      'https://lh3.googleusercontent.com/rd-d/smallmain', true);
    check('A2 small main exact+dominant paints', r.mainElNow === main && r.mainProven);
  }
  {
    const main = mk(400, 300, { src: 'https://lh3.googleusercontent.com/rd-d/smallmain', dataset: { ctUid: 'u1' } });
    const r = probe([main, ...thumbs()], { uid: 'u1', srcUrl: 'https://lh3.googleusercontent.com/rd-d/smallmain' }, '', false);
    check('A2 small main uid exact paints', r.mainElNow === main && r.mainProven);
  }
  {
    const ts = thumbs();
    const r = probe(ts, { srcUrl: 'https://lh3.googleusercontent.com/u/0/d/FILEID123456' },
      'https://lh3.googleusercontent.com/u/0/d/FILEID123456', true);
    check('A2 thumbnail alone file-id identity misses', !r.mainProven);
  }
  {
    const ts = thumbs();
    const r = probe(ts, { srcUrl: 'https://lh3.googleusercontent.com/u/0/d/FILEID123456' },
      ts[0].src, true);
    check('A2 thumbnail exact but not dominant misses', !r.mainProven);
  }
  {
    const main = mk(900, 1200, { src: 'https://lh3.googleusercontent.com/rd-d/bigmain' });
    const r = probe([main, ...thumbs()], { srcUrl: 'https://lh3.googleusercontent.com/u/0/d/FILEID123456' }, '', true);
    check('A2 main-sized file-id proof preserved', r.mainElNow === main && r.mainProven);
  }
  {
    const main = smallMain();
    const hiddenBig = mk(1100, 1400, { hidden: true, src: 'https://x/hidden' });
    const offBig = mk(1100, 1400, { top: 2000, src: 'https://x/off' });
    const r = probe([main, hiddenBig, offBig, ...thumbs()],
      { srcUrl: 'https://lh3.googleusercontent.com/rd-d/smallmain' },
      'https://lh3.googleusercontent.com/rd-d/smallmain', false);
    check('A2 hidden/offscreen excluded below floor', r.mainElNow === main && r.mainProven);
  }
}

// ---------- B1+B3 functional: site-access grant store ----------
{
  const store = {};
  const grantedPatterns = new Set();
  const listeners = [];
  const delay = () => new Promise(r => setTimeout(r, Math.random() * 5));
  globalThis.chrome = {
    storage: { local: {
      get: async (k) => { await delay();
        if (Array.isArray(k)) return Object.fromEntries(k.map(x => [x, store[x]]));
        return { [k]: store[k] }; },
      set: async (obj) => { await delay(); Object.assign(store, obj); },
      remove: async (k) => { await delay(); delete store[k]; },
    } },
    permissions: {
      contains: async ({ origins }) => origins.every(p => grantedPatterns.has(p)),
      getAll: async () => ({ origins: [...grantedPatterns] }),
      remove: async ({ origins }) => { for (const p of origins) grantedPatterns.delete(p); return true; },
    },
    runtime: {
      onMessage: { addListener: (fn) => listeners.push(fn) },
      sendMessage: async (msg) => new Promise((resolve) => {
        let done = false;
        for (const fn of listeners) {
          fn(msg, {}, (r) => { if (!done) { done = true; resolve(r); } });
        }
        setTimeout(() => { if (!done) resolve(undefined); }, 2000);
      }),
    },
  };
  const owner = await import('../src/shared/site-access.js');
  owner.initGrantStoreOwner();
  // Non-owner instance (popup/options side): same module, fresh
  // state, mutations must travel by message to the owner queue.
  const ui = await import('../src/shared/site-access.js?ui=1');

  // Concurrent grants sharing a CDN, cross-context: no owner lost.
  // Round13 B2: A/B are whitelist entries (site: owners); a
  // grant for a non-whitelist host classifies manual/allow-all.
  store.settings = { siteWhitelist: ['a.example', 'b.example'] };
  await Promise.all([
    owner.recordGrantOwners(['*://shared-cdn.example/*'], 'site:a.example'),
    ui.recordGrantOwners(['*://shared-cdn.example/*'], 'site:b.example'),
    ui.recordGrantOwners(['*://a.example/*'], 'site:a.example'),
  ]);
  const owners = await owner.readGrantOwners();
  check('B3 concurrent shared-CDN grants keep both owners',
    (owners['*://shared-cdn.example/*'] || []).includes('site:a.example') &&
    (owners['*://shared-cdn.example/*'] || []).includes('site:b.example'));

  // Revoke A keeps shared pattern (B remains), revoke B removes it.
  grantedPatterns.add('*://shared-cdn.example/*');
  grantedPatterns.add('*://a.example/*');
  store.settings = { siteWhitelist: ['b.example'] };
  await ui.revokeRemovedOrigins(['a.example'], ['b.example'], {});
  check('B3 revoke A keeps shared CDN for B, removes A page grant',
    grantedPatterns.has('*://shared-cdn.example/*') && !grantedPatterns.has('*://a.example/*'));
  store.settings = { siteWhitelist: [] };
  await ui.revokeRemovedOrigins(['b.example'], [], {});
  check('B3 revoke B removes shared CDN', !grantedPatterns.has('*://shared-cdn.example/*'));

  // Missing-host record/clear race: serialized order wins.
  await Promise.all([
    owner.recordMissingHosts('a.example', ['https://cdn1.example']),
    ui.recordMissingHosts('a.example', ['https://cdn2.example']),
  ]);
  let missing = owner.missingHostsForSite(store[owner.MISSING_HOSTS_KEY], 'a.example');
  check('B3 concurrent missing-host records both land',
    missing.some(h => h.includes('cdn1')) && missing.some(h => h.includes('cdn2')));
  await Promise.all([
    ui.clearMissingHostsForSite('a.example', ['cdn1.example']),
    owner.recordMissingHosts('a.example', ['https://cdn3.example']),
  ]);
  missing = owner.missingHostsForSite(store[owner.MISSING_HOSTS_KEY], 'a.example');
  check('B3 clear+record race keeps recorded, drops cleared',
    !missing.some(h => h.includes('cdn1')) &&
    missing.some(h => h.includes('cdn2')) && missing.some(h => h.includes('cdn3')));

  // B1 decline: marker + optimistic entry, no permission.
  store.settings = { siteWhitelist: ['declined.example', 'typed.example'] };
  owner.writePendingSiteGrant('declined.example', ['*://declined.example/*'], []);
  await new Promise(r => setTimeout(r, 20));
  let settled = await ui.reconcilePendingSiteGrant(0);
  check('B1 decline rolls back only the marker host',
    settled.action === 'rolled-back' &&
    JSON.stringify(store.settings.siteWhitelist) === JSON.stringify(['typed.example']) &&
    !store[owner.PENDING_SITE_GRANT_KEY]);
  // Settings-typed entry with no marker is never pruned.
  settled = await ui.reconcilePendingSiteGrant(0);
  check('B1 typed entry without grant/marker untouched',
    settled.action === 'none' &&
    JSON.stringify(store.settings.siteWhitelist) === JSON.stringify(['typed.example']));

  // B1 grant landed, popup died: keep + provenance recorded.
  store.settings = { siteWhitelist: ['granted.example'] };
  grantedPatterns.add('https://granted.example/*'); // Firefox scheme shape
  grantedPatterns.add('*://cdn.example/*');
  owner.writePendingSiteGrant('granted.example',
    ['*://granted.example/*', '*://cdn.example/*'], ['cdn.example']);
  await new Promise(r => setTimeout(r, 20));
  settled = await ui.reconcilePendingSiteGrant(0);
  const owners2 = await owner.readGrantOwners();
  check('B1 granted marker keeps site, records provenance',
    settled.action === 'granted' &&
    JSON.stringify(store.settings.siteWhitelist) === JSON.stringify(['granted.example']) &&
    (owners2['*://cdn.example/*'] || []).includes('site:granted.example'));

  // Fresh marker + age guard: prompt may still be open.
  store.settings = { siteWhitelist: ['pending.example'] };
  owner.writePendingSiteGrant('pending.example', ['*://pending.example/*'], []);
  await new Promise(r => setTimeout(r, 20));
  settled = await owner.reconcilePendingSiteGrant(120000);
  check('B1 fresh marker not reconciled under age guard',
    settled.action === 'pending' &&
    JSON.stringify(store.settings.siteWhitelist) === JSON.stringify(['pending.example']));

  check('B1 popup writes marker + reconciles on open',
    popup.includes("writePendingSiteGrant(host, unique, requestedHosts, markerKind)") &&
    popup.includes("requestSiteAccessNow(host, 'popup-allow')") &&
    popup.includes('reconcilePendingSiteGrant(Date.now() - popupOpenedAt + 1)') &&
    popup.includes('clearPendingSiteGrant(host, markerToken)'));
  check('B3 SW is owner, pill/manual provenance awaited',
    sw.includes('initGrantStoreOwner()') &&
    sw.includes("if (msg && msg.type === 'ct/grant-store') return false;") &&
    sw.includes('await recordGrantOwners(grantOrigins') &&
    sw.includes('if (promptSettled) await provenanceP;'));
  check('B3 popup/options revoke via serialized op, no direct missing rewrite',
    popup.includes('revokeRemovedOrigins(removed, remaining') &&
    options.includes('revokeRemovedOrigins([h], allowedSites') &&
    !popup.includes('clearMissingHosts(got[MISSING_HOSTS_KEY]'));
}

// ---------- B2 incognito fail-closed ----------
{
  const at = sw.indexOf('async function isIncognitoTab');
  const seg = sw.slice(at, sw.indexOf('\n}', at) + 2);
  const probe = (tab) => new Function('chrome', seg + '; return isIncognitoTab(1);')(
    { tabs: { get: async () => { if (tab === null) throw new Error('no tab'); return tab; } } });
  check('B2 uninspectable tab is incognito (fail closed)', await probe(null) === true);
  check('B2 normal tab is not incognito', await probe({ incognito: false }) === false);
  check('B2 incognito tab is incognito', await probe({ incognito: true }) === true);
  check('B2 runIncognito derives fail-closed, no false default',
    sw.includes('let runIncognito = true;') &&
    sw.includes('runIncognito = t0 ? !!t0.incognito : await isIncognitoTab(tabId);') &&
    !sw.includes('let runIncognito = false'));
}

// ---------- C1 zombie cleanup ownership ----------
{
  const fnAt = modelSpecs.indexOf('export async function downloadFileToIdb');
  const fn = modelSpecs.slice(fnAt);
  check('C1 only deleteOwnRecords prefix-deletes in download',
    (fn.match(/deleteChunksByPrefix\(db, fileId\)/g) || []).length === 0 &&
    fn.includes('const deleteOwnRecords = async () =>') &&
    fn.includes('idbConditionalFile(db, fileId'));
  check('C1 hash/oversize cleanups guard fresh manifest',
    (fn.match(/if \(await foreignFreshManifest\(\)\) return spec\.bytes;/g) || []).length >= 4);
  check('C1 manifest carries attempt token',
    fn.includes('attempt: attemptToken'));
  const segAt = fn.indexOf('const isForeignFresh');
  const seg = fn.slice(segAt, fn.indexOf('const assertNotDeleted', segAt));
  const run = async (records) => {
    const deleted = [];
    const api = new Function(
      'idbGet', 'db', 'fileId', 'spec', 'attemptToken', 'attemptStartedAt',
      'attemptKey', 'deleteChunksByPrefix', 'idbDel', 'attemptStart0',
      'manifestOrderingOf', 'idbConditionalFile', 'deleteStampAtStart',
      seg + '; return { deleteOwnRecords, foreignFreshManifest };')(
      async (_db, k) => records[k] || null, {}, 'f1', { bytes: 100 },
      'mine', 1000, 'ct-download~f1',
      async () => deleted.push('chunks'), async () => deleted.push('manifest'),
      1000,
      (rec) => rec ? (Number(rec.attemptAt) || Number(rec.downloadedAt) || 0) : 0,
      async (_db, fid, decide) => {
        const plan = decide({ attempt: records['ct-download~f1'] || null,
          manifest: records[fid] || null, tombstone: null,
          keys: Object.keys(records) }) || {};
        for (const k of plan.deletes || []) deleted.push(k);
        return plan.result;
      }, 0);
    const did = await api.deleteOwnRecords();
    return { did, deleted, fresh: !!(await api.foreignFreshManifest()) };
  };
  let r = await run({ f1: { bytes: 100, chunks: 2, downloadedAt: 2000, attempt: 'fresh' } });
  check('C1 zombie cleanup skips fresh completed manifest', !r.did && r.deleted.length === 0 && r.fresh);
  r = await run({ 'ct-download~f1': { at: 2000, token: 'fresh' } });
  check('C1 zombie cleanup skips in-progress fresh attempt', !r.did && r.deleted.length === 0);
  r = await run({ 'ct-download~f1': { at: 1000, token: 'mine' } });
  check('C1 own cleanup still deletes (delete sticks)', r.did && r.deleted.includes('f1'));
  r = await run({ f1: { bytes: 100, chunks: 2, downloadedAt: 2000, attempt: 'mine' },
    'ct-download~f1': { at: 1000, token: 'mine' } });
  check('C1 own manifest not mistaken for fresh foreign', r.did && !r.fresh);
}

// ---------- D1 progress-aware refire cap ----------
{
  const at = content.indexOf('let ctPartialProgressMark = null;');
  const end = content.indexOf('let ctLatestRunActive', at);
  const seg = content.slice(at, end);
  const api = new Function(
    'ctPartialForceLoadPending', 'ctPartialRefireCount', 'forceLoadResume', 'location',
    seg + `; return { notePartialProgress,
      get count() { return ctPartialRefireCount; },
      set count(v) { ctPartialRefireCount = v; },
      get pending() { return ctPartialForceLoadPending; },
      setResume(v) { forceLoadResume = v; } };`)(
    false, 0, null, { href: 'https://x.example/long' });
  api.setResume({ href: 'https://x.example/long', windowY: 1000, windowDone: false, containers: [] });
  api.notePartialProgress({ partial: true, loaded: 10, total: 100 });
  api.count = 3;
  api.notePartialProgress({ partial: true, loaded: 10, total: 100 });
  check('D1 no-progress partial keeps cap count', api.count === 3 && api.pending);
  api.notePartialProgress({ partial: true, loaded: 25, total: 100 });
  check('D1 new pictures loaded resets cap', api.count === 0);
  api.count = 3;
  api.setResume({ href: 'https://x.example/long', windowY: 5000, windowDone: false, containers: [] });
  api.notePartialProgress({ partial: true, loaded: 25, total: 100 });
  check('D1 resume offset advanced resets cap', api.count === 0);
  api.count = 3;
  api.notePartialProgress({ partial: false, loaded: 100, total: 100 });
  check('D1 completed force-load clears pending+cap', api.count === 0 && !api.pending);
}

// ---------- D2 collector stable identity ----------
{
  for (const [name, src] of [['content', content], ['popup', popup]]) {
    const at = src.indexOf('const picIdentity = (raw, allowPlaceholder) => {');
    const seg = src.slice(at, src.indexOf('\n', src.indexOf('};', at)) + 1);
    const picIdentity = new Function('isPlaceholderHostUrl', 'location',
      seg + '; return picIdentity;')(() => false, { href: 'https://site.example/page' });
    check(`D2 ${name} size variant same identity`,
      picIdentity('https://cdn.example/p.jpg?w=800') === picIdentity('https://cdn.example/p.jpg?w=1600'));
    check(`D2 ${name} rotated signed URL same identity`,
      picIdentity('https://cdn.example/p.jpg?expires=1&signature=aaa') ===
      picIdentity('https://cdn.example/p.jpg?expires=2&signature=bbb'));
    check(`D2 ${name} nhentai i1/i2 same identity`,
      picIdentity('https://i1.nhentai.net/g/1/1.jpg') === picIdentity('https://i2.nhentai.net/g/1/1.jpg'));
    check(`D2 ${name} Drive thumbnail/main shapes same identity`,
      picIdentity('https://drive.google.com/u/0/drive-usercontent/FILEID123456=w200') ===
      picIdentity('https://lh3.googleusercontent.com/u/0/d/FILEID123456=w1920'));
    check(`D2 ${name} distinct pictures stay distinct`,
      picIdentity('https://cdn.example/p.jpg?page=1') !== picIdentity('https://cdn.example/p.jpg?page=2') &&
      picIdentity('https://cdn.example/a.jpg') !== picIdentity('https://cdn.example/b.jpg'));
  }
}

console.log(failures ? failures + ' FAILURES' : 'ALL PASS');
process.exit(failures ? 1 : 0);
