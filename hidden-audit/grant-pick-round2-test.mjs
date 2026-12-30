// Round-2 slice B HIGH regressions:
// 1. Popup grant status: a recorded owner must match; same tabId
//    after navigating to another site never leaks grant hosts.
// 2. Inventory bigHosts eligibility follows displayed size + the
//    user's minimum (no natural>=500 over/under-ask).
// 3. Gate ask includes known tail hosts (inventoryMissing).
// 4. Late pipelined hosts surface cumulatively; popup refreshes
//    its grant list when a late host is recorded.
// 5. >50 pick: failed/translated head rotates behind the tail,
//    translated past the cap counts done (never over-cap), and
//    markers count by occurrence under a collapsed identity.
// Run: node hidden-audit/grant-pick-round2-test.mjs
import { readFileSync } from 'node:fs';
import {
  grantStatusOwnedBySite, pictureHostAskEligible,
  createProgressMarkers, pickRunImages, overCapContinuationWanted,
} from '../src/shared/site-access.js';

let failures = 0;
const check = (name, cond) => {
  console.log((cond ? 'PASS' : 'FAIL') + ' ' + name);
  if (!cond) failures++;
};

// --- 1. grant owner required when present ---
check('owner: same tab, different owner site -> not owned (no leak)',
  !grantStatusOwnedBySite({ tabId: 7, grantOwner: 'reader.example.com' }, 'other.example.net', 7));
check('owner: same owner site, different tab -> owned',
  grantStatusOwnedBySite({ tabId: 7, grantOwner: 'www.example.com' }, 'example.com', 9));
check('owner: subdomain of owner site -> owned',
  grantStatusOwnedBySite({ tabId: 7, grantOwner: 'example.com' }, 'img.example.com', 9));
check('owner: no owner recorded, same tab -> owned (legacy fallback)',
  grantStatusOwnedBySite({ tabId: 7 }, 'example.com', 7));
check('owner: no owner recorded, different tab -> not owned',
  !grantStatusOwnedBySite({ tabId: 7 }, 'example.com', 9));
check('owner: invalid owner never matches',
  !grantStatusOwnedBySite({ tabId: 7, grantOwner: 'not a host!!' }, 'example.com', 7));

// --- 2. host-ask eligibility: displayed + minimum, not natural ---
check('host-ask: eligible slice 470x80 natural 470 @460 (under old 500 line)',
  pictureHostAskEligible({ w: 470, h: 80, known: 470, minSize: 460 }));
check('host-ask: big file shown 200x150 @460 ineligible (over-ask)',
  !pictureHostAskEligible({ w: 200, h: 150, known: 4000, minSize: 460 }));
check('host-ask: shown 600x600 under raised minimum 1000 ineligible',
  !pictureHostAskEligible({ w: 600, h: 600, known: 2000, minSize: 1000 }));
check('host-ask: shown 200x200 at lowered minimum 100 eligible',
  pictureHostAskEligible({ w: 200, h: 200, known: 200, minSize: 100 }));
check('host-ask: failed load shown 800x600, natural 0, eligible',
  pictureHostAskEligible({ w: 800, h: 600, known: 1410, minSize: 460 }));
check('host-ask: unknown box, known-big attribute, eligible',
  pictureHostAskEligible({ w: 0, h: 0, known: 1410, minSize: 460 }));
check('host-ask: unknown box, known small, ineligible',
  !pictureHostAskEligible({ w: 0, h: 0, known: 200, minSize: 460 }));
check('host-ask: page-width still loading with real URL eligible',
  pictureHostAskEligible({ w: 800, h: 0, known: 0, minSize: 460, hasRealUrl: true }));
check('host-ask: page-width placeholder only ineligible',
  !pictureHostAskEligible({ w: 800, h: 0, known: 0, minSize: 460, hasRealUrl: false }));

// --- 5. pick rotation + translated done + occurrence markers ---
const identityKey = (im) => String(im.src || '').split('?')[0];
function harness(pics) {
  const markers = createProgressMarkers({ identityKey });
  const page = 'tab|https://example.com/chapter';
  const pick = (manual) => {
    const assign = markers.assign(page, pics);
    const r = pickRunImages(pics, {
      cap: 50, manual,
      markerKind: (im) => (assign.get(im) || {}).kind || null,
      markerSeq: (im) => (assign.get(im) || {}).seq || 0,
    });
    for (const im of r.picked) {
      const a = assign.get(im);
      if (a) im._ctMarkerEntryId = a.entryId; else delete im._ctMarkerEntryId;
    }
    return r;
  };
  const note = (im, kind) => markers.note(page, im, kind);
  return { markers, page, pick, note };
}

