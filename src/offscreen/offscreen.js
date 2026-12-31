// Offscreen ML host: owns ALL onnxruntime-web sessions (detector,
// Baberu OCR, LaMa inpainter). The service worker orchestrates; this document only runs
// inference. Models are read from the shared IndexedDB ('ct-db'/'models').
// Verified: ort 1.30 threaded WASM runs here with numThreads=1 and no COOP/COEP
// (chrome-extension: pages get SharedArrayBuffer without crossOriginIsolated).
import { MSG, openDb, idbGet, idbPut } from '../shared/contracts.js';
import { ALL_FILES, downloadFileToIdb, stampVerifiedSha256, isModelDownloadStoppedError, readChunked, verifyBufferHash, ocrEngineForLang, BABERU_VOCAB_ASSET, DISTIL_VOCAB_ASSET } from '../shared/model-specs.js';
import { Detector } from './ml/detector.js';
import { BaberuOCR } from './ml/baberu.js';
import { DistilOCR } from './ml/distil.js';
import { HayaiOCR, koreanGuard } from './ml/hayai.js';
import { meanBrightness } from '../shared/image-ops.js';
import { Inpainter } from './ml/inpaint.js';
import { tileOrigins, TILE_MAX } from '../shared/textblock.js';
import { pixelPut, pixelPeek } from '../shared/pixel-bus.js';

