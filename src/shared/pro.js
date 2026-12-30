// Freemium (Pro) with Dodo Payments license keys.
// Free: 40 images/day while any Pro feature is on (auto-translate,
// pre-translate). Engine failover is free, not a Pro feature — it is
// never gated. A translation is free only when both Pro features are
// off. Pro: unlimited, unlocked by a Dodo license key.
// One image counts as one, whatever its height (long strips are 1:1).
// Dodo's license endpoints are public (no API key), so the extension calls
// them directly. The business_id check at activation stops a key bought
// from any other Dodo seller from unlocking Pro here.

export const PRO_FREE_DAILY_LIMIT = 40;

// A long strip counts as ONE image (1:1), not as the pages it spans.
// James's order 2026-11-25: height alone overcounts — an Asurascans
// strip 900x16000px counted as 12 pages, so one 18-image chapter cost
// 126 of the 40/day free limit, and those strips carry little text.
// One image = one count, whatever its height. PRO_PAGE_RATIO and the
// w/h arguments stay so the rule can come back later if needed.
export const PRO_PAGE_RATIO = 1.5;

export function pagesForImage(w, h) {
  return 1;
}

// --- Dodo setup: James fills these in after creating the Pro product ---
// DODO_BUSINESS_ID: the business id shown in the Dodo dashboard.
// DODO_CHECKOUT_URL: the checkout link for the Pro subscription product.
// DODO_PORTAL_URL: the Dodo Customer Portal (unified, customer.dodopayments.com).
// A subscriber opens it, enters their email, and gets a sign-in link to
// manage their subscription — including changing plans (monthly <-> annual)
// and entering a discount code there. Plan changes need "Allow Subscription
// Updates" on in the Dodo dashboard (Settings -> Subscriptions, off by default).
export const DODO_BUSINESS_ID = 'bus_0NshEEgPyJXea5YDdtX1N';
export const DODO_CHECKOUT_URL = 'https://checkout.dodopayments.com/buy/pdc_0NshS3ePj2aiNr7Cj03d9';
export const DODO_PORTAL_URL = 'https://customer.dodopayments.com';
export const DODO_ACTIVATE_URL = 'https://live.dodopayments.com/licenses/activate';
export const DODO_VALIDATE_URL = 'https://live.dodopayments.com/licenses/validate';
export const DODO_DEACTIVATE_URL = 'https://live.dodopayments.com/licenses/deactivate';
// Pro product ids accepted at activation. Dodo's activate response carries
// the key's product as product.product_id. James (2026-11-26): the
// collection id covers the 2 paid plans, so it stays in the list; the two
// paid single-product ids are a safety net in case Dodo returns the single
// product id for a paid key instead of the collection id; the free product
// is outside the collection but its keys unlock Pro for James and his
// friends, so it is listed too. A key for any other product of the same
// business must not unlock Pro.
export const DODO_PRODUCT_IDS = [
  'pdc_0NshS3ePj2aiNr7Cj03d9', // Pro collection (monthly + annual) — checkout URL
  'pdt_0NshpHpVeof17P0j3FQc3', // free product, for James and his friends
  'pdt_0NshP40zDKoQGS0LmrNzw', // Pro Annual
  'pdt_0NshOPdURVUBjPoj1CLMA', // Pro Monthly
];

// Dodo fetch timeout (15 s, matching a third-party Dodo client's default;
// the SDKs default to 60 s). All three license calls use it — before this
// fix none of them had any timeout, so a hung connection left the Options
// button stuck on "activating…" and validate promises never settled.
// Back-off after a failed validate: retry at most once per hour, not on
// every auto/pre run, so a Dodo outage is not hammered by retries.
export const DODO_FETCH_TIMEOUT_MS = 15000;
export const PRO_VALIDATE_ERROR_BACKOFF_MS = 60 * 60 * 1000;
// Cap on honouring a 429 Retry-After (activate/deactivate retry once).
export const DODO_RETRY_AFTER_CAP_MS = 60000;
// Cross-context activation claim lifetime (2026-12-14 audit L6;
// reaudit UI-5 headroom). Inner worst case: first attempt fetch
// (15s timeout) + max Retry-After wait (60s cap) + second attempt
// fetch (15s) + one seat-release call (15s) = 105s. The claim also
// has to cover what surrounds that: claim acquire + read-back,
// dynamic import of settings.js, save + read-back, and hidden-tab
// timer throttling stretching the Retry-After sleep (a backgrounded
// Settings tab's timers are clamped, so a 60s sleep can take
// materially longer than 60s of wall time). Headroom = one more
// Retry-After cap (60s) for that stretch + the storage/import
// steps: TTL = 3*15s + 2*60s = 165s. A claim older than that
// belongs to a crashed/closed page and may be taken over; the cost
// of the headroom is only that a crashed claim blocks a retry for
// up to 165s instead of expiring mid-activation and letting a
// second page burn a second seat.
export const PRO_ACTIVATION_CLAIM_TTL_MS =
  DODO_FETCH_TIMEOUT_MS * 3 + DODO_RETRY_AFTER_CAP_MS * 2;

// How long a successful validation stays trusted before re-checking (24h).
export const PRO_VALID_TTL_MS = 24 * 60 * 60 * 1000;

const USAGE_KEY = 'ct-pro-usage'; // { date: 'YYYY-MM-DD', count: N, keys: [] }
const USAGE_PENDING_KEY = 'ct-pro-usage-pending'; // { date, keys: [] } quota debt after a failed count write

