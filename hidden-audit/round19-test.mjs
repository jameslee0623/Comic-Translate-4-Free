// Round-19 HIGH regressions (both trees):
// B1 await before permissions.request broke Firefox/pill
//    gesture: request sync in click/message turn, marker/
//    intent initiated sync before, resolver queue-settles,
//    snapshot click-time/cached not awaited.
// B2 tombstone lease expiry orphaned late Allow: expiry
//    does not apply to proven just-answered; later
//    protection carries over the bypass.
// B3 snapshot contamination union: snapshot only
//    pre-intent, per-intent, timestamped; another
//    intent's snapshot never shields this revoke.
// B4 popup remove-readd-old Allow deleted legit entry:
//    later proof cancels the delete.
// A1 stale hidden viewer no rediscovery: forget +
//    discover + re-inventory same run, both trees.
// C1 branch opt-out clear race fresh read: gen captured
//    before read, rechecked sync before clear at all
//    sites, want-gen passed to downloadAll.
// C2 both options first-seen zombie: row bound to real
//    started attempt identity; notStarted names settle.
// C3 branch deferred null + mark + watchdog-excluded
//    lost: queue restart, notStarted with no live attempt.
// D1 both picture data currentSrc hides real img src:
//    realSrc returns im.src, stamped render guarded.
// Run: node hidden-audit/round19-test.mjs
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

// ---------- B1 static: sync request, resolver settles ----------
check('B1 popup request sync in click turn',
  popup.includes('requestP = chrome.permissions.request({ origins: unique })') &&
  !popup.includes('await awaitPendingSiteGrantWrite(markerToken);\n      if (await siteRemovedAfterIntent'));
check('B1 options add + allow-all request sync',
  options.includes('try { requestP = chrome.permissions.request({ origins }); }') &&
  options.includes("? chrome.permissions.request({ origins: ['<all_urls>'] })") &&
  !options.includes('await awaitAllowAllIntentWrite'));
check('B1 welcome allow-all request sync',
  welcome.includes("requestP = chrome.permissions.request({ origins: ['<all_urls>'] })") &&
  !welcome.includes('await awaitAllowAllIntentWrite'));
check('B1 pill request sync in message turn',
  sw.includes('requestP = chrome.permissions.request({ origins: grantOrigins })'));
check('B1 gate prompt fires with no await after marker',
  sw.includes("const promptP = promptForHostPermissions([...allOrigins]);") &&
  !sw.includes('await awaitPendingSiteGrantWrite(gateMarkerToken);\n        if (await siteRemovedAfterIntent'));
check('B1 resolver queue-settles + click-time cached snapshot',
  popup.includes('await awaitPendingSiteGrantWrite(markerToken)') &&
  options.includes('await awaitPendingSiteGrantWrite(markerToken)') &&
  siteAccess.includes('grantedOriginsCache') &&
  siteAccess.includes('marker.snapshotAt = grantedOriginsCacheAt || now'));

