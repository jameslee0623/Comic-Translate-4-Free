// Round-9 HIGH regressions (both trees; B3/C branch-only):
// A Drive token preview render painted the filmstrip thumbnail
//   and reported done, preview unchanged: viewer main picture
//   paint + confirm required for a viewer render.
// B1 quota cancel/death after cache proven (Tier-1/pre) counted
//   zero: debt persisted, awaited, at cache proof; incognito
//   hashed; same entry rides the count (distinct-once).
// B2 recorded missing host lost its scheme: scheme://host
//   entries through check/inventoryMissing/grantHost/record/
//   popup merge, so a wrong-scheme grant shows the grant row.
// B3 (branch) Options UI flush raced the worker: UI skips flush.
// C (branch) Distil delete (non-ja) resurrected from a run/pre
//   snapshot: fresh gate ANDed at download start, manual
//   exception kept.
// D1 settled inventory window + known eligible tail stopped:
//   page windows past a no-work batch, bounded by window count.
// D2 data-lazy-srcset never read: consistent realSrc/stale/
//   force/collector/picture-source/pre-extract reads.
// Run: node hidden-audit/round9-test.mjs
import { readFileSync } from 'node:fs';

let failures = 0;
const check = (name, cond) => {
  console.log((cond ? 'PASS' : 'FAIL') + ' ' + name);
  if (!cond) failures++;
};
const sw = readFileSync(new URL('../src/background/service-worker.js', import.meta.url), 'utf8');
const content = readFileSync(new URL('../src/content/content.js', import.meta.url), 'utf8');
const popup = readFileSync(new URL('../src/ui/popup.js', import.meta.url), 'utf8');
const proSrc = readFileSync(new URL('../src/shared/pro.js', import.meta.url), 'utf8');
const branch = /hayai/i.test(sw);
const siteAccess = await import(new URL('../src/shared/site-access.js', import.meta.url));

// ---------- A ----------
{
  const at = content.indexOf('const probeViewerMain = () => {');
  const seg = at >= 0 ? content.slice(at, at + 5200) : '';
  check('A viewer render requires main picture (viewerOnly/targeted)',
    at >= 0 && seg.includes('!!msg.viewerOnly || !!msg.targetedFrame'));
  check('A proven main painted even when thumbnail already replaced',
    seg.includes('stickReplacedImage(mainElNow, dataUrl)') &&
    seg.includes('replacedEl = mainElNow'));
  check('A main proof: file id / uid / run-start main / identity',
    seg.includes('driveViewerProvenNow()') &&
    seg.includes('mainElNow.dataset.ctUid === msg.uid') &&
    seg.includes('latestRunMainSrc') &&
    seg.includes('identityMatch(mainSrcNow, msg.srcUrl)'));
  check('A no proven main = miss, never done on thumbnail',
    seg.includes('driveMainMiss = true') &&
    content.includes('replaced = !!replacedEl && !driveMainMiss') &&
    content.includes('thumbnail paint alone is not done'));
  check('A confirm target is the main picture',
    content.indexOf('replaced = !!replacedEl && !driveMainMiss') <
    content.indexOf('replaced = await confirmReplaced(replacedEl, dataUrl, msg.srcUrl)'));
}

// ---------- B1 ----------
{
  // Debt helper: gated like the count, awaited.
  check('B1 recordQuotaDebt gated + awaited',
    sw.includes('async function recordQuotaDebt(entries, settings)') &&
    sw.includes('await recordPendingProUsage(entries)'));
  // Tier-1: debt before the cancel check that follows cache proof.
  const t1 = sw.indexOf('if (tier2Saved && typeof onWorkDone');
  check('B1 Tier-1 debt at cache proof, before cancel check',
    t1 >= 0 && sw.slice(t1, t1 + 220).includes('await onWorkDone()') &&
    sw.slice(t1, t1 + 260).includes('checkCancelled(runId)'));
  // Pre full: debt at stage-cache proof before first cancel check,
  // and at backstop proof; same entry counts.
  check('B1 pre debt at stage-cache proof before cancel check',
    sw.includes('stageSaved.inpaint === true && stageSaved.translate === true') &&
    sw.includes('quotaEntryPre = { key: imageUrl, w, h, incognito: await isIncognitoTab(sourceTabId) }') &&
    sw.includes('await recordQuotaDebt([quotaEntryPre], settings)'));
  check('B1 pre backstop debt + same entry rides count',
    sw.includes('hasTranslation && cacheProvenPre && !quotaDebtPre') &&
    sw.includes('countQuotaLogged([quotaEntryPre || { key: imageUrl, w, h, incognito: true') ); // round12 B2 fail-closed fallback
  check('B1 pre Tier-1 debt before cancel/count, incognito from source tab',
    sw.includes('await recordQuotaDebt([quotaEntryPre1], settings)') &&
    sw.includes('countQuotaLogged([quotaEntryPre1]') &&
    sw.includes('job.sourceTabId'));
  check('B1 pushDoneCountEntry returns debt promise (awaitable)',
    sw.includes('return recordPendingProUsage([entry]).catch') &&
    sw.includes('return pushDoneCountEntry(img)'));
  check('B1 main pipeline debt awaited at cache proof',
    sw.includes('if (cacheProven) await noteWorkDone()'));
  // Functional: incognito debt persisted hashed, counts once.
  const store = new Map();
  globalThis.chrome = { storage: { local: {
    get: async (k) => {
      const keys = Array.isArray(k) ? k : [k];
      const out = {};
      for (const key of keys) if (store.has(key)) out[key] = store.get(key);
      return out;
    },
    set: async (obj) => { for (const [k, v] of Object.entries(obj)) store.set(k, v); },
    remove: async (k) => { store.delete(k); },
  } } };
  const pro = await import(new URL('../src/shared/pro.js', import.meta.url));
  const entry = { key: 'https://example.com/round9-secret.jpg', w: 800, h: 1200, incognito: true };
  await pro.recordPendingProUsage([entry]);
  const pendText = JSON.stringify(store.get('ct-pro-usage-pending') || {});
  check('B1 incognito debt stored hashed, no raw URL',
    /incog2?:/.test(pendText) && !pendText.includes('round9-secret'));
  check('B1 debt counts exactly once', (await pro.addProUsageForImages([entry])) === 1);
  check('B1 same picture never double-counts', (await pro.addProUsageForImages([entry])) === 0);
}

