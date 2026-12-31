// Translated-page image cache: session-scoped, IndexedDB-backed.
//
// A cache entry IS the render payload the service worker sends to the page —
// the inpainted base image (WebP data URL) + the translated text blocks. On a
// hit the entry is re-sent as ct/render, and the content script re-composites
// the text with the CURRENT font settings (it reads them from storage on every
// render). So a font-size tweak re-renders from cache instead of invalidating
// it, and the hit path reuses the exact same message + render code as the live
// pipeline — no second display path.
//
// Session scoping: the store is wiped on every browser startup. That's
// detected with a chrome.storage.session marker — session storage is cleared
// on shutdown, and extensions can't reliably run code at close, so a missing
// marker means this is a fresh launch. (Verified: storage.session has
// identical semantics on Firefox 115+.)
//
// Privacy: translated pages persist on disk for the session. The cache is
// skipped entirely in incognito tabs (no reads, no writes); the service worker
// also skips it there.

import { openDb, PAGE_CACHE_STORE } from './contracts.js';
import { MODEL_GROUPS } from './model-specs.js';

const PAGE_CACHE_MAX_ENTRIES = 200;
const PAGE_CACHE_MAX_BYTES = 512 * 1024 * 1024; // 512 MB
const SESSION_MARKER = 'ct-page-cache-session';

// ---- startup wipe -----------------------------------------------------------
// Runs once per SW/background-page lifetime, on first import. get/put/stats
// all await it, so a lookup can never serve a previous session's entry while
// the wipe is still in flight.
let readyPromise = null;
// 2026-12-14 audit M14: fail closed for real. If this is (or might be) a
// fresh browser session and the wipe of the previous session's entries
// cannot be PROVEN — marker read failed AND the defensive clear failed,
// or marker absent and the clear failed — the cache is disabled for this
// SW lifetime: gets miss, puts are dropped, stats read zero. Serving
// possibly-previous-session pages would break the session-scoping
// privacy premise above; a session without cache only costs
// re-translation. An explicit clearPageCache() that succeeds proves the
// store empty and re-enables the cache.
let cacheDisabled = false;
export function pageCacheDisabled() { return cacheDisabled; }
export function initPageCache() {
  if (!readyPromise) {
    readyPromise = (async () => {
      let markerSeen = false;
      try {
        const got = await chrome.storage.session.get(SESSION_MARKER);
        markerSeen = !!(got && got[SESSION_MARKER]);
      } catch (e) {
        // Marker state unknown: this might be a fresh launch whose
        // previous session's entries are still on disk. Fall through to
        // the wipe below — only a proven wipe enables the cache.
        console.warn('[ct] page-cache startup check failed:',
          String((e && e.message) || e).slice(0, 120));
      }
      if (!markerSeen) {
        try {
          await clearStore();
        } catch (e) {
          cacheDisabled = true;
          console.warn('[ct] page-cache wipe failed, cache disabled this session:',
            String((e && e.message) || e).slice(0, 120));
          return; // no prune/backfill either: do not touch a store we
                  // could not prove is ours to keep
        }
        // Wipe proven. Marker write is best-effort: if it fails, the
        // next SW lifetime wipes again (losing this session's entries,
        // never serving a previous session's).
        try { await chrome.storage.session.set({ [SESSION_MARKER]: 1 }); } catch { /* re-wipe next lifetime */ }
      }
      // Prune dead entries (best-effort hygiene, never fails init): the
      // old v2t1 keys carried the build stamp, and the v2t2 keys predate
      // the OCR/inpaint toggle components (SC-3, 2026-12-01), so neither
      // can ever be served again (the lookup now uses v2t3) — but they
      // were still counted in stats and held space. Old v1 keys are dead
      // for the same reason (the v1 key is now v2 with the toggles).
      // Also drops Tier-2 entries whose Tier-1 base is gone (the lookup
      // is Tier-1-first, so they can never render).
      try {
        const d = await db();
        // One-time meta backfill (2026-12-14 audit H2): entries
        // written before meta records existed get one now, so every
        // later scan reads meta only. This is the one scan that still
        // materializes payloads, and only for legacy entries.
        await backfillMeta(d);
        const metas = await scanMeta(d);
        const ids = new Set(metas.map(m => m.id));
        const dead = [];
        for (const m of metas) {
          const id = String(m.id);
          // Pre-toggle formats (v2t1 with the build stamp, v2t2 without
          // the toggle components, v1): dead, never served again.
          if (id.startsWith('v2t1~') || id.startsWith('v2t2~') || id.startsWith('v1~')) { dead.push(m.id); continue; }
          if (!id.startsWith('v2t3~')) continue;
          const seg = id.split('~');
          const t2 = seg.indexOf('t2');
          // Tier-1 is the first 8 segments (v2t3~hash~WxH~src~thr~models~distil~bypass).
          // Tier-2 is Tier-1 + t2 + target + backend + model +
          // failover + backend-identity = 14 segments (2026-12-14
          // audit M13); shorter Tier-2 keys predate the identity
          // components and can never be looked up again.
          if ((t2 >= 0 && (seg.length !== 15 || !ids.has(seg.slice(0, 9).join('~')))) || (t2 < 0 && seg.length !== 9)) dead.push(m.id);
        }
        if (dead.length) {
          await new Promise((resolve, reject) => {
            const t = d.transaction(PAGE_CACHE_STORE, 'readwrite');
            const st = t.objectStore(PAGE_CACHE_STORE);
            for (const id of dead) { st.delete(id); st.delete(metaKey(id)); }
            t.oncomplete = () => resolve();
            t.onerror = () => reject(t.error);
            t.onabort = () => reject(t.error);
          });
        }
      } catch { /* prune is hygiene, not correctness */ }
    })();
  }
  return readyPromise;
}