// ---------- B functional ----------
{
  const store = {
    settings: { siteWhitelist: ['example.com'] },
    'ct-grant-owners': {},
  };
  const granted = new Set(['https://pre.example/*']);
  let onAddedCb = null;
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
      onAdded: { addListener: (cb) => { onAddedCb = cb; } },
      onRemoved: { addListener: () => {} } },
  };
  const sa = await import('../src/shared/site-access.js');
  // Let the click-time cache refresh land.
  await new Promise(r => setTimeout(r, 10));

  // B3 contamination: A snapshot pre=[] for cdn, A grants
  // cdn, B snapshot pre=[https cdn]. Remove, revoke for A:
  // B's snapshot must not shield A's newly granted cdn.
  const origins = ['*://example.com/*', '*://cdn.example/*'];
  const tokA = sa.writePendingSiteGrant('example.com', origins, [], 'grant');
  await sa.awaitPendingSiteGrantWrite(tokA);
  let markers = store[sa.PENDING_SITE_GRANT_KEY] || [];
  const mA = markers.find(m => m.token === tokA);
  check('B3 click-time snapshot stamped, cdn not pre-held for A',
    !!mA && mA.snapshotAt > 0 &&
    !(mA.preGrantedOrigins || []).includes('https://cdn.example/*'));
  granted.add('https://cdn.example/*');
  granted.add('*://example.com/*');
  if (onAddedCb) onAddedCb({ origins: ['https://cdn.example/*', '*://example.com/*'] });
  const tokB = sa.writePendingSiteGrant('example.com', origins, [], 'grant');
  await sa.awaitPendingSiteGrantWrite(tokB);
  markers = store[sa.PENDING_SITE_GRANT_KEY] || [];
  const mB = markers.find(m => m.token === tokB);
  check('B3 B snapshot sees cdn pre-held (cache updated)',
    !!mB && (mB.preGrantedOrigins || []).includes('https://cdn.example/*'));
  const intentAtA = mA.at;
  await sa.removeSiteGrant(['example.com']);
  markers = store[sa.PENDING_SITE_GRANT_KEY] || [];
  const tomb = markers.find(m => m.state === 'removed');
  check('B3 tombstone carries per-intent snapshots',
    !!tomb && Array.isArray(tomb.preGrantedByIntent) &&
    tomb.preGrantedByIntent.length === 2);
  const revokedA = await sa.revokeGrantedAfterRemove(
    'example.com', origins, intentAtA, tokA, { justAnswered: true });
  check('B3 B snapshot does not shield A revoke of cdn',
    revokedA.includes('https://cdn.example/*') &&
    !granted.has('https://cdn.example/*') &&
    granted.has('https://pre.example/*'));

  // B2 expiry: proven just-answered bypasses, unproven
  // periodic does not; later proof protection carries.
  const now = Date.now();
  store[sa.PENDING_SITE_GRANT_KEY] = [{
    token: 'removed:late.example:' + (now - 1000),
    host: 'late.example', origins: ['*://late.example/*'],
    requestedHosts: [], at: now - 1000, kind: 'grant',
    state: 'removed', leaseUntil: now - 1,
  }];
  granted.add('*://late.example/*');
  check('B2 expired tombstone, unproven revoke keeps grant',
    (await sa.revokeGrantedAfterRemove(
      'late.example', ['*://late.example/*'], now - 2000, '')).length === 0 &&
    granted.has('*://late.example/*'));
  check('B2 expired tombstone, just-answered revoke revokes',
    (await sa.revokeGrantedAfterRemove(
      'late.example', ['*://late.example/*'], now - 2000, '',
      { justAnswered: true })).includes('*://late.example/*') &&
    !granted.has('*://late.example/*'));
  store[sa.PENDING_SITE_GRANT_KEY] = [
    { token: 'removed:re.example:' + now, host: 're.example',
      origins: ['*://re.example/*'], requestedHosts: [],
      at: now, kind: 'grant', state: 'removed',
      leaseUntil: now - 1 },
    { token: 'proof-re', host: 're.example',
      origins: ['*://re.example/*'], requestedHosts: [],
      at: now + 10, kind: 'options-add', state: 'declined-typed',
      outcome: 'granted', proofAt: now + 10,
      leaseUntil: now + 600000 },
  ];
  granted.add('*://re.example/*');
  check('B2 later proof protection carries over just-answered',
    (await sa.revokeGrantedAfterRemove(
      're.example', ['*://re.example/*'], now - 1, '',
      { justAnswered: true })).length === 0 &&
    granted.has('*://re.example/*'));

  // B4 later proof cancels delete (siteRemovedAfterIntent).
  check('B4 re-added proof: old intent not removed-after',
    await sa.siteRemovedAfterIntent('re.example', now - 1) === false);
  store[sa.PENDING_SITE_GRANT_KEY] = [{
    token: 'removed:gone2.example:' + now, host: 'gone2.example',
    origins: ['*://gone2.example/*'], requestedHosts: [],
    at: now, kind: 'grant', state: 'removed',
    leaseUntil: now + 600000,
  }];
  check('B4 no re-add proof: removed-after stands',
    await sa.siteRemovedAfterIntent('gone2.example', now - 1) === true);
  store[sa.PENDING_SITE_GRANT_KEY].push({
    token: 'pending-readd', host: 'gone2.example',
    origins: ['*://gone2.example/*'], requestedHosts: [],
    at: now + 10, kind: 'options-add',
    leaseUntil: now + 600000,
  });
  // Round20 B2: a pending (ungranted) re-add is NOT
  // proof — only a granted exact-host proof cancels.
  check('B4 pending re-add intent does not cancel delete',
    await sa.siteRemovedAfterIntent('gone2.example', now - 1) === true);
}

