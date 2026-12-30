// Round-20 HIGH regressions (both trees):
// B1 onAdded justAnswered bypass revoked a legit late
//    regrant: lease bypass only when the just-added
//    grant is proven from a pre-remove prompt/marker.
// B2 laterReaddProof overbroad (pending / subdomain)
//    + proof lifetime: only granted exact-host proof;
//    granted proof kept for non-popup resolvers.
// B3 snapshot trusted up to remove time: a cold-cache
//    snapshot read after Allow shielded the new grant;
//    trust only snapshotAt <= its intent time.
// B4 marker write rejected by tombstone lost its
//    snapshot: preserved on the tombstone by token;
//    no other-intent snapshot fallback in revoke.
// C1 deferred null behind a live attempt left the
//    want-bound row stuck: bind live attempt; main
//    mark-only case announces the settle too.
// C2 wait-loop restart triggers passed the pre-delete
//    generation after delete+restart: refresh on proof.
// C3 branch deferred queue queued 'manual', bypassing
//    required gates: queue the original kind.
// D1 realSrc img-src fallback bypassed lazy reuse:
//    lazy/source/marker resolution before img src.
// Run: node hidden-audit/round20-test.mjs
import { readFileSync } from 'node:fs';

let failures = 0;
const check = (name, cond) => {
  console.log((cond ? 'PASS' : 'FAIL') + ' ' + name);
  if (!cond) failures++;
};
const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const sw = read('../src/background/service-worker.js');
const content = read('../src/content/content.js');
const siteAccess = read('../src/shared/site-access.js');
const isMain = sw.includes('discoverDriveViewerFrame');

// ---------- static ----------
check('B1 onAdded names added origins, no blanket bypass',
  siteAccess.includes('reconcilePendingSiteGrant(120000,') &&
  siteAccess.includes('strList(perms && perms.origins)') &&
  !siteAccess.includes('reconcilePendingSiteGrant(120000, true)') &&
  siteAccess.includes('grantProvenFor(x.origins)'));
check('B2 laterReaddProof granted exact-host only',
  siteAccess.includes("m.outcome === 'granted'") &&
  siteAccess.includes('String(m.host || \'\').toLowerCase() === hostLc'));
check('B2 granted proof kept for non-popup resolvers',
  siteAccess.includes("marker.outcome === 'granted'") &&
  siteAccess.includes("proofOutcome === 'granted'"));
check('B3 snapshot trusted only at/before intent',
  siteAccess.includes('(Number(snapshotAt) || 0) <= (Number(intentAt) || 0)'));
check('B4 rejected write preserves snapshot, no fallback',
  siteAccess.includes('Round20 B4: rejecting the write') &&
  siteAccess.includes("NO other intent's snapshot"));
check('C1 deferred null binds live attempt',
  sw.includes('attemptId: live.attempt, wantId') &&
  sw.includes('Round20 C1'));
if (isMain) {
  check('C1 main mark-only deferred announces settle',
    !sw.includes('!inner && !modelDownloadInflight.has(fileId)'));
} else {
  check('C3 branch deferred queues original kind',
    sw.includes("queueKind || 'required'") &&
    sw.includes('triggerModelDownload(f.id, wantDeleteGens.get(f.id), queueKind)') &&
    sw.includes("wantDeleteGenAtTap, 'manual-retry'") &&
    !sw.includes("queueHayaiManualRestart(fileId, 'manual', wantDeleteGen)"));
}
check('C2 wait loop refreshes gen after delete+restart',
  sw.includes('refreshModelWaitWantGen(wantGenAtWait, f.id)') &&
  sw.includes('modelDownloadLatestAttemptGen.set(fileId, modelDeleteGenFor(fileId))'));
if (!isMain) {
  check('C2 branch Korean clear refreshes wait gens',
    (sw.match(/wantGenAtWait\.set\(g, gen\)/g) || []).length >= 2);
}