// ---- cache key --------------------------------------------------------------
// Key = image content hash + everything that can change the output.
// Font size is fixed now (no font-size settings since 1.2.6), so it cannot
// change the output and needs no key component.
//
// The key deliberately does NOT include the extension version (BUILD).
// It used to: every update then wiped the whole cache and every page
// re-translated on refresh. The version does not change the output — the
// models component below already invalidates when a model changes, and the
// schema prefix (v2t3) is bumped only when the translation pipeline itself
// changes what it outputs. So the cache now survives version updates.
// Bump the v2t3 prefix (and the v2 prefix below) when the pipeline output
// changes in a way the models component cannot capture.
function hex(buf) {
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}

// Full-image content hash: SHA-256 over EVERY RGBA byte. The old code
// stride-sampled ~16k pixels regardless of image size — for a 900x16000
// strip the stride was ~878px, so a whole text bubble could fall between
// samples and two pages differing only in that bubble hashed identically
// and served each other's translation. Sampling can only be made safe by
// tying the stride to the smallest bubble the detector can emit, and the
// detector emits no minimum box size (RT-DETR boxes are continuous coords
// after a 640x640 resize), so any stride is a guess. Hashing everything
// is the only airtight key, and it is cheap: capture is capped at 6.55 MP
// (CAPTURE_MAX_PIXELS in service-worker.js), so the digest input is at
// most ~26 MB — ~75ms worst case in Node's WebCrypto, a few ms for a
// normal ~1 MP page — against a pipeline that takes seconds. The RGBA bytes are hashed
// directly (no RGB-extraction copy: a JS copy loop over 6.5M pixels cost
// more than the digest itself). Alpha is 255 for decoded pictures on
// every capture tier, so including it cannot split one picture into two
// keys; a picture that differed only in alpha would miss, never
// false-hit. No canvas needed, so this works in the service worker, the
// offscreen document, and workers.
//
// 2.4.36 (L7 / item 15): one digest per image per run. The same rgba
// used to be digested up to 3 times per run — lookupPageCache digested
// once for the Tier-1 key and again for the legacy key, and
// writePageCache digested a third time for Tier-1 — ~225ms worst case
// of redundant hashing. The digest is now memoized per rgba object
// (WeakMap). Keying on the object is safe here because a changed image
// is always a new array in this codebase: every capture/resize/crop
// allocates a fresh Uint8ClampedArray, and nothing writes into the
// run's rgba in place (the pipeline only reads it; inpaint works on a
// copy), so the same object always means the same bytes and a new
// image can never hit an old entry. The WeakMap entry dies with the
// array, so nothing stale survives into the next run. The in-flight
// promise is cached too, so concurrent callers share one digest, and a
// failed digest is evicted, never cached.
const digestCache = new WeakMap();
export async function contentDigest(rgba) {
  // WeakMap keys must be objects: a non-object input must not reach
  // digestCache.get/set (either would throw "Invalid value used as weak
  // map key"). It still goes through crypto.subtle.digest below, which
  // itself throws TypeError for a non-BufferSource — this guard does
  // not make non-object input work, it only keeps the failure at the
  // digest instead of the cache lookup. No caller passes a non-object
  // (the callers above always pass a Uint8ClampedArray), so this branch
  // is defensive only and no behaviour changes.
  if (!rgba || (typeof rgba !== 'object' && typeof rgba !== 'function')) {
    return hex(await crypto.subtle.digest('SHA-256', rgba));
  }
  let cached = digestCache.get(rgba);
  if (!cached) {
    cached = (async () => hex(await crypto.subtle.digest('SHA-256', rgba)))();
    digestCache.set(rgba, cached);
    cached.catch(() => { if (digestCache.get(rgba) === cached) digestCache.delete(rgba); });
  }
  return cached;
}

