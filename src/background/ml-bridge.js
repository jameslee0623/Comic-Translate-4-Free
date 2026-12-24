// ML host bridge: how the pipeline reaches the ONNX sessions.
// - Chrome: an offscreen document hosts the sessions; calls go over
//   chrome.runtime messaging (pixel bytes travel via the IDB pixel bus).
// - Firefox: no offscreen API — ML runs on a dedicated worker (ml-worker.js)
//   hosting the same handlers, so the background page (main thread) stays
//   free to monitor and restart it. In-process handlers registered by
//   background-ff.js (globalThis.__ctMlHandlers) remain only as a fallback
//   when the worker itself cannot start.
import { MSG } from '../shared/contracts.js';

let bgLoadErrorSurfaced = false;
export function directHandlers() {
  if (typeof globalThis !== 'undefined' && globalThis.__ctBgLoadError && !bgLoadErrorSurfaced) {
    bgLoadErrorSurfaced = true;
    console.error('[ct] Firefox background load error (from background-ff):', globalThis.__ctBgLoadError);
  }
  return (typeof globalThis !== 'undefined' && globalThis.__ctMlHandlers) || null;
}

// One ping probe with the reason for failure, so ensureMlHost can tell
// "still loading" from "blocked on WASM" (2.4.35, T1-10). The two look
// identical as a boolean, but they are different states with different
// remedies:
// - 'ready': the doc answered the ping with ok.
// - 'loading': sendMessage rejected at once — no listener is registered
//   yet, so the doc's scripts have not run. A slow cold load fails this
//   way on every probe, and each probe is cheap, so the old 10-try poll
//   burned through its tries in ~2s on a slow phone and then killed a
//   doc that was still loading.
// - 'blocked': the 3s race expired with no reply — a listener IS
//   registered (the message was accepted) but the doc's event loop never
//   answered, i.e. it is stuck in synchronous WASM. Only this state
//   means the doc is wedged rather than slow.
function mlHostPingState() {
  const direct = directHandlers();
  if (direct) {
    // 2.4.36 L4: the direct call can throw synchronously — a missing
    // ML_PING handler, or a handler that throws before returning a
    // promise — and unlike mlHostAlive this branch had no try/catch, so
    // the throw escaped instead of reading as 'loading'. (Currently
    // unreachable from the exported entry points — ensureMlHost returns
    // early when direct handlers exist — but the next caller must not
    // inherit a sync throw from a function whose contract is a state.)
    try {
      return direct[MSG.ML_PING]({}).then(
        (r) => (r && r.ok ? 'ready' : 'loading'),
        () => 'loading',
      );
    } catch {
      return Promise.resolve('loading');
    }
  }
  return new Promise((resolve) => {
    let done = false;
    const to = setTimeout(() => { if (!done) { done = true; resolve('blocked'); } }, 3000);
    let p;
    try {
      p = chrome.runtime.sendMessage({ type: MSG.ML_PING });
    } catch {
      clearTimeout(to);
      resolve('loading');
      return;
    }
    Promise.resolve(p).then(
      (r) => { if (!done) { done = true; clearTimeout(to); resolve(r && r.ok ? 'ready' : 'loading'); } },
      () => { if (!done) { done = true; clearTimeout(to); resolve('loading'); } },
    );
  });
}

export async function mlHostAlive() {
  const direct = directHandlers();
  if (direct) {
    try {
      const r = await direct[MSG.ML_PING]({});
      return !!(r && r.ok);
    } catch { return false; }
  }
  // Bounded: a doc blocked on hung WASM can never answer a ping, and an
  // unbounded sendMessage would hang ensure/restart with it. A blocked doc
  // reads as dead, so the caller closes + recreates it instead of waiting.
  return (await mlHostPingState()) === 'ready';
}

// Bounded offscreen close: closeDocument() on a wedged doc can fail
// to settle at all, and every caller awaits it (ensure's blocked/slow
// kills, restartMlHost, the low-memory stage recycle) — an unbounded
// await there hangs the restart/recycle promise forever, and every
// later ensure waits on that promise, so ML never recovers. Bound it
// at 5s: longer than the 3s blocked-ping probe above, so a merely
// slow doc still gets its close, short enough that recovery proceeds
// and the next ensure re-checks whatever host actually exists.
// Errors settle as "closed" — callers already swallowed them; only a
// non-settling close is news, and it is logged.
//
// A close that settles LATE (after the bound) is the trap the bound
// alone does not fix: the next ensure sees the still-closing doc,
// createDocument throws "single offscreen", and its readiness poll
// then waits on a doc that vanishes mid-poll — ping reads 'loading'
// (no listener) for the full 60s budget even though no doc exists
// to load. So every close is sequence-numbered and its settlement
// recorded (mlCloseSettledSeq, even past the bound): ensure's poll
// snapshots the sequence before creating and, if a close settles
// during the poll, recreates at once instead of stranding. The
// sequence also covers a close settling between the create attempt
// and the first ping. A close that never settles changes nothing —
// the doc may still be functional, and the poll proceeds as before.
const ML_CLOSE_DOCUMENT_TIMEOUT_MS = 5000;
let mlCloseSeq = 0;
let mlCloseSettledSeq = 0;
async function closeMlDocumentBounded() {
  if (typeof chrome === 'undefined' || !chrome.offscreen ||
      typeof chrome.offscreen.closeDocument !== 'function') return;
  const seq = ++mlCloseSeq;
  let closeP;
  try {
    closeP = Promise.resolve(chrome.offscreen.closeDocument()).then(
      () => { if (seq > mlCloseSettledSeq) mlCloseSettledSeq = seq; return true; },
      () => { if (seq > mlCloseSettledSeq) mlCloseSettledSeq = seq; return true; },
    );
  } catch {
    // Synchronous throw: no close is pending. Record settlement so a
    // concurrent poll recreates/re-checks instead of assuming a
    // close is still coming.
    if (seq > mlCloseSettledSeq) mlCloseSettledSeq = seq;
    return;
  }
  let timer = null;
  try {
    const settled = await Promise.race([
      closeP,
      new Promise(r => { timer = setTimeout(() => r(false), ML_CLOSE_DOCUMENT_TIMEOUT_MS); }),
    ]);
    if (!settled) mlWorkerDiag('ML host document close did not settle in ' +
      (ML_CLOSE_DOCUMENT_TIMEOUT_MS / 1000) + 's — continuing; next ensure re-checks the host');
  } catch {} finally { if (timer) clearTimeout(timer); }
}
// Definitive doc absence, when the platform can say so. The close
// sequence above only knows closes this SW lifetime initiated; a
// close started before a SW restart (or by the browser) settles
// invisibly here, and ensure's poll would strand the same 60s.
// chrome.offscreen.hasDocument() answers existence directly —
// false means recreate now, not poll. Fail-open: no API (Orion),
// a throw, or a non-boolean reads as "unknown" (false return), so
// the poll behaves exactly as before on platforms without it.
async function mlDocGone() {
  try {
    if (typeof chrome === 'undefined' || !chrome.offscreen ||
        typeof chrome.offscreen.hasDocument !== 'function') return false;
    return (await chrome.offscreen.hasDocument()) === false;
  } catch { return false; }
}

// 2.4.35 (T1-10): poll budget and slow-start accounting for ensureMlHost.
// The doc's load is script parse only (models load later, via ML_ENSURE),
// so 60s is ~2x the old worst case (~32s) and far past any real script
// load, even on a weak phone — a doc still loading at 60s is slow, not
// dead, and is left alive for the next call instead of being killed.
// ML_HOST_SLOW_START_MAX counts consecutive budget exhaustions with only
// 'loading' seen: after 3 (~3 minutes of waiting) the doc never loaded at
// all, so it is treated as broken and closed so the next call recreates
// it. A single ready ping resets the count.
const ML_HOST_START_BUDGET_MS = 60 * 1000;
const ML_HOST_BLOCKED_PINGS_TO_KILL = 2;
const ML_HOST_SLOW_START_MAX = 3;
let mlHostSlowStartExhaustions = 0;

// Serializes offscreen-document creation: two concurrent callMl()s can both
// see !alive and both call createDocument; the second throws "Only a single
// offscreen document may be created". The loser waits for (or reaps) the winner's document.
let creatingPromise = null;
let restartingPromise = null; // in-flight restartMlHost (declared here: ensureMlHost awaits it)
export async function ensureMlHost(runId, fromRestart) {
  // A restart (timeout/OOM recovery) closes + recreates the doc async;
  // ensuring against the closing doc polls a dead host for the full 60s
  // budget and the retry then times out. Wait the restart out first
  // (restartMlHost's own ensure passes fromRestart — awaiting itself
  // would deadlock).
  if (!fromRestart && restartingPromise) { try { await restartingPromise; } catch {} }
  if (directHandlers()) return; // Firefox: the host is this page; handlers are ready.
  // Join an in-flight creation BEFORE the alive check: the creator may
  // be closing the doc (blocked-kill / slow-start close inside its
  // poll), and a doc whose wedge clears or whose scripts finally run
  // during that slow close answers the ping 'ready' — returning on
  // that answer sends the caller (e.g. a Chrome GPU job registering
  // during the close) into a doc the close then kills. Joining first
  // waits the close out; the joiner retry below then recreates. A
  // creator merely polling a loading doc returns as soon as its own
  // poll sees ready, so joining costs no extra budget there.
  if (creatingPromise) {
    // Joiner, not creator: if the in-flight creation fails, this caller
    // must not inherit that failure blindly — by the time it resumes,
    // the doc may be ready (a later probe succeeded) or the failure may
    // already have done the recovery (blocked/slow-start kill, marked
    // mlTimeout), in which case a fresh ensure recreates the doc. Only
    // those two cases retry (once, as creator); a plain 'still starting'
    // / 'busy' failure propagates, so a joiner never burns a second
    // full poll budget inside the same call.
    try {
      await creatingPromise;
    } catch (e) {
      // Snapshot the close sequence before the alive ping: a late
      // close (past closeMlDocumentBounded's 5s bound) settling
      // during the ping means the 'ready' answer came from the doc
      // that close just killed — returning on it sends the caller
      // into a dead doc. Only an alive answer with no close
      // settlement during the ping counts; otherwise fall through
      // to the mlTimeout retry (recreates) or the original error.
      const closeSettledBeforeAlive = mlCloseSettledSeq;
      if (await mlHostAlive() && mlCloseSettledSeq === closeSettledBeforeAlive) return;
      // Preserve fromRestart: a restart's own ensure retrying without
      // it would await restartingPromise — itself — and deadlock.
      if (e && e.mlTimeout) return ensureMlHost(runId, fromRestart);
      throw e;
    }
    return;
  }
  // Same close-sequence snapshot as the joiner path above: this
  // alive shortcut runs with no creating/restarting promise to join
  // (both clear once a bounded close times out), so a late close
  // settling during the ping is otherwise invisible here and the
  // caller is released into the doc that close just killed. On a
  // settlement during the ping, fall through to the creation poll
  // below — its fresh snapshot recreates (or re-polls a fresh doc
  // someone else created) instead of trusting the dead doc's reply.
  const closeSettledBeforeAlive = mlCloseSettledSeq;
  if (await mlHostAlive() && mlCloseSettledSeq === closeSettledBeforeAlive) return;
  if (typeof chrome.offscreen === 'undefined') {
    throw new Error('this browser does not support offscreen documents — ML cannot run');
  }
  // Two concurrent callMl()s can both see !alive and both call createDocument;
  // the second throws "Only a single offscreen document may be created".
  // Serialize creation so the loser waits for (or reaps the benefit of) the winner's document.
  if (!creatingPromise) {
    creatingPromise = (async () => {
      // 2.4.39 L2-F1: monotonic deadline — a wall-clock jump (NTP step,
      // user change) must not end the 60s poll early or extend it. The
      // value is in-memory only, never persisted or passed to an API
      // that wants epoch ms. One deadline covers every recreate below:
      // a doc that keeps vanishing cannot extend the budget.
      const deadline = mlMonotonicNow() + ML_HOST_START_BUDGET_MS;
      let blockedStreak = 0;
      // Recreate loop: if the doc being polled vanishes mid-poll (a
      // late-settling close from closeMlDocumentBounded, or hasDocument
      // reporting absence), create again inside the same budget
      // instead of polling a nonexistent doc for the full 60s. The
      // close-sequence snapshot is taken BEFORE the create attempt,
      // so a close settling between create and first ping is caught
      // — including on a 'ready' ping, whose reply may have been
      // sent by the doc that close just killed; the harmless false
      // trigger (that close is why create then succeeded on a fresh
      // doc) just loops once — create throws "single", the snapshot
      // refreshes, and polling continues.
      while (true) {
      const closeSettledAtStart = mlCloseSettledSeq;
      try {
        await chrome.offscreen.createDocument({
          url: 'src/offscreen/offscreen.html',
          reasons: ['WORKERS'],
          justification: 'Host ONNX Runtime Web (WASM) sessions for manga translation models',
        });
      } catch (e) {
        // "Only a single offscreen document may be created" / "already
        // exists" means someone else won the race — treat as success
        // and verify below. (2.4.31: Chrome's real message says
        // "single", not "only one" — the old /already|only one/ regex
        // missed it, so a doc that already existed was treated as a
        // creation failure instead of a win.)
        if (!/already|only one|single offscreen/i.test(String((e && e.message) || e))) throw e;
      }
      // Poll for readiness: creation resolves before the document's scripts run.
      // 2.4.35 (T1-10): the poll is bounded by elapsed time (60s, monotonic
      // clock — mlMonotonicNow), not by a try count — the old "10 tries"
      // failed fast (slow cold load: no listener yet), then closeDocument
      // killed the still-loading doc, and the next call repeated
      // create -> poll -> kill forever, so a slow phone never got ML at
      // all. No ready event exists: the doc never posts a "loaded"
      // message the SW could await, so polling the ping is the only
      // readiness signal. (The ML_READY-message idea in the old TODO
      // would need an offscreen.js change owned by another item.)
      // - 'loading' (fast reject): the doc is still starting. Keep
      //   waiting until the budget runs out; never kill it for this.
      // - 'blocked' (3s race expired): the doc's loop is stuck in WASM.
      //   Two consecutive blocked probes with no other run's ML call in
      //   flight (T1-11 tracking — with the T1-9 bridge queue, no other
      //   dispatched op can be running at ensure time, so a blocked ping
      //   cannot be another run's legit op) mean the doc is wedged:
      //   close it so the next call recreates it. While another run IS
      //   in flight, a blocked ping may be that run's legit op holding
      //   the loop, so never kill — keep waiting, and on budget
      //   exhaustion throw 'busy' without closing.
      let docGone = false;
      while (mlMonotonicNow() < deadline) {
        const state = await mlHostPingState();
        if (state === 'ready') {
          // A close settling since the snapshot (during create or
          // during this ping) may have killed the doc that sent
          // this reply — recreate/re-poll with a fresh snapshot
          // instead of releasing the caller into a dead doc.
          if (mlCloseSettledSeq !== closeSettledAtStart) {
            docGone = true;
            break;
          }
          mlHostSlowStartExhaustions = 0;
          return;
        }
        if (mlCloseSettledSeq !== closeSettledAtStart || await mlDocGone()) {
          // The doc this poll was waiting on is gone (late close
          // settled, or hasDocument says absent): ping would read
          // 'loading' until the budget ran out. Recreate instead.
          docGone = true;
          break;
        }
        if (state === 'blocked') {
          if (otherRunsMlInFlight(runId)) {
            // Another run's op may be holding the doc's loop — do not
            // count this toward the kill streak, and never close below.
            blockedStreak = 0;
          } else if (activeChromeGpuJobs.size !== 0) {
            // A Chrome GPU job's worker lives inside this doc (it
            // bypasses callMl tracking): the doc loop can be wedged
            // on WASM while the GPU worker still progresses, and
            // closing here would kill that job. Never count toward
            // the kill while one is registered — the deferral is
            // bounded by the GPU watchdog/queue bound (or this
            // poll's own budget when the job is still waiting on
            // ensure and falls back to WASM), after which the next
            // poll's kill proceeds.
            blockedStreak = 0;
          } else if (await mlDownloadInFlight()) {
            // 2.4.37 M3-M1/M3-LOW: a download is fetching in the doc — closing
            // it now would discard the download's progress (up to
            // ~15 min of fetching; the watchdog retries, but the work
            // is lost). A download ALONE can never produce 'blocked'
            // (async fetch leaves the loop free to answer pings), but
            // a wedged compute op in the same doc can — and this poll
            // cannot tell the two apart, so never count toward the
            // kill while a download is in flight. The guard covers
            // the in-memory count and, after a SW restart, a fresh
            // persisted download mark (M3-LOW). The restart path
            // (restartMlHost) already defers on this guard; the
            // poll's kill must match it.
            blockedStreak = 0;
          } else if (activeChromeGpuJobs.size !== 0 || otherRunsMlInFlight(runId) ||
              mlDownloadsInFlight !== 0) {
            // Registered during the download await above (the GPU /
            // other-run checks ran before it): same guards, rechecked
            // synchronously with the close decision, as the slow-start
            // close below rechecks its GPU guard. Without this a job
            // registering in that window was closed under.
            blockedStreak = 0;
          } else if (++blockedStreak >= ML_HOST_BLOCKED_PINGS_TO_KILL) {
            await closeMlDocumentBounded();
            // Recovery is done (wedged doc closed) — mark retryable
            // so callMlChecked retries once on a fresh doc instead of
            // failing the run for a host that is already fixed.
            throw Object.assign(new Error('ML host failed to start'), { mlTimeout: true, mlHostReset: true }); // doc was closed above: retry recreates it
          }
        } else {
          blockedStreak = 0;
        }
        await new Promise(r => setTimeout(r, 200));
      }
      if (!docGone || mlMonotonicNow() >= deadline) break;
      // Doc vanished with budget left: recreate. The streak resets —
      // blocked probes against the dead doc say nothing about the
      // fresh one — and the sleep keeps a repeatedly-vanishing doc
      // from spinning create/ping inside the budget.
      blockedStreak = 0;
      await new Promise(r => setTimeout(r, 200));
      }
      // Budget exhausted. A doc that only ever said 'loading' is still
      // starting — leave it alive so the next call finds it ready once
      // its scripts run. Close it only after ML_HOST_SLOW_START_MAX
      // consecutive exhaustions: a doc that never loads in ~3 minutes
      // is broken, not slow, and the next call recreates it. A doc
      // that only ever said 'blocked' while another run was in flight
      // is busy, not dead — same treatment (no close, no counter).
      if (!otherRunsMlInFlight(runId)) {
        // 2.4.37 M3-M1/M3-LOW (same guard as the blocked-kill above): a doc
        // with a download in flight has loaded by definition — it is
        // not slow-starting — so neither count this exhaustion nor
        // close it. Without this, the blocked-kill guard would only
        // delay the download loss to the 3rd ~60s poll, when the
        // slow-start close fired instead. The guard covers the
        // in-memory count and, after a SW restart, a fresh persisted
        // download mark. A registered Chrome GPU job guards it the
        // same way: its worker lives in this doc and can progress
        // while the doc loop reads 'blocked'/'loading' here, so
        // counting these exhaustions would only delay the GPU kill
        // to the 3rd poll. Neither count nor close while one is
        // registered — bounded by the GPU watchdog/queue bound, and
        // counting resumes on the next poll after it settles. The
        // GPU check repeats after the download await (a job can
        // register during it); a job registering after that check
        // joins creatingPromise in its ensure (join runs before the
        // alive check, so a doc answering ping mid-close cannot
        // release it early), so it sends only after this close
        // settles and its joiner retry recreates.
        let closedSlowDoc = false;
        if (activeChromeGpuJobs.size === 0 &&
            !(await mlDownloadInFlight()) &&
            activeChromeGpuJobs.size === 0) {
          if (++mlHostSlowStartExhaustions >= ML_HOST_SLOW_START_MAX) {
            mlHostSlowStartExhaustions = 0;
            await closeMlDocumentBounded();
            closedSlowDoc = true;
          }
        }
        // Retryable only when recovery actually closed the broken
        // doc: the retry recreates it. While the doc is merely slow
        // and left alive, an immediate retry would just burn another
        // full poll budget inside the same run.
        throw Object.assign(new Error('ML host is still starting'),
          closedSlowDoc ? { mlTimeout: true, mlHostReset: true } : {}); // closed above: retry recreates it
      }
      throw new Error('ML host is busy (another run is using it)');
    })().finally(() => { creatingPromise = null; });
  }
  await creatingPromise;
}