// Local date, YYYY-MM-DD. Pure function of a Date, so the harness can test it.
export function dateStr(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

// Counting identity for one image (2026-12-14 audit M2). Callers pass
// raw img.src, which can be a multi-MB data: URL (one such key made
// every later count write fail storage quota, silently, forever) or a
// signed URL whose query changes per visit (same picture counted
// again). Normalize: http(s) URLs count by origin+path (query/fragment
// dropped — signed-URL tokens live there; the tradeoff is that a site
// distinguishing images only by query counts them once, in the user's
// favour), and anything still long (data:/blob:/huge path) counts by
// a short content hash. Stored keys are therefore always bounded.
// 'token' is not volatile by itself (?token=page1/page2 distinct);
// stripped only in a signed context, like 'auth'. Same sets as
// SW picIdentityKey / content imageIdentity.
const VOLATILE_Q = new Set(['w','h','width','height','size','quality','expires','signature','sig','policy','key-pair-id','auditcontext','utm_source','utm_medium','utm_campaign','awsaccesskeyid','googleaccessid','hdnea','hdntl','hdnts','__gda__','__token__','imwidth','imheight','imdensity','imformat','impolicy','ixlib','keystamp']);
const AZURE_SAS_Q = new Set(['sv','ss','srt','sp','se','st','spr','sr','si','sip','ses','sdd','skoid','sktid','skt','ske','sks','skv']);
// Imgix delivery params only; content-defining crop/fp-*/blend/
// txt/mask/rot/flip/orient/trim stay in identity.
const IMGIX_Q = new Set(['fit','auto','fm','format','dpr','ar','q','sat','bri','con','exp','gam','sharp','blur','px','palette','colors','cs','chromasub','dl','dpi','fill','fill-color','invert','nr','nrs','bg','s','usm','usmrad','vib','high','shad','lossless','min-w','min-h','max-w','max-h']);
function stableQuery(u) {
  const host = u.hostname.toLowerCase();
  // Azure SAS / Akamai / imgix volatile params: SAS names are short
  // and generic (st/se/sp), imgix rendering names too (fit/auto/s),
  // so those sets only drop on their own hosts / signatures. Akamai
  // token names (hdnea/__gda__/imwidth) are distinctive anywhere.
  const azure = /(^|\.)(blob\.core\.windows\.net|azureedge\.net|azurefd\.net)$/.test(host) ||
    (u.searchParams.has('sig') && u.searchParams.has('sv'));
  const imgix = host.endsWith('.imgix.net') || u.searchParams.has('ixlib');
  const signed = azure || imgix || [...u.searchParams.keys()].some(k => { const lk = k.toLowerCase(); return ['expires','signature','sig','policy','key-pair-id','hdnea','hdntl','hdnts','__token__','__gda__','awsaccesskeyid','googleaccessid'].includes(lk) || lk.startsWith('x-amz-') || lk.startsWith('x-goog-'); });
  const p = [...u.searchParams].filter(([k]) => {
    const lk = k.toLowerCase();
    return !((lk === 'auth' || lk === 'token') && signed) && !VOLATILE_Q.has(lk) && !lk.startsWith('utm_') &&
      !lk.startsWith('x-amz-') && !lk.startsWith('x-goog-') &&
      !(azure && AZURE_SAS_Q.has(lk)) && !(imgix && IMGIX_Q.has(lk));
  }).sort();
  return p.length ? '?' + new URLSearchParams(p).toString() : '';
}
function picIdentityKey(url) {
  const raw = String(url || '');
  if (!raw) return '';
  try {
    let u = null;
    let relative = false;
    try { u = new URL(raw); } catch { u = new URL(raw, 'https://relative.invalid'); relative = true; }
    const host = u.hostname.toLowerCase();
    const google = /(^|\.)google(?:usercontent)?\.com$/i.test(host);
    const fid = google && /\/(?:d|drive-usercontent)\/([A-Za-z0-9_-]{10,})/.exec(u.pathname);
    if (fid) return 'drive:' + fid[1];
    let path = u.pathname;
    if (/^i\d+\.nhentai\.net$/i.test(host)) return 'nhentai-cdn:' + path;
    if (host === 'hath.network' || host.endsWith('.hath.network')) {
      // H@H: random per-visit subdomains + port, expiring keystamp
      // path segment. Identity is the stable path under hath.network
      // with keystamp removed (fileindex/xres kept).
      path = path.split('/').map(seg => seg.split(';')
        .filter(part => !/^keystamp=/i.test(part)).join(';')).filter(Boolean).join('/');
      return 'hath-cdn:/' + path + stableQuery(u);
    }
    let origin = u.origin;
    if (google) {
      // googleusercontent size suffix (=s1600, =w800-h600-...) is a
      // variant marker, not identity (content copy already strips).
      path = path.replace(/=[^/]*$/, '');
      origin = origin.replace('lh3.google.com', 'lh3.googleusercontent.com');
    }
    return relative ? path + stableQuery(u) : origin + path + stableQuery(u);
  } catch { return raw.split('#')[0]; }
}
export function proUsageKey(raw) {
  const s = String(raw || '');
  if (!s) return '';
  let key = s;
  // Already-normalized identity keys are fixed points. Stored and
  // pending keys are re-normalized on every count/read, and parsing
  // 'drive:<id>' / 'nhentai-cdn:/...' / 'hath-cdn:/...' / 'h:...' /
  // 'incog2:...' as a relative URL mangled it into a different key —
  // the same finished picture then counted again. (hath: / incog:
  // are the main/legacy spellings; keys of either form must stay
  // fixed too.) An overlong identity key still hashes below, over
  // the whole string, so stored keys stay bounded.
  const identityKey = /^(?:drive|nhentai-cdn|hath|hath-cdn|h|incog|incog2):/.test(s);
  if (identityKey && s.length <= 512) return s;
  if (!identityKey && !/^(data|blob):/i.test(s) && !/^https?:\/\//i.test(s)) {
    // Relative lazy URL: same stable-query identity as the
    // absolute form (path + stable query, no origin to name), so
    // ?token=page1 / ?token=page2 stay distinct and size variants
    // still merge — parity with SW/content identity.
    try {
      const u = new URL(s, 'https://relative.invalid');
      key = u.pathname + stableQuery(u);
    } catch { /* unparsable: fall through to the length bound */ }
  }
  if (/^https?:\/\//i.test(s)) {
    // One identity function for quota + render (picIdentityKey above):
    // hath keystamp / google size suffix / SAS / imgix variants must
    // count once, same as they render once.
    try { key = picIdentityKey(s); } catch { /* unparsable: length bound */ }
  }
  if (key.length <= 512) return key;
  // cyrb53: counting identity only — a collision makes one image free,
  // it can never overcount or break storage.
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < key.length; i++) {
    const ch = key.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 'h:' + (h2 >>> 0).toString(36) + (h1 >>> 0).toString(36) + ':' + key.length;
}

// In-memory copy of today's pending quota keys. The persisted
// record below is the durable copy; this covers a storage failure
// that also blocks the pending write, for this worker's lifetime.
let proUsagePendingMemory = new Map(); // key -> pages
let proUsagePendingDate = '';

// Today's free usage count (0 when the stored date is not today).
// A storage READ failure fails CLOSED (2026-12-14 audit M2): the old
// catch returned 0, so broken storage meant unlimited free auto/pre
// with no trace. Returning the limit blocks the gate until storage
// works again, and the failure is logged, never silent.
export async function getProUsageCount() {
  try {
    const stored = await chrome.storage.local.get([USAGE_KEY, USAGE_PENDING_KEY]);
    const rec = stored[USAGE_KEY];
    const today = dateStr();
    const count = (rec && rec.date === today && Number.isFinite(rec.count))
      ? Math.max(0, rec.count) : 0;
    // Quota debt from a failed count write still counts at the gate:
    // the picture finished, so a later cache serve must not make it
    // free forever just because the first write failed. Pending keys
    // already in the main record are not added twice.
    const counted = new Set((rec && rec.date === today && Array.isArray(rec.keys) ? rec.keys : [])
      .map(k => proUsageKey(k)).filter(Boolean));
    const pend = stored[USAGE_PENDING_KEY];
    const pendingMap = new Map();
    const notePending = (rawKey, rawPages) => {
      const key = proUsageKey(rawKey);
      if (!key) return;
      const pages = Number.isFinite(rawPages) && rawPages > 0 ? rawPages : 1;
      pendingMap.set(key, Math.max(pendingMap.get(key) || 0, pages));
    };
    if (pend && pend.date === today && Array.isArray(pend.keys)) {
      for (const item of pend.keys) {
        if (Array.isArray(item)) notePending(item[0], item[1]);
        else notePending(item, 1);
      }
    }
    if (proUsagePendingDate === today) {
      for (const [key, pages] of proUsagePendingMemory) notePending(key, pages);
    }
    let debt = 0;
    for (const [k, pages] of pendingMap) if (!counted.has(k)) debt += pages;
    // Cap the display at the daily limit: a count stored before the
    // 1.7.52 write cap can already be over 50 (54/50), and the display
    // must never show an impossible number.
    return Math.min(count + debt, PRO_FREE_DAILY_LIMIT);
  } catch (e) {
    try { console.warn('[ct] pro usage read failed, failing closed:', String((e && e.message) || e).slice(0, 120)); } catch {}
    return PRO_FREE_DAILY_LIMIT;
  }
}

// True when any Pro feature is enabled: auto-translate or pre-translate.
// Only finished auto/pre-translate pictures count toward the free daily
// quota; manual translation is always free and unlimited (2026-12-14
// audit H1 — the old gate counted manual runs while a feature was on).
// Engine failover is free, not a Pro feature, so it never counts here.
export function anyProFeatureOn(settings) {
  if (!settings) return false;
  return !!settings.autoTranslateOnLoad
    || !!settings.pretranslateNextPage;
}

// Add finished auto/pre-translate images to today's count — distinct
// images only, by URL. A re-translation of the same image is free, so the
// quota matches the cache's distinct-image count. A cancelled run never
// reaches here (it throws before counting). Returns new images counted.
// SC-6 (2026-12-01): serialised through a module-level promise chain, the
// same pattern as settingsWriteChain — the old unserialised
// read-modify-write lost counts when a foreground run and a pre-translate
// job finished at the same moment (both read count=10, both wrote 11).
// The chain is per-JS-context; both callers live in the service worker,
// so they share this chain.
let proUsageChain = Promise.resolve();
// onResult (optional): called once with the outcome — { added, total }
// on a count, { added: 0, total, reason } when nothing was added
// (already counted today / write failed / nothing countable). The
// service worker turns it into a diag log line: before this, a count
// that did not move (distinct-URL rule, write failure) left no trace
// anywhere the user can copy (2026-12-17 quota investigation).
// Normalize count entries to { key, pages }: URL string, or
// { key/url/src, w, h, incognito?, cached? }. Incognito keys are
// hashed here, before anything is persisted (round7 B3).
function usageEntryList(entries) {
  return (Array.isArray(entries) ? entries : [entries])
    .map(e => {
      if (typeof e === 'string') {
        const key = proUsageKey(e);
        return key ? { key, pages: 1 } : null;
      }
      if (e && typeof e === 'object') {
        // Cache serves never count (2026-12-14 audit L21): a picture
        // served from the page cache did no new translation work
        // today. The service worker already excludes cache hits from
        // its counting entries; honouring an explicit cached flag
        // here makes the rule part of this module's contract, so a
        // future caller passing cache hits cannot charge quota.
        if (e.cached) return null;
        let key = proUsageKey(e.key || e.url || e.src || '');
        // Already an incognito identity: wrapping it again would
        // mint a new key for the same picture and recount it.
        if (e.incognito && key && !/^incog2?:/.test(key)) {
          // Incognito pictures never store their URL: cyrb53 hash
          // (same strength as the long-key hash above — the old
          // 32-bit djb2 collided across distinct pictures, making
          // later ones free). The incog2: namespace cannot collide
          // with a normal key (origin+path, drive:, nhentai-cdn:,
          // h:) or a crafted data: key. Old incog: keys stay in
          // the set untouched; an incognito picture counted under
          // the old hash may count once more today.
          let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
          for (let i = 0; i < key.length; i++) {
            const ch = key.charCodeAt(i);
            h1 = Math.imul(h1 ^ ch, 2654435761);
            h2 = Math.imul(h2 ^ ch, 1597334677);
          }
          h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
          h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
          key = 'incog2:' + (h2 >>> 0).toString(36) + (h1 >>> 0).toString(36) + ':' + key.length;
        }
        if (!key) return null;
        return { key, pages: pagesForImage(e.w, e.h) };
      }
      return null;
    })
    .filter(Boolean);
}
export function addProUsageForImages(entries, onResult) {
  const report = (r) => { try { if (onResult) onResult(r); } catch {} };
  // Each entry is a URL string (counts as 1 image) or { key/url/src, w, h }
  // (counts as 1 image — long strips are 1:1, see pagesForImage).
  // Distinct images only: a re-translation of the same URL is free.
  const list = usageEntryList(entries);
  const w = proUsageChain.then(() => countProUsageKeysLocked(list, report));
  proUsageChain = w.then(() => {}, () => {});
  return w;
}

// Persist / clear today's pending quota keys. Memory is updated first,
// so even when storage itself is the failure, this worker keeps the
// debt and the gate counts it (getProUsageCount). The persisted copy
// survives a worker restart and is retried distinct-once: keys already
// in the main record never add again.
async function writeProUsagePending(today, entries, memoryOnly = false) {
  proUsagePendingDate = today;
  proUsagePendingMemory = new Map(entries);
  // Memory only when the stored debt could not be READ (round5
  // B3): overwriting/clearing it with only the keys this attempt
  // knows would destroy the unread debt and make those pictures
  // free. The stored copy stays for the next attempt to merge.
  if (memoryOnly) return;
  try {
    if (proUsagePendingMemory.size) {
      await chrome.storage.local.set({ [USAGE_PENDING_KEY]: { date: today, keys: [...proUsagePendingMemory].slice(-200) } });
    } else {
      await chrome.storage.local.remove(USAGE_PENDING_KEY);
    }
  } catch { /* memory copy above still holds the debt for this worker */ }
}
async function readProUsagePending(today) {
  const entries = new Map(proUsagePendingDate === today ? proUsagePendingMemory : []);
  let readOk = false;
  try {
    const stored = await chrome.storage.local.get(USAGE_PENDING_KEY);
    const pend = stored[USAGE_PENDING_KEY];
    if (pend && pend.date === today && Array.isArray(pend.keys)) {
      for (const item of pend.keys) {
        const rawKey = Array.isArray(item) ? item[0] : item;
        const rawPages = Array.isArray(item) ? item[1] : 1;
        const key = proUsageKey(rawKey);
        if (!key) continue;
        const pages = Number.isFinite(rawPages) && rawPages > 0 ? rawPages : 1;
        entries.set(key, Math.max(entries.get(key) || 0, pages));
      }
    }
    readOk = true;
  } catch { /* memory copy is the fallback; readOk stays false */ }
  return { entries, readOk };
}
// Persist finished pictures as pending quota debt the moment their
// work is done (round7 B3), before the run-end count: the entries
// used to live only in the run's memory, so a worker death mid-run
// lost them and the cache-served retry counted zero forever. The
// next count/gate flush lands the debt distinct-once (a key the
// run-end count already landed is dropped, never double-counted).
// Serialized on the same chain as counts; a read failure keeps the
// stored debt untouched (memory only), like the count path.
export function recordPendingProUsage(entries) {
  const list = usageEntryList(entries);
  if (!list.length) return Promise.resolve(0);
  const w = proUsageChain.then(async () => {
    const today = dateStr();
    const { entries: pending, readOk } = await readProUsagePending(today);
    for (const { key, pages } of list) {
      pending.set(key, Math.max(pending.get(key) || 0, pages || 1));
    }
    await writeProUsagePending(today, pending, !readOk);
    return pending.size;
  });
  proUsageChain = w.then(() => {}, () => {});
  return w;
}
// One count attempt, chain held by the caller. New entries merge with
// pending debt from an earlier failed write, so a retry that arrives
// as a cache serve (no new entries) still lands the old count exactly
// once instead of the picture becoming free forever.
async function countProUsageKeysLocked(list, report) {
  const today = dateStr();
  const { entries: pending, readOk: pendingReadOk } = await readProUsagePending(today);
  const all = new Map();
  for (const [key, pages] of pending) all.set(key, pages);
  for (const { key, pages } of list) all.set(key, Math.max(all.get(key) || 0, pages || 1));
  let rec = null;
  try {
    const stored = await chrome.storage.local.get(USAGE_KEY);
    rec = stored[USAGE_KEY];
  } catch (e) {
    await writeProUsagePending(today, all, !pendingReadOk);
    try { console.warn('[ct] pro usage write failed:', String((e && e.message) || e).slice(0, 120)); } catch {}
    report({ added: 0, reason: 'count write failed: ' + String((e && e.message) || e).slice(0, 120) });
    return -1;
  }
  let count = 0;
  let keySet = new Set();
  if (rec && rec.date === today) {
    count = Number.isFinite(rec.count) ? Math.max(0, rec.count) : 0;
    // Self-heal a poisoned record (2026-12-14 audit M2): keys stored
    // before proUsageKey existed can be multi-MB data: URLs that make
    // every write fail. Re-normalize stored keys on read so the next
    // write is bounded and succeeds again.
    keySet = new Set((Array.isArray(rec.keys) ? rec.keys : [])
      .map(k => proUsageKey(k)).filter(Boolean));
  }
  const fresh = [...all.entries()].filter(([key]) => !keySet.has(key));
  if (!fresh.length) {
    if (pending.size) await writeProUsagePending(today, [], !pendingReadOk);
    report({ added: 0, total: Math.min(count, PRO_FREE_DAILY_LIMIT),
      reason: list.length || pending.size ? 'already counted today (same picture)' : 'nothing countable (cache serve or empty)' });
    return 0;
  }
  let added = 0;
  for (const [key, pages] of fresh) { keySet.add(key); added += pages; }
  // Bound the stored keys (the daily limit is 40, so 200 is generous).
  // Cap the stored count at the daily limit too: a run that finishes
  // past the limit used to push it to 41/40, 42/40, ... and the
  // display showed an impossible number.
  const keysArr = [...keySet].slice(-200);
  const total = Math.min(count + added, PRO_FREE_DAILY_LIMIT);
  try {
    await chrome.storage.local.set({ [USAGE_KEY]: { date: today, count: total, keys: keysArr } });
  } catch (e) {
    // Never silent, and never lost: the uncounted keys persist as
    // pending debt and the next gate / count / cache serve retries
    // them. The old code returned -1 into run memory only; the retry
    // cache-served, counted nothing, and the picture was free forever.
    await writeProUsagePending(today, fresh, !pendingReadOk);
    try { console.warn('[ct] pro usage write failed:', String((e && e.message) || e).slice(0, 120)); } catch {}
    report({ added: 0, reason: 'count write failed: ' + String((e && e.message) || e).slice(0, 120) });
    return -1; // distinguishable failure: caller keeps entries / not done
  }
  if (pending.size) await writeProUsagePending(today, [], !pendingReadOk);
  report({ added, total });
  return added;
}
// Retry pending quota debt without new work (cache serve, manual run,
// gate check). Manual pictures themselves never count; this only lands
// debt an earlier finished auto/pre picture already owed. Pro active
// or both features off: debt waits, it is not forgiven or charged.
export function flushPendingProUsage(settings, onResult) {
  const report = (r) => { try { if (onResult) onResult(r); } catch {} };
  // Round9 B3 (main parity): a UI context (Options/popup) must
  // never flush-write quota — the usage chain is per-JS-context,
  // so a UI flush raced the worker's count/flush and could lose
  // or overwrite quota state. The worker flushes on its next
  // gate/count; getProUsageCount already counts pending debt
  // read-only, so the UI gate/display stays true.
  const uiContext = typeof location !== 'undefined' &&
    /\/src\/ui\//.test(location.pathname || '');
  if (uiContext) return Promise.resolve(0);
  if (!settings || proIsActive(settings) || !anyProFeatureOn(settings)) return Promise.resolve(0);
  const w = proUsageChain.then(() => countProUsageKeysLocked([], report));
  proUsageChain = w.then(() => {}, () => {});
  return w;
}

// Pro is active when a license key + instance are stored and the last
// validation said valid. No network here, so the hot path (auto-translate)
// never blocks on Dodo. A stale check only triggers a background re-check;
// it does not turn Pro off by itself.
export function proIsActive(settings) {
  if (!settings || !settings.proLicenseKey || !settings.proInstanceId) return false;
  return settings.proActive === true;
}

// A stored Pro timestamp, sanity-checked (2026-12-14 audit M5): a
// future stamp (clock set forward during activation/validation, then
// corrected, or a corrupt value) made Date.now() - last negative, so
// revalidation and the error back-off were suppressed for as long as
// the skew — a cancelled subscription could stay Pro for months. A
// future stamp is untrustworthy, so it reads as "never": validation
// is due now, and no back-off applies. The next successful validate
// overwrites the stamp with a sane one. (A few seconds of honest
// clock skew costs at most one extra validate call, which the
// back-off then bounds.)
export function saneProTimestamp(v) {
  const n = Number(v) || 0;
  return (n > 0 && n <= Date.now()) ? n : 0;
}

// True when a re-validation is due (last check older than 24h).
export function proCheckDue(settings) {
  if (!settings || !settings.proLicenseKey || !settings.proInstanceId) return false;
  const last = saneProTimestamp(settings.proLastCheck);
  return Date.now() - last >= PRO_VALID_TTL_MS;
}

// Can auto-translate / pre-translate run now? Pro always; free while under
// the daily limit. Returns { ok, pro, used, limit }.
export async function canAutoOrPre(settings) {
  if (proIsActive(settings)) return { ok: true, pro: true };
  // Land pending quota debt before gating, so a failed count write
  // cannot keep passing the gate on a stale zero.
  await flushPendingProUsage(settings).catch(() => -1);
  const used = await getProUsageCount();
  if (used < PRO_FREE_DAILY_LIMIT) return { ok: true, pro: false, used, limit: PRO_FREE_DAILY_LIMIT };
  return { ok: false, pro: false, used, limit: PRO_FREE_DAILY_LIMIT };
}

// Remaining free images today (2026-12-14 audit M1). canAutoOrPre is
// only a start gate: at 39/40 a 200-image chapter passes and finishes
// entirely, because counting happens after the run. Whether a run
// should stop mid-chapter at the limit is the owner's UX decision
// (flagged to him 2026-12-14, not yet decided) — do NOT wire a
// mid-run stop without that decision. This helper is verified
// correct and kept ready: Pro -> remaining Infinity; free ->
// limit - used (fail-closed usage read gives remaining 0).
export async function getProQuotaState(settings) {
  if (proIsActive(settings)) return { pro: true, used: 0, limit: PRO_FREE_DAILY_LIMIT, remaining: Infinity };
  const used = await getProUsageCount();
  return { pro: false, used, limit: PRO_FREE_DAILY_LIMIT, remaining: Math.max(0, PRO_FREE_DAILY_LIMIT - used) };
}

// --- Dodo helpers (audit 3d) ---

function dodoSleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

function dodoLog(line) {
  try { console.warn('[ct] dodo ' + line); } catch {}
}

// One Dodo POST with a 15 s timeout covering headers AND body
// (2026-12-14 audit M6): the old code cleared the timer when fetch()
// resolved, so a body that stalled after headers hung activation /
// validation forever past the documented timeout. The body text is
// read here, inside the timeout, and returned on a small
// Response-shaped object ({status, ok, url, headers, text()}) —
// every caller only ever used those fields. Throws on network
// failure or abort; callers tell them apart via e.name ===
// 'AbortError'. An abort mid-body is ambiguous for activation
// exactly like a lost response, and lands in the same path.
async function dodoFetch(url, body) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), DODO_FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    let text = '';
    try { text = await res.text(); } catch (e) {
      // An abort (timeout) must propagate; any other body-read failure
      // is reported downstream as an unreadable body, like before.
      if (e && e.name === 'AbortError') throw e;
      text = '';
    }
    return {
      status: res.status,
      ok: res.ok,
      url: res.url,
      headers: res.headers,
      text: async () => text,
    };
  } finally { clearTimeout(timer); }
}