// 60 failed, manual: tail reachable on the next batch, no loop.
{
  const pics = Array.from({ length: 60 }, (_, i) => ({ src: 'p' + i, uid: 'u' + i, translated: false }));
  const h = harness(pics);
  for (const im of pics) h.note(im, 'failed'); // all settled, attempt order p0..p59
  const first = h.pick(true);
  check('60 failed manual: first batch 50, over-cap tail 10',
    first.picked.length === 50 && first.overCapList.length === 10 && first.unmarkedOverCap === 0);
  let newly = 0;
  for (const im of first.picked) if (h.note(im, 'failed')) newly++;
  check('60 failed manual: re-settling is rotation, not continuation progress', newly === 0);
  check('60 failed manual: no auto continuation loop from re-settled batch',
    !overCapContinuationWanted({ ok: true, overCap: first.overCapList.length, progress: newly }));
  const second = h.pick(true);
  check('60 failed manual: tail p50..p59 picks first next batch',
    second.picked.slice(0, 10).every((im, i) => im.src === 'p' + (50 + i)));
}

// 60 translated: past the cap counts done, never over-cap; manual
// fresh re-translate rotates so the tail is reached next batch.
{
  const pics = Array.from({ length: 60 }, (_, i) => ({ src: 't' + i, uid: 'u' + i, translated: true }));
  const h = harness(pics);
  const auto = h.pick(false);
  check('60 translated auto: over-cap empty, all 60 count done',
    auto.overCapList.length === 0 && auto.unmarkedOverCap === 0 && auto.translatedImages.length === 60);
  const manual = h.pick(true);
  check('60 translated manual: over-cap empty (done, not missed)',
    manual.overCapList.length === 0 && manual.picked.length === 50);
  for (const im of manual.picked) h.note(im, 'done');
  const next = h.pick(true);
  check('60 translated manual: tail t50..t59 picks first next batch',
    next.picked.slice(0, 10).every((im, i) => im.src === 't' + (50 + i)));
}

// Translated head + untranslated tail: tail runs, no over-cap.
{
  const pics = [
    ...Array.from({ length: 60 }, (_, i) => ({ src: 't' + i, uid: 'u' + i, translated: true })),
    ...Array.from({ length: 10 }, (_, i) => ({ src: 'n' + i, uid: 'v' + i, translated: false })),
  ];
  const h = harness(pics);
  const pick = h.pick(false);
  check('translated+tail auto: 10 tail first, over-cap empty, 60 done',
    pick.picked.slice(0, 10).every((im, i) => im.src === 'n' + i) &&
    pick.overCapList.length === 0 && pick.translatedImages.length === 60);
}

// Same identity, distinct showings: one failed showing settles
// only itself (exact uid), the other showings stay unmarked.
{
  const pics = Array.from({ length: 60 }, (_, i) => ({ src: 'same.jpg', uid: 'u' + i, translated: false }));
  const h = harness(pics);
  h.note(pics[59], 'failed');
  const assign = h.markers.assign(h.page, pics);
  check('same identity: exactly 1 of 60 showings settled', assign.size === 1 && assign.has(pics[59]));
  const pick = h.pick(true);
  check('same identity manual: unmarked showings pick before the failed one',
    pick.picked.length === 50 && !pick.picked.includes(pics[59]));
}

// Collapsed identity, distinct variants: exact uid wins.
{
  const pics = [
    { src: 'a.jpg?w=800', uid: 'u0', translated: false },
    { src: 'a.jpg?w=1600', uid: 'u1', translated: false },
  ];
  const h = harness(pics);
  h.note(pics[0], 'noText');
  const assign = h.markers.assign(h.page, pics);
  check('collapsed identity: variant u1 not settled by u0 marker',
    assign.size === 1 && assign.has(pics[0]));
}