// ORT's wasm backend aborts with "Aborted(InternalError: out of memory)"
// when its linear memory can't grow, which InferenceSession.create reports
// as "no available backend found". The raw text means nothing to a user, so
// translate that signature into an actionable message. `type` names the model
// group that was running so the message says which stage ran out of memory.
const ML_GROUP_FOR_TYPE = {
  [MSG.ML_DETECT]: 'text detector',
  [MSG.ML_OCR]: 'OCR',
  [MSG.ML_INPAINT]: 'inpainter',
  [MSG.ML_ENSURE]: 'model',
  [MSG.ML_DIAG]: 'thread diagnostic',
};
const OOM_RE = /out of memory|no available backend|aborted\s*\(/i;
function mlHostError(type, raw) {
  const m = String((raw && raw.message) || raw || '');
  // DIAGNOSTIC (temporary): print the FULL message as plain text. The
  // user-facing error below truncates to 160 chars, and thrown objects
  // cannot be expanded in the console, so without this line the cause
  // is unreadable. Keep this log in the real fix too.
  console.error('[ct] ML failure:', m);
  if (OOM_RE.test(m)) {
    const group = ML_GROUP_FOR_TYPE[type] || 'translation engine';
    // Both browsers run ML off the main thread now (Chrome offscreen
    // document, Firefox worker), and a failure here restarts that thread —
    // so the next run starts clean. No browser restart is needed.
    return new Error(`Out of memory while running the ${group} — the ML thread will be restarted automatically. Try again.`);
  }
  return new Error('ML host error: ' + m.slice(0, 160));
}

// Per-stage timeouts for ML calls (ms). A hung WASM session or dead
// offscreen document would otherwise wedge the run forever — the await
// never resolves, the run entry leaks, pixel payloads accumulate, and
// Cancel can't help because runPipeline's finally never runs.
// Wait — per-stage caps on callMlInner's reply (enforced by the setTimeout in
// callMl below). A hung WASM session never resolves, so without a timer the run
// wedges forever; WASM cannot be aborted mid-run, so the timeout can only
// abandon the wait and restart the host (cancelMlRun). TODO: only ML_DOWNLOAD
// (15min, matches the run's download wait cap) is sourced in the code —
// DETECT 30s, OCR/INPAINT 120s, DIAG 10s and the 90s default cite no
// measurement or limit. NOTE: src/offscreen/ml/inpaint.js still says "the 90s
// timeout" but inpaint is 120s here — that cross-reference is stale.
const ML_TIMEOUT_MS = {
  [MSG.ML_DETECT]: 30 * 1000,
  [MSG.ML_OCR]: 120 * 1000,
  [MSG.ML_INPAINT]: 120 * 1000,
  [MSG.ML_DIAG]: 10 * 1000,
  // MB-12: a cancel that never replies (worker wedged) must not block
  // the caller for the 90 s default — 10 s, like ML_DIAG.
  [MSG.ML_CANCEL]: 10 * 1000,
  [MSG.ML_DOWNLOAD_STOP]: 10 * 1000, // guide Stop: must not block on a wedged host
  // 2.2.12: downloads are not compute — a 206 MB model on a slow
  // connection takes far longer than the 90s default, and the old default
  // made the manual download path report a spurious failure for a download
  // that was still progressing. 15 min matches the run's download wait cap.
  [MSG.ML_DOWNLOAD]: 15 * 60 * 1000,
};
const ML_TIMEOUT_DEFAULT_MS = 90 * 1000;
// OCR timeout scales with crop count/area: Baberu is autoregressive and
// a many-crop page on a phone legitimately exceeds a flat 120s, while a
// 2-crop call hung for 120s is already dead. 30s base + 15s/crop, floor
// the old 120s, cap 300s (alarm/stale bounds still cover it via beats).
export function mlTimeoutFor(msg, queueAhead = 0) {
  if (msg && msg.type === MSG.ML_DOWNLOAD && queueAhead > 0) {
    // Low-memory downloads serialize in the host: the timer must cover
    // queue wait + this file, not just this file.
    return ML_TIMEOUT_MS[MSG.ML_DOWNLOAD] * (queueAhead + 1);
  }
  if (msg && msg.type === MSG.ML_OCR && Array.isArray(msg.crops)) {
    const scaled = 30 * 1000 + 15 * 1000 * msg.crops.length;
    return Math.min(300 * 1000, Math.max(ML_TIMEOUT_MS[MSG.ML_OCR], scaled));
  }
  return (msg && ML_TIMEOUT_MS[msg.type]) || ML_TIMEOUT_DEFAULT_MS;
}

// Attempt tracking per (runId, type, key): if a callMl times out and the
// caller retries the same ML op, the retry must not reuse the timed-out
// call's pixel keys — a late completion could otherwise clobber the retry's
// payload (notably inpaint's `:out` result keys). The attempt number rides
// along in msg.attempt; handlers namespace their output keys when > 1.
const mlAttempts = new Map(); // `${runId}::${type}::${key}` -> count
function mlAttemptKey(msg) {
  return `${msg.runId || ''}::${msg.type}::${msg.key || ''}`;
}
function nextAttempt(msg) {
  const k = mlAttemptKey(msg);
  const n = (mlAttempts.get(k) || 0) + 1;
  mlAttempts.set(k, n);
  // Bound the map: runs are short-lived; drop the oldest entry first
  // (Maps iterate in insertion order).
  if (mlAttempts.size > 512) mlAttempts.delete(mlAttempts.keys().next().value);
  return n;
}

// ---------------------------------------------------------------- Firefox ML worker
// ALL ML compute on Firefox runs on this worker (detect, OCR, inpaint,
// ensure, cancel) — never on the background page. The background page is
// the main thread: it must always stay free to monitor, time, and restart
// the worker. Any ML type left in-process can block the page's own thread,
// and then callMl's timeout (which lives on that same thread) can never
// fire: silent hang, no message. In the worker, the page's timer fires
// while the worker computes, so a stuck ML op becomes a timeout error and
// the worker is terminated — the next run gets a fresh worker, no browser
// restart. The worker reuses the offscreen handlers verbatim (same module,
// same IDB pixel bus and models) — only the thread changes. Chrome never
// reaches this: directHandlers() is null there and ML keeps going through
// the offscreen document.
//
// The worker is CLASSIC (not module): ort.min.js is UMD, and its top-level
// `var ort` only becomes a global via a classic script load. A module
// worker kept `ort` module-scoped, so offscreen.js threw at import and the
// worker never started (1018p bug — silent fallback, same hang). The
// worker importScripts ort, dynamically imports the handlers, then posts
// 'ml-ready'; no job is posted before that, and a missing ready (5s)
// falls back to in-process compute instead of hanging.
//
// Replies are keyed by callId (not runId): a run's cancel can overlap its
// own compute call, and a runId-keyed map would drop one of them.
// Progress (inpaint only) is routed by runId to __ctInpaintProgress.
let mlWorker = null;
let mlWorkerReady = null; // Promise<Worker> once 'ml-ready' arrives
// ML worker startup, measured (2026-11-26, item 6 — James: "measure it.
// Or find a better way. start it from the beginning of the whole pipeline?").
// mlWorkerStartedAt is when `new Worker(...)` ran, on the monotonic
// clock (mlMonotonicNow, 2.4.39 L2-F2 — a wall jump must not fake a
// hang or hide one); mlWorkerReadyResolved
// is true once 'ml-ready' arrived. The per-call wait (ML_WORKER_WAIT_MS)
// is unchanged at 5s — James rejected raising it to 10-15s. What changed
// is that the wait now bounds only the WAIT, not the worker (see
// ensureMlWorker): a slow worker is no longer killed at 5s. A worker that
// is still not ready ML_WORKER_HUNG_MS after creation is hung, not slow,
// and is killed so the next call starts a fresh one — 30s is a hang guard,
// not a measured value.
let mlWorkerStartedAt = 0;
let mlWorkerReadyResolved = false;
// Set when the worker reports its handler import failed: recreating
// the same worker would fail the same way, so later calls fall back
// to in-process at once instead of paying the startup wait again.
// Cleared only by a fresh realm (SW/background restart, new version).
let mlWorkerImportFailed = false;
const ML_WORKER_WAIT_MS = 5000;
const ML_WORKER_HUNG_MS = 30 * 1000;
// Diagnostic hook for the worker's startup lines (ready ms, timeout) —
// the service worker registers diagPush here, so the real startup time
// lands in the diagnostic log James reads off his phone. Also mirrored to
// the console, so the measurement survives if the hook is not registered.
let mlWorkerDiagHook = null;
export function setMlWorkerDiagHook(fn) {
  mlWorkerDiagHook = (typeof fn === 'function') ? fn : null;
}
function mlWorkerDiag(line) {
  if (mlWorkerDiagHook) { try { mlWorkerDiagHook(line); } catch {} }
  try { console.log('[ct] ' + line); } catch {}
}
// Robust low-memory detection (Orion/iOS hardening): iPhone/iPad/iPod UA,
// iPadOS desktop UA (Macintosh + multi-touch), iOS platform strings, and
// navigator.deviceMemory <= 2 (low-end Android) all count. Transitions are
// logged once so a pasted log proves which mode the bridge ran in.
let mlLowMemoryLast = null;
export function isLowMemoryDevice() {
  let low = false;
  try {
    const nav = (typeof navigator !== 'undefined') ? navigator : {};
    const ua = nav.userAgent || '';
    if (/iPhone|iPad|iPod/.test(ua)) low = true;
    else if (/Macintosh/.test(ua) && typeof nav.maxTouchPoints === 'number' && nav.maxTouchPoints > 1) low = true;
    else if (/iPhone|iPad|iPod/.test(nav.platform || '')) low = true;
    else if (typeof nav.deviceMemory === 'number' && nav.deviceMemory > 0 && nav.deviceMemory <= 2) low = true;
  } catch {}
  if (mlLowMemoryLast !== low) {
    const first = mlLowMemoryLast === null;
    mlLowMemoryLast = low;
    if (low || !first) mlWorkerDiag('ML low-memory mode ' + (low ? 'ON' : 'OFF') + ' (one model resident, no in-process compute fallback, worker recycled between stages)');
  }
  return low;
}
let mlCallSeq = 0;
let mlAlarmSeq = 0; // alarm-name uniqueness (see callMl)
const mlPending = new Map(); // callId -> {resolve, reject, runId}
// msg object -> its worker callId, so a timeout can fail exactly this
// call's pending entry even when the call carries no runId (ML_ENSURE
// preload, ML_RESET): cancelMlRun used to early-return without a
// runId, leaking the entry until a later call's escalation kill.
// WeakMap: no wire change, no leak (entry dies with the msg object).
const mlCallIdByMsg = new WeakMap();
const ML_WORKER_FALLBACK = 'ML worker unavailable — falling back to in-process';

function mlWorkerFallbackError() {
  return Object.assign(new Error(ML_WORKER_FALLBACK), { mlWorkerFallback: true });
}

function killMlWorker() {
  try { mlWorker?.terminate(); } catch {}
  mlWorker = null;
  mlWorkerReady = null;
  mlWorkerStartedAt = 0;
  mlWorkerReadyResolved = false;
  // T1-20: the worker is gone by another path — a pending escalation
  // for it is moot (its fire-time identity check would no-op anyway).
  if (mlWorkerEscalation) {
    clearTimeout(mlWorkerEscalation.timer);
    mlWorkerEscalation = null;
  }
}

// 2.4.35 (T1-20): escalation for a hung SHARED worker. cancelMlRun
// kills the worker only when the timed-out run is its sole pending
// caller; otherwise it is left alive, and a hung WASM op runs
// synchronously on the worker thread, so neither the ML_CANCEL message
// nor the skip markers can be processed until the op returns. Without
// escalation, each other run hits its own timeout and also leaves the
// worker alive — a hung worker wedges permanently until all runs drain.
// The escalation arms when a shared worker is left alive: after a
// bounded grace (10s — the op already exceeded its full 30–120s
// timeout, and a live op processes a cancel at its next stage boundary
// within seconds, so 10s of silence after the cancel means hung, not
// slow), if the same worker is still alive and any call pending at arm
// time is still pending, the worker is terminated and its pending calls
// fail with an mlTimeout error, so each run retries once on a fresh
// worker — the same recovery as the timeout path. If the worker
// answered since (a pending call settled), nothing is killed. One
// escalation at a time per worker: a later timeout widens the captured
// set but keeps the original fire time, so a stream of timeouts cannot
// postpone the kill indefinitely.
const ML_WORKER_ESCALATION_GRACE_MS = 10 * 1000;
let mlWorkerEscalation = null; // {timer, worker, callIds:Set}
function armMlWorkerEscalation() {
  if (!mlWorker) return;
  const pending = new Set([...mlPending.keys()]);
  if (!pending.size) return;
  if (mlWorkerEscalation && mlWorkerEscalation.worker === mlWorker) {
    for (const id of pending) mlWorkerEscalation.callIds.add(id);
    return;
  }
  if (mlWorkerEscalation) {
    clearTimeout(mlWorkerEscalation.timer);
    mlWorkerEscalation = null;
  }
  const worker = mlWorker;
  const callIds = pending;
  const timer = setTimeout(() => {
    mlWorkerEscalation = null;
    if (mlWorker !== worker) return; // already replaced/killed
    let stillStuck = false;
    for (const id of callIds) {
      if (mlPending.has(id)) { stillStuck = true; break; }
    }
    if (!stillStuck) return; // worker answered since arming — alive
    killMlWorker();
    // Calls posted after arming fail too: they were queued behind the
    // hung op on a dead worker and cannot succeed there. mlTimeout so
    // each run retries once on a fresh worker, as on a timeout.
    failMlPending((p) => {
      const err = new Error('ML worker stopped responding — the ML worker was terminated automatically. Try again.');
      err.mlTimeout = true;
      err.mlHostReset = true; // worker was terminated: retry is safe
      if (p && p.type) err.mlType = p.type;
      return err;
    });
  }, ML_WORKER_ESCALATION_GRACE_MS);
  mlWorkerEscalation = { timer, worker, callIds };
}

function failMlPending(errFactory) {
  const pend = [...mlPending.values()];
  mlPending.clear();
  for (const p of pend) {
    // T1-20: the factory receives the pending entry, so the escalation
    // can mark the failure with that call's type (mlType). Existing
    // zero-arg factories are unaffected (extra arg ignored).
    try { p.reject(errFactory(p)); } catch {}
  }
}

// Fail only the pending calls belonging to one run. A timeout/OOM in one
// run must not fail an unrelated concurrent run on the shared worker.
function failMlPendingForRun(runId, errFactory) {
  for (const [callId, p] of [...mlPending.entries()]) {
    if (p.runId === runId) {
      mlPending.delete(callId);
      try { p.reject(errFactory()); } catch {}
    }
  }
}

function routeMlMessage(e) {
  const d = e.data;
  if (!d) return;
  if (d.type === 'ml-diag-line') { mlWorkerDiag(String(d.line || '').slice(0, 240)); return; }
  if (d.type === 'inpaint-progress') {
    try { globalThis.__ctInpaintProgress?.(d.runId, d.frac); } catch {}
    return;
  }
  if (d.callId == null) return;
  const p = mlPending.get(d.callId);
  if (!p) return;
  mlPending.delete(d.callId);
  if (d.ok) p.resolve(d.res);
  // MB-4: a worker OOM is terminal for this call — do NOT fall back to
  // in-process compute. The fallback would re-run the whole op under the
  // already-consumed callMl timer, on the main thread that owns the
  // timer, so the timeout may never fire. The error carries mlWorkerOom
  // so callMl knows the OOM demonstrably came from the worker path
  // (MB-7); the caller retries on a fresh worker if it wants a retry.
  else if (OOM_RE.test(String(d.error || ''))) p.reject(Object.assign(new Error(d.error || 'Out of memory'), { mlWorkerOom: true }));
  else p.reject(new Error(d.error || 'ML worker failed'));
}

export function ensureMlWorker() {
  // Import failure is deterministic for this build/realm: fail fast
  // to the in-process fallback instead of recreating a worker that
  // will report the same failure after another startup wait.
  if (mlWorkerImportFailed) return Promise.reject(mlWorkerFallbackError());
  // Hung, not slow: a worker that has been starting for over
  // ML_WORKER_HUNG_MS without posting 'ml-ready' will never become ready
  // (its import hung) — kill it so the next call starts a fresh one.
  // Only applies while it is still not ready: a healthy worker that has
  // been running for 30s must never be killed here.
  // (No mlWorkerStartedAt truthiness check here: a monotonic start
  // can legitimately be 0 — worker created at realm start — and 0 is
  // falsy, so `mlWorkerStartedAt &&` would never kill such a worker.
  // mlWorker non-null already implies startedAt was assigned at
  // creation: killMlWorker clears both together.)
  if (mlWorker && !mlWorkerReadyResolved && mlMonotonicNow() - mlWorkerStartedAt > ML_WORKER_HUNG_MS) {
    killMlWorker();
  }
  if (!mlWorker) {
    const w = new Worker(chrome.runtime.getURL('src/background/ml-worker.js')); // classic worker
    mlWorker = w;
    mlWorkerStartedAt = mlMonotonicNow();
    const startedAt = performance.now();
    // The shared ready promise: resolves when 'ml-ready' arrives, rejects
    // ONLY on a real worker error (onerror). It NEVER rejects on timeout —
    // the timeout lives in the per-call race below, so a slow worker keeps
    // starting and a later call uses it once ready. Before, the 5s timeout
    // killed the worker, so a slow phone (worker takes > 5s to load ort +
    // handlers) never got a worker at all: every ML call created a fresh
    // worker, killed it at 5s, and fell back to in-process compute on the
    // main thread — the worst mode, the exact thing the worker exists to
    // avoid. A slow worker is better than no worker.
    mlWorkerReady = new Promise((resolve, reject) => {
      // Wait — the worker's 'ml-ready' postMessage (posted after importScripts(ort)
      // + dynamic import of the handlers). No other signal exists for a worker
      // whose import hangs: it posts neither ready nor error.
      w.onmessage = (e) => {
        if (e.data && e.data.type === 'ml-import-failed') {
          // The worker's handler import failed: surface it in the
          // diagnostic log and fall back at once. The old silent
          // worker catch made every run wait out the ready/hung
          // guards before the same fallback, with no log line.
          mlWorkerImportFailed = true;
          mlWorkerDiag('ML worker import failed: ' + String(e.data.error || 'unknown').slice(0, 160) + ' — using in-process ML');
          killMlWorker();
          reject(mlWorkerFallbackError());
          return;
        }
        if (e.data && e.data.type === 'ml-ready') {
          mlWorkerReadyResolved = true;
          mlWorkerDiag('ML worker ready in ' + Math.round(performance.now() - startedAt) + 'ms');
          w.onmessage = routeMlMessage;
          w.onerror = (ev) => {
            if (mlWorker !== w) return; // stale worker (already replaced)
            // DIAGNOSTIC (temporary): log the worker error as plain text
            // (the event object itself cannot be expanded usefully).
            console.error('[ct] ML worker error:', String((ev && ev.message) || ev || ''));
            // Mid-run crash is terminal for the pending calls, NOT an
            // in-process fallback (same rule as a worker OOM reply,
            // MB-4): the fallback would re-run the whole op on the
            // main thread that owns callMl's already-running timer,
            // so the timeout could never fire and the page itself
            // would likely OOM under the memory pressure that killed
            // the worker. mlTimeout-marked, so callMlChecked retries
            // once on a fresh worker; the diag line names the crash
            // (previously indistinguishable from a startup fallback).
            mlWorkerDiag('ML worker crashed mid-call: ' + String((ev && ev.message) || ev || 'unknown').slice(0, 160) + ' — pending calls fail for retry on a fresh worker');
            failMlPending((p) => {
              const err = new Error('ML worker crashed — the ML worker will be restarted automatically. Try again.');
              err.mlTimeout = true;
              err.mlHostReset = true; // killMlWorker() below: retry gets a fresh worker
              if (p && p.type) err.mlType = p.type;
              return err;
            });
            killMlWorker();
          };
          resolve(w);
        }
        // Any other pre-ready message is ignored (no job posts before ready).
      };
      w.onerror = (ev) => {
        console.error('[ct] ML worker error before ready:', String((ev && ev.message) || ev || ''));
        killMlWorker();
        reject(mlWorkerFallbackError());
      };
    });
  }
  // Per-call wait bound (ML_WORKER_WAIT_MS, unchanged at 5s): race the
  // shared ready promise against a timer. On timeout THIS caller falls
  // back (runMlViaWorker throws the fallback error, callMl runs
  // in-process for that call), but the worker keeps starting — the shared
  // promise stays pending, and the next call races it again (resolving at
  // once once the worker is ready). The timer is cleared once the race
  // settles either way, so a resolved race leaves no dangling timer.
  let to;
  const timeoutP = new Promise((_, reject) => {
    to = setTimeout(() => {
      // Neutral wording on purpose: this fires for a real ML call (which
      // then falls back to in-process) and for the run-start warm-up
      // (which just gives up waiting) alike — the worker keeps starting
      // either way, and the ready line below gives the real time.
      mlWorkerDiag('ML worker not ready after ' + ML_WORKER_WAIT_MS + 'ms (worker keeps starting)');
      reject(mlWorkerFallbackError());
    }, ML_WORKER_WAIT_MS);
  });
  const raced = Promise.race([mlWorkerReady, timeoutP]);
  raced.then(() => clearTimeout(to), () => clearTimeout(to));
  return raced;
}

// Start the Firefox ML worker at run start, so it warms up during the
// model wait + capture + inventory instead of starting at the first ML
// call. Fire-and-forget — the caller never awaits it; the first ML call
// still waits up to ML_WORKER_WAIT_MS for ready as before. No-op on Chrome
// (no worker there — directHandlers() is null) and when a worker is
// already running or starting. The rejection (slow worker) is swallowed:
// the warm-up only gives up waiting, the worker keeps starting.
export function warmUpMlWorker() {
  if (!directHandlers()) return;
  try {
    const p = ensureMlWorker();
    if (p && typeof p.catch === 'function') p.catch(() => {});
  } catch {}
}

async function runMlViaWorker(msg) {
  let w;
  try {
    w = await ensureMlWorker();
  } catch (e) {
    // MB-5: ensureMlWorker's 5 s wait is only a per-call wait — a worker
    // that is still starting (not errored) must not push this compute
    // call to in-process handlers, where WASM blocks the main thread and
    // callMl's timeout cannot fire. Wait for the shared ready promise
    // instead, bounded by the hung guard (ML_WORKER_HUNG_MS from
    // creation): a genuinely hung worker still falls back. A worker that
    // errored (mlWorker cleared by its onerror handler) falls back at
    // once — there is nothing to wait for.
    if (mlWorker && !mlWorkerReadyResolved && mlWorkerReady) {
      const remain = ML_WORKER_HUNG_MS - (mlMonotonicNow() - mlWorkerStartedAt);
      if (remain > 0) {
        try {
          w = await Promise.race([
            mlWorkerReady,
            new Promise((_, reject) => setTimeout(() => reject(mlWorkerFallbackError()), remain)),
          ]);
        } catch { throw mlWorkerFallbackError(); }
      } else throw mlWorkerFallbackError();
    } else throw mlWorkerFallbackError();
  }
  // MB-9: the worker may have been killed/replaced while ensureMlWorker
  // awaited — posting to a terminated worker silently drops the message
  // and strands the call until the callMl timeout. Refuse a stale worker.
  if (w !== mlWorker) throw mlWorkerFallbackError();
  const callId = ++mlCallSeq;
  mlCallIdByMsg.set(msg, callId);
  return await new Promise((resolve, reject) => {
    // T1-20: record the type so the escalation failure can carry it.
    mlPending.set(callId, { resolve, reject, runId: msg.runId, type: msg.type });
    try {
      w.postMessage({ ...msg, callId });
    } catch (e) {
      // MB-9: only this call's post failed — reject only this callId,
      // never failMlPending (all runs) + killMlWorker for one bad post.
      mlPending.delete(callId);
      reject(mlWorkerFallbackError());
    }
  });
}

// Hard-restart the Chrome ML host: close the offscreen document and
// recreate it, so a stuck host never poisons future runs. No-op on
// Firefox (no offscreen document; worker termination covers it there).
// Concurrent restarts share one promise; a creation already in flight is
// awaited before closing so a fresh document isn't killed mid-start.
// Failures are swallowed — the next callMlInner ensureMlHost() retries.
// 2.4.36 M3: takes the requesting runId and passes it to ensureMlHost,
// so the poll's blocked-kill logic can tell the requester's own
// in-flight calls (never a reason to wait) from another run's (never
// kill under it). The old no-arg call made otherRunsMlInFlight
// (undefined) treat every tracked call as "other", so the 2-blocked-
// pings kill never fired during a restart and a wedged fresh doc waited
// the full 60s budget, then threw "ML host is busy".
// A model download in flight also defers the restart: downloads carry
// no runId, so T1-11 never tracks them, and closing the doc mid-
// download would discard download progress. The deferred restart
// fires from trackMlEnd / the download's own settle (see
// maybeFireDeferredRestart below).
// A Chrome GPU inpaint job defers it too: GPU calls bypass callMl
// (no mlInFlightByRun entry, so requestMlHostRestart's other-run
// guard cannot see them), but their worker lives inside the
// offscreen doc — closing it under a registered job kills that job
// mid-inpaint. The stage recycle already guards on
// activeChromeGpuJobs; the restart must match. Any run's job counts,
// including the requester's own (a parallel stage can time out
// while its GPU job progresses). Deferral is bounded by the GPU
// watchdog/queue bound, and the job's settle fires the deferred
// restart (runChromeGpuInpaint's finally). A job registering after
// the claim below is safe without a check: it registers before its
// ensureHost, and ensure waits restartingPromise, so it only sends
// to the fresh doc.
// onDecision(claimed), when given, fires exactly once at the
// claim/defer decision — synchronously with the guards that make it
// — not at restart completion (awaiting this function waits the
// whole close+recreate). Timeout/OOM reporting keys mlHostReset /
// mlFreed off it, so the report can never disagree with the restart
// actually running: every deferral (GPU job, in-memory or persisted
// download, another run) reports not-reset/not-freed, and a claim
// (or joining a restart/recycle already closing the doc) reports
// reset/freed, since the retry's ensure waits restartingPromise.
export async function restartMlHost(runId, onDecision) {
  let decided = false;
  const decide = (claimed) => {
    if (decided) return;
    decided = true;
    try { onDecision?.(claimed); } catch {}
  };
  if (directHandlers()) { decide(false); return; }
  if (typeof chrome.offscreen === 'undefined') { decide(false); return; }
  if (!restartingPromise) {
    if (activeChromeGpuJobs.size !== 0) {
      mlHostRestartPending = true;
      mlHostRestartPendingRunId = runId;
      decide(false);
      return;
    }
    // 2.4.37 M3-LOW: the guard also covers a fresh persisted download
    // mark (a download started before a SW restart — in a fresh SW
    // the in-memory count is 0, so without this the alarm path's
    // restart would close the surviving doc mid-download). The
    // deferred restart fires from the next settle and re-checks the
    // guard before closing, so the close only happens once the
    // download is gone; a doc that recovered meanwhile is still
    // closed — the same cost the in-memory deferral already pays,
    // and the next call recreates it.
    if (await mlDownloadInFlight()) {
      mlHostRestartPending = true;
      mlHostRestartPendingRunId = runId;
      decide(false);
      return;
    }
    // The download await above is a clobber window: a stage recycle
    // (or another restart) can claim restartingPromise while this
    // call waited, and overwriting it would orphan that close —
    // ensure would stop waiting for it and could create a doc the
    // orphaned close then kills. Join the claim instead. The
    // finally is identity-guarded for the same reason: it must
    // never null a newer claim that replaced this one. The same
    // window lets a GPU job register and send, so re-check it
    // synchronously with the claim: a job registered before this
    // line defers the restart, a job registering after it waits on
    // restartingPromise in ensure and sends only to the fresh doc.
    if (restartingPromise) { decide(true); return restartingPromise; }
    // Recheck every deferral guard synchronously with the claim, not
    // just the GPU job: a download dispatch (in-memory count) or
    // another run's call registering during the persisted-mark await
    // above would otherwise be closed under by this restart.
    if (activeChromeGpuJobs.size !== 0 || mlDownloadsInFlight !== 0 ||
        otherRunsMlInFlight(runId)) {
      mlHostRestartPending = true;
      mlHostRestartPendingRunId = runId;
      decide(false);
      return;
    }
    let p;
    p = (async () => {
      try { await creatingPromise; } catch {}
      await closeMlDocumentBounded();
      try { await ensureMlHost(runId, true); } catch (e) {
        console.warn('[ct] ML host restart failed, next call will retry:', String((e && e.message) || e).slice(0, 120));
      }
    })().finally(() => { if (restartingPromise === p) restartingPromise = null; });
    restartingPromise = p;
  }
  decide(true); // claimed above, or joining the restart already in flight
  return restartingPromise;
}

// ---------------------------------------------------------------- In-flight ML tracking + guarded host restart (2.4.35, T1-11)
// Dispatched-but-unsettled callMl calls, per run. callMlDispatch tracks
// itself around the race; the timed-out call is still counted when its
// timer fires (its finally has not run yet), so "other runs" correctly
// excludes the caller itself. Runs with no runId (e.g. the inpaint
// preload ML_ENSURE) are not tracked — they can never be the run a
// restart is protecting, and counting them as "other" would defer a
// restart for a call that belongs to no run.
const mlInFlightByRun = new Map(); // runId -> count
let mlHostRestartPending = false;
let mlHostRestartPendingRunId; // run whose timeout requested the deferred restart (2.4.36, M3)
// 2.4.36 M3: runId-less ML_DOWNLOAD calls in flight. Downloads are
// never tracked in mlInFlightByRun (no runId), so without this count a
// deferred restart could close the doc mid-download. Counted in
// callMlDispatch; a restart defers while it is non-zero.
let mlDownloadsInFlight = 0;
// 2.4.37 M3-LOW: the persisted download mark (service-worker.js,
// MODEL_DL_INFLIGHT_KEY 'ctModelDlInflight', restored on SW startup
// by restoreModelDownloadInflight) survives a service-worker restart,
// unlike the count above. In a fresh SW the in-memory count is 0
// while a download may still be fetching in the surviving offscreen
// document, so the alarm path's restart (and this poll's kill) could
// close it mid-download. A fresh mark — last activity within the
// watchdog's 3-minute stall window (service-worker.js
// MODEL_DOWNLOAD_STALL_MS), the same window that calls a mark stale —
// means a download may still be live. 2.4.38 M3: the stored value is
// the last activity, not the start — the SW refreshes it on live byte
// progress (noteModelDownloadProgress), so a download running past
// 3 min still reads fresh, while a dead download's mark still goes
// stale 3 min after its last bytes. A stale mark is ignored: the
// watchdog restarts/clears it, and honouring it forever would block
// every wedged-doc recovery. Fail-open: any storage error, or no
// chrome.storage (the Node harness fakes chrome without it), reads as
// "no download", i.e. today's behaviour.
const MODEL_DL_INFLIGHT_KEY = 'ctModelDlInflight'; // owner: service-worker.js persistModelDownloadInflight
const MODEL_DL_STALL_MS = 3 * 60 * 1000; // owner: service-worker.js MODEL_DOWNLOAD_STALL_MS
// 2.4.40 L2-F1: forward wall-jump guard for the persisted-mark check
// below. The mark is wall-clock by design (it must survive a SW
// restart, and a persisted monotonic value would be meaningless after
// one — the time origin resets), so a forward jump > 3 min during a
// download makes a live download's mark look stale and lets the
// blocked-kill / slow-start close fire mid-download. A "mark in the
// future is fresh" check would NOT fix this: a forward jump pushes a
// pre-jump mark into the past, not the future (and a future mark
// already reads fresh by the normal check). Detect the jump instead:
// the wall clock and the monotonic clock advance together unless the
// wall steps, so the difference between their deltas since a baseline
// is the jump size. The baseline is taken when this module loads (SW
// start — before any jump in this lifetime); every non-empty check
// re-bases, so a jump between any two checks is caught. A jump over 60 s (routine
// NTP steps are far smaller) opens a grace window of one stall window
// (3 min, monotonic): while it lasts, any persisted mark counts as a
// live download. That covers the next heartbeat persist, which
// re-stamps the mark in the new wall frame within ~60 s of the next
// progress broadcast — after the grace expires the normal wall
// comparison resumes, so a genuinely dead download still goes stale
// and the wedged-doc kill is deferred by at most 3 min, never blocked.
// A backward step needs no guard (a dead mark reads fresh by wall
// math already, the fail-safe direction), and in a performance-less
// realm the monotonic fallback is Date.now itself, so the jump always
// reads 0 and the check behaves exactly as before.
let persistedDlClockBase = { wall: Date.now(), mono: mlMonotonicNow() };
let persistedDlJumpGraceUntilMono = 0;
const MODEL_DL_JUMP_MIN_MS = 60 * 1000;
// Bounded storage read: every close site awaits this check (restart
// claim/defer decision, blocked-kill, slow-start close, stage
// recycle), so a chrome.storage.local.get that never settles hangs
// the decision — and, on the timeout path, the mlHostReset report
// that waits on it — forever. Bound it at 3s (the blocked-ping
// probe's bound: a local storage read slower than that is wedged,
// not slow) and fail open, exactly like a storage error below:
// reads as "no download", so recovery proceeds. A late settlement
// is ignored; the race keeps its handlers attached, so a late
// rejection is not unhandled.
const MODEL_DL_STORAGE_READ_TIMEOUT_MS = 3000;
async function persistedDownloadInFlight() {
  try {
    if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local || typeof chrome.storage.local.get !== 'function') return false;
    const readTimeout = {};
    let timer = null;
    const saved = await Promise.race([
      chrome.storage.local.get(MODEL_DL_INFLIGHT_KEY),
      new Promise(r => { timer = setTimeout(() => r(readTimeout), MODEL_DL_STORAGE_READ_TIMEOUT_MS); }),
    ]).finally(() => { if (timer) clearTimeout(timer); });
    if (saved === readTimeout) {
      mlWorkerDiag('Persisted download mark read did not settle in ' +
        (MODEL_DL_STORAGE_READ_TIMEOUT_MS / 1000) + 's — treating as no download');
      return false;
    }
    const rec = (saved && saved[MODEL_DL_INFLIGHT_KEY]) || {};
    if (!Object.keys(rec).length) return false;
    const now = Date.now();
    const mono = mlMonotonicNow();
    const jump = (now - persistedDlClockBase.wall) - (mono - persistedDlClockBase.mono);
    persistedDlClockBase = { wall: now, mono };
    if (jump > MODEL_DL_JUMP_MIN_MS) persistedDlJumpGraceUntilMono = mono + MODEL_DL_STALL_MS;
    if (mono < persistedDlJumpGraceUntilMono) return true;
    for (const lastActiveAt of Object.values(rec)) {
      if (now - (Number(lastActiveAt) || 0) <= MODEL_DL_STALL_MS) return true;
    }
  } catch {}
  return false;
}
// Combined download guard: the in-memory count (this SW lifetime)
// or a fresh persisted mark (a download started before a SW restart).
// Used by every close site in this module.
async function mlDownloadInFlight() {
  if (mlDownloadsInFlight > 0) return true;
  return persistedDownloadInFlight();
}
function trackMlStart(runId) {
  if (!runId) return;
  mlInFlightByRun.set(runId, (mlInFlightByRun.get(runId) || 0) + 1);
}
// Fire a deferred restart once nothing is left to disrupt: no run has
// a dispatched call left, no download is in flight, and no Chrome
// GPU job is registered (its worker lives in the doc being closed).
// Called from trackMlEnd (last run settles), the download's settle
// in callMlDispatch, and runChromeGpuInpaint's finally, so whichever
// finishes last fires it.
function maybeFireDeferredRestart() {
  if (!mlHostRestartPending) return;
  if (mlInFlightByRun.size !== 0 || mlDownloadsInFlight !== 0) return;
  if (activeChromeGpuJobs.size !== 0) return;
  mlHostRestartPending = false;
  const runId = mlHostRestartPendingRunId;
  mlHostRestartPendingRunId = undefined;
  restartMlHost(runId).catch(() => {});
}
function trackMlEnd(runId) {
  if (!runId) return;
  const n = (mlInFlightByRun.get(runId) || 0) - 1;
  if (n > 0) mlInFlightByRun.set(runId, n);
  else mlInFlightByRun.delete(runId);
  // A restart deferred below fires once no run has a dispatched call
  // left: the host was already known-hung (a timeout fired to request
  // it), and every in-flight call has now settled, so there is nothing
  // left to disrupt. The wait is bounded by the in-flight calls' own
  // callMl timeouts (compute <= 120s; only a concurrent 15-min download
  // can hold it longer — killing that would discard download progress).
  maybeFireDeferredRestart();
}
function otherRunsMlInFlight(runId) {
  for (const [r, n] of mlInFlightByRun) if (r !== runId && n > 0) return true;
  return false;
}
// Restart the Chrome host only when no OTHER run has a dispatched ML call
// in flight; otherwise defer until the last one settles (trackMlEnd
// above). The old code restarted unconditionally, so run A's timeout
// closed the offscreen document out from under run B's in-flight
// detect/OCR/inpaint. No-op on Firefox (no offscreen document; the
// worker kill in cancelMlRun is already guarded by onlyCaller).
// onDecision(claimed) as in restartMlHost: fires at the claim/defer
// decision so timeout/OOM reporting matches the restart's fate.
function requestMlHostRestart(runId, onDecision) {
  const decide = (claimed) => { try { onDecision?.(claimed); } catch {} };
  if (directHandlers()) { decide(false); return; }
  if (typeof chrome === 'undefined' || typeof chrome.offscreen === 'undefined') { decide(false); return; }
  if (otherRunsMlInFlight(runId)) {
    mlHostRestartPending = true;
    mlHostRestartPendingRunId = runId;
    decide(false);
    return;
  }
  restartMlHost(runId, onDecision).catch(() => decide(false));
}