// Model identity component of both cache keys. The file ID is part of
// the key, not just name + size: a model update can keep both (Baberu
// v1.1 to v1.2 changed only the IDs), and without the ID a page cached
// with the old model would serve its old OCR. 2026-12-14 audit M18: the
// pinned SHA-256 is included too — a same-id/same-size/same-filename
// replacement (a corrected pin for different weights) must invalidate
// cached pages, not just trigger a re-download. Adding the hash changes
// every key once: entries cached before this build simply miss and are
// evicted/wiped as usual (session-scoped store; one re-translation).
function modelsKeyComponent() {
  return MODEL_GROUPS
    .map(g => g.id + ':' + g.files.map(f => f.id + '@' + f.file + '@' + f.bytes + '@' + (f.sha256 || '')).join(','))
    .join('|');
}

export function cacheOcrEngineSegment(settings) {
  const e = settings && settings.cacheOcrEngine;
  if (e === 'hayai' || e === 'distil' || e === 'baberu') return 'ocr-' + e;
  if (settings && (settings.sourceLang === 'ko' || settings.sourceLang === 'auto')) return 'ocr-hayai';
  if (settings && settings.ocrDistilTest && settings.sourceLang === 'ja') return 'ocr-distil';
  return 'ocr-baberu';
}
export async function buildCacheKey(rgba, w, h, settings) {
  const hash = await contentDigest(rgba);
  const models = modelsKeyComponent();
  // SC-3 (2026-12-01): the OCR engine choice (ocrDistilTest) and the
  // inpaint choice (bypassInpaint) change the cached output, so they are
  // key components — without them a toggle flip kept serving the old
  // mode's entry. Prefix bumped v1 -> v2 with them, so pre-toggle entries
  // can never be served again (their toggle state is unknown).
  // 2.4.35 (Tier-1 item 15): lmStudioModelId is a key component too —
  // Tier-2 already had it, but the legacy v2 key did not, so switching
  // LM Studio models served a stale legacy translation as a full hit.
  // Appended at the END, so baseImageKey's fixed-index mapping of the
  // first 10 segments is unchanged. Old 10-segment legacy entries can
  // never match the new 11-segment key: their model is unknown, so they
  // are dead by design (one re-translation for pages cached only in
  // legacy form; Tier-1/2 entries are unaffected).
  return [
    'v2',
    hash,
    `${w}x${h}`,
    settings.sourceLang, settings.targetLang, settings.translationBackend,
    String(settings.detectionThreshold),
    models,
    String(!!settings.ocrDistilTest),
    String(!!settings.bypassInpaint),
    modelIdSegment(settings, settings.translationBackend),
    // 2026-12-14 audit M13: drop-untranslated + backend identity
    // change the output, so they are key components (appended at the
    // end; baseImageKey's fixed-index mapping is unchanged, and old
    // shorter keys simply miss).
    String(settings.backendFailover !== false),
    backendIdentity(settings, settings.translationBackend),
    cacheOcrEngineSegment(settings),
  ].join('~');
}

// Gemini model identity for cache keys. MUST match GEMINI_MODEL in
// background/translators.js — if the model changes there without
// changing this, old Gemini translations keep serving from cache.
export const GEMINI_MODEL_ID = 'gemini-3.5-flash-lite';