// True when the response really came from Dodo's live host. fetch follows
// redirects silently, so a redirect to a marketing/login page would
// otherwise surface only as a confusing JSON-parse failure downstream.
function dodoUrlOk(res) {
  const url = typeof res.url === 'string' ? res.url : '';
  // An empty url means the environment did not report one — nothing to
  // check, so do not fail the call on that alone.
  return !url || url.startsWith('https://live.dodopayments.com/');
}

function dodoIsJson(res) {
  const ct = (res.headers && res.headers.get) ? (res.headers.get('Content-Type') || '') : '';
  return String(ct).toLowerCase().includes('application/json');
}

// Read a body as JSON, but never parse it as JSON without checking
// Content-Type first — an HTML error page must be reported as an
// unexpected page, not as "bad response". Returns
// { ok: true, data } or { ok: false, reason: 'not-json'|'empty'|'parse' }.
async function dodoReadJson(res) {
  if (!dodoIsJson(res)) return { ok: false, reason: 'not-json' };
  let text;
  try { text = await res.text(); } catch { return { ok: false, reason: 'parse' }; }
  if (!text || !text.trim()) return { ok: false, reason: 'empty' };
  try { return { ok: true, data: JSON.parse(text) }; } catch { return { ok: false, reason: 'parse' }; }
}