// Best-effort abort of a run's in-flight ML work. Used when callMl times out:
// the inner op keeps running past the Promise.race, so without this a late
// completion could still burn CPU / write pixel payloads for a dead run.
// Timeout path: the host is stuck by definition, so it is restarted, not
// just asked nicely — a cancel message would queue behind blocked WASM
// forever. Firefox: terminate the worker (next run recreates it). Chrome:
// close + recreate the offscreen document (next run gets a fresh host).
// Either way no browser restart is needed.
// 2.4.35 (T1-11): the Chrome restart is requested, not forced —
// requestMlHostRestart restarts at once only when this run is the sole
// caller, and defers until other runs' in-flight calls settle.
async function cancelMlRun(runId, timedOutCallId, attemptToken) {
  // Returns true when the host was actually reset (worker killed or doc
  // restart requested as sole caller) — callMlChecked retries only then.
  let hostReset = false;
  // A runId-less timed-out call (ML_ENSURE preload, ML_RESET) still
  // has a pending entry to fail and a queued job to skip: it is
  // identified by its worker callId (mlCallIdByMsg). Without either
  // identifier there is nothing to cancel.
  if (!runId && timedOutCallId == null) return false;
  const isTimedOut = (callId, p) =>
    (runId && p.runId === runId) || (timedOutCallId != null && callId === timedOutCallId);
  // MB-1: always tell the worker to cancel this run, even when the
  // worker is shared — before the only-caller kill decision below. The
  // old code never posted ML_CANCEL in the shared case, so the worker's
  // in-flight WASM op (and this run's queued jobs) ran to completion.
  // MB-2: also tell the worker to skip this run's queued jobs by callId:
  // the timed-out calls were already rejected on the bridge side, and
  // without the skip they still execute in the worker and delay every
  // job behind them. (A job already running is unaffected by the skip;
  // the ML_CANCEL flag above stops it at its next stage boundary.)
  if (mlWorker) {
    if (runId) {
      // timeoutOnly: do NOT poison cancelledRuns — the retry reuses this
      // runId and must not abort itself at its first stage check.
      try { mlWorker.postMessage({ type: MSG.ML_CANCEL, runId, timeoutOnly: true, attempt: attemptToken, callId: ++mlCallSeq }); } catch {}
    }
    for (const [callId, p] of [...mlPending.entries()]) {
      if (isTimedOut(callId, p)) {
        try { mlWorker.postMessage({ type: 'ml/cancel-call', callId }); } catch {}
      }
    }
  }
  if (mlWorker && [...mlPending.entries()].some(([callId, p]) => isTimedOut(callId, p))) {
    // 2.2.12: fail ONLY this run's pending calls, and terminate the worker
    // ONLY when this run is its only pending caller (same rule as
    // cancelMlForRun). The old code killed the shared worker and failed
    // EVERY pending call, so one run's timeout failed unrelated concurrent
    // runs in other tabs with "ML worker stopped". A stuck worker that is
    // shared is left alive — the other runs' calls either complete or hit
    // their own timeouts.
    const onlyCaller = [...mlPending.entries()].every(([callId, p]) => isTimedOut(callId, p));
    if (onlyCaller) { killMlWorker(); hostReset = true; }
    for (const [callId, p] of [...mlPending.entries()]) {
      if (isTimedOut(callId, p)) {
        mlPending.delete(callId);
        try { p.reject(new Error('ML worker stopped')); } catch {}
      }
    }
    // T1-20: shared worker left alive — escalate. A hung WASM op
    // cannot process the cancel/skip messages just sent, so if the
    // worker still has not answered for the calls pending now after a
    // bounded grace, armMlWorkerEscalation terminates it.
    if (!onlyCaller) armMlWorkerEscalation();
  }
  // T1-11: restart only when this run is the sole caller; otherwise the
  // restart is deferred until other runs' in-flight calls settle.
  // Report a reset only when the restart actually claims: a
  // registered Chrome GPU job, another run, or an in-flight download
  // — in-memory OR a fresh persisted mark from before a SW restart
  // (in-memory count 0 then, so a sync count check reported reset
  // while restartMlHost deferred on the mark) — defers it, and
  // reporting mlHostReset then sends callMlChecked's retry straight
  // back into the same wedged doc: the retry burns its full timeout
  // behind the hung op instead of failing the run now and letting
  // the deferred restart fire when the job/download settles. The
  // decision callback fires at restartMlHost's claim/defer point,
  // synchronously with its guards, so the report cannot disagree
  // with the restart's fate. The ML_CANCEL below still goes out
  // before the decision is awaited.
  const restartClaimed = new Promise((resolve) => requestMlHostRestart(runId, resolve));
  if (runId) {
    let sentDirect = false;
    try {
      const direct = directHandlers();
      if (direct && direct[MSG.ML_CANCEL]) {
        direct[MSG.ML_CANCEL]({ runId, timeoutOnly: true, attempt: attemptToken });
        sentDirect = true;
      }
    } catch { /* fall through to messaging */ }
    if (!sentDirect) {
      try {
        chrome.runtime.sendMessage({ type: MSG.ML_CANCEL, runId, timeoutOnly: true, attempt: attemptToken }).catch(() => {});
      } catch { /* host unreachable */ }
    }
  }
  if (await restartClaimed) hostReset = true;
  return hostReset;
}

