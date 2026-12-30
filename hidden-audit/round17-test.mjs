// Round-17 HIGH regressions (both trees):
// A flip small preview manual serves previous/grid.
// B remove while prompt open then Allow orphan permission.
// C1 branch wantTombstoneAt wire. C2 branch stale
//    korean-selected opt-out clear. C3 delete-gen want
//    origin threaded into downloadAll. C4 deferred
//    trigger attemptId false done.
// D1 bottom-stable waits skip viewports. D2 large data
//    canvas placeholder forever. D3 poll cap unacked
//    partial stranded.
// Run: node hidden-audit/round17-test.mjs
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
const popup = read('../src/ui/popup.js');
const options = read('../src/ui/options.js');
const siteAccess = read('../src/shared/site-access.js');
const isMain = sw.includes('discoverDriveViewerFrame');

// ---------- A ----------
check('A manual proof does not bind stale candidate',
  sw.includes('manualDriveProof') &&
  sw.includes('manualCandidateId') &&
  sw.includes('differs') &&
  sw.includes('lastDriveFileId.delete(tabId)') &&
  sw.includes('viewerMainSmall'));
if (isMain) {
  check('A main discover expects no stale id, binds main',
    sw.includes("manualDriveProof ? '' : (expectedDriveId || claimPic)") &&
    sw.includes('expectedDriveId = mainId;') &&
    sw.includes('found !== viewerFrame'));
} else {
  check('A branch discover/inventory binds proven main',
    sw.includes('wantPicId = mainId;') &&
    sw.includes('manualPreviewOpen && r &&') &&
    sw.includes('if (manualDriveProof && !drivePreviewRun) r = null;'));
}

