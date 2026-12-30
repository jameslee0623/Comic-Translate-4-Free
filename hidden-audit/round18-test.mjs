// Round-18 HIGH regressions (both trees):
// A1 stale candidate binds when main proof absent/fails.
// A2 branch proven-open null frame -> grid. A3 branch
//    bind visibility. B1 background gate/pill unmarked.
// B2 immortal tombstone revokes later re-grant. B3
//    snapshot not ordered before prompt. B4 allow-all
//    remove-while-prompt. B5 scheme-blind snapshot.
// C1 branch waitForModels stale snapshot clears opt-out.
// C2 branch aftermath want-gen capture. C3 options
//    cross-lifetime zombie progress. C4 deferred null
//    options stuck. D1 small data placeholder counts real.
// Run: node hidden-audit/round18-test.mjs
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
const welcome = read('../src/ui/welcome.js');
const siteAccess = read('../src/shared/site-access.js');
const isMain = sw.includes('discoverDriveViewerFrame');

// ---------- A ----------
check('A1 no stale candidate bind either tree',
  !sw.includes('expectedDriveId = manualCandidateId') &&
  !sw.includes('wantPicId = manualCandidateId') &&
  sw.includes('Round18 A1'));
if (isMain) {
  check('A1 main proven-open no-proof stays preview, id empty',
    sw.includes("drivePreviewRun = true;\n      expectedDriveId = '';"));
} else {
  check('A2 branch proven-open null frame stays preview',
    sw.includes('Round18 A2') &&
    sw.includes('manualDriveProof && manualPreviewOpen && !drivePreviewRun'));
  check('A3 branch bind visibility + content sends it',
    sw.includes('r.viewerVisible !== false &&\n          r.viewerMainSrc') &&
    content.includes('viewerVisible: window.top === window.self'));
}