// Cancel a run's in-flight ML work on user cancel (called from
// abortRunResources). Broadcasts the cancel flag to every host that could
// be running it — worker, in-process handlers, offscreen document —
// because compute and cancel must reach the SAME handler instance
// (the worker has its own cancelled-runs set; sending the flag only to
// the main thread would not stop worker compute at all).
// If this run is the worker's only pending caller, the worker is also
// terminated so Cancel takes effect at once even when WASM is blocked;
// its pending calls fail with a marked cancelled error. Otherwise
// (other runs share the worker) only the graceful flag is sent, so their
// work survives and the cancelled run ends at its next stage boundary
// (the run catch treats a user-cancelled run as 'cancelled' regardless
// of what the ML call later throws).
export function cancelMlForRun(runId) {
  if (!runId) return;
  try {
    if (mlWorker) {
      try { mlWorker.postMessage({ type: MSG.ML_CANCEL, runId, callId: ++mlCallSeq }); } catch {}
    }
  } catch {}
  try {
    const direct = directHandlers();
    if (direct && direct[MSG.ML_CANCEL]) direct[MSG.ML_CANCEL]({ runId });
  } catch {}
  try {
    chrome.runtime.sendMessage({ type: MSG.ML_CANCEL, runId }).catch(() => {});
  } catch {}
  // Fast path: no other run shares the worker — terminate it now.
  if (mlWorker && mlPending.size > 0 && [...mlPending.values()].every(p => p.runId === runId)) {
    killMlWorker();
    failMlPending(() => Object.assign(new Error('cancelled'), { cancelled: true }));
  }
}

// FIX1: alarm-recovery hook. service-worker.js registers a handler that
// fails the run cleanly to the tab (pill error + panel log) and clears the
// persisted run record. When no hook is set, the onAlarm listener keeps
// its legacy behavior (pill error + ML host restart).
let mlAlarmRecoveryHook = null;
export function setMlAlarmRecoveryHook(fn) {
  mlAlarmRecoveryHook = (typeof fn === 'function') ? fn : null;
}