// What, beyond the backend NAME, changes a backend's output
// (2026-12-14 audit M13): the Gemini model, and for LM Studio the
// server + API flavour (pointing at a different server serving the
// same model id used to serve the first server's translations).
// Google has no identity beyond its name.
function backendIdentity(settings, backend) {
  if (backend === 'gemini') return GEMINI_MODEL_ID;
  if (backend === 'lmstudio') {
    // URI-encode the free-text parts (reaudit LOW): a '~' in the
    // LM Studio URL (http://127.0.0.1:1234/~user) split the key
    // into 15 segments, and the startup prune deleted the entry as
    // a dead format — the cache never hit across SW restarts.
    return encodeKeySegment(settings.lmStudioUrl)
      + '|' + encodeKeySegment(settings.lmStudioApi);
  }
  return '';
}
// encodeURIComponent leaves '~' (the segment separator) unescaped,
// so encode it explicitly.
const encodeKeySegment = (v) => encodeURIComponent(String(v || '')).replace(/~/g, '%7E');
// lmStudioModelId is likewise free text (a model id can contain
// '~'); encode it wherever it is a key segment. The segment is
// present only when LM Studio is involved — the selected backend
// or the actual (failover) backend: a Google/Gemini key carrying
// the LM model id missed whenever the (irrelevant) LM model
// setting changed. Selected-counts-too is deliberate for failover
// entries: an lmstudio->google entry is keyed 'google' but was
// produced FOR an lmstudio selection (intendedBackend), and
// dropping the model segment there would keep serving the Google
// fallback after the user switches LM models, instead of
// retrying the new model. Write and read derive the segment the
// same way (buildCacheKeyTier2 is the only derivation, called
// with actualBackend on write and with the candidate backend on
// the failover read), so the keys stay consistent. The segment
// itself is never dropped from the key shape — empty string
// keeps the segment count (startup prune expects 14) unchanged;
// pre-fix non-LM entries keyed with a model id simply miss once
// (session cache, one re-translation).
const modelIdSegment = (settings, backend) =>
  (backend === 'lmstudio' || settings.translationBackend === 'lmstudio')
    ? encodeKeySegment(settings.lmStudioModelId)
    : '';

// Two-tier cache (P2): Tier 1 is target-independent (inpainted base + OCR'd
// blocks). Tier 2 adds the target language + backend. A Tier-1 hit with a
// new targetLang translates only — skipping detect/OCR/inpaint (minutes).
export async function buildCacheKeyTier1(rgba, w, h, settings) {
  const hash = await contentDigest(rgba);
  const models = modelsKeyComponent();
  // SC-3 (2026-12-01): same toggle components as the v2 key above — the
  // inpainted base + OCR blocks are exactly what those toggles change.
  // Prefix bumped v2t2 -> v2t3 with them, so pre-toggle entries can never
  // be served again (their toggle state is unknown).
  return [
    'v2t3',
    hash,
    `${w}x${h}`,
    settings.sourceLang,
    String(settings.detectionThreshold),
    models,
    String(!!settings.ocrDistilTest),
    String(!!settings.bypassInpaint),
    cacheOcrEngineSegment(settings),
  ].join('~');
}

// actualBackend (optional): the backend that REALLY produced the
// translations, when it differs from the selected one because of
// failover (2026-12-14 audit M13). A caller that knows the run
// failed over to Google passes 'google' here, so the fallback output
// is cached under Google — never served later as the selected
// backend's work after it recovers. Callers that omit it keep the
// old behaviour (keyed by the selected backend).
export function buildCacheKeyTier2(tier1Key, settings, actualBackend) {
  const backend = actualBackend || settings.translationBackend;
  // lmStudioModelId matters when LM Studio is selected or actually
  // produced the text: swapping LM Studio models must not serve
  // stale translations from the other model (see modelIdSegment).
  // backendFailover (drop-untranslated) and backend identity also
  // change the output (M13); old shorter Tier-2 keys simply miss.
  return [
    tier1Key,
    't2',
    settings.targetLang, backend,
    modelIdSegment(settings, backend),
    String(settings.backendFailover !== false),
    backendIdentity(settings, backend),
  ].join('~');
}

// ---- store ------------------------------------------------------------------
let dbPromise = null;
function db() {
  // Reset on reject: a failed openDb (e.g. onblocked during a version upgrade)
  // must not poison every later call until the extension reloads.
  if (!dbPromise) dbPromise = openDb().catch(e => { dbPromise = null; throw e; });
  return dbPromise;
}