// ---------- B2 ----------
{
  const { parseSchemeHostEntry, mergeSchemeHostEntries, sanitizeHost,
    displayHost, addMissingHosts, missingHostsForSite, clearMissingHosts,
    siteGrantOrigins } = siteAccess;
  check('B2 parse scheme entry',
    JSON.stringify(parseSchemeHostEntry('http://CDN.Example.com')) ===
    JSON.stringify({ host: 'cdn.example.com', scheme: 'http', entry: 'http://cdn.example.com' }));
  check('B2 bare entry stays bare (legacy unknown scheme)',
    parseSchemeHostEntry('cdn.example.com').scheme === '' &&
    parseSchemeHostEntry('cdn.example.com').entry === 'cdn.example.com');
  check('B2 sanitizeHost strips scheme, rejects userinfo',
    sanitizeHost('http://cdn.example.com') === 'cdn.example.com' &&
    sanitizeHost('http://evil.com@good.com') === null);
  check('B2 displayHost labels scheme entry by host/base',
    displayHost('http://i1.nhentai.net', 'www.nhentai.net') === '*.nhentai.net');
  check('B2 merge: scheme wins over bare, http+https both kept',
    JSON.stringify(mergeSchemeHostEntries(
      ['cdn.example.com', 'http://cdn.example.com', 'https://cdn.example.com', 'a.example'])) ===
    JSON.stringify(['http://cdn.example.com', 'https://cdn.example.com', 'a.example']));
  let st = addMissingHosts(null, 'example.com', ['http://cdn.example.com']);
  check('B2 recorded missing host keeps scheme',
    JSON.stringify(missingHostsForSite(st, 'example.com')) ===
    JSON.stringify(['http://cdn.example.com']));
  st = addMissingHosts(st, 'example.com', ['cdn.example.com']);
  check('B2 later bare record does not erase scheme',
    JSON.stringify(missingHostsForSite(st, 'example.com')) ===
    JSON.stringify(['http://cdn.example.com']));
  st = clearMissingHosts(st, 'example.com', ['cdn.example.com']);
  check('B2 grant clears every scheme entry for the host',
    missingHostsForSite(st, 'example.com').length === 0);
  const origins = siteGrantOrigins('example.com', ['http://cdn.example.com']);
  check('B2 scheme entry grants no bogus http host origin',
    origins.length > 0 && !origins.some(o => /\/\/http[./]/.test(o)) &&
    origins.some(o => o.includes('cdn.example.com')));
  check('B2 worker check returns scheme entries',
    sw.includes("const entry = scheme ? scheme + '://' + h : h"));
  check('B2 inventory tail recheck keeps scheme',
    sw.includes('parseSchemeHostEntry(h).scheme') && sw.includes("h + '/'"));
  check('B2 surface/record keeps scheme entries',
    sw.includes('mergeSchemeHostEntries(missingHosts || [])'));
  check('B2 capture/fallback grantHost carries scheme',
    sw.includes("imgScheme + '://' + imgHost") &&
    sw.includes("realScheme + '://' + realHost"));
  check('B2 popup recorded/grant merge populates schemes',
    popup.includes('const mergeSchemeEntry = (entry) => {') &&
    popup.includes('cachedImageHostSchemes.get(parsed.host).add(parsed.scheme)') &&
    popup.includes('mergeSchemeEntry(h)') &&
    popup.includes('mergeSchemeEntry(lastStatus.grantHost)'));
  check('B2 popup grant-row fallback checks the named scheme',
    popup.includes('const ghParsed = parseSchemeHostEntry(lastStatus.grantHost)') &&
    popup.includes('hasOriginAccess(gh, ghSchemes)'));
}