// ---------------------------------------------------------------- Bridge-side ML queue (2.4.35, T1-9)
// The Chrome offscreen document and the Firefox worker each serialize ML
// compute in their own FIFO (offscreen.js mlQueue, ml-worker.js mlQueue):
// one inference at a time. callMl's per-op timeout used to start when
// callMl() was entered, so a DETECT queued behind a 120s OCR burned its
// whole 30s timeout while still queued, fired, restarted the host, and
// its callMlChecked retry queued behind the same op again. The fix is to
// serialize here, in the bridge, and start the timeout (and the alarm
// backup) only when the call is dispatched — queue time is then not
// charged against the op at all. The host-side queues stay near-empty,
// so dispatch time ~= execution start time. Only the types the hosts
// queue are serialized here — ML_RESET included: the hosts queue it
// (offscreen.js ML_COMPUTE_TYPES, and the worker's copy of the same
// set), so a reset submitted after a bridge-queued compute must wait
// behind it instead of being posted to the worker immediately and
// executing BEFORE that queued compute (a bridge-level FIFO inversion
// against the DELETE_MODEL comment's "runs in queue order").
// Trade-off: the reset now waits behind queued compute, up to the 90s
// default timeout — the DELETE_MODEL handler already fires it without
// awaiting, so the delete ack is unaffected. ML_CANCEL bypasses (a
// cancel must not wait behind the op it is trying to stop), and
// ML_DIAG / ML_DOWNLOAD / ML_PING run unqueued on the hosts, so they
// run unqueued here too.
// mlBridgeQueueEntries lists the calls waiting for or holding the slot,
// oldest first — the T1-12 wait bound sums the calls ahead of a queued
// call from it.
// L2 (2.4.38): wait deadlines run on the monotonic clock, not the wall
// clock. Date.now() jumps when the system clock is adjusted (NTP step,
// user change), and the re-base in noteMlWaitDispatched mixed wall-clock
// frames: a forward jump between enqueue and dispatch made the
// still-queued calls' stored `until` values look already past, so the
// max dropped their promised time and a live run's deadline shrank below
// its true bound; a jump after dispatch could pass a live run's deadline
// at once. performance.now() never jumps, so a deadline is a fixed
// offset in elapsed time — a genuinely wedged run still passes it, on
// the same schedule as before. The Date.now() fallback only runs where
// performance is absent; all four deadline sites use this one helper,
// so they can never mix frames.
function mlMonotonicNow() {
  return (typeof performance !== 'undefined' && typeof performance.now === 'function')
    ? performance.now() : /* wall-clock fallback — unsafe under clock jumps; only for realms without performance */ Date.now();
}
const ML_BRIDGE_QUEUE_TYPES = new Set([MSG.ML_ENSURE, MSG.ML_DETECT, MSG.ML_OCR, MSG.ML_INPAINT, MSG.ML_TRANSLATE, MSG.ML_RESET].filter(Boolean));
let mlBridgeQueue = Promise.resolve();
const mlBridgeQueueEntries = []; // {runId, timeoutMs, until} — until is
// the call's enqueue-time promise, on the monotonic clock (see mlMonotonicNow).
async function withMlBridgeSlot(msg, fn) {
  const timeoutMs = mlTimeoutFor(msg);
  // 2.4.37 H2-LOW: per-call deadline — this call's enqueue-time
  // promise: now + 2x its own timeout + 2x every call ahead of it in
  // the queue. noteMlWaitDispatched consults the still-queued
  // entries' stored promises when it re-bases the run deadline at
  // dispatch, so a finished call's time drops out of the bound.
  let until = mlMonotonicNow() + 2 * timeoutMs;
  for (const e of mlBridgeQueueEntries) until += 2 * e.timeoutMs;
  const entry = { runId: msg.runId || null, timeoutMs, until };
  let release;
  const gate = new Promise(r => { release = r; });
  const prev = mlBridgeQueue;
  mlBridgeQueue = prev.then(() => gate);
  mlBridgeQueueEntries.push(entry);
  await prev;
  try {
    return await fn(entry);
  } finally {
    const i = mlBridgeQueueEntries.indexOf(entry);
    if (i >= 0) mlBridgeQueueEntries.splice(i, 1);
    release();
  }
}

// Call one ML_* handler. Mirrors the old callOffscreen contract: resolves
// with the handler's payload, throws a human message on failure.
export async function callMl(msg, opts = {}) {
  // T1-9: queued compute waits for the bridge slot BEFORE the timer and
  // the alarm are armed (see callMlDispatch) — queue time must not
  // consume the op's timeout.
  if (ML_BRIDGE_QUEUE_TYPES.has(msg.type)) {
    // T1-12: the bounded-wait clock starts at enqueue (queue time is
    // part of the wait) and is re-based at dispatch (see
    // noteMlWaitDispatched inside the slot callback).
    noteMlWaitStart(msg);
    try {
      return await withMlBridgeSlot(msg, (entry) => {
        noteMlWaitDispatched(msg, entry);
        return callMlDispatch(msg, opts);
      });
    } finally {
      noteMlWaitEnd(msg);
    }
  }
  return callMlDispatch(msg, opts);
}

// ---------------------------------------------------------------- Bounded in-process ML waits (2.4.35, T1-12)
// When the Firefox worker is unavailable, callMlInner runs WASM
// in-process on the background page's own thread — the same thread that
// owns withLivenessBeat's setInterval. The 60s tick cannot fire while
// the op runs, so lastProgressAt goes stale and the 5-minute killer
// (isRunStale) could declare the run wedged while ML was progressing.
// The fix is not a better beat — no timer on that thread can fire while
// WASM blocks it — but an exemption: a run inside a BOUNDED ML wait is
// not stale. Each callMlChecked wait is bounded (one call + one retry,
// each capped by its per-op timeout), and a queued call's wait is
// bounded by the calls ahead of it in the bridge queue (T1-9), so the
// deadline below is exact, not a guess: queue-ahead sum at enqueue,
// execution bound at dispatch (plus the promises of calls still
// queued for this run — see noteMlWaitDispatched), cleared at settle. A genuinely
// wedged run passes its deadline and becomes stale-eligible again, so
// the guard still catches real wedges — just never a live wait.
const mlWaitDeadlines = new Map(); // runId -> deadline ms (monotonic, see mlMonotonicNow)
const mlWaitActive = new Map(); // runId -> count of entered, unsettled queued-compute callMl calls
function mlWaitTimeoutFor(msg) {
  return mlTimeoutFor(msg);
}
function noteMlWaitStart(msg) {
  if (!msg.runId || !ML_BRIDGE_QUEUE_TYPES.has(msg.type)) return;
  // Bound: this call's own call+retry (2x timeout) plus the call+retry
  // of every call already waiting for or holding the bridge slot ahead
  // of it. Over-counts when a call ahead succeeds on its first attempt
  // (its retry never happens) — safe direction: a live run stays
  // exempt a little longer.
  let bound = 2 * mlWaitTimeoutFor(msg);
  for (const e of mlBridgeQueueEntries) bound += 2 * e.timeoutMs;
  const until = mlMonotonicNow() + bound;
  mlWaitDeadlines.set(msg.runId, Math.max(mlWaitDeadlines.get(msg.runId) || 0, until));
  mlWaitActive.set(msg.runId, (mlWaitActive.get(msg.runId) || 0) + 1);
}
function noteMlWaitDispatched(msg, entry) {
  if (!msg.runId || !ML_BRIDGE_QUEUE_TYPES.has(msg.type)) return;
  // Queue time is behind it now: re-base the deadline at dispatch.
  // The bound is this call's execution (now + 2x its timeout: one
  // call + one retry) plus the enqueue-time promises of the calls
  // still queued for this run — each still-queued call was promised
  // its own 2x timeout plus 2x every call ahead of it at enqueue,
  // and that promise is never shorter than its true remaining wait
  // (the ahead calls' time is already spent or still ahead of it).
  // Calls ahead of this one have finished, so their time drops out:
  // the old max() kept the whole enqueue-time promise including 2x
  // timeout of calls ahead that have already finished — a 30s DETECT
  // enqueued behind 120s OCR + 120s INPAINT that both finish fast
  // kept a ~540s deadline though its true bound is ~60s, delaying
  // isRunStale for a genuinely wedged run by up to ~4 min past its
  // true bound (2.4.37 H2-LOW). The 2.4.36 H2 case is still covered:
  // a 120s OCR queued behind a 30s DETECT keeps its stored until
  // (now+300s at its enqueue), so dispatching the DETECT does not
  // shrink the deadline below the OCR's promise. No outer max with
  // the stored deadline: that stored value is the max over enqueue
  // promises including calls that have since settled, which is
  // exactly the stale slack being removed. All values here are
  // monotonic (mlMonotonicNow, 2.4.38 L2), so a wall-clock jump can
  // neither shrink the deadline nor pass it early.
  let d = mlMonotonicNow() + 2 * mlWaitTimeoutFor(msg);
  for (const e of mlBridgeQueueEntries) {
    if (e !== entry && e.runId === msg.runId && e.until) d = Math.max(d, e.until);
  }
  mlWaitDeadlines.set(msg.runId, d);
}
function noteMlWaitEnd(msg) {
  if (!msg.runId || !ML_BRIDGE_QUEUE_TYPES.has(msg.type)) return;
  const n = (mlWaitActive.get(msg.runId) || 0) - 1;
  if (n > 0) mlWaitActive.set(msg.runId, n);
  else {
    mlWaitActive.delete(msg.runId);
    mlWaitDeadlines.delete(msg.runId);
  }
}
// True while this run is inside a bounded ML wait that may block the
// background page's own thread (Firefox in-process fallback). On Chrome
// the page thread stays free while the offscreen document computes, so
// the beat ticks and no exemption is needed — always false there.
export function isMlWaitLive(runId) {
  if (!runId || !directHandlers()) return false;
  const d = mlWaitDeadlines.get(runId);
  if (!d) return false;
  if (mlMonotonicNow() >= d) {
    // Only clear the record once no wait for this run is still active:
    // while one is, the wait owns the deadline, and only the wait's
    // end (noteMlWaitEnd) may drop it (2.4.36, H2).
    if (!(mlWaitActive.get(runId) > 0)) mlWaitDeadlines.delete(runId);
    return false;
  }
  return true;
}

async function callMlDispatch(msg, opts = {}) {
  const timeoutMs = mlTimeoutFor(msg, isLowMemoryDevice() ? mlDownloadsInFlight : 0);
  const attempt = nextAttempt(msg);
  // Unique per dispatch: attempt numbers reset after a success, so a
  // timeout-cancel keyed by attempt alone would poison the NEXT crop
  // (attempt 1 again). The token names exactly this dispatch.
  const attemptToken = ++mlCallSeq;
  const effMsg = { ...msg, attemptToken, ...(attempt > 1 ? { attempt } : {}) };
  // Alarm backup, wherever chrome.alarms exists — both manifests now
  // declare the "alarms" permission (manifest.json and
  // manifest.firefox.json), so this also serves Firefox (a 6-minute
  // inpaint freeze proved the background page can die or stall with
  // its timers). The onAlarm listener below calls the pipeline
  // recovery hook when one is registered.
  // The setTimeout below dies with the service worker, so a worker killed
  // mid-call (idle ~30s, or the 5-minute per-event cap) would otherwise
  // hang forever with no error. The alarm survives the worker's death and
  // wakes a fresh worker, which recovers from the storage entry (see the
  // onAlarm listener below). Alarms clamp to a 1-minute minimum, so for
  // 30s timeouts the backup fires later than the timer — late is fine,
  // never is not. Cancel calls need none (they are fast, and a dead worker
  // means the run is dead anyway).
  // 2.2.12: a sequence counter suffixes the alarm name — two callMls for
  // the same run+type in the same millisecond used to share an alarm name
  // (and storage key), so the second overwrote the first's entry.
  // Ready-wait excluded from the op timeout: warm/ensure the host BEFORE
  // arming timer+alarm, so a slow worker/doc start (Orion cold start)
  // never eats the compute budget. Best-effort: failure falls through to
  // callMlInner, which reports it properly.
  if (ML_BRIDGE_QUEUE_TYPES.has(msg.type)) {
    try {
      if (directHandlers()) await ensureMlWorker().catch(() => {});
      else await ensureMlHost(msg.runId).catch(() => {});
    } catch {}
  }
  const alarmName = (typeof chrome !== 'undefined' && chrome.alarms && msg.runId && msg.type !== MSG.ML_CANCEL)
    ? `ct-ml:${msg.runId}:${msg.type}:${Date.now()}:${++mlAlarmSeq}`
    : null;
  const storageKey = alarmName ? `ct-ml-pending:${alarmName}` : null;
  if (alarmName) {
    const deadline = Date.now() + Math.max(timeoutMs, 60000) + 60000; // +60s grace: alarm is a death backstop, never races a live call
    try {
      // Alarm first, entry second (and the reverse on settle below):
      // death between the two steps then leaves an alarm with no
      // entry, which the onAlarm listener no-ops — never an entry
      // whose alarm fires recovery for a call that already settled.
      // The alarm cannot fire before its deadline (>= 60s out), so
      // the entry is in place long before it could be read.
      await chrome.alarms.create(alarmName, { when: deadline });
      await chrome.storage.local.set({ [storageKey]: {
        runId: msg.runId, tabId: opts.tabId != null ? opts.tabId : null,
        type: msg.type, timeoutMs, deadline,
      } });
    } catch (e) { mlWorkerDiag('ML alarm backup could not be armed for ' + msg.type + ': ' + String((e && e.message) || e).slice(0, 100)); }
  }
  let timer = null;
  // Wait — callMlInner's reply (worker postMessage / doc sendMessage). A plain
  // setTimeout, not an AbortSignal: the WASM run itself cannot be cancelled
  // mid-inference, so the timer only abandons the wait; cancelMlRun then
  // restarts the host so the orphaned op cannot complete late into a dead run.
  const timeoutP = new Promise((_, reject) => {
    timer = setTimeout(async () => {
      // Stop the runaway op first: without this it keeps running past the
      // race and could complete late (stale pixelPut, double resource use).
      // DIAGNOSTIC (temporary): proves whether the timeout ever fired —
      // a silent stall with no timeout line means the timeout died too.
      console.error('[ct-diag] ML timeout fired type ' + msg.type + ' run ' + msg.runId + ' after ' + (timeoutMs / 1000) + 's');
      // cancelMlRun resolves at the restart claim/defer decision
      // (persisted-download check included), so mlHostReset below
      // matches whether the doc is actually being reset.
      const hostReset = await cancelMlRun(msg.runId, mlCallIdByMsg.get(effMsg), attemptToken).catch(() => false);
      const group = ML_GROUP_FOR_TYPE[msg.type] || 'ML';
      const err = new Error(`ML host timed out during ${group} after ${timeoutMs / 1000}s — the ML thread will be restarted automatically. Try again.`);
      err.mlTimeout = true;
      err.mlType = msg.type;
      err.mlHostReset = !!hostReset;
      reject(err);
    }, timeoutMs);
  });
  // T1-11: mark this call in-flight BEFORE the race starts, so a
  // timeout in another run sees it as a live caller (and so this run's
  // own timeout sees itself as still counted — "other" excludes self).
  trackMlStart(msg.runId);
  // 2.4.36 M3: downloads carry no runId, so trackMlStart above never
  // sees them — count them separately so a restart never closes the
  // doc mid-download (restartMlHost defers while this is non-zero).
  if (msg.type === MSG.ML_DOWNLOAD) mlDownloadsInFlight++;
  let settledOk = false; // stage-boundary recycle below is success-only
  try {
    const res = await Promise.race([callMlInner(effMsg), timeoutP]);
    settledOk = true;
    // Settled successfully: no retry of this op follows, so its
    // attempt entry has done its job — drop it. Entries used to live
    // until the 512 bound evicted them, so eviction (and the attempt
    // reset it can cause) was routine in long sessions, and distinct
    // later calls of the same run/type accumulated #a2/#a3 output
    // keys. A failed/timed-out call keeps its entry: the retry must
    // still get the next attempt number. The equality guard keeps a
    // concurrent same-key call's newer entry from being dropped.
    if (mlAttempts.get(mlAttemptKey(msg)) === attempt) mlAttempts.delete(mlAttemptKey(msg));
    return res;
  } catch (e) {
    // Out-of-memory poisons the host's memory pool: restart it so the
    // next run starts clean (timeouts restart via cancelMlRun above).
    // MB-7: only kill the shared worker and fail ALL pending calls when
    // the OOM demonstrably came from the worker path (mlWorkerOom, set
    // by routeMlMessage). An OOM in the in-process fallback / Chrome doc
    // must not terminate a worker serving other runs: fail only this
    // run's pending calls, and let restartMlHost handle the doc side
    // (no-op on Firefox).
    if (OOM_RE.test(String((e && e.message) || e))) {
      if (e && e.mlWorkerOom) {
        if (mlWorker) {
          killMlWorker();
          e.mlFreed = true; // heap actually released: one retry is safe
          e.mlHostReset = true;
          failMlPending(() => new Error('ML worker stopped'));
        }
      } else {
        failMlPendingForRun(msg.runId, () => e);
      }
      // T1-11: same guard as the timeout path — do not restart the doc
      // out from under another run's in-flight call. mlFreed keys off
      // the restart's claim/defer decision: doc restart frees the
      // heap only when it actually claims; while a GPU job, another
      // run, or a download (in-memory or a fresh persisted mark from
      // before a SW restart) defers it, reporting freed would retry
      // into the same unfreed heap.
      const restartClaimed = await new Promise((resolve) => requestMlHostRestart(msg.runId, resolve));
      if (restartClaimed && !directHandlers() && !(e && e.mlWorkerOom)) e.mlFreed = true;
    }
    throw e;
  } finally {
    clearTimeout(timer);
    if (alarmName) {
      // Entry first, alarm second (mirror of creation above): death
      // between the two leaves an alarm with no entry (no-op on
      // fire), not a live alarm + entry pair that would run
      // recovery for this already-settled call.
      try { await chrome.storage.local.remove(storageKey); } catch (e) { mlWorkerDiag('ML alarm entry clear failed: ' + String((e && e.message) || e).slice(0, 80)); }
      try { await chrome.alarms.clear(alarmName); } catch (e) { mlWorkerDiag('ML alarm clear failed: ' + String((e && e.message) || e).slice(0, 80)); }
    }
    // Host recycle at explicit stage boundaries only (caller sets
    // recycleAfter on the last OCR crop / detect / inpaint), and only
    // after a SUCCESSFUL stage: a failed/timed-out call already has
    // its own host-reset/retry path, and recycling there could close
    // the fresh host its retry is about to use. Recycling after every
    // low-memory ML_OCR reloaded the model per crop.
    // Firefox: kill the ML worker. Chrome/Orion: close the offscreen
    // document — that is the actual iOS host, and worker-kill-only
    // left its heap (the Orion killer) resident across every stage.
    // The next queued ML call re-ensures the doc (callMlDispatch
    // preflight) and reloads only the next stage's one model.
    // Never while a download (incl. persisted, from a previous SW
    // life), a restart/creation, or another run is in flight; guards
    // are re-checked after the download await, and the doc close
    // rides restartingPromise so a concurrent ensure/download waits
    // for the close instead of creating a doc the close then kills.
    // Chrome GPU inpaint is guarded too: it bypasses callMl (no
    // mlInFlightByRun entry), but its worker lives inside the
    // offscreen doc, so closing the doc under another run's GPU job
    // would kill that job. activeChromeGpuJobs registers before the
    // job's ensureHost, so a job starting after this check waits on
    // restartingPromise in ensure and only sends to the fresh doc.
    try {
      if (settledOk && msg.recycleAfter && isLowMemoryDevice() &&
          !otherRunsMlInFlight(msg.runId) && !restartingPromise && !creatingPromise &&
          activeChromeGpuJobs.size === 0 &&
          !(await mlDownloadInFlight()) &&
          !otherRunsMlInFlight(msg.runId) && !restartingPromise && !creatingPromise &&
          activeChromeGpuJobs.size === 0 &&
          mlDownloadsInFlight === 0) {
        if (mlWorker) {
          if (mlPending.size === 0) {
            killMlWorker();
            mlWorkerDiag('ML worker recycled after ' + msg.type + ' (low-memory stage boundary)');
          }
        } else if (!directHandlers() && typeof chrome !== 'undefined' &&
            chrome.offscreen && typeof chrome.offscreen.closeDocument === 'function') {
          // Identity-guarded finally: never null a newer
          // restartingPromise claim (restartMlHost) that replaced
          // this recycle while it closed.
          let p;
          p = (async () => {
            await closeMlDocumentBounded();
            mlWorkerDiag('ML host document recycled after ' + msg.type + ' (low-memory stage boundary)');
          })().finally(() => { if (restartingPromise === p) restartingPromise = null; });
          restartingPromise = p;
          await restartingPromise;
        }
      }
    } catch {}
    // T1-11: un-track last, so a restart deferred by this run's timeout
    // (or another run's) fires only once this call has fully settled.
    trackMlEnd(msg.runId);
    // 2.4.36 M3: a settling download may be the last thing holding a
    // deferred restart — fire it now if nothing else is in flight.
    if (msg.type === MSG.ML_DOWNLOAD) {
      if (mlDownloadsInFlight > 0) mlDownloadsInFlight--;
      maybeFireDeferredRestart();
    }
  }
}