// Worker-safe: a Firefox inpaint worker imports this module, and a worker
// may not have chrome.runtime. Fall back to a path relative to this script:
// both offscreen.html and background/ml-worker.js sit one level under
// src/, so ../offscreen/vendor/ resolves to the same dir in both.
if (typeof ort !== 'undefined') {
  try {
    ort.env.wasm.wasmPaths = chrome.runtime.getURL('src/offscreen/vendor/');
  } catch {
    try { ort.env.wasm.wasmPaths = new URL('../offscreen/vendor/', self.location.href).href; } catch {}
  }
} else {
  // ort script failed to load. Do NOT throw at import: on Firefox that
  // kills background-ff's Promise.all, __ctMlHandlers is never set, and
  // every ML call fails with nothing in the diagnostic log. Importing
  // cleanly lets ML_PING answer and each compute handler fail with its
  // own named error.
  try { console.error('[ct] ort global missing — ML sessions cannot load'); } catch {}
}
// WASM threads ON, all detected cores, no cap (Chrome 2.0.3).
// Correction to the 1.2.10 note: 1.2.8 (threads on, full-res inpaint)
// works — threads are proven safe. 1.2.9 stalled because of half-res
// inpaint, not threads, so threads are back and half-res is removed
// (see inpaint.js). Set before any session is created (ensureModel
// below). Other users may have more cores than this Mac's 10, so the
// old 10 cap is removed: a 16-core machine uses 16 threads, a 4-core
// machine uses 4. Firefox is unaffected in practice:
// SharedArrayBuffer is off there, so ORT still runs single-threaded
// (thread-info numThreads 1) regardless of core count.
const __ctLowMemAtImport = (() => { try { const n = navigator || {}; const ua = n.userAgent || '';
  return /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && n.maxTouchPoints > 1)
    || /iPhone|iPad|iPod/.test(n.platform || '') || (typeof n.deviceMemory === 'number' && n.deviceMemory > 0 && n.deviceMemory <= 2);
} catch { return false; } })();
if (typeof ort !== 'undefined') ort.env.wasm.numThreads = __ctLowMemAtImport ? 1 : Math.max(1, (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 4);

// Chrome 2.0.13: measured thread count (ML_BENCH_THREADS). The benchmark
// runs once, in the background, after a successful run, and saves the
// fastest count for this machine (measuredThreads). Later runs use it
// instead of the raw core count. numThreads only takes effect before a
// session is created, so threadsReady() re-reads storage on every call
// (inside ensureModel, at the start of a run before any session is
// used): when a stored count differs from the one already applied, it
// sets numThreads and drops the cached WASM sessions, so the next
// ensureModel recreates them with the new pool. That is what makes the
// measured count real on the next run — the old code read storage once
// at doc load and cached it, so a bench result saved after load never
// applied until a reload. Never throws: any failure keeps the current
// count. The GPU worker is a separate realm and is not affected.
// The big/small-core split is why this measurement matters at all: the
// browser only reports the total core count, so the best count (usually
// near the big-core count) has to be measured, not assumed.
// (2.0.16: re-read + reset; was read-once at load.)
// (2.0.18: the measurement is permanent — saved to storage.local AND
// storage.sync, read from local with sync as fallback. A cache clear
// that wipes local storage must not lose it or re-trigger the bench:
// sync lives in a separate store a local clear does not touch. Chrome
// close and reboot already keep both stores. It runs once, the first
// time the models exist (after the first successful run — at install
// the models are not downloaded yet, so there is nothing to measure),
// and then never again.)
async function readMeasuredThreads() {
  try {
    const local = (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) ? chrome.storage.local : null;
    if (local) {
      const saved = await local.get('measuredThreads');
      if (saved && saved.measuredThreads) return saved.measuredThreads;
    }
  } catch {}
  try {
    const sync = (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.sync) ? chrome.storage.sync : null;
    if (sync) {
      const saved = await sync.get('measuredThreads');
      // A partial record is one machine's in-progress timings; resuming
      // from another machine's timings (same core count, different CPU)
      // picks the winner from foreign measurements. Only a complete
      // result may cross devices via sync.
      if (saved && saved.measuredThreads && !saved.measuredThreads.partial) {
        // Restore the local copy so later reads are fast and the result
        // survives even if sync is unavailable later.
        try { await chrome.storage.local.set({ measuredThreads: saved.measuredThreads }); } catch {}
        return saved.measuredThreads;
      }
    }
  } catch {}
  return null;
}
async function saveMeasuredThreads(value) {
  // Partial records stay local (below): the SW save writes sync too,
  // so sending a partial would overwrite a complete synced record.
  if (!value.partial) saveBenchViaSw('measuredThreads', value);
  try { await chrome.storage.local.set({ measuredThreads: value }); } catch {}
  // Partial timings stay on this machine (see readMeasuredThreads):
  // syncing them lets a second device resume from foreign timings.
  if (!value.partial) {
    try { await chrome.storage.sync.set({ measuredThreads: value }); } catch {}
  }
}
let threadsApplied = __ctLowMemAtImport ? 1 : Math.max(1, (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 4);
let threadsApplying = null;
async function threadsReady() {
  if (threadsApplying) { try { await threadsApplying; } catch {} return; }
  threadsApplying = (async () => {
    try {
      const m = await readMeasuredThreads();
      // The saved value syncs across machines (storage.sync), so it may
      // describe a different machine: 10 threads measured on a 10-core
      // Mac must not oversubscribe a 4-core laptop forever, and a small
      // count from a weak machine must not cap a big one. A record
      // whose hardwareConcurrency differs from this machine is foreign
      // — ignore it and keep the raw core count (the bench skip path
      // already compares this way). A record with no core count
      // (legacy/corrupt) is clamped to this machine's cores, which is
      // also the sane upper bound for any value.
      const cores = Math.max(1, (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 4);
      const foreign = m && Number.isInteger(m.hardwareConcurrency) && m.hardwareConcurrency !== cores;
      const wanted = __ctLowMemAtImport ? 1 : (!foreign && m && Number.isInteger(m.threads) && m.threads >= 1)
        ? Math.min(m.threads, cores) : null;
      if (wanted !== null && wanted !== threadsApplied) {
        threadsApplied = wanted;
        ort.env.wasm.numThreads = wanted;
        // The old pool is fixed at first session creation — drop the
        // cached sessions so they are recreated with the new count.
        await resetGroup('*');
      }
    } catch {}
  })();
  try { await threadsApplying; } catch {} finally { threadsApplying = null; }
}
threadsReady();

// Chrome 2.0.13: one benchmark line to the panel log (via the SW, which
// owns diagPush) plus the offscreen doc console. Fire-and-forget.
// 2.1.14: persist the bench's state to storage so the next run can report
// it even if the SW restarts (benchLog lines are lost on SW restart, so a
// missing bench line never proved the bench did not run). The persisted
// trace carries it, so one run shows whether the bench ran, which counts it
// measured, and why it stopped.
// 2.1.19: save a bench record through the SW. The doc's own storage
// writes may be failing — the bench never saves a status and the doc
// leaves no received marker, yet the SW's storage writes work (the
// trigger record is saved and the SW reads it). The SW writes the same
// key to storage, so the bench's result persists even if the doc's own
// write is lost. Fire-and-forget: the bench never waits for it.
function saveBenchViaSw(key, value) {
  // 2.1.20: log the send, so the trace proves the doc asked the SW to save.
  try { benchLog('threads bench save send ' + key + '=' + (key === 'benchStatus' ? (value.state || '?') : (value.threads != null ? value.threads : '?'))); } catch {}
  try {
    const p = chrome.runtime.sendMessage({ type: MSG.ML_BENCH_SAVE, key, value });
    if (p && p.catch) p.catch(() => {});
  } catch {}
}
async function saveBenchStatus(state, extra = {}) {
  const value = { state, ...extra, updatedAt: new Date().toISOString() };
  saveBenchViaSw('benchStatus', value);
  try {
    await chrome.storage.local.set({ benchStatus: value });
  } catch {}
}
async function readBenchStatus() {
  try {
    const saved = await chrome.storage.local.get('benchStatus');
    return (saved && saved.benchStatus) || null;
  } catch { return null; }
}

function benchLog(line) {
  try { console.log('[ct-threads] ' + line); } catch {}
  try {
    const p = chrome.runtime.sendMessage({ type: MSG.ML_BENCH_RESULT, line });
    if (p && p.catch) p.catch(() => {});
  } catch {}
}

// 2.0.21: the benchmark is idle-time work. A new run interrupts it:
// benchCancel() stops the in-flight count and the loop, saves nothing,
// and the extension keeps the raw core count until a later bench
// finishes and overwrites it. The SW re-triggers the bench after the
// next successful run, so an interrupted bench simply retries later.
let benchCancelled = false;
let benchCancelResolve = null;
function benchCancel() {
  if (!benchRunning) return;
  benchCancelled = true;
  if (benchCancelResolve) { const r = benchCancelResolve; benchCancelResolve = null; try { r(); } catch {} }
}

// Time one thread count in a fresh worker (a fresh realm, because the
// pool size is fixed at first session creation). Resolves the full
// chain result {visionMs, prefillMs, stepMs, totalMs} or null on any
// failure, timeout or cancel — a failed count is skipped, never fatal. Timeout
// 120s (a bound, not a target): the worker loads three models
// (~122MB) and creates three sessions, so it needs more room than the
// old step-only worker's 60s.
function benchOneCount(threads) {
  return new Promise((resolve) => {
    let worker;
    let timer;
    let settled = false;
    const done = (v) => { if (settled) return; settled = true; benchCancelResolve = null; clearTimeout(timer); try { worker.terminate(); } catch {} resolve(v); };
    try { worker = new Worker(chrome.runtime.getURL('src/background/ml-bench-worker.js')); } catch { resolve(null); return; }
    // Wait — the bench worker's 'bench-result' message. The worker has no timeout
    // of its own, so without this a hung worker would wedge benchRunning forever.
    // 120s is a bound, not a target: it loads three models (~122MB) and creates
    // three sessions, so it needs more than the old step-only worker's 60s — but
    // 120s is just 2x that old bound, with no measurement cited. A timeout here
    // is non-fatal (that count is skipped), so an over-long bound only costs time.
    timer = setTimeout(() => done(null), 120000);
    benchCancelResolve = () => done(null);
    worker.onmessage = (e) => {
      const d = e && e.data;
      if (!d || d.type !== 'bench-result' || d.threads !== threads) return;
      // Pass a worker-reported error through (truncated by the logger)
      // so a failed count is diagnosable from the panel log instead of
      // just 'failed' — the 2.0.20 all-failed run gave no reason.
      done(d.ok && typeof d.totalMs === 'number' ? { visionMs: d.visionMs, prefillMs: d.prefillMs, stepMs: d.stepMs, totalMs: d.totalMs } : { error: d.error || 'unknown error' });
    };
    worker.onerror = () => done(null);
    try { worker.postMessage({ type: 'bench', threads, steps: 20, warmup: 2 }); }
    catch { done(null); }
  });
}

// 2.0.24: bench keepalive — held ONLY while the benchmark measures.
// The bench runs in a background offscreen doc the browser can
// freeze/throttle when idle (James: >10 min, still no result). An open
// runtime Port to a DIFFERENT context, with heartbeat messages across
// it, is the documented activity that keeps an event page / worker
// alive; a silent self-connect is not (see the FIX3 comment in
// service-worker.js — the SW accepts this Port name). The doc opens the
// Port when the bench starts measuring and disconnects it when the
// bench ends or is cancelled, so the hold exists only for the
// measurement — never always-on. Best-effort: if the Port cannot open,
// the bench still runs (and still resumes, 2.0.23).
let benchKeepAlivePort = null;
let benchKeepAliveTimer = null;
function benchKeepAliveStart() {
  try {
    if (typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.connect) return;
    const port = chrome.runtime.connect({ name: 'ct-bench-keepalive' });
    benchKeepAlivePort = port;
    try { port.onDisconnect.addListener(() => { if (benchKeepAlivePort === port) benchKeepAlivePort = null; }); } catch {}
    try {
      // Wait — heartbeat every 20s on the bench keepalive Port, keeping the SW/doc
      // alive while the bench measures (an open Port with traffic is the documented
      // activity signal; a silent self-connect is not). TODO: the 20s interval cites
      // no source in the code — no idle-freeze threshold is stated here to show 20s
      // is safely under it. Verify against the SW idle limit before trusting it.
      benchKeepAliveTimer = setInterval(() => {
        try { if (benchKeepAlivePort) benchKeepAlivePort.postMessage({ beat: Date.now() }); } catch {}
      }, 20000);
    } catch {}
  } catch {}
}
function benchKeepAliveStop() {
  try { if (benchKeepAliveTimer) { clearInterval(benchKeepAliveTimer); benchKeepAliveTimer = null; } } catch {}
  try { if (benchKeepAlivePort) { benchKeepAlivePort.disconnect(); benchKeepAlivePort = null; } } catch {}
}

// Chrome 2.0.13: measure the best WASM thread count once, in the
// background. Counts tried (2.0.26): start from max(3, ceil(cores/4)),
// then 4, 5, 6, then +2 (even only) up to the total — 10 cores ->
// 3,4,5,6,8,10; 32 cores -> 8,10,12,... Stop early when a count is
// >10% slower than the best so far (2.0.26); after a stop, the total
// is not tested. The old doubling spread (1,2,4,8,10) missed the
// commonest big-core counts (6, 12). See the 2.0.26 comment below
// for why each part of the set exists.
// Each count times the FULL Baberu chain in its own worker (median
// vision + median prefill + 20 steps, per representative crop; 2.0.20
// — the old step-only timing could not prove the overall winner, since
// the steps are only ~20% of OCR time and vision may scale the other
// way). The winner is the smallest count within 5% of the lowest
// total — same speed for less CPU. Saved to storage (measuredThreads,
// with the core count it was measured on); the next run uses it via
// threadsReady.
// Skips on Firefox (no SharedArrayBuffer: every count would be 1 thread),
// while a benchmark is already running, and when a result for this core
// count already exists.
let benchRunning = false;
let benchStartedAt = 0;
let benchAndroidSkipLogged = false;
function isAndroidDevice() {
  try { return /Android/i.test((typeof navigator !== 'undefined' && navigator.userAgent) || ''); } catch { return false; }
}
// 2.1.17: a bench that never finishes wedges benchRunning forever, so
// every later trigger is a no-op and the status stays 'none'. A bench
// measures at most [3,4,5] then early-stops (~30-90s on the M4), so a
// bench running longer than 3 minutes is stuck (a hung storage call or
// a throttled doc) — treat it as stale, reset, and start fresh. The
// next trigger after a run retries, so a wedged bench gets a fresh
// attempt on every run instead of blocking the bench forever.
const BENCH_STALE_MS = 3 * 60 * 1000;
// 2.1.21 (approach B): the doc starts the bench itself when idle.
// The SW trigger may never reach a discarded doc, so the doc watches
// its own idle time: 10s after the last message, if no complete save
// exists and no bench is running, it starts the bench. Any new message
// (except a keepalive ping) resets the timer, so the bench never
// competes with a run. Each approach logs its own outcome, so one run
// shows which worked and which failed.
let benchSelfStartTimer = null;
function scheduleBenchSelfStart() {
  try { if (benchSelfStartTimer) clearTimeout(benchSelfStartTimer); } catch {}
  // Wait — 10s with no (non-keepalive, non-pre-translate) message before the doc
  // starts the bench itself. No "doc idle" event exists, so a re-armed timer is the
  // only idle signal. TODO: the 10s value is an unsourced heuristic — verify; too
  // short and the bench competes with runs, too long and it rarely fires.
  benchSelfStartTimer = setTimeout(() => {
    try { maybeBenchSelfStart(); } catch {}
  }, 10000);
}
async function maybeBenchSelfStart() {
  try {
    // 2.1.25: log only lines that tell something. The old code logged
    // "already running, skipping" and "already measured N, skipping" on
    // every idle fire — in the steady state that is dozens of identical
    // lines. Now: silence on skip (the bench's own lines already show
    // it running; the persisted trace already shows "bench done best N").
    if (benchRunning) { return; }
    if (isAndroidDevice()) { return; } // bench is desktop-only (see runThreadBenchmark)
    // 2.1.22: ask the SW for the saved value — the doc's own storage
    // reads fail like its writes, so a local read always says nothing
    // is saved and the bench would re-run after every run. The SW's
    // reads work. Fall back to a local read if the SW does not reply.
    let m = null;
    try {
      const reply = await chrome.runtime.sendMessage({ type: MSG.ML_BENCH_GET });
      if (reply && reply.ok) m = reply.measuredThreads || null;
    } catch {}
    if (!m) { try { m = await readMeasuredThreads(); } catch {} }
    const cores = (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 4;
    if (m && m.method === 'full-chain' && m.hardwareConcurrency === cores && Number.isInteger(m.threads)) {
      return;
    }
    benchLog('threads bench self-start: idle 10s, starting');
    runThreadBenchmark().catch(() => {});
  } catch (e) {
    try { benchLog('threads bench self-start error: ' + String((e && e.message) || e)); } catch {}
  }
}
async function runThreadBenchmark() {
  if (benchRunning) {
    if (Date.now() - benchStartedAt > BENCH_STALE_MS) {
      benchLog('threads bench stale (running >3m) — resetting and starting fresh');
      benchRunning = false;
      benchCancelled = false;
    } else {
      // 2.1.20: this silent return was invisible — log it so the trace
      // proves the bench was blocked by a running bench, not never called.
      benchLog('threads bench skip: already running, started ' + Math.round((Date.now() - benchStartedAt) / 1000) + 's ago');
      return;
    }
  }
  if (typeof document === 'undefined') return; // offscreen-document realm only
  // Android Chrome: the bench loads ~122MB of models per thread count
  // in fresh workers. On a phone that is battery/heat for a count the
  // raw-core default already approximates, and the result would sync
  // to desktops. Desktop-only; the phone keeps the core count.
  if (isAndroidDevice()) {
    if (!benchAndroidSkipLogged) { benchAndroidSkipLogged = true; benchLog('threads bench skipped: Android (desktop-only)'); }
    return;
  }
  if (typeof SharedArrayBuffer === 'undefined') { benchLog('threads bench skipped: no SharedArrayBuffer'); return; }
  benchRunning = true;
  benchStartedAt = Date.now();
  benchCancelled = false;
  // 2.1.14: hold the doc awake from the very start of the bench, before
  // any await. The keepalive was opened only once measuring began, so a
  // doc discarded in the gap (read storage, then measure) killed the
  // bench silently and nothing was ever saved. benchKeepAliveStop in the
  // finally still releases it.
  benchKeepAliveStart();
  // 2.1.18: log immediately, before any await, so the next run can prove
  // the bench started even if it dies before the first status save.
  benchLog('threads bench started');
  try {
    const cores = (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 4;
    // 2.0.26: new bench spread (James's design, from CPU research
    // 2021-2026 — big-core counts cluster at 4, 6, 8, 10, 12, with
    // 3 and 5 on binned Apple chips; big cores are at least 1/3 of
    // total, so cores/4 is always below the big-core count; no odd
    // big-core count above 6 exists).
    // - 1 core: no test, use 1 thread.
    // - 2 cores: test 1 and 2 (could be 1 big + 1 small).
    // - 3+ cores: start from max(3, ceil(cores/4)), then 4, 5, 6,
    //   then +2 (even only) up to the total. The total itself is
    //   included when the run reaches it (it can be odd, e.g. 11).
    // - Early stop (below): when a count is >10% slower than the
    //   best so far, stop — the total is not tested after a stop.
    //   Noise is 6-11% on the M4, so 10% avoids false stops; the
    //   true gap from the best to the next count is 8-12%.
    if (cores <= 1) {
      benchLog('threads bench skipped: single core, using 1 thread');
      try { await saveMeasuredThreads({ threads: 1, method: 'full-chain', timings: {}, hardwareConcurrency: cores, measuredAt: new Date().toISOString() }); } catch {}
      return;
    }
    const benchCounts = (c) => {
      if (c === 2) return [1, 2];
      // 2.3.29: floor is 2, not 3 — 2-big-core CPUs exist and are still
      // sold (Intel Core Ultra 5 115U, Dec 2023, 2P+4E+2LP-E = 8 cores).
      // On a 2-big-core chip 2 threads can be the best, so the bench
      // must test it. ceil(c/4) is <= 2 only when c <= 8, so lowering
      // the floor only adds 2 on small-core machines, where a
      // 2-big-core chip is plausible; 10+ core machines are unchanged.
      const start = Math.max(2, Math.ceil(c / 4));
      const list = [];
      let n = start;
      while (n <= 6 && n <= c) { list.push(n); n++; }
      if (n % 2 === 1) n++;
      while (n <= c) { list.push(n); n += 2; }
      if (list.length && list[list.length - 1] !== c) list.push(c);
      return list;
    };
    const counts = benchCounts(cores);
    // 2.0.23: RESUMABLE. The bench runs in a background offscreen doc
    // that the browser can freeze/throttle when idle, and a new run can
    // cancel it — and until now it saved NOTHING until every count was
    // done, so each attempt restarted from count 1 and never finished
    // (James: >10 min, still no result). Now each count's timings are
    // saved the moment that count finishes (partial: true, no winner
    // yet, so threadsReady ignores it), and the next trigger resumes
    // from the counts still missing instead of starting over. A cancel
    // or freeze loses at most the in-flight count. A complete save
    // (integer threads winner) still skips the bench entirely, and a
    // partial from a different core count is discarded. A count that
    // fails is retried on the next trigger (its slot stays empty).
    // method 'full-chain' (2.0.20): an older step-only result has no
    // method, so it is re-measured once with the full chain instead
    // of being kept — the old number answered a different question.
    const timings = {};
    try {
      // 2.1.20: log the storage read, so the trace proves the bench
      // reached it and what it found.
      benchLog('threads bench read storage: start');
      const m = await readMeasuredThreads();
      benchLog('threads bench read storage: ' + (m ? 'method=' + (m.method || 'none') + ' threads=' + (m.threads === undefined ? 'none' : m.threads) + ' timings=' + (m.timings ? Object.keys(m.timings).length : 0) : 'nothing saved'));
      if (m && m.method === 'full-chain' && m.hardwareConcurrency === cores && Number.isInteger(m.threads)) {
        benchLog('threads bench skipped: already measured ' + m.threads + ' threads');
        return;
      }
      // 2.0.25: diagnostic — the bench re-measured after every run in
      // 2.0.24 even though a complete save existed. Log what was read so
      // the next run proves whether the skip sees the save.
      if (m && m.method === 'full-chain' && m.hardwareConcurrency === cores && m.timings && typeof m.timings === 'object') {
        for (const n of counts) {
          const t = m.timings[n];
          if (t && typeof t.total === 'number' && typeof t.vision === 'number' && typeof t.prefill === 'number' && typeof t.step === 'number') {
            timings[n] = { vision: t.vision, prefill: t.prefill, step: t.step, total: t.total };
          }
        }
      }
    } catch {}
    const results = [];
    for (const n of counts) {
      const t = timings[n];
      if (t) results.push({ threads: n, visionMs: t.vision, prefillMs: t.prefill, stepMs: t.step, totalMs: t.total });
    }
    const remaining = counts.filter((n) => !timings[n]);
    if (remaining.length) {
      benchLog('threads bench started, testing ' + remaining.join(', ') + ' threads' + (results.length ? ' (resuming, ' + results.length + ' already measured)' : ''));
      try { await saveBenchStatus('running', { testing: remaining, measured: results.map((r) => r.threads) }); } catch {}
    } else {
      benchLog('threads bench resuming, all counts already measured — picking the winner');
    }
    // 2.0.26: early stop. When a count is >10% slower than the best
    // so far, the curve has turned — further counts only add slower
    // efficiency cores, and the total will not recover (on the M4 the
    // total was 17% slower than the best). Stop here and do not test
    // the total. The 10% line is above the 6-11% measurement noise,
    // so a noisy count does not stop the bench by itself.
    let stoppedEarly = false;
    for (const n of remaining) {
      if (benchCancelled) break;
      const r = await benchOneCount(n);
      if (benchCancelled) break;
      if (r != null && !r.error && typeof r.totalMs === 'number') {
        results.push({ threads: n, ...r });
        timings[n] = { vision: Math.round(r.visionMs * 10) / 10, prefill: Math.round(r.prefillMs * 10) / 10, step: Math.round(r.stepMs * 10) / 10, total: Math.round(r.totalMs * 10) / 10 };
        benchLog('threads bench ' + n + ' threads: vision ' + Math.round(r.visionMs) + 'ms prefill ' + Math.round(r.prefillMs) + 'ms step ' + Math.round(r.stepMs * 10) / 10 + 'ms/step total ' + Math.round(r.totalMs) + 'ms/crop');
        // Save after EVERY count — a cancel/freeze loses at most the
        // in-flight count, never the ones already measured.
        // 2.0.25: preserve the saved winner. A partial must never
        // overwrite a complete result and destroy its threads — that
        // left storage with no winner, so the next run could not apply
        // the measured count and the next bench could not skip.
        try {
          const prev = await readMeasuredThreads().catch(() => null);
          const keep = (prev && Number.isInteger(prev.threads)) ? { threads: prev.threads } : {};
          await saveMeasuredThreads({ ...keep, method: 'full-chain', timings, hardwareConcurrency: cores, measuredAt: new Date().toISOString(), partial: true });
          await saveBenchStatus('running', { measured: results.map((x) => x.threads) });
        } catch {}
        // 2.0.26: stop when this count is >10% slower than the best
        // measured so far (the best includes this count, so a new
        // best never triggers a stop — only a real decline does).
        if (results.length > 1) {
          const bestSoFar = Math.min(...results.map((x) => x.totalMs));
          if (r.totalMs > bestSoFar * 1.10) {
            stoppedEarly = true;
            benchLog('threads bench ' + n + ' threads: ' + Math.round((r.totalMs / bestSoFar - 1) * 100) + '% slower than best — stopping early, total not tested');
            break;
          }
        }
      } else if (r && r.error) {
        benchLog('threads bench ' + n + ' threads: failed: ' + String(r.error).slice(0, 120));
      } else {
        benchLog('threads bench ' + n + ' threads: failed');
      }
    }
    if (benchCancelled) { benchLog('threads bench cancelled: interrupted by a new run, keeping ' + cores + ' threads — progress saved, resumes next run'); try { await saveBenchStatus('cancelled', { measured: results.map((x) => x.threads) }); } catch {} return; }
    if (!results.length) { benchLog('threads bench: no count succeeded, keeping ' + cores + ' threads'); try { await saveBenchStatus('failed', { measured: [] }); } catch {} return; }
    const missing = counts.filter((n) => !timings[n]);
    // 2.0.26: an early stop is a decision, not a failure — the
    // untested counts were skipped on purpose, so pick the winner
    // from the counts actually measured and save it complete. The
    // bench will not resume the skipped counts on the next trigger.
    if (!stoppedEarly && missing.length) {
      benchLog('threads bench: ' + missing.join(', ') + ' threads not measured yet — will retry next run');
      try { await saveBenchStatus('incomplete', { measured: results.map((x) => x.threads), missing }); } catch {}
      return;
    }
    const minTotal = Math.min(...results.map((r) => r.totalMs));
    const best = results.filter((r) => r.totalMs <= minTotal * 1.05).sort((a, b) => a.threads - b.threads)[0];
    try {
      await saveMeasuredThreads({ threads: best.threads, method: 'full-chain', timings, hardwareConcurrency: cores, measuredAt: new Date().toISOString() });
      await saveBenchStatus('done', { best: best.threads, measured: results.map((x) => x.threads) });
    } catch {}
    benchLog('threads bench best ' + best.threads + ' threads (was ' + cores + '), total ' + Math.round(best.totalMs) + 'ms/crop — used from the next run');
  } finally {
    benchKeepAliveStop(); // 2.0.24: release the measurement-only hold (also on cancel)
    benchRunning = false;
    benchStartedAt = 0;
    benchCancelled = false;
  }
}

const detector = new Detector();
const baberu = new BaberuOCR();
const distil = new DistilOCR();
const hayai = new HayaiOCR();
const inpainter = new Inpainter();

// Groups whose model file was re-downloaded while a run was using the
// session. The reset is deferred to the next ensureModel (see below) —
// resetting in the download handler would dispose a live run's session
// and kill its inference (2.2.12).
const staleGroups = new Set();

// M5 (Firefox realm split): ML_DOWNLOAD runs in the background-page
// realm, compute in the ml-worker realm — staleGroups above only marks
// the realm that downloaded, so the worker kept inferring with old
// model bytes after a download-over-existing until it restarted. The
// realms share IndexedDB, so the download also stamps a marker record
// there and ensureModel (any realm) resets a session loaded before the
// marker. Same deferred semantics as staleGroups: the reset happens at
// the next ensureModel, never mid-inference. This also covers the
// Chrome GPU worker's LaMa session after a re-download. Marker ids
// cannot collide with model file ids (none contains ':'); model
// listing/deletion enumerate known file ids only, so the extra record
// is invisible to them.
const staleMarkerId = (group) => 'ct-stale:' + group;
const sessionLoadedAt = {}; // kind -> Date.now() when its session loaded in THIS realm
async function readStaleMarker(group) {
  try {
    const rec = await idbGet(await getDb(), staleMarkerId(group));
    return (rec && typeof rec.at === 'number') ? rec.at : 0;
  } catch { return 0; } // best effort: staleGroups still covers same-realm
}

// Drop loaded ORT sessions so the next inference re-reads model files from
// IndexedDB. group: 'detector' | 'ocr-baberu' | 'ocr-distil' | 'ocr-hayai' | 'inpaint' | '*'.
async function resetGroup(group) {
  // Returns true only when a loaded session was actually released —
  // OOM retry is allowed only when memory was really freed.
  let freed = false;
  if (group === 'detector' || group === '*') { if (detector.loaded) freed = true; await detector.reset(); delete sessionLoadedAt.detector; }
  if (group === 'ocr-baberu' || group === '*') { if (baberu.loaded) freed = true; await baberu.reset(); delete sessionLoadedAt['ocr-baberu']; }
  if (group === 'ocr-distil' || group === '*') { if (distil.loaded) freed = true; await distil.reset(); delete sessionLoadedAt['ocr-distil']; }
  if (group === 'ocr-hayai' || group === '*') { if (hayai.loaded) freed = true; await hayai.reset(); delete sessionLoadedAt['ocr-hayai']; }
  if (group === 'inpaint' || group === '*') { if (inpainter.loaded) freed = true; await inpainter.reset(); delete sessionLoadedAt.inpaint; }
  return freed;
}

// WASM OOM signatures from ORT/Emscripten. Matches ml-bridge.js's OOM_RE.
const OOM_RE = /out of memory|no available backend|aborted\s*\(/i;
const isOom = e => OOM_RE.test(String((e && e.message) || e || ''));

async function getDb() {
  // Never cache the handle in this module: if the connection dies
  // (version change from another context, browser reclaim), a cached
  // handle throws on every modelBuffer call for the life of the
  // document. openDb() owns the connection lifecycle and hands back a
  // live one (reopening after close/versionchange).
  return openDb();
}

async function modelBuffer(id) {
  const db = await getDb();
  const rec = await idbGet(db, id);
  if (!rec) throw new Error(`model "${id}" not in local cache — download it from the popup first`);
  const spec = ALL_FILES.find(f => f.id === id);
  // A legacy record may lack the bytes field entirely while its data
  // is intact — only a present-but-wrong count is corruption here;
  // the actual buffer length is checked below either way.
  if (spec && spec.bytes && rec.bytes != null && rec.bytes !== spec.bytes) {
    throw new Error(
      `cached model "${id}" is ${rec.bytes} bytes but should be ${spec.bytes} — ` +
      `it is the wrong file or a truncated download. Delete it in the popup and download it again.`);
  }
  // 2.4.35 (Tier 1-6): a legacy single-record file whose manifest claims
  // the full size but whose stored data is shorter is truncated — fail
  // here with a clear message instead of feeding a short buffer to ONNX.
  if (rec.data && spec && spec.bytes && rec.data.byteLength !== spec.bytes) {
    throw new Error(
      `cached model "${id}" is ${rec.data.byteLength} bytes but should be ${spec.bytes} — ` +
      `it is the wrong file or a truncated download. Delete it in the popup and download it again.`);
  }
  const buf = rec.data ? rec.data : (rec.chunks ? await readChunked(db, id, rec) : null);
  if (!buf) throw new Error(`cached model "${id}" is corrupt — delete it in the popup and download it again`);
  if (spec && spec.bytes && buf.byteLength !== spec.bytes) {
    throw new Error(
      `cached model "${id}" is ${buf.byteLength} bytes but should be ${spec.bytes} — ` +
      `it is the wrong file or a truncated download. Delete it in the popup and download it again.`);
  }
  // 2.4.36 (M2): first-load integrity — a right-size wrong-content file
  // already in the cache reports "done", so it is never re-downloaded
  // and the download path's hash check never fires for it. Verify once
  // here, on the bytes already in memory for ONNX (no extra reassembly),
  // and stamp the manifest with the hash it passed so later loads skip
  // the hash. A mismatch fails fast with a clear message instead of
  // feeding garbage to ONNX. The user deletes it in the popup and
  // re-downloads; the fresh bytes are hash-checked before caching.
  if (spec && spec.sha256 && rec.verifiedSha256 !== spec.sha256) {
    let ok = null;
    try { ok = await verifyBufferHash(buf, spec.sha256); } catch { ok = false; }
    if (ok === false) {
      throw new Error(`cached model "${id}" failed integrity check (SHA-256 mismatch) — it is the wrong file. Delete it in the popup and download it again.`);
    }
    if (ok === true) {
      try { await stampVerifiedSha256(db, id, rec, spec.sha256); } catch { /* best effort: re-verified on the next load */ }
    }
    // ok null: no usable hash, or crypto.subtle missing — proceed with
    // the size check only, as before.
  }
  return buf;
}

async function assetText(path) {
  return (await (await fetch(chrome.runtime.getURL(path))).text());
}

// WebGPU PARKED (1.3.7) — all models WASM. It failed every way:
// detector OOM (1.3.0/1.3.1), Baberu hang at OCR 38% (1.3.4), LaMa
// buffer error (1.3.5), LaMa stall at inpaint 71% (1.3.6). A hang
// throws no error, so no error-only fallback can catch it — only a
// hang watchdog (per-run timeout + downgrade + retry) could, and no
// watchdog can be verified here (no GPU in this VM), so no more GPU
// guesses. 1.3.7 shipped no GPU code at all.
// GPU1 RETURN (LaMa only, dedicated GPU worker realm only): the
// missing pieces from 1.3.6 are now built — a background-side hang
// watchdog (ml-bridge.js runGpuInpaint, 60s no-progress), a separate
// GPU worker realm (ml-gpu-worker.js, terminated to reclaim GPU
// buffers), FIX1 recovery, keep-alives, and the panel log, so a GPU
// failure is observed in full and fails cleanly instead of freezing.
// Detector stays WASM-only (it hardcodes ['wasm'] below), Baberu
// stays WASM-only ('ocr-baberu' is never in this set). Only LaMa
// inpaint ever touches GPU, and only in the GPU worker realm: the
// flag below is set by ml-gpu-worker.js before importing this module,
// and unset everywhere else (shared worker, background page,
// offscreen document), where this set stays empty and all models
// stay WASM. Chrome GPU1: the offscreen document spawns the GPU worker
// (ML_GPU_INPAINT handler) but never sets the flag itself, so its own
// sessions stay WASM — only the spawned worker realm runs GPU. A WebGPU session still runs inside a WASM instance and
// shares its realm's heap (1.3.4 finding) — that is why GPU LaMa
// must never share a realm with WASM sessions.
const WEBGPU_KINDS = (typeof globalThis !== 'undefined' && globalThis.__ctGpuInpaintWorker) ? new Set(['inpaint']) : new Set([]);
const HAS_WEBGPU = typeof navigator !== 'undefined' && !!navigator.gpu;
function providersFor(kind) {
  if (!WEBGPU_KINDS.has(kind) || !HAS_WEBGPU) return ['wasm'];
  return ['webgpu'];
}
const loading = {};
async function loadBaberu(providers) {
  // Fetch + attach one graph at a time so the three buffers (121MB)
  // are never all resident at once. All three share providers, so
  // vision→prefill tensors never cross providers.
  const so = sessionOptionsFor();
  await baberu.loadVis(await modelBuffer('ocr-baberu-vision-v12'), providers, so);
  await baberu.loadPre(await modelBuffer('ocr-baberu-prefill-v12'), providers, so);
  await baberu.loadStep(await modelBuffer('ocr-baberu-step-v12'), providers, so);
}
async function loadDistil(providers) {
  await distil.load(await modelBuffer('ocr-distil-u8s8'), providers, sessionOptionsFor());
}
async function loadHayai(providers) {
  // One graph at a time, like Baberu: 112+62 MB buffers never resident
  // together longer than session creation needs.
  const prefill = await modelBuffer('ocr-hayai-prefill-int4');
  const tokenizer = await modelBuffer('ocr-hayai-tokenizer');
  const pos = await modelBuffer('ocr-hayai-pos-embedding');
  await hayai.loadPrefill(prefill, tokenizer, pos, providers);
  await hayai.loadDecode(await modelBuffer('ocr-hayai-decode-int4'), providers);
}
async function loadWithWebgpuFallback(kind, loadFn) {
  // 1.4.0 (m2): NO in-worker WASM fallback. Try WebGPU alone; on
  // creation failure, reset the group once (dispose any half-loaded
  // WebGPU sessions, or they leak GPU resources) and THROW the original
  // error, so the service worker downgrades to shared WASM and logs it
  // truthfully as "gpu failed". The old in-worker fallback made the
  // service worker log "gpu done" while WASM actually ran inside the
  // GPU worker — and stacked WASM attempts on OOM (in-worker retry,
  // then the service-worker retry). This branch only ever runs in the
  // GPU worker realm (WEBGPU_KINDS is empty elsewhere), and the
  // service-worker downgrade path already handles GPU failure cleanly.
  const providers = providersFor(kind);
  try {
    await loadFn(providers);
  } catch (e) {
    if (providers[0] !== 'webgpu') throw e;
    await resetGroup(kind);
    throw e;
  }
}
// 2.3.8: iOS (Orion) has a low per-process memory ceiling — the three
// model sessions together (~340MB) can get the extension process killed
// outright, and a kill cannot be caught. On iOS only, release each
// session before loading the next, so at most one big model is resident.
// Desktop is unaffected (sessions stay cached across stages and runs).
// iPadOS reports a Mac UA, so touch points tell it apart from a real Mac.
let lowMemoryLast = null;
function isLowMemoryDevice() {
  let low = false;
  try {
    const nav = (typeof navigator !== 'undefined') ? navigator : {};
    const ua = nav.userAgent || '';
    if (/iPhone|iPad|iPod/.test(ua)) low = true;
    else if (/Macintosh/.test(ua) && typeof nav.maxTouchPoints === 'number' && nav.maxTouchPoints > 1) low = true;
    else if (/iPhone|iPad|iPod/.test(nav.platform || '')) low = true;
    else if (typeof nav.deviceMemory === 'number' && nav.deviceMemory > 0 && nav.deviceMemory <= 2) low = true;
  } catch {}
  if (lowMemoryLast !== low) {
    const first = lowMemoryLast === null;
    lowMemoryLast = low;
    if (low || !first) mlDiagLine('ML host low-memory mode ' + (low ? 'ON' : 'OFF') + ' realm=' + ((typeof document !== 'undefined') ? 'document' : 'worker'));
  }
  return low;
}
// Diag line from the ML realm to the SW panel log (best-effort, never
// throws): worker realms post to the bridge, document realms message the
// SW, in-process realms call the hook the SW registered.
function mlDiagLine(line) {
  try { console.log('[ct] ' + line); } catch {}
  try {
    if (typeof globalThis !== 'undefined' && typeof globalThis.__ctMlDiagLine === 'function') { globalThis.__ctMlDiagLine(line); return; }
    if (typeof document === 'undefined' && typeof self !== 'undefined' && self.postMessage) { self.postMessage({ type: 'ml-diag-line', line }); return; }
    if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.sendMessage) {
      const p = chrome.runtime.sendMessage({ type: 'ct/ml-diag-line', line });
      if (p && p.catch) p.catch(() => {});
    }
  } catch {}
}
function residentModels() {
  const out = [];
  try {
    if (detector.loaded) out.push('detector');
    if (baberu.loaded) out.push('ocr-baberu');
    if (distil.loaded) out.push('ocr-distil');
    if (hayai.loaded) out.push('ocr-hayai');
    if (inpainter.loaded) out.push('inpaint');
  } catch {}
  return out;
}
// ORT CPU arena off on low-memory: the arena holds freed blocks for reuse,
// which is peak-RSS the iOS ceiling counts. Off = return memory between
// runs; slight realloc cost, bounded and only on low-memory devices.
function sessionOptionsFor() {
  return isLowMemoryDevice()
    ? { enableCpuMemArena: false, enableMemPattern: false,
        graphOptimizationLevel: 'basic',
        extra: { session: { disable_prepacking: '1' } } }
    : {};
}

const MODEL_KINDS = new Set(['detector', 'ocr-baberu', 'ocr-distil', 'ocr-hayai', 'inpaint']);
let lastEnsureDiag = null;
async function ensureModel(kind) {
  // Unknown kind used to resolve silently ({ok:true} from ML_ENSURE)
  // and surface later as 'session not loaded' far from the typo.
  if (!MODEL_KINDS.has(kind)) throw new Error('unknown model kind ' + kind);
  // Await any in-flight load so inference never runs on a null session.
  // If that load failed, retry our own instead of inheriting its
  // rejection (GPU-worker warmup vs inpaint ensure is the live case:
  // the warmup's failure must not fail the real inpaint's ensure).
  while (loading[kind]) {
    try { await loading[kind]; return; } catch { /* fall through and load ourselves */ }
  }
  const ensureT0 = performance.now();
  const loadedBefore = residentModels();
  mlDiagLine('ensureModel ' + kind + ' start resident=[' + loadedBefore.join(',') + ']' + (isLowMemoryDevice() ? ' lowmem threads=1' : ''));
  const p = (async () => {
    // Stamp load START: a cross-realm re-download completing during
    // this load stamps its marker after loadStart, so the next
    // ensureModel sees marker > sessionLoadedAt and reloads.
    // Stamping completion instead hid that re-download forever.
    const loadStartAt = Date.now();
    // 2.2.12: if the model file was re-downloaded while a run was using
    // it, the group is marked stale — dispose the old session here so the
    // load below re-reads the fresh bytes. Deferring the reset to the
    // next ensureModel (instead of resetting in the download handler) is
    // what keeps a live run's in-flight inference from being killed.
    if (staleGroups.has(kind)) {
      staleGroups.delete(kind);
      await resetGroup(kind);
    } else if (sessionLoadedAt[kind] && (await readStaleMarker(kind)) > sessionLoadedAt[kind]) {
      // Re-downloaded in another realm (Firefox page vs worker, Chrome
      // doc vs GPU worker) after this realm loaded its session.
      await resetGroup(kind);
    }
    // 2.0.13: apply a measured thread count before creating any session.
    await threadsReady();
    // 2.3.8 (low-memory, iOS only): release every other session before
    // loading this model, so at most one big model is resident. The old
    // stage-pair list missed pairs: detector ensure released nothing,
    // Baberu ensure released only detector (distil 31MB stayed beside
    // Baberu 122MB on a truncated-crop fallback), and a LaMa preload
    // (only when skip-inpaint is OFF) stayed through detect+OCR.
    // NOTE James's 2026-12-23 Orion death had skip-inpaint ON + distil
    // test OCR, so LaMa was never preloaded there — resident was
    // distil alone (detector released), or distil+Baberu if a crop
    // truncated. That death's cause is still unproven. A released
    // model reloads on demand (ensureModel checks .loaded).
    if (isLowMemoryDevice()) {
      for (const other of MODEL_KINDS) {
        if (other !== kind) await resetGroup(other);
      }
    }
    // One OCR engine resident at a time, every device: Hayai +
    // Baberu together (~300MB sessions) is the auto-Korean OOM
    // shape. Loading/using one engine drops the others; they
    // reload on demand when their language comes back.
    if (kind.startsWith('ocr-')) {
      for (const g of ['ocr-baberu', 'ocr-distil', 'ocr-hayai']) {
        if (g !== kind) await resetGroup(g);
      }
    }
    if (kind === 'detector' && !detector.loaded) {
      await detector.load(await modelBuffer('detector'), ['wasm'], sessionOptionsFor());
      sessionLoadedAt[kind] = loadStartAt;
    } else if (kind === 'ocr-baberu' && !baberu.loaded) {
      const vocabJson = await assetText(BABERU_VOCAB_ASSET);
      try {
        await loadWithWebgpuFallback(kind, loadBaberu);
        // setVocab inside the reset catch: a throw here (corrupt
        // vocab asset) used to leave sessions loaded with no vocab,
        // and every later ensureModel saw .loaded true and skipped
        // both reload and setVocab — OCR broken until host restart.
        // Resetting drops .loaded, so the next ensure retries clean.
        baberu.setVocab(vocabJson);
      } catch (e) { await baberu.reset(); throw e; }
      sessionLoadedAt[kind] = loadStartAt;
    } else if (kind === 'ocr-distil' && !distil.loaded) {
      const vocabJson = await assetText(DISTIL_VOCAB_ASSET);
      try {
        await loadWithWebgpuFallback(kind, loadDistil);
        distil.setVocab(vocabJson); // inside the catch — same reason as Baberu above
      } catch (e) { await distil.reset(); throw e; }
      sessionLoadedAt[kind] = loadStartAt;
    } else if (kind === 'ocr-hayai' && !hayai.loaded) {
      try {
        await loadWithWebgpuFallback(kind, loadHayai);
      } catch (e) { await hayai.reset(); throw e; }
      sessionLoadedAt[kind] = loadStartAt;
    } else if (kind === 'inpaint' && !inpainter.loaded) {
      await loadWithWebgpuFallback(kind, async (providers) => {
        await inpainter.load(await modelBuffer('inpaint'), providers, sessionOptionsFor());
      });
      sessionLoadedAt[kind] = loadStartAt;
    }
  })();
  loading[kind] = p;
  try {
    await p;
    const resident = residentModels();
    const released = loadedBefore.filter(k => k !== kind && !resident.includes(k));
    lastEnsureDiag = { kind, ms: Math.round(performance.now() - ensureT0),
      lowMemory: isLowMemoryDevice(), resident, released,
      arenaOff: isLowMemoryDevice() };
    mlDiagLine('ensureModel ' + kind + ' ' + lastEnsureDiag.ms + 'ms resident=[' + resident.join(',') + ']' +
      (released.length ? ' released=[' + released.join(',') + ']' : '') +
      (lastEnsureDiag.lowMemory ? ' lowmem arena=off' : ''));
  } finally { delete loading[kind]; }
}

// (pixel payloads now travel via the IDB pixel bus — see pixel-bus.js)

// Run ids whose ML work must stop ASAP (see ML_CANCEL). Checked between
// units of work. A cancelled run KEEPS its flag after a handler finishes
// so the NEXT ML stage of the same run aborts immediately instead of
// silently running to completion; entries leave only via the 64-entry
// eviction in ML_CANCEL. That is safe because runIds are never reused
// (service-worker.js: 'run-' + timestamp + sequence + random, and
// 'pre-' + timestamp + random), so a stale flag can never cancel a
// later run. releaseRun therefore deliberately does nothing — it marks
// the handler-exit points where the flag's lifetime was considered.
const cancelledRuns = new Set();
const cancelledAttempts = new Set(); // runId#attempt timed out: queued job must not run as orphan
function throwIfCancelled(runId, attempt) {
  if (runId && cancelledRuns.has(runId)) throw new Error('cancelled');
  if (runId && attempt != null && cancelledAttempts.has(runId + '#' + attempt)) throw new Error('cancelled');
}
function releaseRun(_runId) { /* see above: flags persist by design */ }

// Chrome GPU1 (2.0.6): ONE shared dedicated GPU worker per offscreen
// document, kept alive across runs so the LaMa WebGPU session (206MB
// model + session creation, ~6.3s on the first run) loads once. Later
// runs find inpainter.loaded true in the worker and pay ~0ms load.
// Replies are routed by callId, so concurrent runs share the worker.
// The worker dies only on GPU failure/hang (untrustworthy session),
// on worker error, or after 10 idle minutes — never after a
// successful reply, and never on user cancel (cancel stops the run's
// loop but keeps the session). Results are IDB keys, so keeping the
// worker loses nothing. Document realm only — the document spawns the
// worker; the service worker cannot spawn workers. All of this stays
// empty in worker realms (workers never run ML_GPU_INPAINT), so the
// cancel/kill helpers below are no-ops there.
let chromeGpuWorker = null;
let chromeGpuWorkerReady = null; // promise resolved at ml-ready
let chromeGpuSeq = 0;
// Session stick for a GPU worker import failure: the import is
// deterministic (same files, same realm), so recreating the worker
// every run just pays the same failure again. Latched for this
// document's lifetime only — the doc restarts on extension update,
// which re-probes (a transient mid-update file swap heals then).
// Same shape as mlWorkerImportFailed in ml-bridge.js. The latch
// logs once (console); every later run still gets the GPU_SKIPPED
// error, which the SW logs as skipped with the reason.
let chromeGpuImportFailed = false;
const chromeGpuPending = new Map(); // callId -> {resolve, reject, runId}
let chromeGpuIdleTimer = null;
const CHROME_GPU_IDLE_MS = 10 * 60 * 1000;

function armChromeGpuIdleTimer() {
  try { if (chromeGpuIdleTimer) clearTimeout(chromeGpuIdleTimer); } catch {}
  // Wait — 10 idle minutes before the shared GPU worker (206MB LaMa session) is
  // terminated to reclaim GPU memory. No idle event exists for a worker, so a
  // timer re-armed on every completion is the only mechanism. TODO: the 10-minute
  // value cites no source in the code — verify. Firing late only costs a reload;
  // firing early (mid-run) is prevented by the re-arm + pending-size check below.
  chromeGpuIdleTimer = setTimeout(() => {
    // Only when idle: a pending job re-arms on completion, so this
    // never fires mid-run. The next run recreates the worker and pays
    // the model load again.
    if (chromeGpuPending.size === 0) terminateChromeGpuWorker(null);
  }, CHROME_GPU_IDLE_MS);
}

function terminateChromeGpuWorker(err) {
  const worker = chromeGpuWorker;
  chromeGpuWorker = null;
  chromeGpuWorkerReady = null;
  try { if (chromeGpuIdleTimer) { clearTimeout(chromeGpuIdleTimer); chromeGpuIdleTimer = null; } } catch {}
  if (worker) { try { worker.terminate(); } catch {} }
  if (err) {
    for (const [, p] of chromeGpuPending) {
      // A job still queued behind the one that hung/failed never ran
      // on the GPU — its failure is not a GPU fault, so it must not
      // be reported as one (the SW marks GPU dead for the version on
      // a plain GPU error). GPU_SKIPPED sends that run to WASM
      // without the mark. The started job keeps the real error.
      const e = p.started ? err
        : new Error('GPU_SKIPPED: GPU worker was terminated before this job started (queued behind another run), using WASM path');
      try { p.reject(e); } catch {}
    }
    chromeGpuPending.clear();
  }
}

// Cancel one run's GPU job without killing the shared worker: reject
// its pending replies and tell the worker to stop its inpaint loop
// (the worker's ML_CANCEL handler marks the run; the loop throws
// between tiles). The loaded LaMa session stays for the next run.
// Job ids the bridge queue-expiry rescue cancelled before their
// ML_GPU_INPAINT reached the worker (handler still awaiting worker
// creation). Checked in ML_GPU_INPAINT before posting; bounded like
// cancelledRuns. Job-scoped, never run-scoped: the rescued run
// continues on WASM under the same runId.
const skippedGpuJobIds = new Set();
function cancelChromeGpuJob(runId, err, jobId) {
  let hadPending = false;
  const cancelledCallIds = [];
  for (const [callId, p] of chromeGpuPending) {
    if (p.runId === runId && (jobId == null || p.jobId === jobId)) {
      chromeGpuPending.delete(callId);
      hadPending = true;
      cancelledCallIds.push(callId);
      try { p.reject(err || Object.assign(new Error('cancelled'), { cancelled: true })); } catch {}
    }
  }
  if (chromeGpuWorker) {
    if (jobId == null) {
      try { chromeGpuWorker.postMessage({ type: MSG.ML_CANCEL, runId }); } catch {}
    } else {
      // Forward per cancelled callId so the worker skips exactly
      // those queued jobs; no pending entry means the job has not
      // been posted yet and skippedGpuJobIds stops it in the doc.
      for (const callId of cancelledCallIds) {
        try { chromeGpuWorker.postMessage({ type: MSG.ML_CANCEL, runId, jobOnly: true, callId }); } catch {}
      }
    }
    // The session stays loaded for the next run — arm the idle timer
    // so a cancel with no following inpaint cannot hold the 206MB
    // GPU session forever (it was armed only after a success).
    armChromeGpuIdleTimer();
  }
  return hadPending;
}

// Get the shared GPU worker, creating it (and awaiting ml-ready) on
// the first run only. Concurrent callers during creation share the
// one creation promise instead of spawning a second worker.
async function getChromeGpuWorker() {
  if (chromeGpuImportFailed) {
    throw new Error('GPU_SKIPPED: GPU worker import failed earlier this session, using WASM path');
  }
  if (chromeGpuWorkerReady) {
    await chromeGpuWorkerReady;
    if (!chromeGpuWorker) throw new Error('GPU_SKIPPED: GPU worker failed to start');
    return { worker: chromeGpuWorker, readyMs: 0 };
  }
  let worker;
  try {
    worker = new Worker(chrome.runtime.getURL('src/background/ml-gpu-worker.js'));
  } catch (e) {
    throw new Error('GPU_SKIPPED: GPU worker creation failed: ' + String((e && e.message) || e));
  }
  chromeGpuWorker = worker;
  const readyT0 = performance.now();
  chromeGpuWorkerReady = new Promise((resolve, reject) => {
    // Wait — the GPU worker's 'ml-ready' message. 15s against a ~6.3s first-run
    // LaMa load (see the shared-worker comment above): ~2.4x margin, so a slow
    // cold load is not killed as a hang — but 15s itself cites no measurement,
    // only that load figure. On fire the worker is dropped, the next run retries,
    // and the SW falls back to WASM, so a false positive costs one load, not a run.
    const to = setTimeout(() => {
      // Creation timed out: drop the worker so the next run retries.
      if (chromeGpuWorker === worker) { chromeGpuWorker = null; chromeGpuWorkerReady = null; try { worker.terminate(); } catch {} }
      reject(new Error('GPU_SKIPPED: GPU worker did not become ready after 15s'));
    }, 15000);
    worker.onmessage = (e) => {
      const d = e && e.data;
      if (!d) return;
      if (d.type === 'ml-import-failed') {
        // The worker's handler import failed — it will never become
        // ready. Reject now as GPU_SKIPPED (GPU unavailable, not a
        // GPU run failure, so the SW does not mark GPU dead) instead
        // of waiting out the 15s ready timeout on every run. Latch
        // the session stick so later runs skip straight to WASM
        // instead of recreating a known-broken worker each time.
        clearTimeout(to);
        if (!chromeGpuImportFailed) {
          chromeGpuImportFailed = true;
          try { console.error('[ct-gpu] GPU worker import failed, GPU skipped for this session:', String(d.error || 'unknown').slice(0, 120)); } catch {}
        }
        if (chromeGpuWorker === worker) { chromeGpuWorker = null; chromeGpuWorkerReady = null; try { worker.terminate(); } catch {} }
        reject(new Error('GPU_SKIPPED: GPU worker import failed: ' + String(d.error || 'unknown').slice(0, 120)));
        return;
      }
      if (d.type === 'ml-ready') {
        clearTimeout(to);
        worker.onmessage = (ev) => {
          const m = ev && ev.data;
          if (!m) return;
          if (m.type === 'inpaint-progress') {
            try { if (globalThis.__ctInpaintProgress) globalThis.__ctInpaintProgress(m.runId, m.frac); } catch {}
            return;
          }
          if (m.type === 'inpaint-started') {
            // The job left the worker queue and is running. Mark the
            // pending entry started (terminateChromeGpuWorker uses it
            // to tell a real GPU failure from a queued bystander) and
            // forward frac 0 as progress: the SW routes it to the
            // bridge, which arms the hang watchdog only now — a job
            // queued behind another run must not count queueing time
            // as GPU silence. Sent directly, not via the throttled
            // __ctInpaintProgress hook, so it cannot be swallowed by
            // another run's progress inside the throttle window.
            const p = chromeGpuPending.get(m.callId);
            if (p) p.started = true;
            try {
              const pr = chrome.runtime.sendMessage({ type: MSG.ML_INPAINT_PROGRESS, runId: m.runId, frac: 0 });
              if (pr && pr.catch) pr.catch(() => {});
            } catch {}
            return;
          }
          if (m.callId == null) return;
          const p = chromeGpuPending.get(m.callId);
          if (!p) return;
          chromeGpuPending.delete(m.callId);
          if (m.ok) p.resolve(m.res);
          else {
            const err = new Error(m.error || 'GPU worker failed');
            // GPU_SKIPPED (never ran / queue rescue) and cancelled
            // replies say nothing about session health: reject this
            // job only, keep the worker and other runs' queue.
            if (String(m.error || '').startsWith('GPU_SKIPPED:') || m.error === 'cancelled') {
              try { p.reject(err); } catch {}
              return;
            }
            // Any other error reply means the GPU session may be
            // broken — drop the worker so the next run starts fresh
            // (and pays the load again). The SW downgrades this run
            // to WASM.
            terminateChromeGpuWorker(err);
            try { p.reject(err); } catch {}
          }
        };
        worker.onerror = (ev) => {
          terminateChromeGpuWorker(new Error('GPU worker failed: ' + String((ev && ev.message) || ev || '')));
        };
        resolve();
      }
    };
    worker.onerror = (ev) => {
      clearTimeout(to);
      if (chromeGpuWorker === worker) { chromeGpuWorker = null; chromeGpuWorkerReady = null; }
      // Pre-ready error = start failure, not a GPU run failure:
      // GPU_SKIPPED so the bridge/SW fall back to WASM without
      // marking GPU dead for the version (same as creation, import
      // and ready-timeout above; Firefox twin in ml-bridge.js
      // createGpuSlot).
      reject(new Error('GPU_SKIPPED: GPU worker failed to start: ' + String((ev && ev.message) || ev || '') + ', using WASM path'));
    };
  });
  await chromeGpuWorkerReady;
  return { worker: chromeGpuWorker, readyMs: Math.round(performance.now() - readyT0) };
}

// Fast-path inpaint for uniform backgrounds: if the unmasked pixels have low
// variance, fill masked pixels with the median background color instead of
// running LaMa. Returns Uint8ClampedArray RGBA, or null if background is not
// uniform (caller falls back to LaMa).
function uniformBackgroundFill(rgba, mask, w, h) {
  // Exact masked count first (one pass over the mask — cheap next to
  // LaMa). The sampled count below cannot prove the mask empty: on a
  // large patch the stride is wide and sparse SFX strokes can fall
  // entirely between sample rows/cols, and returning the original
  // patch then reports success with the text still on screen. Only a
  // provably empty mask skips LaMa here.
  let maskedTotal = 0;
  for (let i = 0; i < w * h; i++) if (mask[i]) maskedTotal++;
  if (maskedTotal === 0) return rgba; // nothing to inpaint — skip LaMa entirely
  // Sample unmasked pixels (stride to keep it fast)
  const rs = [], gs = [], bs = [];
  const stride = Math.max(1, Math.floor(Math.sqrt((w * h) / 2000)));
  for (let y = 0; y < h; y += stride) {
    for (let x = 0; x < w; x += stride) {
      const i = y * w + x;
      if (mask[i]) continue;
      const o = i * 4;
      rs.push(rgba[o]); gs.push(rgba[o + 1]); bs.push(rgba[o + 2]);
    }
  }
  if (rs.length < 10) return null;
  // Median (robust to outliers)
  const med = a => { const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };
  const mr = med(rs), mg = med(gs), mb = med(bs);
  // Std dev; uniform if low
  let vr = 0, vg = 0, vb = 0;
  for (let i = 0; i < rs.length; i++) {
    vr += (rs[i] - mr) ** 2; vg += (gs[i] - mg) ** 2; vb += (bs[i] - mb) ** 2;
  }
  const sr = Math.sqrt(vr / rs.length), sg = Math.sqrt(vg / rs.length), sb = Math.sqrt(vb / rs.length);
  if (sr > 12 || sg > 12 || sb > 12) return null; // not uniform
  // Fill masked pixels with median background color
  const out = new Uint8ClampedArray(rgba);
  for (let i = 0; i < w * h; i++) {
    if (mask[i]) {
      const o = i * 4;
      out[o] = mr; out[o + 1] = mg; out[o + 2] = mb; out[o + 3] = 255;
    }
  }
  return out;
}

// Guide Stop button: AbortControllers of in-flight model downloads,
// by fileId (a Set — a superseded zombie attempt can overlap the live
// one). ML_DOWNLOAD_STOP aborts them all; partial chunks stay for resume.
const downloadControllers = new Map(); // fileId -> Set<AbortController>
let baberuRestRunId = null; // lowmem: distil truncated in this run -> stay on Baberu for its remaining per-crop calls
let downloadQueue = Promise.resolve(); // low-memory download serializer
let downloadStopGen = 0; // bumped by ML_DOWNLOAD_STOP: queued jobs from before the stop must not start
function registerDownloadController(fileId) {
  const ctrl = new AbortController();
  if (!downloadControllers.has(fileId)) downloadControllers.set(fileId, new Set());
  downloadControllers.get(fileId).add(ctrl);
  return ctrl;
}
function unregisterDownloadController(fileId, ctrl) {
  const set = downloadControllers.get(fileId);
  if (set) { set.delete(ctrl); if (!set.size) downloadControllers.delete(fileId); }
}

const handlers = {
  [MSG.ML_PING]() {
    return { ok: true, loaded: { detector: detector.loaded, baberu: baberu.loaded, distil: distil.loaded, hayai: hayai.loaded, inpaint: inpainter.loaded } };
  },

  async [MSG.ML_ENSURE]({ model }) {
    await ensureModel(model);
    return { ok: true, diag: lastEnsureDiag };
  },

  // Downloads run here (not the SW) so a long 197MB fetch can't be killed
  // mid-stream by service-worker shutdown.
  //
  // 2.4.39 M3-F1: the progress callback below also feeds the SW's
  // progress handling directly when running in-process (Firefox).
  // ML_DOWNLOAD runs via directHandlers() in the background page there,
  // so the sendMessage below never reaches the SW's own onMessage
  // listener (self-send exclusion) and the heartbeat never fired on
  // Firefox. The hook is only set when service-worker.js shares this
  // globalThis (Firefox background page); it is undefined in the Chrome
  // offscreen document and in the Firefox worker realm, where the
  // message path (or nothing — downloads never run on the worker)
  // applies. Guarded: a hook failure must never break the download, and
  // the broadcast below still goes out for the popup/options listeners.
  // (This note lives here, above the handler, so the download handler
  // still marks staleGroups within 3000 chars of its marker — see the
  // tier1-offscreen-reset source check, 2.2.12 preserved.)
  async [MSG.ML_DOWNLOAD](msg) {
    // Low-memory: serialize downloads — parallel 100MB+ fetches + chunk
    // buffers are peak memory the iOS ceiling counts. Desktop unchanged.
    if (isLowMemoryDevice()) {
      const gen = downloadStopGen;
      const run = () => {
        if (gen !== downloadStopGen) throw new Error('download stopped by user');
        return handlers.__downloadOne(msg);
      };
      const p = downloadQueue.then(run, run);
      downloadQueue = p.catch(() => {});
      return p;
    }
    return handlers.__downloadOne(msg);
  },
  async __downloadOne({ fileId, attemptId, wantTombstoneAt }) {
    const spec = ALL_FILES.find(f => f.id === fileId);
    if (!spec) throw new Error('unknown model file ' + fileId);
    // Broadcast completion one-way: the SW's request/response channel does
    // not survive a service worker restart during a multi-minute download,
    // so the UI must not depend on this handler's return value.
    const announce = payload => {
      // 2.4.40 M3-F1: feed the SW's completion/error bookkeeping
      // directly when running in-process (Firefox) — the sendMessage
      // below never reaches the SW's own onMessage listener there
      // (self-send exclusion), so without this the SW's byte/error
      // maps linger after the download ends (same gap the progress
      // hook closed for live bytes in 2.4.39). Guarded: a hook
      // failure must never break the broadcast below, which the
      // popup/options listeners still need.
      try {
        if (typeof globalThis !== 'undefined') {
          if (payload && payload.done && typeof globalThis.__ctModelDone === 'function') globalThis.__ctModelDone(fileId, attemptId);
          else if (payload && typeof payload.error === 'string' && payload.error && typeof globalThis.__ctModelError === 'function') globalThis.__ctModelError(fileId, payload.error, attemptId);
        }
      } catch { /* in-process hook is best-effort; the broadcast below still fires */ }
      return chrome.runtime.sendMessage(
        { type: MSG.MODEL_PROGRESS, fileId, attemptId, ...payload }).catch(() => {});
    };
    const dlCtrl = registerDownloadController(fileId);
    try {
      const total = await downloadFileToIdb(spec.id, spec.url, (loaded, totalBytes) => {
        // (M3-F1, see the note above the handler.) Best-effort: a hook
        // failure must never break the download.
        try {
          if (typeof globalThis !== 'undefined' && typeof globalThis.__ctModelProgress === 'function') globalThis.__ctModelProgress(spec.id, loaded, attemptId);
        } catch { /* in-process hook is best-effort; the broadcast below still fires */ }
        chrome.runtime.sendMessage({
          type: MSG.MODEL_PROGRESS, id: spec.group, fileId: spec.id,
          attemptId, loaded, total: totalBytes,
        }).catch(() => {});
      }, dlCtrl.signal, { wantTombstoneAt });
      // 2.2.12: mark the group stale instead of resetting it here. The
      // old unconditional resetGroup disposed a live run's session when
      // a download completed mid-run, killing its inference. The next
      // ensureModel for this group disposes the old session and reloads
      // from the fresh bytes (see ensureModel) — the in-flight call
      // finishes on the old session undisturbed.
      staleGroups.add(spec.group);
      // Cross-realm half (M5): on Firefox this handler runs in the
      // background page while compute runs in the ml-worker realm,
      // whose staleGroups is a different Set. Stamp IDB so the compute
      // realm's next ensureModel resets its old session (see
      // readStaleMarker). Best effort — same-realm staleGroups above
      // already covers Chrome's document.
      try { await idbPut(await getDb(), { id: staleMarkerId(spec.group), at: Date.now() }); } catch {}
      announce({ done: true });
      return { ok: true, bytes: total };
    } catch (e) {
      if (isModelDownloadStoppedError(String((e && e.message) || e))) {
        announce({ stopped: true }); // user stop is not a failure
      } else {
        console.error('[ct-dl] download failed for', fileId + ':',
          String((e && e.message) || e).slice(0, 200));
        announce({ error: String((e && e.message) || e) });
      }
      throw e;
    } finally {
      unregisterDownloadController(fileId, dlCtrl);
    }
  },

  // Guide Stop button: abort every in-flight model download fetch.
  // Not compute-queue work (like ML_DOWNLOAD), so it runs at once even
  // while inference is queued. Idempotent: nothing in flight = stopped 0.
  [MSG.ML_DOWNLOAD_STOP]() {
    downloadStopGen++; // queued serializer jobs check this at start
    let stopped = 0;
    for (const set of downloadControllers.values()) {
      for (const ctrl of set) { try { ctrl.abort(); stopped++; } catch {} }
    }
    return { ok: true, stopped };
  },

  // ML_RESET {group} — drop loaded sessions for a model group (used after
  // model delete / download so stale bytes are never reused). Runs through
  // the compute queue (see ML_COMPUTE_TYPES below), never immediately: a
  // popup "delete model" during a run must wait for the in-flight compute
  // to finish instead of disposing the session that run is using.
  async [MSG.ML_RESET]({ group }) {
    baberuRestRunId = null;
    await resetGroup(group || '*');
    return { ok: true };
  },

  // ML_CANCEL {runId} — mark a run's in-flight ML work for abortion. The
  // detect/ocr/inpaint handlers check this flag between units of work and
  // throw, so a cancelled run stops burning CPU instead of finishing a page
  // the user already left.
  [MSG.ML_CANCEL]({ runId, jobOnly, jobId, timeoutOnly, attempt }) {
    if (jobOnly) {
      // Queue-expiry rescue for ONE GPU job (see ml-bridge
      // fireQueueTimer): drop that job only. The run is NOT
      // cancelled — its WASM fallback and next image reuse runId,
      // so cancelledRuns must not learn it. Pending reject is
      // GPU_SKIPPED so even an unsettled bridge marks nothing dead.
      if (jobId != null) {
        skippedGpuJobIds.add(jobId);
        while (skippedGpuJobIds.size > 64) skippedGpuJobIds.delete(skippedGpuJobIds.values().next().value);
      }
      cancelChromeGpuJob(runId, new Error('GPU_SKIPPED: queued GPU job cancelled by queue bound, using WASM path'), jobId);
      return { ok: true };
    }
    if (runId && timeoutOnly) {
      // Timeout cancel: the retry reuses this runId — poisoning
      // cancelledRuns would abort the retry itself. Mark only this
      // ATTEMPT: a still-queued job for it throws at its first check
      // instead of running to completion as an orphan in front of
      // the retry; the retry (attempt+1) is unaffected.
      cancelledAttempts.add(runId + '#' + (attempt || 1));
      while (cancelledAttempts.size > 128) cancelledAttempts.delete(cancelledAttempts.values().next().value);
      return { ok: true, timeoutOnly: true };
    }
    if (runId) {
      cancelledRuns.add(runId);
      // Bound the set: a run cancelled between ML stages keeps its flag (so
      // the next stage aborts) and would otherwise never be released. Sets
      // iterate in insertion order, so this drops the oldest entries first.
      while (cancelledRuns.size > 64) cancelledRuns.delete(cancelledRuns.values().next().value);
      // Chrome GPU1 (2.0.6): cancel this run's GPU job WITHOUT killing
      // the shared worker — its loaded LaMa session stays for the next
      // run. No-op in worker realms (their registry is always empty).
      cancelChromeGpuJob(runId, Object.assign(new Error('cancelled'), { cancelled: true }));
    }
    return { ok: true };
  },

  // ML_GPU_CANCEL {runId} — Chrome GPU1: the SW watchdog sends this on
  // a hang (job started, then no progress or reply). A hung GPU
  // session is untrustworthy, so the shared worker dies. The started
  // job fails as a GPU failure; jobs still queued behind it never ran
  // and fail as GPU_SKIPPED instead, so queueing behind a hung run
  // does not mark GPU dead. The SW downgrades to WASM; the next run
  // creates a fresh worker and pays the model load again. User cancel
  // does NOT use this path (it sends ML_CANCEL, which keeps the
  // worker alive).
  // Only a runId with a pending job in THIS document may kill the
  // worker: a watchdog cancel for a job whose doc was closed and
  // recreated (late close settled under it) arrives here with no
  // pending entry, and terminating unconditionally killed the
  // recreated doc's other GPU job. No pending entry = stale
  // cancel, ignore it. (The bridge also skips sending the cancel
  // when a close settled since its send snapshot.)
  [MSG.ML_GPU_CANCEL]({ runId }) {
    if (runId && [...chromeGpuPending.values()].some(p => p.runId === runId)) {
      terminateChromeGpuWorker(Object.assign(new Error('cancelled'), { cancelled: true }));
    }
    return { ok: true };
  },

  // ML_GPU_WARMUP {runId} — Chrome GPU1 (2.0.7): warm the shared GPU
  // worker at pipeline start (see service-worker.js). Creates the
  // worker if needed, then posts ML_ENSURE for inpaint so the LaMa
  // model loads now, overlapping detect/OCR/translate. The reply is
  // ignored (no pending entry) and this handler never throws — a
  // warmup failure changes nothing: the normal GPU path still loads
  // on demand and falls back to WASM on failure.
  async [MSG.ML_GPU_WARMUP]({ runId }) {
    try {
      const { worker } = await getChromeGpuWorker();
      try { worker.postMessage({ type: MSG.ML_ENSURE, model: 'inpaint', runId, callId: ++chromeGpuSeq }); } catch {}
      // Warmup-then-cancel / warmup with no following inpaint used to
      // leave the shared worker + 206MB session alive indefinitely:
      // the idle timer was armed only after a successful inpaint.
      armChromeGpuIdleTimer();
    } catch {}
    return { ok: true };
  },

  // ML_BENCH_KEEPALIVE — Chrome 2.1.21 (approach C): the SW pings the
  // doc every 15s for 2 min after a run to keep it alive while the bench
  // runs. The doc logs each ping and does NOT cancel the bench for it
  // (the listener exempts this type from benchCancel), and the ping does
  // NOT reset the self-start idle timer (the listener exempts it from
  // scheduleBenchSelfStart too), so the ping never blocks approach B.
  [MSG.ML_BENCH_KEEPALIVE]() {
    // 2.1.25: no log line here — the SW already logs each ping's outcome
    // ("keepalive ping N: ok"), so a doc-side line per ping is noise.
    return { ok: true };
  },
  // ML_BENCH_THREADS — Chrome 2.0.13: the SW sends this once after a
  // successful run. Fire-and-forget: returns at once; the benchmark runs
  // on its own (runThreadBenchmark) and saves the winner. A failure
  // changes nothing: the next run keeps the raw core count.
  // 2.1.16: record that the doc received the trigger (storage survives
  // a service-worker restart, so the persisted trace can show
  // whether the trigger reached the doc even if the bench never saved).
  // 2.1.20: log the receipt, so the trace proves the handler ran.
  [MSG.ML_BENCH_THREADS]() {
    try { benchLog('threads bench trigger received'); } catch {}
    try { chrome.storage.local.set({ benchTriggerReceived: { at: new Date().toISOString() } }); } catch {}
    try { runThreadBenchmark().catch(() => {}); } catch {}
    return { ok: true };
  },

  // ML_GPU_INPAINT {patches, runId} — Chrome GPU1: offscreen-document
  // only. The SW cannot spawn workers, so the document owns the
  // dedicated GPU worker (ml-gpu-worker.js, __ctGpuInpaintWorker flag set
  // there, WEBGPU_KINDS ['inpaint'] in that realm only), forwards this
  // run's ML_INPAINT to it, forwards its progress through
  // __ctInpaintProgress (offscreen-progress.js throttles to 500ms, plus
  // the final 1.0). 2.0.6: the worker is SHARED across runs, not
  // spawned per run — the LaMa WebGPU session loads once and later runs
  // pay ~0ms load (readyMs 0, loadMs ~0 in the split line). The worker
  // dies only on GPU failure/hang, worker error, or 10 idle minutes.
  // The document realm itself never runs a GPU session: its own
  // WEBGPU_KINDS stays empty, so its WASM sessions are untouched.
  // Results are pixel keys in IDB, not worker memory, so keeping the
  // worker loses nothing. Errors are prefixed GPU_SKIPPED when the
  // failure is absence (no navigator.gpu, worker creation/ready
  // failure) rather than a GPU run failure — the SW logs those as
  // "skipped", not "failed", and falls back to the single WASM path
  // either way. Any other error is a GPU run failure and the SW
  // downgrades (once) to WASM.
  async [MSG.ML_GPU_INPAINT]({ patches, runId, jobId }) {
    // DIAG (2.1.9): doc-side time for the inpaint timing diagnostic —
    // the SW's call time minus hostMs, docMs, worker ms and loadMs is
    // the SW<->doc message transit both ways.
    const docT0 = performance.now();
    if (typeof document === 'undefined') throw new Error('GPU_SKIPPED: ml/gpu-inpaint is offscreen-document-only');
    if (typeof navigator === 'undefined' || !navigator.gpu) throw new Error('GPU_SKIPPED: no navigator.gpu in the offscreen document realm, using WASM path');
    if (!patches || !patches.length) return { ok: true, results: [], ms: 0, totalTiles: 0, docMs: Math.round(performance.now() - docT0) };
    throwIfCancelled(runId);
    const { worker, readyMs } = await getChromeGpuWorker();
    throwIfCancelled(runId);
    // Queue-expiry rescue landed while the worker was being created:
    // this job must not post (its bridge call already fell back to
    // WASM). Job-scoped — the run's next GPU job has a new jobId.
    if (jobId != null && skippedGpuJobIds.has(jobId)) {
      skippedGpuJobIds.delete(jobId);
      throw new Error('GPU_SKIPPED: queued GPU job cancelled by queue bound, using WASM path');
    }
    const callId = ++chromeGpuSeq;
    let res;
    try {
      res = await new Promise((resolve, reject) => {
      chromeGpuPending.set(callId, { resolve, reject, runId, jobId, started: false });
      try {
        worker.postMessage({ type: MSG.ML_INPAINT, runId, callId, patches });
      } catch (e) {
        chromeGpuPending.delete(callId);
        // Job never reached the worker: GPU_SKIPPED (never ran, no
        // dead mark), not the plain throw the SW reads as a GPU
        // run failure. Worker left in place — if it is actually
        // dead, the bridge queue bound rescues the next job the
        // same way; terminating here would fail other runs' queued
        // jobs for this call's send error.
        reject(new Error('GPU_SKIPPED: GPU job could not be sent to the worker: ' + String((e && e.message) || e) + ', using WASM path'));
      }
      });
    } finally {
      // Success, failure, or cancel: if the worker survives, its idle
      // clock runs from here (a terminated worker makes this a no-op
      // timer that finds no pending jobs and nothing to kill).
      armChromeGpuIdleTimer();
    }
    return { ok: true, results: (res && res.results) || [], ms: (res && res.ms) || 0, totalTiles: (res && res.totalTiles) || 0, readyMs, loadMs: (res && res.loadMs) || 0, patchStats: (res && res.patchStats) || [], tileMax: (res && res.tileMax) || 0, docMs: Math.round(performance.now() - docT0) };
  },

  async [MSG.ML_DETECT]({ key, width, height, threshold, runId, noStrip, attempt, attemptToken }) {
    throwIfCancelled(runId, attemptToken ?? attempt ?? 1);
    const t0 = performance.now();
    // Pixel bytes arrive via the IDB pixel bus (see pixel-bus.js) — they do
    // not survive chrome.runtime messaging from the service worker.
    const raw = await pixelPeek(key);
    const buf = new Uint8ClampedArray(raw);
    let boxes;
    const runDetect = async () => {
      await ensureModel('detector');
      throwIfCancelled(runId, attemptToken ?? attempt ?? 1);
      return detector.detect(buf, width, height, threshold, {
        shouldAbort: () => cancelledRuns.has(runId) || cancelledAttempts.has(runId + '#' + (attemptToken ?? attempt ?? 1)),
        noStrip: !!noStrip,
      });
    };
    try {
      boxes = await runDetect();
    } catch (e) {
      // OOM recovery: on Firefox all models share one WASM heap. If a previous
      // run left Baberu/LaMa loaded (~330MB), the detector can OOM even on a
      // small image — during model load or inference. Drop the heavy models
      // we don't need for detection and retry once; they reload on demand.
      if (!isOom(e)) throw e;
      const freedDetect = [await resetGroup('ocr-baberu'), await resetGroup('inpaint'), await resetGroup('ocr-distil'), await resetGroup('ocr-hayai')].some(Boolean);
      if (!freedDetect) throw e; // nothing freed: retry would OOM identically
      boxes = await runDetect();
    } finally {
      releaseRun(runId);
    }
    throwIfCancelled(runId, attemptToken ?? attempt ?? 1);
    return { ok: true, boxes, ms: Math.round(performance.now() - t0), inputMean: +meanBrightness(buf).toFixed(4) };
  },

  async [MSG.ML_OCR]({ crops, runId, sourceLang, useDistil, useHayai, debug, attempt, attemptToken }) {
    throwIfCancelled(runId, attemptToken ?? attempt ?? 1);
    // Distil test (2026-11-25): when the test setting is on and the source
    // is Japanese (or auto — his manga pages are Japanese), OCR with the
    // distil model instead of Baberu. English/Chinese sources stay on
    // Baberu (distil reads Japanese only).
    // Distil test is Japanese-only now: auto must Hayai-first so a
    // Korean page is detected (kana fallback to Baberu below).
    const useDistilForRun = !!useDistil && sourceLang === 'ja';
    // Per-crop low-memory calls share the runId: if an earlier crop of
    // THIS run already fell back to Baberu, do not reload distil here
    // (ping-pong reload per crop). A new run starts on distil again.
    // useHayai===false: auto with user-deleted Korean OCR — Baberu
    // fallback (sourceLang stays 'auto' for language detection).
    const engine = (useDistilForRun && !(isLowMemoryDevice() && baberuRestRunId === runId))
      ? 'ocr-distil'
      : useHayai === false ? 'ocr-baberu'
      : ocrEngineForLang(sourceLang || 'ja');
    // DIAG (2.0.9): time the model load separately — it runs before t0
    // and is invisible in r.ms, so the SW split can tell load from run
    // (same as inpaint loadMs in 2.0.5).
    const loadT0 = performance.now();
    mlDiagLine('ML_OCR entry engine=' + engine + ' crops=' + (crops ? crops.length : 0) + ' resident=[' + residentModels().join(',') + ']');
    await ensureModel(engine);
    mlDiagLine('ML_OCR model ready engine=' + engine + ' loadMs=' + Math.round(performance.now() - loadT0));
    const loadMs = Math.round(performance.now() - loadT0);
    throwIfCancelled(runId, attemptToken ?? attempt ?? 1);
    const t0 = performance.now();
    // Stddev of a crop's grayscale pixels, sampled every 4th pixel. A
    // near-uniform crop (detector false positive on flat background) scores
    // ~1-2 from JPEG noise alone; real text — even faint — scores 30+ from
    // stroke contrast, so 3.0 is far below any readable text.
    const cropStddev = (u8) => {
      let n = 0, mean = 0, m2 = 0;
      for (let i = 0; i < u8.length; i += 16) {
        const g = (u8[i] + u8[i + 1] + u8[i + 2]) / 3;
        n++;
        const d = g - mean;
        mean += d / n;
        m2 += d * (g - mean);
      }
      return n > 1 ? Math.sqrt(m2 / (n - 1)) : 0;
    };
    // 2.0.10 tried 2 crops at a time and it did NOT help: total 7,535ms
    // -> 7,268ms (noise — OCR varies by seconds run to run) while each
    // crop got ~2x slower (1,124ms max -> 2,334ms max), so one crop
    // already fills the 10 WASM threads and two just share them.
    // Reverted to sequential in 2.0.11; do not re-add concurrency here
    // without a new measurement.
    const results = [];
    // Low-memory (iOS): once a truncated distil crop loads Baberu,
    // ensureModel has released distil (one-model rule) — stay on Baberu
    // for the rest of this call instead of ping-ponging reloads, and
    // never call distil.ocr on a released session ('session not loaded').
    let baberuRest = engine !== 'ocr-distil' && baberuRestRunId === runId;
    // Auto-Korean deferred fallback: guard-bad Hayai crops are not
    // re-OCR'd with Baberu inline (double OCR + both engines
    // resident). The page-level decision after the loop uses the
    // Hangul/Kana totals: a Korean page drops bad crops like
    // explicit ko; a non-Korean page swaps engines (Hayai reset
    // by ensureModel) and re-reads only the bad crops.
    const hayaiBad = []; // {c, at} into results
    let hangulTotal = 0, kanaTotal = 0;
    try {
      let cropIdx = 0;
      for (const c of crops) {
        cropIdx++;
        if (isLowMemoryDevice()) mlDiagLine('ML_OCR crop ' + cropIdx + '/' + crops.length + ' ' + c.width + 'x' + c.height);
        throwIfCancelled(runId, attemptToken ?? attempt ?? 1);
        // DIAG (2.0.9): per-crop ms — Baberu is autoregressive, so time
        // grows with output tokens; one long crop can dominate the stage.
        const cT0 = performance.now();
        const raw = await pixelPeek(c.key);
        const u8 = new Uint8ClampedArray(raw);
        // Skip the model on blank crops: ~1ms variance check vs ~1s of
        // vision+prefill+autoregressive steps. Empty text flows downstream
        // exactly as if OCR had returned ''.
        const stddev = cropStddev(u8);
        if (stddev < 3.0) {
          // stddev rides along so a faint-text miss is measurable from
          // the result instead of indistinguishable from a detector
          // false positive (threshold itself unchanged — no faint-end
          // measurement exists yet to move it).
          results.push({ id: c.id, text: '', chars: 0, chunks: 0, hitCeiling: false, stopped: 'eos', skipped: true, ...(debug ? { stddev: +stddev.toFixed(2) } : {}), ms: Math.round(performance.now() - cT0) });
          continue;
        }
        // Distil reads one box in a single forward pass (max 65 chars).
        // A box longer than that comes back truncated (no EOS) — re-read
        // it with Baberu, which handles up to ~256 chars. Baberu v1.1
        // reads up to ~256 chars; the chunked path is a rare fallback
        // for over-long crops, re-OCR'd in overlapping pieces.
        let r;
        if (engine === 'ocr-hayai') {
          // Korean source only. OOM recovery like Baberu: drop the
          // inpainter first, retry this crop once. WASM-only, same
          // autoregressive latency reason as Baberu.
          try {
            r = await hayai.ocr(u8, c.width, c.height, {
              shouldAbort: () => cancelledRuns.has(runId) || cancelledAttempts.has(runId + '#' + (attemptToken ?? attempt ?? 1)),
            });
          } catch (e) {
            if (!isOom(e) || c._oomRetried) {
              if (e && e.cancelled) throw e;
              throw new Error('ocr crop ' + c.id + ' (' + c.width + 'x' + c.height + '): ' + String((e && e.message) || e));
            }
            await resetGroup('inpaint');
            await resetGroup('detector');
            c._oomRetried = true;
            r = await hayai.ocr(u8, c.width, c.height, {
              shouldAbort: () => cancelledRuns.has(runId) || cancelledAttempts.has(runId + '#' + (attemptToken ?? attempt ?? 1)),
            });
          }
          hangulTotal += (r.text.match(/[가-힯]/g) || []).length;
          kanaTotal += (r.text.match(/[぀-ヿㇰ-ㇿ]/g) || []).length;
          // Guard: Hayai garbles some system/SFX boxes into kana/CJK
          // (2026-12-22 real test crop 11). Drop only clearly-garbled
          // blocks (kana present, Hangul minority); SW logs badText.
          const g = koreanGuard(r.text);
          if (g.bad) {
            if (sourceLang === 'ko') { r = { ...r, text: '', bad: true, badText: g.reason }; } // explicit Korean: never substitute Japanese text
            else { r = { ...r, bad: true, badText: g.reason }; hayaiBad.push({ c, at: results.length }); }
          }
        } else if (engine === 'ocr-distil' && !baberuRest) {
          // A truncated crop's Baberu fallback resets Distil (one
          // OCR resident), so re-ensure per crop.
          await ensureModel('ocr-distil');
          // OOM recovery, same as Baberu below: drop the inpainter first
          // to free memory, then retry this crop once.
          let d;
          try {
            d = await distil.ocr(u8, c.width, c.height, {
              shouldAbort: () => cancelledRuns.has(runId) || cancelledAttempts.has(runId + '#' + (attemptToken ?? attempt ?? 1)),
            });
          } catch (e) {
            if (!isOom(e) || c._oomRetried) {
              if (e && e.cancelled) throw e;
              throw new Error('ocr crop ' + c.id + ' (' + c.width + 'x' + c.height + '): ' + String((e && e.message) || e));
            }
            if (!(await resetGroup('inpaint'))) throw e; // OOM retry only when freed
            c._oomRetried = true;
            d = await distil.ocr(u8, c.width, c.height, {
              shouldAbort: () => cancelledRuns.has(runId) || cancelledAttempts.has(runId + '#' + (attemptToken ?? attempt ?? 1)),
            });
          }
          if (d.truncated) {
            // Long box — distil cut it off at 65 chars. Load Baberu
            // (only when a truncation actually happens) and re-read.
            await ensureModel('ocr-baberu');
            if (isLowMemoryDevice()) { baberuRest = true; baberuRestRunId = runId; }
            r = await baberu.ocrChunked(u8, c.width, c.height, {
              lang: sourceLang || 'ja',
              shouldAbort: () => cancelledRuns.has(runId) || cancelledAttempts.has(runId + '#' + (attemptToken ?? attempt ?? 1)),
            });
          } else {
            r = { text: d.text, chunks: 1, hitCeiling: false, stopped: 'eos' };
          }
        } else {
          try {
            r = await baberu.ocrChunked(u8, c.width, c.height, {
              lang: sourceLang || 'ja',
              shouldAbort: () => cancelledRuns.has(runId) || cancelledAttempts.has(runId + '#' + (attemptToken ?? attempt ?? 1)),
            });
          } catch (e) {
            // OOM recovery: drop the inpainter (206MB, not needed for OCR)
            // first to free memory, then retry this crop once. Baberu is
            // WASM-only (GPU OCR was tried in 2.1.6 and reverted in 2.1.8:
            // it finished but ran ~2x slower than WASM — the
            // autoregressive step loop is latency-bound, not throughput-
            // bound — so there is no GPU downgrade path here).
            if (!isOom(e) || c._oomRetried) {
              // Debug (2.1.7, kept through the 2.1.8 revert): name the
              // crop that broke, so a failing run shows which crop it was
              // stuck on. Cancellations pass through untagged — the SW
              // detects them from the run's cancelled flag, not the message.
              if (e && e.cancelled) throw e;
              throw new Error('ocr crop ' + c.id + ' (' + c.width + 'x' + c.height + '): ' + String((e && e.message) || e));
            }
            if (!(await resetGroup('inpaint'))) throw e; // OOM retry only when freed
            c._oomRetried = true;
            r = await baberu.ocrChunked(u8, c.width, c.height, {
              lang: sourceLang || 'ja',
              shouldAbort: () => cancelledRuns.has(runId) || cancelledAttempts.has(runId + '#' + (attemptToken ?? attempt ?? 1)),
            });
          }
        }
        results.push({ id: c.id, text: r.text, chars: r.text.length, chunks: r.chunks, hitCeiling: r.hitCeiling, stopped: r.stopped, ...(r.bad ? { bad: true, badText: r.badText } : {}), ms: Math.round(performance.now() - cT0) });
      }
      if (hayaiBad.length) {
        if (hangulTotal > 0 && hangulTotal >= kanaTotal) {
          // Korean page: bad crops are garble, drop them like
          // explicit ko. No Baberu load, no double OCR.
          for (const { at } of hayaiBad) { results[at].text = ''; results[at].chars = 0; }
        } else {
          // Non-Korean page: swap engines — ensureModel resets
          // Hayai before Baberu loads, so both are never resident.
          // A fallback failure (incl. OOM after one recovery
          // retry) keeps the Hayai text instead of failing OCR —
          // EXCEPT a MISSING Baberu (round10 C): deleted during
          // Hayai OCR, the garbled text was kept, returned ok,
          // and cached. Surface the missing model instead: the
          // worker's fg/pre OCR recovery re-waits for the delete
          // aftermath re-download and retries this picture
          // before anything is cached. OOM still keeps.
          let baberuReady = false;
          try { await ensureModel('ocr-baberu'); baberuReady = true; } catch (e) {
            if (e && e.cancelled) throw e;
            // Round11 C: a PARTIAL Baberu delete (one graph /
            // chunk gone, manifest corrupt, truncated, wrong
            // file, integrity mismatch) is the same file-state
            // failure as fully missing — surface it so fg/pre
            // re-wait + retry before garble is cached. Only the
            // missing-file message surfaced before; the rest
            // kept the garbled Hayai text. OOM / other load
            // failures still keep (fallbackKept below).
            if (!isOom(e) && /not in local cache|cached model|corrupt manifest|missing chunk|truncated|wrong file|integrity check|SHA-256|delete it in the popup/.test(String((e && e.message) || e || ''))) throw e;
            for (const { at } of hayaiBad) { results[at].bad = false; results[at].fallbackKept = true; }
          }
          if (baberuReady) {
            for (const { c, at } of hayaiBad) {
              throwIfCancelled(runId);
              try {
                const u8 = new Uint8ClampedArray(await pixelPeek(c.key));
                let fb;
                try {
                  fb = await baberu.ocrChunked(u8, c.width, c.height, { lang: 'ja', shouldAbort: () => cancelledRuns.has(runId) });
                } catch (e) {
                  if (!isOom(e)) throw e;
                  await resetGroup('inpaint');
                  await resetGroup('detector');
                  fb = await baberu.ocrChunked(u8, c.width, c.height, { lang: 'ja', shouldAbort: () => cancelledRuns.has(runId) });
                }
                if (fb && fb.text && fb.text.trim()) {
                  results[at].text = fb.text;
                  results[at].chars = fb.text.length;
                  results[at].chunks = fb.chunks;
                  results[at].hitCeiling = fb.hitCeiling;
                  results[at].stopped = fb.stopped;
                  results[at].bad = false;
                } else { results[at].bad = false; results[at].fallbackKept = true; }
              } catch (e) {
                if (e && e.cancelled) throw e;
                results[at].bad = false;
                results[at].fallbackKept = true; // keep Hayai text
              }
            }
          }
        }
      }
    } finally {
      releaseRun(runId);
    }
    // Guard against late completion after timeout/cancel: don't deliver
    // stale results if the run was cancelled while we were working.
    throwIfCancelled(runId, attemptToken ?? attempt ?? 1);
    // DIAG (2.1.11): report the thread count this realm actually used,
    // so the log shows whether OCR really ran the measured best count
    // (4 on the M4) or fell back to the raw core count.
    const threadsUsed = (typeof ort !== 'undefined' && ort.env && ort.env.wasm && typeof ort.env.wasm.numThreads === 'number') ? ort.env.wasm.numThreads : null;
    return { ok: true, results, ms: Math.round(performance.now() - t0), engine, loadMs, threads: threadsUsed };
  },

  // MEASURE1 diagnostic: report the WASM thread facts of the realm
  // actually running ML (Firefox classic worker or Chrome offscreen
  // document — same module, both hosts). No model load, no session use,
  // so it cannot disturb a run. SharedArrayBuffer is what ORT needs for
  // threads; without it ORT silently runs 1 thread. `context` tells
  // which realm answered: 'worker' (no document) vs 'document'.
  [MSG.ML_DIAG]() {
    let numThreads = null;
    try { numThreads = (typeof ort !== 'undefined' && ort.env && ort.env.wasm) ? ort.env.wasm.numThreads : null; } catch { numThreads = null; }
    let sharedArrayBuffer = false;
    try { sharedArrayBuffer = typeof SharedArrayBuffer !== 'undefined'; } catch { sharedArrayBuffer = false; }
    let crossOriginIsolated = null;
    try { crossOriginIsolated = (typeof globalThis !== 'undefined' && 'crossOriginIsolated' in globalThis) ? globalThis.crossOriginIsolated : null; } catch { crossOriginIsolated = null; }
    let hardwareConcurrency = null;
    try { hardwareConcurrency = (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || null; } catch { hardwareConcurrency = null; }
    const context = (typeof document !== 'undefined') ? 'document' : 'worker';
    let ua = '', touch = null, deviceMemory = null, jsHeapMB = null;
    try { ua = (typeof navigator !== 'undefined' && navigator.userAgent) || ''; } catch {}
    try { touch = (typeof navigator !== 'undefined' && typeof navigator.maxTouchPoints === 'number') ? navigator.maxTouchPoints : null; } catch {}
    try { deviceMemory = (typeof navigator !== 'undefined' && typeof navigator.deviceMemory === 'number') ? navigator.deviceMemory : null; } catch {}
    try { jsHeapMB = (typeof performance !== 'undefined' && performance.memory && performance.memory.usedJSHeapSize) ? Math.round(performance.memory.usedJSHeapSize / 1048576) : null; } catch {}
    return { ok: true, sharedArrayBuffer, crossOriginIsolated, hardwareConcurrency, numThreads, context,
      realm: context, ua: ua.slice(0, 160), touch, lowMemory: isLowMemoryDevice(),
      resident: residentModels(), deviceMemory, jsHeapMB };
  },

  async [MSG.ML_INPAINT]({ patches, runId, attempt, attemptToken }) {
    // `attempt` (from ml-bridge.js): if this is a retry after a timed-out
    // call, namespace the `:out` result keys (`key:out#a2`) so a late
    // completion of the timed-out attempt can't clobber this retry's output.
    // The SW reads resKey from the response, so this is transparent to it.
    const outSuffix = attempt > 1 ? `#a${attempt}` : '';
    throwIfCancelled(runId, attemptToken ?? attempt ?? 1);
    // No patches: return before ensureModel — loading the 206MB LaMa
    // model for an empty job is pure waste (ML_GPU_INPAINT already
    // early-returns this way).
    if (!patches || !patches.length) {
      return { ok: true, results: [], ms: 0, totalTiles: 0, loadMs: 0, patchStats: [], tileMax: providersFor('inpaint')[0] === 'webgpu' ? 1024 : TILE_MAX };
    }
    // DIAG (2.0.5): time the model load separately — it runs before t0
    // and is invisible in r.ms, so the SW split can tell load from run.
    const loadT0 = performance.now();
    await ensureModel('inpaint');
    const loadMs = Math.round(performance.now() - loadT0);
    // DIAG-EXP (2.0.10): GPU tiles are 1024, WASM tiles stay 512. The 512
    // cap exists because a WASM run blocks its thread (on Firefox, the
    // main thread) — a 1024 WASM tile would stall progress and the
    // watchdog. A WebGPU run is async, so the cap does not apply there,
    // and 1024 halves the overlap waste (8 tiles -> 2 for a 686x1623
    // patch) and the per-run overhead. The size follows the provider
    // actually running, so the WASM fallback keeps 512 automatically.
    const tileMax = providersFor('inpaint')[0] === 'webgpu' ? 1024 : TILE_MAX;
    throwIfCancelled(runId, attemptToken ?? attempt ?? 1);
    const t0 = performance.now();
    const results = [];
    // MEASURE1: total LaMa tiles across all patches, by the same
    // tileOrigins math inpaintPatch uses (a patch fitting tileMax is
    // 1 tile, otherwise xs * ys). Fast-path patches still count: this
    // is the tiling shape of the page, not a LaMa-run counter.
    let totalTiles = 0;
    try {
      for (const p of patches) totalTiles += tileOrigins(p.width, tileMax).length * tileOrigins(p.height, tileMax).length;
    } catch { totalTiles = 0; }
    // DIAGNOSTIC (temporary): total work, so the log shows how many
    // patches the run had (not a guessed count).
    console.log('[ct-diag] inpaint start run ' + runId + ' patches ' + patches.length);
    // Long inpaints report progress: the Firefox background page sets
    // globalThis.__ctInpaintProgress (same module scope there — see
    // background-ff.js/service-worker.js). The Chrome offscreen document sets
    // it via offscreen-progress.js (forwarded to the service worker). Without
    // it a multi-minute tiled inpaint looks exactly like a stall.
    // Progress across parallel patches: each patch reports its own
    // 0..1 fraction; the bar shows the mean, so it moves forward
    // steadily no matter which patch finishes first.
    const patchFrac = new Array(patches.length).fill(0);
    let maxInpaintFrac = 0;
    const reportInpaint = (pi, frac) => {
      if (pi != null) patchFrac[pi] = Math.max(patchFrac[pi] || 0, frac);
      let sum = 0;
      for (const f of patchFrac) sum += f;
      const overall = patches.length ? sum / patches.length : 1;
      if (overall <= maxInpaintFrac) return;
      maxInpaintFrac = overall;
      try { if (globalThis.__ctInpaintProgress) globalThis.__ctInpaintProgress(runId, overall); } catch { /* never break inpaint */ }
    };
    // DIAG (2.0.8): per-patch time, so one Mac run shows whether the
    // GPU tile time is one big patch, even per-tile cost, or fast-path
    // hits — the fix depends on which it is.
    const patchStats = [];
    // 2.0.11 ran patches in parallel on WebGPU (up to 4) and it HUNG:
    // the GPU worker made no progress for 120s, the watchdog fired,
    // and the run fell back to WASM (total 148,870ms). Concurrent
    // session.run calls on one ORT WebGPU session deadlock — the
    // session is not reentrant. So patches run one after another (1),
    // and 1 is the number the algorithm gives: one session, one run
    // at a time. Real parallelism would need one session per patch,
    // which is a different design (and each session holds its own
    // GPU buffers), not a number to tune. Reverted in 2.0.12.
    try {
      for (const [pi, p] of patches.entries()) {
        throwIfCancelled(runId, attemptToken ?? attempt ?? 1);
        const pT0 = performance.now();
        const rgbaRaw = await pixelPeek(p.key);
        const maskRaw = await pixelPeek(p.maskKey);
        const rgba = new Uint8ClampedArray(rgbaRaw);
        const mask = new Uint8Array(maskRaw);
        // Fast path: if the unmasked background is uniform, fill masked pixels
        // with the background color instead of running LaMa. Faster and
        // cleaner for white/paper backgrounds (common in manga bubbles).
        // Falls back to LaMa for textured/variegated backgrounds.
        const bgFill = uniformBackgroundFill(rgba, mask, p.width, p.height);
        let out;
        if (bgFill) {
          out = bgFill;
        } else {
          try {
            out = await inpainter.inpaintPatch(
              rgba, mask, p.width, p.height,
              () => cancelledRuns.has(runId),
              (done, total) => reportInpaint(pi, done / total),
              tileMax);
          } catch (e) {
            // Retry policy: only a WASM OOM gets the drop-others +
            // retry once (_oomRetried guards the single retry).
            // Cancelled runs are never retried.
            // GPU1: in the dedicated GPU worker realm, do NOT retry
            // inside the worker on a GPU run failure. The background
            // terminates this worker (reclaiming GPU buffers) and
            // retries once on the preloaded shared WASM worker, which
            // is faster than loading WASM here and avoids a second
            // retry (handler retry + background retry would be two).
            // (The old in-handler WebGPU->WASM downgrade branch was
            // unreachable — the only realm with a webgpu provider is
            // the GPU worker, which throws just above; every other
            // realm is wasm — so it was removed rather than left
            // reading as a live fallback.)
            if (p._oomRetried) throw e;
            const msg = String((e && e.message) || e || '');
            if (/cancel/i.test(msg)) throw e;
            if (providersFor('inpaint')[0] === 'webgpu' && globalThis.__ctGpuInpaintWorker) throw e;
            if (!isOom(e)) throw e;
            const freedInpaint = [await resetGroup('detector'), await resetGroup('ocr-baberu'), await resetGroup('ocr-distil'), await resetGroup('ocr-hayai')].some(Boolean);
            if (!freedInpaint) throw e; // nothing freed: no identical retry
            p._oomRetried = true;
            out = await inpainter.inpaintPatch(
              rgba, mask, p.width, p.height,
              () => cancelledRuns.has(runId),
              (done, total) => reportInpaint(pi, done / total),
              tileMax);
          }
        }
        const resKey = p.key + ':out' + outSuffix;
        await pixelPut(resKey, out.buffer);
        results.push({ id: p.id, key: resKey, width: p.width, height: p.height });
        let pTiles = 0;
        try { pTiles = tileOrigins(p.width, tileMax).length * tileOrigins(p.height, tileMax).length; } catch { pTiles = 0; }
        patchStats.push({ id: p.id, w: p.width, h: p.height, tiles: pTiles, fast: !!bgFill, ms: Math.round(performance.now() - pT0) });
        reportInpaint(pi, 1);
      }
    } finally {
      releaseRun(runId);
    }
    return { ok: true, results, ms: Math.round(performance.now() - t0), totalTiles, loadMs, patchStats, tileMax };
  },
};

// Exported for the Firefox background page, which hosts the ML sessions
// in-process instead of in an offscreen document (see background-ff.js and
// ml-bridge.js). Chrome keeps using the message listener below.
export const mlHandlers = handlers;

// Guarded: a worker importing this module may not have chrome.runtime.
// Document realm only (Chrome offscreen doc, Firefox background page —
// both have a document, so their listeners register exactly as before).
// The document guard is load-bearing for Chrome GPU1: a Dedicated Worker
// in Chrome may expose chrome.runtime.onMessage, and without it the GPU
// worker realm would ALSO receive the SW's runtime messages (ML_INPAINT,
// ML_CANCEL, ...) and run them a second time in the GPU realm —
// shadowing the document's reply and clobbering pixel outputs. Workers
// never used this listener anyway (they use self.onmessage), so
// excluding them changes nothing for Firefox.
// Serialize ML compute (same ORT guard as the Firefox worker — see
// ml-worker.js): one inference at a time. ML_CANCEL bypasses the queue.
// 2.4.35 Tier 1 item 19: ML_RESET is compute-queue work too. It used to
// run immediately, concurrent with queued/in-flight compute, so a popup
// "delete model" during a run disposed the session that run was using and
// killed its inference — the same hazard the download handler was fixed
// for in 2.2.12 via staleGroups, reintroduced through a different door.
// Queued, the reset waits for the in-flight job to finish; the run's next
// stage then reloads from IndexedDB (or fails cleanly if the model was
// deleted, which no ordering can avoid — the bytes are gone). ML_DOWNLOAD
// stays out of the queue on purpose: it only marks staleGroups, it never
// disposes a session (see ensureModel).
const ML_COMPUTE_TYPES = new Set([MSG.ML_ENSURE, MSG.ML_DETECT, MSG.ML_OCR, MSG.ML_INPAINT, MSG.ML_TRANSLATE, MSG.ML_RESET].filter(Boolean));
// 2.4.36 M1: shared with the Firefox worker (ml-worker.js uses this
// same set as its queue gate) so the two hand-maintained copies cannot
// drift again — the worker's copy was missing ML_RESET.
export { ML_COMPUTE_TYPES };
let mlQueue = Promise.resolve();
if (typeof document !== 'undefined' && typeof chrome !== 'undefined' && chrome.runtime?.onMessage?.addListener) {
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  const fn = handlers[msg && msg.type];
  if (!fn) return false; // not ours
  // 2.0.21: a new run interrupts the idle-time benchmark — the bench
  // yields the CPU to real work and retries after the next run. Any
  // message here except the bench trigger itself means real work.
  // 2.1.21: the keepalive ping is exempt from benchCancel (it must not
  // kill the bench it is keeping alive) and from scheduleBenchSelfStart
  // (it must not reset the idle timer, or approach B could never fire).
  // 2.3.27: pre-translate (runId 'pre-...') is background work — it runs
  // after every page, so if it cancelled the bench and reset the idle
  // timer, the bench would never get 10s idle and never complete.
  // Pre-translate must not cancel the bench or reset its timer; only
  // user-visible runs do. The bench workers are separate realms, so a
  // bench running alongside pre-translate only adds timing noise (which
  // the bench already tolerates), not a block.
  const isPretranslate = typeof msg.runId === 'string' && msg.runId.startsWith('pre-');
  if (!isPretranslate && msg.type !== MSG.ML_BENCH_THREADS && msg.type !== MSG.ML_BENCH_KEEPALIVE) benchCancel();
  if (!isPretranslate && msg.type !== MSG.ML_BENCH_KEEPALIVE) scheduleBenchSelfStart();
  const runFn = async () => {
    // Guard sendResponse itself: if the channel already closed it
    // throws, and the catch calling it again threw out of runFn —
    // an unhandled rejection on the non-compute path (the compute
    // path's queue catch swallowed it).
    const safeSend = (payload) => { try { sendResponse(payload); } catch {} };
    try {
      safeSend(await fn(msg));
    } catch (e) {
      console.error('[offscreen]', e);
      safeSend({ ok: false, error: String((e && e.message) || e) });
    }
  };
  if (ML_COMPUTE_TYPES.has(msg.type)) {
    mlQueue = mlQueue.then(runFn).catch(() => {});
  } else {
    runFn();
  }
  return true; // async response
});
}