// Best-effort read of a Dodo error body: { code, message } when the body
// is JSON, {} otherwise. Never throws.
async function dodoReadError(res) {
  const r = await dodoReadJson(res);
  if (!r.ok || !r.data || typeof r.data !== 'object') return {};
  return {
    code: typeof r.data.code === 'string' ? r.data.code : '',
    message: typeof r.data.message === 'string' ? r.data.message
      : (typeof r.data.error === 'string' ? r.data.error : ''),
  };
}

// Retry-After in ms (seconds or an HTTP date), or null when absent /
// unparsable. Dodo sends Retry-After >= 1 s on 429.
function dodoRetryAfterMs(res) {
  const v = (res.headers && res.headers.get) ? res.headers.get('Retry-After') : null;
  if (v == null) return null;
  const s = String(v).trim();
  const secs = Number(s);
  if (Number.isFinite(secs) && secs >= 0) return secs * 1000;
  const dateMs = Date.parse(s);
  if (Number.isFinite(dateMs)) return Math.max(0, dateMs - Date.now());
  return null;
}

// Release a seat created by an activation we are about to reject (wrong
// business, wrong product, unparsable body). Best-effort only: returns
// true when Dodo confirmed the release, false otherwise. Never throws,
// never touches local settings — the key was never stored.
async function dodoReleaseSeat(licenseKey, instanceId) {
  if (!licenseKey || !instanceId) return false;
  try {
    const res = await dodoFetch(DODO_DEACTIVATE_URL, { license_key: licenseKey, license_key_instance_id: String(instanceId) });
    const ok = !!res && res.status >= 200 && res.status < 300;
    dodoLog('release seat ' + (ok ? 'ok' : 'failed (HTTP ' + (res && res.status) + ')') + ' instance ' + String(instanceId).slice(0, 12));
    return ok;
  } catch (e) {
    dodoLog('release seat failed: ' + String((e && e.message) || e).slice(0, 80));
    return false;
  }
}