// Alarm backup recovery (Chrome): fires when the worker was killed mid-ML-call
// and its setTimeout died with it. This runs in a FRESH worker (in-memory run
// state is gone), so the storage entry is the only source of truth: if the
// call already settled, its entry was removed and this is a no-op. Otherwise
// the tab's pill gets the same timeout error the timer would have produced,
// and the ML host is restarted (close + recreate works even when the old doc
// is blocked on WASM) so the next run starts clean.
if (typeof chrome !== 'undefined' && chrome.alarms && chrome.alarms.onAlarm) {
  chrome.alarms.onAlarm.addListener(async (alarm) => {
    if (!alarm || !alarm.name || !alarm.name.startsWith('ct-ml:')) return;
    const key = `ct-ml-pending:${alarm.name}`;
    let entry = null;
    try { entry = (await chrome.storage.local.get(key))[key] || null; } catch {}
    if (!entry) return;
    // Grace: an alarm that fired before its deadline (clamped/early) must
    // not fail a call that may still be live — re-arm for the remainder.
    if (entry.deadline && Date.now() < entry.deadline - 5000) {
      try { await chrome.alarms.create(alarm.name, { when: entry.deadline }); } catch (e) { mlWorkerDiag('ML alarm re-arm failed: ' + String((e && e.message) || e).slice(0, 80)); }
      return;
    }
    try { await chrome.storage.local.remove(key); } catch {}
    const group = ML_GROUP_FOR_TYPE[entry.type] || 'ML';
    const msg = `ML host timed out during ${group} after ${entry.timeoutMs / 1000}s — the ML thread will be restarted automatically. Try again.`;
    // FIX1: pipeline-owned recovery first. When set, the pipeline fails
    // the run cleanly (pill + panel log + run-record cleanup) and the
    // legacy pill/restart below is skipped.
    if (mlAlarmRecoveryHook) {
      try { await mlAlarmRecoveryHook(entry, msg); } catch {}
      return;
    }
    if (entry.tabId != null) {
      try {
        await chrome.tabs.sendMessage(entry.tabId, { type: MSG.RUN_PROGRESS, runId: entry.runId, stage: 'error', error: msg, direct: true });
      } catch { /* tab closed — nothing to tell */ }
    }
    try { await restartMlHost(entry.runId); } catch {}
  });
}

// ML compute types that run on the Firefox worker (never in-process):
// detect, OCR, inpaint, model ensure, cancel, reset. Ping/download stay
// on the direct/messaging path — they are fast management calls, not
// WASM compute, and ping must work even when the worker is down.
// 2.4.36 M1: ML_RESET is worker compute too. It used to run on the
// in-process fallback handlers, which drop the background page's
// sessions — not the worker's, where compute actually runs — and it
// never reached the worker at all, so the worker's queue gate (which
// also lacked it) never saw it. It goes to the worker only when one is
// already up (see callMlInner): a reset with no worker has no worker
// sessions to drop, and must not boot one just to reset.
const ML_WORKER_TYPES = new Set([
  // 2.4.37 M1-LOW-2: derived, not hand-maintained. The worker-routed
  // set is the bridge-queued compute set (ML_BRIDGE_QUEUE_TYPES above
  // — the bridge's mirror of offscreen.js ML_COMPUTE_TYPES, same six
  // types) minus reserved ML_TRANSLATE (no sender/handler yet: routing
  // it to the worker would fail there instead of falling back to the
  // in-process handlers), plus the two worker-only management types:
  // ML_CANCEL (must reach the worker to stop its op, but bypasses the
  // compute queues) and ML_DIAG (must describe the worker realm, but
  // is not compute). A new compute type added to the bridge queue set
  // is therefore routed to the worker automatically instead of
  // drifting. The derived set is exactly the old literal
  // {DETECT, OCR, INPAINT, ENSURE, CANCEL, DIAG, RESET} — no behaviour
  // change (verified by t236-m1-test below).
  ...[...ML_BRIDGE_QUEUE_TYPES].filter((t) => t !== MSG.ML_TRANSLATE),
  ...[MSG.ML_CANCEL, MSG.ML_DIAG].filter(Boolean),
]);
// MEASURE1: ML_DIAG must ride with the compute types. Without it, the
// Firefox direct path would answer from the background page's in-process
// handlers, and the line would describe the background page's realm —
// not the worker realm that actually runs WASM. (Worker failure still
// falls back to in-process handlers below; the context field in the
// reply then says 'document', so a fallback answer is recognisable.)

async function callMlInner(msg) {
  const direct = directHandlers();
  // 2.4.36 M1: ML_RESET goes to the worker only when one is already
  // up — it must drop the worker's sessions, in queue order behind
  // in-flight compute. With no worker running there are no worker
  // sessions to drop, so it falls through to the in-process handlers
  // below (the old path) instead of booting a worker just to reset.
  const useWorker = ML_WORKER_TYPES.has(msg.type)
    && (msg.type !== MSG.ML_RESET || mlWorker);
  if (direct && useWorker) {
    // Firefox ML goes to the worker (see above). Worker failure
    // (startup, crash, OOM reply) falls back to the in-process handlers
    // — except termination, which only happens on timeout/cancel, where
    // falling back would defeat the timeout. The in-process fallback is
    // emergency-only (worker mechanism broken): it can block the main
    // thread, so it is never used for a timed-out or cancelled call.
    try {
      const res = await runMlViaWorker(msg);
      // 2.2.12: the worker DID respond — it replied ok:false. Say so, and
      // include its error when present, instead of "did not respond".
      if (!res) throw new Error('ML worker did not respond');
      if (res.ok === false) throw new Error('ML worker failed: ' + String((res && (res.error || res.message)) || 'unknown error').slice(0, 120));
      return res;
    } catch (e) {
      if (e && e.mlWorkerFallback && isLowMemoryDevice() && ML_WORKER_TYPES.has(msg.type)) {
        // Low-memory: NEVER compute in-process — the background page heap
        // plus a model session is exactly what gets the process killed,
        // and its timer cannot fire while WASM blocks it. Retryable fail:
        // the caller retries once on a fresh worker.
        mlWorkerDiag('ML worker unavailable on low-memory device — refusing in-process compute for ' + msg.type + ', failing retryable');
        throw Object.assign(new Error('ML worker unavailable on this low-memory device — the ML worker will be restarted automatically. Try again.'),
          { mlTimeout: true, mlHostReset: true, mlType: msg.type });
      }
      if (e && e.mlWorkerFallback) {
        // Fall through to in-process handlers below.
      } else if (e && e.mlTimeout) {
        // T1-20: the escalation kill fails pending calls with an
        // mlTimeout error so the run retries once on a fresh worker.
        // mlHostError below would rewrite it into a plain 'ML host
        // error' and drop mlTimeout, so the retry would never happen
        // and the run would fail outright — rethrow unchanged. The
        // message is already user-facing.
        throw e;
      } else {
        // MB-4/MB-7: preserve the worker-OOM provenance through the
        // mlHostError rewrite, so callMl can tell a worker OOM (kill the
        // shared worker) from an in-process OOM (fail this run only).
        const err = mlHostError(msg.type, e);
        if (e && e.mlWorkerOom) err.mlWorkerOom = true;
        throw err;
      }
    }
  }
  if (direct) {
    const fn = direct[msg.type];
    if (!fn) throw new Error('ML host has no handler for ' + msg.type);
    let res;
    try {
      res = await fn(msg);
    } catch (e) {
      throw mlHostError(msg.type, e);
    }
    if (!res) throw new Error('ML host did not respond');
    if (res.ok === false) throw mlHostError(msg.type, res.error);
    return res;
  }
  // T1-10: pass this call's runId so the ensure poll can tell a blocked
  // ping caused by another run's in-flight op (never kill the doc) from
  // a wedged doc (kill after 2 consecutive blocked probes).
  await ensureMlHost(msg.runId);
  let res;
  try {
    res = await chrome.runtime.sendMessage(msg);
  } catch (e) {
    // Host gone between ensure and dispatch (e.g. a concurrent
    // restart closed the doc this call just verified): retryable,
    // like a timeout — callMlChecked's one retry re-ensures and
    // recreates the doc instead of failing the run for a host that
    // is already being replaced. Bounded by that single retry.
    throw Object.assign(new Error('ML host unreachable: ' + String(e).slice(0, 120)),
      { mlTimeout: true, mlHostReset: true, mlType: msg.type }); // host gone: retry re-ensures
  }
  if (!res) {
    throw Object.assign(new Error('ML host did not respond'),
      { mlTimeout: true, mlHostReset: true, mlType: msg.type });
  }
  if (res.ok === false) throw mlHostError(msg.type, res.error);
  return res;
}

// ---------------------------------------------------------------- Firefox GPU inpaint (GPU1, LaMa only)
// The missing piece from 1.3.6 was a hang watchdog: a GPU stall throws
// nothing, so error-only fallback can never catch it. This section is
// that watchdog, plus the separate GPU worker it watches.
//
// Why a separate worker, not the shared worker: a WebGPU session still
// runs inside a WASM instance and shares its realm's heap (1.3.4
// finding). Running GPU LaMa in the shared worker would mix GPU
// buffers with WASM sessions in one heap. The GPU worker
// (ml-gpu-worker.js) is a fresh realm whose only GPU model is LaMa
// (detector hardcodes WASM, Baberu is never in WEBGPU_KINDS). Detector
// and Baberu never touch this worker: they keep going through callMl
// and the shared worker, exactly as today.
//
// Why the retry lives in the service worker, not in the GPU worker:
// offscreen.js deliberately does NOT retry a GPU run failure inside
// the GPU worker realm (see its GPU1 early throw). The background
// terminates the GPU worker first (reclaiming GPU buffers, and
// preventing any late GPU write from clobbering the retry), then
// retries once on the shared WASM worker, which was preloaded at run
// start and is therefore faster than loading WASM in the GPU worker.
// Total WASM retries for a GPU run failure is one. The service worker
// also marks the run downgraded, so GPU is never retried again in
// that run. Across runs GPU is retried fresh (per-run stick only, per
// spec); if hangs prove deterministic, a session stick is a one-line
// follow-up, not assumed here.
//
// Watchdog window, two-phase (1.4.0 m3): 30 s with no progress AND no
// reply from send (the load window — a fresh GPU worker pays full model
// load with no progress until the first patch completes), then 30 s of
// inactivity after the first progress event. Justification: a GPU tile
// should complete in seconds (Chrome GPU inpaint is 24s total for 11
// tiles, about 2s per tile; even a huge 512 tile on GPU is well under
// 30s), so 30s with no tile completing and no reply after progress
// started is hang evidence, not slowness. No total cap is imposed: a
// slow-but-progressing GPU run (progress arriving regularly) is allowed
// to exceed 30s total, because killing it would be a false positive,
// and the WASM retry still has its own 120s callMl timeout. A false
// positive costs time (load window + WASM retry), never correctness:
// the run still completes on WASM. The watchdog is inactivity-only, so
// it catches the 1.3.6
// pattern (progress stops at 71%, then silence) as well as a
// no-progress-from-start hang.
//
// Alarm note: GPU calls bypass callMl, so they
// create no ct-ml alarm entries. The watchdog covers the
// background-alive case; FIX1 orphan recovery covers the
// background-dead case. Firefox only reaches this section: the
// service worker only calls it on the Firefox directHandlers path.
// Chrome GPU has its own section below (runChromeGpuInpaint): same
// watchdog and downgrade, forwarded through the offscreen document,
// which is the only context that can spawn the GPU worker there.
//
// Slot code below follows the ready, routing, and termination shape.
export const GPU_WATCHDOG_INACTIVITY_MS = 30 * 1000;
// 1.4.0 (m3): first-progress window. A fresh GPU worker pays full model
// load (206 MB IDB read + session creation) with no progress until the
// first patch completes, so arming the inactivity window at send
// could kill a progressing-but-silent cold run. Both windows are 30 s
// (James, 2026-11-09: the WASM safety net should kick in faster — the
// 120 s load window cost a whole run 2 minutes on a hung GPU): a cold
// load is ~6 s, so 30 s is 5x margin, and the slowest single GPU patch
// is ~1 s, so 30 s of silence after progress is a hang, not slowness.
// A load hang is still caught, at 30 s, not never — and once progress
// arrives, the window stays at the 30 s inactivity window.
// loadWindowMs is an opts override so the Node harness can use short
// windows; production always uses 30 s.
export const GPU_LOAD_WINDOW_MS = 30 * 1000;
// Wait — the GPU worker's 'ml-ready' message (createGpuSlot, below).
// This is the PER-CALL wait only: a slow worker is not killed at 5 s —
// the call waits longer (see runGpuInpaint), mirroring the ML worker
// shape. The worker is killed only by the hang guard below, 30 s with
// no ready at all (cf. ML_WORKER_HUNG_MS): a cold GPU import is ~6 s,
// so 30 s is a hang, not slowness. (The old 5 s value cited no
// measurement in the code — it was the bug: a cold import > 5 s meant
// GPU was never used for that run.)
const GPU_READY_TIMEOUT_MS = 5 * 1000;
const GPU_WORKER_HUNG_MS = 30 * 1000;