// ---------- A1 ----------
check('A1 hidden viewer silent in discovery (content)',
  content.includes('Round19 A1') &&
  content.includes('window.innerWidth <= 0 || window.innerHeight <= 0'));
if (isMain) {
  check('A1 main forget+discover+re-inventory same run',
    sw.includes('Round19 A1') &&
    sw.includes('forgetDriveViewer(tabId, staleFrame)') &&
    (sw.match(/discoverDriveViewerFrame\(/g) || []).length >= 3);
} else {
  check('A1 branch forget+discover+re-inventory same run',
    sw.includes('Round19 A1') &&
    sw.includes('viewerHiddenStale') &&
    sw.includes('driveViewerFrames.delete(tabId)'));
}

// ---------- C ----------
check('C2 started attempt identity SW + options bind',
  sw.includes('startedAttempts') &&
  sw.includes("'-want-'") &&
  options.includes('dlBindPending') &&
  options.includes('dlBindAttempt(id, startedAttempts[id])'));
check('C2 notStarted names its want, bound row protected',
  sw.includes('notStarted: true,\n            attemptId: wantId, wantId,') &&
  options.includes('if (known && known !== identity) return;'));
if (!isMain) {
  check('C1 branch gen before fresh read, sync recheck, want-gen passed',
    (sw.match(/genBeforeFreshRead/g) || []).length >= 3 &&
    sw.includes('wantGenAtClear = captureModelWantGens()') &&
    sw.includes("gate, wantGenAtClear)") &&
    sw.includes('wantGenForDownloadAll'));
  check('C3 branch deferred null queues restart + notStarted no live attempt',
    sw.includes('Round19 C3') &&
    sw.includes("queueKind || 'required'") &&
    !sw.includes('!inner && !modelDownloadInflight.has(fileId)'));
}

// ---------- D1 functional ----------
{
  const a = content.indexOf('  function realSrc(im) {');
  const b = content.indexOf('  // Which picture does this element show', a);
  const seg = content.slice(a, b);
  const dataStamp = (s) => {
    let h = 5381;
    for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
    return s.length + ':' + (h >>> 0).toString(36);
  };
  const mk = () => new Function(
    'isPlaceholderUrl', 'pictureSourceVals', 'dataStamp',
    'imageIdentity', 'srcsetBestUrl', 'location', 'validOriginal',
    seg + '; return realSrc;')(
    (u) => /^data:/i.test(u) || /placeholder|sprite/.test(u),
    () => ({ lazy: [], setBest: [] }),
    dataStamp,
    (u) => u,
    () => '',
    { href: 'https://site.example/page' },
    (im) => (im.dataset && im.dataset.ctOriginal) || '');
  const realSrc = mk();
  const img = (src, currentSrc, dataset = {}) => ({
    src, currentSrc, dataset,
    getAttribute: () => null,
  });
  const smallData = 'data:image/png;base64,AAAA';
  check('D1 data currentSrc hides real img src -> real',
    realSrc(img('https://cdn.example/pic.jpg', smallData)) ===
      'https://cdn.example/pic.jpg');
  check('D1 placeholder currentSrc hides real img src -> real',
    realSrc(img('https://cdn.example/pic.jpg',
      'https://site.example/sprite-placeholder.png')) ===
      'https://cdn.example/pic.jpg');
  check('D1 stamped render guarded -> marker original',
    realSrc(img('https://cdn.example/other.jpg', smallData, {
      ctRendered: dataStamp(smallData),
      ctOriginal: 'https://cdn.example/orig.jpg',
    })) === 'https://cdn.example/orig.jpg');
  check('D1 real currentSrc still wins over img src',
    realSrc(img('https://cdn.example/a.jpg',
      'https://cdn.example/b.jpg')) === 'https://cdn.example/b.jpg');
}

console.log(failures ? failures + ' FAILURES' : 'ALL PASS');
process.exit(failures ? 1 : 0);
