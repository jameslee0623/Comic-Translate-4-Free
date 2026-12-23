// Firefox ML worker — CLASSIC worker (not module), see ml-bridge.js.
// Runs ALL ML compute (detect, OCR, inpaint, ensure, cancel) on its own
// thread so the background page (main thread) stays free to monitor,
// time, and restart it. Reuses the offscreen handlers verbatim: same
// module, same IDB pixel bus and models, only the thread changes.
//
// Why classic: ort.min.js is UMD, and its top-level `var ort` only
// becomes a global via a classic script load. A module worker kept `ort`
// module-scoped, so offscreen.js threw at import and the worker never
// started (1018p bug). importScripts gives the worker a real `self.ort`
// global; the ESM handler module then loads via dynamic import.
// Relative URLs resolve against this worker's own URL.
//
// Firefox workers have no `chrome` global, but the handler module loads
// model assets (Baberu vocab) via chrome.runtime.getURL — without this
// shim every OCR load fails with "chrome is not defined". Provide the
// minimal equivalent: getURL takes an extension-root-relative path, so
// resolve it against this worker's own origin (moz-extension://<id>/).
// The wasmPaths use and the message listener are already guarded, and
// downloads (the only sendMessage user) never run on the worker, so
// getURL is the only piece the worker needs.
if (typeof chrome === 'undefined') {
  globalThis.chrome = {
    runtime: {
      getURL: (path) => new URL(path, new URL('/', self.location.href)).href,
    },
  };
}

importScripts('../offscreen/vendor/ort.min.js');

Promise.all([
  import('../offscreen/offscreen.js'),
  import('../shared/contracts.js'),
]).then(([offscreen, contracts]) => {
  const mlHandlers = offscreen.mlHandlers;
  const MSG = contracts.MSG;
  // The inpaint handler reports progress through this hook — forward it
  // to the page (only inpaint reports progress; other handlers never call it).
  globalThis.__ctMlDiagLine = (line) => {
    try { self.postMessage({ type: 'ml-diag-line', line: String(line).slice(0, 240) }); } catch {}
  };
  globalThis.__ctInpaintProgress = (runId, frac) => {
    try { self.postMessage({ type: 'inpaint-progress', runId, frac }); } catch {}
  };
  // Serialize ML compute: ORT's WASM backend runs one inference at a
  // time. Two concurrent session.run() calls trip ORT's own guard — the
  // second throws "Session already started" and its finally clears the
  // first's session, so the first throws "Session mismatch" too. Both
  // runs fail. Queueing here makes concurrent runs wait their turn
  // instead of killing each other. ML_CANCEL bypasses the queue: it must
  // run at once to stop the in-flight work, not wait behind it.
  // 2.4.36 M1: the queue gate is the offscreen document's own set
  // (ML_COMPUTE_TYPES, which includes ML_RESET) — one constant, not two
  // hand-maintained copies. The local copy was missing 'ml/reset', so a
  // reset posted to the worker ran immediately, concurrent with queued
  // compute, and could dispose the session a run was using.
  const ML_COMPUTE = offscreen.ML_COMPUTE_TYPES;
  // Wait (audit) — the only wait in this file: a promise chain, not a timer.
  // Each compute job awaits the previous one's completion. No event or timeout
  // can replace it: ORT's WASM backend runs one inference at a time (see the
  // comment above), so serialization is the fix itself, and a job's own
  // completion is the signal — there is nothing to poll or time out here.
  let mlQueue = Promise.resolve();
  // MB-2: callIds the bridge has already timed out (and rejected) — a
  // job still queued behind a slow op must be skipped at dequeue, not
  // run to completion after its timeout burned. The bridge posts
  // {type:'ml/cancel-call', callId} from cancelMlRun; the entry is
  // consumed when the job is dequeued (or evicted by the bound below if
  // the job was already running — the skip then has nothing to do).
  const cancelledCallIds = new Set();
  const runMl = async (msg) => {
    if (msg.callId != null && cancelledCallIds.has(msg.callId)) {
      cancelledCallIds.delete(msg.callId);
      return;
    }
    try {
      const fn = mlHandlers[msg.type];
      if (!fn) throw new Error('ML worker has no handler for ' + msg.type);
      const res = await fn(msg);
      try {
        self.postMessage({ callId: msg.callId, runId: msg.runId, ok: true, res });
      } catch (postErr) {
        // Non-cloneable result: the bridge is still waiting on this
        // callId — answer with an error reply instead of letting it
        // hang to its full timeout.
        throw new Error('ML worker result could not be sent: ' + String((postErr && postErr.message) || postErr));
      }
    } catch (err) {
      try {
        self.postMessage({ callId: msg.callId, runId: msg.runId, ok: false, error: String((err && err.message) || err) });
      } catch (postErr) {
        // Even the error reply could not be posted: nothing else can
        // reach the bridge for this callId (its timeout is the last
        // resort) — at least name it in the worker console.
        try { console.error('[ct-worker] reply post failed:', String((postErr && postErr.message) || postErr)); } catch {}
      }
    }
  };
  self.onmessage = (e) => {
    const msg = e.data;
    if (!msg || !msg.type) return;
    // MB-2: skip marker for a timed-out call — bypasses the queue (it
    // must land at once, even while a long job is running) and posts no
    // reply; the bridge already rejected that callId.
    if (msg.type === 'ml/cancel-call') {
      if (msg.callId != null) {
        cancelledCallIds.add(msg.callId);
        while (cancelledCallIds.size > 512) cancelledCallIds.delete(cancelledCallIds.values().next().value);
      }
      return;
    }
    if (ML_COMPUTE.has(msg.type)) {
      mlQueue = mlQueue.then(() => runMl(msg)).catch(() => {});
    } else {
      runMl(msg);
    }
  };
  // DIAGNOSTIC (temporary): log errors that escape the handler
  // try/catch (async callbacks, device callbacks) as plain text, so
  // the message survives even when the thrown value is an object the
  // console cannot expand.
  self.addEventListener('error', (ev) => {
    try { console.error('[ct-worker] uncaught error:', String((ev && ev.message) || ev || '')); } catch {}
  });
  self.addEventListener('unhandledrejection', (ev) => {
    try { console.error('[ct-worker] unhandled rejection:', String(((ev && ev.reason && ev.reason.message) || (ev && ev.reason) || ev || ''))); } catch {}
  });
  self.postMessage({ type: 'ml-ready' });
}).catch((err) => {
  // Import failed (e.g. dynamic import unsupported): say so at once.
  // The old silent catch left the bridge waiting out its ready/hung
  // guards (~30s) on every run before falling back to in-process
  // compute, with nothing in any log naming the cause. The bridge
  // logs this to the diagnostic log, falls back immediately, and
  // does not recreate the worker again this session.
  const message = String((err && err.message) || err || 'unknown import error');
  try { console.error('[ct-worker] import failed:', message); } catch {}
  try { self.postMessage({ type: 'ml-import-failed', error: message }); } catch {}
});
