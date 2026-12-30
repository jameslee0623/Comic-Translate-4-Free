// Round-3 slices B+D HIGH regressions (both trees):
// 1. Quota identity keys (drive:/nhentai-cdn:/hath:/h:/incog:) were
//    not idempotent: stored keys re-normalized into different keys,
//    so the same finished picture counted again.
// 2. A translated-only tail host entered inventoryMissing: it
//    surfaced a grant ask for work already done and blocked the
//    page-done record.
// 3. Popup refreshSite cleared/overwrote cachedImageHosts before
//    its stale check: a slow stale refresh truncated the newer
//    refresh's grant list.
// 4. Fallback-tab hidden redirect host: the missing-host record
//    named the requested image host, never the real tab host, so
//    the popup grant row never highlighted it.
// 5. Pill Allow lost the manual single-picture scope (re-ran the
//    whole page) and granted picture hosts only, so the re-run
//    gate asked a second time for the page host.
// Run: node hidden-audit/round3-bd-grant-quota-test.mjs
import { readFileSync } from 'node:fs';

let failures = 0;
const check = (name, cond) => {
  console.log((cond ? 'PASS' : 'FAIL') + ' ' + name);
  if (!cond) failures++;
};
const src = (p) => readFileSync(new URL('../' + p, import.meta.url), 'utf8');
const sw = src('src/background/service-worker.js');
const content = src('src/content/content.js');
const popup = src('src/ui/popup.js');

// --- 1. quota identity idempotent + count twice counts once ---
const store = {};
globalThis.chrome = { storage: { local: {
  get: async (keys) => Object.fromEntries(
    (Array.isArray(keys) ? keys : [keys]).filter(k => k in store).map(k => [k, store[k]])),
  set: async (obj) => { Object.assign(store, obj); },
  remove: async (k) => { delete store[k]; },
} } };
const { proUsageKey, addProUsageForImages, getProUsageCount } =
  await import('../src/shared/pro.js');

const driveUrl = 'https://lh3.googleusercontent.com/u/0/d/FILEID123456=w1920';
const nhUrl = 'https://i3.nhentai.net/galleries/123/1.jpg';
const hathUrl = 'https://abc123.hath.network/h/filehash;keystamp=999/page.jpg';
const longData = 'data:image/png;base64,' + 'A'.repeat(4000);
for (const [name, url] of [['drive', driveUrl], ['nhentai-cdn', nhUrl],
    ['hath', hathUrl], ['long data (h:)', longData]]) {
  const key = proUsageKey(url);
  check(`quota ${name}: identity key is a fixed point (${key.slice(0, 24)}...)`,
    !!key && proUsageKey(key) === key);
}
for (const key of ['drive:FILEID123456', 'nhentai-cdn:/galleries/123/1.jpg',
    'hath:/h/filehash/page.jpg', 'hath-cdn:/h/filehash/page.jpg',
    'h:abc123:4000', 'incog:xyz:42', 'incog2:xyz:42']) {
  check(`quota stored key fixed point: ${key}`, proUsageKey(key) === key);
}
// Count the same pictures twice: second count adds nothing, and
// counting by the stored identity keys adds nothing either.
const entries = [
  { key: driveUrl }, { key: nhUrl }, { key: hathUrl }, { key: longData },
  { key: 'https://cdn.example.com/incog-page.jpg', incognito: true },
];
const first = await addProUsageForImages(entries);
const second = await addProUsageForImages(entries);
check('quota count twice: first counts 5, second counts 0',
  first === 5 && second === 0);
const storedKeys = (store['ct-pro-usage'] || {}).keys || [];
check('quota stored keys: 5 distinct, all fixed points',
  storedKeys.length === 5 && storedKeys.every(k => proUsageKey(k) === k));
const byIdentity = await addProUsageForImages(storedKeys.map(key => ({ key })));
const byIdentityIncog = await addProUsageForImages(
  storedKeys.filter(k => /^incog/.test(k)).map(key => ({ key, incognito: true })));
check('quota recount by identity keys adds 0',
  byIdentity === 0 && byIdentityIncog === 0);
check('quota total stays 5', (await getProUsageCount()) === 5);

// --- 2. translated-only hosts excluded from the grant inventory ---
check('content inventory: translated picture host excluded',
  content.includes('!wasTranslatedEl(im, src, im.dataset.ctOriginal)'));
check('content collector: translated picture skipped',
  content.includes("if (/^data:/i.test(liveSrc) && attr(im, 'data-ct-original')) return;"));
check('popup collector twin: translated picture skipped',
  popup.includes("if (/^data:/i.test(liveSrc) && attr(im, 'data-ct-original')) return;"));

// --- 3. popup refreshSite stale race ---
const refresh = popup.slice(popup.indexOf('async function refreshSite(settings) {'),
  popup.indexOf("$('cancelBtn').onclick"));
check('popup refresh: collects into a local list',
  refresh.includes('let foundHosts = [];') &&
  !refresh.includes('cachedImageHosts = [];'));
check('popup refresh: stale check before publishing the list',
  refresh.indexOf('if (stale()) return; // a newer refresh owns cachedImageHosts now') >= 0 &&
  refresh.indexOf('if (stale()) return; // a newer refresh owns cachedImageHosts now') <
    refresh.indexOf('cachedImageHosts = foundHosts;'));
check('popup refresh: stale check after missing-host storage await',
  /await chrome\.storage\.local\.get\(MISSING_HOSTS_KEY\);\s*\n\s*if \(stale\(\)\) return;/.test(refresh));

// --- 4. fallback-tab real tab host recorded + highlighted ---
check('sw fallback: real tab host from e.tabUrl',
  sw.includes("const realHost = hostOf((e && e.tabUrl) || '') || hostOf(imageUrl) || '';"));
check('sw fallback: surfaces real host (record + pill + popup highlight)',
  sw.includes('await surfaceMissingHosts(origTabId, [realHost],') &&
  sw.includes('{ pageUrl: sourceUrl, drivePre: quiet, runId }'));
check('sw fallback: no record of the requested image host remains',
  !sw.includes('recordMissingHost(imageUrl'));
check('sw fallback: grant host rides the error',
  sw.includes('e.grantHost = realHost;'));

// --- 5. pill Allow preserves scope + page host in one ask ---
check('sw broadcast: manual scope rides the grant payload',
  sw.includes('payload.grantSrcUrl = grant.srcUrl;') &&
  sw.includes('payload.grantUid = grant.uid;') &&
  sw.includes('payload.grantFrameId = grant.frameId;'));
check('content pill: scope carried into grant-image-host',
  content.includes('srcUrl: msg.grantSrcUrl') &&
  content.includes('...(grant.srcUrl ? { srcUrl: grant.srcUrl } : {})') &&
  content.includes('...(grant.uid ? { uid: grant.uid } : {})'));
check('sw pill grant: page host included in the one ask',
  sw.includes('? siteGrantOrigins(pageHost, grantHosts)'));
check('sw pill grant: manual scope re-runs the single picture',
  sw.includes('handleTranslateImage(tabId, scopeSrc, scopeUid || undefined,'));

console.log(failures ? failures + ' FAILURES' : 'ALL PASS');
process.exit(failures ? 1 : 0);
