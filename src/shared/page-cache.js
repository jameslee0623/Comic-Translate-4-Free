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
export function initPageCache() {
  if (!readyPromise) {
    readyPromise = (async () => {
      try {
        const got = await chrome.storage.session.get(SESSION_MARKER);
        if (!got || !got[SESSION_MARKER]) {
          await clearStore();
          await chrome.storage.session.set({ [SESSION_MARKER]: 1 });
        }
      } catch (e) {
        // 2.2.12: fail closed — wipe defensively. The old code logged and
        // continued without wiping, so a previous session's entries
        // persisted and could be served, silently breaking the
        // session-scoping (and its privacy premise).
        console.warn('[ct] page-cache startup check failed:',
          String((e && e.message) || e).slice(0, 120));
        try { await clearStore(); } catch { /* best effort */ }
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
          if (t2 >= 0 && !ids.has(seg.slice(0, 8).join('~'))) dead.push(m.id);
        }
        if (dead.length) {
          await new Promise((resolve, reject) => {
            const t = d.transaction(PAGE_CACHE_STORE, 'readwrite');
            const st = t.objectStore(PAGE_CACHE_STORE);
            for (const id of dead) st.delete(id);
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

export async function buildCacheKey(rgba, w, h, settings) {
  const hash = await contentDigest(rgba);
  // The file ID is part of the key, not just name + size: a model update
  // can keep both (Baberu v1.1 to v1.2 changed only the IDs), and without
  // the ID a page cached with the old model would serve its old OCR.
  const models = MODEL_GROUPS
    .map(g => g.id + ':' + g.files.map(f => f.id + '@' + f.file + '@' + f.bytes).join(','))
    .join('|');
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
    settings.lmStudioModelId || '',
  ].join('~');
}

// Two-tier cache (P2): Tier 1 is target-independent (inpainted base + OCR'd
// blocks). Tier 2 adds the target language + backend. A Tier-1 hit with a
// new targetLang translates only — skipping detect/OCR/inpaint (minutes).
export async function buildCacheKeyTier1(rgba, w, h, settings) {
  const hash = await contentDigest(rgba);
  // The file ID is part of the key, not just name + size: a model update
  // can keep both (Baberu v1.1 to v1.2 changed only the IDs), and without
  // the ID a page cached with the old model would serve its old OCR.
  const models = MODEL_GROUPS
    .map(g => g.id + ':' + g.files.map(f => f.id + '@' + f.file + '@' + f.bytes).join(','))
    .join('|');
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
  ].join('~');
}

export function buildCacheKeyTier2(tier1Key, settings) {
  // lmStudioModelId matters: swapping LM Studio models must not serve stale
  // translations from the other model. Only relevant for lmstudio backend,
  // but harmless to always include (empty string otherwise).
  return [
    tier1Key,
    't2',
    settings.targetLang, settings.translationBackend,
    settings.lmStudioModelId || '',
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

function scanMeta(d) {
  // [{id, bytes, createdAt, lastUsed}] — via cursor so the big payloads stay on disk.
  return new Promise((resolve, reject) => {
    const out = [];
    const rq = d.transaction(PAGE_CACHE_STORE, 'readonly')
      .objectStore(PAGE_CACHE_STORE).openCursor();
    rq.onsuccess = () => {
      const c = rq.result;
      if (c) {
        out.push({ id: c.key, bytes: c.value.bytes || 0, createdAt: c.value.createdAt || 0, lastUsed: c.value.lastUsed || 0 });
        c.continue();
      } else resolve(out);
    };
    rq.onerror = () => reject(rq.error);
  });
}

// SC-8 (2026-12-01): a hit refreshes lastUsed, so eviction is LRU by
// actual use (a page revisited daily is no longer evicted by age like one
// never revisited). The touch runs in the same readwrite transaction as
// the get; a touch failure must never fail the read, so transaction
// errors after resolve are swallowed.
export async function pageCacheGet(key) {
  await initPageCache();
  const d = await db();
  return new Promise((resolve, reject) => {
    const t = d.transaction(PAGE_CACHE_STORE, 'readwrite');
    const st = t.objectStore(PAGE_CACHE_STORE);
    const rq = st.get(key);
    rq.onsuccess = () => {
      const v = rq.result || null;
      if (v) {
        try { v.lastUsed = Date.now(); st.put(v); } catch { /* touch is best-effort */ }
      }
      resolve(v);
    };
    rq.onerror = () => reject(rq.error);
    t.onerror = () => { /* a failed touch must not fail the read */ };
    t.onabort = () => { /* same */ };
  });
}

// entry: Tier-1 {imageDataUrl, width, height, blocks, mode} or
// Tier-2 {translations, targetLang, backend} — shape-agnostic.
// SC-8 (2026-12-01): LRU eviction (~200 entries / 512 MB) — eviction is
// by lastUsed (a hit refreshes it in pageCacheGet; entries that predate
// lastUsed fall back to createdAt), and the scan, evict, and put all run
// in ONE readwrite transaction, so two concurrent puts can no longer both
// decide no eviction is needed and push the store past the limits.
export async function pageCachePut(key, entry) {
  await initPageCache();
  const d = await db();
  // IDB stores strings as UTF-16; ×2 is the honest estimate for stats.
  // Shape-agnostic: works for Tier-1 (image+blocks) and Tier-2 (translations).
  const bytes = JSON.stringify(entry).length * 2;
  const now = Date.now();
  return new Promise((resolve, reject) => {
    const t = d.transaction(PAGE_CACHE_STORE, 'readwrite');
    const st = t.objectStore(PAGE_CACHE_STORE);
    const metas = [];
    const cursorRq = st.openCursor();
    cursorRq.onsuccess = () => {
      const c = cursorRq.result;
      if (c) {
        metas.push({ id: c.key, bytes: c.value.bytes || 0, createdAt: c.value.createdAt || 0, lastUsed: c.value.lastUsed || 0 });
        c.continue();
        return;
      }
      // Cursor exhausted: decide evictions from this transaction's own
      // snapshot, then evict + put without ever leaving the transaction.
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
        total -= m.bytes || 0;
        count--;
      }
      st.put({ ...entry, id: key, bytes, createdAt: now, lastUsed: now });
    };
    cursorRq.onerror = () => reject(cursorRq.error);
    t.oncomplete = () => resolve();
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
  return clearStore();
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
    return ['v2t3', seg[1], seg[2], seg[3], seg[6], seg[7], seg[8], seg[9]].join('~');
  }
  // Pre-toggle v1 keys (v1~hash~WxH~src~target~backend~thr~models): map
  // onto the default-toggle Tier-1 base, so an old v1 entry and its
  // Tier-1 counterpart do not count as two images.
  if (seg[0] === 'v1' && seg.length >= 8) {
    return ['v2t3', seg[1], seg[2], seg[3], seg[6], seg[7], 'false', 'false'].join('~');
  }
  const t2 = seg.indexOf('t2');
  const end = t2 >= 0 ? t2 : seg.length;
  return seg.slice(0, Math.max(end, 1)).join('~');
}

export async function pageCacheStats() {
  await initPageCache();
  const metas = await scanMeta(await db());
  const distinct = new Set(metas.map(m => baseImageKey(m.id)));
  return {
    count: distinct.size,
    entries: metas.length,
    bytes: metas.reduce((a, m) => a + (m.bytes || 0), 0),
  };
}
