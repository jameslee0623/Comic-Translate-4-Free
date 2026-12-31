// Message + data contracts between the extension's four contexts.
// Image pixels travel as ArrayBuffer (RGBA Uint8ClampedArray backing store).
// Masks travel as ArrayBuffer (Uint8Array, values 0/1 unless noted).

export const MSG = {
  // popup -> SW
  TRANSLATE_PAGE: 'ct/translate-page',   // {} -> {ok} | {ok:false, error} (fire-and-forget: the run starts in the background; progress/error arrive via ct/run-progress broadcasts)
  CANCEL_RUN: 'ct/cancel-run',           // {} -> {ok}
  GET_STATUS: 'ct/get-status',           // {} -> {ok, status:{stage, progress, ...}, ownTabRunning, otherTabRunning}
  GET_MODELS: 'ct/get-models',           // {} -> {ok, models:[{id,label,labelKey,required,downloaded,sizeMismatch,files:[{id,file,bytes,expectedBytes,downloaded,bytesOk,verified,strayChunks}]}], errors} (getModelStatus shape, model-specs.js)
  DOWNLOAD_MODEL: 'ct/download-model',   // {fileId} -> {ok} (progress via MODEL_PROGRESS)
  DOWNLOAD_ALL_MODELS: 'ct/download-all-models', // {groups?} -> {ok, started:[fileId], skippedGaveUp:[{id, reason}]} (progress via MODEL_PROGRESS; groups scopes it to those model groups — the per-file Download button)
  STOP_MODEL_DOWNLOAD: 'ct/stop-model-download', // {} -> {ok, stopped} (guide Stop button: abort in-flight model downloads + persist user-stopped flag so auto paths do not restart them; explicit download clears it)
  DELETE_MODEL: 'ct/delete-model',       // {id} -> {ok}
  CHECK_LMSTUDIO: 'ct/check-lmstudio',   // {} -> {ok, detail} | {ok:false, error}
  CHECK_GEMINI: 'ct/check-gemini',       // {} -> {ok, detail} | {ok:false, error}
  PAGE_CACHE_STATS: 'ct/page-cache-stats', // {} -> {ok, count, bytes}
  CLEAR_PAGE_CACHE: 'ct/clear-page-cache', // {} -> {ok, count, bytes}
  GRANT_IMAGE_HOST: 'ct/grant-image-host', // {host, hosts[]} -> {ok} | {ok:false} (pill "Allow" button, one ask for all hosts; re-runs the pipeline on grant)
  SYNC_AUTO_START: 'ct/sync-auto-start', // {} (popup/Settings -> SW one-way: re-register the content script after a grant change)
  // SW -> popup (broadcast)
  MODEL_PROGRESS: 'ct/model-progress',   // {fileId, loaded, total} (one download broadcast also carries id = the model group)
  RUN_PROGRESS: 'ct/run-progress',       // {runId, stage, progress}
  // SW -> offscreen
  // Pixel bytes never travel in these messages: they go through the IDB pixel
  // bus (shared/pixel-bus.js) and only the lookup key crosses here.
  ML_PING: 'ml/ping',                    // {} -> {ok, loaded:{detector,baberu,inpaint}}
  ML_ENSURE: 'ml/ensure',                // {model:'detector'|'ocr-baberu'|'ocr-distil'|'ocr-hayai'|'inpaint'} -> {ok} | {ok:false,error}
  ML_DETECT: 'ml/detect',                // {key,width,height,threshold,runId,noStrip?} -> {ok, boxes:[{xyxy,label,score}], ms, inputMean}
  ML_OCR: 'ml/ocr',                      // {crops:[{id,key,width,height}], sourceLang, runId, useDistil, useHayai} -> {ok, results:[{id,text,chars,chunks,hitCeiling}], ms, engine}
  ML_INPAINT: 'ml/inpaint',              // {patches:[{id,key,maskKey,width,height}], runId, attempt?} -> {ok, results:[{id,key,width,height}], ms}
  ML_DOWNLOAD: 'ml/download',            // {fileId} -> {ok, bytes} (progress via MODEL_PROGRESS)
  ML_DOWNLOAD_STOP: 'ml/download-stop',  // {} -> {ok, stopped} (abort every in-flight model download fetch; partial chunks stay for resume)
  ML_RESET: 'ml/reset',                  // {group} -> {ok} (drop loaded sessions)
  ML_CANCEL: 'ml/cancel',                // {runId} -> {ok} (abort in-flight ML work for a run)
  ML_TRANSLATE: 'ml/translate',          // reserved: no sender/handler yet — listed so offscreen.js ML_COMPUTE_TYPES
                                          // (which serialises ML compute) and ml-worker.js's ML_COMPUTE set agree on the
                                          // string; defining it here only stops MSG.ML_TRANSLATE being undefined
  ML_DIAG: 'ml/diag',                    // MEASURE1 {runId} -> {ok, sharedArrayBuffer, crossOriginIsolated, hardwareConcurrency, numThreads, context} (realm thread facts, no model load)
  ML_INPAINT_PROGRESS: 'ml/inpaint-progress', // offscreen -> SW (one-way) {runId, frac} (pill progress + worker keep-alive)
  ML_GPU_INPAINT: 'ml/gpu-inpaint',      // Chrome GPU1: SW -> offscreen doc {patches, runId} -> {ok, results, ms, totalTiles} (doc owns one shared dedicated GPU worker across runs; doc realm itself never runs GPU sessions)
  ML_GPU_WARMUP: 'ml/gpu-warmup',        // Chrome GPU1: SW -> offscreen doc {runId} -> {ok} (pipeline start: create the shared GPU worker and load LaMa now, so the load overlaps detect/OCR/translate)
  ML_GPU_CANCEL: 'ml/gpu-cancel',        // Chrome GPU1: SW -> offscreen doc {runId} -> {ok} (watchdog hang only: terminate the shared GPU worker; idempotent)
  ML_BENCH_THREADS: 'ml/bench-threads',  // Chrome 2.0.13: SW -> offscreen doc {} -> {ok} (after a successful run: measure the best WASM thread count once, in the background; fire-and-forget)
  ML_BENCH_RESULT: 'ml/bench-result',    // Chrome 2.0.13: offscreen doc -> SW one-way {line} (benchmark progress/result lines for the panel log; no reply)
  ML_BENCH_SAVE: 'ml/bench-save',        // Chrome 2.1.19: offscreen doc -> SW one-way {key, value} (save a bench record — benchStatus or measuredThreads — to storage through the SW, whose storage writes are proven; the doc's own writes may be failing)
  ML_BENCH_KEEPALIVE: 'ml/bench-keepalive', // Chrome 2.1.21: SW -> offscreen doc {} -> {ok} (approach C: the SW pings the doc every 15s for 2 min after a run to keep it alive while the bench runs; the doc logs each ping and does NOT cancel the bench for it)
  ML_BENCH_GET: 'ml/bench-get',          // Chrome 2.1.22: offscreen doc -> SW {} -> {ok, measuredThreads, benchStatus} (the doc asks the SW for the saved bench values, because the doc's own storage reads fail like its writes; used by the self-trigger so it does not re-run a finished bench)
  // SW -> content (tabs.sendMessage)
  RUN_STARTED: 'ct/run-started',         // {runId} (marks the tab's current run; stale renders are ignored)
  RENDER: 'ct/render',                   // {runId, mode, imageDataUrl, width, height, blocks, timings, debug, srcUrl?, uid?}
  DEBUG_STAGE: 'ct/debug-stage',          // {runId, stage, payload, debug}
  PILL_NOTICE: 'ct/pill-notice',         // {text, sticky} (custom pill message, e.g. fallback status)
  SHOW_SUPPORT: 'ct/show-support',       // {checkoutUrl} -> {ok} (daily support popup the first time the free daily limit is hit each day)
  NEXT_PAGE_URL: 'ct/next-page-url',     // {learnedTexts?} -> {url|null, learnedText?} (pre-translation: what is the next page?)
  LINK_CLICKED: 'ct/link-clicked',       // {text, href} (content -> SW: a link was clicked; feeds learned next-page link text)
  // content -> SW
  OPEN_LINK: 'ct/open-link',             // {url} -> {ok} (support popup buttons; SW allowlists the URL and opens a tab)
  AUTO_START: 'ct/auto-start',           // {reason?} -> {ok} | {ok:false, skipped:true, reason} (content -> SW, acked: page loaded on an allowed site; ask for an auto run; SW acks the decision so the content script can retry until it gets through; reason names the trigger event: load-visible / visibilitychange / prerenderingchange / pageshow / poll / url-change)
  TRANSLATE_IMAGE: 'ct/translate-image', // {srcUrl} (content -> SW one-way: long-press icon tapped; translate this one image)
  LONGPRESS_SRC: 'ct/longpress-src',     // {srcUrl} (content -> SW one-way: long-press on an image; the real (data-src) URL, so the context-menu send uses it instead of the browser's placeholder srcUrl)
  SET_DEBUG_MODE: 'ct/set-debug-mode',   // {on} (content -> SW one-way: debug panel Hide button; set debugMode in settings, same as the Settings switch)
  // SW/popup <-> content (tabs.sendMessage; content is a classic script
  // with no imports, so it uses these strings literally — this is the
  // source of truth for the string values, not a live import)
  FIND_IMAGE: 'ct/find-image',           // {minImageSize} -> {ok, image} | {ok:false, error} (popup -> content: the page's main picture)
  FIND_IMAGE_BY_SRC: 'ct/find-image-by-src', // {srcUrl} -> {ok, image} | {ok:false, error} (SW -> content: image info for a manual run)
  LIST_IMAGES: 'ct/list-images',         // {minImageSize} -> {ok, images, total, diag, bigSrcs} (SW -> content: multi-pic inventory, top to bottom; slices above the limit list)
  LIST_IMAGE_HOSTS: 'ct/list-image-hosts', // {} -> {ok, hosts:[scheme://host...]} (popup -> content: distinct scheme+host of every picture's real address)
  GET_IMAGE_PIXELS: 'ct/get-image-pixels', // {srcUrl} -> {ok, dataUrl, w, h} (SW -> content: decode an image to RGBA via the page)
  GET_IMAGE_PIXELS_BY_UID: 'ct/get-image-pixels-by-uid', // {uid} -> {ok, dataUrl, w, h} (SW -> content: same, addressed by the img's uid attribute)
  FETCH_IMAGE_BYTES: 'ct/fetch-image-bytes', // {srcUrl} -> {ok, dataUrl} (SW -> content: download the image inside the page, with its cookies/referrer)
  FORCE_LOAD_IMAGES: 'ct/force-load-images', // {} -> {ok, loaded, total, ...} (SW -> content: scroll the page to load every lazy picture, then jump back)
  RUN_SUMMARY: 'ct/run-summary',         // {runId, images, failed, ignored, resumed?, alreadyDone?} (SW -> content one-way: end-of-run pill report)
};