// Metadata records (2026-12-14 audit H2): every cache entry has a
// tiny sibling record 'meta~<id>' = {id, bytes, createdAt, lastUsed}
// in the SAME store, written in the same transaction as the entry.
// Scans (eviction, stats, startup prune) read meta records only —
// the old openCursor()+c.value scan deserialized every multi-MB
// payload just to read its byte count, on every put, despite the
// comment claiming payloads stayed on disk. Same store, not a new
// one: a DB version bump for a meta store would block on every other
// context's open connection (offscreen holds one for its lifetime),
// while meta records need no schema change and preserve the cache.
const META_PREFIX = 'meta~';
function metaKey(id) { return META_PREFIX + id; }
function metaRecord(id, bytes, createdAt, lastUsed) {
  return { id: metaKey(id), bytes: bytes || 0, createdAt: createdAt || 0, lastUsed: lastUsed || 0 };
}
function metaRange() {
  return IDBKeyRange.bound(META_PREFIX, META_PREFIX + '\uffff');
}

function scanMeta(d) {
  // [{id, bytes, createdAt, lastUsed}] — meta records only; payloads
  // are never materialized.
  return new Promise((resolve, reject) => {
    const t = d.transaction(PAGE_CACHE_STORE, 'readonly');
    const rq = t.objectStore(PAGE_CACHE_STORE).getAll(metaRange());
    rq.onsuccess = () => resolve((rq.result || []).map(m => ({
      id: String(m.id).slice(META_PREFIX.length),
      bytes: m.bytes || 0, createdAt: m.createdAt || 0, lastUsed: m.lastUsed || 0,
    })));
    rq.onerror = () => reject(rq.error);
    t.onabort = () => reject(t.error || new DOMException('page-cache scan aborted', 'AbortError'));
  });
}

