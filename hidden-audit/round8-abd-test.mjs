// Round-8 HIGH A+B+D regressions (both trees):
// A1 viewerOnly broadcast hung 30s after a flip: probe a proven
//   viewer holder first, skip the broadcast, fall back.
// A2 (branch) targeted render silent 30s: targeted always replies.
// B1 cache-only >50 cache-miss head abandoned cached tail:
//   session cacheMiss rotation + progress, no settled mark.
// B2 wrong-scheme grant passed gate/popup: scheme-aware
//   picture/page access patterns.
// D1 inventory cap1000 settled/below-min head starved tail:
//   eligible-unsettled priority + rotating window paging.
// D2 stick guard srcset reformat read as reuse: parsed
//   candidates compared by identity.
// D3 (branch) partial force-load never re-fired: pending is the
//   full partial, main parity.
// Run: node hidden-audit/round8-abd-test.mjs
import { readFileSync } from 'node:fs';

let failures = 0;
const check = (name, cond) => {
  console.log((cond ? 'PASS' : 'FAIL') + ' ' + name);
  if (!cond) failures++;
};
const sw = readFileSync(new URL('../src/background/service-worker.js', import.meta.url), 'utf8');
const content = readFileSync(new URL('../src/content/content.js', import.meta.url), 'utf8');
const popup = readFileSync(new URL('../src/ui/popup.js', import.meta.url), 'utf8');
const branch = content.includes('tokenViewerProven'); // merged main+Korean: main render-gate shape
const siteAccess = await import(new URL('../src/shared/site-access.js', import.meta.url));

// ---------- A1 ----------
check('A1 viewer-holder probe before viewerOnly broadcast',
  sw.includes("type: 'ct/frame-has-picture', viewerOnly: true, picId:") &&
  content.includes('if (msg.viewerOnly) {'));
check('A1 probe only proven viewer answers (id or token identity)',
  content.includes('viewerPicId === wantPicId') &&
  content.includes('frameHasPicture(latestRunMainSrc, null, true)'));
check('A1 no holder skips broadcast into fallback',
  sw.includes('Drive preview frame did not confirm'));

// ---------- A2 ----------
if (branch) {
  check('A2 targeted viewerOnly-unproven replies, not silent',
    content.includes("if (msg.targetedFrame) sendResponse({ ok: false, error: 'stale Drive viewer frame' });"));
  check('A2 targeted unproven frame replies, not silent',
    content.includes("if (msg.targetedFrame) sendResponse({ ok: false, error: 'render failed: could not find the page image to replace' });"));
} else {
  check('A2 main targeted frame may always refuse (parity)',
    content.includes('!!msg.targetedFrame || holdingProven || viewerProven'));
}

// ---------- B1 ----------
{
  const { createProgressMarkers, pickRunImages } = siteAccess;
  const m = createProgressMarkers({ identityKey: (im) => im.src });
  const pics = Array.from({ length: 60 }, (_, i) => ({ src: 'p' + i, uid: 'u' + i }));
  const pick = () => {
    const a = m.assign('pg', pics);
    for (const im of pics) { const x = a.get(im); im._ctMarkerEntryId = x ? x.entryId : undefined; }
    return pickRunImages(pics, { cap: 50, manual: false,
      markerKind: (im) => (a.get(im) || {}).kind || null,
      markerSeq: (im) => (a.get(im) || {}).seq || 0 });
  };
  let r = pick();
  let prog = 0;
  for (const im of r.picked) if (m.note('pg', im, 'cacheMiss')) prog++;
  check('B1 cache-miss head: new markers count progress', prog === 50 && r.overCapList.length === 10);
  r = pick();
  check('B1 cached tail picked next batch (rotation)',
    r.picked[0].src === 'p50' && r.picked.some((im) => im.src === 'p59'));
  prog = 0;
  for (const im of r.picked) if (m.note('pg', im, 'cacheMiss')) prog++;
  check('B1 re-miss is rotation, only tail counts progress', prog === 10);
  r = pick();
  prog = 0;
  for (const im of r.picked) if (m.note('pg', im, 'cacheMiss')) prog++;
  check('B1 no new miss = no progress (continuation stops)', prog === 0);
  check('B1 cacheMiss is not a failed/settled mark', m.hasFailed('pg', pics) === false);
  const settled = { src: 's0', uid: 'us0' };
  m.note('pg', settled, 'failed');
  const before = m.assign('pg', [settled]).get(settled);
  settled._ctMarkerEntryId = before.entryId;
  const ret = m.note('pg', settled, 'cacheMiss');
  const after = m.assign('pg', [settled]).get(settled);
  check('B1 cacheMiss never overwrites settled marker',
    ret === false && after.kind === 'failed');
  check('B1 worker notes cacheMiss for cache-only, counts progress',
    sw.includes("notePageProgress(tabId, tabUrl, img, 'cacheMiss')"));
}