function gpuHangError(watchdogMs) {
  const err = new Error(`GPU inpaint hang: no progress or reply for ${watchdogMs / 1000}s — the GPU worker was terminated automatically. Downgrading to WASM for this run.`);
  err.gpuHang = true;
  err.mlType = MSG.ML_INPAINT;
  return err;
}
function gpuCancelledError() {
  return Object.assign(new Error('cancelled'), { cancelled: true });
}
// GPU unavailable (worker never started / job never ran), not a GPU
// run failure: the SW falls back to WASM WITHOUT marking GPU dead
// for the version. Shared by the Firefox slot below and the Chrome
// doc path further down.
function gpuSkippedError(message) {
  return Object.assign(new Error(message), { gpuSkipped: true });
}

const activeGpuJobs = new Map();
// Cross-run serialization (Firefox GPU): one GPU worker/session at a
// time across ALL runs, like Chrome's shared worker queue. Without
// it, pre-translate + a manual send each spawned their own worker
// and ~206MB LaMa WebGPU session concurrently — memory pressure /
// OOM on a phone, and a failure in either marked GPU dead for the
// version. ffGpuRunIds holds queued + running runIds (MB-11 check);
// ffGpuWaiters lets cancel reach a job still waiting its turn.
let ffGpuTail = Promise.resolve();
const ffGpuRunIds = new Set();
const ffGpuWaiters = new Map(); // runId -> wake()
export function cancelGpuInpaint(runId) {
  const job = activeGpuJobs.get(runId);
  if (job) {
    try { job.close(gpuCancelledError()); } catch {}
    return;
  }
  const wake = ffGpuWaiters.get(runId);
  if (wake) wake();
}

function createGpuSlot(createWorker) {
  let worker;
  try {
    worker = createWorker();
  } catch (e) {
    // Synchronous new Worker() throw: start failure, not a GPU run
    // failure — gpuSkipped so the SW falls back to WASM without
    // marking GPU dead (Chrome parity: creation failure is
    // GPU_SKIPPED in offscreen.js getChromeGpuWorker).
    throw gpuSkippedError('GPU_SKIPPED: GPU worker creation failed: ' + String((e && e.message) || e) + ', using WASM path');
  }
  const slot = { worker, pending: new Map(), seq: 0, dead: false, terminated: false, onProgress: null, readyPromise: null, _rejectReady: null, readyError: null };
  // 1.4.0 (m10): no-op-catch guard — a
  // terminateGpuSlot before the readyPromise is awaited must never
  // surface as an unhandled rejection. (The catch branch is added
  // after the promise is assigned, below.)
  slot.readyPromise = new Promise((resolve, reject) => {
    slot._rejectReady = reject;
    // MB-8: the hang guard, not a per-call timeout. The ready promise
    // rejects ONLY on a real worker error or on this 30 s guard — never
    // at 5 s. The 5 s per-call wait lives in runGpuInpaint's race, so a
    // slow worker keeps starting past 5 s and the call still uses it
    // once ready (mirroring ensureMlWorker). On fire the worker is
    // terminated so a late ready cannot revive it.
    const to = setTimeout(() => {
      slot.dead = true;
      try { worker.terminate(); } catch {}
      // Start failure, not a GPU run failure: gpuSkipped so the SW
      // falls back to WASM without marking GPU dead (Chrome parity:
      // creation/ready/import failures are GPU_SKIPPED there).
      slot.readyError = gpuSkippedError('GPU_SKIPPED: GPU worker did not become ready, using WASM path');
      reject(slot.readyError);
    }, GPU_WORKER_HUNG_MS);
    worker.onmessage = (e) => {
      const d = e && e.data;
      if (!d) return;
      if (d.type === 'ml-import-failed') {
        // Handler import failed: this worker will never become ready.
        // Reject now instead of waiting out the 30s hang guard.
        clearTimeout(to);
        slot.dead = true;
        try { worker.terminate(); } catch {}
        slot.readyError = gpuSkippedError('GPU_SKIPPED: GPU worker import failed: ' + String(d.error || 'unknown').slice(0, 120) + ', using WASM path');
        reject(slot.readyError);
        return;
      }
      if (d.type === 'ml-ready') {
        clearTimeout(to);
        worker.onmessage = (ev) => routeGpuSlotMessage(slot, ev);
        worker.onerror = (ev) => {
          slot.dead = true;
          rejectGpuSlotPending(slot, new Error('GPU worker failed: ' + String((ev && ev.message) || ev || '')));
        };
        resolve();
      }
    };
    worker.onerror = (ev) => {
      clearTimeout(to);
      slot.dead = true;
      slot.readyError = gpuSkippedError('GPU_SKIPPED: GPU worker failed to start: ' + String((ev && ev.message) || ev || '') + ', using WASM path');
      reject(slot.readyError);
    };
  });
  slot.readyPromise.catch(() => {}); // 1.4.0 (m10): never an unhandled rejection (see comment above).
  return slot;
}

function rejectGpuSlotPending(slot, err) {
  const pend = [...slot.pending.values()];
  slot.pending.clear();
  for (const p of pend) {
    try { p.reject(err); } catch {}
  }
}

function routeGpuSlotMessage(slot, e) {
  const d = e && e.data;
  if (!d) return;
  if (d.type === 'inpaint-progress') {
    try { slot.onProgress?.(d.frac); } catch {}
    return;
  }
  // Started signal (job left the worker queue). Firefox GPU jobs get
  // a dedicated worker, so the watchdog already arms at send; this
  // only needs to not fall through to callId routing, where the
  // missing ok flag would read as a failure reply.
  if (d.type === 'inpaint-started') return;
  if (d.callId == null) return;
  const p = slot.pending.get(d.callId);
  if (!p) return;
  slot.pending.delete(d.callId);
  if (d.ok) p.resolve(d.res);
  else p.reject(new Error(d.error || 'GPU worker failed'));
}

function terminateGpuSlot(slot, err) {
  if (slot.terminated) return;
  slot.terminated = true;
  slot.dead = true;
  if (!slot.readyError) slot.readyError = err || new Error('GPU worker terminated');
  try { slot._rejectReady?.(slot.readyError); } catch {}
  rejectGpuSlotPending(slot, err || new Error('GPU worker terminated'));
  slot.onProgress = null;
  try { slot.worker.terminate(); } catch {}
}

// NOTE (wait audit): the opts line below still says watchdogInactivityMs=60000,
// but the real default is GPU_WATCHDOG_INACTIVITY_MS (30s) — the 60s figure is
// stale from before 1.4.0 m3 cut the window to 30s.
// Firefox GPU inpaint. opts: {runId, patches, onProgress(frac 0..1),
// diag(line), isCancelled(), createWorker,
// watchdogInactivityMs=60000, readyTimeoutMs=5000}. Returns
// {results, ms, totalTiles} in the same shape as a single ML_INPAINT
// call, so the caller's merge code is unchanged. Throws once on any
// GPU failure (error, hang, creation failure); it never retries
// internally — the service worker downgrades and retries once on WASM.
// Cancel rejects as cancelled and never retries. The GPU worker is
// terminated on every path (success, failure, cancel, hang): results
// are pixel keys in IDB, not worker memory, so terminating after a
// reply loses nothing, and termination is the GPU-buffer reclaim.
async function runGpuInpaintOnce(opts) {
  const {
    runId, patches,
    onProgress = () => {},
    diag = () => {},
    isCancelled = () => false,
    createWorker = () => new Worker(chrome.runtime.getURL('src/background/ml-gpu-worker.js')),
    watchdogInactivityMs = GPU_WATCHDOG_INACTIVITY_MS,
    loadWindowMs = GPU_LOAD_WINDOW_MS,
    readyTimeoutMs = GPU_READY_TIMEOUT_MS,
  } = opts || {};
  if (!patches || !patches.length) return { results: [], ms: 0, totalTiles: 0 };
  if (isCancelled()) throw gpuCancelledError();
  // MB-11 (same-run overlap would overwrite activeGpuJobs[runId],
  // making the first job un-cancellable and misrouting progress) is
  // enforced by the serializing wrapper's ffGpuRunIds check, which
  // covers queued + running and rejects gpuSkipped before queueing.
  const slot = createGpuSlot(createWorker);
  let watchdogTimer = null;
  let watchdogFired = false;
  let seenProgress = false;
  let lastWindowMs = loadWindowMs;
  const clearWatchdog = () => { if (watchdogTimer) { clearTimeout(watchdogTimer); watchdogTimer = null; } };
  const fireWatchdog = () => {
    if (watchdogFired || slot.terminated) return;
    watchdogFired = true;
    try { diag('Inpaint GPU stalled (no progress for ' + (lastWindowMs / 1000) + 's) — stopping it.'); } catch {}
    terminateGpuSlot(slot, gpuHangError(lastWindowMs));
  };
  // 1.4.0 (m3): two-phase arming. No arg means "use the phase window":
  // load window until the first progress event, inactivity window after.
  const armWatchdog = (windowMs) => {
    const w = windowMs != null ? windowMs : (seenProgress ? watchdogInactivityMs : loadWindowMs);
    lastWindowMs = w;
    clearWatchdog();
    if (!slot.terminated && !watchdogFired) watchdogTimer = setTimeout(fireWatchdog, w);
  };
  const noteActivity = () => { if (!slot.terminated && !watchdogFired) { seenProgress = true; armWatchdog(); } };
  const job = { close(err) { clearWatchdog(); terminateGpuSlot(slot, err || gpuCancelledError()); } };
  activeGpuJobs.set(runId, job);
  try {
    // MB-8: the 5 s readyTimeoutMs bounds only this call's first wait.
    // On timeout, if the worker is still starting (not dead), keep
    // waiting for ready — the hang guard in createGpuSlot (30 s) is the
    // bound that rejects the ready promise. A cold GPU import > 5 s is
    // therefore still used instead of downgrading the run to WASM.
    try {
      await Promise.race([
        slot.readyPromise,
        new Promise((_, reject) => setTimeout(() => reject(new Error('GPU worker not ready after ' + readyTimeoutMs + 'ms (worker keeps starting)')), readyTimeoutMs)),
      ]);
    } catch (e) {
      // Prefer the slot's own ready error: the 5s race can settle
      // first with its plain timeout error in the same tick the
      // worker died, and throwing that would lose the gpuSkipped /
      // cancelled / hang flag the real error carries.
      if (slot.dead || slot.terminated) throw slot.readyError || e;
      await slot.readyPromise;
    }
    if (isCancelled()) throw gpuCancelledError();
    slot.onProgress = (frac) => {
      noteActivity();
      try { onProgress(frac); } catch {}
    };
    const res = await new Promise((resolve, reject) => {
      const callId = ++slot.seq;
      slot.pending.set(callId, { resolve, reject });
      // Arm at send: silence from here counts as inactivity. Progress
      // events re-arm (noteActivity); the reply clears (below).
      armWatchdog();
      try {
        slot.worker.postMessage({
          type: MSG.ML_INPAINT, runId, callId,
          patches: patches.map(({ id, key, maskKey, width, height }) => ({ id, key, maskKey, width, height })),
        });
      } catch (e) {
        slot.pending.delete(callId);
        // Job never reached the worker: start failure, not a GPU
        // run failure — gpuSkipped, no dead mark (Chrome twin:
        // offscreen.js ML_GPU_INPAINT postMessage throw).
        reject(gpuSkippedError('GPU_SKIPPED: GPU job could not be sent to the worker: ' + String((e && e.message) || e) + ', using WASM path'));
      }
    });
    clearWatchdog();
    return { results: (res && res.results) || [], ms: (res && res.ms) || 0, totalTiles: (res && res.totalTiles) || 0, loadMs: (res && res.loadMs) || 0, patchStats: (res && res.patchStats) || [], tileMax: (res && res.tileMax) || 0 };
  } finally {
    clearWatchdog();
    if (activeGpuJobs.get(runId) === job) activeGpuJobs.delete(runId);
    try { terminateGpuSlot(slot, null); } catch {}
  }
}

// Serializing wrapper: queue behind any other run's GPU inpaint
// (see ffGpuTail above). The watchdog arms inside runGpuInpaintOnce
// at send, so queueing time is never counted as GPU silence. A
// queued job cancelled via cancelGpuInpaint rejects at once instead
// of waiting out the job ahead; its gate still resolves in order,
// so the queue behind it is unaffected.
export async function runGpuInpaint(opts) {
  const { runId, patches, diag = () => {}, isCancelled = () => false } = opts || {};
  if (!patches || !patches.length) return { results: [], ms: 0, totalTiles: 0 };
  if (isCancelled()) throw gpuCancelledError();
  // MB-11 across queued + running: a second concurrent GPU call for
  // the same run never runs on the GPU — gpuSkipped, no dead mark.
  if (ffGpuRunIds.has(runId)) throw gpuSkippedError('GPU_SKIPPED: GPU inpaint already running for run ' + runId + ', using WASM path');
  ffGpuRunIds.add(runId);
  let releaseGate;
  const gate = new Promise(r => { releaseGate = r; });
  const prev = ffGpuTail;
  ffGpuTail = prev.then(() => gate);
  let cancelledWhileQueued = false;
  try {
    if (ffGpuRunIds.size > 1) {
      try { diag('Inpaint GPU queued behind another run.'); } catch {}
      await Promise.race([
        prev,
        new Promise(r => ffGpuWaiters.set(runId, () => { cancelledWhileQueued = true; r(); })),
      ]);
      ffGpuWaiters.delete(runId);
      if (cancelledWhileQueued || isCancelled()) throw gpuCancelledError();
    } else {
      await prev;
    }
    return await runGpuInpaintOnce(opts);
  } finally {
    ffGpuWaiters.delete(runId);
    ffGpuRunIds.delete(runId);
    releaseGate();
  }
}