// ---------- B functional ----------
{
  const store = {
    settings: { siteWhitelist: [] },
    'ct-grant-owners': {},
  };
  const granted = new Set(['https://cdn.example/*']);
  const onAddedCbs = [];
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
      onAdded: { addListener: (cb) => { onAddedCbs.push(cb); } },
      onRemoved: { addListener: () => {} } },
  };
  const sa = await import('../src/shared/site-access.js');
  sa.initGrantStoreOwner();
  await new Promise(r => setTimeout(r, 10));
  const KEY = sa.PENDING_SITE_GRANT_KEY;
  const now = Date.now();

  // B2: pending / subdomain proof does not cancel;
  // granted exact-host proof does.
  const tomb = { token: 'removed:x.example:' + now, host: 'x.example',
    origins: ['*://x.example/*'], requestedHosts: [], at: now,
    kind: 'grant', state: 'removed', leaseUntil: now + 600000 };
  store[KEY] = [tomb,
    { token: 'pend', host: 'x.example', origins: ['*://x.example/*'],
      requestedHosts: [], at: now + 10, kind: 'options-add',
      leaseUntil: now + 600000 }];
  check('B2 pending re-add is not proof',
    await sa.siteRemovedAfterIntent('x.example', now - 1) === true);
  store[KEY] = [tomb,
    { token: 'subproof', host: 'sub.x.example',
      origins: ['*://sub.x.example/*'], requestedHosts: [],
      at: now + 10, kind: 'options-add', state: 'declined-typed',
      outcome: 'granted', proofAt: now + 10,
      leaseUntil: now + 600000 }];
  check('B2 subdomain granted proof is not parent proof',
    await sa.siteRemovedAfterIntent('x.example', now - 1) === true);
  store[KEY] = [tomb,
    { token: 'proof', host: 'x.example',
      origins: ['*://x.example/*'], requestedHosts: [],
      at: now + 10, kind: 'options-add', state: 'declined-typed',
      outcome: 'granted', proofAt: now + 10,
      leaseUntil: now + 600000 }];
  check('B2 granted exact-host proof cancels delete',
    await sa.siteRemovedAfterIntent('x.example', now - 1) === false);
  // B2 lifetime: reconcile keeps the granted proof.
  await sa.reconcilePendingSiteGrant(0);
  check('B2 granted proof survives reconcile (non-popup)',
    (store[KEY] || []).some(m => m.token === 'proof'));
  // B2 lifetime: settling a granted intent leaves proof
  // even with no popup marker to guard.
  granted.add('*://y.example/*');
  store[KEY] = [{ token: 'y1', host: 'y.example',
    origins: ['*://y.example/*'], requestedHosts: [],
    at: now, kind: 'options-add', leaseUntil: now + 600000 }];
  await sa.reconcilePendingSiteGrant(0);
  check('B2 granted settle leaves proof without popup guard',
    (store[KEY] || []).some(m => m.token === 'y1' &&
      m.state === 'declined-typed' && m.outcome === 'granted'));

  // B1: expired tombstone, legit late regrant held.
  // Unrelated onAdded must not bypass; a grant proven
  // from the pre-remove prompt must.
  const mkTomb = () => [{
    token: 'removed:late.example:' + (now - 1000),
    host: 'late.example', origins: ['*://late.example/*'],
    requestedHosts: [], at: now - 1000, kind: 'grant',
    state: 'removed', leaseUntil: now - 1,
    preGrantedByIntent: [{ token: 'old1', at: now - 2000,
      snapshotAt: now - 2000, origins: ['*://late.example/*'],
      pre: [] }],
  }];
  store[KEY] = mkTomb();
  granted.add('*://late.example/*');
  await sa.reconcilePendingSiteGrant(120000,
    ['*://unrelated.example/*']);
  check('B1 unrelated onAdded does not bypass expired tombstone',
    granted.has('*://late.example/*'));
  await sa.reconcilePendingSiteGrant(120000,
    ['*://late.example/*']);
  check('B1 pre-remove prompt grant bypasses and revokes',
    !granted.has('*://late.example/*'));
  // B1 via the real onAdded listener: unrelated grant.
  store[KEY] = mkTomb();
  granted.add('*://late.example/*');
  for (const cb of onAddedCbs) cb({ origins: ['*://other.example/*'] });
  await new Promise(r => setTimeout(r, 30));
  check('B1 onAdded listener unrelated grant keeps regrant',
    granted.has('*://late.example/*'));

  // B3: cold snapshot after intent (after Allow) is
  // untrusted; click-time snapshot at intent is trusted.
  const origins3 = ['*://s.example/*', '*://cdn.example/*'];
  const mkSnap = (snapshotAt) => [{
    token: 'removed:s.example:' + (now + 1000),
    host: 's.example', origins: origins3, requestedHosts: [],
    at: now + 1000, kind: 'grant', state: 'removed',
    leaseUntil: now + 600000,
    preGrantedByIntent: [{ token: 'snap1', at: now,
      snapshotAt, origins: origins3,
      pre: ['https://cdn.example/*'] }],
  }];
  granted.add('*://s.example/*');
  store[KEY] = mkSnap(now + 500); // read after Allow
  let revoked = await sa.revokeGrantedAfterRemove(
    's.example', origins3, now, 'snap1', { justAnswered: true });
  check('B3 cold snapshot after answer does not shield',
    revoked.includes('https://cdn.example/*') &&
    !granted.has('https://cdn.example/*'));
  granted.add('https://cdn.example/*');
  granted.add('*://s.example/*');
  store[KEY] = mkSnap(now); // click-time
  revoked = await sa.revokeGrantedAfterRemove(
    's.example', origins3, now, 'snap1', { justAnswered: true });
  check('B3 click-time snapshot shields pre-held only',
    revoked.includes('*://s.example/*') &&
    granted.has('https://cdn.example/*'));
  // Tombstone-token revoke (reconcile path) still uses
  // the earliest intent's trusted snapshot.
  granted.add('*://s.example/*');
  revoked = await sa.revokeGrantedAfterRemove(
    's.example', origins3, now, 'removed:s.example:' + (now + 1000),
    { justAnswered: true });
  check('B4 tombstone-token revoke keeps pre-held snapshot',
    revoked.includes('*://s.example/*') &&
    granted.has('https://cdn.example/*'));

  // B4: no other-intent fallback for a named intent.
  store[KEY] = [{
    token: 'removed:s.example:' + (now + 1000),
    host: 's.example', origins: origins3, requestedHosts: [],
    at: now + 1000, kind: 'grant', state: 'removed',
    leaseUntil: now + 600000,
    preGrantedByIntent: [{ token: 'other', at: now,
      snapshotAt: now, origins: origins3,
      pre: ['https://cdn.example/*'] }],
  }];
  granted.add('*://s.example/*');
  revoked = await sa.revokeGrantedAfterRemove(
    's.example', origins3, now, 'mine', { justAnswered: true });
  check('B4 other intent snapshot never shields named intent',
    revoked.includes('https://cdn.example/*'));

  // B4: rejected marker write preserves its snapshot
  // on the tombstone, keyed by its token.
  granted.add('https://cdn.example/*');
  const tombAt = Date.now() + 100000;
  store[KEY] = [{
    token: 'removed:r.example:' + tombAt, host: 'r.example',
    origins: [], requestedHosts: [], at: tombAt, kind: 'grant',
    state: 'removed', leaseUntil: tombAt + 600000,
  }];
  // Refresh the click-time cache with cdn held.
  for (const cb of onAddedCbs) cb({ origins: ['https://cdn.example/*'] });
  await new Promise(r => setTimeout(r, 10));
  granted.add('https://cdn.example/*');
  const origins4 = ['*://r.example/*', '*://cdn.example/*'];
  const tokR = sa.writePendingSiteGrant('r.example', origins4, [], 'grant');
  await sa.awaitPendingSiteGrantWrite(tokR);
  const tombR = (store[KEY] || []).find(m => m.state === 'removed');
  const entryR = tombR && (tombR.preGrantedByIntent || [])
    .find(x => x.token === tokR);
  check('B4 rejected write snapshot preserved by token',
    !!entryR && entryR.pre.includes('https://cdn.example/*') &&
    entryR.snapshotAt <= entryR.at &&
    !(store[KEY] || []).some(m => m.token === tokR && !m.state));
  granted.add('*://r.example/*');
  revoked = await sa.revokeGrantedAfterRemove(
    'r.example', origins4, entryR.at, tokR, { justAnswered: true });
  check('B4 preserved snapshot shields pre-held, revokes new',
    revoked.includes('*://r.example/*') &&
    granted.has('https://cdn.example/*'));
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
  const mk = (picVals) => new Function(
    'isPlaceholderUrl', 'pictureSourceVals', 'dataStamp',
    'imageIdentity', 'srcsetBestUrl', 'location', 'validOriginal',
    seg + '; return realSrc;')(
    (u) => /^data:/i.test(u) || /placeholder|sprite/.test(u),
    () => picVals,
    dataStamp,
    (u) => u,
    () => '',
    { href: 'https://site.example/page' },
    (im) => (im.dataset && im.dataset.ctOriginal) || '');
  const img = (src, currentSrc, dataset = {}) => ({
    src, currentSrc, dataset, getAttribute: () => null,
  });
  const ph = 'https://site.example/sprite-placeholder.png';
  check('D1 lazy reuse wins over stale img src',
    mk({ lazy: [], setBest: [] })(
      img('https://cdn.example/old.jpg', ph,
        { src: 'https://cdn.example/new.jpg' })) ===
      'https://cdn.example/new.jpg');
  check('D1 picture source wins over stale img src',
    mk({ lazy: [], setBest: ['https://cdn.example/source.jpg'] })(
      img('https://cdn.example/old.jpg', ph)) ===
      'https://cdn.example/source.jpg');
  check('D1 marker wins over img src fallback',
    mk({ lazy: [], setBest: [] })(
      img('https://cdn.example/other.jpg', ph,
        { ctOriginal: 'https://cdn.example/orig.jpg' })) ===
      'https://cdn.example/orig.jpg');
  check('D1 img src fallback when no lazy/source/marker',
    mk({ lazy: [], setBest: [] })(
      img('https://cdn.example/pic.jpg', 'data:image/png;base64,AAAA')) ===
      'https://cdn.example/pic.jpg');
}

console.log(failures ? failures + ' FAILURES' : 'ALL PASS');
process.exit(failures ? 1 : 0);