// Store pages for the "5 stars" button — the per-browser URL. The content
// script is a classic script (no imports), so it carries these two literals
// itself; this is the source of truth.
export const STORE_URLS = {
  chrome: 'https://chromewebstore.google.com/detail/comic-translate-4-free/pndooikgcenncdohfggodonniihplppj',
  firefox: 'https://addons.mozilla.org/firefox/addon/comic-translate-4-free/',
};
export const FEEDBACK_URL = 'https://jameslee0623.github.io/Comic-Translate-4-Free/feedback.html';
export function storeUrlForFirefox(isFirefox) {
  return isFirefox ? STORE_URLS.firefox : STORE_URLS.chrome;
}
// IndexedDB: db 'ct-db', store 'models' (keyPath 'id').
// Record: {id, data:ArrayBuffer, bytes, downloadedAt}
// v2 adds store 'page-cache' (keyPath 'id') for translated pages; see
// shared/page-cache.js for its record shape.
const IDB_NAME = 'ct-db';
export const MODELS_STORE = 'models';
const IDB_STORE = MODELS_STORE;
export const PAGE_CACHE_STORE = 'page-cache';

// 2026-12-14 audit M24: one cached connection per context, not a fresh
// connection per call. getModelStatus/getModelDownloadState run on the
// popup's 3s poll, and every call used to open a connection nobody ever
// closed — long-lived contexts accumulated them, and each one blocked a
// future DB version upgrade. The cached connection closes itself on
// versionchange (another context upgrading) so it never blocks that
// upgrade, and the cache resets on close/error so the next openDb()
// reopens instead of handing back a dead handle. NOTE: callers that cache
// the returned handle themselves (offscreen, pixel-bus, page-cache) still
// hold the closed handle after a versionchange — their next transaction
// throws InvalidStateError rather than blocking the upgrade forever,
// which is the correct failure for a schema change. No version bump is
// introduced here: the DB stays at v2.
let dbPromise = null;
export function openDb() {
  if (dbPromise) return dbPromise;
  let promise;
  let blocked = false;
  promise = new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_NAME, 2);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(IDB_STORE)) {
        db.createObjectStore(IDB_STORE, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(PAGE_CACHE_STORE)) {
        db.createObjectStore(PAGE_CACHE_STORE, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      // Reaudit LOW: a blocked open rejected + reset the cache, but
      // the pending request later succeeded uncached and never
      // closed — an orphan connection blocking the next version
      // upgrade, the exact failure onblocked exists to surface.
      if (blocked) { try { db.close(); } catch { /* already closed */ } return; }
      db.onversionchange = () => {
        // Another context is upgrading the DB: close so we do not block
        // it, and drop the cache so the next openDb() reopens at the
        // new version.
        if (dbPromise === promise) dbPromise = null;
        try { db.close(); } catch { /* already closed */ }
      };
      db.onclose = () => {
        // Abnormal close (storage evicted, browser shutting the DB
        // down): do not hand this handle out again.
        if (dbPromise === promise) dbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => { if (dbPromise === promise) dbPromise = null; reject(req.error); };
    // A version upgrade (v1 -> v2) blocks until every other context closes its
    // connection. Without this the promise would never settle and the caller
    // would hang with no error — the offscreen document keeps its connection
    // cached for its whole lifetime, so this is reachable in practice.
    // (Connections opened through openDb now close on versionchange, so
    // this only fires for a context still running older code.)
    req.onblocked = () => { blocked = true; if (dbPromise === promise) dbPromise = null; reject(new Error(
      'another extension context is still holding the model database open — close other tabs of this extension and retry')); };
  });
  dbPromise = promise;
  // A failed open must not poison the cache (also covers a synchronous
  // throw inside the executor, before the handlers above could reset).
  promise.catch(() => { if (dbPromise === promise) dbPromise = null; });
  return dbPromise;
}

export async function idbGet(db, id) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(IDB_STORE, 'readonly');
    const rq = tx.objectStore(IDB_STORE).get(id);
    rq.onsuccess = () => resolve(rq.result || null);
    rq.onerror = () => reject(rq.error);
    // M24: an aborted read fires neither request handler reliably —
    // without this the promise can hang unsettled.
    tx.onabort = () => reject(tx.error || new DOMException('storage read aborted', 'AbortError'));
  });
}

export async function idbPut(db, record) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(IDB_STORE, 'readwrite');
    tx.objectStore(IDB_STORE).put(record);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    // An aborted transaction (quota exceeded, storage evicted mid-write) fires
    // neither oncomplete nor onerror, so without this the promise hangs
    // forever and the pipeline stalls with no message.
    tx.onabort = () => reject(tx.error || new DOMException('storage write aborted (quota?)', 'AbortError'));
  });
}

export async function idbDel(db, id) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(IDB_STORE, 'readwrite');
    tx.objectStore(IDB_STORE).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new DOMException('storage delete aborted', 'AbortError'));
  });
}

// 1.4.0 (m5): list every key in the models store. Used by
// pixelPruneRun (shared/pixel-bus.js) to find a dead run's staged pixel
// payloads after background death (the pipeline finally never ran).
export async function idbKeys(db) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(IDB_STORE, 'readonly');
    const rq = tx.objectStore(IDB_STORE).getAllKeys();
    rq.onsuccess = () => resolve(rq.result || []);
    rq.onerror = () => reject(rq.error);
    tx.onabort = () => reject(tx.error || new DOMException('storage read aborted', 'AbortError'));
  });
}