// The instance id in a successful activate body. Dodo's docs list it as
// `id` ("lki_…"); older code read only license_key_instance_id /
// instance_id, which the docs never list — so a docs-shaped body fell
// through to "no instance id" while the seat was already burned.
function dodoInstanceId(data) {
  if (!data || typeof data !== 'object') return '';
  return String(data.id || data.license_key_instance_id || data.instance_id || '');
}

// --- Concurrent-activation guard (2026-12-14 audit L6) ---
// The Options button disable is per-page: the same key activated in
// two Settings windows at once created two Dodo instances, one
// overwritten locally, seat leaked. One activation at a time per
// device, enforced across contexts:
//  - Web Locks (navigator.locks) where available: exact, same-origin
//    extension pages share the lock; ifAvailable so the second page
//    fails fast with a clear message instead of queueing a second
//    seat-burning activation behind the first.
//  - Otherwise a storage claim with expiry (PRO_ACTIVATION_CLAIM_TTL_MS,
//    derived above from the Dodo timeouts): read, write own token,
//    read back — the loser of a simultaneous write sees the winner's
//    token and backs out. Storage has no compare-and-swap, so this
//    narrows the race to the read-back window rather than closing it
//    mathematically; Web Locks is the exact path where present.
//  - A same-context in-flight flag covers double calls in one page.
// The claim stores no license key — only a random token + expiry.
const ACTIVATION_CLAIM_KEY = 'ct-pro-activation-claim';
let activationInFlight = false;

async function acquireActivationClaim() {
  try {
    const stored = await chrome.storage.local.get(ACTIVATION_CLAIM_KEY);
    const claim = stored && stored[ACTIVATION_CLAIM_KEY];
    if (claim && Number(claim.expiresAt) > Date.now()) return null; // held
    const token = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
    await chrome.storage.local.set({
      [ACTIVATION_CLAIM_KEY]: { token, expiresAt: Date.now() + PRO_ACTIVATION_CLAIM_TTL_MS },
    });
    const back = await chrome.storage.local.get(ACTIVATION_CLAIM_KEY);
    const mine = back && back[ACTIVATION_CLAIM_KEY];
    return (mine && mine.token === token) ? token : null;
  } catch {
    // Storage itself is broken: the activation save will fail (and
    // the seat be released) on its own; do not misreport that as
    // "already in progress". '' = proceed without a claim.
    return '';
  }
}

async function releaseActivationClaim(token) {
  if (!token) return;
  try {
    const stored = await chrome.storage.local.get(ACTIVATION_CLAIM_KEY);
    const claim = stored && stored[ACTIVATION_CLAIM_KEY];
    if (claim && claim.token === token) await chrome.storage.local.remove(ACTIVATION_CLAIM_KEY);
  } catch { /* expiry frees it */ }
}

const ACTIVATION_BUSY = {
  ok: false, busy: true,
  error: 'Activation is already in progress in another Settings window — wait for it to finish, then check here before retrying',
};