// ---------- B static ----------
check('B1 gate+pill marked, guarded record, revoke/no-run',
  (sw.match(/writePendingSiteGrant\(pageHost/g) || []).length >= 2 &&
  sw.includes('gateSiteRemoved') &&
  sw.includes("{ host: pageHost, intentAt: gateMarkerAt }") &&
  sw.includes("{ host: pageHost, intentAt: markerAt }") &&
  (sw.match(/revokeGrantedAfterRemove\(pageHost/g) || []).length >= 3);
// Round19 B1 superseded the await-before-prompt half:
// request fires sync in the click/message turn, marker
// initiated sync before it, resolver queue-settles.
check('B3 marker initiated before prompt, resolver queue-settles',
  sw.includes('await awaitPendingSiteGrantWrite(gateMarkerToken)') &&
  sw.includes('await awaitPendingSiteGrantWrite(markerToken)') &&
  popup.includes('await awaitPendingSiteGrantWrite(markerToken)') &&
  options.includes('await awaitPendingSiteGrantWrite(markerToken)') &&
  siteAccess.includes('export async function awaitPendingSiteGrantWrite') &&
  popup.includes('requestP = chrome.permissions.request'));
check('B4 allow-all intent guard options+welcome, off wins',
  options.includes('writeAllowAllIntent(on)') &&
  options.includes('allowAllOffWins(intentToken)') &&
  welcome.includes('writeAllowAllIntent(true)') &&
  welcome.includes('allowAllOffWins(intentToken)') &&
  siteAccess.includes('export async function allowAllOffWins'));

// ---------- B functional ----------
{
  const store = {
    settings: { siteWhitelist: ['example.com'] },
    'ct-grant-owners': {},
  };
  const granted = new Set(['https://cdn.example/*']);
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
  // B5+B3: snapshot scheme-exact, landed on await.
  const origins = ['*://example.com/*', '*://cdn.example/*'];
  const token = sa.writePendingSiteGrant(
    'example.com', origins, [], 'grant');
  await sa.awaitPendingSiteGrantWrite(token);
  const marker = (store[sa.PENDING_SITE_GRANT_KEY] || [])
    .find(m => m.token === token);
  check('B5 snapshot held https leg only, not requested *',
    !!marker &&
    marker.preGrantedOrigins.includes('https://cdn.example/*') &&
    !marker.preGrantedOrigins.includes('*://cdn.example/*'));
  const intentAt = marker.at;
  await sa.removeSiteGrant(['example.com']);
  // Allow lands: new http leg + page origin granted.
  granted.add('*://example.com/*');
  granted.add('http://cdn.example/*');
  const revoked = await sa.revokeGrantedAfterRemove(
    'example.com', origins, intentAt, token);
  check('B5 revoke new http leg, keep pre-held https leg',
    revoked.includes('http://cdn.example/*') &&
    revoked.includes('*://example.com/*') &&
    granted.has('https://cdn.example/*') &&
    !granted.has('http://cdn.example/*'));
  // B2 expiry: tombstone past its lease revokes nothing.
  const now = Date.now();
  store[sa.PENDING_SITE_GRANT_KEY] = [{
    token: 'removed:gone.example:' + (now - 1000),
    host: 'gone.example', origins: ['*://gone.example/*'],
    requestedHosts: [], at: now - 1000, kind: 'grant',
    state: 'removed', leaseUntil: now - 1,
  }];
  granted.add('*://gone.example/*');
  await sa.reconcilePendingSiteGrant(0);
  check('B2 expired tombstone does not revoke later grant',
    granted.has('*://gone.example/*') &&
    (await sa.revokeGrantedAfterRemove(
      'gone.example', ['*://gone.example/*'], now - 2000, '')).length === 0 &&
    granted.has('*://gone.example/*'));
  // B2 later granted proof protects inside the window.
  store[sa.PENDING_SITE_GRANT_KEY] = [
    { token: 'removed:later.example:' + now, host: 'later.example',
      origins: ['*://later.example/*'], requestedHosts: [],
      at: now, kind: 'grant', state: 'removed',
      leaseUntil: now + 600000 },
    { token: 'proof1', host: 'later.example',
      origins: ['*://later.example/*'], requestedHosts: [],
      at: now + 10, kind: 'options-add', state: 'declined-typed',
      outcome: 'granted', proofAt: now + 10,
      leaseUntil: now + 600000 },
  ];
  granted.add('*://later.example/*');
  check('B2 later legit re-grant proof protected',
    (await sa.revokeGrantedAfterRemove(
      'later.example', ['*://later.example/*'], now - 1, '')).length === 0 &&
    granted.has('*://later.example/*'));
  // B4 allow-all generation guard.
  const onToken = sa.writeAllowAllIntent(true);
  await sa.awaitAllowAllIntentWrite(onToken);
  check('B4 on intent alone: off does not win',
    await sa.allowAllOffWins(onToken) === false);
  const offToken = sa.writeAllowAllIntent(false);
  await sa.awaitAllowAllIntentWrite(offToken);
  check('B4 newer off wins over open on prompt',
    await sa.allowAllOffWins(onToken) === true &&
    await sa.allowAllOffWins(offToken) === false);
  const on2 = sa.writeAllowAllIntent(true);
  await sa.awaitAllowAllIntentWrite(on2);
  check('B4 re-on after off: off no longer wins',
    await sa.allowAllOffWins(on2) === false);
}

// ---------- C ----------
if (!isMain) {
  check('C1 branch fresh ko recheck before both clears',
    (sw.match(/Round18 C1/g) || []).length >= 2 &&
    (sw.match(/fresh\.sourceLang !== 'ko'/g) || []).length >= 2);
  check('C2 branch aftermath capture before settings, both calls',
    sw.includes('const wantGenAtAftermath = captureModelWantGens();') &&
    sw.indexOf('wantGenAtAftermath = captureModelWantGens()') <
      sw.indexOf('const settingsNow = await getSettings()',
        sw.indexOf('wantGenAtAftermath')) &&
    (sw.match(/wantGenAtAftermath\)\.catch/g) || []).length >= 2);
}
check('C3 options older-lifetime/seq zombie ignored',
  options.includes('msgLife < knownLife') &&
  options.includes('msgSeq < knownSeq'));
check('C4 deferred null announces notStarted, options accepts',
  sw.includes('notStarted: true') &&
  options.includes('msg.notStarted') &&
  options.includes('dlInFlight.delete(msg.fileId)'));

// ---------- D functional ----------
{
  const a = content.indexOf('    const largeDataReal');
  const seg = content.slice(a,
    content.indexOf('    const incompleteNeedsScroll', a));
  const mk = () => new Function(
    'skipForceLoad', 'imgStyleHidden', 'couldBecomeListedWork',
    'dataStamp', 'translatedMarkerStale', 'ctMainFloor',
    'isPlaceholderUrl',
    seg + '; return placeholderNeedsScroll;')(
    () => 'placeholder', () => false, () => true,
    (s) => 'stamp:' + s.length, () => false, () => 460,
    (u) => /^data:/i.test(u) || /placeholder/.test(u));
  const img = (src, nw, nh, box) => ({
    isConnected: true, complete: true,
    naturalWidth: nw, naturalHeight: nh,
    src, currentSrc: src, dataset: {},
    getBoundingClientRect: () => ({ width: box, height: box * 1.33 }),
  });
  const small = 'data:image/png;base64,AAAA';
  const large = 'data:image/png;base64,' + 'A'.repeat(5000);
  check('D1 small data placeholder stretched still needs scroll',
    mk()(img(small, 900, 1200, 900)) === true);
  check('D1 large data real still no scroll',
    mk()(img(large, 900, 1200, 900)) === false);
  check('D1 length gate in largeDataReal',
    content.includes('live.length <= 4096'));
}

console.log(failures ? failures + ' FAILURES' : 'ALL PASS');
process.exit(failures ? 1 : 0);