// ---------- B functional ----------
{
  const store = {
    settings: { siteWhitelist: ['example.com', 'other.com'] },
    'ct-grant-owners': {
      '*://cdn.example/*': ['site:other.com'],
      '*://shared.example/*': ['manual:elsewhere.example'],
    },
  };
  const granted = new Set(['*://cdn.example/*']);
  globalThis.chrome = {
    runtime: { id: 'testid',
      getURL: (p) => 'chrome-extension://testid/' + p,
      getManifest: () => ({ host_permissions: [] }),
      onMessage: { addListener: () => {} },
      sendMessage: async () => undefined },
    storage: { local: {
      get: async (k) => {
        if (Array.isArray(k)) {
          const o = {}; for (const key of k) o[key] = store[key];
          return o;
        }
        return { [k]: store[k] };
      },
      set: async (o) => Object.assign(store, o),
      remove: async (k) => { delete store[k]; } } },
    permissions: {
      contains: async ({ origins }) =>
        origins.some(o => granted.has(o)),
      getAll: async () => ({ origins: [...granted] }),
      remove: async ({ origins }) => {
        for (const o of origins) granted.delete(o);
        return true;
      },
      onAdded: { addListener: () => {} } },
  };
  const sa = await import('../src/shared/site-access.js');
  const origins = ['*://example.com/*', '*://*.example.com/*',
    '*://cdn.example/*', '*://img.example.net/*',
    '*://shared.example/*'];
  const token = sa.writePendingSiteGrant(
    'example.com', origins, [], 'popup-allow');
  // Let the queued write-pending snapshot land.
  for (let i = 0; i < 50; i++) {
    await new Promise(r => setTimeout(r, 10));
    const ms = store[sa.PENDING_SITE_GRANT_KEY] || [];
    if (ms.some(m => m.token === token && m.preGrantedOrigins)) break;
  }
  const marker = (store[sa.PENDING_SITE_GRANT_KEY] || [])
    .find(m => m.token === token);
  check('B pre-granted snapshot at intent start',
    !!marker && marker.preGrantedOrigins.includes('*://cdn.example/*') &&
    !marker.preGrantedOrigins.includes('*://example.com/*'));
  const intentAt = marker.at;
  await sa.removeSiteGrant(['example.com']);
  const tomb = (store[sa.PENDING_SITE_GRANT_KEY] || [])
    .find(m => m.state === 'removed');
  check('B tombstone carries origins + pre-granted',
    !!tomb && tomb.origins.includes('*://img.example.net/*') &&
    tomb.preGrantedOrigins.includes('*://cdn.example/*'));
  // Allow lands after the remove.
  for (const o of origins) granted.add(o);
  granted.add('*://shared.example/*');
  const revoked = await sa.revokeGrantedAfterRemove(
    'example.com', origins, intentAt, token);
  check('B newly granted revoked, pre-held/shared kept',
    revoked.includes('*://example.com/*') &&
    revoked.includes('*://*.example.com/*') &&
    revoked.includes('*://img.example.net/*') &&
    granted.has('*://cdn.example/*') &&
    granted.has('*://shared.example/*') &&
    !granted.has('*://example.com/*'));
  check('B record-owners tombstone-checked in queue',
    await sa.recordGrantOwners(['*://example.com/*'],
      'site:example.com', { host: 'example.com', intentAt }) === false);
  // Newer pending intent keeps its grant.
  granted.add('*://example.com/*');
  store[sa.PENDING_SITE_GRANT_KEY] = [
    ...(store[sa.PENDING_SITE_GRANT_KEY] || []),
    { token: 'newer', host: 'example.com',
      origins: ['*://example.com/*'], requestedHosts: [],
      at: tomb.at + 1000, kind: 'options-add',
      leaseUntil: Date.now() + 600000 },
  ];
  check('B newer pending intent grant kept',
    (await sa.revokeGrantedAfterRemove(
      'example.com', origins, intentAt, token)).length === 0 &&
    granted.has('*://example.com/*'));
  // Reconcile revokes tombstone-carried orphan (dead popup).
  store[sa.PENDING_SITE_GRANT_KEY] = [{
    token: 'removed:gone.example:5000', host: 'gone.example',
    origins: ['*://gone.example/*'], requestedHosts: [],
    at: 5000, kind: 'grant', state: 'removed',
    leaseUntil: Date.now() + 600000,
  }];
  store.settings = { siteWhitelist: ['other.com'] };
  granted.add('*://gone.example/*');
  await sa.reconcilePendingSiteGrant(0);
  check('B reconcile revokes tombstone orphan',
    !granted.has('*://gone.example/*'));
  check('B popup+options revoke on Allow-after-remove',
    popup.includes('revokeGrantedAfterRemove(') &&
    options.includes('revokeGrantedAfterRemove(') &&
    siteAccess.includes("'revoke-granted-removed'"));
}