// Activate a license key: POST to Dodo, check business_id, store key+instance.
// Returns { ok: true } or { ok: false, error }.
export async function activateProLicense(key) {
  if (activationInFlight) return { ...ACTIVATION_BUSY };
  activationInFlight = true;
  try {
    const locks = (typeof navigator !== 'undefined' && navigator.locks
      && typeof navigator.locks.request === 'function') ? navigator.locks : null;
    if (locks) {
      try {
        return await locks.request('ct-pro-activation', { ifAvailable: true },
          async lock => (lock ? activateProLicenseInner(key) : { ...ACTIVATION_BUSY }));
      } catch (e) {
        // locks.request itself rejecting (or an unexpected throw
        // escaping the inner flow) must not propagate to the Options
        // handler, which has no catch and would sit on "activating…"
        // forever (reaudit LOW).
        dodoLog('activate lock error: ' + String((e && e.message) || e).slice(0, 80));
        return { ok: false, error: 'activation could not start — try again' };
      }
    }
    const token = await acquireActivationClaim();
    if (token === null) return { ...ACTIVATION_BUSY };
    try {
      return await activateProLicenseInner(key);
    } finally {
      await releaseActivationClaim(token);
    }
  } finally {
    activationInFlight = false;
  }
}

async function activateProLicenseInner(key) {
  const licenseKey = String(key || '').trim();
  if (!licenseKey) return { ok: false, error: 'empty key' };
  // Up to two attempts: the second only after a 429 (honouring
  // Retry-After — a rate-limited request was not processed). Every
  // other outcome is final on the first attempt — retrying a 4xx, a
  // 5xx, or a success-body problem can only burn another seat.
  for (let attempt = 0; attempt < 2; attempt++) {
    let res;
    try {
      res = await dodoFetch(DODO_ACTIVATE_URL, { license_key: licenseKey, name: 'Comic Translate 4 Free' });
    } catch (e) {
      // Ambiguous: the request may have reached Dodo and created the
      // instance before the response was lost, so a blind retry would
      // burn a second seat. Do not invite an immediate retry — the user
      // should check Settings / deactivate before trying again.
      const timedOut = e && e.name === 'AbortError';
      dodoLog('activate ' + (timedOut ? 'timed out' : 'network error') + ': ' + String((e && e.message) || e).slice(0, 80));
      return {
        ok: false, ambiguous: true,
        error: timedOut
          ? 'Dodo did not answer — activation may have succeeded, check in Settings / deactivate before retrying'
          : 'Could not reach Dodo — activation may have succeeded, check in Settings / deactivate before retrying',
      };
    }
    if (!dodoUrlOk(res)) {
      dodoLog('activate redirected to ' + String(res.url).slice(0, 120));
      return { ok: false, error: 'Dodo returned an unexpected page (HTTP ' + res.status + ')' };
    }
    // 429: wait Retry-After (default 5 s, capped at 60 s), retry once.
    if (res.status === 429) {
      if (attempt === 0) {
        const wait = dodoRetryAfterMs(res);
        dodoLog('activate 429, waiting ' + ((wait == null ? 5000 : Math.min(wait, DODO_RETRY_AFTER_CAP_MS)) / 1000) + 's before retry');
        await dodoSleep(wait == null ? 5000 : Math.min(wait, DODO_RETRY_AFTER_CAP_MS));
        continue;
      }
      return { ok: false, error: 'Dodo is busy — try again in a minute' };
    }
    // 500/502/503 on ACTIVATE: ambiguous, never auto-retried
    // (2026-12-14 audit M3). Dodo may have created the instance and
    // then failed to answer — the old blind retry created a SECOND
    // instance and burned another of the 2 seats. Same handling as a
    // lost response above. (Deactivate keeps its 5xx retry: freeing
    // a seat twice burns nothing. 429 keeps its retry: a rate-limited
    // request was not processed.)
    if (res.status === 500 || res.status === 502 || res.status === 503) {
      const err = await dodoReadError(res);
      dodoLog('activate HTTP ' + res.status + ' code ' + (err.code || '(none)') + ' — ambiguous, not retrying');
      return {
        ok: false, ambiguous: true,
        error: 'Dodo had a problem — activation may have succeeded, check in Settings / deactivate before retrying',
      };
    }
    // Success: Dodo's API intro says 200 or 201; the activate docs say
    // 201. Accept both, same body handling.
    if (res.status === 200 || res.status === 201) {
      const r = await dodoReadJson(res);
      if (!r.ok) {
        // The seat is already created server-side but the body cannot be
        // read, so no instance id is known and the seat cannot be
        // released automatically.
        dodoLog('activate HTTP ' + res.status + ' with unreadable body (' + r.reason + ') — seat may be held');
        return { ok: false, error: 'Dodo returned an unexpected page (HTTP ' + res.status + ') — the seat could not be released automatically' };
      }
      const data = r.data;
      const instanceId = dodoInstanceId(data);
      // The business_id check: a key bought from any other Dodo seller
      // must not unlock Pro here. The activation already succeeded
      // server-side, so release the seat before reporting the error.
      if (!data || typeof data !== 'object' || data.business_id !== DODO_BUSINESS_ID) {
        dodoLog('activate business mismatch: got ' + String(data && data.business_id).slice(0, 60));
        if (instanceId) await dodoReleaseSeat(licenseKey, instanceId);
        return { ok: false, error: 'this key was not sold by Comic Translate 4 Free' };
      }
      // Product check: the response carries product.product_id when the
      // key is tied to a product (Dodo docs list a `product` object;
      // product_id confirmed by the official SDK types and a third-party
      // client). A key for a different product of the same business must
      // not unlock Pro — the accepted ids are DODO_PRODUCT_IDS (collection
      // + free + Pro Annual + Pro Monthly).
      // Every place a product id can plausibly appear is checked
      // (2026-12-14 audit M7): product.product_id, product.id, a bare
      // product string, and a top-level product_id. The key is
      // accepted when ANY candidate id is a known Pro product (so a
      // response carrying both the collection id and a single-product
      // id still passes) and rejected when candidates exist but none
      // is known. When NO candidate is present at all, the check is
      // still skipped — deliberately: the live response shape for a
      // product-less key is unproven, and failing closed on a shape
      // guess could lock out paying users whose activate response
      // omits the product. The skip is logged so the shape is visible
      // in diagnostics if it ever happens.
      const productCandidates = [];
      if (data.product && typeof data.product === 'object') {
        if (typeof data.product.product_id === 'string' && data.product.product_id) productCandidates.push(data.product.product_id);
        if (typeof data.product.id === 'string' && data.product.id) productCandidates.push(data.product.id);
      } else if (typeof data.product === 'string' && data.product) {
        productCandidates.push(data.product);
      }
      if (typeof data.product_id === 'string' && data.product_id) productCandidates.push(data.product_id);
      if (!productCandidates.length) {
        dodoLog('activate response carried no product id — product check skipped');
      } else if (!productCandidates.some(pid => DODO_PRODUCT_IDS.includes(pid))) {
        dodoLog('activate product mismatch: got ' + productCandidates.join(',').slice(0, 120));
        if (instanceId) await dodoReleaseSeat(licenseKey, instanceId);
        return { ok: false, error: 'this key is not for the Pro subscription — check you bought the right product' };
      }
      if (!instanceId) {
        dodoLog('activate HTTP ' + res.status + ' with no instance id — seat may be held');
        return { ok: false, error: 'bad activation response (no instance id) — the seat could not be released automatically' };
      }
      // Atomic save (2.4.35 Tier 1): ONE storage.set carrying all four
      // fields, so the activation is all-or-nothing — the old four
      // sequential updateSettingsField calls could fail mid-sequence
      // (key saved, proActive not) and, worse, each swallowed its error,
      // so the failure never surfaced and the UI reported success.
      // A read-back then proves the write actually persisted before any
      // success is reported; a failed save returns ok:false, so no seat
      // is ever burned while looking successful.
      try {
        // Import inside the try (reaudit LOW): an import failure
        // after Dodo created the seat used to throw past the
        // seat-release path below, leaking the seat.
        const { updateSettings, readSettingsRaw } = await import('./settings.js');
        await updateSettings({
          proLicenseKey: licenseKey,
          proInstanceId: String(instanceId),
          proActive: true,
          proLastCheck: Date.now(),
          // Clear any old validate-error stamp (2026-12-14 audit L5):
          // a stale proLastErrorAt backed off the first due validation
          // of the newly activated license.
          proLastErrorAt: 0,
        });
        const saved = await readSettingsRaw();
        if (saved.proLicenseKey !== licenseKey || saved.proInstanceId !== String(instanceId) || saved.proActive !== true) {
          throw new Error('activation write did not persist');
        }
      } catch (e) {
        // Activation already happened server-side but the key was not
        // saved locally, so Pro stays off here. Release the seat we
        // just created (2026-12-14 audit M3): the instance id is
        // known, and leaving it held meant "try again" burned a
        // second seat — two such events exhaust the 2-device limit
        // with no usable local license.
        dodoLog('activate could not save license: ' + String((e && e.message) || e).slice(0, 80));
        const released = await dodoReleaseSeat(licenseKey, String(instanceId));
        return {
          ok: false,
          error: released
            ? 'could not save license on this device — the activation was released, so no seat was used. Try again.'
            : 'could not save license — try again. Activation already happened on Dodo and the seat could not be released automatically, so it is still in use.',
        };
      }
      return { ok: true };
    }
    // Error statuses: parse the JSON error body (code/message) when the
    // Content-Type says it is JSON; an HTML error page is reported as an
    // unexpected page, never parsed as Dodo JSON.
    const err = await dodoReadError(res);
    if (!dodoIsJson(res)) {
      dodoLog('activate HTTP ' + res.status + ' with non-JSON body');
      return { ok: false, error: 'Dodo returned an unexpected page (HTTP ' + res.status + ')' };
    }
    dodoLog('activate HTTP ' + res.status + ' code ' + (err.code || '(none)') + ' message ' + String(err.message || '').slice(0, 80));
    if (res.status === 403) {
      if (err.code === 'INACTIVE_LICENSE_KEY') {
        return { ok: false, error: 'This key is not active (expired, disabled, or subscription ended)' };
      }
      if (err.code === 'MERCHANT_NOT_LIVE' || err.code === 'BUSINESS_ARCHIVED') {
        // Pro sales are not enabled yet — do not invite a retry loop.
        return { ok: false, error: 'Pro sales are not enabled yet — try again later' };
      }
      return { ok: false, error: 'activation failed (HTTP 403)' + (err.code ? ': ' + err.code : '') };
    }
    if (res.status === 404) {
      return { ok: false, error: "That key isn't valid — check it for typos and try again" };
    }
    if (res.status === 422) {
      if (err.code === 'LICENSE_KEY_LIMIT_REACHED' || !err.code) {
        return { ok: false, error: 'This key is already active on 2 devices — deactivate it on another device first, then try again' };
      }
      return { ok: false, error: 'activation failed (HTTP 422)' + (err.code ? ': ' + err.code : '') };
    }
    // 400, 401, 409 and anything else: server/config error, no retry.
    // (401/409 are not documented for these public endpoints; if one is
    // ever seen, the log line above carries status + code.)
    return { ok: false, error: 'activation failed (HTTP ' + res.status + ')' + (err.message ? ': ' + String(err.message).slice(0, 100) : '') };
  }
  return { ok: false, error: 'Dodo had a problem — try again later' };
}