// ---------- B3 / C (branch) ----------
if (branch) {
  check('B3 UI context skips flush (main parity)',
    proSrc.includes("const uiContext = typeof location !== 'undefined'") &&
    proSrc.includes('/\\/src\\/ui\\//.test(location.pathname'));
  const dl = sw.indexOf('async function downloadAllMissingModels');
  const seg = dl >= 0 ? sw.slice(dl, dl + 2600) : '';
  check('C fresh Distil gate ANDed at download start',
    seg.includes('await includeDistilModels()') &&
    /distilManual \|\|/.test(seg));
  check('C manual scoped Distil download exception kept',
    seg.includes("source === 'manual'") && seg.includes("'ocr-distil'"));
} else {
  check('B3 main UI already skips flush', proSrc.includes('if (!uiContext) await flushPendingProUsage()'));
}

// ---------- D1 ----------
{
  const { pickRunImages } = siteAccess;
  const settled = Array.from({ length: 60 }, (_, i) => ({ src: 's' + i, uid: 's' + i }));
  const p1 = pickRunImages(settled, { cap: 50, manual: false,
    markerKind: () => 'noText', markerSeq: () => 1 });
  check('D1 settled-only listing reports zero work', p1.workCount === 0);
  const mixed = [...settled.slice(0, 10), { src: 'new', uid: 'new' }];
  const p2 = pickRunImages(mixed, { cap: 50, manual: false,
    markerKind: (im) => (im.uid === 'new' ? null : 'failed'), markerSeq: () => 1 });
  check('D1 unmarked picture counts as work', p2.workCount === 1);
  const p3 = pickRunImages(settled, { cap: 50, manual: true,
    markerKind: () => 'failed', markerSeq: () => 1 });
  check('D1 manual failed counts as work', p3.workCount === 60);
  check('D1 content reports tail + window',
    content.includes('lastInventoryTailEligible = tailEligible') &&
    content.includes('tailEligible: lastInventoryTailEligible') &&
    content.includes('windowOffset: lastInventoryWindowOffset') &&
    content.includes('windowHead: lastInventoryWindowHead'));
  check('D1 worker pages windows past no-work batch, bounded',
    sw.includes('while ((inv.inventoryTailEligible || 0) > 0 && !(inv.workCount > 0))') &&
    sw.includes('seenWindowOffsets.has(off)') &&
    sw.includes('Math.ceil(inv.inventoryWindowHead / 1000)') &&
    sw.includes('paging to the next inventory window'));
  check('D1 paging is auto-only, before first batch',
    sw.indexOf('paging to the next inventory window') <
    sw.indexOf('takeNewPipelineImages({ images, skippedDetail'));
}

// ---------- D2 ----------
{
  const count = (src, needle) => src.split(needle).length - 1;
  check('D2 realSrc reads data-lazy-srcset',
    content.includes('bestOf(im.dataset.lazySrcset)') &&
    content.includes("bestOf(im.getAttribute('data-lazy-srcset'))"));
  check('D2 stale check reads every srcset best incl. lazy',
    content.includes('srcsetBestUrl(ds.lazySrcset)') &&
    content.includes('bests.some(best =>'));
  check('D2 force-load skip/target read data-lazy-srcset',
    content.includes('im.dataset.lazySrcset || im.getAttribute(\'data-lazy-srcset\')'));
  check('D2 collector reads data-lazy-srcset (content + popup twin)',
    count(content, "attr(im, 'data-lazy-srcset')") >= 3 &&
    count(popup, "attr(im, 'data-lazy-srcset')") >= 3 &&
    count(content, "attr(src, 'data-lazy-srcset')") >= 2 &&
    count(popup, "attr(src, 'data-lazy-srcset')") >= 2);
  check('D2 picture-source values + poison attrs include lazy',
    content.includes("['srcset', 'data-srcset', 'data-lazy-srcset']") &&
    content.includes("'data-lazy-src', 'srcset', 'data-srcset', 'data-lazy-srcset'"));
  check('D2 pre-translate extract reads data-lazy-srcset',
    sw.includes("attr('data-srcset') || attr('data-lazy-srcset') || attr('srcset')"));
  check('D2 inventory host eligibility reads data-lazy-srcset',
    content.includes("(im.getAttribute('data-lazy-srcset') || '')"));
}

console.log(failures ? failures + ' FAILURES' : 'ALL PASS');
process.exit(failures ? 1 : 0);