// ---------- B2 ----------
{
  const { originAccessPatterns } = siteAccess;
  const http = originAccessPatterns('cdn.example.com', 'http');
  check('B2 http picture: https grant does not pass',
    http.includes('http://cdn.example.com/*') && !http.includes('https://cdn.example.com/*') &&
    http.includes('*://cdn.example.com/*') && http.includes('http://*.example.com/*'));
  const https = originAccessPatterns('cdn.example.com', 'https:');
  check('B2 https picture: http grant does not pass',
    https.includes('https://cdn.example.com/*') && !https.includes('http://cdn.example.com/*'));
  const legacy = originAccessPatterns('cdn.example.com');
  check('B2 unknown scheme keeps legacy any-scheme',
    legacy.includes('http://cdn.example.com/*') && legacy.includes('https://cdn.example.com/*'));
  check('B2 gate checks host+scheme per picture',
    sw.includes('originAccessPatterns(h, scheme)'));
  check('B2 popup page+pictures scheme-aware',
    popup.includes('hasOriginAccess(host, pageScheme)') &&
    popup.includes('cachedImageHostSchemes.get(ih)'));
  check('B2 collectors carry scheme://host entries',
    popup.includes("hosts.add(u.protocol.replace(':', '') + '://' + hn)") &&
    content.includes("hosts.add(u.protocol.replace(':', '') + '://' + hn)"));
}

// ---------- D1 ----------
check('D1 capped listing prioritizes eligible untranslated',
  content.includes('tiers[eligible ? (translated ? 1 : 0) : (translated ? 3 : 2)].push(im)'));
check('D1 eligible-untranslated window rotates (paging)',
  content.includes('inventoryPageWindow') &&
  content.includes('head = [...head.slice(offset), ...head.slice(0, offset)]'));
check('D1 only eligible-untranslated unlisted blocks done',
  content.includes('const tailEligible = tiers[0].filter(im => !listedSet.has(im)).length'));

// ---------- D2 ----------
{
  const start = content.indexOf('function srcsetCandidateUrls(ss) {');
  const end = content.indexOf('function pictureSourceValues', start);
  const fn = new Function(content.slice(start, end) + '\nreturn srcsetCandidateUrls;')();
  const a = fn('https://x.example/a.jpg 1x, https://x.example/b.jpg 2x');
  const b = fn('https://x.example/b.jpg    2x,\n https://x.example/a.jpg 1x');
  check('D2 reformatted srcset parses to same candidates',
    a.length === 2 && b.length === 2 && [...a].sort().join() === [...b].sort().join());
  check('D2 picture source values are candidates, not raw srcset',
    content.includes('for (const u of srcsetCandidateUrls(v))'));
  check('D2 guard compares candidate identity set',
    content.includes('sourceOriginalIds.has(') &&
    content.includes('ownSrcsetOriginals'));
}

// ---------- D3 ----------
if (branch) {
  check('D3 pending is full partial (main parity)',
    content.includes('const partial = !!(hiddenPartial || scrollAborted || scrollTruncated || countPending() > 0 || needsScroll());') &&
    content.includes('ctPartialForceLoadPending = partial;'));
} else {
  check('D3 main pending from full partial result',
    content.includes('ctPartialForceLoadPending = !!(r && r.partial)'));
}

console.log(failures ? failures + ' FAILURES' : 'ALL PASS');
process.exit(failures ? 1 : 0);