// Re-validate the stored license against Dodo. Updates proActive/proLastCheck.
// Returns { ok: true, valid } or { ok: false, error }.
// Outcomes split three ways — callers must not treat them alike:
//  (1) revoked: 200 valid:false, or 404 → proActive=false, proLastCheck
//      updated, { ok: true, valid: false, revoked: true }. Pro ended.
//  (2) unknown: 429 / 5xx / network / timeout / unparsable 200 / 204 →
//      Pro stays on, proLastCheck untouched, { ok: false, transient: true }
//      and proLastErrorAt recorded, so the next check is backed off for
//      an hour (see the check at the top — no fetch is made while backed
//      off, so every caller benefits).
//  (3) other 4xx → logged, Pro stays on, same back-off as (2).
// A network error / timeout returns the distinct transient marker so
// callers and logs can tell "could not reach Dodo" from "Dodo said no".
// Note (known limitation, no change possible): validate returns only
// {valid}, so no business/product check can be done here — that check
// exists only at activation time.
export async function validateProLicense(settings) {
  const key = settings && settings.proLicenseKey;
  const instanceId = settings && settings.proInstanceId;
  if (!key || !instanceId) return { ok: false, error: 'no license' };
  // Back-off inside pro.js: if the last validate failed with a transient
  // error less than an hour ago, do not fetch at all.
  const lastErr = saneProTimestamp(settings.proLastErrorAt);
  if (lastErr && Date.now() - lastErr < PRO_VALIDATE_ERROR_BACKOFF_MS) {
    return { ok: false, transient: true, backedOff: true, error: 'validate backed off (recent error)' };
  }
  const { updateSettingsIf } = await import('./settings.js');
  // Every write below is conditional on the stored key+instance
  // still being the ones this validation ran for (2026-12-14 audit
  // M4): a validation for key A landing after the user deactivated A
  // and activated B must not turn B off (or resurrect Pro after
  // deactivation). updateSettingsIf re-reads fresh inside the write
  // chain and writes only if the license still matches.
  const stillCurrent = s => s.proLicenseKey === key && s.proInstanceId === instanceId;
  // Record a transient failure time so later calls back off. Best-effort:
  // if the write itself fails, the check just retries sooner.
  const recordError = async () => {
    try { await updateSettingsIf(stillCurrent, { proLastErrorAt: Date.now() }); } catch {}
  };
  const transient = async (error) => {
    await recordError();
    return { ok: false, transient: true, error };
  };
  let res;
  try {
    res = await dodoFetch(DODO_VALIDATE_URL, { license_key: key, license_key_instance_id: instanceId });
  } catch (e) {
    const timedOut = e && e.name === 'AbortError';
    dodoLog('validate ' + (timedOut ? 'timed out' : 'network error') + ': ' + String((e && e.message) || e).slice(0, 80));
    return transient(timedOut ? 'Dodo did not answer — validate timed out' : 'network error: ' + String((e && e.message) || e).slice(0, 100));
  }
  if (!dodoUrlOk(res)) {
    dodoLog('validate redirected to ' + String(res.url).slice(0, 120));
    return transient('Dodo returned an unexpected page (HTTP ' + res.status + ')');
  }
  // 204 has no body: unknown, not revoked — never turn Pro off on it.
  if (res.status === 204) {
    dodoLog('validate HTTP 204 (no content)');
    return transient('validate failed (HTTP 204, no content)');
  }
  if (!res.ok) {
    // 404: the key/instance is gone on Dodo's side — treat as revoked,
    // like 200 valid:false. (Dodo documents no error statuses for
    // validate, and a wrong key answers 200 valid:false; 404 is handled
    // defensively the way a third-party client does.)
    if (res.status === 404) {
      dodoLog('validate HTTP 404 — treating as revoked');
      try {
        // Atomic (2.4.35 Tier 1): revocation is one write, never a
        // half-saved proActive=false with a stale proLastCheck. The
        // back-off clear (proLastErrorAt: 0) rides in the same write.
        // Conditional (M4): skipped entirely if a newer license
        // replaced this one while the call was in flight.
        const written = await updateSettingsIf(stillCurrent,
          { proActive: false, proLastCheck: Date.now(), proLastErrorAt: 0 });
        if (!written) {
          dodoLog('validate result dropped: license changed during validation');
          return { ok: false, transient: true, stale: true, error: 'license changed during validation' };
        }
      } catch (e) {
        dodoLog('validate could not save revocation: ' + String((e && e.message) || e).slice(0, 80));
        return transient('could not save validation result');
      }
      return { ok: true, valid: false, revoked: true };
    }
    const err = await dodoReadError(res);
    dodoLog('validate HTTP ' + res.status + ' code ' + (err.code || '(none)') + ' — keeping Pro state');
    return transient('validate failed (HTTP ' + res.status + ')' + (err.code ? ': ' + err.code : ''));
  }
  const r = await dodoReadJson(res);
  if (!r.ok) {
    dodoLog('validate HTTP 200 with unreadable body (' + r.reason + ')');
    return transient(r.reason === 'not-json' ? 'Dodo returned an unexpected page (HTTP 200)' : 'bad validate response');
  }
  const data = r.data;
  // A missing or wrong-typed `valid` is unknown, not revoked: !!{} used
  // to turn Pro off on a malformed-but-200 response, and "false" (a
  // string) is truthy, so it kept Pro on. Leave proActive/proLastCheck
  // untouched here.
  if (!data || typeof data.valid !== 'boolean') {
    dodoLog('validate HTTP 200 without a boolean valid field');
    return transient('bad validate response');
  }
  const valid = data.valid;
  try {
    // Atomic (2.4.35 Tier 1): proActive + proLastCheck + the back-off
    // clear (proLastErrorAt: 0) in one write. Conditional (M4):
    // dropped if the stored license changed during the call.
    const written = await updateSettingsIf(stillCurrent,
      { proActive: valid, proLastCheck: Date.now(), proLastErrorAt: 0 });
    if (!written) {
      dodoLog('validate result dropped: license changed during validation');
      return { ok: false, transient: true, stale: true, error: 'license changed during validation' };
    }
  } catch (e) {
    dodoLog('validate could not save result: ' + String((e && e.message) || e).slice(0, 80));
    return transient('could not save validation result');
  }
  return { ok: true, valid, revoked: !valid };
}