// ---------- C1/C2 branch, C3/C4 both ----------
if (!isMain) {
  check('C1 branch wantTombstoneAt trigger->host',
    sw.includes('modelFileDeleteTombstoneAt') &&
    sw.includes('wantTombstoneAt, deleteGen: deleteGenAtTrigger') &&
    offscreen.includes('{ fileId, attemptId, wantTombstoneAt }') &&
    offscreen.includes('{ wantTombstoneAt }'));
  check('C2 branch stale korean-selected fresh check',
    sw.includes('koreanSelectedFresh') &&
    sw.includes("fresh.sourceLang === 'auto'") &&
    !sw.includes("const hayaiManual = source === 'korean-selected'"));
} else {
  check('C1 main wantTombstoneAt already wired',
    sw.includes('wantTombstoneAt, deleteGen: deleteGenAtTrigger') &&
    offscreen.includes('{ wantTombstoneAt }'));
}
check('C3 want origin threaded install+wait into downloadAll',
  sw.includes('function captureModelWantGens()') &&
  sw.includes('wantGenOrigin instanceof Map') &&
  sw.includes('wantGenAtInstall') &&
  sw.includes('wantGenAtWait') &&
  /downloadAllMissingModels\('install'[^)]*wantGenAtInstall\)/.test(sw) &&
  /downloadAllMissingModels\('run'[^)]*(wantGenAtWait|wantGenForDownloadAll)\)/.test(sw));
{
  // C4 deferred segment functional.
  const a = sw.indexOf('  if (modelDownloadInflightRestore) {',
    sw.indexOf('function triggerModelDownload'));
  const seg = sw.slice(a, sw.indexOf('  // Round15 C4:', a) > 0
    ? sw.indexOf('  // Round15 C4:', a)
    : sw.indexOf('  if (modelDownloadInflight.has(fileId))', a));
  const mk = (inner) => new Function(
    'modelDownloadInflightRestore', 'triggerModelDownload',
    'fileId', 'wantDeleteGen', 'modelDownloadInflight',
    'modelDownloadAttemptLive', 'chrome', 'MSG',
    'modelDownloadLifetimeId', 'modelDownloadAttemptSeq',
    'queueHayaiManualRestart', 'modelDeleteGenFor',
    'modelDeleteInProgress', 'modelGroupForFile',
    'queueKind', 'modelDownloadLiveAttempts',
    seg + '\n return null;')(
    Promise.resolve(), () => inner, 'detector', 0,
    new Map(), () => false,
    { runtime: { sendMessage: async () => {} } },
    { MODEL_PROGRESS: 'ct/model-progress' },
    'life', 0, () => {}, () => 0, new Map(), () => '',
    'required', new Map());
  const innerP = Promise.resolve({ ok: true });
  innerP.attemptId = 'life-7';
  const deferred = mk(innerP);
  const settled = await deferred;
  check('C4 deferred carries inner attemptId',
    deferred.attemptId === 'life-7' && settled.ok === true);
  const deferredNull = mk(null);
  check('C4 deferred null inner resolves null, no attempt',
    await deferredNull === null && !deferredNull.attemptId);
  check('C4 no done on null + options attempt check',
    sw.includes('if (started === null) return;') &&
    options.includes('dlAttemptByFile') &&
    options.includes('if (!msg.attemptId) return;'));
}

// ---------- D1 ----------
check('D1 position separate from step count',
  content.includes('let curY = resumeWindowY;') &&
  content.includes('let boxCurY = boxResumeY;') &&
  !content.includes('resumeWindowY + steps * vh') &&
  !content.includes('boxResumeY + boxSteps * boxVh'));

// ---------- D2 functional ----------
{
  const a = content.indexOf('    const largeDataReal');
  const seg = content.slice(a,
    content.indexOf('    const incompleteNeedsScroll', a));
  const mk = (im) => new Function(
    'skipForceLoad', 'imgStyleHidden', 'couldBecomeListedWork',
    'dataStamp', 'translatedMarkerStale', 'ctMainFloor',
    'isPlaceholderUrl',
    seg + '; return placeholderNeedsScroll;')(
    () => 'placeholder', () => false, () => true,
    (s) => 'stamp:' + s.length, () => false, () => 460,
    (u) => /^data:/i.test(u) || /placeholder/.test(u));
  // Round18 D1: real data picture payload > 4096 chars.
  const dataSrc = 'data:image/png;base64,' + 'A'.repeat(5000);
  const img = (nw, nh, box, stamped) => ({
    isConnected: true, complete: true,
    naturalWidth: nw, naturalHeight: nh,
    src: dataSrc,
    currentSrc: dataSrc,
    dataset: stamped
      ? { ctRendered: 'stamp:' + dataSrc.length }
      : {},
    getBoundingClientRect: () => ({ width: box, height: box * 1.33 }),
  });
  check('D2 large unstamped data is real, no scroll',
    mk()(img(900, 1200, 900, false)) === false);
  check('D2 blur-up LQIP data still needs scroll',
    mk()(img(90, 120, 900, false)) === true);
  check('D2 progress counts large data loaded',
    content.includes("(/^data:/i.test(live) && largeDataReal(im))"));
}

// ---------- D3 ----------
check('D3 no hard cap visible unacked partial + terminal refire',
  content.includes('ctPartialForceLoadPending && !autoStartAcked &&') &&
  content.includes("document.visibilityState === 'visible'") &&
  !content.includes(
    'if (!ctPartialForceLoadPending || ctContextDead || !autoStartAcked)'));

console.log(failures ? failures + ' FAILURES' : 'ALL PASS');
process.exit(failures ? 1 : 0);