// ---------------------------------------------------------------- Chrome GPU inpaint (GPU1-Chrome, LaMa only)
// Same rules as Firefox GPU1, different forwarding: the Chrome service
// worker cannot spawn workers, so the GPU worker is spawned by the
// offscreen document (offscreen.js ML_GPU_INPAINT handler), which the SW
// reaches over the existing runtime message channel (the same channel
// callMl uses: ensureMlHost + chrome.runtime.sendMessage -> the doc's
// onMessage listener). Detector and Baberu never touch this path: they
// keep going through callMl, and the doc's own WEBGPU_KINDS stays empty
// — only the spawned worker realm has ['inpaint'].
//
// Watchdog: background-side (this module, SW thread), two-phase like
// Firefox GPU1 (1.4.0 m3): 30 s load window, then 30 s of no
// progress AND no reply after the first progress event. The load
// window arms when the job STARTS in the shared GPU worker (the
// worker posts inpaint-started at dequeue; the doc forwards it as
// frac 0 progress), not at send — the worker serializes jobs, so
// queueing behind another run is not GPU silence and must not
// false-fire. At send only the queue-wait bound arms (load +
// inactivity of total GPU silence, any job's progress resets it);
// it rescues a queued job whose predecessor hung with its watchdog
// gone (owner cancel / SW restart), failing it GPU_SKIPPED without
// touching the started job. Progress arrives one-way from the doc via
// ML_INPAINT_PROGRESS (offscreen-progress.js, throttled 500ms +
// final 1.0); the SW's progress branch forwards it here via
// notifyChromeGpuProgress, which re-arms the watchdog. No total
// cap: a slow-but-progressing GPU run is not killed.
// On watchdog fire, this module sends ML_GPU_CANCEL to the doc (which
// terminates the GPU worker) and throws a hang error; the service
// worker downgrades once to WASM, exactly like Firefox. On any GPU
// failure except user cancel (error, hang), the SW downgrades once;
// on GPU_SKIPPED (no navigator.gpu in the doc realm, worker creation /
// ready failure), the SW logs "skipped" and falls back to the single
// WASM path. Cancel never falls back: cancelChromeGpuInpaint rejects
// as cancelled and sends ML_CANCEL, which stops the run's GPU loop
// but KEEPS the shared worker alive for the next run (2.0.6 reuse);
// the ML_CANCEL broadcast to the doc does the same thing (belt and
// suspenders, idempotent).
//
// Alarm note: like Firefox GPU calls, Chrome GPU calls bypass
// callMl, so they create no ct-ml alarm entries. The watchdog covers
// the SW-alive case. The SW-dead case is NOT covered by the callMl
// alarm backup for GPU calls (no entry exists to fire); progress
// messages keep the SW alive during progressing runs, and the doc
// keeps the shared GPU worker alive across runs (2.0.6), so a dead SW
// leaves a worker that ends on its own (idle timeout) rather than a
// leak — but the run itself is lost, same as any SW-death without an
// alarm entry. Reported as a known limit, not hidden.
//
// The offscreen doc's runtime listener is document-guarded (see
// offscreen.js): without that guard a Chrome Dedicated Worker exposing
// chrome.runtime.onMessage would also receive the SW's messages and
// run them a second time in the GPU realm.
const chromeGpuProgressHooks = new Map();
// Last started/progress signal from ANY Chrome GPU job. A queued
// job's queue-wait bound (runChromeGpuInpaint) measures total GPU
// silence against this: progress from the job ahead proves the
// queue is alive, however long that job legitimately runs.
let lastChromeGpuActivityAt = 0;
export function notifyChromeGpuProgress(runId, frac) {
  lastChromeGpuActivityAt = Date.now();
  try { chromeGpuProgressHooks.get(runId)?.(frac); } catch {}
}
const activeChromeGpuJobs = new Map();
// Per-call GPU job identity. Queue-expiry rescue cancels ONE job, not
// the run: the run continues on WASM with the same runId and may send
// another GPU job for the next image, so a run-scoped ML_CANCEL would
// poison both (doc cancelledRuns + worker skip set). The jobId rides
// ML_GPU_INPAINT and the jobOnly ML_CANCEL; doc/worker skip only it.
let chromeGpuJobSeq = 0;
export function cancelChromeGpuInpaint(runId) {
  const job = activeChromeGpuJobs.get(runId);
  if (!job) return;
  try { job.close(gpuCancelledError()); } catch {}
}
// NOTE (wait audit): the opts line below still says watchdogInactivityMs=60000,
// but the real default is GPU_WATCHDOG_INACTIVITY_MS (30s) — same stale 60s
// figure as the Firefox GPU doc above.
// Chrome GPU inpaint. opts: {runId, patches, onProgress(frac 0..1),
// diag(line), isCancelled(), ensureHost, sendGpuMessage, cancelGpuMessage,
// watchdogInactivityMs=60000}. Returns {results, ms, totalTiles} in the
// same shape as a single ML_INPAINT call, so the caller's merge code is
// unchanged. Throws once on any GPU failure (error, hang, skipped);
// it never retries internally — the service worker downgrades (or falls
// back on skipped) once to WASM. Cancel rejects as cancelled and never
// retries. sendGpuMessage/cancelGpuMessage/ensureHost are injectable so
// the Node harness can mock the offscreen doc without a browser.
export async function runChromeGpuInpaint(opts) {
  const {
    runId, patches,
    onProgress = () => {},
    diag = () => {},
    isCancelled = () => false,
    // 2.4.37 M3-M2: thread the runId through — the no-arg call made
    // otherRunsMlInFlight(undefined) treat every tracked call as
    // "other", so the poll's blocked-kill never fired during a GPU-
    // inpaint ensure and a wedged doc burned the full 60s budget,
    // then threw 'ML host is busy', delaying the WASM downgrade by
    // ~60s before callMlChecked retried with a proper runId. (The
    // other no-arg ensureMlHost() sites are NOT misses:
    // triggerModelDownload and the bench trigger/keepalive have no
    // requesting run, so undefined is semantically correct there.)
    ensureHost = () => ensureMlHost(runId),
    sendGpuMessage = (msg) => chrome.runtime.sendMessage(msg),
    cancelGpuMessage = (msg) => { try { const p = chrome.runtime.sendMessage(msg); if (p && p.catch) p.catch(() => {}); } catch {} },
    watchdogInactivityMs = GPU_WATCHDOG_INACTIVITY_MS,
    loadWindowMs = GPU_LOAD_WINDOW_MS,
    // Queue-wait bound, armed at send and replaced by the load
    // window when the started signal arrives. Derived, not tuned:
    // while the job ahead is alive, total GPU silence is bounded by
    // its own watchdog phases — started->first progress <= load
    // window (30s), progress->progress <= inactivity window (30s),
    // past either its watchdog fires and the doc fails this queued
    // job GPU_SKIPPED. Silence longer than load+inactivity (60s)
    // therefore means the job ahead hung AND its watchdog is gone
    // (owner cancelled — job.close clears it — or the SW restarted
    // and this job queued behind the wedge). Expiring fails THIS
    // job GPU_SKIPPED (WASM fallback, no dead mark) and jobOnly-
    // ML_CANCELs only its own jobId (never the run — the WASM
    // fallback and the next image reuse the runId): it never
    // ML_GPU_CANCELs, so a started
    // job is never killed by a queued one. Progress from any job
    // resets the silence clock, so queueing behind a long
    // legitimately-progressing inpaint never expires it.
    queueWaitMs = loadWindowMs + watchdogInactivityMs,
  } = opts || {};
  if (!patches || !patches.length) return { results: [], ms: 0, totalTiles: 0 };
  if (isCancelled()) throw gpuCancelledError();
  // MB-11: activeChromeGpuJobs / chromeGpuProgressHooks are keyed by
  // runId only — a second concurrent GPU call for the same run would
  // overwrite the first's job and hook (un-cancellable, progress
  // misrouted, and the first call's finally could delete the second's
  // hook). Reject the second call instead; the caller downgrades to WASM.
  // gpuSkipped, same as the Firefox twin: never ran, no dead mark.
  if (activeChromeGpuJobs.has(runId)) throw gpuSkippedError('GPU_SKIPPED: GPU inpaint already running for run ' + runId + ', using WASM path');
  const gpuJobId = runId + '#' + (++chromeGpuJobSeq);
  let watchdogTimer = null;
  let watchdogFired = false;
  let seenProgress = false;
  // The hang watchdog arms when the job STARTS in the shared GPU
  // worker (frac 0 progress forward from the doc), not at send: the
  // worker serializes jobs, so a job queued behind another run's
  // inpaint can legitimately produce no progress for over the load
  // window, and arming at send false-fired on queueing delay —
  // terminating the shared worker, killing the other run's job, and
  // marking GPU dead for the version. While queued, the queue-wait
  // bound (queueWaitMs above) stands instead: the started job ahead
  // has its own watchdog, and if that job hangs, the doc fails this
  // queued job as GPU_SKIPPED (never ran, no dead mark) — the queue
  // bound only fires when even that rescue is gone (owner cancelled
  // or SW restarted), so the queue can never deadlock permanently.
  let started = false;
  let lastWindowMs = loadWindowMs;
  let cancelReject = null;
  // MB-10: settled once the reply has been received (before resolving),
  // so the watchdog cannot fire in the gap between reply and
  // clearWatchdog and terminate the shared GPU worker after a success.
  let settled = false;
  // Close-sequence snapshot for the late-close checks below: taken
  // here, refreshed at send (after ensure). fireWatchdog reads it,
  // so it must exist before the watchdog can arm.
  let closeSettledAtSend = mlCloseSettledSeq;
  const clearWatchdog = () => { if (watchdogTimer) { clearTimeout(watchdogTimer); watchdogTimer = null; } };
  const fireWatchdog = () => {
    if (settled || watchdogFired) return;
    watchdogFired = true;
    try { diag('Inpaint GPU stalled (no progress for ' + (lastWindowMs / 1000) + 's) — stopping it.'); } catch {}
    // A close settling since the send snapshot means the doc that
    // held this job is already gone — the silence is host teardown
    // (the catch below converts it to gpuSkipped), not a GPU hang.
    // ML_GPU_CANCEL now would land in a RECREATED doc and terminate
    // its shared GPU worker, killing another run's job that never
    // hung. Skip the cancel; rejecting is enough. The offscreen
    // handler independently ignores a cancel whose runId has no
    // pending job there (belt and suspenders).
    if (mlCloseSettledSeq === closeSettledAtSend) {
      try { cancelGpuMessage({ type: MSG.ML_GPU_CANCEL, runId }); } catch {}
    }
    try { cancelReject?.(gpuHangError(lastWindowMs)); } catch {}
  };
  const armWatchdog = (windowMs) => {
    const w = windowMs != null ? windowMs : (seenProgress ? watchdogInactivityMs : loadWindowMs);
    lastWindowMs = w;
    clearWatchdog();
    if (!watchdogFired) watchdogTimer = setTimeout(fireWatchdog, w);
  };
  const noteActivity = () => { if (!watchdogFired) { seenProgress = true; armWatchdog(); } };
  // Queue-wait bound (see queueWaitMs): armed at send, cleared the
  // moment the started signal arrives (the load window replaces
  // it). Baseline is the send time, so silence before this job was
  // even sent never counts against it.
  let queueTimer = null;
  let queueSentAt = 0;
  const clearQueueTimer = () => { if (queueTimer) { clearTimeout(queueTimer); queueTimer = null; } };
  const fireQueueTimer = () => {
    queueTimer = null;
    if (started || settled || watchdogFired) return;
    // The job ahead made progress since this timer was armed: the
    // queue is alive. Re-arm for the remaining silence allowance.
    if (Date.now() - Math.max(queueSentAt, lastChromeGpuActivityAt) < queueWaitMs) { armQueueTimer(); return; }
    settled = true; // a late started/reply must not arm the hang watchdog or resolve
    try { diag('Inpaint GPU queued job never started (no GPU activity for ' + (queueWaitMs / 1000) + 's) — using WASM for this run.'); } catch {}
    // Job-scoped ML_CANCEL: removes THIS job's doc-side pending
    // entry (freeing the queue slot) without touching the started
    // job — and without marking the run cancelled, so the WASM
    // fallback (same runId) proceeds and the next image's GPU job
    // is unaffected. Never ML_GPU_CANCEL — that terminates the
    // shared worker.
    try { cancelGpuMessage({ type: MSG.ML_CANCEL, runId, jobOnly: true, jobId: gpuJobId }); } catch {}
    try { cancelReject?.(gpuSkippedError('GPU_SKIPPED: queued GPU job never started (GPU worker wedged behind another run), using WASM path')); } catch {}
  };
  const armQueueTimer = () => {
    clearQueueTimer();
    if (started || settled || watchdogFired) return;
    const waitMs = queueWaitMs - (Date.now() - Math.max(queueSentAt, lastChromeGpuActivityAt));
    queueTimer = setTimeout(fireQueueTimer, Math.max(0, waitMs));
  };
  const job = {
    close(err) {
      clearWatchdog();
      clearQueueTimer();
      // 2.0.6: user cancel sends ML_CANCEL, not ML_GPU_CANCEL — the doc
      // stops this run's GPU loop but keeps the shared worker (and its
      // loaded session) alive for the next run. ML_GPU_CANCEL is the
      // watchdog hang path only, and it terminates the worker.
      try { cancelGpuMessage({ type: MSG.ML_CANCEL, runId }); } catch {}
      try { cancelReject?.(err || gpuCancelledError()); } catch {}
    },
  };
  activeChromeGpuJobs.set(runId, job);
  chromeGpuProgressHooks.set(runId, (frac) => {
    if (settled) return; // queue bound expired / reply in: never re-arm
    if (!started) {
      // First signal for this job: frac 0 is the started forward;
      // a positive frac means the started forward was lost and real
      // progress arrived first. Either way the job is running now,
      // so arm the load window (model load still ahead of the first
      // patch) before treating it as activity. The load window
      // replaces the queue-wait bound from here.
      started = true;
      clearQueueTimer();
      armWatchdog(loadWindowMs);
      if (!(frac > 0)) return; // started only — no progress to report yet
    }
    noteActivity();
    try { onProgress(frac); } catch {}
  });
  try {
    // DIAG (2.1.9): time the host check separately — the call-vs-GPU
    // gap (0ms to ~2s across runs) sits somewhere in ensureHost +
    // messaging, and this splits the host ping out of it.
    const hostT0 = performance.now();
    try {
      await ensureHost();
    } catch (e) {
      // Host-start failure is not a GPU failure: report GPU_SKIPPED
      // so the SW falls back to WASM (whose callMlChecked retries
      // the host) without marking GPU dead for the version.
      if (isCancelled()) throw gpuCancelledError();
      throw gpuSkippedError('GPU_SKIPPED: ML host unavailable (' + String((e && e.message) || e).slice(0, 80) + '), using WASM path');
    }
    const hostMs = Math.round(performance.now() - hostT0);
    if (isCancelled()) throw gpuCancelledError();
    // Late-close snapshot, taken after ensure (round 7 made ensure
    // itself recheck settlements during its ping/poll, so a close
    // settling up to here is already handled by recreation). What
    // ensure cannot see: a close still pending when it returns —
    // bounded close timed out, doc answered 'ready', no settlement
    // during the ping — that settles AFTER the job is sent and
    // kills the doc under it. The job then fails with a port-closed
    // rejection / no reply / watchdog silence, none of which is a
    // GPU failure, yet the SW marked GPU dead for the version. A
    // close settling between this snapshot and the job's failure
    // proves host teardown, so the catch below converts that
    // failure to gpuSkipped (WASM fallback, no dead mark), and
    // fireWatchdog skips its ML_GPU_CANCEL so the cancel cannot
    // land in a recreated doc and kill another run's GPU job. A
    // real GPU failure with no settlement in the window is
    // untouched.
    closeSettledAtSend = mlCloseSettledSeq;
    let res;
    try {
    res = await new Promise((resolve, reject) => {
      cancelReject = reject;
      // No hang-watchdog arm at send: the job may sit in the shared
      // GPU worker's queue behind another run. The started forward
      // (progress hook above) arms it when the job begins running.
      // The queue-wait bound arms here instead (see queueWaitMs).
      queueSentAt = Date.now();
      armQueueTimer();
      let reply;
      try {
        reply = sendGpuMessage({ type: MSG.ML_GPU_INPAINT, runId, jobId: gpuJobId, patches: patches.map(({ id, key, maskKey, width, height }) => ({ id, key, maskKey, width, height })) });
      } catch (e) {
        settled = true;
        clearWatchdog();
        clearQueueTimer();
        reject(e);
        return;
      }
      Promise.resolve(reply).then((r) => {
        // MB-10: mark settled and clear the watchdog BEFORE resolving,
        // so a timer expiring in this gap cannot terminate the worker.
        settled = true;
        clearWatchdog();
        clearQueueTimer();
        if (!r) { reject(new Error('ML host did not respond')); return; }
        if (r.ok === false) {
          const m = String(r.error || 'GPU worker failed');
          if (m.startsWith('GPU_SKIPPED:')) reject(gpuSkippedError(m));
          else reject(new Error(m));
          return;
        }
        resolve(r);
      }, (e) => { settled = true; clearWatchdog(); clearQueueTimer(); reject(e); });
    });
    } catch (e) {
      if (e && !e.gpuSkipped && !e.cancelled && !isCancelled()
          && mlCloseSettledSeq !== closeSettledAtSend) {
        throw gpuSkippedError('GPU_SKIPPED: ML host document closed under the GPU job (late close settled: '
          + String((e && e.message) || e).slice(0, 80) + '), using WASM path');
      }
      throw e;
    }
    clearWatchdog();
    clearQueueTimer();
    return { results: (res && res.results) || [], ms: (res && res.ms) || 0, totalTiles: (res && res.totalTiles) || 0, readyMs: (res && res.readyMs), loadMs: (res && res.loadMs) || 0, patchStats: (res && res.patchStats) || [], tileMax: (res && res.tileMax) || 0, hostMs, docMs: (res && res.docMs) || 0 };
  } finally {
    clearWatchdog();
    clearQueueTimer();
    if (activeChromeGpuJobs.get(runId) === job) activeChromeGpuJobs.delete(runId);
    if (chromeGpuProgressHooks.get(runId)) chromeGpuProgressHooks.delete(runId);
    // A restart deferred only for this job (restartMlHost's GPU
    // guard) fires now that nothing GPU-side is left in the doc.
    maybeFireDeferredRestart();
  }
}

// Canvas that works in a service worker (OffscreenCanvas) and in a
// background page (regular <canvas> — e.g. Firefox).
export function makeCanvas(w, h) {
  if (typeof document !== 'undefined' && document.createElement) {
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    return c;
  }
  return new OffscreenCanvas(w, h);
}

export function canvasToBlob(canvas, type = 'image/png', quality) {
  if (typeof canvas.convertToBlob === 'function') {
    return canvas.convertToBlob(quality === undefined ? { type } : { type, quality });
  }
  return new Promise((resolve, reject) => {
    canvas.toBlob(b => (b ? resolve(b) : reject(new Error('canvas.toBlob failed'))), type, quality);
  });
}
// WebP for cache/transport: browsers' canvas API only produces lossy WebP
// (no lossless mode), but at 0.95 it's visually indistinguishable from PNG
// on manga art, ~60% smaller, and faster to encode than PNG's deflate.
export const WEBP_TYPE = 'image/webp';
export const WEBP_QUALITY = 0.95;