// Deactivate the stored license (frees an activation slot) and clear it.
// The local clear happens even when Dodo cannot confirm the seat was
// freed — the intent is to deactivate. Returns { ok: true } on a
// confirmed release, or { ok: true, warned: <message> } when the seat
// may still be held on Dodo's side. When the local clear itself fails,
// returns { ok: false, error } instead — the license is still stored, so
// Pro is still on here. The options.js caller must show `warned`/`error`.
export async function deactivateProLicense(settings) {
  const key = settings && settings.proLicenseKey;
  const instanceId = settings && settings.proInstanceId;
  let warned = null;
  if (key && instanceId) {
    // Up to two attempts: the second only after a 429 (honouring
    // Retry-After) or a 5xx (after ~2 s). A network error is not retried
    // — the local clear must not wait on a dead connection.
    for (let attempt = 0; attempt < 2; attempt++) {
      let res;
      try {
        res = await dodoFetch(DODO_DEACTIVATE_URL, { license_key: key, license_key_instance_id: instanceId });
      } catch (e) {
        const timedOut = e && e.name === 'AbortError';
        dodoLog('deactivate ' + (timedOut ? 'timed out' : 'network error') + ': ' + String((e && e.message) || e).slice(0, 80));
        warned = 'Deactivated here, but Dodo could not be reached — the activation may still count toward your 2-device limit';
        break;
      }
      if (!dodoUrlOk(res)) {
        dodoLog('deactivate redirected to ' + String(res.url).slice(0, 120));
        warned = 'Deactivated on this device — Dodo could not confirm the seat was freed (HTTP ' + res.status + '); if you hit the 2-device limit later, free it in the Dodo dashboard';
        break;
      }
      if (res.status === 429) {
        if (attempt === 0) {
          const wait = dodoRetryAfterMs(res);
          dodoLog('deactivate 429, waiting ' + ((wait == null ? 5000 : Math.min(wait, DODO_RETRY_AFTER_CAP_MS)) / 1000) + 's before retry');
          await dodoSleep(wait == null ? 5000 : Math.min(wait, DODO_RETRY_AFTER_CAP_MS));
          continue;
        }
        dodoLog('deactivate still 429 after retry');
        warned = 'Deactivated on this device — Dodo could not confirm the seat was freed (HTTP 429); if you hit the 2-device limit later, free it in the Dodo dashboard';
        break;
      }
      if (res.status === 500 || res.status === 502 || res.status === 503) {
        if (attempt === 0) {
          dodoLog('deactivate HTTP ' + res.status + ', retrying once after 2s');
          await dodoSleep(2000);
          continue;
        }
        const err = await dodoReadError(res);
        dodoLog('deactivate HTTP ' + res.status + ' code ' + (err.code || '(none)') + ' after retry');
        warned = 'Deactivated on this device — Dodo could not confirm the seat was freed (HTTP ' + res.status + '); if you hit the 2-device limit later, free it in the Dodo dashboard';
        break;
      }
      if (res.status >= 200 && res.status < 300) break; // confirmed
      // 403 (instance does not belong to the key), 404 (key/instance
      // already gone), or any other 4xx: the seat is not confirmed
      // freed, but the local intent stands — clear locally with a warning.
      const err = await dodoReadError(res);
      dodoLog('deactivate HTTP ' + res.status + ' code ' + (err.code || '(none)'));
      warned = 'Deactivated on this device — Dodo could not confirm the seat was freed (HTTP ' + res.status + '); if you hit the 2-device limit later, free it in the Dodo dashboard';
      break;
    }
  }
  const { updateSettingsIf } = await import('./settings.js');
  try {
    // Atomic (2.4.35 Tier 1): the whole local clear is one write, so a
    // failure cannot leave a half-cleared license behind.
    // Conditional (2026-12-14 audit M4): clear only if storage still
    // holds the license this call deactivated — a newer activation
    // that landed during the Dodo call must not be wiped by freeing
    // the old seat.
    const written = await updateSettingsIf(
      s => (s.proLicenseKey || '') === (key || '') && (s.proInstanceId || '') === (instanceId || ''),
      // proLastErrorAt cleared too (2026-12-14 audit L5): the next
      // activation must not inherit this license's error back-off.
      { proLicenseKey: '', proInstanceId: '', proActive: false, proLastCheck: 0, proLastErrorAt: 0 });
    if (!written) {
      dodoLog('deactivate: stored license changed during deactivation — newer activation kept');
      return { ok: true, warned: 'The previous license was deactivated, but a newer activation on this device was kept.' };
    }
  } catch (e) {
    dodoLog('deactivate could not clear local state: ' + String((e && e.message) || e).slice(0, 80));
    // Do NOT report success: the license is still stored locally, so Pro
    // is still on here even though Dodo may have freed the seat.
    return { ok: false, error: 'could not clear the license on this device — Pro is still on here, try deactivating again' };
  }
  return warned ? { ok: true, warned } : { ok: true };
}