// Reload / recreated elements (uids changed): settled COUNT still
// applies by occurrence — 50 settled, tail 10 unmarked and first.
{
  const before = Array.from({ length: 60 }, (_, i) => ({ src: 'same.jpg', uid: 'old' + i, translated: false }));
  const h = harness(before);
  for (const im of before.slice(0, 50)) h.note(im, 'failed');
  const after = Array.from({ length: 60 }, (_, i) => ({ src: 'same.jpg', uid: 'new' + i, translated: false }));
  const assign = h.markers.assign(h.page, after);
  check('uid change: exactly 50 of 60 occurrences settled by count', assign.size === 50);
  const markers = h.markers;
  const pick = pickRunImages(after, {
    cap: 50, manual: true,
    markerKind: (im) => (assign.get(im) || {}).kind || null,
    markerSeq: (im) => (assign.get(im) || {}).seq || 0,
  });
  check('uid change manual: unmarked tail occurrences pick first',
    pick.picked.slice(0, 10).every((im, i) => im.uid === 'new' + (50 + i)));
  // Re-failing a pool-assigned showing updates its entry; the
  // settled count must not grow past the number of showings.
  for (const im of pick.picked) {
    const a = assign.get(im);
    if (a) im._ctMarkerEntryId = a.entryId;
    markers.note(h.page, im, 'failed');
  }
  const again = markers.assign(h.page, after);
  check('uid change: settled count stays 60 showings, never more', again.size === 60);
}

// A done marker on a now-untranslated showing never blocks it.
{
  const pics = [{ src: 'x.jpg', uid: 'u0', translated: false }, { src: 'y.jpg', uid: 'u1', translated: true }];
  const h = harness(pics);
  h.note(pics[0], 'done');
  const pick = h.pick(false);
  check('done marker + untranslated: picks first (tier 0)', pick.picked[0] === pics[0]);
}

// --- source wiring (3, 4, and the content twin of 2) ---
const content = readFileSync(new URL('../src/content/content.js', import.meta.url), 'utf8');
const popup = readFileSync(new URL('../src/ui/popup.js', import.meta.url), 'utf8');
const sw = readFileSync(new URL('../src/background/service-worker.js', import.meta.url), 'utf8');
check('content: bigSrcs/bigHosts gated by hostEligible, not isBig',
  content.includes('if (hostEligible) {') && content.includes('hostEligible = Math.max(r.width, r.height) >= min;'));
check('popup: owner-required grant ownership helper used',
  popup.includes('grantStatusOwnedBySite(lastStatus, host, tab && tab.id)'));
check('popup: late missing-host record refreshes grant list',
  popup.includes('if (changes[MISSING_HOSTS_KEY])'));
check('sw gate: ask is union of batch + tail missing hosts',
  sw.includes('const missingHosts = [...new Set([...gateMissing, ...tailMissing])];') &&
  sw.includes('gateErr.grantHosts = missingHosts;'));
check('sw gate: tail rechecked after manual prompt',
  sw.includes('inventoryMissing.map(h => ({ src:'));
check('sw late: cumulative surface on each new late host',
  sw.includes('pipe.lateMissingHosts.push(...fresh);') &&
  sw.includes('surfaceMissingHosts(tabId, [...pipe.lateMissingHosts]'));
check('sw late: terminal error carries cumulative grant hosts',
  sw.includes('...((pipeRef && pipeRef.lateMissingHosts) || []), ...fallbackGrantHosts') &&
  sw.includes('err.grantHosts = terminalGrantHosts;'));
check('sw pick: markers assign by occurrence and stamp entry id',
  sw.includes('assignProgressMarkers(tabId, tabUrl, eligible)') &&
  sw.includes('im._ctMarkerEntryId = assigned.entryId;'));
check('sw done: translated finish records attempt order',
  sw.includes("notePageProgress(tabId, tabUrl, img, 'done');"));
check('sw pipe: translated occurrences count done past cap',
  sw.includes('for (const im of r.translatedImages || [])'));
check('sw pipe: skip detail dedupes by uid occurrence',
  sw.includes("const detailKey = (d) => (d.uid ? 'uid:' + d.uid + '|' : '')"));

console.log(failures ? failures + ' FAILURES' : 'ALL PASS');
process.exit(failures ? 1 : 0);