// One-time migration for entries written before meta records existed:
// list keys with a KEY cursor (no payloads), and for each entry
// without a meta sibling, read it once and write its meta. After
// this, counts match and later inits do only the key listing.
function backfillMeta(d) {
  return new Promise((resolve, reject) => {
    const t = d.transaction(PAGE_CACHE_STORE, 'readwrite');
    const st = t.objectStore(PAGE_CACHE_STORE);
    const keys = [];
    const rq = st.openKeyCursor();
    rq.onsuccess = () => {
      const c = rq.result;
      if (c) { keys.push(String(c.key)); c.continue(); return; }
      const haveMeta = new Set(keys.filter(k => k.startsWith(META_PREFIX))
        .map(k => k.slice(META_PREFIX.length)));
      for (const k of keys) {
        if (k.startsWith(META_PREFIX) || haveMeta.has(k)) continue;
        const get = st.get(k);
        get.onsuccess = () => {
          const v = get.result;
          if (v) st.put(metaRecord(k, v.bytes, v.createdAt, v.lastUsed));
        };
      }
    };
    rq.onerror = () => reject(rq.error);
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

// SC-8 (2026-12-01): a hit refreshes lastUsed, so eviction is LRU by
// actual use (a page revisited daily is no longer evicted by age like one
// never revisited). The touch runs in the same readwrite transaction as
// the get; a touch failure must never fail the read, so transaction
// errors after resolve are swallowed.
export async function pageCacheGet(key) {
  await initPageCache();
  if (cacheDisabled) return null; // M14: never serve unproven-session entries
  const d = await db();
  return new Promise((resolve, reject) => {
    const t = d.transaction(PAGE_CACHE_STORE, 'readwrite');
    const st = t.objectStore(PAGE_CACHE_STORE);
    const rq = st.get(key);
    rq.onsuccess = () => {
      const v = rq.result || null;
      if (v) {
        try {
          v.lastUsed = Date.now();
          st.put(v);
          // Keep the meta sibling's lastUsed in step (H2), or LRU
          // eviction would judge by the stale meta value.
          st.put(metaRecord(key, v.bytes, v.createdAt, v.lastUsed));
        } catch { /* touch is best-effort */ }
      }
      resolve(v);
    };
    rq.onerror = () => reject(rq.error);
    t.onerror = () => { /* a failed touch must not fail the read */ };
    t.onabort = () => { /* same */ };
  });
}

// Honest byte estimate for a stored entry (2026-12-14 audit M29). The
// old estimate was JSON length ×2 ("IDB stores UTF-16"), but the bulk
// of an entry is an ASCII base64 data URL, and both Chrome's and
// Firefox's IDB store one-byte strings at one byte per character — so
// ASCII was charged double, the effective cap was ~256 MB of payload
// against a stated 512 MB, and stats showed the inflated number.
// Count ASCII code units as 1 byte and non-ASCII as 2 (UTF-16 code
// units; a surrogate pair is 2 units = 4 bytes, matching UTF-16).
// Entries written before this change carry the old ×2 count in their
// meta record until rewritten — the store is session-scoped, so the
// mix lasts at most one browser session.
export function estimateEntryBytes(entry) {
  const json = JSON.stringify(entry);
  let bytes = 0;
  for (let i = 0; i < json.length; i++) bytes += json.charCodeAt(i) < 128 ? 1 : 2;
  return bytes;
}

// entry: Tier-1 {imageDataUrl, width, height, blocks, mode} or
// Tier-2 {translations, targetLang, backend} — shape-agnostic.
// Tier-1 may also be PARTIAL (incremental per-stage caching,
// 2026-12-17): {imageDataUrl: null, partial: 'ocr', width, height,
// blocks, mode, sourceLang} — OCR done, inpaint not yet. The lookup
// treats it as a resume point, never as a renderable entry.
// opts.preserveImage: a partial Tier-1 write must never downgrade a
// complete entry another run just finished (pre-translate vs
// foreground race on the same picture): inside the put transaction,
// if the stored entry has an image and the new one does not, the
// stored image/mode are kept and the partial flag dropped.
// SC-8 (2026-12-01): LRU eviction (~200 entries / 512 MB) — eviction is
// by lastUsed (a hit refreshes it in pageCacheGet; entries that predate
// lastUsed fall back to createdAt), and the scan, evict, and put all run
// in ONE readwrite transaction, so two concurrent puts can no longer both
// decide no eviction is needed and push the store past the limits.
// Returns true only when the entry was actually stored; false
// when skipped (cache disabled / over cap) — quota proof needs
// the distinction, a skipped write proves nothing.
export async function pageCachePut(key, entry, opts = {}) {
  await initPageCache();
  if (cacheDisabled) return false; // M14: do not write into an unproven store
  let bytes = estimateEntryBytes(entry);
  // M29: an entry larger than the whole cap is not stored at all. The
  // old code evicted EVERYTHING trying to fit it and then stored it
  // anyway, exceeding the cap it claimed to enforce.
  if (bytes > PAGE_CACHE_MAX_BYTES) {
    console.warn(`[ct] page-cache entry ${bytes} bytes exceeds the ${PAGE_CACHE_MAX_BYTES}-byte cap, not caching`);
    return false;
  }
  const d = await db();
  const now = Date.now();
  let stored = true;
  return new Promise((resolve, reject) => {
    const t = d.transaction(PAGE_CACHE_STORE, 'readwrite');
    const st = t.objectStore(PAGE_CACHE_STORE);
    // Meta records only (H2): eviction decides from byte counts and
    // timestamps without materializing a single payload.
    const metaRq = st.getAll(metaRange());
    metaRq.onsuccess = () => {
      // preserveImage merge (see header): read the stored entry in
      // this same transaction, then put the merged result.
      if (opts.preserveImage && !entry.imageDataUrl) {
        const getRq = st.get(key);
        getRq.onsuccess = () => {
          const old = getRq.result;
          if (old && old.imageDataUrl) {
            entry = { ...entry, imageDataUrl: old.imageDataUrl, mode: old.mode || entry.mode };
            delete entry.partial;
            bytes = estimateEntryBytes(entry);
            // M29 guard re-check: the pre-merge partial was small, so
            // it passed the cap check above; a merged entry over the
            // cap would evict everything in doPut. Keep the stored
            // complete entry untouched instead (review 2026-12-17).
            if (bytes > PAGE_CACHE_MAX_BYTES) { stored = false; return; }
          }
          doPut(metaRq.result);
        };
        getRq.onerror = () => doPut(metaRq.result);
        return;
      }
      doPut(metaRq.result);
    };
    const doPut = (metaResult) => {
      const metas = (metaResult || []).map(m => ({
        id: String(m.id).slice(META_PREFIX.length),
        bytes: m.bytes || 0, createdAt: m.createdAt || 0, lastUsed: m.lastUsed || 0,
      }));
      // Decide evictions from this transaction's own snapshot, then
      // evict + put without ever leaving the transaction.
      const existing = metas.find(m => m.id === key);
      let total = metas.reduce((a, m) => a + (m.bytes || 0), 0) - (existing ? existing.bytes || 0 : 0);
      let count = metas.length - (existing ? 1 : 0);
      // Least-recently-used first; createdAt is the fallback for entries
      // written before lastUsed existed.
      metas.sort((a, b) => ((a.lastUsed || a.createdAt || 0) - (b.lastUsed || b.createdAt || 0)));
      for (const m of metas) {
        if (m.id === key) continue;
        if (count < PAGE_CACHE_MAX_ENTRIES && total + bytes <= PAGE_CACHE_MAX_BYTES) break;
        st.delete(m.id);
        st.delete(metaKey(m.id));
        total -= m.bytes || 0;
        count--;
      }
      st.put({ ...entry, id: key, bytes, createdAt: now, lastUsed: now });
      st.put(metaRecord(key, bytes, now, now));
    };
    metaRq.onerror = () => reject(metaRq.error);
    // Resolve true only when the transaction committed (the entry
    // is really stored); callers gate quota-before-render on it.
    t.oncomplete = () => resolve(true);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error || new DOMException('page-cache write aborted (storage full?)', 'AbortError'));
  });
}

function clearStore() {
  return db().then(d => new Promise((resolve, reject) => {
    const t = d.transaction(PAGE_CACHE_STORE, 'readwrite');
    t.objectStore(PAGE_CACHE_STORE).clear();
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error || new DOMException('page-cache clear aborted', 'AbortError'));
  }));
}

export async function clearPageCache() {
  await initPageCache();
  await clearStore();
  // A proven-empty store is safe to use again (M14): re-enable and set
  // the session marker so the next SW lifetime does not wipe entries
  // written from here on.
  if (cacheDisabled) {
    cacheDisabled = false;
    try { await chrome.storage.session.set({ [SESSION_MARKER]: 1 }); } catch { /* re-wipe next lifetime */ }
  }
}

// Distinct-image key for stats: collapse each Tier-2 entry into its Tier-1
// image. Key shapes: Tier-1 = v2t3~hash~WxH~src~thr~models~distil~bypass,
// Tier-2 = Tier-1 + ~t2~target~backend~model.
export function baseImageKey(id) {
  const seg = String(id).split('~');
  // Legacy v2 keys (v2~hash~WxH~src~target~backend~thr~models~distil~
  // bypass~lmstudioModel) map onto the Tier-1 base (v2t3~hash~WxH~src~
  // thr~models~distil~bypass): without this, a v2 entry counts as a
  // second image for the same picture. Only the current 11-segment
  // layout (and the old 10-segment one, which maps identically) is
  // normalized; anything else falls through to the generic path below.
  // The lmStudioModelId segment is the 11th and is dropped here — the
  // base is the image identity, which is model-independent.
  if (seg[0] === 'v2' && seg.length >= 10) {
    return ['v2t3', seg[1], seg[2], seg[3], seg[6], seg[7], seg[8], seg[9], /^ocr-(hayai|distil|baberu)$/.test(seg[seg.length-1]) ? seg[seg.length-1] : 'ocr-baberu'].join('~');
  }
  // Pre-toggle v1 keys (v1~hash~WxH~src~target~backend~thr~models): map
  // onto the default-toggle Tier-1 base, so an old v1 entry and its
  // Tier-1 counterpart do not count as two images.
  if (seg[0] === 'v1' && seg.length >= 8) {
    return ['v2t3', seg[1], seg[2], seg[3], seg[6], seg[7], 'false', 'false', 'ocr-baberu'].join('~');
  }
  const t2 = seg.indexOf('t2');
  const end = t2 >= 0 ? t2 : seg.length;
  return seg.slice(0, Math.max(end, 1)).join('~');
}

export async function pageCacheStats() {
  await initPageCache();
  // M14: a disabled cache serves nothing, so it reports nothing — the
  // unproven entries still on disk are not this session's cache.
  if (cacheDisabled) return { count: 0, entries: 0, bytes: 0 };
  const metas = await scanMeta(await db());
  const distinct = new Set(metas.map(m => baseImageKey(m.id)));
  return {
    count: distinct.size,
    entries: metas.length,
    bytes: metas.reduce((a, m) => a + (m.bytes || 0), 0),
  };
}
