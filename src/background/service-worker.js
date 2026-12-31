// Background service worker: pipeline orchestration, model management,
// translation APIs, capture, debug emission. ML inference itself lives in
// the offscreen document; pure-JS stages (blocks, mask) run here.
import { MSG, STORE_URLS, FEEDBACK_URL } from '../shared/contracts.js';
import { BUILD, COMMIT } from '../shared/version.js';
import { MODEL_GROUPS, getModelStatus, getModelDownloadState, deleteModelGroup, computeModelFingerprint, verifyDownloadedModelFiles, hayaiWaitGiveUpAction, hayaiDeleteAutoRestart, hayaiManualRestartWanted, hayaiOcrDeleteRecovery, sourceSelectDownloadSource, requiredModelHealWanted, requiredTombstoneClearable, requiredRestartWanted, baberuOcrDeleteRecovery, manualGroupDownloadRetry, queuedRestartSettleWanted, waitTombstoneRewaitWanted, hayaiQueuedRestartWanted, deletedDuringEnsureAbort, distilDownloadWanted, distilBaberuFallbackWanted, isModelDownloadStoppedError, modelFileDeleteTombstoneAt } from '../shared/model-specs.js';
import { getSettings, updateSettingsField } from '../shared/settings.js';
import { canAutoOrPre, addProUsageForImages, recordPendingProUsage, flushPendingProUsage, anyProFeatureOn, proIsActive, proCheckDue, validateProLicense, DODO_CHECKOUT_URL, dateStr, PRO_FREE_DAILY_LIMIT } from '../shared/pro.js';
import { recordBenchRun } from '../shared/bench.js';
import {
  makeTextBlock, mergeOverlappingBoxes, sortBlocks,
  boxIoU, clampBox, dedupAndMergeSeams, mergeBoxesByCost,
  INPAINT_COST, INPAINT_COST_SPREAD, patchCostMs, TILE_MAX,
} from '../shared/textblock.js';
import { toGrayU8, meanBrightness, renderScale, resizeBilinearRGBA } from '../shared/image-ops.js';
import { pixelPut, pixelTake, pixelDrop, pixelPruneRun } from '../shared/pixel-bus.js';
import { generateMask, detectContentMaskInBbox } from '../shared/mask.js';
import { translateBlocks, checkLmStudio, checkGemini, BACKEND_LABEL, BACKEND_SHORT_LABEL, setTranslateLogger } from './translators.js';
import { detectPageLang } from '../shared/lang-detect.js';
import { mlHostAlive, ensureMlHost, callMl, cancelMlForRun, isLowMemoryDevice, runGpuInpaint, cancelGpuInpaint, runChromeGpuInpaint, cancelChromeGpuInpaint, notifyChromeGpuProgress, makeCanvas, canvasToBlob, directHandlers, isMlWaitLive, WEBP_TYPE, WEBP_QUALITY, setMlAlarmRecoveryHook, warmUpMlWorker, setMlWorkerDiagHook } from './ml-bridge.js';
import {
  initPageCache, buildCacheKey, buildCacheKeyTier1, buildCacheKeyTier2,
  pageCacheGet, pageCachePut,
  pageCacheStats, clearPageCache,
} from '../shared/page-cache.js';
import { baseDomain, displayHost, fetchWithRedirectGuard, hasChromiumLocalNetworkGuard, hostOf, isPrivateHost, isSameHost, privateHostBlockedError, privateHostDnrRegexFilters, sameHostDnrAllowRegexFilter, privateBlockResourceTypeLists, isSiteAllowed, isPublicSuffix, siteGrantOrigins, pictureHostGrantOrigins, originAccessPatterns, recordGrantOwners, initGrantStoreOwner, reconcilePendingSiteGrant, recordMissingHosts, clearMissingHostsForSite, isCrossHostPrivateHost, overCapContinuationWanted, lazyContinuationWanted, displayedPictureEligible, pickRunImages, createProgressMarkers, parseSchemeHostEntry, mergeSchemeHostEntries, writePendingSiteGrant, clearPendingSiteGrant, stopPendingSiteGrantHeartbeat, siteRemovedAfterIntent, revokeGrantedAfterRemove, awaitPendingSiteGrantWrite } from '../shared/site-access.js';
import { newOcrCheckpoint, validOcrCheckpoint, ocrCropState, markOcrAttempt, unmarkOcrAttempt, recordOcrResult, ocrCheckpointProgress, ocrResumeCap, ocrStrategyForAttempt, checkpointKeyFor, checkpointKeyMatches, ocrCheckpointFresh } from '../shared/ocr-checkpoint.js';
import { urlShape, applyPattern, patternNumber, observeRules, observeLinkRules, observePicLinkRules, activeRuleFor, activeLinkTexts, activePicLinkRule, noteLearnResult } from '../shared/next-page-learn.js';

// Skip-inpaint is a Debug setting now (settings.bypassInpaint), not a
// build flag. When on, LaMa never loads and the translated text renders
// over the original image. Default false.

// Translated-page cache is session-scoped: initPageCache() wipes the store on
// every browser startup (via a chrome.storage.session marker) and the
// get/put/stats helpers await that check before touching the store.
// DIAGNOSTIC: panel log buffer. The console does not work for this user
// (pastes are samples, Objects cannot be opened), so the log goes only
// to our own buffer + the persisted trace, shown in Settings where it
// can be copied in full. diagPush does NOT write to the console (James,
// 2026-11-26: the console log is never used) and adds no '[ct-diag] '
// tag (every line in the Settings text box is already a diag line, so
// the tag was 9 useless characters per line). Cap 2000.
// Defined here (before any use) so top-level calls cannot hit TDZ.
const diagLogBuf = [];
// 2.4.28: timestamp every log line (James) — without it a pasted log
// cannot say WHEN a line happened (a stale run from Nov 27 looks like
// today). Local time, YYYY-MM-DD HH:MM:SS.
function diagTimestamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}
// Strip a leading "YYYY-MM-DD HH:MM:SS " timestamp (2.4.28) for
// comparisons — the same message at a different time is still the
// same message. Lines stored before 2.4.28 have no timestamp and
// pass through unchanged.
function stripDiagTimestamp(line) {
  return String(line).replace(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} /, '');
}
// Lines pushed before the startup replay finishes are held here and
// appended AFTER the recovered pre-restart lines (2026-12-14 audit
// SW-A M7): appending them first put this lifetime's lines before the
// recovered ones, corrupting log order exactly around restarts.
let diagReplayDone = false;
const diagEarlyBuf = [];
function diagPush(line) {
  try {
    // No console writes, no prefix (James, 2026-11-26): the log is never
    // read from the console — the user copies it from Settings on the
    // phone — so every line goes only to the buffer + the persisted
    // trace, as the plain line.
    const s = diagTimestamp() + ' ' + String(line);
    if (!diagReplayDone) diagEarlyBuf.push(s);
    else diagLogBuf.push(s);
    // 2.1.55: persist the line (last 2000) so a background restart does
    // not wipe the log orphan recovery needs. Fire-and-forget, chained.
    try { diagTracePersist(s); } catch {}
    // 2.1.49: keep 2000 lines, not 200. A multi-pic run makes ~3-4 lines
    // per picture (measured 2026-11-26), so a 50-picture run is ~150-200
    // lines; the cap is headroom plus multi-run accumulation. The
    // run-end missed accounting is written last, so it survives regardless.
    if (diagLogBuf.length > 2000) diagLogBuf.splice(0, diagLogBuf.length - 2000);
  } catch {}
}

// One quota count attempt, always logged (2026-12-17): counted +N with
// today's total, or the exact skip reason. Before this a count that
// did not move — distinct-URL rule (same picture already counted
// today), Pro active, features off, write failure — was invisible in
// the diag log, so "quota stopped counting" could not be diagnosed
// from a pasted log.
async function countQuotaLogged(entries, settings, label) {
  if (proIsActive(settings)) { diagPush('Quota: not counted (' + label + ') — Pro active.'); return 0; }
  if (!anyProFeatureOn(settings)) { diagPush('Quota: not counted (' + label + ') — auto/pre-translate both off.'); return 0; }
  return addProUsageForImages(entries, (r) => {
    if (r.added > 0) diagPush('Quota: +' + r.added + ' counted (' + label + '), today ' + r.total + '/' + PRO_FREE_DAILY_LIMIT + '.');
    else diagPush('Quota: not counted (' + label + ') — ' + (r.reason || 'unknown')
      + (Number.isFinite(r.total) ? ', today ' + r.total + '/' + PRO_FREE_DAILY_LIMIT : '') + '.');
  });
}

// Retry quota debt from an earlier failed count write. Called on
// cache serves and manual runs too: the debt is from a finished
// auto/pre picture, and a cache-hit retry must land it distinct-once
// instead of making that picture free forever. Manual pictures
// themselves never count (flush only retries pending keys).
// Round9 B1: persist quota debt the moment cache proof lands,
// BEFORE any cancel check / render / count that a cancel or
// worker death could interrupt — otherwise the finished picture
// cache-serves free forever and counts zero. Awaited: a
// fire-and-forget debt write dies with the worker. Gate matches
// countQuotaLogged (Pro / features-off work owes nothing);
// incognito entries are hashed inside recordPendingProUsage
// before anything is stored. Distinct-once flush makes the
// later count safe.
async function recordQuotaDebt(entries, settings) {
  if (!settings || proIsActive(settings) || !anyProFeatureOn(settings)) return;
  if (typeof recordPendingProUsage !== 'function') return;
  try { await recordPendingProUsage(entries); } catch { /* memory copy in pro.js still holds it */ }
}

async function flushQuotaDebt(settings, label) {
  if (!settings || proIsActive(settings) || !anyProFeatureOn(settings)) return 0;
  const counted = await flushPendingProUsage((r) => {
    if (r.added > 0) diagPush('Quota: +' + r.added + ' counted (' + label + ' retry), today ' + r.total + '/' + PRO_FREE_DAILY_LIMIT + '.');
    else if (r.reason && r.reason.startsWith('count write failed')) diagPush('Quota: not counted (' + label + ' retry) — ' + r.reason + '.');
  }).catch(() => -1);
  return counted;
}

// Human-readable log format (James, 2026-11-26): plain words, no repeats,
// no noise. One run header, one block per picture, one run footer.
// These helpers keep every call site producing the same shape.
function fmtBytes(n) {
  if (n == null || !Number.isFinite(n)) return '';
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return Math.round(n / 1024) + ' KB';
  return (n / (1024 * 1024)).toFixed(1) + ' MB';
}
// Short plain reason for a failed capture tier, from the raw error text.
// Browser messages ("Tainted canvases may not be exported", "Failed to
// fetch") mean nothing to a human — map them to what actually happened.
function shortCaptureWhy(err) {
  const s = String(err || '');
  if (/Tainted canvases/i.test(s)) return 'blocked';
  if (/timed out after/i.test(s)) return 'timed out';
  if (/skipped \(host failed recently\)/i.test(s)) return 'skipped (host failed recently)';
  if (/skipped \(overall capture budget/i.test(s)) return 'skipped (capture budget exhausted)';
  if (/HTTP 403/i.test(s)) return 'blocked (HTTP 403)';
  if (/HTTP 429/i.test(s)) return 'rate-limited (HTTP 429)';
  if (/HTTP 404/i.test(s)) return 'not found (HTTP 404)';
  if (/HTTP 5\d\d/i.test(s)) return 'server error';
  if (/Failed to fetch/i.test(s)) return 'failed';
  if (/blank/i.test(s)) return 'blank';
  if (/no pixels/i.test(s)) return 'no pixels';
  if (/different image than the page shows/i.test(s)) return 'wrong image from server';
  return (s.replace(/^(page canvas|page download|download):\s*/i, '').slice(0, 60) || 'failed');
}
// Plain name for a capture tier, for the per-picture capture line.
function plainTierName(tier) {
  if (tier === 'page-canvas') return 'page canvas';
  if (tier === 'page-fetch') return 'page fetch';
  if (tier === 'fallback-tab') return 'background tab';
  return tier || 'worker-fetch';
}
// One failover log line (James, 2026-11-26): the guard line and the
// failover line are the same event, so they are one line —
// "<Engine> returned untranslated text (source: ...). Trying Google
// instead." or "<Engine> failed (<reason>). Trying Google instead."
// `prefix` is for the pre-translate flow ("Pre-translate:"); the main
// run uses the 2-space picture-block indent instead.
function logFailoverLine(p, prefix) {
  if (!p || !p.failoverFrom || !p.failoverTo) return;
  const from = BACKEND_SHORT_LABEL[p.failoverFrom] || p.failoverFrom;
  const to = BACKEND_SHORT_LABEL[p.failoverTo] || p.failoverTo;
  const head = prefix ? prefix + ' ' : '  ';
  if (p.failoverWhy === 'untranslated text') {
    diagPush(`${head}${from} returned untranslated text${p.failoverSource ? ' (source: ' + p.failoverSource + ')' : ''}. Trying ${to} instead.`);
  } else {
    const why = String(p.failoverWhy || 'failed');
    // The reason often already names the engine ("Gemini returned no text
    // (PROHIBITED_CONTENT)") — use it as the sentence instead of repeating
    // the engine ("Gemini failed (Gemini returned ...)").
    if (why.toLowerCase().startsWith(from.toLowerCase())) {
      const sentence = why.charAt(0).toUpperCase() + why.slice(1);
      diagPush(`${head}${sentence}${sentence.endsWith('.') ? '' : '.'} Trying ${to} instead.`);
    } else {
      diagPush(`${head}${from} failed (${why}). Trying ${to} instead.`);
    }
  }
}
// Translate retries log to the Diagnostic log (so a slow translate shows
// its retries, not just one slow call). translators.js is a module — it
// cannot see diagPush directly, so the logger is injected here.
setTranslateLogger(diagPush);

// 2.1.20: bench trace — every bench line, persisted. diagPush alone is
// in-memory, so a worker restart wipes the bench lines before the next
// run's log can show them. benchTracePush appends the line to
// storage.local 'benchTrace' (last 100 lines), so the next run can show
// the full trace even after a restart. Writes are chained so they land
// in order. Fire-and-forget: never blocks the pipeline.
// Human-readable log (James, 2026-11-26): bench chatter (thread-bench
// trigger, keepalive pings) no longer goes to the diagnostic log — it is
// noise James never reads there. It still lands in benchTrace storage,
// where the benchmark UI reads it.
let benchTraceChain = Promise.resolve();
const benchTracePending = [];
let benchTraceFlushQueued = false;
function benchTracePush(line) {
  // Coalesce (SW-A M8): one read-modify-write per batch of lines that
  // arrived while a flush was queued/running, not one per line.
  benchTracePending.push({ line: String(line), at: new Date().toISOString() });
  if (benchTraceFlushQueued) return;
  benchTraceFlushQueued = true;
  benchTraceChain = benchTraceChain.then(async () => {
    benchTraceFlushQueued = false;
    const batch = benchTracePending.splice(0);
    if (!batch.length) return;
    try {
      const saved = await chrome.storage.local.get('benchTrace');
      const arr = (saved && Array.isArray(saved.benchTrace)) ? saved.benchTrace : [];
      arr.push(...batch);
      await chrome.storage.local.set({ benchTrace: arr.slice(-100) });
    } catch {}
  }).catch(() => {});
}

// 2.1.55: persisted diag log. diagPush alone is in-memory, so when the
// background restarts mid-run the log is wiped and orphan recovery can
// only say the log "is lost" — the one time the log matters most. Every
// diag line is also appended to storage.local 'diagTrace' (last 2000
// lines, chained and fire-and-forget like benchTrace, so it never blocks
// the pipeline). Orphan/alarm recovery replays those lines into the
// panel log, so the user sees what the background was doing before it
// died. 2000 lines matches the in-memory buffer, so the Settings copy
// gets a full run (~1700 lines worst case), not just the last 13 pictures.
const DIAG_TRACE_KEY = 'diagTrace';
let diagTraceChain = Promise.resolve();
// Coalesced persistence (SW-A M8): the old chain did a full
// read-modify-write of the 2000-line array for EVERY line — a
// 1700-line run rewrote ~200KB 1700 times, and the chain (with its
// retained line strings) grew without bound when storage lagged.
// Lines now accumulate and flush in batches: a flush is scheduled
// 250ms after the first unflushed line (stage lines of one picture
// land together), and lines arriving while a flush runs ride the
// next one. Worst case a worker kill loses the last <250ms of
// lines; the in-memory buffer and the run-end accounting (written
// after, flushing its own batch) are unaffected in normal operation.
const diagTracePending = []; // entries {s, g}: line + clear generation
// Clear-log generation + barrier (round-2 slice D): a clear must win
// against every write already in flight without wiping lines pushed
// AFTER the clear press. Pending entries carry the generation they
// were pushed in; a flush drops entries from an older generation
// (a write-failure requeue landing after the clear must not
// resurrect cleared lines). A flush queued BEFORE the clear that
// splices lines pushed after it defers those lines (barrier) until
// the clear's own storage write has landed, so the clear cannot
// wipe them from the persisted trace.
let diagGeneration = 0;
let diagTraceBarrierGen = null;
let diagTraceFlushTimer = null;
let diagTraceFlushQueued = false;
// Write-failure backoff (re-audit L3): a permanently failing storage
// write used to re-queue itself every 250ms forever. Consecutive
// failures now double the retry delay from the 250ms flush interval,
// capped at 30s (the MV3 alarm-period magnitude — a longer worker
// timer is not reliable anyway); one success resets it. Pending
// lines stay capped at 2000, so the held memory is bounded too.
const diagTraceRetry = { failures: 0, retryAt: 0 };
// Stripped lines known to be in the persisted trace (seeded by the
// replay / first diagPushOnce read, updated on every flush), so
// diagPushOnce does not re-read the whole 2000-line trace per call.
let diagTraceKnown = null;
function diagTraceNoteKnown(lines) {
  if (!diagTraceKnown) diagTraceKnown = new Set();
  for (const l of lines) diagTraceKnown.add(stripDiagTimestamp(String(l).replace(/^\[ct-diag\] /, '')));
  // Bound the set to the trace cap's order of magnitude; the oldest
  // lines age out of the trace anyway.
  while (diagTraceKnown.size > 4000) diagTraceKnown.delete(diagTraceKnown.values().next().value);
}
function diagTraceFlush() {
  if (diagTraceFlushQueued) return diagTraceChain;
  diagTraceFlushQueued = true;
  diagTraceChain = diagTraceChain.then(async () => {
    diagTraceFlushQueued = false;
    // Held until the startup replay (and its possible version clear)
    // has run, so a fresh line can neither be wiped by the clear nor
    // land in the old version's trace.
    if (!diagReplayDone) return;
    const gen = (typeof diagGeneration !== 'undefined') ? diagGeneration : 0;
    const barrier = (typeof diagTraceBarrierGen !== 'undefined') ? diagTraceBarrierGen : null;
    const batch = [];
    const defer = [];
    for (const e of diagTracePending.splice(0)) {
      const entry = (e && typeof e === 'object') ? e : { s: String(e), g: gen };
      if (entry.g !== gen) continue; // cleared generation: never resurrect
      if (barrier != null && entry.g === barrier) defer.push(entry);
      else batch.push(entry);
    }
    if (defer.length) diagTracePending.unshift(...defer);
    if (!batch.length) return; // the clear op re-schedules the flush
    const lines = batch.map((e) => e.s);
    // typeof guard: diag-trace-test.mjs extracts this function
    // without the module retry state; there the old 250ms retry
    // behaviour stands. In the real worker it is always defined.
    const retry = (typeof diagTraceRetry !== 'undefined') ? diagTraceRetry : null;
    try {
      const saved = await chrome.storage.local.get(DIAG_TRACE_KEY);
      // A clear pressed while this flush was reading: the clear op
      // is queued behind this flush on the chain and wipes the
      // trace, so writing the pre-clear batch now is wasted work
      // and noting it known would resurrect the dedupe set the
      // clear emptied. Abort; post-clear lines stay pending and
      // the clear op re-schedules their flush.
      if ((typeof diagGeneration !== 'undefined' ? diagGeneration : 0) !== gen) return;
      const arr = (saved && Array.isArray(saved[DIAG_TRACE_KEY])) ? saved[DIAG_TRACE_KEY] : [];
      arr.push(...lines);
      await chrome.storage.local.set({ [DIAG_TRACE_KEY]: arr.slice(-2000) });
      diagTraceNoteKnown(lines);
      if (retry) { retry.failures = 0; retry.retryAt = 0; }
    } catch {
      // Write failed: keep the lines for the next flush instead of
      // dropping them (bounded by the trace cap), and back the
      // retry off (see diagTraceRetry) instead of churning at
      // 250ms against a permanently failing store.
      // Requeue only if no clear landed meanwhile — a cleared
      // generation's lines must not come back on the retry flush.
      if ((typeof diagGeneration !== 'undefined' ? diagGeneration : 0) === gen) {
        diagTracePending.unshift(...batch.slice(-2000));
      }
      if (retry) {
        retry.failures++;
        retry.retryAt = Date.now() + Math.min(30000, 250 * (2 ** retry.failures));
      }
    }
    if (diagTracePending.length) diagTracePersist(null);
  }).catch(() => {});
  return diagTraceChain;
}
function diagTracePersist(line) {
  if (line != null) diagTracePending.push({ s: String(line), g: (typeof diagGeneration !== 'undefined') ? diagGeneration : 0 });
  if (diagTracePending.length > 2000) diagTracePending.splice(0, diagTracePending.length - 2000);
  if (diagTraceFlushTimer || diagTraceFlushQueued) return;
  // A line arriving during failure backoff rides the backed-off
  // retry, never a fresh 250ms flush that would defeat it.
  const retry = (typeof diagTraceRetry !== 'undefined') ? diagTraceRetry : null;
  const delay = retry ? Math.max(250, retry.retryAt - Date.now()) : 250;
  diagTraceFlushTimer = setTimeout(() => {
    diagTraceFlushTimer = null;
    diagTraceFlush();
  }, delay);
}
// Run records to KEEP through a log/record clear: runs still live
// in this worker. Their record is the orphan-recovery proof if
// the background dies next; wiping it strands the pill.
function keepLiveRunRecords(all) {
  const kept = {};
  for (const [id, rec] of Object.entries(all || {})) {
    if (typeof runs !== 'undefined' && runs.has(id)) kept[id] = rec;
  }
  return kept;
}
// Clear the diagnostic log + run records, serialized through the
// SAME chains as the writers it races (round-2 slice D). The old
// direct storage write lost to an in-flight trace flush (read old
// trace, clear landed, flush wrote old+batch back) and to a queued
// run-record persist (same read-modify-write resurrection), left
// diagEarlyBuf holding pre-clear lines for the replay to splice
// back in, and deleted the record of a run still in flight — a
// background death after the clear then had no orphan record to
// recover from. Now: buffers (incl. early) empty at press time,
// the trace wipe queues on diagTraceChain behind any in-flight
// flush, the record wipe queues on the record chain and keeps
// records whose run is still live in this worker, and lines
// pushed after the press survive both (generation + barrier).
async function clearDiagLog() {
  const gen = ++diagGeneration;
  diagTraceBarrierGen = gen;
  diagLogBuf.length = 0;
  diagEarlyBuf.length = 0;
  diagTracePending.length = 0;
  diagTraceKnown = new Set();
  if (typeof diagTraceReplayedCount !== 'undefined') diagTraceReplayedCount = 0;
  const traceClear = diagTraceChain.then(async () => {
    try {
      // Bounded retry: lifting the barrier after a failed wipe
      // would let the next flush append post-clear lines onto the
      // old trace, resurrecting it on the next replay.
      let wiped = false;
      for (let attempt = 0; attempt < 3 && !wiped; attempt++) {
        try { await chrome.storage.local.set({ [DIAG_TRACE_KEY]: [] }); wiped = true; }
        catch { if (attempt < 2) await new Promise((r) => setTimeout(r, 250 * (attempt + 1))); }
      }
    } finally {
      if (diagTraceBarrierGen === gen) {
        diagTraceBarrierGen = null;
        if (diagTracePending.length) diagTracePersist(null);
      }
    }
  });
  diagTraceChain = traceClear.catch(() => {});
  const recordClear = (typeof queueRecordOp === 'function')
    ? queueRecordOp(async () => {
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            const all = (await chrome.storage.local.get(ACTIVE_RUNS_KEY))[ACTIVE_RUNS_KEY] || {};
            await chrome.storage.local.set({ [ACTIVE_RUNS_KEY]: keepLiveRunRecords(all) });
            return;
          } catch { /* retry once; then a stale record ages out on recovery */ }
        }
      })
    : Promise.resolve();
  await Promise.all([traceClear, recordClear]);
}
async function readDiagTrace() {
  try {
    const saved = await chrome.storage.local.get(DIAG_TRACE_KEY);
    const arr = (saved && Array.isArray(saved[DIAG_TRACE_KEY])) ? saved[DIAG_TRACE_KEY] : [];
    return arr.filter((l) => typeof l === 'string');
  } catch { return []; }
}
// Print a line only once across background restarts. The version header,
// device line, and gpu-disabled line re-print on every background start
// (Firefox restarts the background often), filling the log with repeats.
// This checks the persisted trace first and skips the line if it is
// already there. Old repeats already in the trace age out (last 2000).
async function diagPushOnce(line, dedupePrefix) {
  const s = String(line);
  const genAtStart = (typeof diagGeneration !== 'undefined') ? diagGeneration : 0;
  // Fast path from the known-lines cache / live buffer: no storage
  // read at all once the trace has been seen this lifetime.
  const knownHas = (pred) => {
    if (diagTraceKnown) { for (const l of diagTraceKnown) if (pred(l)) return true; }
    return [...diagLogBuf, ...diagEarlyBuf].some((l) => pred(stripDiagTimestamp(l.replace(/^\[ct-diag\] /, ''))));
  };
  if (knownHas((l) => l === s)) return;
  if (dedupePrefix && knownHas((l) => l.startsWith(dedupePrefix))) return;
  try {
    const arr = await readDiagTrace();
    // Cleared while reading: the old trace must neither dedupe
    // this line away nor refill the known set the clear emptied.
    if ((typeof diagGeneration !== 'undefined' ? diagGeneration : 0) !== genAtStart) { diagPush(line); return; }
    diagTraceNoteKnown(arr);
    // Old stored lines still carry the '[ct-diag] ' prefix until they
    // age out, so strip it when comparing. 2.4.28: also strip the
    // timestamp prefix, so the same message logged at a different
    // time still dedupes (the version stamp must not repeat on
    // every restart).
    if (arr.some((l) => stripDiagTimestamp(l.replace(/^\[ct-diag\] /, '')) === s)) return;
    if (dedupePrefix && arr.some((l) => stripDiagTimestamp(l.replace(/^\[ct-diag\] /, '')).startsWith(dedupePrefix))) return;
  } catch {}
  diagPush(line);
}
// Replay the persisted pre-restart log into the in-memory buffer (direct
// buffer push, NOT diagPush, so the replayed lines are not persisted
// again). Returns how many lines were replayed.
// 2.2.11: also runs once on background load (below), not only in
// orphan/alarm recovery. The diag log is global across tabs (2.2.10), so
// a background restart must not wipe it — the buffer starts empty on
// load, and without this replay the Copy button only shows the lines
// since the restart. Idempotent per background lifetime: once lines were
// restored, later calls return that count without adding duplicates, so
// orphan recovery still gets the right count for its message.
let diagTraceReplayedCount = 0;
let diagReplayPromise = null;
async function replayDiagTrace() {
  // One replay per lifetime, even when the stored trace was empty:
  // the old count>0 guard let a later call (orphan recovery) re-read
  // a trace that by then held THIS lifetime's lines and append them
  // again as recovered duplicates (SW-A M7).
  if (diagReplayPromise) return diagReplayPromise;
  diagReplayPromise = replayDiagTraceInner().finally(() => {
    diagReplayDone = true;
    // This lifetime's early lines go after the recovered ones.
    for (const l of diagEarlyBuf.splice(0)) diagLogBuf.push(l);
    if (diagLogBuf.length > 2000) diagLogBuf.splice(0, diagLogBuf.length - 2000);
    // Release held persists now that the version clear (if any) ran.
    if (diagTracePending.length) diagTracePersist(null);
  });
  return diagReplayPromise;
}
async function replayDiagTraceInner() {
  const genAtStart = (typeof diagGeneration !== 'undefined') ? diagGeneration : 0;
  const clearedDuringReplay = () =>
    (typeof diagGeneration !== 'undefined' ? diagGeneration : 0) !== genAtStart;
  try {
    // 2.4.18: clean empty log for every version (James). A stored log from
    // an old version is stale — it would mix old-version lines into the
    // new version's log and confuse diagnosis. When the version changes,
    // clear the stored log and start empty (the version stamp is the
    // first line of the new log). Same-version restarts replay as before.
    // Follows the gpuInpaintDead version pattern: compare the stored
    // version to the manifest version, reset on mismatch.
    const cur = (() => { try { return chrome.runtime.getManifest().version + '+' + COMMIT; } catch { return ''; } })();
    if (cur) {
      const verSaved = await chrome.storage.local.get('diagLogVersion');
      const storedVersion = verSaved && typeof verSaved.diagLogVersion === 'string' ? verSaved.diagLogVersion : '';
      if (storedVersion !== cur && clearedDuringReplay()) {
        // The user cleared the log while the replay was reading:
        // their clear already wiped trace + stale records (keeping
        // live ones). Only stamp the version, through the chain,
        // so the next restart does not clear the fresh log again.
        diagTraceChain = diagTraceChain.then(async () => {
          await chrome.storage.local.set({ diagLogVersion: cur });
        }).catch(() => {});
        await diagTraceChain;
        diagTraceReplayedCount = 0;
        return 0;
      }
      if (storedVersion !== cur) {
        // 2.4.28: also clear the run records (ct-active-runs). The
        // trace clear alone left stale runs in the log's "runs in
        // storage" section — a run that died on Nov 27 kept showing
        // up in every pasted log as if it were today. A new version
        // starts with no runs, same as no log lines.
        // Route the clear through the same chains as the writers it
        // races (diag persist chain + run-record queue), so it cannot
        // wipe lines/records written after load but before it lands.
        // Held diag persists flush only after replay, so they survive.
        // Round-4 HIGH D2: BOTH wipes keep live run records. A run
        // can start in this lifetime before the replay's version
        // clear lands; wiping its record (the old {} writes) left
        // no orphan proof if the background then died. The first
        // wipe's record read-modify-write also runs on the record
        // queue, so a record persist landing between its read and
        // write cannot be overwritten by the older snapshot.
        const clearOp = async () => {
          const doClear = async () => {
            const all = (await chrome.storage.local.get(ACTIVE_RUNS_KEY))[ACTIVE_RUNS_KEY] || {};
            await chrome.storage.local.set({ [DIAG_TRACE_KEY]: [], [ACTIVE_RUNS_KEY]: keepLiveRunRecords(all), diagLogVersion: cur });
          };
          if (typeof queueRecordOp === 'function') await queueRecordOp(doClear);
          else await doClear();
        };
        diagTraceChain = diagTraceChain.then(clearOp).catch(() => {});
        await diagTraceChain;
        if (typeof queueRecordOp === 'function') {
          try { await queueRecordOp(async () => {
            const v = await chrome.storage.local.get('diagLogVersion').catch(() => null);
            if (v && v.diagLogVersion === cur) {
              const all = (await chrome.storage.local.get(ACTIVE_RUNS_KEY))[ACTIVE_RUNS_KEY] || {};
              await chrome.storage.local.set({ [ACTIVE_RUNS_KEY]: keepLiveRunRecords(all) });
            }
          }); } catch {}
        }
        diagTraceKnown = new Set();
        diagTraceReplayedCount = 0;
        return 0;
      }
    }
    const recovered = await readDiagTrace();
    // Cleared while reading: recovered pre-clear lines must not
    // splice back into the emptied buffer.
    if (clearedDuringReplay()) { diagTraceReplayedCount = 0; return 0; }
    diagTraceNoteKnown(recovered);
    if (!recovered.length) { diagTraceReplayedCount = 0; return 0; }
    diagLogBuf.push('--- log from before the restart (recovered) ---');
    // Keep room for the marker inside the 2000-line buffer cap, or a
    // full trace splices the marker itself out.
    for (const l of recovered.slice(-1999)) diagLogBuf.push(l);
    diagTraceReplayedCount = recovered.length;
    return recovered.length;
  } catch { return 0; }
}
// Restore the pre-restart log on load so the global log survives a
// background restart. Fire-and-forget: the buffer fills asynchronously
// and is ready well before the next run's sendDiagLog.
// 2.4.18: the version stamp runs after the replay, so on a version
// change (the replay clears the old log) the stamp lands in the fresh
// log, not the old one.
replayDiagTrace().then(() => {
  // 2.3.12/1.7.12: stamp the version into the diag log at background start,
  // so a pasted log says which build it came from — no need to ask the user.
  // diagPush persists the line (diagTrace, last 200), so it survives a
  // restart and shows in the recovered log too. The Firefox build's manifest
  // carries browser_specific_settings; Chrome's does not. Wrapped: a
  // missing getManifest must never break background load.
  try {
    const _m = chrome.runtime.getManifest();
    diagPushOnce('Comic Translate 4 Free ' + _m.version + ' (' + (_m.browser_specific_settings ? 'Firefox' : 'Chrome') + ')').catch(() => {});
  } catch {}
  // 2.4.22 (SW-A-8): chain these after the replay too, like the stamp
  // above — on a version change the replay clears the stored log, and a
  // concurrent diagPushOnce read could find the old version's identical
  // line and skip the push, dropping the Device / GPU-dead line.
  loadGpuInpaintDead().catch(() => {});
  logDeviceLine().catch(() => {});
}).catch(() => {});
// GPU inpaint kill-switch (2.3.27): once WebGPU inpaint fails, it is a
// deterministic failure on this setup (e.g. a Metal shader that never
// compiles), so retrying it on every page only wastes time and spams
// the log. Remember the failure in storage.local (survives a background
// restart) and skip GPU for inpaint from then on, going straight to
// WASM. A new extension version clears the flag, so a fixed driver or
// a new onnxruntime gets one retry.
let gpuInpaintDead = false;
let gpuInpaintDeadLogged = false;
let gpuInpaintDeadLoad = null; // in-flight load promise (idempotent)
let gpuInpaintDeadMarkedAt = 0; // a mark during load must survive it
function gpuInpaintAllowed() { return !gpuInpaintDead; }
async function markGpuInpaintDead() {
  if (gpuInpaintDead) return;
  gpuInpaintDead = true;
  gpuInpaintDeadMarkedAt = Date.now();
  try {
    const v = (() => { try { return chrome.runtime.getManifest().version; } catch { return ''; } })();
    await chrome.storage.local.set({ gpuInpaintDead: { version: v, at: new Date().toISOString() } });
  } catch {}
}
function loadGpuInpaintDead() {
  if (!gpuInpaintDeadLoad) gpuInpaintDeadLoad = loadGpuInpaintDeadInner();
  return gpuInpaintDeadLoad;
}
async function loadGpuInpaintDeadInner() {
  const loadStartedAt = Date.now();
  try {
    const saved = await chrome.storage.local.get('gpuInpaintDead');
    const rec = saved && saved.gpuInpaintDead;
    if (!rec) return;
    const cur = (() => { try { return chrome.runtime.getManifest().version + '+' + COMMIT; } catch { return ''; } })();
    // A record with no version (getManifest failed when it was
    // written) used to stay in force across every future version:
    // the cleanup only ran on a non-empty mismatch. An empty stored
    // version is not evidence about THIS version — clear it too.
    if (cur && rec.version !== cur) {
      // New extension version: give GPU one retry — unless a fresh
      // failure was marked while this load was in flight; that mark
      // is about this version and must not be deleted under it.
      if (gpuInpaintDeadMarkedAt > loadStartedAt) return;
      try { await chrome.storage.local.remove('gpuInpaintDead'); } catch {}
      return;
    }
    gpuInpaintDead = true;
    if (!gpuInpaintDeadLogged) {
      gpuInpaintDeadLogged = true;
      diagPushOnce('Inpaint GPU is off (known failure — using WASM).').catch(() => {});
    }
  } catch {}
}
// Skip-inpaint marker (Debug setting): the pasted log must say when the
// bypass is on, so a log with un-inpainted text is not misread as a bug.
// Settings are read at run time — the switch can be toggled in Settings
// without reloading the background, so no module-level constant may
// cache it.
getSettings().then(s => { if (s && s.bypassInpaint) diagPush('Skip inpaint is on — text renders over the original picture.'); }).catch(() => {});

// 2.3.15/1.7.15: device + browser line in the diag log, so a pasted log
// says which device and browser it came from — no need to ask the user
// (many devices now). Best-effort and async: the phone model comes from
// userAgentData on Chromium (a promise); the UA string is the fallback.
// iPhone/iPad means Orion — the only iOS browser that runs this
// extension. Firefox Android cannot report the phone model (no
// userAgentData, no model in its UA), so it says Android. Never breaks
// background load: every step is guarded.
async function logDeviceLine() {
  try {
    if (typeof navigator === 'undefined') return;
    const ua = String((navigator && navigator.userAgent) || '');
    const platform = String((navigator && navigator.platform) || '');
    let model = '';
    try {
      const uad = navigator.userAgentData;
      if (uad && typeof uad.getHighEntropyValues === 'function') {
        const hv = await uad.getHighEntropyValues(['model']);
        if (hv && hv.model) model = String(hv.model);
      }
    } catch {}
    let os = '';
    const am = ua.match(/Android\s+([\d.]+);\s*([^;)]+)/);
    if (am) {
      os = 'Android ' + am[1];
      if (!model && am[2]) model = am[2].split(' Build/')[0].trim();
      if (model === 'Mobile') model = '';
    } else if (/iPhone|iPad/.test(ua) || /^iP/.test(platform)) {
      const ios = ua.match(/OS\s+([\d_]+)/);
      os = 'iOS ' + (ios ? ios[1].replace(/_/g, '.') : '');
      if (!model) model = (/iPad/.test(ua) || platform === 'iPad') ? 'iPad' : 'iPhone';
    } else if (/Mac/.test(platform) || /Macintosh/.test(ua)) {
      os = 'macOS';
      if (!model) model = 'Mac';
    } else if (/Win/.test(platform)) {
      os = 'Windows';
      if (!model) model = 'Windows PC';
    } else if (/Linux/.test(platform)) {
      os = 'Linux';
      if (!model) model = 'Linux';
    }
    let app = '';
    if (/iPhone|iPad/.test(ua) || /^iP/.test(platform)) {
      app = 'Orion';
    } else {
      const vm = ua.match(/Vivaldi\/([\d.]+)/);
      const fm = ua.match(/Firefox\/([\d.]+)/);
      const em = ua.match(/Edg\/([\d.]+)/);
      const om = ua.match(/OPR\/([\d.]+)/);
      const cm = ua.match(/Chrome\/([\d.]+)/);
      const sm = ua.match(/Version\/([\d.]+).*Safari/);
      if (vm) app = 'Vivaldi ' + vm[1];
      else if (fm) app = 'Firefox ' + fm[1];
      else if (em) app = 'Edge ' + em[1];
      else if (om) app = 'Opera ' + om[1];
      else if (cm) app = 'Chrome ' + cm[1];
      else if (sm) app = 'Safari ' + sm[1];
      else {
        let isFF = false;
        try { isFF = !!chrome.runtime.getManifest().browser_specific_settings; } catch {}
        app = isFF ? 'Firefox' : 'Chrome';
      }
    }
    const where = model ? model + (os && os !== model ? ' (' + os + ')' : '') : (os || 'unknown device');
    diagPushOnce('Device: ' + where + ' - ' + (app || 'unknown browser'), 'Device: ').catch(() => {});
  } catch {}
}
// Round12 B3: the background is the one serialization owner
// for grant-provenance / missing-host records (popup/options
// send their mutations here). Register before anything can
// grant or record.
try { initGrantStoreOwner(); } catch {}
// Round12 B1: settle a pending popup Allow whose popup died
// with the permission prompt (decline rollback / grant
// provenance). Age-guarded: a background wake during the click
// must not roll back while the prompt is still open; the
// popup reconciles immediately on its next open.
try {
  reconcilePendingSiteGrant(120000).then((r) => {
    if (r && r.action === 'rolled-back') syncAutoStartRegistrations();
  }).catch(() => {});
} catch {}
// Also refresh the auto-start registrations at background load, so a
// restart picks up any grant made while the worker was down.
try { syncAutoStartRegistrations(); } catch {}
// 2.4.48: arm/disarm the Vivaldi alarm watch to match settings.
try { syncAutoWatchAlarm(); } catch {}

// 2.1.29: retired bench lines. 2.1.25 removed these from live code, but
// they live on in the persisted benchTrace and replay into every run's
// log. Filter them out of the replay (and purge them at run start).
// Fresh live lines still show when they actually happen: pings only
// start when the bench is not done, and a fresh "bench done, stopping
// pings" is pushed live when pings stop. Real events are kept: bench
// started, per-count timings, saves, "bench done best N", trigger
// delivered/failed, errors.
const BENCH_TRACE_RETIRED = [
  'already measured',
  'run ok, checking saved count',
  'pings starting',
  'bench done, stopping pings',
];
function benchTraceIsRetired(line) {
  const s = String(line || '');
  for (const p of BENCH_TRACE_RETIRED) { if (s.indexOf(p) !== -1) return true; }
  return false;
}

// 2.0.27: LEARNED inpaint merge spread. The merge charges a merged
// patch at perPxMs * spread (textblock.js) — the spread is how much
// more a big tile costs per pixel than a small one. It was a fixed
// 1.3, measured once on one M4 GPU and applied to every path, which
// is a guess, not a measurement. Now each path (gpu / wasm / wasm1)
// starts at 1.3 and learns its own value from real runs: after an
// inpaint run, every merged patch compares its actual ms against the
// base-model prediction (no spread); the per-pixel part of the ratio
// is the measured spread for that patch. The stored spread moves 10%
// toward the median ratio of the run's merged patches (damping), so
// one noisy run cannot swing it — that is the overfitting guard, along
// with the [1.0, 2.0] clamp and keeping the three paths separate.
// Stored in chrome.storage.local (mirrored to sync, like the thread
// bench) so it survives restarts; a missing value means 1.3.
const INPAINT_SPREAD_KEY = 'inpaintSpread';
const INPAINT_SPREAD_MIN = 1.0;
const INPAINT_SPREAD_MAX = 2.0;
const INPAINT_SPREAD_LEARN = 0.1;
let inpaintSpreadCache = null;
let inpaintSpreadGen = 0; // bumped on save; a read that started before
// a save must not overwrite the cache with its stale map afterwards
async function readInpaintSpread() {
  if (inpaintSpreadCache) return inpaintSpreadCache;
  const gen = inpaintSpreadGen;
  const d = { gpu: INPAINT_COST_SPREAD, wasm: INPAINT_COST_SPREAD, wasm1: INPAINT_COST_SPREAD };
  try {
    let got = await chrome.storage.local.get(INPAINT_SPREAD_KEY);
    let s = got && got[INPAINT_SPREAD_KEY];
    if (!s || typeof s !== 'object') {
      // Cross-device seed: the sync mirror was written on every save
      // but read nowhere, so learning never travelled. Read it when
      // local has nothing (fresh install on a second device).
      try {
        got = await chrome.storage.sync.get(INPAINT_SPREAD_KEY);
        s = got && got[INPAINT_SPREAD_KEY];
      } catch {}
    }
    if (s && typeof s === 'object') {
      for (const k of ['gpu', 'wasm', 'wasm1']) {
        const v = Number(s[k]);
        if (Number.isFinite(v)) d[k] = Math.min(INPAINT_SPREAD_MAX, Math.max(INPAINT_SPREAD_MIN, v));
      }
    }
  } catch {}
  if (gen === inpaintSpreadGen && !inpaintSpreadCache) inpaintSpreadCache = d;
  return inpaintSpreadCache || d;
}
async function saveInpaintSpread(map) {
  inpaintSpreadGen++;
  inpaintSpreadCache = { ...map };
  try { await chrome.storage.local.set({ [INPAINT_SPREAD_KEY]: { ...map, updatedAt: new Date().toISOString() } }); } catch {}
  try { await chrome.storage.sync.set({ [INPAINT_SPREAD_KEY]: { ...map, updatedAt: new Date().toISOString() } }); } catch {}
}
// 1.4.0 (m6): each run's (and each recovery's) panel log is its own.
// 2.2.10: the diag log is now global across tabs and runs — it is never
// cleared at run/recovery start, so the debug panel shows content from
// all tabs (including pre-translate jobs) instead of only this run's
// lines. diagLogBuf caps at 2000 lines (shift), so it stays bounded.
initPageCache();

// DIAGNOSTIC (temporary): proves this build loaded, so a paste without
// this line means the old build ran, not this diagnostic.

// Content script path for scripting.executeScript.
// Chrome: service worker, paths relative to extension root.
// Firefox: background page at src/background/, Firefox resolves `files`
//   relative to the calling page (not the extension root), so we go up one.
const CONTENT_SCRIPT_FILES = (typeof window !== 'undefined' && window.document)
  ? ['../content/content.js']
  : ['src/content/content.js'];

// Timeout for a content-script round trip. emitDebug already races its
// sendMessage against 5s because "on some browsers tabs.sendMessage can
// hang (neither resolve nor reject), which would stall the pipeline" —
// the same hang applies to executeScript and every other content-script
// call, so they all race against the same 5s. Data calls (list-images,
// RENDER, get-image-pixels) carry a bigger payload and get 30s, the same
// as the fetch-image-bytes download race.
// Neither value comes from a measured latency in the code — both are
// judgment calls from the observed hang. If 5s ever false-fires on a slow
// page, the number to revisit is here, not at each call site. Per-call-site
// comments below are only added where a call waits for something specific
// (a tab load, a render); plain message calls rely on this comment.
const MSG_TIMEOUT_MS = 5000;
const DATA_TIMEOUT_MS = 30000;

// Host-permission prompt bound (2.4.35, Tier 1 #24): the permission gate
// below awaits chrome.permissions.request(), which can sit unsettled
// forever when the prompt never fires — the run then stalls at the gate
// with the popup stuck on "Starting…" and no progress. 30s, not the
// popup's 3s: this is the prompt the user actually answers, so it must
// allow a human time to read and click; 30s bounds the never-fires
// stall without failing slow clickers. A timeout leaves nothing
// granted and the contains check below decides — a missing host still
// ends in the gate error with the popup's Grant button, never a stall.
// 2.4.36: a grant that lands just after the 30s timeout still rescues
// the run — the dialog stays open, so the gate gives the still-pending
// prompt a bounded grace window to settle. Worst case for a prompt that
// never fires is 30s + grace = 60s, still bounded, never forever.
const PERMISSION_PROMPT_TIMEOUT_MS = 30000;
const PERMISSION_PROMPT_LATE_GRANT_GRACE_MS = 30000;

// Capture timeouts are 10x the tier's measured normal time (James, 2026-11-26):
// if a tier does not respond within 10x its normal time it is assumed down
// and the pipeline moves to the next tier. Normals measured on AsuraScans
// ch.14 (long strip, 18 images, 9 at 900x16000, total 11.9 MB): long-strip
// download median 1,073ms; page-canvas ~50ms (local read, no download);
// fallback tab ~2s (estimated — tab overhead unmeasured). Worst case per
// image: 0.5 + 11 + 22 + 41 ≈ 75s (down from ~180s; the 120s overall cap
// in loadPipelineImagePixels is now non-binding, kept as a safety net).
const CAPTURE_TIMEOUT_MULTIPLIER = 10;
const CAPTURE_CANVAS_NORMAL_MS = 50;
const CAPTURE_FETCH_NORMAL_MS = 1100;
const CAPTURE_TAB_NORMAL_MS = 2000;
const CAPTURE_CANVAS_TIMEOUT_MS = CAPTURE_CANVAS_NORMAL_MS * CAPTURE_TIMEOUT_MULTIPLIER; // 500
const CAPTURE_FETCH_TIMEOUT_MS = CAPTURE_FETCH_NORMAL_MS * CAPTURE_TIMEOUT_MULTIPLIER; // 11000
const CAPTURE_TAB_TIMEOUT_MS = CAPTURE_TAB_NORMAL_MS * CAPTURE_TIMEOUT_MULTIPLIER; // 20000

// Race a promise against a timeout so a hung browser API can never stall
// a run silently. The timeout rejection flows into the caller's existing
// error handling, so a hang becomes a loud failure, not a stuck run.
// Callers pass MSG_TIMEOUT_MS (5s) for control messages (ping, inject,
// show-support) and DATA_TIMEOUT_MS (30s) for calls that move image bytes
// (list-images, RENDER, get-image-pixels) — see the constants above for
// why those two values. A timeout here is the only guard because
// tabs.sendMessage / executeScript have no cancellation and can hang
// without ever settling; there is no event to wait on instead.
function withTimeout(promise, ms, label) {
  let timer = null;
  return Promise.race([
    promise,
    new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(label + ' timed out after ' + (ms / 1000) + 's')), ms); }),
  ]).finally(() => { if (timer) clearTimeout(timer); });
}

// ---------------------------------------------------------------- site access

// scripting.executeScript needs a host permission for the tab's origin. That
// permission is only granted when the user adds the site through the popup
// (a click = the user gesture permissions.request requires) — a site typed
// into Settings never gets it. Without it every run dies here, silently as far
// as the page is concerned (nothing can be injected to show an error).
// NOTE: this checks the PAGE host. For the image-host grant patterns see
// originAccessPatterns() in shared/site-access.js — keep the two in sync
// conceptually (page host = exact, image host = base domain).
async function hasPageHostAccess(host, pageUrl) {
  try {
    // permissions.contains needs a granted SUPERSET of the queried pattern:
    // a manifest-baked `http://127.0.0.1/*` grant does NOT satisfy a
    // `*://127.0.0.1/*` query, so also accept the scheme-specific grant
    // — for THIS page's scheme only. Accepting either scheme let an
    // http-only grant pass the gate for an https page, and the run
    // then died at injection with the browser's raw permission error
    // instead of the Grant-access guidance this gate exists to give.
    if (await chrome.permissions.contains({ origins: [`*://${host}/*`] })) return true;
    let scheme = '';
    try { scheme = new URL(pageUrl || '').protocol.replace(':', ''); } catch {}
    if (scheme === 'http' || scheme === 'https') {
      return await chrome.permissions.contains({ origins: [`${scheme}://${host}/*`] });
    }
    if (await chrome.permissions.contains({ origins: [`http://${host}/*`] })) return true;
    return await chrome.permissions.contains({ origins: [`https://${host}/*`] });
  } catch {
    // A host that cannot form a pattern will fail injection anyway;
    // a valid pattern throwing means the check is unavailable — only
    // then fail open and let the injection attempt decide.
    return hostMatchPatterns(host).length > 0;
  }
}

// ensureContent: single-flight injection. Ping first (ct/ping, answered
// by the early listener even while the script is still loading); inject
// ONLY on a no-receiver failure, never blindly (Orion injection can hang
// forever). Scope gate: only allowed hosts (allow-all / whitelist) or
// hosts with a real grant get injected. Outcome is logged.
const ensureContentInflight = new Map(); // tabId -> Promise<boolean>
function ensureContent(tabId, opts = {}) {
  const existing = ensureContentInflight.get(tabId);
  if (existing) {
    // Joiner keeps its own failure semantics: a fire-and-forget inject
    // already in flight must not silently satisfy a run that needs the
    // script (throwOnFail) when that attempt fails/times out.
    return existing.then(ok => {
      if (!ok && opts.throwOnFail) throw new Error('content script injection timed out after 5s');
      return ok;
    });
  }
  const p = (async () => {
    try {
      const pong = await withTimeout(chrome.tabs.sendMessage(tabId, { type: 'ct/ping' }, { frameId: 0 }), MSG_TIMEOUT_MS, 'content ping');
      if (pong && pong.ok && !pong.loading) {
        if (opts.log !== false) diagPush('Content script already present on tab ' + tabId + ' — injection skipped.');
        return true;
      }
      if (pong && pong.ok && pong.loading) {
        // The IIFE is synchronous, so a ping can only observe
        // loading:true if a previous injection THREW mid-load and
        // __ctContentLoaded never set. Polling/returning true left a
        // half-loaded script in place forever; fall through and
        // re-inject (the loaded-guard allows it, early listener is
        // already registered once).
        diagPush('Content script half-loaded on tab ' + tabId + ' (loading flag stuck) — re-injecting.');
      }
    } catch (e) {
      const m = String((e && e.message) || e);
      if (/timed out/i.test(m)) {
        // Ping timeout is NOT proof of absence (Orion: script present but
        // busy/suspended). Injecting on top hangs the same way and the
        // run then blamed the page ('no pictures'). Report not-ready;
        // the run falls back to a direct inventory attempt.
        diagPush('Content ping timed out on tab ' + tabId + ' — script may be present but not answering; not injecting on top.');
        if (opts.throwOnFail) throw new Error('content script did not answer ping (timed out after 5s)');
        return false;
      }
      if (!/receiving end|no receiver|could not establish|message port/i.test(m)) {
        diagPush('Content ping failed (' + m.slice(0, 80) + ') — not injecting.');
        return false;
      }
    }
    // Scope gate before injection.
    try {
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      const url = (tab && tab.url) || opts.url || '';
      const host = hostOf(url);
      if (host && /^https?:\/\//.test(url)) {
        const settings = await getSettings().catch(() => null);
        const allowed = settings && (settings.allowAllSites || isSiteAllowed(host, settings.siteWhitelist || []));
        if (!allowed && !(await hasPageHostAccess(host, url))) {
          diagPush('Content injection skipped — host not in scope: ' + host);
          return false;
        }
      }
    } catch {}
    try {
      await withTimeout(chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: CONTENT_SCRIPT_FILES }), MSG_TIMEOUT_MS, 'content script injection');
      diagPush('Content script injected on tab ' + tabId + '.');
      return true;
    } catch (e) {
      // Orion injection can complete AFTER the 5s race loses. Re-ping
      // once before declaring failure — a late-loaded script is usable.
      try {
        const pong2 = await withTimeout(chrome.tabs.sendMessage(tabId, { type: 'ct/ping' }, { frameId: 0 }), MSG_TIMEOUT_MS, 'content ping');
        if (pong2 && pong2.ok) { diagPush('Content script answered after injection timeout on tab ' + tabId + ' — continuing.'); return true; }
      } catch {}
      diagPush('Content injection failed on tab ' + tabId + ': ' + String((e && e.message) || e).slice(0, 100));
      if (opts.throwOnFail) throw e;
      return false;
    }
  })().finally(() => { ensureContentInflight.delete(tabId); });
  ensureContentInflight.set(tabId, p);
  return p;
}

function hostAccessError(host) {
  return new Error(
    `"${host}" is allowed but the extension has no access to it, so nothing can be translated. ` +
    `Open the extension popup on this site and click "Grant access".`);
}

// 2.3.15/1.7.15: Vivaldi auto-translate. The worker can miss
// tabs.onUpdated 'complete' on Vivaldi (it wakes after the page loaded),
// so the page-load listener alone never fires auto there. Fix: register
// the content script for the sites the user already allowed, so the
// browser injects it on page load by itself — the script then wakes the
// worker with ct/auto-start. Registration uses only origins the user
// granted (whitelist hosts, or <all_urls> when allow-all is on): no new
// permission is requested, and a site typed into Settings without a
// grant is skipped (registration needs the host permission).
// registerContentScripts persists across restarts. Sync runs at
// background load, on settings changes, and when the popup/Settings ask
// for it (ct/sync-auto-start) right after a grant, so a reload after
// allowing a site already has the script. Guarded: old Firefox (<128)
// has no registerContentScripts and Orion's layer may not — a missing
// API just means the old behavior. Always unregister-then-register, so
// a removed site or a toggled allow-all cannot leave a stale script.
const AUTO_START_SCRIPT_ID = 'ct-auto-start';
// Match patterns for one whitelisted host, validated before they reach
// registerContentScripts / contextMenus: that API validates the WHOLE
// matches array as one call, so one invalid pattern (a subdomain
// wildcard over an IP literal or a public suffix, an unbracketed IPv6
// host, a malformed entry typed in Settings) rejects the entire
// registration and the auto-start script ends up on NO page — the
// previously working registration is already unregistered by then.
// Same guards as imageHostOrigins (site-access.js): no wildcard for IP
// literals or public suffixes, IPv6 bracketed. Returns [] for an entry
// that cannot form a valid pattern at all; the caller logs the skip.
function hostMatchPatterns(host) {
  let h = String(host || '').trim().toLowerCase();
  if (!h) return [];
  // IPv6 literal (bracketed or not): exact host only, bracketed.
  const bare6 = h.startsWith('[') && h.endsWith(']') ? h.slice(1, -1) : h;
  if ((bare6.match(/:/g) || []).length >= 2) {
    return /^[0-9a-f:.]+$/.test(bare6) ? [`*://[${bare6}]/*`] : [];
  }
  h = h.replace(/\.$/, ''); // a trailing dot is the same host
  // IPv4 literal: exact host only — subdomains of an IP cannot exist,
  // and `*://*.192.168.1.5/*` is not a valid pattern.
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) {
    return h.split('.').every(o => Number(o) <= 255) ? [`*://${h}/*`] : [];
  }
  // Hostname: dot-separated labels of letters/digits/hyphens/
  // underscores, no label starting or ending with a hyphen — the
  // same label rule as isValidHost in shared/site-access.js, which
  // accepts underscore labels (real intranet/CDN hostnames use
  // them). Without the underscore here, a site-access-valid
  // underscore host got a grant but no content-script registration
  // or menu pattern. Anything else (spaces, slashes, a scheme or
  // port typed into Settings, a wildcard) cannot form a match
  // pattern and is skipped instead of poisoning the whole call.
  if (!/^[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?(\.[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?)*$/.test(h)) return [];
  // A bare public suffix (co.uk, github.io) or a single label
  // (localhost) gets the exact host only: a wildcard over a public
  // suffix would cover every site under it and exceeds any grant the
  // options page would request, so the whole registration would fail.
  if (!h.includes('.') || isPublicSuffix(h)) return [`*://${h}/*`];
  return [`*://${h}/*`, `*://*.${h}/*`];
}
// Serialized: concurrent syncs (worker wake + settings change + grant
// handler) used to interleave read/unregister/register, so a sync that
// read the OLD settings could unregister the newer registration and
// put the stale matches back — a removed site kept the script, or a
// newly allowed site had none, until some later sync happened to run.
// Each sync now queues behind the previous one and re-reads settings
// when it actually runs, so the last sync always wins with fresh data.
let syncAutoStartChain = Promise.resolve();
function syncAutoStartRegistrations() {
  const run = syncAutoStartChain.then(() => syncAutoStartRegistrationsInner());
  syncAutoStartChain = run.catch(() => {});
  return run;
}
async function syncAutoStartRegistrationsInner() {
  try {
    const sc = chrome.scripting;
    if (!sc || typeof sc.registerContentScripts !== 'function') return;
    const settings = await getSettings();
    const matches = [];
    let allowAllGranted = false;
    if (settings.allowAllSites) {
      try { allowAllGranted = await chrome.permissions.contains({ origins: ['<all_urls>'] }); } catch {}
      if (allowAllGranted) matches.push('<all_urls>');
    }
    if (!allowAllGranted) {
      // Allow-all on but its grant revoked outside the extension:
      // fall back to the individually granted whitelist sites instead
      // of unregistering everywhere (SW-A M2).
      for (const host of (settings.siteWhitelist || [])) {
        if (!host) continue;
        const patterns = hostMatchPatterns(host);
        if (!patterns.length) {
          // One bad entry must not kill registration for every site:
          // skip it, name it once, register the rest.
          diagPushOnce('Content-script registration: skipped invalid site entry "' + String(host).slice(0, 60) + '" — it cannot form a match pattern').catch(() => {});
          continue;
        }
        let ok = false;
        try { ok = await chrome.permissions.contains({ origins: [patterns[0]] }); } catch {}
        if (ok) matches.push(...patterns);
      }
    }
    // Duplicate patterns (the same host listed twice, a parent and its
    // subdomain) carry no meaning and may reject the whole call on
    // some browsers — register each pattern once.
    const uniqueMatches = [...new Set(matches)];
    // Skip the unregister/register when the live registration already
    // has exactly these matches: every sync used to open a no-script
    // window, and a navigation landing in it got no injection.
    if (typeof sc.getRegisteredContentScripts === 'function') {
      try {
        const existing = await sc.getRegisteredContentScripts({ ids: [AUTO_START_SCRIPT_ID] });
        const cur = existing && existing[0];
        const curMatches = (cur && Array.isArray(cur.matches)) ? [...cur.matches].sort() : null;
        if (curMatches && cur.allFrames === true && JSON.stringify(curMatches) === JSON.stringify([...uniqueMatches].sort())) return;
      } catch {}
    }
    try { await sc.unregisterContentScripts({ ids: [AUTO_START_SCRIPT_ID] }); } catch {}
    if (!uniqueMatches.length) {
      // 2.4.48: sites are configured but no host grant backs them —
      // the auto-start script is then on NO page and every content
      // trigger is dead, with no trace (the 2.4.47 log's shape).
      // Name it once; the timestamp separates a fresh-install
      // transient from a standing break.
      if (settings.allowAllSites || (settings.siteWhitelist || []).some(Boolean)) {
        diagPushOnce('Content-script registration: no matches — host grant missing, auto-start script is on no page').catch(() => {});
      }
      return;
    }
    // Paths are extension-root-relative for registerContentScripts (unlike
    // executeScript on Firefox, which resolves relative to the calling
    // page — hence the two CONTENT_SCRIPT_FILES variants).
    // 2.4.28: log a registration failure — if this fails, the content
    // script is on NO page and the auto-start trigger is dead everywhere
    // with no trace. The outer catch swallows it silently otherwise.
    try {
      await sc.registerContentScripts([{
        id: AUTO_START_SCRIPT_ID,
        matches: uniqueMatches,
        js: ['src/content/content.js'],
        // Drive preview picture lives in viewer iframe; top-frame
        // only script replaced thumbnail behind it, preview unchanged
        // (James, 2026-12-28). Auto-start stays top-frame guarded.
        allFrames: true,
        // document_end, not document_idle: the auto-start must fire as soon
        // as the DOM is parsed, not after the browser goes idle (on an
        // image-heavy reader page 'idle' can be seconds after the main
        // picture is visible). The pipeline force-loads images itself, so
        // starting early is safe.
        runAt: 'document_end',
      }]);
    } catch (e) {
      try { diagPush('Content-script registration failed: ' + String((e && e.message) || e).slice(0, 120)); } catch {}
      return;
    }
  } catch {}
}

// ---------------------------------------------------------------- state
const runs = new Map();          // runId -> {cancelled, tabId, stage, startedAt, lastProgressAt, seq}
// Swept wedged runs (re-audit M1): sweepStaleRuns deletes the runs
// entry so no live-run guard, pill, menu or persisted record can be
// held by it — but the pipeline itself may still be parked in a
// non-abortable await and revive later. Deleting the entry alone
// made every later cancellation read "not cancelled", so the
// revived run could render over its replacement, count quota, and
// surface its late failure as a real error. The tombstone keeps
// exactly the cancellation classification (userCancelled /
// branchError / pageUrl) until runPipeline's finally settles and
// deletes it. Bounded: at most 128 tiny entries, oldest evicted —
// a run reviving after 128 further wedges loses its tombstone,
// the accepted cost of the bound. A separate map (not a kept runs
// entry) so setProgress/persistDiagStage/foreground scans keep
// seeing no entry and cannot resurrect its record or pill.
const sweptRunTombstones = new Map(); // runId -> {at, userCancelled, branchError, pageUrl}
function noteSweptRun(runId, r) {
  sweptRunTombstones.set(runId, {
    at: Date.now(),
    userCancelled: true,
    branchError: (r && r.branchError) || null,
    pageUrl: (r && r.pageUrl) || '',
  });
  while (sweptRunTombstones.size > 128) {
    sweptRunTombstones.delete(sweptRunTombstones.keys().next().value);
  }
}
// The cancellation-classification record for a run: its live entry,
// or its swept tombstone once the entry is gone.
function runCancelState(runId) {
  return runs.get(runId) ||
    ((typeof sweptRunTombstones !== 'undefined') ? sweptRunTombstones.get(runId) : undefined);
}
let currentRun = null;           // {runId, stage, progress} | null
let currentRunSeq = 0;           // seq of the run that owns currentRun
let runSeq = 0;                  // ensures runId uniqueness within the same millisecond
// ML op(s) in flight per run, for the persisted run record's mlType.
// The parallel translate/mask branches tick setProgress with their own
// stage names while inpaint ML is still running; a stage change alone
// must not clear mlType then (a death in that window read as non-ML:
// no degraded resume). persistRunRecord consults this map, and the
// last endMlTypeInFlight clears mlType explicitly.
const mlTypeInFlight = new Map(); // runId -> {type, at, count}
function beginMlTypeInFlight(runId, type) {
  const cur = mlTypeInFlight.get(runId);
  if (cur) { cur.count++; cur.type = type; cur.at = Date.now(); }
  else mlTypeInFlight.set(runId, { type, at: Date.now(), count: 1 });
  // Persisted heartbeat + ML dispatch info: if the process dies in
  // this call, the run record names the exact ML op it died in.
  try {
    const t = runs.get(runId)?.tabId;
    if (t != null) persistRunRecord(runId, t, persistedStageByRun.get(runId) || 'ml',
      { mlType: type, mlAt: Date.now() });
  } catch {}
}
// Bracket form for ML work that does not go through callMlChecked
// (GPU inpaint): same mlType lifetime, parallel-branch safe.
async function withMlTypeInFlight(runId, type, fn) {
  beginMlTypeInFlight(runId, type);
  try { return await fn(); } finally { endMlTypeInFlight(runId); }
}
function endMlTypeInFlight(runId) {
  const cur = mlTypeInFlight.get(runId);
  if (!cur) return;
  if (--cur.count > 0) return;
  mlTypeInFlight.delete(runId);
  // Clear explicitly, so a later death is not blamed on this finished
  // op. Only while the run entry is still live: persisting after
  // clearRunRecord would resurrect a record for a finished run.
  try {
    const t = runs.get(runId)?.tabId;
    if (t != null) persistRunRecord(runId, t, persistedStageByRun.get(runId) || 'ml',
      { mlType: '', mlAt: 0 });
  } catch {}
}
// 2.4.31: a run whose pipeline never settles (wedged ML call, dead
// worker) stays in the map forever, and every live-run guard treats it
// as still going — auto-translate skips, the menu stays grayed out,
// the popup stays disabled. A healthy run reports progress at least
// every couple of minutes (the longest ML call caps at 120s and ticks
// on completion; the model wait ticks 'downloading' on each loop), so
// a run with no progress update for 5 minutes is dead. The guards
// below ignore such entries; the next run start cancels the wedged
// run first (cancelRunsForTab), so it cannot finish on top of the new
// run. Missing timestamp = not stale (fail open).

// A swept run stays cancelled (tombstone above) until its pipeline
// settles. typeof guard keeps extracted copies of this line
// runnable in sandboxes with no tombstone map.
const isCancelled = runId => !!runs.get(runId)?.cancelled ||
  ((typeof sweptRunTombstones !== 'undefined') && sweptRunTombstones.has(runId));
// 2.4.31: staleness bound (see the RUN_STALE_MS comment above). A run
// with no progress update for over 5 minutes is dead and must not
// block a later run, the menu, or the popup.
// 2.4.35 (T1-12): except a run inside a live bounded ML wait — on the
// Firefox in-process fallback, WASM runs on the same thread that owns
// withLivenessBeat's setInterval, so the beat cannot tick while the op
// runs and lastProgressAt goes stale even though ML is progressing.
// isMlWaitLive (ml-bridge.js) reports exactly that bounded wait; such
// a run is not stale, whatever its lastProgressAt says. A wedged run
// passes its wait deadline and becomes stale-eligible again. The run
// id is resolved by identity from the runs map, so the single-arg
// signature stays as it was (existing harness tests extract this
// function by that text and eval it standalone). The typeof guards
// keep the extracted copy working in a sandbox with no runs map or
// ml-bridge in scope: with no wait state visible there is nothing to
// exempt, and the predicate degrades to the old behaviour.
const RUN_STALE_MS = 5 * 60 * 1000;
function isRunStale(r) {
  if (!r || !r.lastProgressAt || Date.now() - r.lastProgressAt <= RUN_STALE_MS) return false;
  try {
    if (typeof runs !== 'undefined' && typeof isMlWaitLive === 'function') {
      for (const [id, v] of runs) {
        if (v === r && isMlWaitLive(id)) return false;
      }
    }
  } catch { /* standalone extraction: no wait state visible */ }
  return true;
}
function checkCancelled(runId) {
  if (isCancelled(runId)) throw Object.assign(new Error('cancelled'), { cancelled: true });
}

// Long tiled inpaints report per-tile progress straight into the run's
// progress bar. Firefox runs the ML host in-process in this same page
// (background-ff.js); Chrome's offscreen document forwards its reports here
// via ML_INPAINT_PROGRESS (see offscreen-progress.js). Each run registers
// its own updater below.
globalThis.__ctInpaintProgress = (runId, frac) => {
  try {
    const r = runs.get(runId);
    if (r && typeof r.onInpaintProgress === 'function') r.onInpaintProgress(frac);
  } catch { /* progress must never break the pipeline */ }
};

// ML call that honours cancellation: if the ML host aborted the work because
// the run was cancelled (ML_CANCEL), surface the quiet 'cancelled' shape
// instead of a scary host error.
async function callMlChecked(runId, msg) {
  // mlType stays live across this call's retries (begin/end bracket
  // the whole checked call, not each attempt).
  beginMlTypeInFlight(runId, msg.type);
  try {
    // tabId rides along so the alarm backup (ml-bridge.js) can tell the
    // tab's pill the run failed even if this worker died mid-call.
    return await callMl(msg, { tabId: runs.get(runId)?.tabId });
  } catch (e) {
    checkCancelled(runId);
    // OOM retry only when memory was actually freed (worker killed).
    if (e && e.mlFreed && /out of memory/i.test(String(e.message || ''))) {
      diagPush('ML out of memory (' + msg.type + ') — host freed, retrying once on a fresh host.');
      try { return await callMl(msg, { tabId: runs.get(runId)?.tabId }); }
      catch (e2) { checkCancelled(runId); throw e2; }
    }
    // Retry once on an ML timeout: the host was restarted automatically,
    // so a transient stall (hung WASM session) can succeed on a second
    // attempt. The retry gets attempt 2, so its output keys are namespaced
    // and cannot clobber the timed-out call's late completion. Other
    // errors are not retried — they are likely persistent, and a retry
    // would only double the wait.
    if (e && e.mlTimeout && e.mlHostReset) {
      // Retry only when the host was actually reset — retrying into a
      // still-hung shared host just queues behind the hung op.
      diagPush(`ML call timed out (${msg.type}) — host reset, retrying once.`);
      try {
        return await callMl(msg, { tabId: runs.get(runId)?.tabId });
      } catch (e2) {
        checkCancelled(runId);
        throw e2;
      }
    }
    throw e;
  } finally {
    endMlTypeInFlight(runId);
  }
}

// 2.4.32 (T1-2): liveness heartbeat for one long ML await. A single
// OCR/inpaint ML call can stay silent for 120s + one 120s retry = 240s
// — most of the 5-minute staleness bound — with ticks only at
// completion, and a concurrent pre-translate job's ML call can queue
// ahead of it, pushing the silence past the bound. Re-stamping the
// same stage/frac every 60s proves the run is still awaiting that
// call. The await itself is bounded by callMlChecked (it throws after
// the second timeout), so the heartbeat can never mask a genuinely
// wedged run — it only covers the known-bounded wait. withLivenessBeat
// starts the beat before fn() runs and stops it in a finally, so a
// throw or cancel can never leak the interval.
// 2.4.35 (T1-12): the "bounded" claim above is FALSE on the Firefox
// in-process fallback — WASM runs on the same thread that owns this
// setInterval, so the tick cannot fire while the op runs. The beat
// still works on the worker/Chrome paths; on the in-process path the
// staleness guard itself exempts the run instead (isRunStale consults
// isMlWaitLive, ml-bridge.js), so a live in-process run is never
// declared dead for a silence the beat could not have prevented.
function startLivenessBeat(tick) {
  const id = setInterval(() => { try { tick(); } catch {} }, 60000);
  return () => { try { clearInterval(id); } catch {} };
}
async function withLivenessBeat(tick, fn) {
  const stop = startLivenessBeat(tick);
  try {
    return await fn();
  } finally {
    stop();
  }
}

// 2.4.35 (T1-17): silent liveness stamp — updates lastProgressAt WITHOUT
// sending progress (no pill churn, no persisted stage write). For waits
// where re-sending the same progress would be noise (model preload, the
// permission prompt) or where no progress function is in scope. Same
// masking rule as withLivenessBeat: only wrap known-bounded waits, so the
// stamp can never hide a genuinely wedged run.
const heartbeatPersistAt = new Map();
function touchRun(runId) {
  const r = runs.get(runId);
  if (!r) return;
  r.lastProgressAt = Date.now();
  // Persisted heartbeat (throttled 60s): orphan recovery can tell a run
  // that died seconds ago from one dead for an hour.
  const last = heartbeatPersistAt.get(runId) || 0;
  if (r.tabId != null && Date.now() - last >= 60000) {
    heartbeatPersistAt.set(runId, Date.now());
    persistRunRecord(runId, r.tabId, persistedStageByRun.get(runId) || 'run');
  }
}

// Shared abort sequence for a single run: mark cancelled, abort in-flight
// translation network requests, and kill the Firefox translate worker.
// cancelRunsForTab (tab-scoped, below) and the CANCEL_RUN handler (popup
// Cancel button) both use this so cancellation is complete on every path.
function abortRunResources(id, r, opts = {}) {
  if (opts.quietPill) r.quietCancelPill = true; // navigation cancel: no Cancelled pill on the destination page
  r.cancelled = true;
  // Deliberate drop (Cancel button or superseded run): its later errors
  // must stay quiet. Distinct from the branch-dead abort below, whose
  // original failure must still surface (see branchError).
  r.userCancelled = true;
  // Abort in-flight translation network requests immediately instead of
  // waiting for the stage boundary.
  try { r.abortController?.abort(); } catch {}
  // Firefox: translation runs on a Web Worker — terminate it now instead
  // of waiting for completion or the 60s backstop. The stored killer
  // also rejects the pending promise so `await translateP` doesn't hang.
  try { r.killTranslateWorker?.(Object.assign(new Error('cancelled'), { cancelled: true })); } catch {}
  try { r.translateWorker?.terminate(); } catch {}
  // Also stop in-flight ML work now instead of waiting for the stage to
  // finish (up to 120s for inpaint). See ml-bridge cancelMlForRun: the
  // flag is broadcast to every host, and the worker is terminated when
  // no other run shares it.
  try { cancelMlForRun(id); } catch {}
  // GPU1: the GPU worker is likewise a separate Worker instance, not
  // covered by cancelMlForRun's shared-worker broadcast — terminate
  // it too (reclaims GPU buffers; cancel never falls back to WASM).
  try { cancelGpuInpaint(id); } catch {}
  // GPU1-Chrome: the Chrome GPU worker is owned by the offscreen
  // document, not by this worker — cancel it too (ML_CANCEL to the
  // doc stops the run's GPU loop but keeps the shared worker alive
  // for the next run; the ML_CANCEL broadcast below does the same;
  // both are idempotent).
  try { cancelChromeGpuInpaint(id); } catch {}
}

async function cancelRunsWhere(pred, opts = {}) {
  const ids = [];
  for (const [id, r] of runs) {
    if (pred(r)) {
      abortRunResources(id, r, opts);
      ids.push(id);
    }
  }
  for (const id of ids) {
    // 2.4.22 (SW-A-5): fire-and-forget — awaiting a 90s-timeout ML_CANCEL
    // per run, in sequence, stalled Cancel/navigation for up to 90s per
    // run when the ML host is wedged (exactly when cancel matters).
    // abortRunResources above already issued the cancellation.
    try { callMl({ type: MSG.ML_CANCEL, runId: id }).catch(() => {}); } catch { /* host may be down */ }
  }
  return ids.length;
}

async function cancelRunsForTab(tabId) {
  return cancelRunsWhere(r => r.tabId === tabId);
}

// One tab at a time (2.3.85, James): cancel the foreground runs on every
// tab except this one. The pre-translate job is never touched — its runs
// entry carries tabId null on purpose, and this predicate skips null.
async function cancelRunsForOtherTabs(tabId) {
  return cancelRunsWhere(r => r.tabId !== null && r.tabId !== undefined && r.tabId !== tabId);
}

// One tab at a time (2.3.85, James): is a foreground run in flight on this
// tab / on another tab? A run counts as foreground when it has a real tab
// id — the pre-translate job's runs entry carries tabId null, so it never
// counts here (it is a background job, not a pipeline the user is
// watching). Cancelled runs stay in the map until their finally deletes
// them, so they are excluded. Finished runs are already deleted by their
// finally. When tabId is unknown (null), any foreground run counts as this
// tab's — the old behaviour, fail open.
// Wedged-run cleanup (SW-A M5): guards ignored a stale run but never
// removed it — its keep-alive port/alarm, persisted record and pixel
// payloads were held for the worker's lifetime, and a late settle
// wrote progress/errors over the run that replaced it. The first
// guard to declare a foreground run stale now aborts and deletes it;
// its late ticks then find no entry and cannot own currentRun. The
// tombstone (noteSweptRun) keeps it cancelled for render, quota
// and error classification if its pipeline revives (re-audit M1).
// Pre-translate entries (tabId null) are exempt: they report no
// progress ticks, so silence is not evidence of a wedge there.
function sweepStaleRuns() {
  for (const [id, r] of [...runs]) {
    if (r.tabId === null || r.tabId === undefined || r.cancelled) continue;
    if (!isRunStale(r)) continue;
    diagPush('Cleaning up wedged run ' + id + ' (no progress for ' + Math.round((Date.now() - r.lastProgressAt) / 60000) + ' min).');
    try { abortRunResources(id, r); } catch {}
    try { keepAliveStop(id); } catch {}
    try { clearRunRecord(id); } catch {}
    // typeof guard: extracted-copy harnesses may lack the helper.
    if (typeof noteSweptRun === 'function') noteSweptRun(id, r);
    runs.delete(id);
    if (currentRun && currentRun.runId === id) { currentRun = null; currentRunSeq = 0; }
  }
}
function foregroundRunState(tabId) {
  sweepStaleRuns();
  let own = false, other = false;
  for (const [, r] of runs) {
    // 2.4.31: a run with no progress for over 5 minutes is wedged,
    // not live — it must not block another tab or this tab.
    if (r.cancelled || r.tabId === null || r.tabId === undefined || isRunStale(r)) continue;
    if (tabId == null) own = true;
    else if (r.tabId === tabId) own = true;
    else other = true;
  }
  return { own, other };
}

// ---------------------------------------------------------------- ML host (see ml-bridge.js)
// Chrome runs inference in an offscreen document; Firefox runs it in-process
// in the background page (no offscreen API there).

// ---------------------------------------------------------------- capture
// Capture resolution budget: scale by AREA, not max dimension. A maxDim cap
// crushes long strips (413x15402 -> 69x2560: text becomes undetectable mush
// and the re-render is blurry). 6.5MP keeps strips at full res while still
// bounding huge squares (8000x8000 -> 2560x2560, as before).
const CAPTURE_MAX_PIXELS = 2560 * 2560;
// Compressed-byte bound for one capture download: the pipeline only
// ever keeps CAPTURE_MAX_PIXELS of RGBA (4 bytes/px); a body larger
// than 16 bytes per kept pixel (4x the raw RGBA size) cannot be
// needed to produce that output, and reading it unbounded let a
// hostile/huge body OOM the worker before any pixel cap applied.
const CAPTURE_MAX_BYTES = CAPTURE_MAX_PIXELS * 16;
function bitmapToRGBA(bmp, maxPixels = CAPTURE_MAX_PIXELS) {
  const scale = Math.min(1, Math.sqrt(maxPixels / (bmp.width * bmp.height)));
  const w = Math.max(1, Math.round(bmp.width * scale));
  const h = Math.max(1, Math.round(bmp.height * scale));
  const canvas = makeCanvas(w, h);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(bmp, 0, 0, w, h);
  bmp.close();
  const img = ctx.getImageData(0, 0, w, h);
  // Alpha (SW-A L12): a transparent-background picture's RGB is lost
  // to premultiplication (transparent black), so detector/OCR read
  // dark text as black-on-black. Composite mostly-transparent pixels
  // toward white — the page background manga sits on. Opaque pixels
  // (the normal case) are untouched.
  const data = img.data;
  let alphaSum = 0, alphaN = 0;
  for (let i = 3; i < data.length; i += 64) { alphaSum += data[i]; alphaN++; }
  if (alphaN && alphaSum / alphaN < 250) {
    for (let i = 0; i < data.length; i += 4) {
      const a = data[i + 3] / 255;
      if (a < 1) {
        data[i] = Math.round(data[i] * a + 255 * (1 - a));
        data[i + 1] = Math.round(data[i + 1] * a + 255 * (1 - a));
        data[i + 2] = Math.round(data[i + 2] * a + 255 * (1 - a));
        data[i + 3] = 255;
      }
    }
  }
  return { rgba: img.data, w, h };
}
// Blank-capture test that does not condemn a legitimately near-black
// night scene (SW-A L12): a failed canvas read is uniformly black,
// a night scene still has bright pixels (stars, text, highlights).
// Blank = sampled max luminance at most 4/255.
function isBlankCapture(rgba) {
  let max = 0;
  for (let i = 0; i < rgba.length; i += 64) {
    const lum = 0.299 * rgba[i] + 0.587 * rgba[i + 1] + 0.114 * rgba[i + 2];
    if (lum > max) max = lum;
    if (max > 4) return false;
  }
  return true;
}
// Read a response body with a hard byte cap (SW-A M10 / SW-B M10):
// content-length is absent on chunked responses, so the cap must be
// enforced while streaming, not from the header. Returns a Uint8Array
// of at most maxBytes; throws when the body exceeds it (reader
// cancelled, so the rest is never downloaded into memory).
async function readResponseBytesCapped(res, maxBytes, truncate = false) {
  if (!res.body || typeof res.body.getReader !== 'function') {
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.length > maxBytes) {
      if (truncate) return buf.slice(0, maxBytes);
      throw new Error('response body too big (' + buf.length + ' bytes, cap ' + maxBytes + ')');
    }
    return buf;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) {
      try { await reader.cancel(); } catch {}
      if (!truncate) throw new Error('response body too big (over ' + maxBytes + ' bytes)');
      chunks.push(value.slice(0, value.length - (total - maxBytes)));
      total = maxBytes;
      break;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.length; }
  return out;
}
// Declared dimensions from the image header (PNG/GIF/JPEG/WebP), so a
// huge picture can be decode-resized to the capture cap instead of
// fully decoded first (SW-A M9: createImageBitmap allocated the full
// 30000x30000 bitmap before bitmapToRGBA's cap applied). Unknown
// formats return null and decode as before.
function imageHeaderDims(bytes) {
  try {
    const b = bytes;
    if (b.length >= 24 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) {
      const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
      return { w: dv.getUint32(16), h: dv.getUint32(20) };
    }
    if (b.length >= 10 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) {
      return { w: b[6] | (b[7] << 8), h: b[8] | (b[9] << 8) };
    }
    if (b.length >= 30 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
        b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) {
      const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
      const fmt = String.fromCharCode(b[12], b[13], b[14], b[15]);
      if (fmt === 'VP8X') return { w: 1 + (b[24] | (b[25] << 8) | (b[26] << 16)), h: 1 + (b[27] | (b[28] << 8) | (b[29] << 16)) };
      if (fmt === 'VP8L') {
        const bits = dv.getUint32(21, true);
        return { w: 1 + (bits & 0x3fff), h: 1 + ((bits >> 14) & 0x3fff) };
      }
      if (fmt === 'VP8 ') return { w: dv.getUint16(26, true) & 0x3fff, h: dv.getUint16(28, true) & 0x3fff };
      return null;
    }
    if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
      let i = 2;
      while (i + 9 < b.length) {
        if (b[i] !== 0xff) { i++; continue; }
        const marker = b[i + 1];
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          return { w: (b[i + 7] << 8) | b[i + 8], h: (b[i + 5] << 8) | b[i + 6] };
        }
        const len = (b[i + 2] << 8) | b[i + 3];
        if (len < 2) return null;
        i += 2 + len;
      }
    }
  } catch {}
  return null;
}
async function decodeImageBlobBounded(blob, maxPixels = CAPTURE_MAX_PIXELS) {
  if (blob.size > CAPTURE_MAX_BYTES) {
    throw new Error('image download too big (' + blob.size + ' bytes, cap ' + CAPTURE_MAX_BYTES + ')');
  }
  let dims = null;
  try { dims = imageHeaderDims(new Uint8Array(await blob.slice(0, 65536).arrayBuffer())); } catch {}
  if (dims && dims.w > 0 && dims.h > 0 && dims.w * dims.h > maxPixels) {
    const scale = Math.sqrt(maxPixels / (dims.w * dims.h));
    const tw = Math.max(1, Math.round(dims.w * scale));
    const th = Math.max(1, Math.round(dims.h * scale));
    try {
      const bmp = await createImageBitmap(blob, { resizeWidth: tw, resizeHeight: th, resizeQuality: 'high' });
      return bitmapToRGBA(bmp, maxPixels);
    } catch { /* resize decode unsupported/failed: plain decode below */ }
  }
  return bitmapToRGBA(await createImageBitmap(blob), maxPixels);
}

// Decode a data-URL image into RGBA pixels. The content script transports
// binary as data URL strings because raw ArrayBuffers are silently emptied
// by extension messaging (verified in both directions).
async function dataUrlToRGBA(dataUrl, maxPixels = CAPTURE_MAX_PIXELS) {
  // Bound the transported string before decoding it (base64 inflates
  // bytes by 4/3): a hostile/broken content reply must not OOM here.
  if (typeof dataUrl === 'string' && dataUrl.length > CAPTURE_MAX_BYTES * 4 / 3 + 1024) {
    throw new Error('image data too big (' + dataUrl.length + ' chars)');
  }
  const blob = await (await fetch(dataUrl)).blob();
  return decodeImageBlobBounded(blob, maxPixels);
}

// Parse a Retry-After header value (seconds or HTTP-date) into ms, or
// null when absent/unparseable. Local copy of the translators.js
// retryAfterMs logic: that helper is not exported, and translators.js
// belongs to another worker — do not import it here. Used for image-host
// 429s only.
function parseRetryAfterMs(headers) {
  if (!headers || typeof headers.get !== 'function') return null;
  const v = headers.get('Retry-After');
  if (v == null) return null;
  const s = String(v).trim();
  if (!s) return null;
  // Cap at a day (the model give-up TTL): a Retry-After date years
  // out used to park the host in the rate-limit map effectively
  // permanently for the worker's lifetime (SW-A L4).
  const cap = 24 * 60 * 60 * 1000;
  const secs = Number(s);
  if (Number.isFinite(secs) && secs >= 0) return Math.min(secs * 1000, cap);
  const t = Date.parse(s);
  if (Number.isFinite(t)) return Math.min(Math.max(0, t - Date.now()), cap);
  return null;
}
// Bound a host-failure map's size (SW-A L4): entries were checked by
// timestamp but never deleted, so in the long-lived Firefox
// background page they grew by one per distinct failing host
// forever. Insertion-order eviction past a few hundred hosts; the
// worst case is re-learning one host's failure.
function pruneHostMap(map, max = 500) {
  while (map.size > max) map.delete(map.keys().next().value);
}

// Image hosts that answered 429, in memory only: hostname -> timestamp ms
// until which the host is rate-limited. Set only from a real 429 (until
// its Retry-After, or the 5 s backoff when none was sent). Never set for
// 5xx, timeouts or decode failures.
const imageHostRateLimited = new Map();

// Name a fetch TypeError (no HTTP status exists): offline is offline, the
// rest is a network/CORS failure — never a grant problem, and never a
// server refusal.
function networkOrCorsError(e) {
  const offline = (typeof navigator !== 'undefined' && navigator.onLine === false);
  const msg = offline
    ? 'could not reach the image host — check the connection'
    : 'network/CORS failure (no HTTP status)';
  const err = new Error(msg + (e && e.message ? ': ' + String(e.message).slice(0, 60) : ''));
  err.isNetworkError = true;
  return err;
}

// Build the error for a non-2xx image response, with the HTTP status on
// it (.status) so callers can branch on 404/429 without parsing text.
// Reads a bounded slice of the error body (first 200 chars, tags
// stripped) into the DIAG log only — never shown to the user, and never
// the full page. A Cloudflare challenge page, a JSON error and a plain
// 404 page then read differently in the log instead of all being bare
// "HTTP <n>".
async function imageHttpError(res) {
  const st = res.status;
  let snippet = '';
  try {
    // Bounded prefix only: the full error body used to be loaded to
    // extract 200 chars — a huge challenge page OOMed the worker
    // instead of taking the clean HTTP path. 4KB covers the snippet
    // plus tag overhead.
    const text = new TextDecoder().decode(await readResponseBytesCapped(res, 4096, true).catch(() => new Uint8Array()));
    if (text) {
      const isHtml = /<!doctype html|<html/i.test(text.slice(0, 200));
      snippet = text.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
      if (st >= 500 && st < 600 && isHtml) snippet = 'server error page: ' + snippet;
    }
  } catch { /* body unreadable — status alone is enough */ }
  const cfRay = res.headers.get('cf-ray') || '';
  const ra = res.headers.get('retry-after');
  // The snippet exists so a pasted log can tell a Cloudflare
  // challenge from a plain 404 — log it (it was computed and thrown
  // away, SW-A M10).
  if (snippet || cfRay) {
    diagPush('  Image host answered HTTP ' + st + (cfRay ? ' (cf-ray ' + cfRay + ')' : '') +
      (ra ? ' retry-after ' + ra : '') + (snippet ? ': ' + snippet.slice(0, 160) : ''));
  }

  let msg;
  if (st === 404) msg = 'this image link no longer exists on the server (HTTP 404) — reload the page for a fresh link';
  else if (st === 429) msg = 'image host is rate-limiting (HTTP 429), retry later';
  else if (st === 401 || st === 403) msg = 'image download failed: HTTP ' + st;
  else if (st >= 400 && st < 500) msg = `server rejected this image URL (HTTP ${st})`;
  else msg = 'image download failed: HTTP ' + st;
  const e = new Error(msg);
  e.status = st;
  return e;
}

// Direct download of the page image (needs the host permission the popup
// requests on click). Full resolution, no viewport limits.
// Referrer strategy: try WITHOUT a Referer first, then with the page origin.
// Pages with `Referrer-Policy: same-origin` load their cross-origin images
// with NO Referer, and some hosts/WAFs 403 anything else; hosts with
// hotlink protection 403 requests with NO Referer. Trying both covers both
// kinds; only a 403 falls through to the next attempt.

// --- Private-host guard for background tabs (re-audit round 3) ---
// A background tab follows redirects itself; closing it when a
// private URL appears is too late, the GET already went out (and an
// intermediate private hop may never show as the tab URL at all).
// So the tab is created blank, declarativeNetRequest session rules
// scoped to that one tab block every private-host request before it
// is sent, and only then is the tab navigated. Rules are removed
// when the tab closes. Fail closed: no DNR API (or the rule install
// fails) means no tab read — an unguarded tab is exactly the hole
// this closes. Same-host rule (re-audit round 6): the tab may
// load/redirect within the exact source-page host (private name
// or split-DNS LAN hostname) via a higher-priority DNR allow
// rule for that host only; every cross-host private request
// stays blocked, whatever the source page is — a private page
// gets no blanket pass to other LAN devices.
//
// Permission shape (James 2026-12-23): plain declarativeNetRequest
// shows the install warning "Block content on any page" and cannot
// be optional. declarativeNetRequestWithHostAccess shows NO install
// warning (verified with getPermissionWarningsByManifest), but its
// rules only act when the extension has host access to the request
// URL (and initiator, except navigations). Verified headless: with
// the manifest localhost/127.0.0.1 grants it blocks a redirect into
// loopback, but NOT into router.local or a LAN IP (no host pattern
// can name private IP ranges — "http://192.168.*/*" is an invalid
// match pattern). So the guarded tab is only opened when the user
// has granted <all_urls> (allow-all-sites): then host access covers
// every private target and the rules are fully effective. Without
// that grant, no tab is opened for an unverified redirect — the
// picture fails soft with a clean error (no screenshot/scroll
// fallback: it was dead on auto/per-site paths and hijacked scroll),
// and pre-translate backs off. Security does not depend on the
// warning permission.
//
// DNS rebinding (re-audit rounds 5-6): DNR matches hostnames,
// not resolved IPs, so a public name resolving to 127.0.0.1
// passes every rule. Cross-host fetch hops carry
// targetAddressSpace:'public' (fetchWithRedirectGuard + content
// page fetches), which makes the browser refuse a private
// resolved address pre-send; same-host hops carry no pin, or an
// intended split-DNS LAN hostname would break. A tab navigation
// cannot carry that option, so the guarded tab additionally
// requires Chromium Local Network Access
// (hasChromiumLocalNetworkGuard), which blocks/prompts a
// cross-host navigation on a private resolved address —
// verified headless, 0 hits. Without it (Firefox, old Chromium)
// no tab opens at all: fail soft / page-context fetch, whose
// same-host rule + targetAddressSpace cover the resolved IP.
// The LNA + allow-all gates apply to same-host tabs too: DNR
// cross-host coverage needs host access to the private target.
// A same-host split-DNS tab navigation may itself be LNA-
// blocked — fail soft; direct same-host fetches still work.
let privateBlockRuleSeq = 0;
async function installPrivateBlockRules(tabId, sourceHost = '') {
  const dnr = chrome.declarativeNetRequest;
  if (!dnr || typeof dnr.updateSessionRules !== 'function') {
    throw Object.assign(
      new Error('background tab read refused: declarativeNetRequest unavailable, cannot guard redirects'),
      { status: 403, redirectUnverifiable: true, guardUnavailable: true });
  }
  // Unique ids per install: concurrent guarded tabs must not share
  // (removing one tab's rules must not unguard another). Session
  // rules die with the browser, so a leaked id only wastes a slot.
  const base = 100000000 + ((Date.now() % 1000000) * 100) + (privateBlockRuleSeq++ % 100);
  const filters = privateHostDnrRegexFilters();
  const allowFilter = sameHostDnrAllowRegexFilter(sourceHost);
  // resourceTypes: complete per-browser lists, tried most-complete
  // first (see privateBlockResourceTypeLists). One unknown enum value
  // rejects the whole atomic install, so a rejected attempt installed
  // nothing and the next list is safe to try. main_frame is in every
  // list: omitting resourceTypes would leave the navigation itself
  // unguarded in some browsers.
  let lastErr = null;
  for (const resourceTypes of privateBlockResourceTypeLists()) {
    const addRules = filters.map((regexFilter, i) => ({
      id: base + i,
      priority: 1,
      action: { type: 'block' },
      condition: {
        regexFilter,
        isUrlFilterCaseSensitive: false,
        tabIds: [tabId],
        resourceTypes,
      },
    }));
    if (allowFilter) addRules.push({
      id: base + filters.length,
      priority: 2, // exact source host wins over the block rules
      action: { type: 'allow' },
      condition: {
        regexFilter: allowFilter,
        isUrlFilterCaseSensitive: false,
        tabIds: [tabId],
        resourceTypes,
      },
    });
    try {
      await dnr.updateSessionRules({ addRules });
      return addRules.map(r => r.id);
    } catch (e) { lastErr = e; }
  }
  throw Object.assign(
    new Error('background tab read refused: private-host block rules could not be installed (' +
      String((lastErr && lastErr.message) || lastErr).slice(0, 120) + ')'),
    { status: 403, redirectUnverifiable: true, guardUnavailable: true });
}
async function removePrivateBlockRules(ruleIds) {
  if (!ruleIds || !ruleIds.length) return;
  try {
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: ruleIds });
  } catch { /* session rules clear on browser exit; a failed remove leaks only slots */ }
}
// Open url in a background tab with the private-host block installed
// BEFORE navigation. Returns {tabId, ruleIds}; caller closes the tab
// and removes the rules in its finally. Incognito is verified on the
// blank tab, before the URL is ever requested in it.
async function hasAllUrlsGrant() {
  try { return !!(await chrome.permissions.contains({ origins: ['<all_urls>'] })); }
  catch { return false; }
}
async function openGuardedTab(url, { incognito = false, sourceHost = '', beforeNavigate = null } = {}) {
  // Cross-host private target never opens, even in a guarded tab.
  if (isPrivateHost(hostOf(url) || '') && !isSameHost(hostOf(url), sourceHost)) {
    throw privateHostBlockedError('background tab read');
  }
  if (!hasChromiumLocalNetworkGuard()) {
    throw Object.assign(
      new Error('background tab read refused: redirect target could not be verified without Chromium local-network checks (HTTP 403)'),
      { status: 403, redirectUnverifiable: true, guardUnavailable: true });
  }
  if (!(await hasAllUrlsGrant())) {
    throw Object.assign(
      new Error('background tab read refused: redirect target could not be verified without the allow-all-sites grant (HTTP 403)'),
      { status: 403, redirectUnverifiable: true, guardUnavailable: true });
  }
  const tab = await chrome.tabs.create({ url: 'about:blank', active: false, ...(incognito ? { incognito: true } : {}) });
  if (!tab || tab.id == null) throw new Error('could not open background tab');
  const tabId = tab.id;
  let ruleIds = [];
  try {
    if (incognito) {
      let createdIncognito = false;
      try { const t = await chrome.tabs.get(tabId); createdIncognito = !!(t && t.incognito); } catch { createdIncognito = false; }
      if (!createdIncognito) throw new Error('could not open an incognito background tab for an incognito picture');
    }
    ruleIds = await installPrivateBlockRules(tabId, sourceHost);
    // The blank tab is already status 'complete': a load waiter
    // registered after navigation can resolve on that stale state
    // before the real page loads. Callers register their waiter
    // here, before the navigation starts.
    if (beforeNavigate) beforeNavigate(tabId);
    await chrome.tabs.update(tabId, { url });
    return { tabId, ruleIds };
  } catch (e) {
    await removePrivateBlockRules(ruleIds);
    await chrome.tabs.remove(tabId).catch(() => {});
    throw e;
  }
}
async function closeGuardedTab(tabId, ruleIds) {
  if (tabId != null) await chrome.tabs.remove(tabId).catch(() => {});
  await removePrivateBlockRules(ruleIds);
}


// Wait for a guarded tab's navigation to finish. Registered via
// openGuardedTab's beforeNavigate, so no event is missed. Resolves
// the final http(s) URL; rejects privateBlocked when the final URL
// is private (the DNR block stopped it — request never sent), an
// error-page error for non-http(s) finals, timeout, or cancel.
// A 'complete' only counts after a 'loading' was seen: the blank
// tab the guard starts from is complete before navigation begins.
function tabLoadWaiter(tabId, { sourceHost = '', timeoutMs = CAPTURE_TAB_TIMEOUT_MS, signal = null, what = 'background tab read' } = {}) {
  let settle;
  const promise = new Promise((resolve, reject) => {
    let done = false;
    let sawLoading = false;
    let timeout = null;
    const finish = (fn, v) => {
      if (done) return;
      done = true;
      clearTimeout(timeout);
      chrome.tabs.onUpdated.removeListener(listener);
      if (signal) { try { signal.removeEventListener('abort', onAbort); } catch {} }
      fn(v);
    };
    settle = finish;
    const onAbort = () => finish(reject, Object.assign(new Error('cancelled'), { cancelled: true }));
    if (signal) {
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    timeout = setTimeout(() =>
      finish(reject, new Error('timed out waiting for the tab to load')), timeoutMs);
    const checkLoaded = async () => {
      if (done || !sawLoading) return;
      let t = null;
      try { t = await chrome.tabs.get(tabId); } catch { return; }
      if (!t || t.status !== 'complete') return;
      const u = t.url || '';
      if (/^https?:\/\//i.test(u)) {
        if (isPrivateHost(hostOf(u) || '') && !isSameHost(hostOf(u), sourceHost)) {
          finish(reject, privateHostBlockedError(what));
          return;
        }
        finish(resolve, u);
        return;
      }
      if (u && u !== 'about:blank') {
        const e = new Error('the tab loaded an error page at ' + u.slice(0, 120));
        e.tabUrl = u;
        finish(reject, e);
      }
    };
    const listener = (id, changeInfo) => {
      if (id !== tabId) return;
      if (changeInfo.status === 'loading') sawLoading = true;
      if (changeInfo.status === 'complete') checkLoaded();
    };
    chrome.tabs.onUpdated.addListener(listener);
  });
  return { promise, cancel: () => settle && settle(() => {}, null) };
}

async function fetchImagePixels(url, referrer, opts = {}) {
  // Cancellation + overall deadline (SW-A M9): the run's abort signal
  // and the capture cap deadline ride in opts; Cancel used to wait
  // out every tier/retry (~50s) because nothing here checked it.
  const outerSignal = opts.signal || null;
  const deadline = opts.deadline || 0;
  // Budget text derived from the caller's cap (re-audit L2): the
  // deadline here is only the time LEFT in that cap, so a hardcoded
  // number goes wrong the moment the cap changes. No budgetMs, no
  // number claimed.
  const deadlineError = () => new Error(opts.budgetMs
    ? 'overall ' + Math.round(opts.budgetMs / 1000) + 's capture budget exhausted'
    : 'overall capture budget exhausted');
  const throwIfAborted = () => {
    if (outerSignal && outerSignal.aborted) throw Object.assign(new Error('cancelled'), { cancelled: true });
    if (deadline && Date.now() >= deadline) throw deadlineError();
  };
  // Cookie policy: never send the user's cookies to an arbitrary image host
  // (the 403-retry path can hit attacker-controlled URLs). `credentials:
  // 'include'` is only used when the image host is same-site with the page
  // (same eTLD+1 via baseDomain — covers the page's own CDN subdomains);
  // otherwise default to 'omit'. The request still mimics the page's <img>
  // via the image Accept header and referrer strategy, just without cookies.
  const imgHost = hostOf(url) || '';
  const pageHost = hostOf(referrer) || '';
  // Same-host rule: the source host is the run/job's immutable
  // start page (opts.sourceUrl), never the referrer/html base —
  // a redirect target must not grant itself private trust. A
  // private picture is allowed only on that exact host; the
  // localhost host permission exists for LM Studio, not for
  // cross-host page pictures.
  const sourceHost = hostOf(opts.sourceUrl) || '';
  if (isPrivateHost(imgHost) && !isSameHost(imgHost, sourceHost)) {
    throw privateHostBlockedError('image download');
  }
  const sameSite = !!imgHost && !!pageHost &&
    (imgHost === pageHost || baseDomain(imgHost) === baseDomain(pageHost));
  // Mimic the page's <img> load: image Accept header and the Priority
  // header browsers send on subresource image loads. (Sec-Fetch-Dest can't
  // be forged — fetch always sends `empty`, never `image` — so a strict bot
  // filter can still tell us apart.)
  const base = {
    credentials: sameSite ? 'include' : 'omit',
    headers: {
      Accept: 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8',
      Priority: 'i',
    },
  };
  const tries = [{ ...base, referrerPolicy: 'no-referrer' }];
  if (referrer) tries.push({ ...base, referrer, referrerPolicy: 'strict-origin-when-cross-origin' });
  // 2.2.12: each attempt has an 11s timeout (10x the measured normal
  // download, see CAPTURE_FETCH_TIMEOUT_MS). A server that accepts the
  // connection but never responds used to hang the run at "capture"
  // forever — and user Cancel could not interrupt it, because the hung
  // `await fetch` never resolves and `checkCancelled` is never reached.
  // No event exists: fetch has no progress or stall signal, so an
  // AbortController timer is the only way to bound it.
  // 429 in-run wait cap (5 s): a Retry-After at or under this is waited
  // out once, then the same attempt is retried once. A longer Retry-After
  // fails fast instead of stalling the run — the host is marked
  // rate-limited until that time. With no Retry-After, one 5 s backoff
  // then fail (no retry). 5 s is unverified (audit proposal), not a
  // measured recovery time.
  const RATE_LIMIT_WAIT_CAP_MS = 5000;
  // 5xx/408 retry wait (2 s — inside the audit's 2–5 s range; the exact
  // value is unverified, not measured).
  const TRANSIENT_RETRY_WAIT_MS = 2000;
  // Every wait respects the capture deadline as well as Cancel
  // (re-audit L2): a 429 backoff starting near the cap used to
  // overrun it by up to 5s. A wait truncated by the deadline
  // rejects with the deadline error instead of resolving into a
  // retry that has no budget left.
  const wait = ms => new Promise((resolve, reject) => {
    const left = deadline ? deadline - Date.now() : Infinity;
    if (left <= 0) { reject(deadlineError()); return; }
    const truncated = ms > left;
    const t = setTimeout(() => { cleanup(); if (truncated) reject(deadlineError()); else resolve(); }, Math.min(ms, left));
    const onAbort = () => { cleanup(); reject(Object.assign(new Error('cancelled'), { cancelled: true })); };
    const cleanup = () => { clearTimeout(t); if (outerSignal) { try { outerSignal.removeEventListener('abort', onAbort); } catch {} } };
    if (outerSignal) {
      if (outerSignal.aborted) { onAbort(); return; }
      outerSignal.addEventListener('abort', onAbort, { once: true });
    }
  });
  let lastErr = new Error('image download failed');
  // A host that rate-limited us recently fails fast without another
  // request — retrying into a 429 makes the limit worse.
  const rateHost = hostOf(url) || '';
  const limitedUntil = rateHost ? imageHostRateLimited.get(rateHost) : 0;
  if (limitedUntil && Date.now() >= limitedUntil) imageHostRateLimited.delete(rateHost); // expired: do not keep forever
  if (limitedUntil && Date.now() < limitedUntil) {
    throw Object.assign(new Error('image host is rate-limiting (HTTP 429), retry later'), { status: 429 });
  }
  for (let vi = 0; vi < tries.length; vi++) {
    const init = tries[vi];
    // One same-variant retry for transient failures (5xx/408, a 429 with
    // a short Retry-After, a truncated body, a network TypeError). The
    // flag is per referrer variant: the with-Referer variant is a
    // different request, not a retry of the no-Referer one.
    let retried = false;
    let fatal = null;
    while (true) {
      throwIfAborted();
      const ctrl = new AbortController();
      // Per-attempt timer is the smaller of the tier timeout and the
      // time left in the overall capture budget, so a tier starting
      // at 119s cannot run to ~170s.
      const attemptMs = deadline
        ? Math.max(1, Math.min(CAPTURE_FETCH_TIMEOUT_MS, deadline - Date.now()))
        : CAPTURE_FETCH_TIMEOUT_MS;
      const timer = setTimeout(() => { try { ctrl.abort(); } catch {} }, attemptMs);
      const onOuterAbort = () => { try { ctrl.abort(); } catch {} };
      if (outerSignal) outerSignal.addEventListener('abort', onOuterAbort, { once: true });
      try {
        // Redirects are followed hop by hop with a private-host
        // check on every hop (public page): a plain fetch would
        // follow a 302 into localhost unchecked.
        const res = await fetchWithRedirectGuard(url, { ...init, signal: ctrl.signal },
          { sourceHost, what: 'image download' });

        if (!res.ok) {
          lastErr = await imageHttpError(res);
          const st = res.status;
          if (st === 429) {
            const ra = parseRetryAfterMs(res.headers);
            if (ra != null && ra <= RATE_LIMIT_WAIT_CAP_MS && !retried) {
              retried = true;
              // Mark before waiting: if the deadline truncates the
              // wait, the host is still recorded rate-limited.
              if (rateHost) { imageHostRateLimited.set(rateHost, Date.now() + ra); pruneHostMap(imageHostRateLimited); }
              diagPush(`  Download rate-limited (HTTP 429) — waiting ${Math.round(ra / 1000)}s, then retrying once.`);
              await wait(ra);
              continue;
            }
            if (ra != null) {
              if (rateHost) { imageHostRateLimited.set(rateHost, Date.now() + ra); pruneHostMap(imageHostRateLimited); }
              diagPush(`  Download rate-limited (HTTP 429), wait ${Math.round(ra / 1000)}s is too long — failing fast.`);
            } else {
              diagPush('  Download rate-limited (HTTP 429), no wait time given — one 5s backoff, then failing.');
              if (rateHost) { imageHostRateLimited.set(rateHost, Date.now() + 5000); pruneHostMap(imageHostRateLimited); }
              await wait(5000);
            }
            fatal = lastErr;
            break;
          }
          if (st === 408 || (st >= 500 && st < 600)) {
            if (!retried) {
              retried = true;
              diagPush(`  Download failed (HTTP ${st}) — retrying once after ${TRANSIENT_RETRY_WAIT_MS / 1000}s.`);
              await wait(TRANSIENT_RETRY_WAIT_MS);
              continue;
            }
            // Retried once already: fall through to the next tier (the
            // error path / fallback tab), not the other referrer variant
            // — a server error will not clear with a different Referer.
            fatal = lastErr;
            break;
          }
          // 401 gets the same second referrer attempt as 403 (a
          // missing/incorrect Referer or cookie can cause 401 on some
          // hosts — unverified, so the attempt is cheap and safe).
          if (st === 401 || st === 403) break;
          // Permanent 4xx (400/404/414/...) and anything else: no retry,
          // no second referrer attempt.
          fatal = lastErr;
          break;
        }
        // 2xx: check Content-Type before spending the decode budget — an
        // HTML/JSON error page served as 200 fails here, not at decode.
        const ctype = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
        if (ctype && !/^image\//.test(ctype) && ctype !== 'application/octet-stream') {
          // 2.4.22 (SW-A-6): like 401/403, break to the next referrer
          // variant instead of failing outright — a host that answers the
          // no-Referer request with an HTML error page may serve the image
          // with a Referer.
          lastErr = Object.assign(new Error(`server returned ${ctype}, not an image`), { status: res.status });
          break;
        }
        const expectedLen = Number(res.headers.get('content-length') || 0) || null;
        // The body read shares the same 11s timeout: a server that sends
        // headers then stalls mid-body used to hang the run at
        // "capture-worker-fetch" forever — the old code cleared the timer
        // as soon as headers arrived, so res.blob() had no timeout at all.
        // Aborting the signal rejects the in-flight blob() read.
        // Bounded body read: content-length can lie or be absent
        // (chunked); the cap is enforced while streaming.
        let blob;
        try {
          const bytes = await readResponseBytesCapped(res, CAPTURE_MAX_BYTES);
          blob = new Blob([bytes], { type: ctype || 'application/octet-stream' });
        } catch (e) {
          if (outerSignal && outerSignal.aborted) throw Object.assign(new Error('cancelled'), { cancelled: true });
          lastErr = e; fatal = e; break;
        }
        if (!blob.size) {
          // 2.4.22 (SW-A-6): same as above — an empty body on this variant
          // must not forfeit the with-Referer attempt.
          lastErr = Object.assign(new Error('empty response body'), { status: res.status });
          break;
        }
        if (expectedLen && blob.size < expectedLen) {
          diagPush(`  Download cut off early (expected ${expectedLen} bytes, got ${blob.size}).`);
          if (!retried) { retried = true; continue; }
          fatal = Object.assign(new Error(`truncated response body (expected ${expectedLen} got ${blob.size})`), { status: res.status });
          break;
        }
        return { ...(await decodeImageBlobBounded(blob)), bytes: blob.size };
      } catch (e) {
        if ((e && e.cancelled) || (outerSignal && outerSignal.aborted)) {
          throw Object.assign(new Error('cancelled'), { cancelled: true });
        }
        if (e && e.name === 'AbortError') {
          // Timeout of try 1 must NOT forfeit try 2 (a stalled
          // no-Referer request must not lose the with-Referer attempt):
          // break to the next referrer variant instead of throwing.
          lastErr = Object.assign(new Error('image download timed out after ' + (CAPTURE_FETCH_TIMEOUT_MS / 1000) + 's'), { timedOut: true });
          break;
        }
        // A fetch TypeError is a network/CORS failure (no HTTP status).
        // Guard on the message so a TypeError from decode is not
        // misread as a network failure: Chrome says "Failed to fetch",
        // Firefox "NetworkError when attempting to fetch resource.",
        // Safari "Load failed".
        if (e instanceof TypeError && /failed to fetch|networkerror|network error|load failed/i.test(String((e && e.message) || ''))) {
          if (!retried) {
            retried = true;
            diagPush('  Download failed (network/CORS) — retrying once after 1s.');
            await wait(1000);
            continue;
          }
          // Retried once already: fail. The other referrer variant
          // would hit the same network/CORS failure, so it is not tried.
          lastErr = networkOrCorsError(e);
          fatal = lastErr;
          break;
        }
        // Anything else (decode failure, or a terminal error thrown
        // above): fail the fetch. A decode/empty-body failure after
        // bytes arrived never marks the host dead.
        lastErr = e;
        fatal = e;
        break;
      } finally {
        clearTimeout(timer);
        if (outerSignal) { try { outerSignal.removeEventListener('abort', onOuterAbort); } catch {} }
      }
    }
    if (fatal) throw fatal;
    // 401/403 only: wait 1 s before the second (with-Referer) attempt —
    // a WAF that just refused the no-Referer request may still be
    // deciding. This wait sits AFTER try 1 already failed, so the common
    // path (try 1 succeeds) never reaches it and is not slowed.
    if (vi + 1 < tries.length && lastErr && (lastErr.status === 401 || lastErr.status === 403)) {
      await wait(1000);
    }
  }
  throw lastErr;
}

// Pipeline input: the page's own picture — never a screenshot of the page.
// Tier 1a: pixels straight from the page canvas (works when the image host
// sends CORS headers). Tier 1b: download inside the page (content script),
// so the request carries the page's real referrer policy and cookies —
// exactly like the page's own <img> load. Tier 1c: background fetch of the
// image URL (needs the host permission the popup requests on click). If none
// can read the picture we throw an actionable error; there is no screenshot
// fallback.
// Multi-pic: at most this many pictures per run (James's old design used 50).
const MAX_IMAGES_PER_PAGE = 50;

// Session/page progress markers (long page, James): a picture that
// finished as no-text or failed is done FOR ORDERING on this page
// this session — not quota, not a cached translation, not
// permanently done. Without it, a head of >= 50 no-text/failed
// pictures (uncached, still untranslated) filled every run's cap
// and the tail was unreachable forever. pickRunImages skips settled
// pictures while unmarked ones remain, so continuation/manual
// batches reach the tail; a manual run retries failed pictures
// after the tail, and a settings change (backend/language/OCR/
// minimum) or a worker restart clears the markers, so a failed
// picture is retried on a later visit. Markers are by OCCURRENCE
// (createProgressMarkers in site-access.js): exact uid+identity
// first, leftover entries as a per-identity count pool, attempt
// order for >cap rotation — one settled showing of a repeated /
// identity-collapsed picture never settles every showing, and a
// re-attempted head moves behind the tail. 'done' entries record
// a translated finish's attempt order only. Bounded like the
// other session records: 20 pages, 100 batches per page.
const progressMarkers = createProgressMarkers({
  identityKey: (img) => progressMarkerPicKey(img),
  maxPages: 20,
  maxEntriesPerPage: 100 * MAX_IMAGES_PER_PAGE,
});
function progressMarkerPageKey(tabId, tabUrl) {
  const page = (typeof navIdentityOf === 'function') ? navIdentityOf(tabUrl || '') : String(tabUrl || '');
  return tabId + '|' + page;
}
function progressMarkerPicKey(img) {
  const src = (img && img.src) || '';
  // data: payload is the identity but far too big to key on; the
  // element uid is stable for the visit, which is the marker scope.
  if (/^data:/i.test(src)) return img && img.uid ? 'uid:' + img.uid : '';
  return src ? picIdentityKey(src) : '';
}
// Assign markers to one inventory's eligible occurrences (read-
// only). The caller stamps each picked picture's entry id so its
// outcome updates that same entry (count never grows per showing).
function assignProgressMarkers(tabId, tabUrl, images) {
  if (tabId == null || !tabUrl) return new Map();
  return progressMarkers.assign(progressMarkerPageKey(tabId, tabUrl), images);
}
// Returns true when this picture newly settled as no-text/failed —
// that is the continuation progress signal. Re-settling an already
// settled showing returns false (rotation, not progress).
function notePageProgress(tabId, tabUrl, img, kind) {
  if (!progressMarkerPicKey(img) || tabId == null || !tabUrl) return false;
  return progressMarkers.note(progressMarkerPageKey(tabId, tabUrl), img, kind);
}
function clearPageProgress(tabId, tabUrl, img) {
  if (tabId == null || !tabUrl) return;
  progressMarkers.clear(progressMarkerPageKey(tabId, tabUrl), img);
}
// Failed-marker proof for a done record, scoped to the CURRENT
// picture/inventory (round-2 slice D): the page bucket alone let
// one Drive picture's failed marker block a different picture's
// done record on the same tab (same folder URL), and a failed
// picture since removed from the page blocked the page record for
// the whole session. scopeImages = the current inventory's
// eligible occurrences, or the single current picture; undefined
// (scope unknown) keeps the whole-bucket check, fail-closed.
function pageHasFailedMarker(tabId, tabUrl, scopeImages) {
  if (tabId == null || !tabUrl) return false;
  return progressMarkers.hasFailed(progressMarkerPageKey(tabId, tabUrl), scopeImages);
}
function failedMarkerScope(picId, inventoryImages, manualSrc, manualUid) {
  if (picId) return [{ src: 'https://lh3.googleusercontent.com/u/0/d/' + picId }];
  if (Array.isArray(inventoryImages) && inventoryImages.length) return inventoryImages;
  if (manualSrc) return [{ src: manualSrc, uid: manualUid || '' }];
  return undefined;
}

// Inventory: every picture on the page worth translating, top to bottom.
// Manual send (right-click): this exact image, bypassing the minimum size.
// Otherwise the page's own inventory (ct/list-images), filtered by the
// minimum image size (displayed, the default — 500 — everywhere, James's
// order), capped at MAX_IMAGES_PER_PAGE. Returns {images, skipped, ignored}.
async function getPipelineImages(tabId, settings, tabUrl, opts = {}) {
  const manualSrc = opts.srcUrl || null;
  const manualUid = opts.uid || null;
  const minSize = settings.minImageSize ?? 460; // a deliberate 0 means no minimum, not the default
  if (manualSrc) {
    let info = null;
    let findFailed = false;
    try {
      const driveSrc = (typeof drivePicId === 'function' && drivePicId(manualSrc)) || /google(usercontent)?\.com/i.test(manualSrc || '') ||
        /drive\.google\.com/i.test(tabUrl || '');
      const vf = (!opts.drivePre && driveSrc && typeof driveViewerFrameFor === 'function') ? driveViewerFrameFor(tabId, manualSrc) : null;
      // Tap frame first (branch parity): right-click in the Drive
      // preview, grid thumbnail virtualized out — frame 0 alone
      // missed the picture the user just tapped. Same for a
      // non-Drive picture inside an iframe: the tap frame is where
      // the pressed picture lives, and frame 0 alone never found
      // it. Then the live viewer frame (Drive), then top, then an
      // identity-only broadcast (Drive; only a frame holding a
      // visible copy answers, so a miss cannot beat the holding
      // frame). A normal top-frame tap is attempts [0], unchanged.
      const attempts = [];
      for (const f of [opts.frameId, vf, 0]) {
        if (f != null && !attempts.includes(f)) attempts.push(f);
      }
      let r = null; let hiddenViewerInfo = null; let answered = false;
      for (const f of attempts) {
        r = await withTimeout(chrome.tabs.sendMessage(tabId,
          { type: 'ct/find-image-by-src', srcUrl: manualSrc, uid: manualUid, targetedFrame: true, ...(f !== 0 && f === vf ? { viewerOnly: true } : {}) },
          { frameId: f }), MSG_TIMEOUT_MS, 'find-image-by-src').catch(() => null);
        if (r) answered = true;
        if (r && r.image && f !== 0 && f === vf && r.viewerVisible === false) {
          // Hidden viewer copy: keep as fallback, a visible grid
          // copy wins (existing rule). A tapped non-Drive iframe
          // copy is the pressed picture itself — it wins at once,
          // hidden-tab visibility reading or not.
          hiddenViewerInfo = { ...r.image, frameId: f }; r = null; continue;
        }
        if (r && r.image) { info = { ...r.image, ...(f !== 0 ? { frameId: f } : {}) }; break; }
      }
      if (!info && driveSrc) {
        r = await withTimeout(chrome.tabs.sendMessage(tabId,
          { type: 'ct/find-image-by-src', srcUrl: manualSrc, uid: manualUid, identityOnly: true }),
          MSG_TIMEOUT_MS, 'find-image-by-src').catch(() => null);
        if (r) answered = true;
        if (r && r.image) {
          // Identity broadcast: the holding frame answered but its
          // frameId is not in the reply — frame UNKNOWN, never top.
          // Stamping the tap frame / leaving it absent sent render
          // to frame 0 while the picture lived in another frame
          // (round6 A1, branch parity: frameId null + frameUnknown).
          info = { ...r.image, frameId: null, frameUnknown: true };
        }
      }
      if (!info) info = hiddenViewerInfo || null;
      if (!info && r?.diag) diagPush(String(r.diag).slice(0, 700));
      if (!info && !answered) findFailed = true;
    }
    catch { info = null; findFailed = true; }
    if (!info || !info.src) {
      // A dead/timed-out content script is not "image removed" — name
      // it, like the inventory path does (SW-A L6).
      throw new Error(findFailed
        ? 'could not read the page\'s pictures — the content script did not answer (it may have timed out or the page reloaded)'
        : 'could not find that image on the page anymore — it may have been removed or the page reloaded');
    }
    // 2.4.47: log how the picture was matched. "by URL" on a menu tap
    // means the pressed picture's uid never reached the page (or its
    // element was gone) — the run then translated the visible copy
    // with that URL. A pasted log must show which path ran; the old
    // silent fallback is what let "run done, screen unchanged" hide.
    if (!opts.quiet) diagPush('Manual send: picture matched by ' + (info.match === 'uid' ? 'the pressed picture (uid)' : 'URL (visible copy)') + (manualUid && info.match !== 'uid' ? ' — the uid did not match any element' : ''));
    return { images: [info], skipped: [], ignored: 0, inventoryImages: [info], workCount: 1, inventoryTailEligible: 0, inventoryWindowOffset: 0, inventoryWindowHead: 0 };
  }
  let list = [], total = 0, unresolved = null, blockedBig = null;
  let listFailed = false;
  // Hosts of every big picture (for the run header) and any of them
  // missing host permission. Computed here, logged once in the run
  // header — not as a separate inventory line.
  let inventoryHosts = [], inventoryMissing = null; // null = unchecked (quiet poll); [] = checked, none missing
  let inventoryTailEligible = 0, inventoryWindowOffset = 0, inventoryWindowHead = 0; // round9 D1
  try {
    const claimPic = (typeof drivePicFromClaimUrl === 'function') ? drivePicFromClaimUrl(tabUrl || '') : '';
    let expectedDriveId = (typeof drivePicId === 'function') ? drivePicId(claimPic) : '';
    const isDriveTab = /drive\.google\.com/i.test(tabUrl || '');
    // A Drive preview claim is a preview run even when the claim URL
    // carries no parseable file id (token viewer URL): expectedDriveId
    // is '' then, and gating the no-grid rule on it let the inventory
    // fall back to the top frame and translate every grid thumbnail.
    // An auto run on Drive only reaches here from a preview claim
    // (folder auto is gated out), so auto Drive is preview-only too.
    // A manual page run (popup Translate) with the preview OPEN is a
    // preview run too: the preview is the screen, and the grid behind
    // it is 28 thumbnails below the minimum (James, 2026-12-30:
    // "no usable pictures, 28 below minimum" while preview open).
    // Proven live only — a closed preview keeps the grid inventory.
    let drivePreviewRun = isDriveTab && !opts.drivePre && (!!claimPic || !!opts.auto);
    // Round17 A: a manual no-claim proof must not bind the
    // stale lastDriveFileId. Flipping to a small token
    // preview left that id naming the PREVIOUS picture;
    // drivePreviewLive(token open) returned it, and the
    // inventory's proven small main was then ignored for a
    // synthetic fetch of the previous file (or, when the
    // registered frame conflicted, the run fell to the
    // grid). The candidate id is only a canvas/blob
    // fallback now: discover/inventory below bind the
    // proven current main (small included) and clear the
    // stale id when that main differs.
    const manualDriveProof = isDriveTab && !opts.drivePre &&
      !claimPic && !opts.auto;
    let manualCandidateId = '';
    let manualPreviewOpen = false;
    if (manualDriveProof && typeof drivePreviewLive === 'function') {
      manualCandidateId = (typeof lastDriveFileId !== 'undefined')
        ? (lastDriveFileId.get(tabId) || '') : '';
      const liveId = await drivePreviewLive(tabId, manualCandidateId)
        .catch(() => '');
      if (liveId) manualPreviewOpen = true;
    } else if (isDriveTab && !opts.drivePre && !drivePreviewRun &&
        typeof drivePreviewLive === 'function') {
      const lastId = (typeof lastDriveFileId !== 'undefined') ? (lastDriveFileId.get(tabId) || '') : '';
      const liveId = await drivePreviewLive(tabId, lastId).catch(() => '');
      // 'open' is a proven-open preview whose picture id is unknown
      // (token viewer URL): still a preview run — the viewer
      // inventory below serves its picture. Excluding 'open' sent
      // popup Translate to the grid behind the open preview.
      if (liveId) { if (liveId !== 'open') expectedDriveId = liveId; drivePreviewRun = true; }
    }
    let viewerFrame = (!opts.drivePre && isDriveTab && typeof driveViewerFrameFor === 'function')
      ? driveViewerFrameFor(tabId, manualDriveProof ? '' : (expectedDriveId || claimPic)) : null;
    // Round16 A: never-registered viewer (small token
    // preview below the claim floor) — discover it by
    // broadcast before giving up on the preview inventory.
    // Round17 A: manual discovery expects no id — expecting
    // the stale candidate refused the flipped viewer.
    if (viewerFrame == null && (drivePreviewRun || manualDriveProof) &&
        !opts.drivePre &&
        typeof discoverDriveViewerFrame === 'function') {
      viewerFrame = await discoverDriveViewerFrame(
        tabId, manualDriveProof ? '' : (expectedDriveId || claimPic))
        .catch(() => null);
      if (viewerFrame != null && manualDriveProof) manualPreviewOpen = true;
    }
    let r = viewerFrame != null ? await withTimeout(chrome.tabs.sendMessage(tabId, { type: 'ct/list-images', viewerOnly: true, minImageSize: minSize }, { frameId: viewerFrame }), DATA_TIMEOUT_MS, 'list-images').catch(()=>null) : null;
    // Round14 A1: an EMPTY inventory is not a bad viewer when
    // the reply still proves the current main picture
    // (viewerMainSrc, main-sized): a failed/hung token main
    // with thumbnails below the floor / not loaded / no
    // filmstrip lists nothing, and nulling r + forgetting the
    // frame here made the synthetic claim below unreachable —
    // "not ready" forever over a preview that is right there.
    // Empty with no main proof, and every other bad leg
    // (dead reply, hidden viewer, wrong file id), still
    // forgets the frame. Identity/fetchability of the named
    // main is judged by the synthetic branch below, which
    // throws on a flipped/canvas/blob main without losing
    // the frame record a retry needs.
    // Round15 A1: a below-minimum preview main (400x300
    // under 460) named under the content capture proof
    // (viewerMainSmall) is usable for a MANUAL run only —
    // manual bypasses the user minimum for the picture on
    // screen; auto still refuses it.
    let viewerMainSizeOk = !!(r &&
      (Math.max(r.viewerMainW || 0, r.viewerMainH || 0) >= minSize ||
       (!opts.auto && r.viewerMainSmall)));
    // Round17 A: inventory failed and the candidate proof
    // conflicted — broadcast discovery still proves the
    // preview open (or closed), so the run does not fall
    // to the grid behind an open preview on a timeout.
    if (manualDriveProof && (!r || r.ok !== true) &&
        typeof discoverDriveViewerFrame === 'function') {
      const found = await discoverDriveViewerFrame(tabId, '')
        .catch(() => null);
      if (found != null) {
        manualPreviewOpen = true;
        if (found !== viewerFrame) {
          // Stale registered frame: inventory the viewer
          // discovery just proved, not the candidate.
          viewerFrame = found;
          r = await withTimeout(chrome.tabs.sendMessage(tabId,
            { type: 'ct/list-images', viewerOnly: true, minImageSize: minSize },
            { frameId: viewerFrame }), DATA_TIMEOUT_MS, 'list-images')
            .catch(() => null);
          viewerMainSizeOk = !!(r &&
            (Math.max(r.viewerMainW || 0, r.viewerMainH || 0) >= minSize ||
             (!opts.auto && r.viewerMainSmall)));
        }
      }
    }
    // Round17 A: bind the proven current main for a manual
    // run (see manualDriveProof above). A main that differs
    // from the stale candidate clears that candidate from
    // both records; a token main binds by its src below
    // (expectedDriveId ''), a named main by its file id.
    // Round18 A1: no main proof (canvas/blob, failed or
    // absent inventory) must NOT bind the stale candidate
    // — it may name the previous picture. A proven-open
    // preview with no proven main stays a preview run
    // and fails not-ready below, never grid, never a
    // synthetic fetch of the candidate.
    if (manualDriveProof && r && r.ok === true &&
        r.viewerVisible !== false && r.viewerMainSrc &&
        viewerMainSizeOk) {
      const mainId = (typeof drivePicId === 'function'
        ? drivePicId(r.viewerMainSrc) : '') || r.viewerPicId || '';
      const differs = !!(manualCandidateId &&
        mainId !== manualCandidateId &&
        !(typeof sameDrivePic === 'function' && sameDrivePic(
          r.viewerMainSrc,
          'https://lh3.googleusercontent.com/u/0/d/' + manualCandidateId)));
      if (differs) {
        try {
          if (typeof lastDriveFileId !== 'undefined') {
            if (mainId) lastDriveFileId.set(tabId, mainId);
            else lastDriveFileId.delete(tabId);
          }
          if (typeof driveViewerFrames !== 'undefined' &&
              viewerFrame != null) {
            driveViewerFrames.set(tabId,
              { frameId: viewerFrame, picId: mainId, at: Date.now() });
          }
        } catch {}
      } else if (mainId) {
        try {
          if (typeof lastDriveFileId !== 'undefined') {
            lastDriveFileId.set(tabId, mainId);
          }
        } catch {}
      }
      expectedDriveId = mainId;
      drivePreviewRun = true;
    } else if (manualDriveProof && manualPreviewOpen) {
      drivePreviewRun = true;
      expectedDriveId = '';
    }
    const viewerEmptyProof = !!(r && r.ok === true && Array.isArray(r.images) &&
      !r.images.length && r.viewerVisible !== false && r.viewerMainSrc &&
      viewerMainSizeOk);
    let viewerBad = viewerFrame != null && (!r || r.ok !== true || !Array.isArray(r.images) || r.viewerVisible === false ||
      (expectedDriveId && r.viewerPicId && r.viewerPicId !== expectedDriveId) ||
      (!r.images.length && !viewerEmptyProof));
    // Round19 A1: a stale hidden/dead/wrong viewer was
    // forgotten and the run gave up in the SAME run —
    // no rediscovery, so an open preview behind the
    // stale frame threw not-ready (or synthetic-served
    // with the stale frame). Forget, discover the live
    // viewer by broadcast, and re-inventory it once.
    const viewerSmallProven0 = !!(r && r.ok === true &&
      Array.isArray(r.images) && !r.images.length &&
      r.viewerVisible !== false && r.viewerMainSrc &&
      r.viewerMainSmall);
    if (viewerBad && !viewerSmallProven0 &&
        (drivePreviewRun || manualDriveProof) && !opts.drivePre &&
        typeof discoverDriveViewerFrame === 'function') {
      const staleFrame = viewerFrame;
      if (typeof forgetDriveViewer === 'function') {
        forgetDriveViewer(tabId, staleFrame);
      }
      const found = await discoverDriveViewerFrame(
        tabId, manualDriveProof ? '' : (expectedDriveId || claimPic))
        .catch(() => null);
      if (found != null) {
        if (manualDriveProof) manualPreviewOpen = true;
        viewerFrame = found;
        r = await withTimeout(chrome.tabs.sendMessage(tabId,
          { type: 'ct/list-images', viewerOnly: true, minImageSize: minSize },
          { frameId: viewerFrame }), DATA_TIMEOUT_MS, 'list-images')
          .catch(() => null);
        viewerMainSizeOk = !!(r &&
          (Math.max(r.viewerMainW || 0, r.viewerMainH || 0) >= minSize ||
           (!opts.auto && r.viewerMainSmall)));
        // Bind the rediscovered viewer's proven main for
        // a manual run (same rule as the first inventory:
        // proven main binds, no proof never binds stale).
        if (manualDriveProof && r && r.ok === true &&
            r.viewerVisible !== false && r.viewerMainSrc &&
            viewerMainSizeOk) {
          const mainId = (typeof drivePicId === 'function'
            ? drivePicId(r.viewerMainSrc) : '') || r.viewerPicId || '';
          expectedDriveId = mainId;
          drivePreviewRun = true;
          try {
            if (typeof lastDriveFileId !== 'undefined') {
              if (mainId) lastDriveFileId.set(tabId, mainId);
              else lastDriveFileId.delete(tabId);
            }
            if (typeof driveViewerFrames !== 'undefined') {
              driveViewerFrames.set(tabId,
                { frameId: viewerFrame, picId: mainId, at: Date.now() });
            }
          } catch {}
        } else if (manualDriveProof && manualPreviewOpen) {
          drivePreviewRun = true;
          expectedDriveId = '';
        }
        const emptyProof2 = !!(r && r.ok === true &&
          Array.isArray(r.images) && !r.images.length &&
          r.viewerVisible !== false && r.viewerMainSrc &&
          viewerMainSizeOk);
        viewerBad = !r || r.ok !== true ||
          !Array.isArray(r.images) ||
          r.viewerVisible === false ||
          (expectedDriveId && r.viewerPicId &&
            r.viewerPicId !== expectedDriveId) ||
          (!r.images.length && !emptyProof2);
      }
    }
    if (viewerBad) {
      // Round16 A: an auto run refusing a proven small
      // main (empty inventory, viewerMainSmall) must not
      // forget the frame — the claim floor means nothing
      // re-registers it, and the manual run that could
      // serve it then found no viewer.
      const viewerSmallProven = !!(r && r.ok === true &&
        Array.isArray(r.images) && !r.images.length &&
        r.viewerVisible !== false && r.viewerMainSrc &&
        r.viewerMainSmall);
      if (!viewerSmallProven &&
          typeof forgetDriveViewer === 'function') {
        forgetDriveViewer(tabId, viewerFrame);
      }
      r = null;
    }
    if (viewerFrame != null && r && Array.isArray(r.images)) r.images.forEach(im => { im.frameId = viewerFrame; });
    if (!r && !drivePreviewRun) {
      r = await withTimeout(chrome.tabs.sendMessage(tabId, { type: 'ct/list-images', minImageSize: minSize }, { frameId: 0 }), DATA_TIMEOUT_MS, 'list-images');
    }
    if (r && (r.ok !== true || !Array.isArray(r.images))) {
      if (!drivePreviewRun) throw new Error('malformed inventory reply');
      r = null;
    }
    list = r ? r.images : [];
    // Preview run whose viewer inventory has no usable copy of the
    // preview picture (viewer frame lost, main picture canvas/blob,
    // only filmstrip/grid thumbnails listed — James 2026-12-30, both
    // "28 below minimum" and "preview not ready" on an open preview):
    // use the claim's full Drive picture in THIS run. Capture fetches
    // it by URL and render must still confirm the viewer, so a wrong
    // or closed preview fails at render with the true reason, never
    // as a grid/thumbnail run. No file id = nothing to fetch: only
    // then is "not ready" the true reason.
    if (drivePreviewRun) {
      const usable = expectedDriveId && list.some(im => im && im.src &&
        drivePicId(im.src) === expectedDriveId && Math.max(im.w || 0, im.h || 0) >= minSize);
      if (!usable) {
        if (!expectedDriveId) {
          // Token/no-file-id preview: nothing to fetch by id.
          // The picture this run may use is identity-bound to
          // ONE src: the claim's picture when a claim named it,
          // else the viewer main the inventory just proved
          // (manual Translate with the preview open: claimPic
          // is '' and expectedDriveId is '', round14 A2).
          // Round13 A1: a failed/hung token preview is excluded
          // from the inventory (incomplete / naturalWidth 0), so
          // only thumbnails listed and this branch threw "not
          // ready" forever — the claim had escaped content but
          // the run could not use it, unlike the file-id branch
          // below. Serve that src synthetic, guarded: the claim
          // only ever names the largest main element (content
          // claim gate: main-sized, failed or hung past the
          // wait — a thumbnail claim is impossible there), the
          // viewer inventory must still prove that same
          // main-sized element is the CURRENT preview
          // (viewerMainSrc identity + size, so a flipped/stale
          // claim and a below-floor auto minimum both refuse),
          // and the src must be a fetchable Google https URL
          // (a canvas/blob main still throws). Size/quota/
          // manual-auto gates downstream are the same as the
          // file-id synthetic list.
          // Round14 A3: a usable listed element is NOT proof
          // by size alone — with the main failed, the largest
          // usable element can be a DIFFERENT picture, and
          // fetching it burned quota and painted its
          // translation onto the preview. Listed copies must
          // identity-match the bound src; none matching +
          // bound src current = synthetic, never substitution.
          const boundPic = claimPic || (r && r.viewerMainSrc) || '';
          // Round15 A1: a listed copy of a small main must
          // BE the main element (its exact dims, and uid
          // when named) — a same-src filmstrip thumbnail
          // below the minimum is not the preview picture.
          const viewerPics = list.filter(im => im && im.src && boundPic &&
            (Math.max(im.w || 0, im.h || 0) >= minSize ||
             (!opts.auto && r && r.viewerMainSmall &&
              im.w === r.viewerMainW && im.h === r.viewerMainH &&
              (!r.viewerMainUid || im.uid === r.viewerMainUid))) &&
            typeof sameDrivePic === 'function' &&
            sameDrivePic(im.src, boundPic));
          const claimFetchable = (() => {
            try {
              const u = new URL(boundPic || '');
              return u.protocol === 'https:' &&
                /(?:^|\.)google(?:usercontent)?\.com$/i.test(u.hostname);
            } catch { return false; }
          })();
          const mainCurrent = !!(r && r.viewerMainSrc &&
            r.viewerVisible !== false && viewerMainSizeOk);
          const claimCurrent = !!(claimPic && mainCurrent &&
            typeof sameDrivePic === 'function' &&
            sameDrivePic(claimPic, r.viewerMainSrc));
          if (claimPic && !claimCurrent) {
            // Stale/flipped claim, or the preview main is no
            // longer laid out main-sized: never run the claim
            // src, and never substitute whatever picture the
            // viewer flipped to under this claim's run.
            throw new Error('Drive preview picture is not ready yet — reopen the preview or try again');
          }
          if (!viewerPics.length) {
            if (!(claimFetchable && mainCurrent)) {
              throw new Error('Drive preview picture is not ready yet — reopen the preview or try again');
            }
            list = [{ src: boundPic, w: r.viewerMainW, h: r.viewerMainH, nw: 0, nh: 0, frameId: viewerFrame, frameUnknown: viewerFrame == null, drivePreviewClaim: true }];
            let claimHost = '';
            try { claimHost = new URL(boundPic).hostname.toLowerCase(); } catch {}
            r = { ok: true, images: list, total: 1, unresolved: 0, blockedBig: 0, diag: '', bigSrcs: [boundPic], bigHosts: claimHost ? [claimHost] : [] };
            if (!opts.quiet) diagPush('Drive preview: token preview failed/hung — using the preview picture the viewer still shows.');
          } else {
            viewerPics.sort((a, b) => ((b.w || 0) * (b.h || 0)) - ((a.w || 0) * (a.h || 0)));
            // Stamp the claim so the eligible filter below
            // exempts a small manual main (round15 A1).
            viewerPics[0].drivePreviewClaim = true;
            list = [viewerPics[0]];
            // Preview run is this picture only: filmstrip/grid
            // thumbnails in the viewer inventory must not make
            // it partial (James 2.6.2: 7-10 big could not load).
            r = { ...r, images: list, total: 1, unresolved: 0, blockedBig: 0 };
            if (!opts.quiet) diagPush('Drive preview: token preview with no file id — using the usable viewer picture from inventory.');
          }
        } else {
        const src = 'https://lh3.googleusercontent.com/u/0/d/' + expectedDriveId;
        list = [{ src, w: minSize, h: minSize, nw: 0, nh: 0, frameId: viewerFrame, frameUnknown: viewerFrame == null, drivePreviewClaim: true }];
        r = { ok: true, images: list, total: 1, unresolved: 0, blockedBig: 0, diag: '', bigSrcs: [src], bigHosts: ['lh3.googleusercontent.com'] };
        if (!opts.quiet) diagPush('Drive preview: viewer inventory had no usable main picture — using the preview picture by its Drive file id.');
        }
      } else {
        // Viewer listed other pictures too (filmstrip): the preview
        // picture is the run, never the strip.
        list = list.filter(im => im && im.src && drivePicId(im.src) === expectedDriveId);
        r = { ...r, images: list, total: list.length, unresolved: 0, blockedBig: 0 };
      }
    }
    total = r?.total || list.length;
    // Pictures that could still become usable (big-but-unloaded/failed,
    // or displayed big and still loading). Icons/spacers are resolved:
    // a page of only icons is PROVEN picture-less, not 'still loading'.
    unresolved = (typeof r.unresolved === 'number') ? r.unresolved : total;
    // Big pictures complete-but-unusable (failed load, display:none):
    // resolved for the quiet-auto decision, but they block the
    // all-already-translated done record — the page is not proven
    // fully done while one sits untranslated.
    blockedBig = (typeof r.blockedBig === 'number') ? r.blockedBig : null;
    inventoryTailEligible = (typeof r?.tailEligible === 'number') ? r.tailEligible : 0;
    inventoryWindowOffset = (typeof r?.windowOffset === 'number') ? r.windowOffset : 0;
    inventoryWindowHead = (typeof r?.windowHead === 'number') ? r.windowHead : 0;
    // Content-script inventory note: only present when big pictures were
    // left out of the inventory (e.g. still loading). Plain, one line.
    if (!opts.quiet && r?.diag) {
      const d = String(r.diag).trim();
      if (d) diagPush(d);
    }
    // Permission for EVERY big picture's host — including the ones that did
    // not make the inventory — so a missing grant on a 403 CDN host is
    // visible in the same log, not just the gate's view of the listed ones.
    // Skipped on quiet (pipelined) polls: the run polls every ~500ms while
    // pictures load, and repeating the full diag + host check each time
    // would flood the log buffer. The full inventory diag runs once, on
    // the run's inventory call below.
    // Host list on EVERY inventory (cheap extraction): a quiet
    // refill poll seeing a big-picture host the checked first
    // inventory did not invalidates the missing-host proof.
    if (Array.isArray(r?.bigHosts) && r.bigHosts.length) {
      inventoryHosts = [...new Set(r.bigHosts.map(h => String(h || '').toLowerCase()).filter(Boolean))];
    } else if (Array.isArray(r?.bigSrcs) && r.bigSrcs.length) {
      inventoryHosts = [...new Set(r.bigSrcs.map(x => { try { return new URL(x).hostname.toLowerCase(); } catch { return ''; } }).filter(Boolean))];
    }
    if (!opts.quiet && !inventoryHosts.length) inventoryMissing = [];
    if (!opts.quiet && inventoryHosts.length) {
      try {
        inventoryMissing = await checkImageHostPermissions([...(Array.isArray(r.bigSrcs) ? r.bigSrcs : []).map(src => ({ src })), ...(Array.isArray(r.bigHostSchemes) ? r.bigHostSchemes : []).map(e => ({ src: e + '/' })), ...inventoryHosts.filter(h => !(Array.isArray(r.bigHostSchemes) && r.bigHostSchemes.some(e => String(e).endsWith('://' + h)))).map(h => ({ src: '//' + h + '/' }))], tabUrl);
      } catch (e) { diagPush('Host permission check failed: ' + String((e && e.message) || e).slice(0, 80)); }
    }
  } catch (e) { if (/Drive preview picture is not ready/.test(String((e && e.message) || ''))) throw e; list = []; listFailed = true; }
  if (!list.length) {
    // 2.4.22 (SW-A-7): a failed inventory send (timeout, dead content
    // script, closed tab) is not "no pictures" — say so distinctly.
    if (listFailed) throw new Error('could not read the page\'s pictures — the content script did not answer the picture inventory (it may have timed out or the page reloaded)');
  }
  if (!list.length) {
    // Proven empty only when content answered AND saw zero pictures at
    // all. Empty list with pictures present (still loading / force-load
    // failed) is unproven — never screenshot-blame, never negative-cache.
    const err = new Error(unresolved > 0
      ? 'could not read the page\'s pictures yet — ' + unresolved + ' picture(s) on the page are still loading or the content script did not finish; try Translate again'
      : 'no pictures found on this page — the extension translates the page\'s own pictures, not a screenshot of the page');
    err.noPicsProven = unresolved === 0;
    throw err;
  }
  // The minimum-size gate uses the DISPLAYED size (what the user sees) —
  // collectPageImages returns the on-screen w/h. A big file shown small does
  // not run. This is the only size gate: the capture tiers do not re-check
  // the file size, so a picture that displays big runs even if its file is small.
  // Dedupe the inventory itself (same uid, or same src with no uid):
  // a duplicated listing used to translate/render/count the same
  // picture twice. Genuinely repeated pictures carry distinct uids
  // (content inventory), so they still both list.
  const seenInv = new Set();
  const dedupedList = list.filter(im => {
    const key = im.uid ? 'uid:' + im.uid : 'src:' + (im.src || '');
    if (seenInv.has(key)) return false;
    seenInv.add(key);
    return true;
  });
  // Round15 A1: the proven preview picture of a manual run
  // is exempt from the minimum (small preview); auto never
  // reaches here with a small claim (sizeOk refused it).
  const eligible = dedupedList.filter(im =>
    (im.drivePreviewClaim && !opts.auto) ||
    displayedPictureEligible(im.w || 0, im.h || 0, minSize));
  const skipped = [];
  // Per-picture skip detail (not just the aggregate count): the run-end
  // accounting lists EVERY picture not translated, with its size, host and
  // reason — so a run that misses 6 of 30 names all 6, not just the ones
  // that failed capture. Written at the end of the run, so it can never be
  // pushed out of the log buffer.
  const skippedDetail = [];
  for (const im of dedupedList) {
    if (!(im.drivePreviewClaim && !opts.auto) &&
        !displayedPictureEligible(im.w || 0, im.h || 0, minSize)) skippedDetail.push({ w: im.w || 0, h: im.h || 0, src: im.src || '', uid: im.uid || '', reason: `below min size ${minSize}px` });
  }
  if (dedupedList.length - eligible.length) skipped.push(`${dedupedList.length - eligible.length} below the minimum image size of ${minSize}px (change it in Settings)`);
  // Unmarked untranslated first, settled (no-text/failed marker)
  // pictures never block the tail — see pickRunImages. A manual
  // page run retries failed pictures after the unmarked tail, and
  // oldest attempt first within a tier, so a >cap settled/
  // translated head moves behind the tail on the next batch.
  // Markers assign by occurrence (exact uid, else count pool).
  const markerAssign = assignProgressMarkers(tabId, tabUrl, eligible);
  const pick = pickRunImages(eligible, {
    cap: MAX_IMAGES_PER_PAGE,
    manual: !opts.auto,
    markerKind: (im) => (markerAssign.get(im) || {}).kind || null,
    markerSeq: (im) => (markerAssign.get(im) || {}).seq || 0,
  });
  const picked = pick.picked;
  for (const im of picked) {
    const assigned = markerAssign.get(im);
    if (assigned) im._ctMarkerEntryId = assigned.entryId;
  }
  // overCapList is untranslated only: translated past the cap
  // counts done (pick.translatedImages), never skipped/over-cap.
  for (const im of pick.overCapList) skippedDetail.push({ w: im.w || 0, h: im.h || 0, src: im.src || '', uid: im.uid || '', translated: !!im.translated, reason: `over ${MAX_IMAGES_PER_PAGE}-image per-run cap` });
  if (pick.overCapList.length) skipped.push(`${pick.overCapList.length} over the ${MAX_IMAGES_PER_PAGE}-image per-run cap`);
  if (!picked.length) {
    const err = new Error(`no usable pictures on this page (${skipped.join('; ')}).`);
    // All pictures known and below the minimum: proven, so an auto run
    // stays quiet instead of erroring + retriggering on every trigger.
    err.noPicsProven = unresolved === 0;
    throw err;
  }
  // Pictures the inventory never considered (icons, spacers, hidden or
  // still-loading <img>) — reported so untranslated ones are accounted for.
  return { images: picked, skipped, skippedDetail, ignored: Math.max(0, total - list.length), inventoryHosts, inventoryMissing, inventoryTotal: total, unresolved, blockedBig, settledSkipped: pick.settledSkipped, settledFailedSkipped: pick.settledFailedSkipped, translatedImages: pick.translatedImages, translatedCount: pick.translatedImages.length, inventoryImages: eligible, workCount: pick.workCount || 0, inventoryTailEligible, inventoryWindowOffset, inventoryWindowHead };
}

// One picture's pixels, loaded just before its stages run and released after.
// Tier 1a: pixels straight from the page canvas by uid. Skipped when the page
// already shows our translated render (info.translated): the canvas would hand
// back the translated pixels, so the pipeline would translate the translation
// and the page-cache key would never match. The download tiers below fetch the
// ORIGINAL url the content script reported, so pixels and cache key stay
// correct and revisits hit the cache.
// Tier 1b: download inside the PAGE (content script) — the browser applies the
// page's real referrer policy and cookies, exactly like the page's own <img>
// load. Some image hosts / WAFs (e.g. Cloudflare) 403 the service worker's
// fetch because its Referer and Sec-Fetch-* headers don't match what the page
// itself sends; this tier is indistinguishable from the page loading the image
// itself. The extension's host permissions let the content script read the
// cross-origin response bytes.
// Tier 1c: background fetch of the image URL (for an already-translated page
// this is the ORIGINAL url, so the pixels — and the cache key — are the
// originals, not the render).
// Capture diagnostic: one entry per tier attempted ({tier, ms, ok, bytes?, error?}).
// Returned to the caller, which logs it — the log then names the path
// (page-canvas = local, page/worker-fetch = network download) and how long
// each attempt took, so a slow capture can be read as internet or local
// without a debug-mode run.
// Page-fetch failures, per image host: the page's fetch is blocked by
// CORS on that host, so it fails the same way every time (~800ms wasted
// per capture on nhentai before worker-fetch succeeds). Remember a
// failure for 30 min, then retry in case the site changed. In-memory
// only — a background restart clears it, which is fine (one slow
// capture re-learns it).
const pageFetchDead = new Map(); // hostname -> timestamp ms of last page-fetch failure
const PAGE_FETCH_DEAD_MS = 30 * 60 * 1000;
// Short skip (5 min) for transient page-fetch failures (429/5xx/timeout).
// 5 min is unverified — a judgment call, not a measured recovery time —
// so it is short on purpose: a transient failure must not poison the
// host for 30 min.
const pageFetchDeadShort = new Map(); // hostname -> timestamp ms
const PAGE_FETCH_DEAD_SHORT_MS = 5 * 60 * 1000;
// Consecutive same-status streak per host: one 404 does not poison the
// host, two in a row does (the "repeated same-status failure" rule).
const pageFetchFailStreak = new Map(); // hostname -> { status, n }

// Classify a page-fetch failure before deciding whether the host is
// skipped next time. Only a CORS/TypeError failure (the expected
// signature of a CORS-blocked host) or a repeated same-status failure
// earns the 30-min skip; transient 429/5xx/timeout earns a short 5-min
// skip; a decode/empty-body/wrong-type failure after bytes arrived never
// marks the host dead. Logs the reason either way.
function markPageFetchDead(host, errText) {
  pruneHostMap(pageFetchDead); pruneHostMap(pageFetchDeadShort); pruneHostMap(pageFetchFailStreak);
  const text = String(errText || '');
  const m = /HTTP (\d{3})/.exec(text);
  const status = m ? Number(m[1]) : 0;
  if (/could not reach the image host/i.test(text)) {
    diagPush(`Page fetch on ${host} failed (offline/network) — host not blocked.`);
    return;
  }
  if (/Failed to fetch|network\/CORS failure|TypeError/i.test(text)) {
    pageFetchDead.set(host, Date.now());
    diagPush(`Page fetch on ${host} blocked (CORS) — skipping it for 30 min.`);
    return;
  }
  if (status === 429 || (status >= 500 && status < 600) || /timed out after 11s/.test(text)) {
    pageFetchDeadShort.set(host, Date.now());
    diagPush(`Page fetch on ${host} skipped for 5 min (${status || 'timeout'}).`);
    return;
  }
  if (status) {
    const prev = pageFetchFailStreak.get(host);
    const n = (prev && prev.status === status) ? prev.n + 1 : 1;
    pageFetchFailStreak.set(host, { status, n });
    if (n >= 2) {
      pageFetchDead.set(host, Date.now());
      diagPush(`Page fetch on ${host} keeps failing (HTTP ${status}) — skipping it for 30 min.`);
    }
    return;
  }
  // Decode / empty-body / wrong-type failures after bytes arrived: never
  // mark the host dead.
  diagPush(`Page fetch on ${host} failed — host not blocked (${text.slice(0, 60)}).`);
}

// Per-image overall cap across capture tiers (120 s). 120 s is
// unverified — a judgment call, not a measured latency — it bounds the
// worst case (30 s page-canvas + 30 s page-fetch + 60 s worker-fetch)
// so one picture cannot stall the run for ~250 s. Checked between tiers
// only; an in-flight tier is not aborted by it. The 30 s per-attempt
// timers are unchanged (James's design).
const LOAD_IMAGE_OVERALL_CAP_MS = 120000;

// Decoded-dimension sanity: after a network decode, reject a picture
// whose decoded size disagrees wildly with the size the page reported
// for it (e.g. a 1x1 tracking pixel served instead of the large picture
// the page shows). Only applies when the page reported a real (non-zero)
// size. Bitmaps are downscaled to 6.5 MP first, so the comparison uses
// ratios, not absolute pixels: a huge original legitimately decodes
// smaller. No SVG special case (unverified — see audit). Returns an
// error string, or null when the sizes agree.
function decodedSizeMismatch(w, h, info) {
  const ew = (info && (info.nw || info.w)) || 0;
  const eh = (info && (info.nh || info.h)) || 0;
  if (!ew || !eh) return null;
  const expMax = Math.max(ew, eh);
  const decMax = Math.max(w, h);
  if (expMax < 120 || decMax === 0) return null;
  const areaRatio = (w * h) / (ew * eh);
  // Aspect (SW-A M12): a same-max-dimension banner (1280x200 for a
  // 1280x1655 picture) passed the old test and rendered stretched
  // over the real picture. Downscaling preserves aspect (rounding
  // aside), so a >25% aspect change is a different picture. Only
  // with natural dims: displayed w/h can be CSS-cropped, and their
  // aspect legitimately differs from the decoded file's.
  let aspectBad = false;
  if (info && info.nw && info.nh) {
    const expAspect = ew / eh, decAspect = w / h;
    const factor = Math.max(expAspect / decAspect, decAspect / expAspect);
    aspectBad = factor > 1.25;
  }
  // Both dimensions far smaller (a 300x250 placeholder for a
  // 1280x1655 picture): a legit resized variant keeps at least a
  // quarter of each dimension; below that in BOTH, it is not the
  // picture the page shows at readable size.
  const expMin = Math.min(ew, eh), decMin = Math.min(w, h);
  const tinyBoth = decMax < expMax * 0.25 && decMin < expMin * 0.25;
  if (decMax <= 2 || (decMax < expMax * 0.1 && areaRatio < 0.001) || aspectBad || tinyBoth) {
    return `server returned a different image than the page shows (decoded ${w}x${h}, page shows ${ew}x${eh})`;
  }
  return null;
}

// Race a promise against a run's abort signal. The abort listener
// is removed when the race settles (re-audit L1): capture tiers
// race per picture, and a listener left behind per tier
// accumulated ~100 on the run signal over a 50-picture run.
function raceRunCancel(promise, signal) {
  if (!signal) return promise;
  let onAbort = null;
  const cancelP = new Promise((_, rej) => {
    onAbort = () => rej(Object.assign(new Error('cancelled'), { cancelled: true }));
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
  return Promise.race([promise, cancelP]).finally(() => {
    if (onAbort) { try { signal.removeEventListener('abort', onAbort); } catch {} }
  });
}

async function loadPipelineImagePixels(tabId, info, settings, tabUrl, opts = {}) {
  const failures = [];
  const attempts = [];
  // Cancellation (SW-A M9): check between tiers and stop WAITING on
  // a tier the moment the run is cancelled (the content message
  // itself cannot be aborted, but the run must not sit in it).
  const runSignal = opts.runId ? runs.get(opts.runId)?.abortController?.signal : null;
  const throwIfRunCancelled = () => {
    if (opts.runId && isCancelled(opts.runId)) throw Object.assign(new Error('cancelled'), { cancelled: true });
  };
  const raceCancel = (promise) => raceRunCancel(promise, runSignal);
  throwIfRunCancelled();
  // Site canvas picture: inventory src IS the picture (large data:).
  // Every capture tier rejects data: (page-canvas placeholder test,
  // page-fetch/worker-fetch http-only), so decode the payload here —
  // identity is the payload itself, no fetch, no wrong-element risk.
  if (!info.translated && typeof info.src === 'string' && /^data:/i.test(info.src) && info.src.length > 4096) {
    try {
      const { rgba, w, h } = await dataUrlToRGBA(info.src);
      throwIfRunCancelled();
      const mismatch = decodedSizeMismatch(w, h, info);
      if (mismatch) throw new Error(mismatch);
      if (isBlankCapture(rgba)) throw new Error('blank canvas picture');
      return { rgba, w, h, mode: 'replace', tier: 'data-url', attempts: [{ tier: 'data-url', ms: 0, ok: true }] };
    } catch (e) {
      if (e && e.cancelled) throw e;
      failures.push('data-url decode: ' + String((e && e.message) || e).slice(0, 100));
    }
  }
  const capStart = performance.now();
  const capExceeded = () => (performance.now() - capStart) >= LOAD_IMAGE_OVERALL_CAP_MS;
  // Name the tier that consumed the budget, for the log.
  const capFailure = () => {
    const worst = attempts.reduce((a, b) => ((b.ms || 0) > (a.ms || 0) ? b : a), { tier: 'page-canvas', ms: 0 });
    return `overall ${Math.round(LOAD_IMAGE_OVERALL_CAP_MS / 1000)}s capture budget exhausted (consumed mostly by ${worst.tier}, ${worst.ms}ms)`;
  };
  const driveFetchFirst = !!(typeof drivePicId === 'function' && drivePicId(info.src || '') && ((info.liveSrc && info.liveSrc !== info.src) || info.drivePreviewClaim));
  if (!info.translated && !driveFetchFirst) {
    const a0 = performance.now();
    if (opts.runId) persistDiagStage(opts.runId, 'capture-page-canvas');
    try {
      // 2.2.12: race the content-script round trip against a 500ms timeout
      // (10x the ~50ms normal local read, see CAPTURE_CANVAS_TIMEOUT_MS) —
      // a hung content script used to hang the run at "capture" forever.
      // The wait is for the content script to read the page canvas and
      // reply with pixels; sendMessage is the only channel and it can hang
      // without settling, so a race is the only guard — there is no
      // canvas-ready event.
      // Target the frame inventory/find proved holds this picture;
      // viewer only if live on this Drive picture; otherwise an
      // identity-guarded broadcast (uid/src proof in content).
      let captureFrame = (info.frameId != null) ? info.frameId
        : (opts.frameId != null ? opts.frameId : null);
      if (captureFrame == null && typeof resolveDriveViewerFrame === 'function') {
        const wantPicId = drivePicId(info.src || '') || drivePicId(opts.srcUrl || '');
        if (wantPicId) captureFrame = await resolveDriveViewerFrame(tabId, wantPicId).catch(() => null);
      }
      const p = await raceCancel(Promise.race([
        chrome.tabs.sendMessage(tabId,
          // srcUrl rides along with the uid so the page can verify the
          // element still shows THIS picture before reading its pixels:
          // an SPA reader can recycle the <img> for a different picture
          // between inventory and capture, and uid alone would then
          // capture the wrong picture under this picture's name.
          info.uid ? { type: 'ct/get-image-pixels-by-uid', uid: info.uid, srcUrl: info.src, viewerOnly: info.frameId != null, targetedFrame: info.frameId != null } : { type: 'ct/get-image-pixels', srcUrl: info.src, viewerOnly: info.frameId != null, targetedFrame: info.frameId != null }, { frameId: info.frameId != null ? info.frameId : 0 }),
        new Promise((_, rej) => setTimeout(() => rej(new Error('page canvas timed out after ' + CAPTURE_CANVAS_TIMEOUT_MS + 'ms')), CAPTURE_CANVAS_TIMEOUT_MS)),
      ]));
      if (p && p.ok && typeof p.dataUrl === 'string') {
        // Identity check on the reply: when the page reports which
        // picture it actually read (src / original marker), it must be
        // the picture the inventory named. A mismatch means the
        // element was recycled — fall through to the download tiers,
        // which fetch by URL and cannot read the wrong element.
        const readSrc = (typeof p.src === 'string' && p.src) || (typeof p.original === 'string' && p.original) || '';
        if (readSrc && info.src && picIdentityKey(readSrc) !== picIdentityKey(info.src)) {
          failures.push('page canvas element now shows a different picture (identity check)');
          diagPush('  Page canvas skipped: the picture element was reused for a different picture; downloading by URL instead.');
        } else {
          const { rgba, w, h } = await dataUrlToRGBA(p.dataUrl);
          // Same decoded-size sanity the download tiers get: canvas
          // pixels wildly unlike the size the page reported mean the
          // element no longer shows the inventoried picture.
          const mismatch = decodedSizeMismatch(w, h, info);
          if (mismatch) {
            failures.push('page canvas: ' + mismatch);
            diagPush('  ' + mismatch + ' (page canvas).');
          // A blank (all-black) capture fed to the detector yields 2 bogus
          // full-page boxes, so validate the pixels before accepting them.
          } else if (!isBlankCapture(rgba)) {
            attempts.push({ tier: 'page-canvas', ms: Math.round(performance.now() - a0), ok: true });
            return { rgba, w, h, mode: 'replace', tier: 'page-canvas', attempts };
          } else {
            failures.push('page canvas returned blank pixels');
          }
        }
      } else {
        failures.push('page canvas: ' + String((p && p.error) || 'no pixels').slice(0, 100));
      }
    } catch (e) {
      if (e && e.cancelled) throw e;
      failures.push('page canvas: ' + String((e && e.message) || e).slice(0, 100));
    }
    attempts.push({ tier: 'page-canvas', ms: Math.round(performance.now() - a0), ok: false, error: failures[failures.length - 1] });
  } else {
    failures.push(driveFetchFirst ? 'page canvas skipped (Drive thumbnail copy, fetching full picture)' : 'page canvas skipped (already showing the translated render)');
  }
  if (opts.canvasOnly) throw Object.assign(new Error('cache-only: page canvas unavailable'), { cacheOnlyMiss: true });
  const b0 = performance.now();
  // Skip page-fetch for a host that failed it recently (see pageFetchDead
  // above): the page's fetch is CORS-blocked there, so it always fails
  // after ~800ms. Go straight to worker-fetch instead.
  // Drive auto/pre capture (James 2.6.1): the claim URL is
  // lh3.google.com/u/0/d/<id>=w1920; page/worker fetch of that
  // host 403s and the background tab then redirects to rd-d.
  // Manual right-click works because the visible copy lives on
  // lh3.googleusercontent.com and page-fetch reads it. Fetch the
  // same Drive file from that host first; identity/cache keep
  // info.src unchanged.
  let fetchSrc = info.src;
  try {
    const fu = new URL(info.src);
    if (fu.hostname.toLowerCase() === 'lh3.google.com' &&
        typeof drivePicId === 'function' && drivePicId(info.src)) {
      fu.hostname = 'lh3.googleusercontent.com';
      fetchSrc = fu.toString();
    }
  } catch {}
  let fetchHost = '';
  try { fetchHost = new URL(fetchSrc).hostname.toLowerCase(); } catch {}
  throwIfRunCancelled();
  const deadSince = fetchHost ? pageFetchDead.get(fetchHost) : 0;
  const deadShortSince = fetchHost ? pageFetchDeadShort.get(fetchHost) : 0;
  if (fetchHost && deadSince && (Date.now() - deadSince) >= PAGE_FETCH_DEAD_MS) pageFetchDead.delete(fetchHost);
  if (fetchHost && deadShortSince && (Date.now() - deadShortSince) >= PAGE_FETCH_DEAD_SHORT_MS) pageFetchDeadShort.delete(fetchHost);
  const skipPageFetch = !!(deadSince && (Date.now() - deadSince) < PAGE_FETCH_DEAD_MS) ||
    !!(deadShortSince && (Date.now() - deadShortSince) < PAGE_FETCH_DEAD_SHORT_MS);
  if (capExceeded()) {
    failures.push('page download skipped (' + capFailure() + ')');
    attempts.push({ tier: 'page-fetch', ms: 0, ok: false, error: 'page download skipped (overall capture budget exhausted)' });
  } else if (skipPageFetch) {
    failures.push('page download skipped (host failed recently)');
    attempts.push({ tier: 'page-fetch', ms: 0, ok: false, error: 'page download skipped (host failed recently)' });
  } else {
  if (opts.runId) persistDiagStage(opts.runId, 'capture-page-fetch');
  try {
    // 2.2.12: race the content-script round trip against an 11s timeout
    // (10x the ~1.1s normal download, see CAPTURE_FETCH_TIMEOUT_MS). The
    // wait is for the page to download the image bytes and reply with a
    // data URL; the page fetch is the only way to get the page's real
    // referrer/cookies, and sendMessage can hang without settling, so a
    // race is the only guard.
    // Fetch from the known picture frame (or top), never broadcast
    // first: an iframe's error reply used to beat the page's success.
    // Broadcast identity-only only when the targeted frame has no
    // receiver at all.
    const fetchFrame = (info.frameId != null) ? info.frameId : 0;
    const fetchAttempt = (frameOpts, identityOnly, timeoutMs) => raceCancel(Promise.race([
      chrome.tabs.sendMessage(tabId, { type: 'ct/fetch-image-bytes', srcUrl: fetchSrc, pageUrl: tabUrl || '', viewerOnly: info.frameId != null, targetedFrame: info.frameId != null, identityOnly }, frameOpts),
      new Promise((_, rej) => setTimeout(() => rej(new Error('page download timed out after ' + (CAPTURE_FETCH_TIMEOUT_MS / 1000) + 's')), Math.max(1, timeoutMs))),
    ]));
    let f;
    try {
      f = await fetchAttempt({ frameId: fetchFrame }, false, CAPTURE_FETCH_TIMEOUT_MS);
    } catch (e) {
      if (e && e.cancelled) throw e;
      const remain = CAPTURE_FETCH_TIMEOUT_MS - (performance.now() - b0);
      if (remain <= 0 || /timed out/.test(String((e && e.message) || ''))) throw e;
      f = await fetchAttempt(undefined, true, remain);
    }
    if (f && f.ok && typeof f.dataUrl === 'string' && f.dataUrl.startsWith('data:')) {
      const { rgba, w, h } = await dataUrlToRGBA(f.dataUrl);
      const mismatch = decodedSizeMismatch(w, h, info);
      if (mismatch) {
        failures.push('page download: ' + mismatch);
        diagPush('  ' + mismatch + ' (page fetch).');
      } else {
        const b64 = f.dataUrl.split(',')[1] || '';
        // The host works now — clear any earlier failure so it is not skipped.
        if (fetchHost) { pageFetchDead.delete(fetchHost); pageFetchDeadShort.delete(fetchHost); pageFetchFailStreak.delete(fetchHost); }
        attempts.push({ tier: 'page-fetch', ms: Math.round(performance.now() - b0), ok: true, bytes: Math.round(b64.length * 3 / 4) });
        return { rgba, w, h, mode: 'replace', tier: 'page-fetch', attempts };
      }
    } else {
      failures.push('page download: ' + String((f && f.error) || 'no bytes').slice(0, 100));
    }
  } catch (e) {
    if (e && e.cancelled) throw e;
    failures.push('page download: ' + String((e && e.message) || e).slice(0, 100));
  }
  attempts.push({ tier: 'page-fetch', ms: Math.round(performance.now() - b0), ok: false, error: failures[failures.length - 1] });
  // Remember the failure so the next capture from this host skips it —
  // but only for the failures that justify a skip (see markPageFetchDead):
  // a CORS/TypeError failure, a repeated same-status failure, or (short)
  // a transient 429/5xx/timeout. Never a decode/empty-body failure.
  if (fetchHost) markPageFetchDead(fetchHost, failures[failures.length - 1]);
  }
  throwIfRunCancelled();
  const c0 = performance.now();
  if (opts.runId) persistDiagStage(opts.runId, 'capture-worker-fetch');
  if (capExceeded()) {
    failures.push('download skipped (' + capFailure() + ')');
    attempts.push({ tier: 'worker-fetch', ms: 0, ok: false, error: 'download skipped (overall capture budget exhausted)' });
  } else {
  try {
    const { rgba, w, h, bytes } = await fetchImagePixels(fetchSrc, tabUrl, { sourceUrl: tabUrl, signal: runSignal, budgetMs: LOAD_IMAGE_OVERALL_CAP_MS, deadline: Date.now() + Math.max(0, LOAD_IMAGE_OVERALL_CAP_MS - (performance.now() - capStart)) });
    const mismatch = decodedSizeMismatch(w, h, info);
    if (mismatch) {
      failures.push('download: ' + mismatch);
      diagPush('  ' + mismatch + ' (download).');
    } else {
      attempts.push({ tier: 'worker-fetch', ms: Math.round(performance.now() - c0), ok: true, bytes });
      return { rgba, w, h, mode: 'replace', tier: 'worker-fetch', attempts };
    }
  } catch (e) {
    if (e && e.cancelled) throw e;
    failures.push('download: ' + String((e && e.message) || e).slice(0, 120));
  }
  attempts.push({ tier: 'worker-fetch', ms: Math.round(performance.now() - c0), ok: false, error: failures[failures.length - 1] });
  }
  if (driveFetchFirst && !info.translated && !opts.canvasOnly) {
    // Full Drive fetch failed: thumbnail canvas is better than hard error.
    try {
      const p = await raceCancel(chrome.tabs.sendMessage(tabId,
        info.uid ? { type: 'ct/get-image-pixels-by-uid', uid: info.uid, srcUrl: info.src, viewerOnly: info.frameId != null, targetedFrame: info.frameId != null } : { type: 'ct/get-image-pixels', srcUrl: info.src, viewerOnly: info.frameId != null, targetedFrame: info.frameId != null },
        { frameId: info.frameId != null ? info.frameId : 0 }));
      if (p && p.ok && typeof p.dataUrl === 'string') {
        const { rgba, w, h } = await dataUrlToRGBA(p.dataUrl);
        if (!isBlankCapture(rgba)) return { rgba, w, h, mode: 'replace', tier: 'page-canvas', attempts };
      }
    } catch (e) { if (e && e.cancelled) throw e; }
  }
  let imgHost = '';
  try { imgHost = new URL(info.src).hostname; } catch { /* keep it empty */ }
  // Name the base domain, not the exact host: on sites with random per-visit
  // image subdomains the exact hostname is meaningless to the user, and the
  // grant the popup requests covers the base.
  const imgHostLabel = imgHost ? displayHost(imgHost) : '';
  // An HTTP status means the request went out — access was granted and the
  // SERVER refused it. Don't send the user on another grant-access errand.
  const failText = failures.join('; ');
  const serverRefused = /HTTP (401|403)/.test(failText);
  // Distinct failures that are NOT permission problems, so no grant
  // prompt: a dead link (404), a rate limit (429), a permanent rejection
  // (400/413/414/418/...), a CORS/network failure with no HTTP status, or
  // being offline. A 5xx or a timeout is not a permission problem either.
  const notFound = /HTTP 404/.test(failText);
  const rateLimited = /HTTP 429/.test(failText);
  const permanent4xx = /HTTP (400|405|413|414|418)/.test(failText);
  const corsFailure = /network\/CORS failure|Failed to fetch/i.test(failText);
  const offlineFailure = /could not reach the image host/i.test(failText);
  const serverError = /HTTP 5\d\d/.test(failText);
  const timedOut = /timed out after (500ms|11s)/.test(failText);
  // A revisit of an already-translated page downloads the ORIGINAL url the
  // content script stashed. Some hosts hand out expiring image links
  // (keystamp=...), so on revisit that saved link is dead — the fix is a
  // page reload for a fresh link, not another access grant.
  const staleOriginal = !!info.translated;
  // Decode/wrong-type/empty/size failures are not permission
  // problems either (SW-A L5): the bytes arrived, so a grant errand
  // for an already-granted host is a dead end.
  const notPermission = /server returned |empty response body|different image than the page shows|blank pixels|too big|decode|not an image/i.test(failText);
  const crossPrivate = !!imgHost && typeof isPrivateHost === 'function' && isPrivateHost(imgHost) &&
    !(typeof isSameHost === 'function' && isSameHost(imgHost, hostOf(tabUrl || '') || ''));
  const grantable = !serverRefused && !notFound && !rateLimited && !permanent4xx && !corsFailure && !offlineFailure && !serverError && !timedOut && !notPermission && !!imgHost && !staleOriginal && !crossPrivate;
  // For auto-translate 403s (not manual sends — those trigger the automatic
  // background-tab fallback), lead with the bypass: right-click the picture
  // and use "Send to Comic Translate 4 Free". Localized via i18n (the menu
  // label itself is localized), with a blank line after the tip.
  // No right-click on phone browsers (Vivaldi/Firefox Android): the
  // tip names a gesture that does not exist there; the pill is the
  // path and the explanation below still applies.
  const isPhoneBrowser = /Android|iPhone|iPad/i.test((typeof navigator !== 'undefined' && navigator.userAgent) || '');
  const bypassTip = (serverRefused && !opts.srcUrl && !isPhoneBrowser && !(typeof drivePicId === 'function' && drivePicId(info.src || '')))
    ? (chrome.i18n.getMessage('err_bypass_tip',
        [chrome.i18n.getMessage('ctx_send_image') || 'Send to Comic Translate 4 Free'])
        || 'Tip: right-click the picture and choose "Send to Comic Translate 4 Free" to bypass this block.')
      + '\n\n'
    : '';
  const explanation =
    notFound
      ? `This image link no longer exists on the server (HTTP 404) — reload the page for a fresh link.`
      : rateLimited
        ? `The image host is rate-limiting downloads (HTTP 429) — wait a bit and retry later.`
        : permanent4xx
          ? `The image server rejected this image URL — reload the page for a fresh link and try again.`
          : offlineFailure
            ? `Could not reach the image host — check the connection and try again.`
            : corsFailure
              ? `The download was blocked before it got an answer (cross-origin restrictions or a network failure), not by a missing permission. Reload the page and try again; if it persists, the host may block automated downloads.`
              : serverError
                ? `The image server returned an error — wait a bit and retry later.`
                : timedOut
                  ? `The image download timed out — the server may be slow; wait a bit and retry.`
                  : serverRefused
                    ? `The image server${imgHostLabel ? ' (' + imgHostLabel + ')' : ''} refused the download${staleOriginal ? ' — the saved image link has likely expired' : ' even though access was granted'}. The page's own download attempt was blocked before it got an answer (cross-origin restrictions), and the background download got an HTTP refusal — this points to bot protection (e.g. Cloudflare) telling our automated download apart from the page's own image load, rather than a permission problem. This can be intermittent (works sometimes, blocked other times). Reload the page and try again; if it persists, wait a bit and retry — repeated attempts can trigger rate limiting.`
                    : crossPrivate
                      ? `The picture is on a private/localhost host (${imgHostLabel}) different from this page, so it is blocked and no access grant can allow it.`
                      : imgHost
                      ? staleOriginal
                        ? `The picture lives on ${imgHostLabel} but its saved image link no longer loads (these links expire, or the access grant was revoked) — reload the page for a fresh link and translate again; if the popup offers it, grant access to ${imgHostLabel} first.`
                        : `The picture is hosted on ${imgHostLabel} — click "Allow ${imgHostLabel}" in the notice on the page, or grant it from the extension popup ("Grant access to ${imgHostLabel}").`
                      : `If the picture is hosted on another site, open the extension popup on this page and click "Grant access".`;
  const err = new Error(
    bypassTip +
    `couldn't read the page's picture (${failures.join('; ')}). ` +
    explanation);
  // The pill renders an "Allow <host>" button for this case (see broadcastError).
  if (grantable) {
    let imgScheme = '';
    try { imgScheme = new URL(info.src).protocol.replace(':', ''); } catch {}
    err.grantHost = (imgScheme === 'http' || imgScheme === 'https') ? imgScheme + '://' + imgHost : imgHost;
  }
  // A server refusal (401/403) can be worked around by opening the image URL
  // directly in a tab: there it's same-origin, so the canvas tier reads it
  // with no download. The manual-send handler uses this for an automatic
  // background-tab fallback. A timeout of both worker-fetch attempts, or a
  // 5xx after its retry, falls through to the tab the same way (a tab load
  // uses a different network path). Never for 404 (dead link) or 429
  // (the tab would hit the same rate limit).
  const workerTimedOut = /download: image download timed out after 11s/.test(failText);
  const workerServerError = /download: image download failed: HTTP 5\d\d/.test(failText);
  if ((serverRefused || workerTimedOut || workerServerError) && !/private\/localhost/.test(failText) && info.src && !(isPrivateHost(hostOf(info.src) || '') && !isSameHost(hostOf(info.src), hostOf(tabUrl)))) err.fallbackUrl = info.src;
  throw err;
}

// ---------------------------------------------------------------- pixel helpers
// Pixel helpers clamp to the source/destination bounds derived from
// the buffer length (SW-A L7): an unclamped box read the next row's
// pixels as its own (or threw), and an unclamped paste wrapped into
// the next row / wrote past the end. In-bounds calls are unchanged.
function cropRGBA(src, sw, x1, y1, x2, y2) {
  const sh = sw > 0 ? Math.floor(src.length / (sw * 4)) : 0;
  x1 = Math.max(0, Math.min(sw, x1)); x2 = Math.max(x1, Math.min(sw, x2));
  y1 = Math.max(0, Math.min(sh, y1)); y2 = Math.max(y1, Math.min(sh, y2));
  const w = x2 - x1, h = y2 - y1;
  const out = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    out.set(src.subarray(((y1 + y) * sw + x1) * 4, ((y1 + y) * sw + x2) * 4), y * w * 4);
  }
  return { data: out, w, h };
}

function cropMask1(src, sw, x1, y1, x2, y2) {
  const sh = sw > 0 ? Math.floor(src.length / sw) : 0;
  x1 = Math.max(0, Math.min(sw, x1)); x2 = Math.max(x1, Math.min(sw, x2));
  y1 = Math.max(0, Math.min(sh, y1)); y2 = Math.max(y1, Math.min(sh, y2));
  const w = x2 - x1, h = y2 - y1;
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) out.set(src.subarray((y1 + y) * sw + x1, (y1 + y) * sw + x2), y * w);
  return out;
}

function pasteRGBA(dst, dw, src, x, y) {
  const dh = dw > 0 ? Math.floor(dst.length / (dw * 4)) : 0;
  const sx = Math.max(0, -x), sy = Math.max(0, -y);
  const w = Math.min(src.w - sx, dw - Math.max(0, x));
  const h = Math.min(src.h - sy, dh - Math.max(0, y));
  if (w <= 0 || h <= 0) return;
  for (let r = 0; r < h; r++) {
    dst.set(src.data.subarray(((sy + r) * src.w + sx) * 4, ((sy + r) * src.w + sx + w) * 4),
      ((Math.max(0, y) + r) * dw + Math.max(0, x)) * 4);
  }
}

// Mask-aware paste: only copies pixels where mask is non-zero.
// Used for inpaint compositing to avoid LaMa's slight alterations to
// unmasked areas (which cause visible blur when the whole patch is pasted).
function pasteMaskedRGBA(dst, dw, src, mask, x, y) {
  const dh = dw > 0 ? Math.floor(dst.length / (dw * 4)) : 0;
  const w = src.w, h = src.h;
  for (let r = 0; r < h; r++) {
    if (y + r < 0 || y + r >= dh) continue;
    const dstRow = (y + r) * dw;
    const srcRow = r * w;
    for (let c = 0; c < w; c++) {
      if (x + c < 0 || x + c >= dw) continue;
      if (mask.data[srcRow + c]) {
        const di = (dstRow + x + c) * 4, si = (srcRow + c) * 4;
        dst[di] = src.data[si];
        dst[di + 1] = src.data[si + 1];
        dst[di + 2] = src.data[si + 2];
        dst[di + 3] = src.data[si + 3];
      }
    }
  }
}

function cssColor(r, g, b) {
  return `rgb(${r | 0},${g | 0},${b | 0})`;
}

// Foreground (text) color: mean color of the minority-polarity pixels in the box.
function extractFgColor(rgba, w, xyxy) {
  const imgH = w > 0 ? Math.floor(rgba.length / (w * 4)) : 0;
  const [rx1, ry1, rx2, ry2] = xyxy.map(v => Math.round(v));
  const x1 = Math.max(0, rx1), y1 = Math.max(0, ry1);
  const x2 = Math.min(w, rx2), y2 = Math.min(imgH, ry2);
  let dark = 0, light = 0, dr = 0, dg = 0, db = 0, lr = 0, lg = 0, lb = 0;
  for (let y = y1; y < y2; y += 2) {
    for (let x = x1; x < x2; x += 2) {
      const o = (y * w + x) * 4;
      if (!Number.isFinite(rgba[o])) continue;
      const lum = 0.299 * rgba[o] + 0.587 * rgba[o + 1] + 0.114 * rgba[o + 2];
      if (lum < 128) { dark++; dr += rgba[o]; dg += rgba[o + 1]; db += rgba[o + 2]; }
      else { light++; lr += rgba[o]; lg += rgba[o + 1]; lb += rgba[o + 2]; }
    }
  }
  if (dark === 0 && light === 0) return '#000000';
  // text is usually the minority polarity
  if (dark <= light && dark > 0) return cssColor(dr / dark, dg / dark, db / dark);
  if (light > 0) return cssColor(lr / light, lg / light, lb / light);
  return cssColor(dr / dark, dg / dark, db / dark);
}

// Crop bounds for OCR: text box expanded 5%, bubble fallback (port of the
// Python adjust_text_line_coordinates usage in the OCR stage of
// ogkalu2/comic-translate, Apache License 2.0).
function cropForBlock(rgba, pw, ph, xyxy, bubbleXyxy) {
  const box = xyxy || bubbleXyxy;
  if (!box) return null;
  const [x1, y1, x2, y2] = box;
  // The 5% is capped at 11px per side (2026-12-03): the padding covers
  // detector box imprecision, which is a fixed few pixels, not proportional
  // to box size. For a large block 5% is ~30px of blank space per side, and
  // that blank space shrinks the text in the 224px model input just enough
  // to flip the decoder into generic filler (repro: a 596x536 profile block
  // with 30px padding reads as "さすが、そのために…", the same block with
  // no padding reads the real text). 11px is 5% of the 224px model input,
  // so a normal bubble keeps its full 5% and a large block gets a tight
  // crop. (Local const, not module-level: the bench harness extracts this
  // function verbatim, so anything it uses must live inside it.)
  const OCR_PAD_MAX_PX = 11;
  const ex = Math.min(((x2 - x1) * 5) / 100, OCR_PAD_MAX_PX), ey = Math.min(((y2 - y1) * 5) / 100, OCR_PAD_MAX_PX);
  const cx1 = Math.max(0, Math.floor(x1 - ex)), cy1 = Math.max(0, Math.floor(y1 - ey));
  const cx2 = Math.min(pw, Math.ceil(x2 + ex)), cy2 = Math.min(ph, Math.ceil(y2 + ey));
  if (cx2 <= cx1 || cy2 <= cy1) return null;
  return { ...cropRGBA(rgba, pw, cx1, cy1, cx2, cy2), x: cx1, y: cy1 };
}

// ---------------------------------------------------------------- blocks
function buildBlocks(detections, w, h, rgba, settings) {
  const bubbles = detections.filter(d => d.label === 0).map(d => d.xyxy);
  const textBoxes = detections.filter(d => d.label !== 0).map(d => d.xyxy);
  const merged = mergeOverlappingBoxes(textBoxes, 0.3);
  const blocks = merged.map(xyxy => {
    const b = makeTextBlock({ xyxy: clampBox(xyxy, w, h) });
    const cx = (xyxy[0] + xyxy[2]) / 2, cy = (xyxy[1] + xyxy[3]) / 2;
    let best = null, bestScore = 0;
    for (const bb of bubbles) {
      const inside = cx >= bb[0] && cx <= bb[2] && cy >= bb[1] && cy <= bb[3];
      const score = (inside ? 1 : 0) + boxIoU(xyxy, bb);
      if (score > bestScore) { bestScore = score; best = bb; }
    }
    if (best && bestScore > 0.05) {
      b.text_class = 'text_bubble';
      b.bubble_xyxy = best;
    }
    b.font_color = extractFgColor(rgba, w, b.xyxy);
    b.source_lang = settings.sourceLang;
    b.target_lang = settings.targetLang;
    return b;
  });
  // Bubbles whose text the detector missed: a bubble with no text box
  // inside it still contains words (the detector found the outline but
  // missed the text). Without this, that text is never translated — on
  // image 18/18 the detector found 21 boxes (12 bubbles + 9 texts) but
  // only 9 blocks, because 6 bubbles had no text box inside them.
  // Promote each such bubble to a text_bubble block. The OCR crop must
  // be tight around the WORDS, not the whole bubble: the full bubble
  // box is mostly empty space and border, so Baberu sees the text
  // small and misreads it (low-score text already reads poorly, and a
  // loose crop makes it worse — misread words cannot be translated, so
  // the output comes out mixed English and Chinese). Tighten the block
  // to the text content inside the bubble (mask.js content detection,
  // which already excludes the bubble outline); fall back to the full
  // bubble box if no content is found. A bubble that already has a
  // text box is skipped, so its text is not duplicated. If OCR finds
  // no text in a promoted bubble (false-positive outline), the block
  // is skipped downstream by the empty-text guard.
  let promotedCount = 0;
  const promotedBoxes = [];
  const boxArea = (b) => Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]);
  const overlapArea = (a, b) => {
    const iw = Math.min(a[2], b[2]) - Math.max(a[0], b[0]);
    const ih = Math.min(a[3], b[3]) - Math.max(a[1], b[1]);
    return iw > 0 && ih > 0 ? iw * ih : 0;
  };
  for (const bb of bubbles) {
    // Coverage by overlap, not center-in-box (SW-A M13): a text box
    // covering most of the bubble whose center lands just outside
    // (tall box over a small bubble) used to promote the bubble too
    // — the same words OCR'd/translated/rendered twice. A block
    // covering at least half the bubble's area is its text.
    const covered = blocks.some(b => {
      const [x1, y1, x2, y2] = b.xyxy;
      const cx = (x1 + x2) / 2, cy = (y1 + y2) / 2;
      if (cx >= bb[0] && cx <= bb[2] && cy >= bb[1] && cy <= bb[3]) return true;
      const bubbleArea = boxArea(bb);
      return bubbleArea > 0 && overlapArea(b.xyxy, bb) >= bubbleArea / 2;
    });
    if (covered) continue;
    // Duplicate/overlapping bubble detections promote once: same
    // 0.3 IoU threshold mergeOverlappingBoxes uses for text boxes,
    // or half of the smaller bubble overlapped.
    const dup = promotedBoxes.some(pb => boxIoU(bb, pb) > 0.3 ||
      overlapArea(bb, pb) >= Math.min(boxArea(bb), boxArea(pb)) / 2);
    if (dup) continue;
    const tight = tightenBubbleToText(rgba, w, h, bb);
    const b = makeTextBlock({ xyxy: clampBox(tight || bb, w, h) });
    b.text_class = 'text_bubble';
    b.bubble_xyxy = bb;
    b.font_color = extractFgColor(rgba, w, b.xyxy);
    b.source_lang = settings.sourceLang;
    b.target_lang = settings.targetLang;
    blocks.push(b);
    promotedBoxes.push(bb);
    promotedCount++;
  }
  const out = sortBlocks(blocks, true);
  // How many blocks came from bubbles with no text box (0 on a page
  // where detection is already good — the promotion is a no-op there).
  // The run logs it so over-firing on other pages is visible, not silent.
  out.promotedCount = promotedCount;
  return out;
}

// Tighten a bubble box to the words inside it (page coords), for the
// OCR crop of a promoted bubble. Uses the mask module's content
// detection (Otsu + connected components), which drops the bubble
// outline (it touches the crop edge and is one large component) and
// keeps the text. Returns null when no content is found.
function tightenBubbleToText(rgba, w, h, bubbleXyxy) {
  const [bx1, by1, bx2, by2] = bubbleXyxy.map(v => Math.round(v));
  const cx1 = Math.max(0, bx1), cy1 = Math.max(0, by1);
  const cx2 = Math.min(w, bx2), cy2 = Math.min(h, by2);
  if (cx2 <= cx1 || cy2 <= cy1) return null;
  const crop = cropRGBA(rgba, w, cx1, cy1, cx2, cy2);
  const mask = detectContentMaskInBbox(crop.data, crop.w, crop.h);
  let x1 = crop.w, y1 = crop.h, x2 = -1, y2 = -1;
  for (let y = 0; y < crop.h; y++) {
    for (let x = 0; x < crop.w; x++) {
      if (!mask[y * crop.w + x]) continue;
      if (x < x1) x1 = x;
      if (x > x2) x2 = x;
      if (y < y1) y1 = y;
      if (y > y2) y2 = y;
    }
  }
  if (x2 < 0) return null;
  return [cx1 + x1, cy1 + y1, cx1 + x2 + 1, cy1 + y2 + 1];
}

// ---------------------------------------------------------------- debug helpers
async function rgbaToDataURL(rgba, w, h, maxDim = 420) {
  const scale = Math.min(1, maxDim / Math.max(w, h));
  const dw = Math.max(1, Math.round(w * scale)), dh = Math.max(1, Math.round(h * scale));
  // Canvas guard: the full-res src canvas can exceed browser limits on long
  // strips (e.g. 413x15402) even when the output is small. Downscale the
  // working buffer first if needed.
  const gs = renderScale(w, h);
  let gw = w, gh = h, grasp = rgba;
  if (gs < 1) {
    gw = Math.max(1, Math.round(w * gs)); gh = Math.max(1, Math.round(h * gs));
    grasp = resizeBilinearRGBA(rgba, w, h, gw, gh);
  }
  const src = makeCanvas(gw, gh);
  src.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(grasp), gw, gh), 0, 0);
  // Never upscale back past the capped buffer (SW-A M14): the output
  // canvas at original dims was exactly the over-limit canvas the
  // guard exists to avoid (413x15402 strip). Render scales the image
  // to the element; block coords travel separately in w/h space.
  const outScale = Math.min(1, gw / dw, gh / dh);
  const ow = Math.max(1, Math.round(dw * outScale)), oh = Math.max(1, Math.round(dh * outScale));
  const c = makeCanvas(ow, oh);
  c.getContext('2d').drawImage(src, 0, 0, ow, oh);
  const blob = await canvasToBlob(c, WEBP_TYPE, WEBP_QUALITY);
  const buf = await blob.arrayBuffer();
  let bin = '';
  const bytes = new Uint8Array(buf);
  for (let i = 0; i < bytes.length; i += 8192) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
  }
  return 'data:image/webp;base64,' + btoa(bin);
}

function maskToRGBA(mask, w, h) {
  const out = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const v = mask[i] ? 255 : 0;
    out[i * 4] = v; out[i * 4 + 1] = v; out[i * 4 + 2] = v; out[i * 4 + 3] = 255;
  }
  return out;
}

const emitDebugDeadRuns = new Set();
async function emitDebug(runId, tabId, settings, stage, payload) {
  if (runs.get(runId)?.drivePre) return; // background pre: never touch front panel
  if (!settings.debugMode) return;
  // Dead-tab memory (SW-A M15): with a dead/hung content script every
  // stage of every picture used to pay the full 5s race, silently.
  // A rejection (no receiver) marks the run dead for debug sends and
  // logs once; later stages skip instantly. A mere timeout does not
  // mark dead (the panel may just be slow), but the race is short —
  // debug display must not stall the pipeline it observes. 500ms is
  // the capture-canvas race magnitude: a live panel answers in ms.
  if (emitDebugDeadRuns.has(runId)) return;
  let timedOut = false;
  try {
    await Promise.race([
      chrome.tabs.sendMessage(tabId, {
        type: MSG.DEBUG_STAGE, runId, stage, payload, debug: true,
      }),
      new Promise((_, rej) => setTimeout(() => { timedOut = true; rej(new Error('emitDebug timeout')); }, 500)),
    ]);
  } catch (e) {
    if (!timedOut) {
      emitDebugDeadRuns.add(runId);
      diagPush('Debug panel unreachable for this run (' + String((e && e.message) || e).slice(0, 80) + '); skipping further debug stages.');
    }
  }
}

// DIAGNOSTIC (temporary): send the panel log WITHOUT the debugMode
// gate (emitDebug returns early when debugMode is off, so the user
// would never see it). Same 5s race + swallow as emitDebug, plus
// debug:true so the panel auto-shows and renders this tab at once.
// This function itself stays ungated: failure and recovery paths call
// it precisely because the user needs the log then. The SUCCESS path
// gates before calling (see there, 1.4.0 M1), so non-debug users do
// not get a panel pop on every good run.
async function sendDiagLog(tabId, runId) {
  if (runs.get(runId)?.drivePre) return;
  try {
    // Same 5s race as emitDebug (the MSG_TIMEOUT_MS value, inlined): a
    // hung sendMessage must not stall the failure/recovery path that calls
    // this. No event exists — the reply is the only signal.
    await Promise.race([
      chrome.tabs.sendMessage(tabId, {
        type: MSG.DEBUG_STAGE, runId, stage: 'diaglog',
        payload: { title: 'Diagnostic log', log: diagLogBuf.join('\n') },
        debug: true,
      }),
      new Promise((_, rej) => setTimeout(() => rej(new Error('sendDiagLog timeout')), 5000)),
    ]);
  } catch { /* content script not there yet or send hung */ }
}

// FIX1: persisted run records (Firefox background-death recovery).
// The in-memory runs map dies with the background page, so a run in flight
// when the background died would leave its pill frozen forever. A minimal
// record per run lives in storage.local (already permitted; storage.session
// availability on Firefox 115 is uncertain, so local is the safe choice).
// Written on run start + on stage change only (not on every progress tick,
// so a 100-tile inpaint costs ~8 writes, not 100+). Removed on run end
// (finally) and by the alarm/orphan recovery paths. Best-effort: every
// call is fire-and-forget and never throws into the pipeline. Single-run
// assumption: concurrent runs share one map key, so two runs starting in
// the same instant could clobber each other (read-modify-write); the
// common case (one run at a time) is exact.
const ACTIVE_RUNS_KEY = 'ct-active-runs';
const persistedStageByRun = new Map(); // runId -> last stage written
// 2.1.58: serialize ALL run-record writes through one promise chain.
// persistRunRecord / clearRunRecord read the whole ct-active-runs object,
// change one run, and write it back — fire-and-forget, with no lock. Two
// writes overlapping lose one update. The 2.1.57 line that re-stores the
// page address passes a url but NO resume count: if it read before the
// run-start write landed, it wrote the count back as 0 while keeping the
// page, so the max-2 loop guard never tripped and the run resumed forever.
// Queued writes run one at a time, in call order, so a later write always
// sees the earlier write's result.
let recordQueue = Promise.resolve();
function queueRecordOp(op) {
  const p = recordQueue.then(op, op);
  recordQueue = p.catch(() => {});
  return p;
}
// extra carries auto-resume info at run start ({ resumes, url, auto,
// pageUrl }); later stage updates preserve it from the previous record
// so it is not lost. resumes = how many times this run has already been
// auto-resumed (loop guard); url = the tab's address at run start
// (same-page check); auto = auto-translate run or manual (orphan
// recovery resumes with the same flag — a resumed manual run must never
// count quota, a resumed auto run still does); pageUrl = the live page
// address the run started on, when the trigger knew it (render guard).
async function persistRunRecord(runId, tabId, stage, extra) {
  return queueRecordOp(async () => {
    try {
      const all = (await chrome.storage.local.get(ACTIVE_RUNS_KEY))[ACTIVE_RUNS_KEY] || {};
      const prev = all[runId];
      all[runId] = {
        tabId, stage,
        startedAt: (prev && prev.startedAt) || Date.now(),
        updatedAt: Date.now(),
        resumes: (extra && extra.resumes != null) ? extra.resumes : ((prev && prev.resumes) || 0),
        url: (extra && extra.url) || (prev && prev.url) || '',
        auto: (extra && extra.auto != null) ? !!extra.auto : (prev && prev.auto != null ? !!prev.auto : undefined),
        pageUrl: (extra && extra.pageUrl) || (prev && prev.pageUrl) || '',
        // mlType names the ML op in flight. An explicit extra.mlType
        // (dispatch, or '' when the last op ends) wins. Otherwise a
        // live in-flight op keeps its mlType across ANY stage change —
        // the parallel translate/mask branches tick their own stages
        // while inpaint ML runs, and clearing there made a death in
        // that window read as non-ML. With nothing in flight, a stage
        // change clears it (keeping the old value made every later
        // death look like an ML death); same-stage persists keep it.
        mlType: (extra && 'mlType' in extra) ? (extra.mlType || '')
          : ((typeof mlTypeInFlight !== 'undefined' && mlTypeInFlight.get(runId)?.type)
            || (prev && prev.stage === stage ? prev.mlType : '') || ''),
        mlAt: (extra && 'mlType' in extra) ? (extra.mlType ? (extra.mlAt || Date.now()) : 0)
          : ((typeof mlTypeInFlight !== 'undefined' && mlTypeInFlight.get(runId)?.at)
            || (prev && prev.stage === stage ? (prev.mlAt || 0) : 0)),
        degraded: (extra && extra.degraded != null) ? !!extra.degraded : !!(prev && prev.degraded),
        srcUrl: (extra && extra.srcUrl) || (prev && prev.srcUrl) || '',
        uid: (extra && extra.uid) || (prev && prev.uid) || '',
        scope: (extra && extra.scope) || (prev && prev.scope) || '',
      };
      await chrome.storage.local.set({ [ACTIVE_RUNS_KEY]: all });
      persistedStageByRun.set(runId, stage);
    } catch (e) {
      // Log it, and mark the stage attempted: leaving the map unset
      // made setProgress re-queue the same failing write on every
      // progress tick. The next stage change retries naturally.
      persistedStageByRun.set(runId, stage);
      diagPush('Run record write failed (' + stage + '): ' + String((e && e.message) || e).slice(0, 80));
    }
  });
}
async function clearRunRecord(runId) {
  return queueRecordOp(async () => {
    try {
      const all = (await chrome.storage.local.get(ACTIVE_RUNS_KEY))[ACTIVE_RUNS_KEY] || {};
      if (all[runId]) {
        delete all[runId];
        await chrome.storage.local.set({ [ACTIVE_RUNS_KEY]: all });
      }
    } catch (e) {
      diagPush('Run record clear failed: ' + String((e && e.message) || e).slice(0, 80));
    } finally {
      persistedStageByRun.delete(runId);
      // A wedged/swept run's ML call may never settle to end its
      // mlType entry; the record is gone, so the entry is moot.
      if (typeof mlTypeInFlight !== 'undefined') mlTypeInFlight.delete(runId);
    }
  });
}

// Crash-stage diagnostic (2.3.11): record the fine stage in the persisted
// run record (chrome.storage.local survives a process kill) WITHOUT
// touching the pill — setProgress would also send a pill update, and these
// micro-stages are for the orphan-recovery "died at stage X" line only.
// Called before each heavy step in runPipeline and before each capture
// attempt, so a death leaves the exact step instead of the run-start
// default 'capture'. Fire-and-forget, deduped like setProgress.
function persistDiagStage(runId, stage) {
  const t = runs.get(runId)?.tabId;
  if (t != null && persistedStageByRun.get(runId) !== stage) persistRunRecord(runId, t, stage);
}

// FIX2: run-scoped keep-alive. Firefox MV3 background.page is a
// non-persistent event page (MDN: `persistent` defaults to false in
// MV3 and setting it true is an error; the page may be unloaded when
// idle). Two runs in a row died mid-inpaint (~24s in) and were only
// recovered by FIX1 — prevention is needed, with recovery staying as
// backup. Two mechanisms, both opened on run start and closed in
// runPipeline finally (success, failure, cancel), so they never hold
// the background alive forever:
// (1) A long-lived runtime Port held open for the run. An open port is
// the standard event-page keep-alive: the page counts as active while
// any port is open. Self-connect (background connects to itself) with
// a top-level onConnect listener that accepts the keepalive name —
// without a listener the port is invalid immediately.
// (2) A periodic alarm (1 min) named ct-keepalive:<runId>. Each fire
// dispatches an event (activity) and, if the page was unloaded anyway,
// wakes a fresh page (which then runs FIX1 recovery instead of
// freezing). ml-bridge's onAlarm ignores non-ct-ml: names, and this
// listener ignores ct-ml: names, so neither interferes with ML alarms.
// Neither mechanism touches ML, timers, or recovery paths.
const keepAlivePorts = new Map(); // runId -> Port (outgoing end)
const keepAliveIncoming = new Set(); // incoming ends, held so they are not GC'd
function keepAliveStart(runId) {
  try {
    if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.connect) {
      const port = chrome.runtime.connect({ name: 'ct-keepalive' });
      port.onDisconnect.addListener(() => {
        keepAlivePorts.delete(runId);
      });
      keepAlivePorts.set(runId, port);
    }
  } catch {}
  try {
    if (typeof chrome !== 'undefined' && chrome.alarms) {
      const p = chrome.alarms.create('ct-keepalive:' + runId, { periodInMinutes: 1 });
      if (p && p.catch) p.catch(() => {});
    }
  } catch {}
}
function keepAliveStop(runId) {
  try {
    const port = keepAlivePorts.get(runId);
    if (port) { try { port.disconnect(); } catch {} keepAlivePorts.delete(runId); }
  } catch {}
  try {
    if (typeof chrome !== 'undefined' && chrome.alarms) {
      const p = chrome.alarms.clear('ct-keepalive:' + runId);
      if (p && p.catch) p.catch(() => {});
    }
  } catch {}
}
// FIX3: also accept the content-script-held keep-alive Port
// (ct-keepalive-tab). FIX2's self-connect Port (both ends in the
// background) did not prevent a third mid-inpaint death, so the hold
// must come from a DIFFERENT context: the tab's content script, which
// opens it on run-started and heartbeats every 20s. An open channel to
// another context, with messages across it, is the documented activity
// that keeps an event page / worker alive; a silent self-connect is
// not. Held in keepAliveIncoming so it is not GC'd. Heartbeats are
// activity only — never logged per-beat (that would flood the panel
// log) and never touch runs or ML.
// 2.0.24: also accept the benchmark keep-alive Port
// (ct-bench-keepalive). The offscreen doc opens it only while the
// thread benchmark measures and heartbeats every 20s, so the doc is
// not frozen/throttled mid-measurement; it disconnects when the bench
// ends or is cancelled. Same rule as the run keep-alive: a Port from a
// different context, with messages across it.
if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onConnect) {
  chrome.runtime.onConnect.addListener((port) => {
    if (!port || (port.name !== 'ct-keepalive' && port.name !== 'ct-keepalive-tab' && port.name !== 'ct-bench-keepalive')) return;
    keepAliveIncoming.add(port);
    port.onDisconnect.addListener(() => { keepAliveIncoming.delete(port); });
    try { port.onMessage.addListener(() => { /* heartbeat activity only */ }); } catch {}
  });
}
if (typeof chrome !== 'undefined' && chrome.alarms && chrome.alarms.onAlarm) {
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (!alarm || !alarm.name) return;
    if (alarm.name === 'ct-auto-watch') {
      // 2.4.48: Vivaldi navigation backstop (see autoWatchCheck).
      try { const p = autoWatchCheck(); if (p && p.catch) p.catch(() => {}); } catch {}
      return;
    }
    if (alarm.name === MODEL_WATCHDOG_ALARM) {
      // Model-download watchdog (2.3.2): restart a download that died
      // outside a run. Fire-and-forget; the tick guards itself.
      try { const p = modelWatchdogTick(); if (p && p.catch) p.catch(() => {}); } catch {}
      return;
    }
    if (!alarm.name.startsWith('ct-keepalive:')) return;
    // The dispatch itself is the activity signal. But an alarm whose
    // run no longer exists (worker died mid-pre-translate, record
    // wiped by a version change) must clear itself — nobody else
    // ever did, so it woke the worker every minute forever (SW-A
    // M4). A live run's entry exists before its alarm is created, so
    // this can never clear a just-started run's alarm.
    const keepAliveRunId = alarm.name.slice('ct-keepalive:'.length);
    if (!runs.has(keepAliveRunId)) {
      try { const p = chrome.alarms.clear(alarm.name); if (p && p.catch) p.catch(() => {}); } catch {}
    }
  });
}

// DIAGNOSTIC (temporary): count every failed progress send to the tab,
// so the log shows the TRUE total (not a pasted sample) plus when the
// tab last responded. Broadcast failures are not logged: the popup is
// normally closed, so those failures are expected, not a signal.
let diagProgressFails = 0;
let diagProgressLastOk = 0;
let lastProgressFailRunId = null;
// currentRun ownership (SW-A M6): only the newest live foreground
// run may own the popup status. A cancelled/superseded/zombie run's
// late tick, or a pre-translate job's progress, used to overwrite it
// unconditionally — popup showed the wrong stage/error, and an old
// run's grantHosts could be offered on a different site. Targeted
// pill sends below still go out (the tab's latestRunId gates them);
// only the shared currentRun is guarded.
function canOwnCurrentRun(runId) {
  const entry = runs.get(runId);
  if (!entry || entry.tabId === null || entry.tabId === undefined) return false;
  if (currentRun && currentRun.runId === runId) return true;
  if (entry.cancelled) return false;
  if (!currentRun) return true;
  const owner = runs.get(currentRun.runId);
  if (!owner || owner.cancelled || isRunStale(owner)) return true;
  return (entry.seq || 0) >= currentRunSeq;
}
function setProgress(runId, stage, progress, extra = {}) {
  if (runs.get(runId)?.drivePre) { const e=runs.get(runId); if(e) e.lastProgressAt=Date.now(); return; }
  if (canOwnCurrentRun(runId)) {
    currentRun = { runId, stage, progress };
    currentRunSeq = runs.get(runId)?.seq || currentRunSeq;
  }
  // 2.4.31: every progress report is proof the run is alive — stamp
  // it so the staleness bound (isRunStale) can tell a wedged run from
  // a live one.
  const entry = runs.get(runId);
  if (entry) entry.lastProgressAt = Date.now();
  // FIX1: persist stage changes only (not every progress tick, and never
  // 'done'/'cancelled' — the finally below clears the record anyway).
  // Fire-and-forget: never blocks progress updates.
  if (stage !== 'done' && stage !== 'cancelled' && stage !== 'idle' && persistedStageByRun.get(runId) !== stage) {
    const t = runs.get(runId)?.tabId;
    if (t != null) persistRunRecord(runId, t, stage);
  }
  // 2.3.85 (one tab at a time): the run's tab rides along so the popup can
  // tell "my tab's run" from "another tab's run" without a round-trip.
  const tabId = runs.get(runId)?.tabId;
  const payload = { type: MSG.RUN_PROGRESS, runId, stage, progress, ...extra,
    ...(tabId != null ? { tabId } : {}) };
  chrome.runtime.sendMessage(payload).catch(() => {});
  // Targeted copy for the tab's status pill (broadcasts reach every tab).
  if (tabId != null) {
    chrome.tabs.sendMessage(tabId, { ...payload, direct: true }).then(
      () => { diagProgressLastOk = Date.now(); },
      () => {
        diagProgressFails++;
        // One line per run: a dead content script fails EVERY progress
        // tick (~7 stages x N pictures of the same line). The first
        // failure is the actionable fact ("progress sends are failing
        // for this run"); the total is in the run-end line. Log only
        // the first failure of each run.
        if (lastProgressFailRunId !== runId) {
          lastProgressFailRunId = runId;
          diagPush('Progress update could not be sent (content script unreachable) — first failure this run, stage ' + stage + '.');
        }
      }
    );
  }
}

function broadcastError(runId, error, grant) {
  if (runs.get(runId)?.drivePre) return;
  // The failed run's image hosts are kept on currentRun so the popup can
  // offer a one-click grant for ALL of them at once (ct/get-status ->
  // refreshSite). One ask, every pic: the grant must cover every host the
  // run needs, not just the first one, or the user has to grant again for
  // the next host. grant.hosts is the full list; grant.host is the first
  // (kept for the single-host fallback and the label).
  if (canOwnCurrentRun(runId)) {
    const ownerEntry = runs.get(runId);
    const grantOwner = hostOf((ownerEntry && (ownerEntry.pageUrl || ownerEntry.tabUrl)) || '') || '';
    currentRun = { runId, stage: 'error', progress: 0, error,
      ...(ownerEntry && ownerEntry.tabId != null ? { tabId: ownerEntry.tabId } : {}),
      ...(grantOwner ? { grantOwner } : {}),
      ...(grant && grant.host ? { grantHost: grant.host, grantLabel: grant.label || grant.host } : {}),
      ...(grant && Array.isArray(grant.hosts) && grant.hosts.length ? { grantHosts: grant.hosts } : {}) };
    currentRunSeq = runs.get(runId)?.seq || currentRunSeq;
  }
  const payload = { type: MSG.RUN_PROGRESS, runId, stage: 'error', error };
  if (grant && grant.host) { payload.grantHost = grant.host; payload.grantLabel = grant.label || grant.host; }
  if (grant && Array.isArray(grant.hosts) && grant.hosts.length) payload.grantHosts = grant.hosts;
  // Manual single-picture scope rides to the pill: its Allow button
  // must re-run THAT picture (srcUrl/uid/frame), not the whole page.
  if (grant && grant.srcUrl) payload.grantSrcUrl = grant.srcUrl;
  if (grant && grant.uid) payload.grantUid = grant.uid;
  if (grant && grant.frameId != null) payload.grantFrameId = grant.frameId;
  // 2.3.85 (one tab at a time): the run's tab rides along, same as setProgress.
  const errTabId = runs.get(runId)?.tabId;
  if (errTabId != null) payload.tabId = errTabId;
  chrome.runtime.sendMessage(payload).catch(() => {});
  const tabId = errTabId;
  if (tabId != null) {
    chrome.tabs.sendMessage(tabId, { ...payload, direct: true }).catch(() => {});
  }
}

// ---------------------------------------------------------------- page cache
// Incognito tabs never touch the page cache — no reads, no writes. When the
// tab can't be inspected we err on the side of not caching.
async function isIncognitoTab(tabId) {
  try {
    const tab = await chrome.tabs.get(tabId);
    return !!tab.incognito;
  } catch {
    return true;
  }
}

// Send the render payload to the page and verify it landed. Shared by the
// live pipeline and the page-cache hit path (which re-sends a stored entry).
// extra.srcUrl names the exact <img> by URL; extra.uid names it by uid.
// The render tries uid first, then srcUrl — the uid is a DOM attribute
// lost if the site swaps the <img> between inventory and render, but the
// src survives the swap. Identity: srcUrl rides along so the page can
// verify the uid element still shows THIS picture before painting (an
// SPA reader can recycle the element for a different picture during a
// long run); on mismatch it must re-find by src, preferring the visible
// copy, or refuse — painting by uid alone put one picture's translation
// over another and overwrote its original marker. The no-uid/no-src
// auto path replaces the detected main image.
async function sendRender(tabId, runId, mode, imageDataUrl, w, h, blocks, timings, debug, extra = {}) {
  // Final paint gate (re-audit M1): a cancelled run — including a
  // swept wedged run whose entry is gone but whose tombstone
  // remains — never paints, whatever path revived it. Callers
  // checkCancelled before rendering, but an await between that
  // check and this send is exactly where a sweep lands.
  checkCancelled(runId);
  // DIAGNOSTIC (temporary): delivery is the decisive step — log the
  // attempt, any send failure, and the reply, so the log shows whether
  // the run finished inpaint and failed only at delivery.
  let renderRes;
  try {
    // pageUrl: the page this run started on (runs entry, stamped by
    // runPipeline from the trigger's live URL) — the page compares it
    // with its current location and refuses to paint after an SPA
    // navigation. Absent when the trigger had no live URL; the page
    // then falls back to its RUN_STARTED record.
    const pageUrl = extra.pageUrl || runs.get(runId)?.pageUrl || '';
    let viewerFrame = null;
    const driveId = (typeof drivePicId === 'function' && (drivePicId(extra.srcUrl || '') || drivePicId((typeof drivePicFromClaimUrl === 'function' && drivePicFromClaimUrl(pageUrl)) || ''))) || '';
    let drivePreviewOpen = false;
    if (!extra.noViewer && driveId) {
      viewerFrame = (typeof driveViewerFrameFor === 'function') ? driveViewerFrameFor(tabId, driveId) : null;
      if (typeof drivePreviewLive === 'function') drivePreviewOpen = !!(await drivePreviewLive(tabId, driveId).catch(() => ''));
      if (!drivePreviewOpen) {
        // Preview not open: the recorded viewer frame is stale and
        // must not paint, but the TAP frame (where the pressed /
        // inventoried picture actually lives — an iframe embedding
        // a Drive-id picture) is still the render target. Dropping
        // it sent the render to frame 0, which does not hold it.
        viewerFrame = (extra.frameId != null && extra.frameId !== viewerFrame)
          ? extra.frameId : null;
      }
    } else if (!extra.noViewer && extra.frameId != null) viewerFrame = extra.frameId;
    const attemptRender = (frameId, broadcastViewer, identityOnly) => { checkCancelled(runId); return withTimeout(chrome.tabs.sendMessage(tabId, {
      type: MSG.RENDER, runId, mode, viewerOnly: !identityOnly && (frameId != null || !!broadcastViewer), targetedFrame: !broadcastViewer && !identityOnly && frameId != null, identityOnly: !!identityOnly,
      imageDataUrl, width: w, height: h,
      blocks, timings, debug,
      ...(extra.srcUrl ? { srcUrl: extra.srcUrl } : {}),
      ...(extra.uid ? { uid: extra.uid } : {}),
      ...(pageUrl ? { pageUrl } : {}),
    }, (broadcastViewer || identityOnly) ? undefined : { frameId: frameId != null ? frameId : 0 }), DATA_TIMEOUT_MS, 'render'); };
    if (drivePreviewOpen) {
      // Viewer is the picture on screen: it must confirm. A top-frame
      // thumbnail confirm alone reported done, screen unchanged.
      // A targeted viewer render that THROWS (frame gone, port
      // closed, timeout) gets the same closed-preview grid fallback
      // as a refusal: preview no longer live -> top copy is the
      // screen; preview still open -> the throw stands (round5 A3).
      let viewerError = null;
      // Round8 A1: a viewerOnly BROADCAST (viewer frame unrecorded)
      // is answered only by the proven viewer — after a flip every
      // frame stays silent (top included: viewerOnly excludes it),
      // so the send hung the full 30s render timeout before any
      // fallback. Probe for a proven viewer holder first (700ms,
      // only that frame answers); no holder: skip the broadcast
      // and go straight to the preview-closed/top fallback below.
      let broadcastViewer = viewerFrame == null;
      if (broadcastViewer) {
        const holder = await withTimeout(chrome.tabs.sendMessage(tabId,
          { type: 'ct/frame-has-picture', viewerOnly: true, picId: driveId,
            srcUrl: extra.srcUrl || '', uid: extra.uid || '' }),
          700, 'frame has picture').catch(() => null);
        if (!holder || !holder.ok) {
          broadcastViewer = false;
          viewerError = new Error('render failed: Drive preview frame did not confirm');
        }
      }
      if (viewerFrame != null || broadcastViewer) {
        try {
          renderRes = await attemptRender(viewerFrame, broadcastViewer);
        } catch (e) {
          viewerError = e;
          renderRes = null;
        }
      }
      if (!renderRes || renderRes.ok === false || renderRes.replaced === false) {
        if (typeof drivePreviewLive === 'function' && !(await drivePreviewLive(tabId, driveId).catch(() => ''))) {
          renderRes = await attemptRender(null); // preview closed mid-render: page copy is the screen now
        } else if (viewerError) throw viewerError;
      } else {
        await attemptRender(null).catch(() => null); // grid thumbnail copy, best effort
      }
    } else if (extra.frameUnknown && viewerFrame == null) {
      // Frame-unknown (identity-broadcast find, round6 A1): probe
      // first (only a frame holding this picture answers), then an
      // identity-only broadcast render — only the proven holding
      // frame paints/answers. A stale/non-proven broadcast reply
      // is NON-terminal (round6 A2): the known top frame 0 still
      // gets its targeted attempt before this render can fail.
      const probe = await withTimeout(chrome.tabs.sendMessage(tabId,
        { type: 'ct/frame-has-picture', srcUrl: extra.srcUrl || '', uid: extra.uid || '' }),
        700, 'frame has picture').catch(() => null);
      if (probe && probe.ok) {
        renderRes = await attemptRender(null, false, true).catch(() => null);
      }
      if (!renderRes || renderRes.ok === false || renderRes.replaced === false) {
        const topRes = await attemptRender(null); // top stale/refusal is authoritative
        // Top confirm wins over a stale broadcast refusal; a top
        // refusal keeps the broadcast diag/error shape below.
        if (topRes && topRes.ok !== false && topRes.replaced !== false) renderRes = topRes;
        else if (!renderRes) renderRes = topRes;
      }
    } else {
      let tapError = null;
      renderRes = await attemptRender(viewerFrame).catch((e) => {
        if (viewerFrame == null || viewerFrame === 0) throw e;
        tapError = e;
        return null;
      });
      if ((!renderRes || renderRes.ok === false || renderRes.replaced === false) &&
          viewerFrame != null && viewerFrame !== 0) {
        // Tap-frame fallback to the top copy ONLY on proof the tap
        // frame is gone/closed: an explicit frameClosed refusal
        // (zero-size retained viewer), a send error naming a gone
        // frame, or a probe proving the preview closed. Any other
        // refusal (stale run, page changed, picture not found,
        // timeout) means the tap frame may still be the screen —
        // a top thumbnail confirm then reported done with the
        // screen unchanged. No proof: keep the refusal, fail.
        let goneOrClosed = !!(renderRes && renderRes.frameClosed === true);
        const errText = String((tapError && tapError.message) || tapError || '');
        if (!goneOrClosed && /no frame with id|receiving end does not exist|message port closed|no tab with id|tab was closed/i.test(errText)) {
          goneOrClosed = true;
        }
        if (!goneOrClosed) {
          const probe = async (frameId) => {
            try { return await withTimeout(chrome.tabs.sendMessage(tabId, { type: 'ct/drive-current-picture' }, { frameId }), MSG_TIMEOUT_MS, 'drive current'); }
            catch { return null; }
          };
          const tapProbe = await probe(viewerFrame);
          if (tapProbe && tapProbe.ok === true && tapProbe.viewer && !(tapProbe.open ?? tapProbe.visible)) goneOrClosed = true;
          else if (driveId) {
            const topProbe = await probe(0);
            if (topProbe && topProbe.ok === true &&
                (topProbe.viewer === false || (topProbe.viewer && !(topProbe.open ?? topProbe.visible)))) goneOrClosed = true;
          }
        }
        if (goneOrClosed) {
          checkCancelled(runId);
          renderRes = await attemptRender(null);
        } else if (!renderRes && tapError) {
          throw tapError;
        }
      }
    }
  } catch (e) {
    diagPush('Could not send the finished picture to the page: ' + String((e && e.message) || e).slice(0, 120));
    throw e;
  }
  // Surface a content-side render failure instead of silently reporting
  // "done" while the original image is still on the page.
  if (!renderRes || renderRes.ok === false) {
    throw new Error('render failed: ' + String((renderRes && renderRes.error) || 'no response from page'));
  }
  if (renderRes.replaced === false) {
    // 2.2.18: the page says why the put-back missed (uid asked for, page
    // URL, pictures on the page now, their uids) — log it before throwing,
    // so the next failure explains itself in the diag log.
    if (renderRes.diag) diagPush(String(renderRes.diag).slice(0, 800));
    throw new Error('render failed: could not find the page image to replace');
  }
  // A render that landed via a fallback (uid element reused for another
  // picture, re-found by src) is a success, but not a silent one: the
  // page's diag names the path, so a pasted log shows the identity
  // check fired instead of leaving "done, screen unchanged" unexplained.
  if (renderRes.diag) diagPush(String(renderRes.diag).slice(0, 800));
  return renderRes;
}

// Cache hit: re-send the stored translated page. The runId is the one the
// page already knows (RUN_STARTED went out before capture), and the message
// shape is identical to the live pipeline's — the content script can't tell
// the difference, and re-composites the text with the CURRENT font settings.
// Tier-1 hit with a new targetLang: translate the OCR'd blocks only,
// skipping detect/OCR/inpaint entirely. Stores the Tier-2 entry for next time.
// uid names the <img> for the multi-pic render; onProgress maps the stage
// onto this image's slice of the run (defaults to the whole run).
async function renderFromTier1(tabId, runId, tier1Entry, tier1Key, settings, timings, srcUrl, rgba, w, h, mode, tier, uid, onProgress, onWorkDone, frameId, frameUnknown) {
  checkCancelled(runId);
  const progress = onProgress || ((stage, frac, extra) => setProgress(runId, stage, frac, extra || {}));
  progress('translate', 0.5);
  const t0 = performance.now();
  // Blocks from Tier-1 have OCR text but no translations.
  const blocks = tier1Entry.blocks.map(b => ({ ...b }));
  // All-empty OCR text (a Tier-1 entry written by a run whose OCR
  // found nothing): nothing to translate, render, or count. Without
  // this gate the empty blocks translated to empty strings,
  // onWorkDone still recorded the quota entry, and the inpainted
  // base rendered with no text over it. noText is the caller's
  // not-translated/not-counted shape (same as the foreground
  // no-blocks return).
  if (!blocks.some(b => b && typeof b.text === 'string' && b.text.trim())) {
    diagPush('  No text in this picture (cached OCR is empty) — not counting quota.');
    return { runId, ok: true, noText: true };
  }
  // Source language was resolved at Tier-1 write time — reuse it verbatim
  // instead of re-detecting (G10). Entries written before this field existed
  // fall back to detection.
  let effSettings = settings;
  if (settings.sourceLang === 'auto') {
    const resolved = tier1Entry.sourceLang || detectPageLang(blocks.map(b => b.text));
    effSettings = { ...settings, sourceLang: resolved || 'ja' };
  }
  // Failover is free, not a Pro feature (2026-11-26): never gated by
  // the daily limit, so a Gemini failure always falls over to Google.
  const runController = runs.get(runId)?.abortController || new AbortController();
  // Tier-1 translate needs its own 30s abort (the full pipeline has one;
  // this path had none, so a stalled backend hung forever). Local
  // controller: aborting the run's controller would trip the
  // checkCancelled below even after a rescued translation.
  const translateController = new AbortController();
  if (runController.signal?.aborted) { try { translateController.abort(); } catch {} }
  else runController.signal?.addEventListener('abort', () => { try { translateController.abort(); } catch {} }, { once: true });
  // 30s aborts the CURRENT translate attempt so translateBlocks can fail
  // over to the next backend — it matches the deadlineMs=30000 argument
  // passed to translateBlocks below (translators.js), so the abort and the
  // callee's own deadline agree. No event exists: a stalled backend gives
  // no signal, so an AbortController timer is the only way to bound it.
  const tier1TimeoutId = setTimeout(() => { try { translateController.abort(); } catch {} }, 30000);
  const failoverNotice = (p) => {
    if (p && p.failoverFrom && p.failoverTo) {
      logFailoverLine(p);
      chrome.tabs.sendMessage(tabId, {
        type: MSG.PILL_NOTICE,
        text: `Engine ${p.failoverFrom} failed — retrying with ${p.failoverTo}`,
        sticky: false,
      }).catch(() => {});
    }
  };
  let translated;
  try {
    translated = await translateBlocks(blocks, effSettings, failoverNotice, translateController.signal, 30000, () => isCancelled(runId));
  } finally {
    clearTimeout(tier1TimeoutId);
  }
  blocks.forEach((b, i) => { b.translation = translated[i]; });
  const partialBad = blocks.filter(b => b && b.partialTranslation).length;
  const translateMs = Math.round(performance.now() - t0);
  timings.translate = translateMs;
  // Store Tier-2 entry for next time — BEFORE the cancel check and
  // render (James, 2026-12-17: cache work when it is done, not at the
  // very end). A cancel/navigation after translation finished must
  // not discard it; the retry then full-cache-hits instead of
  // re-translating. onWorkDone records the quota entry at the same
  // moment, so the finished picture counts exactly once and the
  // retry's cache serve counts zero.
  // Cache proof for quota: true ONLY when the Tier-2 put actually
  // stored. Incognito / cache-disabled / oversize puts store
  // nothing, so quota then counts only after a successful render
  // (below), never before it — same rule as the stage writers.
  let tier2Saved = false;
  try {
    if (await isIncognitoTab(tabId)) { /* no cache write in incognito: not proven */ }
    else {
      // 2.3.6: never store an all-empty tier-2 entry — it would count
      // as a hit (an empty array is truthy) and re-render the original.
      if (!partialBad && Array.isArray(translated) && translated.some(t => typeof t === 'string' && t.trim())) {
        // Key by the backend that REALLY produced the text (blocks carry
        // backendUsed from translateBlocks), like writePageCache: keying
        // by the selected backend cached failover output under it, to be
        // served as its work after recovery (2026-12-14 audit M13).
        const actualBackend = blocks.find(b => b && b.backendUsed)?.backendUsed;
        tier2Saved = (await pageCachePut(buildCacheKeyTier2(tier1Key, settings, actualBackend), {
          translations: translated,
          targetLang: settings.targetLang,
          backend: actualBackend || settings.translationBackend,
          intendedBackend: settings.translationBackend,
        })) === true;
      }
    }
  } catch (e) {
    diagPush('Tier-2 cache write failed: ' + String((e && e.message) || e).slice(0, 120));
  }
  // All-empty translations are not a finished picture: no Tier-2
  // entry was stored above, so onWorkDone must not record quota
  // either (the pre-translate paths already refuse to count these),
  // and rendering would paint the text-erased base with nothing
  // over it. Leave the original picture; count nothing.
  if (!Array.isArray(translated) || !translated.some(t => typeof t === 'string' && t.trim())) {
    checkCancelled(runId);
    diagPush('  All translations empty — not counting quota.');
    return { runId, ok: true, noText: true };
  }
  // Round9 B1: cache proven = work done. Persist the quota debt
  // NOW, awaited, before the cancel check/render — a cancel or
  // worker death after Tier-2 landed counted zero and the retry
  // cache-served free.
  if (tier2Saved && typeof onWorkDone === 'function') await onWorkDone();
  checkCancelled(runId);
  try {
    const renderRes = await renderFromPageCache(tabId, runId, { ...tier1Entry, blocks }, settings, timings, srcUrl, { uid, onProgress: progress, frameId, frameUnknown: !!frameUnknown });
    // Round11 B2: render-only proof (Tier-2 not saved) must
    // AWAIT the quota debt — unawaited, the run finished and
    // the worker could die before the debt persisted, so the
    // finished picture counted zero. (Tier-2-saved already
    // awaited above; the repeat call is the idempotent no-op.)
    // A partial translation is not finished work: no quota until
    // a retry completes every bubble.
    if (!partialBad && (tier2Saved || (renderRes && renderRes.ok !== false))) { if (typeof onWorkDone === 'function') await onWorkDone(); }
    return { ...renderRes, ...(partialBad ? { partialTranslation: partialBad } : {}) };
  } catch (e) { if (tier2Saved && typeof onWorkDone === 'function') await onWorkDone(); throw e; }
}

async function renderFromPageCache(tabId, runId, entry, settings, timings, srcUrl, opts = {}) {
  checkCancelled(runId);
  // Multi-pic: the per-image loop owns progress (including the final
  // 'done'), so this only reports its own stage. The doneExtra is returned
  // for the loop to use on the final 'done'.
  const progress = opts.onProgress || ((stage, frac, extra) => setProgress(runId, stage, frac, extra || {}));
  progress('render', 0.96);
  // 2.4.35 (T1-17): heartbeat — the render round-trip is bounded at 30s
  // (DATA_TIMEOUT_MS) per send, but a dead content script that never
  // replies, retried across cache-hit pictures, can keep a run silent
  // long enough to look wedged. Re-stamp the render tick while waiting.
  await withLivenessBeat(() => progress('render', 0.96), () => sendRender(tabId, runId, entry.mode || 'replace',
    entry.imageDataUrl, entry.width, entry.height, entry.blocks,
    timings,
    settings.debugMode, { srcUrl, uid: opts.uid, frameId: opts.frameId, frameUnknown: !!opts.frameUnknown }));
  // Label the pill so a cache serve never looks like a fresh translate:
  // full hits say "from cache"; Tier-1-after-translate says which backend
  // actually translated (its blocks carry backendUsed from translateBlocks).
  // Without this, a cached run with Google blocked looked exactly like
  // Google working despite the block.
  const doneExtra = opts.fromCache
    ? { cached: true }
    : { backendLabel: BACKEND_SHORT_LABEL[entry.blocks?.[0]?.backendUsed || settings.translationBackend] || settings.translationBackend };
  return { runId, ok: true, cached: !!opts.fromCache, doneExtra };
}

// ---------------------------------------------------------------- pipeline
// opts.srcUrl: manual send (right-click) — translate this exact image,
// bypassing the minimum image size. Otherwise the auto path.
// ---------------------------------------------------------------- auto-download models (2.2.2)
// Models (~350MB) download themselves: once right after install (and
// after an update that changes them), and again at run start if they are
// still missing — the run waits with progress in the pill instead of
// failing. The Settings "Download all models" button stays as a manual
// fallback. Downloads run in the ML host (offscreen doc on Chrome,
// background page on Firefox), so a service-worker shutdown can't kill
// them mid-stream. Completion is read from IndexedDB, which is the
// source of truth — never the callMl result, whose 15-min timeout fires
// on slow downloads that are still progressing.
const modelDownloadInflight = new Map(); // fileId -> { startedAt, lastProgressAt?, lastProgressLoaded?, attempt }
// 2.4.41 M3-F1b/F2: attempt identity. Each triggerModelDownload stamps the
// mark with a fresh attempt id — a monotonic counter, not startedAt, so two
// triggers in the same millisecond cannot collide. A promise handler only
// deletes/clears a mark or maps when the current mark is its own attempt:
// a superseded (zombie) attempt's late settle must not touch a newer
// attempt's live state. Restored marks (after a SW restart) carry no
// attempt; their handlers are gone with the old lifetime, so nothing
// compares against them.
let modelDownloadAttemptSeq = 0;
// Round16 C3: attempt ids are lifetime-unique, not a bare
// counter restarting at 1 every SW lifetime — a zombie
// announce from the previous lifetime collided with the
// new lifetime's same-numbered attempt and read as latest.
const modelDownloadLifetimeId = Date.now().toString(36) + '-' +
  Math.random().toString(36).slice(2, 10);
// Attempts whose host call is still unsettled in THIS worker lifetime
// (fileId -> { attempt, startedAt }). downloadFileToIdb waits out a
// 429/5xx INSIDE the call — 3 to 5 minutes per wait, up to two waits
// (3 attempts), broadcasting no progress and recording no error — so
// every 3-min stall/stale branch used to read a healthy rate-limit
// wait as a dead download, delete the in-flight mark, and start a
// SECOND concurrent downloadFileToIdb for the same file. The two
// writers race the same chunk keys; their interleaved deletes can
// manufacture SHA-256 mismatches, and two in one call classify
// permanent — a healthy file earned a persisted 24h give-up.
// While the attempt is unsettled AND its silence is within what the
// in-function waits can explain, it is provably alive: no branch may
// delete its mark or restart it. The silence bound is derived from
// downloadFileToIdb's own constants (model-specs.js), worst-case
// continuous silence with zero bytes ever arriving (so no progress
// broadcast refreshes lastProgressAt):
//   attempt 1: Range fetch hangs to just under the 60s inactivity
//     abort, answers 200 (Range ignored, partial discarded), second
//     fetch hangs ~60s, answers 429, wait capped at 5 min
//     (DOWNLOAD_MAX_RETRY_WAIT_MS)              = 60+60+300 = 420s
//   attempt 2: fetch hangs ~60s, 429, wait 5 min = 60+300   = 360s
//   attempt 3: fetch hangs 60s, inactivity abort throws      =  60s
//   total                                                    = 840s
// (Network back-offs, 10s/20s, replace a wait in their attempt, never
// add to it; a resume progress broadcast at an attempt start only
// shortens the silence.) Plus one 60s heartbeat window of slack for
// the local IDB work between attempts (chunk scans/deletes, existing-
// file hash verify) and timer granularity: 900s. The clock is
// refreshed when the ML_DOWNLOAD host call begins (triggerModelDownload),
// so ensureMlHost's 60s start budget is not counted against this bound.
// The old 12-min bound
// counted only the two waits plus one inactivity period, so it
// expired mid-wait on exactly this stack and the duplicate-download
// race reopened. Silence past the bound with the call still unsettled
// means a wedged host, and the stall branches own it again (the
// 15-min callMl timeout settles it either way). After a worker
// restart this map is empty and the persisted mark's freshness gates
// restarts, as before.
const modelDownloadLiveAttempts = new Map(); // fileId -> { attempt, startedAt }
function modelDownloadAttemptLive(fileId) {
  const live = modelDownloadLiveAttempts.get(fileId);
  if (!live) return false;
  const lastActive = Math.max(live.startedAt || 0, modelDownloadLastActive(modelDownloadInflight.get(fileId)));
  return Date.now() - lastActive <= MODEL_DL_MAX_SILENCE_MS;
}
// TODO: 15 min overall cap / 3 min stall have no measured basis in the
// code — no download-time data for slow connections is recorded anywhere.
// If a legitimately slow download ever hits the 15-min cap, the number to
// revisit is here. The 3-min stall used to assume a healthy download
// writes a chunk at least that often (also unmeasured); it now applies to
// live byte progress (ct/model-progress broadcasts), not chunk flushes.
const MODEL_DOWNLOAD_WAIT_MS = 15 * 60 * 1000; // overall cap for one run's wait
const MODEL_DOWNLOAD_STALL_MS = 3 * 60 * 1000; // no progress for this long = dead download, restart it
// Live-attempt silence bound (see modelDownloadLiveAttempts): worst-case
// in-function silence 420+360+60s, plus 60s local-work slack = 900s.
const MODEL_DL_MAX_SILENCE_MS = ((2 * 60 + 5 * 60) + (60 + 5 * 60) + 60 + 60) * 1000;
// 2.4.38 M3: re-persist a live download's mark at most this often (the
// progress broadcast fires on every read — persisting each one would
// hammer storage). 60s leaves 2 min of slack inside the 3-min stall
// window, so the stored value is never stale while bytes are flowing.
const MODEL_DL_HEARTBEAT_MS = 60 * 1000;

// Phase-2 (internet audit 3c): live byte progress + restart/give-up state.
// The offscreen doc broadcasts ct/model-progress {loaded, total} on every
// read, {error} on failure and {done:true} on completion (offscreen.js
// ML_DOWNLOAD), and the SW listens for it below (MODEL_PROGRESS branch in
// the runtime.onMessage listener). Chunk counts in IndexedDB only move
// every 8 MB, so they cannot tell a slow download from a dead one — the
// live byte counts can. modelDownloadErrors records the last hard failure
// per file, so a permanent 404 is never retried in a loop and a 429/5xx
// backs off instead of restarting at once.
const modelByteProgress = new Map(); // fileId -> { loaded, at } (live bytes)
const modelDownloadErrors = new Map(); // fileId -> { error, at } (last hard failure)
// 2.4.41 M3-F1: files that completed in this SW lifetime. A download that
// finishes sets it (done hook / MODEL_PROGRESS done arm / trigger success
// handler); a new attempt for the file clears it (triggerModelDownload).
// recordModelDownloadError consults it: a late error from a superseded
// (zombie) attempt must not poison a completed file's error record, or a
// later delete + re-download would skip the file as gave-up.
const modelDownloadCompleted = new Set(); // fileId
// Round15 C3: latest attempt per file. Done/error announces
// carry the SW attempt id (ML_DOWNLOAD -> offscreen announce
// -> hooks/message branch); only the LATEST attempt may set
// the completed marker or record an error. A zombie attempt
// finishing after a delete + re-download started used to set
// completed (suppressing the live attempt's genuine error)
// or record its stale error over the live attempt.
const modelDownloadLatestAttempt = new Map(); // fileId -> attempt
function isLatestModelAttempt(fileId, attemptId) {
  const latest = modelDownloadLatestAttempt.get(fileId);
  if (latest === undefined) return attemptId == null;
  return attemptId === latest;
}
// Round15 C4: per-group delete generation. A download-all /
// wait / watchdog pass captures the generation with its
// missing-file want; a delete bumps it, and the trigger
// rechecks synchronously — a want computed before the
// delete must not resurrect the deleted model. The trigger
// itself captures the generation and rechecks after
// ensureMlHost, before ML_DOWNLOAD is sent.
const modelGroupDeleteGen = new Map(); // groupId -> int
function modelGroupOf(fileId) {
  const g = MODEL_GROUPS.find(x => x.files.some(f => f.id === fileId));
  return g ? g.id : '';
}
function modelDeleteGenFor(fileId) {
  return modelGroupDeleteGen.get(modelGroupOf(fileId)) || 0;
}
// Round17 C3: want generations captured at the want's
// ORIGIN (install listener entry, wait entry, GET_MODELS
// entry), threaded into downloadAllMissingModels. Entry
// capture inside download-all read a delete landing
// during the caller's earlier awaits (install verify,
// wait settings/opt-out reads) as the want itself.
function captureModelWantGens() {
  return new Map(MODEL_GROUPS.map(g =>
    [g.id, modelGroupDeleteGen.get(g.id) || 0]));
}
// Round20 C2: delete generation the latest attempt for a
// file was triggered under. A wait loop captures its want
// generations once at entry; a delete during the wait
// bumps the generation, and a proven post-delete restart
// (the user re-downloaded) starts an attempt under the
// NEW generation — but every loop restart trigger still
// passed the pre-delete generation and returned null, so
// a restart attempt that then died left the wait stuck
// to its cap. Refresh the loop's want for a group only
// on that proof: latest attempt made under the current
// generation. A delete with no restart proves nothing
// and still wins.
const modelDownloadLatestAttemptGen = new Map(); // fileId -> delete gen
function refreshModelWaitWantGen(wantGenMap, fileId) {
  const group = modelGroupOf(fileId);
  if (!group || !wantGenMap) return;
  const cur = modelGroupDeleteGen.get(group) || 0;
  if ((wantGenMap.get(group) || 0) === cur) return;
  const attemptGen = modelDownloadLatestAttemptGen.get(fileId);
  const queueGen = (typeof hayaiManualRestartPending !== 'undefined' &&
      hayaiManualRestartPending.has(fileId))
    ? hayaiManualRestartGen.get(fileId) : undefined;
  if (attemptGen === cur || queueGen === cur) {
    wantGenMap.set(group, cur);
  }
}
const modelDownloadGaveUp = new Map(); // fileId -> { reason, at } (watchdog gave up this lifetime)
const modelWatchdogRestarts = new Map(); // fileId -> consecutive restarts without progress
const MODEL_MAX_RESTARTS = 3; // restarts per file per run, then give up
const MODEL_TRANSIENT_BACKOFF_MS = MODEL_DOWNLOAD_STALL_MS; // 3-min floor after a 429/5xx
// 2.4.30 (A-D2): back-off window after a network/CORS failure — the
// network is down or the fetch is blocked, so restarting at once fails
// the same way. 30s gives a dropped connection time to recover.
const MODEL_NETWORK_BACKOFF_MS = 30000;

// Permanent download failures (model-specs.js throws these verbatim):
// the file is gone from Hugging Face, so no retry in this run will help.
// The SHA-256 "twice" failure is permanent too: downloadFileToIdb
// re-fetched the whole file twice inside one call and the bytes on the
// server mismatched the pinned hash both times — a transient corruption
// would not survive a full re-fetch, so a restart of the call cannot
// help. Classifying it here makes modelRestartDecision give up at once
// and downloadAllMissingModels record a permanent give-up, so a wrong
// pinned hash costs at most the 2 downloads inside that one call
// instead of 4 calls x 2. The single-mismatch error (no "twice") stays
// non-permanent: the in-function retry after it is what proves whether
// the mismatch is deterministic.
function isPermanentModelDownloadError(text) {
  if (typeof text !== 'string') return false;
  if (text.includes('model file not found on Hugging Face')) return true;
  // Storage full / user deleted the model mid-download (2026-12-14
  // Tier 2): retrying writes into the same full disk or resurrects a
  // model the user just deleted. Permanent until the user acts; the
  // give-up expires and a manual download clears it.
  if (text.includes('storage quota exceeded')) return true;
  if (text.includes('deleted during download')) {
    // Hayai tombstone (delete mid-download): permanent only while
    // the delete opt-out stands. Explicit Korean / manual download
    // clears the opt-out, and then this error belongs to the OLD
    // attempt the delete doomed — classifying it permanent blocked
    // the fresh download forever (the live attempt was skipped, the
    // tombstone deleted its chunks at the end, and the restart then
    // gave up on this error). With the opt-out cleared the restart
    // decision treats it as retryable and a fresh attempt starts
    // once the old one has settled (the live-attempt guard keeps
    // the two from ever writing chunks at the same time, so no
    // partial file is resurrected). Baberu keeps the permanent
    // classification here (automatic run/watchdog starts must not
    // resurrect it), but round-4 HIGH C makes its tombstone
    // clearable on an explicit/required want — manual, Baberu
    // source select, GET_MODELS heal, or a queued restart
    // (baberuTombstoneClearable) — since Baberu has no delete
    // opt-out and the permanent give-up stranded Translate 24h.
    // Other groups keep permanent-until-manual.
    if (text.includes('ocr-hayai-') &&
        typeof hayaiDeletedCached !== 'undefined' && !hayaiDeletedCached) return false;
    return true;
  }
  // 'download cancelled: Korean OCR was deleted' is NOT permanent
  // (round 6): classifying it so recorded a permanent give-up that
  // Settings Download / Korean re-select could never clear, so the
  // named recovery path did nothing. The wait loop's ko throw /
  // auto fallback prevents the hang; automatic starts stay blocked
  // by the delete opt-out re-checks, not by a give-up.
  return /SHA-256 mismatch.*twice/.test(text);
}
// Transient server-side failures: 429 (rate-limited) or 5xx. The
// in-function wait already ran inside downloadFileToIdb; the SW must not
// restart into the same limit at once.
function isTransientModelDownloadError(text) {
  if (typeof text !== 'string') return false;
  if (text.includes('rate-limited, retry later')) return true;
  return /download failed \(HTTP 5\d\d\)/.test(text);
}
// Network/CORS fetch failures (2.4.30): the download never reaches the
// server — no HTTP status, no bytes. The error text comes from
// model-specs.js ("download failed (network/CORS error — ...)") or a raw
// fetch TypeError ("Failed to fetch" on Chrome, "NetworkError when
// attempting to fetch resource." on Firefox). Restarting it 3x only
// holds the run hostage — it fails the same way every time.
function isNetworkModelDownloadError(text) {
  if (typeof text !== 'string') return false;
  return /network\/CORS error/i.test(text) || /failed to fetch/i.test(text) || /NetworkError when attempting to fetch resource/i.test(text);
}
function recordModelDownloadError(fileId, err, attemptId) {
  // Round15 C3: only the latest attempt records an error.
  if (!isLatestModelAttempt(fileId, attemptId)) return;
  const text = String((err && err.message) || err || '').slice(0, 300);
  if (!fileId || !text) return;
  // Guide Stop button: a user stop must not become a recorded failure
  // (restart/give-up policy would treat it as one on Resume).
  if (isModelDownloadStoppedError(text)) return;
  // 2.4.41 M3-F1: the file already completed in this SW lifetime, so this
  // error belongs to a superseded (zombie) attempt that failed after the
  // file was done — its connection was the stalled one. Recording it
  // would make a later delete + re-download skip the file as gave-up
  // (downloadAllMissingModels treats a permanent error as a give-up).
  // All three recording sites go through here (done/error hooks,
  // MODEL_PROGRESS branch, trigger rejection handler), so the one gate
  // covers them all. A new attempt clears the marker at trigger time,
  // so a genuine error for a re-download is still recorded.
  if (modelDownloadCompleted.has(fileId)) return;
  const prev = modelDownloadErrors.get(fileId);
  // Log a failure once per distinct text — a retry that fails the same way
  // updates the timestamp (which drives the back-off) without spamming.
  if (!prev || prev.error !== text) diagPush('Model download failed (' + fileId + '): ' + text);
  modelDownloadErrors.set(fileId, { error: text, at: Date.now() });
}
// Shared restart/give-up decision for waitForModels (counts: its own
// per-run map) and the watchdog (counts: modelWatchdogRestarts, gaveUp:
// modelDownloadGaveUp). Returns 'restart' when the caller should trigger
// a fresh download, 'backoff' when a 429/5xx failure is too recent to
// retry yet (not counted as a restart), 'gaveup' when the file must not
// be restarted again in this run.
function modelRestartDecision(fileId, counts, gaveUp) {
  // A queued restart (manual/required want blocked behind a
  // delete-doomed attempt) owns this file: the settle hook /
  // watchdog sweep starts the fresh attempt and clears the
  // tombstone error/give-up. Giving up here first — the wait loop
  // polls every second and can beat the settle hook — threw the
  // run / persisted the give-up the queue was about to clear.
  if (typeof hayaiManualRestartPending !== 'undefined' &&
      hayaiManualRestartPending.has(fileId)) return 'backoff';
  if (gaveUp.has(fileId)) return 'gaveup';
  // Round-6 HIGH C2: a PERSISTED give-up restored after a SW
  // restart has no error record (errors are in-memory only) —
  // the wait loop's local gaveUp map never saw it and the file
  // restarted past its give-up. The persisted map is the truth
  // for every caller; copy it in so the throw message names it.
  if (typeof modelDownloadGaveUp !== 'undefined' && gaveUp !== modelDownloadGaveUp &&
      modelDownloadGaveUp.has(fileId)) {
    gaveUp.set(fileId, modelDownloadGaveUp.get(fileId));
    return 'gaveup';
  }
  const err = modelDownloadErrors.get(fileId);
  if (err && err.error) {
    if (isPermanentModelDownloadError(err.error)) {
      gaveUp.set(fileId, { reason: err.error, permanent: true, at: Date.now() });
      return 'gaveup';
    }
    if (isNetworkModelDownloadError(err.error)) {
      // Back off first: a network/CORS failure that just happened will
      // fail again at once (the network is down / the fetch is blocked).
      // Wait out a short window, then allow one restart; a second
      // failure gives up at once with a clear message naming the cause,
      // instead of burning 3 restarts x 3-min stall windows (9-12 min)
      // holding the pill, the menu click, and auto-translate hostage.
      if (Date.now() - err.at < MODEL_NETWORK_BACKOFF_MS) return 'backoff';
      const n = (counts.get(fileId) || 0) + 1;
      if (n > 1) {
        gaveUp.set(fileId, { reason: 'model download failed — the network blocked the download (' + fileId + '): ' + err.error.slice(0, 120), network: true, at: Date.now() });
        return 'gaveup';
      }
      counts.set(fileId, n);
      return 'restart';
    }
    if (isTransientModelDownloadError(err.error) && Date.now() - err.at < MODEL_TRANSIENT_BACKOFF_MS) return 'backoff';
  }
  // 2.4.30 (A-D2): a restart fired <1s after the failure is not a
  // meaningful attempt — the download died instantly (or two triggers
  // raced). Do not count it toward the restart cap; wait for the next
  // poll instead.
  if (err && err.at && Date.now() - err.at < 1000) return 'backoff';
  const n = (counts.get(fileId) || 0) + 1;
  if (n > MODEL_MAX_RESTARTS) {
    gaveUp.set(fileId, { reason: 'model download failed after 3 restarts — check the connection', at: Date.now() });
    return 'gaveup';
  }
  counts.set(fileId, n);
  return 'restart';
}
// A counted 'restart' decision whose trigger then no-ops (attempt
// already live / mark present) must not burn the restart budget —
// no restart actually happened (SW-B L3).
function refundRestartCount(counts, fileId) {
  const n = counts.get(fileId) || 0;
  if (n <= 1) counts.delete(fileId); else counts.set(fileId, n - 1);
}
// What waitForModels throws when a file may not be restarted again: the
// permanent error text when that is the cause, else the 3-restart text.
function modelWaitGiveUpMessage(fileId, gaveUp) {
  const rec = gaveUp.get(fileId) || {};
  if ((rec.permanent || rec.network) && rec.reason) return rec.reason;
  return 'model download failed after 3 restarts — check the connection (' + fileId + ')';
}
// Live bytes for a file: the broadcast byte count when it is ahead of the
// IndexedDB chunk count, else the chunk count. A stale broadcast (download
// died before its next progress event) cannot hide a real stall for more
// than one window — it stops advancing, and the stall timer fires.
function modelLiveLoaded(fileId, chunkLoaded) {
  const live = modelByteProgress.get(fileId);
  if (live && typeof live.loaded === 'number') return Math.max(chunkLoaded, live.loaded);
  return chunkLoaded;
}

// Phase-2 (audit 3c): the in-flight mark is in-memory only, so a
// service-worker restart loses it and a second download can start for
// the same file. Persist it in chrome.storage.local — NOT the ct-db
// models store: getModelDownloadState counts chunk keys by prefix, and a
// new record type in that store would risk confusing that count. The
// in-function resume makes a duplicate start non-corrupting (same chunk
// keys, same bytes), so a stale mark only costs bandwidth — and every
// stale mark self-heals: the stall branches restart a file whose mark is
// older than 3 min. Restore keeps the persisted last-activity time, so
// the 3-min window is measured from the download's last bytes, not the
// restart.
const MODEL_DL_INFLIGHT_KEY = 'ctModelDlInflight'; // chrome.storage.local: { fileId: lastActivityAt }
let modelDownloadInflightPersistedAt = 0; // last chrome.storage.local write of the mark record (heartbeat throttle)
// 2.4.39 M3-F3: serialisation state for persistModelDownloadInflight
// (below). A persist already running (or queued behind one) must not
// start a second concurrent write: overlapping persists used to resolve
// out of order, so storage could end up holding the older snapshot —
// a newer lastProgressAt overwritten by an older one, or a just-deleted
// mark resurrected. At most one follow-up is queued (dirty flag); it
// re-snapshots the map at write time, so coalesced callers still land
// the newest values without an unbounded queue.
let modelDownloadInflightPersistRunning = false;
let modelDownloadInflightPersistDirty = false;
// Startup restore promises (SW-B M9): a trigger/persist landing
// before the restore read finished used to overwrite the persisted
// marks/give-ups of a download still running from the last lifetime.
let modelDownloadInflightRestore = null;
let modelDownloadGaveUpRestore = null;
// 2.4.40 M3-F3: the storage write below had no timeout. With the
// write held forever (a pathologically wedged storage backend —
// ordinary failures reject and are handled correctly), no later
// persist landed — including completion persists — while in-memory
// marks kept updating. Race each write against a 10 s timeout and
// treat a timeout like a failure: no stamp, the loop proceeds, and
// the running flag resets, so the chain unblocks for the SW lifetime.
// 10 s is far past any healthy local-storage write (normally
// sub-millisecond to tens of milliseconds) and short enough that a
// wedged backend costs at most one heartbeat interval.
// A timed-out write may still land LATE, after a newer write —
// reintroducing the out-of-order hazard the 2.4.39 serialisation
// removed. Each issued write carries a generation; if a write
// settles after a newer generation already landed, re-persist the
// current snapshot, so the final stored value is always the newest
// one. A write that never settles simply never triggers this.
const MODEL_DL_PERSIST_TIMEOUT_MS = 10 * 1000;
let modelDownloadInflightPersistSeq = 0;
function raceModelDownloadInflightPersistWrite(promise) {
  const seq = ++modelDownloadInflightPersistSeq;
  promise.then(
    () => {
      if (seq !== modelDownloadInflightPersistSeq) {
        modelDownloadInflightPersistDirty = true;
        persistModelDownloadInflight();
      }
    },
    () => {},
  ).catch(() => {});
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      // 2.4.41 M3-F4: mark the timeout so persistModelDownloadInflight
      // can tell it from an ordinary storage rejection.
      const err = new Error('model download persist timed out');
      err.ctPersistTimeout = true;
      reject(err);
    }, MODEL_DL_PERSIST_TIMEOUT_MS);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
async function persistModelDownloadInflight(isHeartbeat) {
  // A persist is already running: a direct caller asks it to run once
  // more when it finishes (re-snapshotting then) and return — the caller
  // is fire-and-forget everywhere, and the in-memory mark it guards is
  // already updated, so nothing waits on this. A heartbeat caller does
  // NOT queue: it only refreshes the mark while bytes flow, and queuing
  // behind a running write is what let a wedged backend re-issue one
  // write per timeout forever (2.4.41 M3-F4) — the timeout stamp below
  // could never bite, because each timeout found dirty set and issued
  // the next write at once. The next heartbeat after the running write
  // lands re-persists the fresh snapshot; the persisted mark is at most
  // one heartbeat interval stale, well inside the 3-min stall window.
  if (modelDownloadInflightPersistRunning) { if (!isHeartbeat) modelDownloadInflightPersistDirty = true; return; }
  modelDownloadInflightPersistRunning = true;
  // First write of the lifetime waits for the startup restore, so it
  // snapshots the restored marks too instead of wiping them (M9).
  if (modelDownloadInflightRestore) {
    try { await modelDownloadInflightRestore; } catch {}
    modelDownloadInflightRestore = null;
  }
  try {
    for (;;) {
      modelDownloadInflightPersistDirty = false;
      try {
        // Snapshot the map at write time, not at call time: a persist
        // queued behind an in-flight one must write the newest values,
        // not the values that were current when it was requested.
        const rec = {};
        for (const [id, v] of modelDownloadInflight) rec[id] = modelDownloadLastActive(v) || Date.now();
        if (Object.keys(rec).length) await raceModelDownloadInflightPersistWrite(chrome.storage.local.set({ [MODEL_DL_INFLIGHT_KEY]: rec }));
        else await raceModelDownloadInflightPersistWrite(chrome.storage.local.remove(MODEL_DL_INFLIGHT_KEY));
        // Stamp ONLY after a successful write. The old code stamped
        // BEFORE the await, so a failed write (caught and swallowed)
        // still suppressed the next heartbeat attempt for up to 60 s.
        // With no stamp, the next progress broadcast retries at once.
        modelDownloadInflightPersistedAt = Date.now();
      } catch (e) {
        // 2.4.41 M3-F4: a TIMEOUT stamps, so the heartbeat throttle in
        // noteModelDownloadProgress suppresses re-persist attempts for
        // one heartbeat interval (60s) while the backend is wedged — a
        // wedged backend then costs at most one write per 60s instead of
        // one per 10s timeout. An ordinary rejection still does NOT
        // stamp, so a transient failure retries at the next heartbeat
        // (the next progress broadcast). The in-memory mark still guards
        // this lifetime either way.
        if (e && e.ctPersistTimeout) modelDownloadInflightPersistedAt = Date.now();
        /* storage write failed — the in-memory mark still guards this lifetime, and no stamp means the next heartbeat retries */
      }
      if (!modelDownloadInflightPersistDirty) break;
      // A persist was requested while this write was running: loop and
      // write again with a fresh snapshot, so the newer values land
      // after the older ones (last-to-resolve can no longer win).
    }
  } finally {
    modelDownloadInflightPersistRunning = false;
  }
}
// Last sign of life of a download attempt: live byte progress when any
// arrived, else the attempt's start. Every staleness check (here, the
// bridge's persistedDownloadInFlight, waitForModels, the watchdog)
// reads this, so a progressing download's mark survives its whole run
// while a dead one's still expires 3 min after its last bytes.
function modelDownloadLastActive(inflight) {
  return (inflight && (inflight.lastProgressAt || inflight.startedAt)) || 0;
}
// 2.4.38 M3: heartbeat for a live download's persisted mark. The mark
// is written once at trigger (startedAt) and the bridge treats it as
// fresh for only 3 min (MODEL_DOWNLOAD_STALL_MS) — but a download can
// run 15 min, so after a service-worker restart past 3 min the bridge
// read a stale mark and closed the offscreen doc mid-download. The
// offscreen doc broadcasts ct/model-progress with the live byte count
// on every read, so refresh the mark's last-activity time (and
// re-persist it, throttled to once a minute) while bytes are actually
// advancing. A download that died sends no more progress, so its mark
// still goes stale 3 min after its last bytes — the staleness check
// itself is unchanged, only the timestamp it reads is kept alive.
// Same bytes re-broadcast are not progress (a stuck doc replaying one
// value must not keep the mark alive forever), and a file with no mark
// never gains one here (a stall branch owns restarting those).
// 2.4.39 M3-F2: ignore ONLY exact repeats, not decreases. downloadFileToIdb
// legitimately reports DECREASING loaded inside one ML_DOWNLOAD call —
// Range ignored (200) or a bad Content-Range restarts from 0
// (model-specs.js), a second consecutive stream error restarts from 0,
// and an ordinary resume re-broadcasts a resumeFrom below the previous
// attempt's peak (its last chunk was discarded). The old strictly-
// increasing guard (loaded <= lastProgressLoaded) blinded the heartbeat
// for the whole re-climb back to the old high-water mark — minutes at
// slow speeds — while the SW's own stall checks still saw the re-climb
// (modelByteProgress.set is unconditional). Track the last-seen value,
// not a high-water mark: any broadcast whose loaded DIFFERS from the
// last broadcast value is progress (up or down). A stuck doc replaying
// one value still does not count (same value), and a fast-failing retry
// loop re-broadcasting the same resumeFrom still does not count.
function noteModelDownloadProgress(fileId, loaded) {
  const inflight = modelDownloadInflight.get(fileId);
  if (!inflight) return;
  // 2.4.40 M3-F2: reject non-finite loaded (NaN/Infinity). NaN
  // defeats the same-value guard below (NaN !== NaN), so two NaN
  // hook calls would both refresh lastProgressAt; no realistic
  // producer exists today, but a non-finite value must never enter
  // the heartbeat state.
  if (!Number.isFinite(loaded)) return;
  if (inflight.lastProgressLoaded !== undefined && loaded === inflight.lastProgressLoaded) return;
  inflight.lastProgressAt = Date.now();
  inflight.lastProgressLoaded = loaded;
  if (Date.now() - modelDownloadInflightPersistedAt >= MODEL_DL_HEARTBEAT_MS) persistModelDownloadInflight(true);
}
// 2.4.39 M3-F1: in-process progress hook for Firefox. The whole M3
// heartbeat hung on one delivery path: the offscreen doc broadcasts
// ct/model-progress via chrome.runtime.sendMessage and the SW's
// MODEL_PROGRESS branch feeds it. On Chrome the offscreen document is
// a separate frame, so the message reaches the SW listener. On Firefox
// it cannot: ML_DOWNLOAD is not in ML_WORKER_TYPES, so callMlInner runs
// it via directHandlers() in-process in the background page — the very
// frame that owns the SW's onMessage listener — and per MDN the
// runtime.onMessage event fires in every page EXCEPT the frame that
// called sendMessage. The SW's own bookkeeping was therefore blind on
// the main phone browser: noteModelDownloadProgress never ran,
// lastProgressAt never moved, modelByteProgress was never fed, and the
// mark still went stale 3 min after trigger. The offscreen ML_DOWNLOAD
// progress callback also invokes this hook when it exists (see
// offscreen.js); on Firefox the background page shares globalThis with
// service-worker.js, so the hook feeds the same two stores the message
// branch feeds. On Chrome the hook is undefined in the offscreen
// document's realm, so the message path is the only delivery — and if
// both ever deliver the same broadcast, the same-value guard in
// noteModelDownloadProgress (M3-F2) drops the duplicate: the second
// delivery carries the same loaded value, so it is ignored, and the
// modelByteProgress.set is idempotent. Best-effort: a hook failure must
// never break the pipeline, and the message path still works without it.
function feedModelDownloadProgress(fileId, loaded, attemptId) {
  if (!isLatestModelAttempt(fileId, attemptId)) return;
  // 2.4.40 M3-F2: same non-finite guard as noteModelDownloadProgress
  // — a NaN here would otherwise land in modelByteProgress, where
  // modelLiveLoaded's Math.max(chunkLoaded, NaN) is NaN and the
  // stall check would never fire for the file.
  if (!Number.isFinite(loaded)) return;
  modelByteProgress.set(fileId, { loaded, at: Date.now() });
  noteModelDownloadProgress(fileId, loaded);
}
try {
  if (typeof globalThis !== 'undefined') globalThis.__ctModelProgress = feedModelDownloadProgress;
} catch { /* hook is best-effort; the MODEL_PROGRESS message path still works on Chrome */ }
// 2.4.40 M3-F1: completion/error hooks for Firefox. The progress hook
// above (2.4.39 M3-F1) only fires while bytes arrive: announce({done})
// and announce({error}) in offscreen.js are sendMessage-only, so on
// Firefox the SW's MODEL_PROGRESS branch never sees a download end and
// modelByteProgress / modelDownloadErrors linger after a hook-only
// download completes. The sweeps that would clean them (waitForModels,
// modelWatchdogTick) both early-return when nothing is missing, so
// cleanup only happened if a later iteration ran while another file was
// still missing, or on SW restart. The concrete harm: a stale permanent
// error (e.g. SHA-twice) recorded before a later successful attempt
// made downloadAllMissingModels mark the file gave-up and skip it if
// the user deleted the model and re-downloaded in the same SW lifetime.
// The done hook deletes both maps (mirroring the MODEL_PROGRESS branch's
// `if (msg.done)` arm); the error hook records the failure (mirroring
// the branch's error arm, including the 15-min-timeout case, where the
// trigger deliberately does NOT record an error). The trigger's own
// promise handlers still own the in-flight mark — these hooks only
// touch the byte/error maps, so a hook firing and a trigger handler
// firing for the same file are idempotent deletes / same-text records
// (recordModelDownloadError logs a distinct text once). Best-effort,
// like the progress hook: a hook failure must never break the pipeline.
function feedModelDownloadDone(fileId, attemptId) {
  if (!fileId) return;
  // Round15 C3: a zombie done announce must not set the
  // completed marker over a newer live attempt.
  if (!isLatestModelAttempt(fileId, attemptId)) return;
  // 2.4.41 M3-F1: remember the completion, so a late error from a
  // superseded attempt is not recorded for this file (see
  // recordModelDownloadError).
  modelDownloadCompleted.add(fileId);
  // 2.4.41 M3-F2: only clear the live maps when no attempt is in flight
  // for the file. A done announce from a superseded (zombie) attempt
  // must not wipe the live attempt's bytes/error — the live attempt's
  // own completion clears them, and the wait/watchdog done-file sweeps
  // clean them for a done file. When no attempt is in flight (the usual
  // case) this deletes them here, as before.
  if (!modelDownloadInflight.has(fileId)) {
    modelByteProgress.delete(fileId);
    modelDownloadErrors.delete(fileId);
  }
}
function feedModelDownloadError(fileId, err, attemptId) {
  if (!fileId) return;
  recordModelDownloadError(fileId, err, attemptId);
}
try {
  if (typeof globalThis !== 'undefined') {
    globalThis.__ctModelDone = feedModelDownloadDone;
    globalThis.__ctModelError = feedModelDownloadError;
  }
} catch { /* hooks are best-effort; the MODEL_PROGRESS message path still works on Chrome */ }
async function restoreModelDownloadInflight() {
  try {
    const saved = await chrome.storage.local.get(MODEL_DL_INFLIGHT_KEY);
    const rec = (saved && saved[MODEL_DL_INFLIGHT_KEY]) || {};
    // Only restore marks for files still missing — a completed file's
    // stale mark must not linger.
    let state = null;
    // Round-7 HIGH C1: include the optional groups — the default
    // gate excludes Hayai/Distil, so their persisted marks read
    // as "not missing" and were dropped on every SW restart
    // (give-up forgotten -> watchdog retry loop; inflight
    // forgotten -> duplicate download).
    try { state = await getModelDownloadState({ includeHayai: true, includeDistil: true }); } catch { /* restore without the filter */ }
    const missing = new Set(((state && state.missing) || []).map(f => f.id));
    for (const [id, startedAt] of Object.entries(rec)) {
      if (state && !missing.has(id)) continue;
      if (!modelDownloadInflight.has(id)) modelDownloadInflight.set(id, { startedAt: Number(startedAt) || Date.now() });
    }
  } catch { /* a failed restore just means the first tick may duplicate a download; resume makes that safe */ }
}

// 2.4.30 (A-D8): the give-up map was in-memory and permanent for the SW
// lifetime — a file the watchdog gave up on was skipped by every later
// download-all, including the Settings button, and the button sat on
// "Downloading…" forever because no progress event ever arrived for a
// skipped file. Persist it with a timestamp and a 24h expiry: long
// enough to stop the watchdog's 1-minute retry loop for a genuinely
// broken file, short enough that a transient outage recovers on its own
// within a day. The restore drops expired entries and entries for files
// that have since completed.
const MODEL_DL_GAVEUP_KEY = 'ctModelDlGaveUp'; // chrome.storage.local: { fileId: { reason, permanent, at } }
const MODEL_DL_GAVEUP_TTL_MS = 24 * 60 * 60 * 1000; // a give-up is forgotten after a day
let modelDownloadGaveUpPersistChain = Promise.resolve();
function persistModelDownloadGaveUp() {
  // Serialized with snapshot-at-write-time (SW-B M7): overlapping
  // unserialized writes could resolve out of order and resurrect a
  // cleared give-up (or drop a fresh one). Also waits out the
  // startup restore before the first write (SW-B M9).
  modelDownloadGaveUpPersistChain = modelDownloadGaveUpPersistChain.then(async () => {
    if (modelDownloadGaveUpRestore) {
      try { await modelDownloadGaveUpRestore; } catch {}
      modelDownloadGaveUpRestore = null;
    }
    try {
      const rec = {};
      for (const [id, v] of modelDownloadGaveUp) rec[id] = { reason: (v && v.reason) || '', permanent: !!(v && v.permanent), at: (v && v.at) || Date.now() };
      if (Object.keys(rec).length) await chrome.storage.local.set({ [MODEL_DL_GAVEUP_KEY]: rec });
      else await chrome.storage.local.remove(MODEL_DL_GAVEUP_KEY);
    } catch { /* storage write failed — the in-memory map still guards this lifetime */ }
  });
  return modelDownloadGaveUpPersistChain;
}
async function restoreModelDownloadGaveUp() {
  try {
    const saved = await chrome.storage.local.get(MODEL_DL_GAVEUP_KEY);
    const rec = (saved && saved[MODEL_DL_GAVEUP_KEY]) || {};
    let state = null;
    // Round-7 HIGH C1: include the optional groups — the default
    // gate excludes Hayai/Distil, so their persisted marks read
    // as "not missing" and were dropped on every SW restart
    // (give-up forgotten -> watchdog retry loop; inflight
    // forgotten -> duplicate download).
    try { state = await getModelDownloadState({ includeHayai: true, includeDistil: true }); } catch { /* restore without the filter */ }
    const missing = new Set(((state && state.missing) || []).map(f => f.id));
    const now = Date.now();
    for (const [id, v] of Object.entries(rec)) {
      if (state && !missing.has(id)) continue;
      if (now - (Number(v && v.at) || 0) > MODEL_DL_GAVEUP_TTL_MS) continue;
      if (!modelDownloadGaveUp.has(id)) modelDownloadGaveUp.set(id, { reason: (v && v.reason) || '', permanent: !!(v && v.permanent), at: Number(v && v.at) || now });
    }
  } catch { /* a failed restore just means a gave-up file may retry once — harmless */ }
}

// 2.4.41 (round 2, re-audit Finding 2): a delete means a fresh download
// is wanted, so the stale error / give-up / completed marker for the
// group's files go too — they referred to the old bytes. Without this, a
// zombie permanent error left by a superseded attempt (deferred while a
// live attempt is in flight) made Download-all skip the file as gave-up.
// The completed marker goes as well: it would otherwise make
// recordModelDownloadError suppress a genuine error from the live
// attempt still in flight. The watchdog restart count and last-progress
// stamp go as well: a delete means a fresh download, so the re-download
// gets its full 3-restart budget instead of giving up at once on its
// first zero-progress stall with a count left over from the old bytes.
// The in-flight mark is NOT touched — the live
// attempt is still running, and clearing it would let a duplicate
// trigger write the same chunk keys twice. The live attempt's own settle
// re-records a genuine error or clears the maps on success. Residual:
// a zombie error that settles AFTER the delete (before the live attempt
// does) re-records and can block one Download-all until that attempt
// settles — a narrower window than the original, which needed only a
// pre-existing stale error.
function clearModelDownloadStateForGroup(groupId) {
  const g = MODEL_GROUPS.find(x => x.id === groupId);
  let gaveUpChanged = false;
  for (const f of (g && g.files) || []) {
    modelDownloadErrors.delete(f.id);
    modelByteProgress.delete(f.id);
    modelDownloadCompleted.delete(f.id);
    modelDownloadLatestAttempt.delete(f.id);
    modelDownloadLatestAttemptGen.delete(f.id);
    modelWatchdogRestarts.delete(f.id);
    modelWatchdogProgress.delete(f.id);
    if (modelDownloadGaveUp.delete(f.id)) gaveUpChanged = true;
  }
  if (gaveUpChanged) persistModelDownloadGaveUp();
}

// Guide Stop button (James, 2026-12-22): user-stopped model download.
// Persisted, so a SW restart / popup open / watchdog tick / run start
// never silently restarts a download the user stopped. Only an explicit
// download action clears it: guide Resume + Settings Download-all /
// per-file Download (source 'manual' / DOWNLOAD_MODEL) and the Distil
// test toggle ('distil-enabled'). Auto sources ('install', 'run',
// watchdog) are gated in downloadAllMissingModels, modelWatchdogTick,
// waitForModels, and triggerModelDownload itself (the single entry).
const MODEL_DL_STOPPED_KEY = 'ctModelDownloadStopped';
let modelDownloadStopped = false;
let modelDownloadStoppedLoad = null;
function loadModelDownloadStopped() {
  if (!modelDownloadStoppedLoad) {
    modelDownloadStoppedLoad = (async () => {
      try {
        const saved = await chrome.storage.local.get(MODEL_DL_STOPPED_KEY);
        modelDownloadStopped = !!(saved && saved[MODEL_DL_STOPPED_KEY]);
      } catch { /* unreadable storage: in-memory value stands */ }
      return modelDownloadStopped;
    })();
  }
  return modelDownloadStoppedLoad;
}
async function setModelDownloadStopped(v) {
  modelDownloadStopped = !!v;
  modelDownloadStoppedLoad = Promise.resolve(modelDownloadStopped);
  try {
    if (v) await chrome.storage.local.set({ [MODEL_DL_STOPPED_KEY]: true });
    else await chrome.storage.local.remove(MODEL_DL_STOPPED_KEY);
  } catch { /* in-memory flag still gates this lifetime */ }
}
loadModelDownloadStopped();

// Fire-and-forget one file's download. Returns the host call's promise,
// or null if it is already going (same SW lifetime) — a duplicate start
// would write the same chunk keys twice and corrupt the file. The
// promise's rejection is swallowed here on purpose: callMl times out at
// 15 min (ml-bridge.js ML_DOWNLOAD) on slow downloads that are still
// progressing in the ML host, so a rejection must NOT always clear the
// in-flight mark. But a failure before the first chunk is written does
// clear it (see below) — otherwise the wait loop skips the file forever
// and no retry ever starts.
function triggerModelDownload(fileId, wantDeleteGen, queueKind) {
  // Round20 C3: queueKind is the ORIGINAL want's
  // provenance ('required' | 'manual' | 'manual-retry'),
  // threaded so a deferred want queued behind a mark
  // keeps it — queueing every deferred want as 'manual'
  // bypassed the required gates in
  // maybeRestartPendingHayai (source moved, opt-out).
  // User stopped the download: no auto path may restart it. Explicit
  // actions clear the flag before reaching here (main stop-download).
  if (modelDownloadStopped) return null;
  // Hayai delete sticks: an automatic path that read the opt-out
  // before the delete must not start/restart a Hayai file after
  // it. Manual paths clear the opt-out before triggering, so
  // this only blocks automatic starts. The host-call gate below
  // re-reads storage for a delete landing during ensureMlHost.
  if (String(fileId || '').startsWith('ocr-hayai-') &&
      typeof hayaiDeletedCached !== 'undefined' && hayaiDeletedCached) return null;
  // Round-5 HIGH C1/C2: never START an attempt while its group's
  // delete is in flight/queued — it snapshots the pre-delete
  // tombstone stamp and dies on the delete as a permanent error
  // (the wait loop / watchdog triggered straight past the guard
  // downloadAllMissingModels already had). Callers that queue a
  // want behind the delete do so before triggering; the delete
  // aftermath starts what is still required after the guard lifts.
  if (typeof modelDeleteInProgress !== 'undefined' &&
      typeof modelGroupForFile === 'function' &&
      modelDeleteInProgress.has(modelGroupForFile(fileId))) return null;
  // The watchdog alarm lives as long as any download is outstanding, so
  // a download that dies later still gets retried (2.3.2).
  ensureModelWatchdog();
  // Round16 C4: check the want generation BEFORE queueing
  // behind the startup restore — a want predating a delete
  // must not enter any queue (the deferred re-call rechecks).
  if (wantDeleteGen !== undefined &&
      wantDeleteGen !== modelDeleteGenFor(fileId)) return null;
  // Startup restore still reading (SW-B M9): the persisted mark of a
  // download running from the last lifetime is not in memory yet, so
  // deciding now could duplicate-start it. Defer the decision until
  // the restore lands; non-null return keeps callers' "started"
  // bookkeeping (the deferred call re-checks the mark itself).
  if (modelDownloadInflightRestore) {
    const restoreP = modelDownloadInflightRestore;
    // Round19 C2: name this deferred want so Settings
    // can bind its row to THIS trigger — a notStarted
    // from another trigger must not settle the live
    // row, and the inner attempt announces itself
    // against the want when it actually starts.
    const wantId = modelDownloadLifetimeId + '-want-' +
      (++modelDownloadAttemptSeq);
    const deferred = restoreP.then(() => {
      if (modelDownloadInflightRestore === restoreP) modelDownloadInflightRestore = null;
      const inner = triggerModelDownload(fileId, wantDeleteGen);
      // Round17 C4: carry the inner attempt's identity on
      // the deferred promise. Without it the DOWNLOAD_MODEL
      // done announce carried attemptId undefined — and a
      // null inner (delete/inflight/stopped) resolved the
      // deferred as a false done.
      if (inner && inner.attemptId) {
        deferred.attemptId = inner.attemptId;
        try {
          chrome.runtime.sendMessage({
            type: MSG.MODEL_PROGRESS, fileId, started: true,
            attemptId: inner.attemptId, wantId,
          }).catch(() => {});
        } catch {}
      }
      // Round18 C4: a deferred trigger settling null
      // (delete/stopped after the restore) started
      // nothing and announced nothing — Settings kept
      // the file in-flight forever. Announce the
      // not-started settle (only when no live attempt
      // owns the file; that attempt announces itself).
      // Round19 C3: a restored mark with NO live
      // attempt suppressed that announce, and a group
      // the watchdog excludes (Hayai under ja, Distil
      // test-off, Baberu under ko) then never restarted
      // — the want was lost and the row stuck. Queue
      // the restart (the watchdog sweeps the queue for
      // every group; gen/opt-out/stopped/settle gates
      // in maybeRestartPendingHayai still decide) and
      // announce notStarted whenever no live attempt
      // owns the file, mark or not.
      // Round20 C1: null behind a live attempt binds the
      // row to that attempt (see main); it announced
      // nothing and the want-bound row stuck.
      if (!inner && modelDownloadAttemptLive(fileId)) {
        const live = modelDownloadLiveAttempts.get(fileId);
        if (live && live.attempt) {
          deferred.attemptId = live.attempt;
          try {
            chrome.runtime.sendMessage({
              type: MSG.MODEL_PROGRESS, fileId, started: true,
              attemptId: live.attempt, wantId,
            }).catch(() => {});
          } catch {}
        }
      } else if (!inner) {
        if (modelDownloadInflight.has(fileId) &&
            (wantDeleteGen === undefined ||
             wantDeleteGen === modelDeleteGenFor(fileId)) &&
            !(typeof modelDeleteInProgress !== 'undefined' &&
              typeof modelGroupForFile === 'function' &&
              modelDeleteInProgress.has(modelGroupForFile(fileId))) &&
            typeof queueHayaiManualRestart === 'function') {
          // Round20 C3: queue the original kind, never a
          // blanket 'manual' (required gates must decide).
          queueHayaiManualRestart(fileId,
            queueKind || 'required', wantDeleteGen);
        }
        try {
          chrome.runtime.sendMessage({
            type: MSG.MODEL_PROGRESS, fileId, notStarted: true,
            attemptId: wantId, wantId,
          }).catch(() => {});
        } catch {}
      }
      return inner;
    });
    deferred.catch(() => {});
    deferred.wantId = wantId;
    return deferred;
  }
  // Round15 C4: the caller's want predates a delete of
  // this group — do not resurrect the deleted model.
  if (wantDeleteGen !== undefined &&
      wantDeleteGen !== modelDeleteGenFor(fileId)) return null;
  if (modelDownloadInflight.has(fileId)) return null;
  // Per-file concurrency guard at the single entry point: an attempt
  // whose host call has not settled is still downloading (or waiting
  // out a rate limit inside the call) even if its mark was cleared —
  // starting another would write the same chunk keys concurrently.
  if (modelDownloadAttemptLive(fileId)) return null;
  // 2.4.41 M3-F1: a new attempt starts — a later error for it is genuine
  // again, so the completed marker from any earlier attempt goes. (A
  // per-file retry and a delete + re-download both come through here.)
  modelDownloadCompleted.delete(fileId);
  // A fresh attempt is the queued manual restart happening (whoever
  // started it — settle hook, wait loop, watchdog): consume the
  // queue entry so this attempt's own failure is not auto-restarted.
  if (typeof hayaiManualRestartPending !== 'undefined' &&
      hayaiManualRestartPending.delete(fileId)) {
    if (typeof hayaiManualRestartKind !== 'undefined') hayaiManualRestartKind.delete(fileId);
    if (typeof hayaiManualRestartGen !== 'undefined') hayaiManualRestartGen.delete(fileId);
    persistHayaiManualRestart();
  }
  // 2.4.41 M3-F1b: stamp this attempt's identity on the mark (see above).
  const attempt = modelDownloadLifetimeId + '-' + (++modelDownloadAttemptSeq);
  modelDownloadLatestAttempt.set(fileId, attempt);
  modelDownloadLatestAttemptGen.set(fileId, modelDeleteGenFor(fileId));
  const deleteGenAtTrigger = modelDeleteGenFor(fileId);
  // Round-6 HIGH C3 / round-7 HIGH C5: Baberu and inpaint have
  // no delete opt-out to re-read after ensureMlHost (the Hayai
  // gate below) — capture the delete generation so a delete
  // landing during the host start is visible at the host-call
  // gate.
  const ensureGateGroup = String(fileId || '').startsWith('ocr-baberu-') ? 'ocr-baberu'
    : String(fileId || '').startsWith('ocr-distil-') ? 'ocr-distil'
    : fileId === 'inpaint' ? 'inpaint' : null;
  const genAtTrigger = ensureGateGroup === 'ocr-baberu' &&
      typeof baberuDeleteGeneration !== 'undefined' ? baberuDeleteGeneration
    : ensureGateGroup === 'ocr-distil' &&
      typeof distilDeleteGeneration !== 'undefined' ? distilDeleteGeneration
    : ensureGateGroup === 'inpaint' &&
      typeof inpaintDeleteGeneration !== 'undefined' ? inpaintDeleteGeneration
    : null;
  // A fresh attempt is not the delete-doomed one (C2 proof map).
  if (typeof modelDeleteDoomedAttempts !== 'undefined') modelDeleteDoomedAttempts.delete(fileId);
  modelDownloadInflight.set(fileId, { startedAt: Date.now(), attempt });
  modelDownloadLiveAttempts.set(fileId, { attempt, startedAt: Date.now() });
  persistModelDownloadInflight();
  const p = ensureMlHost().then(
    async () => {
      if (String(fileId || '').startsWith('ocr-hayai-') && await hayaiDeletedOptOut()) {
        throw new Error('download cancelled: Korean OCR was deleted');
      }
      // Round-6 HIGH C3 / round-7 HIGH C5: Baberu (explicit
      // Korean) or inpaint (skip-inpaint on) deleted while
      // ensureMlHost was starting — not required, so the delete
      // aftermath does not re-download it: starting now
      // snapshots the post-delete tombstone and resurrects the
      // deleted model. Abort on the tombstone instead; a queued
      // manual want after the delete still restarts via the
      // settle hook. Still-required proceeds — it IS the
      // aftermath re-download.
      if (genAtTrigger !== null) {
        const genNow = ensureGateGroup === 'ocr-baberu' ? baberuDeleteGeneration
          : ensureGateGroup === 'ocr-distil' ? distilDeleteGeneration
          : inpaintDeleteGeneration;
        const genChanged = genNow !== genAtTrigger;
        const deleteInProgress = typeof modelDeleteInProgress !== 'undefined' &&
          modelDeleteInProgress.has(ensureGateGroup);
        const optNow = (genChanged || deleteInProgress)
          ? await includeOptionalModels().catch(() => ({})) : {};
        if (deletedDuringEnsureAbort({
          group: ensureGateGroup,
          genChanged,
          deleteInProgress,
          includeBaberu: optNow.includeBaberu,
          includeInpaint: optNow.includeInpaint,
          includeDistil: optNow.includeDistil,
        })) {
          throw new Error('download cancelled: ' + fileId + ' was deleted during download');
        }
      }
      // Silence clock starts when the host call actually begins, not
      // at trigger: ensureMlHost can burn its full 60s start budget
      // before ML_DOWNLOAD is even sent, and counting that against
      // MODEL_DL_MAX_SILENCE_MS ate the whole local-work slack —
      // worst stack (840s in-function silence + 60s ensure + local
      // pre-attempt work) expired the bound while attempt 3 was
      // still unsettled and reopened the duplicate-download race.
      // Refreshed here, the bound covers only downloadFileToIdb's
      // own silence (840s) plus its 60s local-work slack. During
      // ensure the trigger stamp stands: ensure settles within its
      // 60s budget, far inside the bound, so no branch can expire
      // the attempt while the host is still starting.
      const live = modelDownloadLiveAttempts.get(fileId);
      if (live && live.attempt === attempt) live.startedAt = Date.now();
      // Stop pressed while the host was starting: the abort registry
      // had nothing to abort yet, so re-check the flag before sending.
      if (modelDownloadStopped) throw new Error('download stopped by user for ' + fileId);
      // Round15 C4: deleted while the host was starting —
      // the main generation check before ML_DOWNLOAD.
      if (modelDeleteGenFor(fileId) !== deleteGenAtTrigger) {
        throw new Error('download cancelled: ' + fileId + ' was deleted during download');
      }
      // Round16 C2: pass the trigger-time tombstone + gen
      // to the host. A low-memory host queues the download
      // behind another file; a delete landing while queued
      // must abort it at dequeue, not resurrect the model
      // with a fresh attempt stamp. The host rechecks the
      // tombstone in downloadFileToIdb at start.
      const wantTombstoneAt = (typeof modelFileDeleteTombstoneAt === 'function')
        ? await modelFileDeleteTombstoneAt(fileId).catch(() => null) : null;
      if (modelDeleteGenFor(fileId) !== deleteGenAtTrigger) {
        throw new Error('download cancelled: ' + fileId + ' was deleted during download');
      }
      return callMl({ type: MSG.ML_DOWNLOAD, fileId, attemptId: attempt,
        wantTombstoneAt, deleteGen: deleteGenAtTrigger });
    },
    (e) => {
      // 2.4.41 M3-F1b: only clear the mark when it is still this
      // attempt's — a late host-start failure from a superseded attempt
      // must not delete the live attempt's mark.
      const cur = modelDownloadInflight.get(fileId);
      if (!cur || cur.attempt === attempt) {
        modelDownloadInflight.delete(fileId);
        persistModelDownloadInflight();
      }
      throw e;
    },
  );
  p.then(() => {
    if ((modelDownloadLiveAttempts.get(fileId) || {}).attempt === attempt) modelDownloadLiveAttempts.delete(fileId);
    if (typeof modelDeleteDoomedAttempts !== 'undefined' &&
        modelDeleteDoomedAttempts.get(fileId) === attempt) modelDeleteDoomedAttempts.delete(fileId);
    // 2.4.41 M3-F2: only the live attempt clears the mark/maps. A zombie
    // success used to delete a newer attempt's mark, byte progress and
    // error unconditionally; the mark is what the stall branches read,
    // so losing it blinded the live attempt's stall detection (and its
    // restart would then re-trigger while it was still running). When
    // the current mark is a newer attempt's, skip the clearing — that
    // attempt's own completion clears them.
    const cur = modelDownloadInflight.get(fileId);
    if (!cur || cur.attempt === attempt) {
      modelDownloadInflight.delete(fileId);
      // 2.4.40 M3-F1 (minimum alternative, alongside the done hook
      // above): a successful attempt clears the byte/error maps too, so
      // a stale error from an earlier attempt cannot survive into a
      // later re-download in this SW lifetime. Idempotent with the done
      // hook and with the MODEL_PROGRESS branch's done arm.
      modelByteProgress.delete(fileId);
      modelDownloadErrors.delete(fileId);
      persistModelDownloadInflight();
    }
    // 2.4.41 M3-F1: a hash-verified success means the file is done, even
    // when this attempt was superseded — mark it completed so a late
    // error from the still-running attempt is not recorded for it.
    if (isLatestModelAttempt(fileId, attempt)) modelDownloadCompleted.add(fileId);
    // Queued manual restart (delete-doomed attempt settled): starts
    // only if the file is still missing; a done file just clears it.
    if (typeof maybeRestartPendingHayai === 'function') maybeRestartPendingHayai(fileId).catch(() => {});
  }, (e) => {
    if ((modelDownloadLiveAttempts.get(fileId) || {}).attempt === attempt) modelDownloadLiveAttempts.delete(fileId);
    if (typeof modelDeleteDoomedAttempts !== 'undefined' &&
        modelDeleteDoomedAttempts.get(fileId) === attempt) modelDeleteDoomedAttempts.delete(fileId);
    // 2.3.4: a hard failure (the worker replied with an error) means the
    // download is really dead — clear the mark at once so the next run
    // start or watchdog tick restarts it immediately. The old code only
    // cleared when nothing was written, so a file that died after writing
    // chunks kept its mark and no retry ever started in this lifetime —
    // the Firefox test showed only 1 of 3 model groups auto-downloaded
    // after a cancelled run. Only a timeout keeps the mark: the worker
    // may still be progressing past the SW-side timer (callMl sets
    // e.mlTimeout), and the stall branches — not this handler — own
    // restarting those. A duplicate start is harmless: both fetch the
    // same bytes and write the same chunk keys, and the state check
    // re-downloads a manifest whose chunks are missing.
    // 2.4.41 M3-F1b: only the live attempt clears the mark. A zombie
    // rejection must not delete a newer attempt's mark — the wait loop
    // would then see "started && !in-flight" and restart it at once as
    // a duplicate attempt 3. The error is still recorded (the file is
    // not done; the completed marker in recordModelDownloadError gates
    // the done-file case), and a mark already gone — stall branch, no
    // re-trigger yet — still records and persists as before.
    if (!e || !e.mlTimeout) {
      const cur = modelDownloadInflight.get(fileId);
      if (!cur || cur.attempt === attempt) {
        modelDownloadInflight.delete(fileId);
        persistModelDownloadInflight();
      }
      recordModelDownloadError(fileId, e, attempt);
      // Queued manual restart: the doomed attempt has settled, so
      // the fresh download the tap asked for starts now (it clears
      // the tombstone error above). No queue entry = no-op.
      if (typeof maybeRestartPendingHayai === 'function') maybeRestartPendingHayai(fileId).catch(() => {});
      return;
    }
    getModelDownloadState().then(state => {
      const f = state.files.find(x => x.id === fileId);
      const cur = modelDownloadInflight.get(fileId);
      if (f && !f.done && !f.started && (!cur || cur.attempt === attempt)) { modelDownloadInflight.delete(fileId); persistModelDownloadInflight(); }
      // Timeout-kept mark: maybeRestart waits for the mark to go
      // stale (watchdog re-checks) instead of duplicating the host.
      if (typeof maybeRestartPendingHayai === 'function') maybeRestartPendingHayai(fileId).catch(() => {});
    }).catch(() => {});
  }).catch(() => { /* a handler throw must not surface as an unhandled rejection (SW-B L8) */ });
  p.attemptId = attempt;
  return p;
}

// 2.4.30 (A-D6): the Distil test model only counts toward the gate /
// download-all when the test is on (settings.ocrDistilTest, default off).
// Round-8 HIGH C1: AND Japanese is selected — Distil reads Japanese
// only, so a test-on download under en/zh/ko/auto resurrected a
// user-deleted Distil (watchdog/install/download-all). Non-ja delete
// sticks; switching to ja (source-selected) or an explicit Settings
// group Download fetches it again.
async function includeDistilModels() {
  const s = await getSettings().catch(() => ({}));
  return distilDownloadWanted(s);
}

// Hayai Korean OCR (branch korean-hayai): "Korean OCR (optional)".
// It auto-downloads at the beginning (fresh install source is auto,
// so install download-all includes it), the user may delete it in
// Settings, and that delete must stick: an explicit delete records
// an opt-out, and install/update/watchdog/run then never silently
// re-download it. Only a manual action clears the opt-out — selecting
// Korean (or Auto) source again, or tapping Download for the group.
// The model is never auto-deleted.
const HAYAI_DELETED_KEY = 'ctHayaiDeleted';
// In-memory mirror so the synchronous triggerModelDownload can
// refuse a Hayai file the moment delete lands, without an await
// between check and start. Storage stays the truth; every read
// below refreshes the mirror, and the host-call gate re-reads.
let hayaiDeletedCached = false;
async function hayaiDeletedOptOut() {
  try {
    const got = await chrome.storage.local.get(HAYAI_DELETED_KEY);
    hayaiDeletedCached = !!(got && got[HAYAI_DELETED_KEY]);
    return hayaiDeletedCached;
  } catch { return hayaiDeletedCached; }
}
async function setHayaiDeletedOptOut(deleted) {
  hayaiDeletedCached = !!deleted;
  try {
    if (deleted) await chrome.storage.local.set({ [HAYAI_DELETED_KEY]: true });
    else await chrome.storage.local.remove(HAYAI_DELETED_KEY);
  } catch {}
}
// Groups whose DELETE_MODEL is in flight or queued (any group,
// round-3 HIGH C): download-all skips their files instead of
// racing the delete (a start mid-delete dies on the delete
// tombstone as a permanent error), and the GET_MODELS self-heals
// wait for the delete to finish — the delete handler itself
// re-downloads what is still required after. Round-4 HIGH C:
// REFCOUNTED, not a Set — two DELETE_MODEL messages for one group
// (double-tap, two Settings surfaces) used to share one Set entry,
// so the first delete's finally removed the guard while the
// second delete was still removing bytes, and a heal/download-all
// in that window started a download the second delete then
// tombstoned. The count is taken at message receipt (a queued
// delete already guards) and released when that delete's bytes
// are gone, before its re-download aftermath. Deletes for one
// group also SERIALIZE on modelDeleteChains below, so aftermaths
// never interleave with the next delete's byte removal.
const modelDeleteInProgress = new Map(); // groupId -> count
const modelDeleteChains = new Map(); // groupId -> promise
function modelDeleteGuardAdd(groupId) {
  if (groupId) modelDeleteInProgress.set(groupId, (modelDeleteInProgress.get(groupId) || 0) + 1);
}
function modelDeleteGuardRelease(groupId) {
  if (!groupId) return;
  const n = (modelDeleteInProgress.get(groupId) || 0) - 1;
  if (n > 0) modelDeleteInProgress.set(groupId, n);
  else modelDeleteInProgress.delete(groupId);
}
function modelGroupForFile(fileId) {
  const g = MODEL_GROUPS.find(x => (x.files || []).some(fl => fl.id === fileId));
  return g ? g.id : '';
}
// Round-5 HIGH C2: attempts a delete has doomed (fileId -> attempt
// id, 0 when only an in-flight mark is known). Marked at delete
// receipt and again when the delete executes (an attempt that
// started after receipt but before this delete stamps its
// tombstone is doomed by it too). This is the proof a Baberu
// restart queue requires (baberuRestartWanted deleteDoomed): a
// want behind a NORMAL live attempt never queues, so its
// permanent failure cannot auto-restart with the give-up wiped.
// Cleared when that attempt settles or a fresh attempt starts.
const modelDeleteDoomedAttempts = new Map();
function markDeleteDoomedAttempts(groupId) {
  const g = MODEL_GROUPS.find(x => x.id === groupId);
  for (const f of (g && g.files) || []) {
    const live = (typeof modelDownloadLiveAttempts !== 'undefined')
      ? modelDownloadLiveAttempts.get(f.id) : null;
    const mark = modelDownloadInflight.get(f.id);
    if (live || mark) {
      modelDeleteDoomedAttempts.set(f.id,
        (live && live.attempt) || (mark && mark.attempt) || 0);
    }
  }
}
function modelAttemptDeleteDoomed(fileId) {
  if (modelDeleteDoomedAttempts.has(fileId)) return true;
  const group = modelGroupForFile(fileId);
  if (group && modelDeleteInProgress.has(group)) return true;
  const err = modelDownloadErrors.get(fileId);
  if (err && String(err.error || '').includes('deleted during download')) return true;
  const gave = modelDownloadGaveUp.get(fileId);
  return !!gave && String(gave.reason || '').includes('deleted during download');
}
// Bumped on every Baberu delete (round-5 HIGH C1, Hayai twin
// below): a run whose models were ready before the delete
// re-checks Baberu presence for the current picture instead of
// sending OCR to deleted bytes behind a cached modelsReady.
let baberuDeleteGeneration = 0;
// Bumped on every Hayai delete: a run whose models were ready
// before the delete re-checks Hayai presence even when the delete
// already cleared its opt-out again (Korean re-download), which a
// plain opt-out read would miss.
let hayaiDeleteGeneration = 0;
// Round-6 HIGH C1: detector/inpaint twins — a run whose models
// were ready before the delete re-checks presence for the
// current picture instead of failing on deleted bytes.
let detectorDeleteGeneration = 0;
let inpaintDeleteGeneration = 0;
// Round-8 HIGH C1: Distil twin — a ja+test run whose models were
// ready before the delete re-checks presence and falls back to
// Baberu for the current picture; the ensure-host gate uses it
// to keep a delayed trigger from resurrecting a non-ja delete.
let distilDeleteGeneration = 0;
// Manual/required download wanted while a delete-doomed attempt
// was still live (round-2 HIGH 3, Hayai; round-4 HIGH C, Baberu):
// the want cannot start a second attempt (same chunk keys), and
// the watchdog may not include the group (Hayai under ja/en/zh),
// so nothing restarted it after the old attempt settled on the
// tombstone. The want queues the file here instead; the old
// attempt's settle (or the watchdog / a SW restart, via the
// persisted copy) starts the fresh download. A fresh attempt start
// for the file consumes the queue entry (triggerModelDownload), so
// a later genuine failure is governed by the normal give-up rules,
// never by this queue. Deleting again drops it (the delete handler
// clears the group at message receipt; a want after that receipt
// queues behind the delete and survives it). Provenance rides
// along: 'manual' restarts even when the group is not required
// (Baberu under explicit Korean); 'required' drops if the source
// moved to Korean before the restart lands.
const HAYAI_MANUAL_RESTART_KEY = 'ctHayaiManualRestart'; // { fileId: 'manual'|'required'|true }
const hayaiManualRestartPending = new Set();
const hayaiManualRestartKind = new Map(); // fileId -> 'manual' | 'required'
// Round16 C4: delete generation the queued want was made
// under — a delete after the want drops the queue instead
// of the restart resurrecting the model.
const hayaiManualRestartGen = new Map(); // fileId -> delete gen
let hayaiManualRestartRestore = null;
// Round-5 HIGH C3: groups whose queue a delete cleared BEFORE the
// persisted queue finished restoring. The clear ran on an empty
// in-memory queue, then restore re-added the saved manual want
// and maybeRestart resurrected Baberu under explicit Korean
// after the user deleted it. Restore skips saved entries for a
// cleared group (a want queued in-memory AFTER the delete is
// already pending and survives — it is not a restored entry).
let hayaiManualRestartRestoreDone = false;
const hayaiManualRestartClearedGroups = new Set();
let hayaiManualRestartPersistChain = Promise.resolve();
function persistHayaiManualRestart() {
  hayaiManualRestartPersistChain = hayaiManualRestartPersistChain.then(async () => {
    if (hayaiManualRestartRestore) {
      try { await hayaiManualRestartRestore; } catch {}
      hayaiManualRestartRestore = null;
    }
    try {
      const rec = {};
      for (const id of hayaiManualRestartPending) rec[id] = hayaiManualRestartKind.get(id) || true;
      if (Object.keys(rec).length) await chrome.storage.local.set({ [HAYAI_MANUAL_RESTART_KEY]: rec });
      else await chrome.storage.local.remove(HAYAI_MANUAL_RESTART_KEY);
    } catch { /* in-memory queue still guards this lifetime */ }
  });
  return hayaiManualRestartPersistChain;
}
function queueHayaiManualRestart(fileId, kind, wantGen) {
  if (!fileId) return;
  // Provenance rank: required < manual < manual-retry (round-6
  // HIGH C4: an explicit group/per-file retry tap keeps its
  // permanent-clear through the delete aftermath and settle).
  const rank = (k) => k === 'manual-retry' ? 2 : k === 'manual' ? 1 : 0;
  const wantKind = rank(kind) === 2 ? 'manual-retry' : rank(kind) === 1 ? 'manual' : 'required';
  if (hayaiManualRestartPending.has(fileId)) {
    // A stronger want upgrades a weaker queue entry (a manual
    // want must restart even if the source moves to Korean).
    if (rank(wantKind) > rank(hayaiManualRestartKind.get(fileId))) {
      hayaiManualRestartKind.set(fileId, wantKind);
      hayaiManualRestartGen.set(fileId,
        wantGen !== undefined ? wantGen : modelDeleteGenFor(fileId));
      persistHayaiManualRestart();
    } else if (wantGen !== undefined &&
        wantGen === modelDeleteGenFor(fileId)) {
      // A fresh want under the current generation refreshes
      // the queued gen (a re-tap after the delete); a stale
      // want never overwrites it.
      hayaiManualRestartGen.set(fileId, wantGen);
    }
    return;
  }
  hayaiManualRestartPending.add(fileId);
  hayaiManualRestartKind.set(fileId, wantKind);
  hayaiManualRestartGen.set(fileId,
    wantGen !== undefined ? wantGen : modelDeleteGenFor(fileId));
  persistHayaiManualRestart();
  ensureModelWatchdog();
  diagPush('Model download queued — restarts when the deleted attempt settles: ' + fileId);
}
function dropQueuedRestart(fileId) {
  hayaiManualRestartPending.delete(fileId);
  hayaiManualRestartKind.delete(fileId);
  hayaiManualRestartGen.delete(fileId);
  persistHayaiManualRestart();
}
function clearHayaiManualRestartForGroup(groupId) {
  if (groupId && !hayaiManualRestartRestoreDone) {
    hayaiManualRestartClearedGroups.add(groupId);
  }
  const g = MODEL_GROUPS.find(x => x.id === groupId);
  let changed = false;
  for (const f of (g && g.files) || []) {
    if (hayaiManualRestartPending.delete(f.id)) changed = true;
    hayaiManualRestartKind.delete(f.id);
    hayaiManualRestartGen.delete(f.id);
  }
  if (changed) persistHayaiManualRestart();
}
async function maybeRestartPendingHayai(fileId) {
  if (!hayaiManualRestartPending.has(fileId)) return;
  // Round16 C4: delete after the queued want — drop it.
  const queueGen = hayaiManualRestartGen.get(fileId);
  if (queueGen !== undefined && queueGen !== modelDeleteGenFor(fileId)) {
    dropQueuedRestart(fileId);
    return;
  }
  const group = modelGroupForFile(fileId);
  // A delete for this group is in flight or queued: starting now
  // races it and dies on its tombstone. Keep the queue — the
  // delete's aftermath / the watchdog sweep retries after.
  if (group && modelDeleteInProgress.has(group)) return;
  if (modelDownloadAttemptLive(fileId)) return; // old attempt still settling
  const inflight = modelDownloadInflight.get(fileId);
  if (inflight) {
    // Fresh mark with no live attempt (timeout-kept mark, or a mark
    // restored after a SW restart while the offscreen download may
    // still run): wait for it to go stale; the watchdog re-checks.
    if (Date.now() - modelDownloadLastActive(inflight) <= MODEL_DOWNLOAD_STALL_MS) return;
    modelDownloadInflight.delete(fileId);
    persistModelDownloadInflight();
  }
  if (group === 'ocr-hayai' && await hayaiDeletedOptOut()) { // deleted again after the tap
    dropQueuedRestart(fileId);
    return;
  }
  const queueKind = hayaiManualRestartKind.get(fileId);
  if (group === 'ocr-baberu' && queueKind !== 'manual' && queueKind !== 'manual-retry') {
    // Required-only queue: explicit Korean since the want means
    // Baberu is no longer required — do not resurrect it. A manual
    // queue entry restarts regardless of source.
    const sNow = await getSettings().catch(() => ({}));
    if (sNow.sourceLang === 'ko') { dropQueuedRestart(fileId); return; }
  }
  if (group === 'inpaint' && queueKind === 'required') {
    // Required-only inpaint queue: skip-inpaint turned on since
    // the want means LaMa is no longer required.
    const optNow = await includeOptionalModels().catch(() => ({}));
    if (optNow.includeInpaint === false) { dropQueuedRestart(fileId); return; }
  }
  if (group === 'ocr-distil' && queueKind === 'required') {
    // Round-8 HIGH C1: required-only Distil queue (ja+test
    // want blocked behind a delete): source/test moved since
    // the want means the delete sticks — do not resurrect.
    // Manual/manual-retry restarts anyway.
    if (!(await includeDistilModels().catch(() => false))) {
      dropQueuedRestart(fileId);
      return;
    }
  }
  if (group === 'ocr-hayai' && queueKind === 'required') {
    // Round-7 HIGH C3: required-only Hayai queue (Korean
    // selected / run under Korean): source moved to ja/en/zh
    // since the want means Hayai is no longer required — do
    // not resurrect it. Manual/manual-retry restarts anyway.
    const sNow = await getSettings().catch(() => ({}));
    if (!hayaiQueuedRestartWanted({ kind: queueKind, sourceLang: sNow.sourceLang })) {
      dropQueuedRestart(fileId);
      return;
    }
  }
  const hs = await getModelDownloadState({ includeHayai: true, includeDistil: true, onlyGroups: [group] }).catch(() => null);
  if (!hs) return; // unreadable now: keep the queue for the watchdog
  if (!hs.missing.some(f => f.id === fileId)) {
    dropQueuedRestart(fileId); // done: nothing to restart
    return;
  }
  // Round-5 HIGH C2: clear only the delete tombstone this queue
  // waited behind. A genuine settle failure (permanent 404,
  // network, transient) keeps its error/give-up and drops the
  // queue — restarting here auto-retried a permanent failure
  // with its give-up wiped.
  const settleErr = modelDownloadErrors.get(fileId);
  const settleGave = modelDownloadGaveUp.get(fileId);
  if (!queuedRestartSettleWanted({
    errorReason: settleErr && settleErr.error,
    gaveUpReason: settleGave && settleGave.reason,
    manualRetry: queueKind === 'manual-retry',
  })) {
    dropQueuedRestart(fileId);
    return;
  }
  // Fresh attempt, not the doomed one's tombstone error/give-up.
  modelDownloadErrors.delete(fileId);
  if (modelDownloadGaveUp.delete(fileId)) persistModelDownloadGaveUp();
  modelWatchdogRestarts.delete(fileId);
  modelWatchdogProgress.delete(fileId);
  // triggerModelDownload consumes the queue entry when the attempt
  // actually starts; a null return keeps it for the watchdog.
  if (triggerModelDownload(fileId, queueGen, queueKind)) diagPush('Model download restarted after delete: ' + fileId);
}
async function restoreHayaiManualRestart() {
  let skippedCleared = false;
  try {
    const saved = await chrome.storage.local.get(HAYAI_MANUAL_RESTART_KEY);
    const rec = (saved && saved[HAYAI_MANUAL_RESTART_KEY]) || {};
    for (const [id, kind] of Object.entries(rec)) {
      if (String(id).startsWith('ocr-hayai-') || String(id).startsWith('ocr-baberu-') ||
          String(id).startsWith('ocr-distil-') ||
          id === 'detector' || id === 'inpaint') {
        // C3: a delete cleared this group before restore landed —
        // the saved want predates that delete and must not
        // resurrect the model. An entry already pending was
        // queued after the delete and survives untouched.
        if (!hayaiManualRestartPending.has(id) &&
            hayaiManualRestartClearedGroups.has(modelGroupForFile(id))) {
          skippedCleared = true;
          continue;
        }
        if (!hayaiManualRestartPending.has(id)) {
          hayaiManualRestartPending.add(id);
          // Legacy entries stored true (Hayai manual tap).
          hayaiManualRestartKind.set(id,
            kind === 'required' ? 'required' : kind === 'manual-retry' ? 'manual-retry' : 'manual');
          hayaiManualRestartGen.set(id, modelDeleteGenFor(id));
        }
      }
    }
  } catch { hayaiManualRestartRestoreDone = true; return; }
  hayaiManualRestartRestoreDone = true;
  // Persist the cleaned queue so the skipped entry cannot
  // resurrect on the next worker restart either. Not awaited:
  // the persist chain waits this restore promise, which resolves
  // when this function returns.
  if (skippedCleared) persistHayaiManualRestart();
  if (!hayaiManualRestartPending.size) return;
  // In-flight marks first: a download still running from the last
  // lifetime must not be duplicated by the restart below.
  if (modelDownloadInflightRestore) { try { await modelDownloadInflightRestore; } catch {} }
  ensureModelWatchdog();
  for (const id of [...hayaiManualRestartPending]) maybeRestartPendingHayai(id).catch(() => {});
}
// DELETE_MODEL, serialized per group (round-4 HIGH C): the guard
// count is taken at message receipt (enqueueModelDelete), so a
// queued second delete already blocks heals/download-alls, and
// the chain keeps one delete's re-download aftermath from
// interleaving with the next delete's byte removal. The guard is
// released when THIS delete's bytes are gone — with a second
// delete queued the count stays above zero, so the first
// aftermath queues its restart behind the second delete instead
// of starting a download it would tombstone.
async function deleteModelGroupAndRestart(groupId) {
  // Attempts live now snapshot the pre-delete tombstone stamp:
  // this delete dooms them (C2 proof), whatever started them.
  markDeleteDoomedAttempts(groupId);
  try {
    if (groupId === 'ocr-baberu') baberuDeleteGeneration++;
    if (groupId === 'detector') detectorDeleteGeneration++;
    if (groupId === 'inpaint') inpaintDeleteGeneration++;
    if (groupId === 'ocr-distil') distilDeleteGeneration++;
    if (groupId === 'ocr-hayai') {
      hayaiDeleteGeneration++;
      // Opt-out FIRST: a watchdog/run starting during the delete
      // must not see missing+not-deleted and resurrect the
      // download after it.
      await setHayaiDeletedOptOut(true);
    }
    await deleteModelGroup(groupId);
  } finally {
    modelDeleteGuardRelease(groupId);
  }
  clearModelDownloadStateForGroup(groupId);
  // Drop any loaded session built from the deleted bytes.
  // Fire-and-forget, not awaited: the reset queues behind
  // in-flight compute, so awaiting it here would stall the
  // Settings delete ack while a run finishes — the delete itself
  // is already done above, and only the list refresh waits on
  // this reply. The reset still runs in queue order (FIFO,
  // behind the in-flight job and ahead of any later compute),
  // and a host that is down has no loaded sessions to drop.
  try { callMl({ type: MSG.ML_RESET, group: groupId }).catch(() => {}); } catch { /* offscreen not up */ }
  // A want that arrived after this delete's receipt queued behind
  // it (enqueueModelDelete cleared only earlier wants).
  const groupFiles = ((MODEL_GROUPS.find(x => x.id === groupId) || {}).files || [])
    .map(fl => fl.id);
  const queued = groupFiles.filter(id => hayaiManualRestartPending.has(id));
  if (groupId === 'ocr-hayai') {
    // Round18 C2: capture want generations BEFORE the
    // settings await — a second delete landing during
    // it must win over this aftermath; capturing at
    // downloadAll entry (after the await) read that
    // delete as the want and cleared its opt-out.
    const wantGenAtAftermath = captureModelWantGens();
    // Explicit Hayai delete sticks until a manual select/download
    // — EXCEPT Korean already selected: Hayai is required there,
    // so it re-downloads at once after the delete (James; no
    // button — the old code left Translate disabled with nothing
    // downloading). A queued manual want re-downloads too.
    const settingsNow = await getSettings().catch(() => ({}));
    if (queued.some(id => hayaiManualRestartKind.get(id) === 'manual-retry')) {
      // Round-6 HIGH C4: the queued want was an explicit group
      // manual RETRY — the aftermath keeps that provenance
      // (scoped manual clears even a permanent give-up the
      // doomed attempt re-recorded after the delete's clear).
      // 'korean-selected' lost the permanent-clear.
      await downloadAllMissingModels('manual', ['ocr-hayai'],
        undefined, undefined, undefined, wantGenAtAftermath).catch(() => {});
    } else if (hayaiDeleteAutoRestart(settingsNow.sourceLang) ||
        queued.some(id => hayaiQueuedRestartWanted({
          kind: hayaiManualRestartKind.get(id), sourceLang: settingsNow.sourceLang }))) {
      diagPush('Korean OCR deleted while Korean selected — downloading it again.');
      // Awaited only for the trigger bookkeeping (started /
      // queued behind a doomed live attempt), not the bytes.
      await downloadAllMissingModels('korean-selected', ['ocr-hayai'],
        undefined, undefined, undefined, wantGenAtAftermath).catch(() => {});
    } else if (queued.length) {
      // Round-7 HIGH C3: required-only queue, source since moved
      // to ja/en/zh — the aftermath must not resurrect Hayai
      // (or clear its delete opt-out via 'korean-selected').
      // Drop exactly the snapshotted entries; a want queued
      // after this snapshot is a newer explicit want.
      for (const id of queued) {
        if (!hayaiQueuedRestartWanted({
          kind: hayaiManualRestartKind.get(id), sourceLang: settingsNow.sourceLang })) {
          dropQueuedRestart(id);
        }
      }
    }
  } else if (groupId === 'ocr-baberu') {
    // Round-4 HIGH C: Baberu has no delete opt-out — while it is
    // required (every source except explicit Korean) deleting it
    // re-downloads at once, exactly like Hayai under Korean.
    // Without this, a delete mid-download left the live attempt
    // to settle on the tombstone as a permanent error and
    // Translate stayed disabled for the give-up's 24h TTL. A
    // queued manual want re-downloads even under Korean.
    const manualQueued = queued.some(id =>
      hayaiManualRestartKind.get(id) === 'manual' ||
      hayaiManualRestartKind.get(id) === 'manual-retry');
    if (manualQueued) {
      await downloadAllMissingModels('manual', ['ocr-baberu']).catch(() => {});
    } else {
      const opt = await includeOptionalModels().catch(() => ({}));
      if (opt.includeBaberu !== false) {
        diagPush('Baberu OCR deleted while required — downloading it again.');
        await downloadAllMissingModels('models-heal', ['ocr-baberu']).catch(() => {});
      }
    }
  } else if (groupId === 'ocr-distil') {
    // Round-8 HIGH C1: Distil is debug-optional — deleting it
    // under non-ja (or test off) sticks, nothing re-downloads
    // it. Under ja+test it is the selected test engine, so it
    // re-downloads at once like Hayai under Korean, while the
    // current run falls back to Baberu (ensureModels). A queued
    // explicit manual want re-downloads under any source.
    const manualQueued = queued.some(id =>
      hayaiManualRestartKind.get(id) === 'manual' ||
      hayaiManualRestartKind.get(id) === 'manual-retry');
    if (manualQueued) {
      await downloadAllMissingModels('manual', ['ocr-distil']).catch(() => {});
    } else if (await includeDistilModels().catch(() => false)) {
      diagPush('Distil OCR deleted while Japanese test selected — downloading it again.');
      await downloadAllMissingModels('models-heal', ['ocr-distil']).catch(() => {});
    }
  } else if (groupId === 'detector' || groupId === 'inpaint') {
    // Round-6 HIGH C1: detector is always required and inpaint
    // is required while skip-inpaint is off; neither has a
    // delete opt-out. Deleting one stranded Translate disabled
    // with nothing downloading (no aftermath, no heal). It
    // re-downloads at once, like Baberu; a queued manual want
    // re-downloads even under skip-inpaint.
    const manualQueued = queued.some(id =>
      hayaiManualRestartKind.get(id) === 'manual' ||
      hayaiManualRestartKind.get(id) === 'manual-retry');
    if (manualQueued) {
      await downloadAllMissingModels('manual', [groupId]).catch(() => {});
    } else {
      const opt = await includeOptionalModels().catch(() => ({}));
      if (groupId === 'detector' || opt.includeInpaint !== false) {
        diagPush(groupId + ' model deleted while required — downloading it again.');
        await downloadAllMissingModels('models-heal', [groupId]).catch(() => {});
      }
    }
  }
}
function enqueueModelDelete(groupId) {
  // Round15 C4: bump delete generation at receipt.
  modelGroupDeleteGen.set(groupId,
    (modelGroupDeleteGen.get(groupId) || 0) + 1);
  modelDeleteGuardAdd(groupId);
  markDeleteDoomedAttempts(groupId);
  // This delete wins over wants queued before its receipt; a want
  // after receipt queues behind the delete and survives it.
  if (groupId) clearHayaiManualRestartForGroup(groupId);
  const prev = modelDeleteChains.get(groupId) || Promise.resolve();
  const run = prev.then(
    () => deleteModelGroupAndRestart(groupId),
    () => deleteModelGroupAndRestart(groupId));
  modelDeleteChains.set(groupId, run);
  run.catch(() => {}).finally(() => {
    if (modelDeleteChains.get(groupId) === run) modelDeleteChains.delete(groupId);
  });
  return run;
}
// Effective Hayai use for one run/pre. Explicit Korean always
// wants Hayai (waitForModels errors clearly if user-deleted and
// missing). Auto with a user-deleted, missing Hayai falls back to
// Baberu instead of erroring every run — deleting the optional
// Korean model must not break Japanese/English auto. Files still
// present despite the opt-out are used (no re-download needed).
async function hayaiEffectiveUse(sourceLang) {
  if (sourceLang === 'ko') return true;
  if (sourceLang !== 'auto') return false;
  if (!(await hayaiDeletedOptOut())) return true;
  const hs = await getModelDownloadState({ includeHayai: true, onlyGroups: ['ocr-hayai'] }).catch(() => null);
  return !!(hs && !hs.missing.length);
}
function setCacheOcrEngine(settings, useHayai, useDistil) {
  // Round-8 HIGH C1: useDistil is the EFFECTIVE engine (present
  // at run start, not deleted since) — a Baberu fallback under
  // ja+test must cache under ocr-baberu, not ocr-distil.
  const distil = typeof useDistil === 'boolean' ? useDistil
    : distilDownloadWanted(settings);
  settings.cacheOcrEngine = useHayai ? 'hayai' : (distil ? 'distil' : 'baberu');
}
async function includeHayaiModels() {
  const s = await getSettings().catch(() => ({}));
  if (s.sourceLang === 'ko') return true; // Korean selected: Hayai required, auto-downloads even if previously deleted
  if (s.sourceLang !== 'auto') return false;
  return !(await hayaiDeletedOptOut());
}
async function includeOptionalModels() {
  const s = await getSettings().catch(() => ({}));
  const hayaiWanted = s.sourceLang === 'ko' || s.sourceLang === 'auto';
  return {
    sourceLang: s.sourceLang,
    ocrDistilTest: !!s.ocrDistilTest,
    // Download/watchdog gate: ja+test only (round-8 C1). The
    // Settings listing uses ocrDistilTest above, so the row
    // (and its Delete button) still shows under non-ja.
    includeDistil: distilDownloadWanted(s),
    includeHayai: s.sourceLang === 'ko' || (hayaiWanted && !(await hayaiDeletedOptOut())),
    // Explicit Korean never loads Baberu; auto keeps it for the
    // kana fallback. Skip-inpaint never loads LaMa.
    includeBaberu: !(s.sourceLang === 'ko' && await hayaiEffectiveUse('ko')),
    includeInpaint: !s.bypassInpaint,
  };
}

// Download-all (2.4.29): the single entry point for starting every
// missing model, used by install/update, the watchdog, run start, and
// the Settings "Download all" button alike. The old auto path only
// called triggerModelDownload, which no-ops when a stale in-flight
// mark exists — so the pill showed "downloading" while nothing
// actually started, until the user pressed the button by hand. This
// clears a stale mark first (older than the stall window) so the
// trigger cannot no-op on a dead attempt, and logs what it started so
// the log proves it ran. A live download is never duplicated: a file
// with a fresh mark is skipped. A file the watchdog gave up on, or one
// with a permanent failure (404), is skipped too.
async function downloadAllMissingModels(source, groupIds, includeDistil, includeHayai, gateOpts, wantGenOrigin) {
  // Round16 C4: capture delete generations at ENTRY, before
  // any await — capturing after the settings/opt-out awaits
  // let a delete landing during them read as the want.
  const wantGenAtDownloadAll = (wantGenOrigin instanceof Map)
    ? wantGenOrigin : captureModelWantGens();
  await loadModelDownloadStopped();
  if (modelDownloadStopped) {
    if (source === 'manual' || source === 'distil-enabled') {
      // Explicit user action = Resume: clear the stop and download.
      await setModelDownloadStopped(false);
      ensureModelWatchdog();
      diagPush('Model download resumed (' + source + ')');
    } else {
      diagPush('Download all (' + source + '): skipped — user stopped the model download');
      return { started: [], skippedGaveUp: [], stopped: true };
    }
  }
  let state;
  // 2.4.31 (R6): a run passes its run-start Distil snapshot in — the
  // flag must not flip mid-run. Callers outside a run (install,
  // watchdog, Settings) pass nothing and read it fresh, as before.
  // Round-8 HIGH C1: an explicit Settings group Download naming
  // Distil fetches it under any source (manual want); every
  // automatic/unscoped start gates on ja+test.
  const distilManual = source === 'manual' && Array.isArray(groupIds) &&
    groupIds.includes('ocr-distil');
  // Round9 C: the run/pre snapshot must not resurrect a deleted
  // Distil. A run that started ja+test (snapshot true), then the
  // user deleted Distil / switched non-ja / test off, still
  // downloaded it at the next download start in that run. Fresh
  // gate ANDs the snapshot at download start: snapshot false
  // never flips on mid-run, snapshot true + fresh false sticks
  // deleted. Explicit Settings Distil Download stays the manual
  // exception under any source language.
  const useDistil = distilManual ||
    (((typeof includeDistil === 'boolean') ? includeDistil : true) &&
      await includeDistilModels());
  // Hayai delete opt-out: a manual download (Settings Download /
  // Download-all naming the group, or no scope = all) and a manual
  // Korean/Auto source select clear it and download again. Every
  // automatic source (install/update/run/watchdog) respects it,
  // even when a caller passes includeHayai=true from a run snapshot.
  const settingsNow = await getSettings().catch(() => ({}));
  // Round17 C2: a stale 'korean-selected' want (queued
  // before the user switched source / deleted Hayai) must
  // not clear the delete opt-out on the source name
  // alone — fresh settings must still name ko/auto.
  let koreanSelectedFresh = source === 'korean-selected' &&
    (settingsNow.sourceLang === 'ko' ||
     settingsNow.sourceLang === 'auto');
  let hayaiManual = koreanSelectedFresh || settingsNow.sourceLang === 'ko' ||
    (source === 'manual' && (!Array.isArray(groupIds) || !groupIds.length || groupIds.includes('ocr-hayai')));
  // Read BEFORE clearing: a delete standing at tap time means any
  // Hayai attempt still blocked below is delete-doomed, so the tap
  // queues its restart instead of being silently skipped (HIGH 3).
  const hayaiWasDeleted = await hayaiDeletedOptOut();
  // Round16 C4: a Hayai delete after entry wins — do not
  // clear its opt-out for a want that predates it.
  let hayaiGenChanged = (wantGenAtDownloadAll.get('ocr-hayai') || 0) !==
    (modelGroupDeleteGen.get('ocr-hayai') || 0);
  if (hayaiManual && !hayaiGenChanged && source !== 'manual') {
    // Round17 C2: re-read fresh right before clearing —
    // a switch away during the opt-out read above makes
    // this want stale even though it started fresh.
    // Round19 C1: capture the delete generation BEFORE
    // the fresh read and recheck it synchronously
    // before the clear — a delete landing during the
    // fresh read was cleared over by the stale want.
    const genBeforeFreshRead = modelGroupDeleteGen.get('ocr-hayai') || 0;
    const fresh = await getSettings().catch(() => ({}));
    if (genBeforeFreshRead !==
        (modelGroupDeleteGen.get('ocr-hayai') || 0)) {
      hayaiGenChanged = true;
      hayaiManual = false;
      koreanSelectedFresh = false;
    } else if (!(fresh.sourceLang === 'ko' ||
        (source === 'korean-selected' &&
         fresh.sourceLang === 'auto'))) {
      hayaiManual = false;
      koreanSelectedFresh = false;
    }
  }
  // Round19 C1: synchronous gen recheck immediately
  // before initiating the clear (the clear stamps the
  // in-memory mirror and issues the storage remove
  // synchronously, so a later delete's opt-out write
  // lands after it and wins).
  if (hayaiManual && !hayaiGenChanged &&
      (wantGenAtDownloadAll.get('ocr-hayai') || 0) ===
        (modelGroupDeleteGen.get('ocr-hayai') || 0)) {
    await setHayaiDeletedOptOut(false);
  } else if (hayaiManual) {
    hayaiManual = false;
    koreanSelectedFresh = false;
  }
  const hayaiDeleted = (hayaiManual && !hayaiGenChanged)
    ? false : await hayaiDeletedOptOut();
  const useHayai = !hayaiDeleted && ((typeof includeHayai === 'boolean') ? includeHayai : ((Array.isArray(groupIds) && groupIds.includes('ocr-hayai')) || await includeHayaiModels()));
  // Manual Download-all is explicit: every group, even ones the
  // current run would not gate on (Baberu under Korean, inpaint
  // under skip-inpaint). Automatic sources gate on required only.
  const gate = (source === 'manual') ? { includeBaberu: true, includeInpaint: true }
    : (gateOpts || await includeOptionalModels());
  try { state = await getModelDownloadState({ includeDistil: useDistil, includeHayai: useHayai, includeBaberu: gate.includeBaberu, includeInpaint: gate.includeInpaint, onlyGroups: groupIds }); } catch { return { started: [], skippedGaveUp: [] }; }
  // 2.4.31 (R5): a caller may scope the download to specific groups
  // (the per-file Download button in Settings) — only files in those
  // groups start. No groups (or an empty list) means all missing
  // files, as before. The old code ignored the scope: the per-file
  // button sent download-all and started every missing model.
  const missing = (Array.isArray(groupIds) && groupIds.length)
    ? state.missing.filter(f => groupIds.includes(f.group))
    : state.missing;
  const scope = (Array.isArray(groupIds) && groupIds.length) ? ' [' + groupIds.join(', ') + ']' : '';
  const started = [];
  // Round19 C2: fileId -> attempt identity this trigger
  // started (real attemptId, or the deferred wantId) —
  // Settings binds its row to it, so a first-seen
  // zombie progress/terminal cannot settle the row.
  const startedAttempts = {};
  // Round15 C4: capture the delete generation with this
  // missing-file want; rechecked synchronously at trigger.
  const wantDeleteGens = new Map(missing.map(f =>
    [f.id, wantGenAtDownloadAll.get(modelGroupOf(f.id)) || 0]));
  const skippedGaveUp = []; // { id, reason } — files the give-up still blocks
  let gaveUpChanged = false;
  for (const f of missing) {
    // Round16 C4: delete after entry — neither trigger,
    // queue a restart, nor clear give-ups for this file.
    if (wantDeleteGens.get(f.id) !== modelDeleteGenFor(f.id)) continue;
    // Round-5 HIGH C4 / round-6 C4: explicit group Download is
    // a deliberate retry; computed before the delete branch so
    // a tap during a delete queues with manual-retry provenance.
    const manualGroupRetry = manualGroupDownloadRetry({ source, group: f.group, groupIds });
    const queueKind = manualGroupRetry ? 'manual-retry' : source === 'manual' ? 'manual' : 'required';
    // Delete in flight for this group: starting now races the
    // delete and dies on its tombstone as a permanent error. Skip;
    // the delete's own aftermath (Korean re-download, GET_MODELS
    // Baberu heal, wait loop, watchdog) starts what is still
    // required. A manual/Korean Hayai want queues its restart, as
    // for a blocked live attempt below.
    if (modelDeleteInProgress.has(f.group)) {
      if (hayaiManualRestartWanted({ explicitWant: hayaiManual, wasDeleted: hayaiWasDeleted, group: f.group, blocked: true, manualRetry: manualGroupRetry })) {
        queueHayaiManualRestart(f.id, queueKind, wantDeleteGens.get(f.id));
      } else if (requiredRestartWanted({ group: f.group, source, includeBaberu: gate.includeBaberu, includeInpaint: gate.includeInpaint, includeDistil: useDistil, blocked: true, deleteDoomed: true })) {
        // Round-4 HIGH C / round-6 C1: a manual/source-selected/
        // heal required-model want during its delete queues
        // behind the delete instead of being silently skipped
        // (the delete aftermath also re-downloads what is still
        // required; the queue covers a want that arrived after
        // that aftermath already ran).
        queueHayaiManualRestart(f.id, queueKind, wantDeleteGens.get(f.id));
      }
      continue;
    }
    // Round-4 HIGH C / round-6 C1: required-model delete
    // tombstone clearable on an explicit/required want.
    const tombstoneClearable = (reason) => requiredTombstoneClearable({
      group: f.group, reason, source, includeBaberu: gate.includeBaberu,
      includeInpaint: gate.includeInpaint, includeDistil: useDistil,
      queued: hayaiManualRestartPending.has(f.id),
    });
    let tombstoneCleared = false;
    // 2.4.41 (round 6, re-audit R5-1): whether the retry treatment
    // (the give-up clear below, the count/stamp reset at the trigger)
    // applies to this file. 'manual' (Settings "Download all") retries
    // every group; 'distil-enabled' retries only ocr-distil files —
    // the toggle is for the Distil test, and the unscoped call still
    // triggers other missing files as before, but without clearing
    // their give-up or resetting their watchdog budget. One shared
    // boolean keeps the two gates from drifting apart. A missing group
    // is treated as non-Distil (no retry treatment): getModelDownloadState
    // always sets f.group, so an unknown group must not silently gain
    // reset semantics. 'run' and 'install' are not retries and still
    // skip gave-up files.
    // Round-3 HIGH C: selecting a Baberu source (ja/en/zh via
    // 'source-selected', auto via 'korean-selected' — under ko
    // Baberu is gated out, so it never reaches this loop) is the
    // same deliberate want for Baberu that Korean select is for
    // Hayai: a non-permanent Baberu give-up clears and retries
    // instead of stranding Translate disabled. 'models-heal'
    // (GET_MODELS poll) is deliberately NOT a retry source — its
    // only clear is the Baberu delete tombstone below (round-4
    // HIGH C), never a genuine failure's give-up.
    // Round-5 HIGH C4: explicit group Download (scoped manual)
    // is a deliberate retry — it clears even a permanent
    // give-up/error below, like per-file DOWNLOAD_MODEL. The
    // group button was a no-op for exactly the failed files
    // showing "tap to retry", with no other UI retry.
    // (manualGroupRetry computed at the top of the loop.)
    const retryApplies = source === 'manual' ||
      (source === 'distil-enabled' && f.group === 'ocr-distil') ||
      (koreanSelectedFresh && (f.group === 'ocr-hayai' || f.group === 'ocr-baberu')) ||
      (source === 'source-selected' && f.group === 'ocr-baberu');
    // 2.4.30 (A-D8): a file the watchdog gave up on is skipped — but an
    // explicit user action (the Settings "Download all" button, source
    // 'manual', or toggling the Distil test back on, source
    // 'distil-enabled') clears a NON-permanent give-up, so the file
    // actually retries. A permanent give-up stays skipped for
    // automatic/unscoped starts and is reported; the explicit
    // group Download clears it too (round-5 HIGH C4,
    // manualGroupRetry above). The per-file retry (DOWNLOAD_MODEL)
    // also clears the give-up, permanent or not — it is the user's
    // deliberate choice for that one file.
    const gave = modelDownloadGaveUp.get(f.id);
    if (gave) {
      // 2.4.41 (round 5, re-audit R4-1 follow-up): 'distil-enabled' is
      // the same deliberate retry as 'manual' — the user toggled the
      // test off, then back on, to use Distil, so a non-permanent
      // give-up is cleared and the file retries instead of staying
      // silently skipped until a manual Download-all click. 'run' and
      // 'install' are not retries and still skip gave-up files.
      // Round 6 (R5-1): for 'distil-enabled' the clear applies only
      // to ocr-distil files — see retryApplies above.
      if (manualGroupRetry ||
          (retryApplies && (!gave.permanent ||
          String(gave.reason || '').includes('download cancelled: Korean OCR was deleted'))) ||
          // Hayai deleted mid-download, then explicit Korean/manual
          // wants it again: the tombstone give-up belongs to the
          // doomed old attempt, not to the fresh download (see
          // isPermanentModelDownloadError). hayaiManual means the
          // opt-out was just cleared above; a 'run' under explicit
          // Korean counts, so the run's own download-all clears it
          // too, not only Settings/Korean-select.
          (hayaiManual && f.group === 'ocr-hayai' &&
           String(gave.reason || '').includes('deleted during download')) ||
          // Baberu tombstone (round-4 HIGH C): permanent give-up,
          // but the delete doomed the old attempt and Baberu is
          // required/manual-wanted — clear it, or Translate stays
          // disabled for the give-up's 24h TTL.
          tombstoneClearable(gave.reason)) {
        if (tombstoneClearable(gave.reason)) tombstoneCleared = true;
        modelDownloadGaveUp.delete(f.id);
        modelDownloadErrors.delete(f.id); // a fresh attempt, not the stale error
        gaveUpChanged = true;
      } else {
        skippedGaveUp.push({ id: f.id, reason: gave.reason || 'download failed' });
        continue;
      }
    }
    // A permanent failure is a give-up, not a retry: record it once so
    // the watchdog does not re-trigger a 404 every minute.
    const err = modelDownloadErrors.get(f.id);
    if (err && err.error && isPermanentModelDownloadError(err.error)) {
      if (manualGroupRetry) {
        // Deliberate group retry (C4): the recorded permanent
        // error must not re-record the give-up just cleared.
        modelDownloadErrors.delete(f.id);
      } else if (tombstoneClearable(err.error)) {
        // Fresh attempt, not the doomed one's tombstone error.
        modelDownloadErrors.delete(f.id);
        tombstoneCleared = true;
      } else {
        modelDownloadGaveUp.set(f.id, { reason: err.error, permanent: true, at: Date.now() });
        skippedGaveUp.push({ id: f.id, reason: err.error });
        gaveUpChanged = true;
        continue;
      }
    }
    const inflight = modelDownloadInflight.get(f.id);
    if (inflight) {
      // Fresh mark = a live (or just-started) download — never duplicate
      // it. A stale mark = a dead attempt — clear it so the trigger fires.
      // Freshness is last activity (2.4.38 M3), not the start: a download
      // progressing past 3 min is live, not dead. An attempt whose host
      // call is still unsettled is live however old its last byte is —
      // it may be waiting out a 429/5xx inside the call (see
      // modelDownloadLiveAttempts), and clearing its mark here is what
      // started the duplicate concurrent download.
      if (modelDownloadAttemptLive(f.id) ||
          Date.now() - modelDownloadLastActive(inflight) <= MODEL_DOWNLOAD_STALL_MS) {
        // Blocked by the old attempt: an explicit manual/Korean want
        // after a delete queues the restart for its settle — under
        // ja/en/zh the watchdog excludes Hayai, so without the queue
        // the tap never restarted anything.
        if (hayaiManualRestartWanted({ explicitWant: hayaiManual, wasDeleted: hayaiWasDeleted, group: f.group, blocked: true, manualRetry: manualGroupRetry })) {
          queueHayaiManualRestart(f.id, queueKind, wantDeleteGens.get(f.id));
        } else if (requiredRestartWanted({ group: f.group, source, includeBaberu: gate.includeBaberu, includeInpaint: gate.includeInpaint, includeDistil: useDistil, blocked: true, deleteDoomed: modelAttemptDeleteDoomed(f.id) })) {
          queueHayaiManualRestart(f.id, queueKind, wantDeleteGens.get(f.id));
        }
        continue;
      }
      modelDownloadInflight.delete(f.id);
      persistModelDownloadInflight();
    }
    try {
      // 2.4.41 (round 4, re-audit R3-1): a manual retry is a fresh
      // attempt, so the watchdog restart count and last-progress stamp go
      // as well — same stale-state shape R2-1 fixed on the delete path.
      // Cleared here, at the trigger, rather than in the give-up branch
      // above: a retry with no give-up (e.g. a stamp gone stale while the
      // tick early-returned during a run) has the same stale state, and a
      // cleared give-up always reaches this trigger. Without this, a file
      // at 3 restarts gives up at once on its first zero-progress stall
      // (n=4 > cap), and a stale stamp fires a stall on the first tick
      // after the retry. Auto ('run') triggers are NOT cleared — the run's
      // wait loop owns restarts there. Neither map is persisted.
      // 2.4.41 (round 5, re-audit R4-1): 'distil-enabled' is a deliberate
      // retry too — the user toggled the Distil test off, then back on,
      // which re-fires the download for a file that may already sit at
      // 3 restarts with a stale stamp; without the reset it gives up on
      // its first stall, exactly as the manual case did. The gate names
      // the retry sources explicitly instead of `source !== 'run'`, so a
      // future source does not silently gain reset semantics — and
      // 'install' stays excluded: it fires on a service-worker restart,
      // when the in-memory maps are empty, so it is not a retry.
      // 2.4.41 (round 6, re-audit R5-1): the reset is scoped by the
      // shared retryApplies boolean above — for 'distil-enabled' only
      // ocr-distil files get a fresh budget; other missing files still
      // trigger, but keep their count/stamp.
      if (retryApplies || tombstoneCleared) {
        modelWatchdogRestarts.delete(f.id);
        modelWatchdogProgress.delete(f.id);
      }
      // Delete landing after the state read above: re-check the
      // opt-out per Hayai file before starting it.
      if (f.group === 'ocr-hayai' && !hayaiManual && await hayaiDeletedOptOut()) continue;
      // Round15 C4: sync recheck — want predating a
      // delete neither triggers nor queues a restart.
      if (wantDeleteGens.get(f.id) !== modelDeleteGenFor(f.id)) continue;
      const p = triggerModelDownload(f.id, wantDeleteGens.get(f.id), queueKind);
      if (p) {
        started.push(f.id);
        if (p.attemptId || p.wantId) {
          startedAttempts[f.id] = p.attemptId || p.wantId;
        }
      }
      else if (hayaiManualRestartWanted({ explicitWant: hayaiManual, wasDeleted: hayaiWasDeleted, group: f.group, blocked: true, manualRetry: manualGroupRetry })) {
        queueHayaiManualRestart(f.id, queueKind, wantDeleteGens.get(f.id)); // live attempt with no mark: same queue
      } else if (requiredRestartWanted({ group: f.group, source, includeBaberu: gate.includeBaberu, includeInpaint: gate.includeInpaint, includeDistil: useDistil, blocked: true, deleteDoomed: modelAttemptDeleteDoomed(f.id) })) {
        queueHayaiManualRestart(f.id, queueKind, wantDeleteGens.get(f.id));
      }
    } catch {}
  }
  if (gaveUpChanged) persistModelDownloadGaveUp();
  if (started.length) diagPush('Download all (' + source + ')' + scope + ': started ' + started.length + ' model file(s): ' + started.join(', '));
  else if (missing.length) diagPush('Download all (' + source + ')' + scope + ': ' + missing.length + ' file(s) missing, none started' + (skippedGaveUp.length ? ' (' + skippedGaveUp.length + ' gave up)' : ''));
  return { started, startedAttempts, skippedGaveUp, stopped: false };
}

// Wait until all models are downloaded, showing progress in the pill.
// Throws if the wait is cancelled, stalls, or hits the overall cap.
async function waitForModels(runId, includeDistil, includeHayai, onlyGroups, gateOpts) {
  // Round16 C4: want generations at wait entry (see main).
  const wantGenAtWait = captureModelWantGens();
  // 2.4.31 (R6): the Distil flag is snapshotted ONCE for the whole run
  // — the caller (runPipeline) passes its run-start snapshot in, so the
  // download-all below, this wait loop, and the post-wait re-check all
  // agree. The old code read the flag three times (download-all, then
  // here, then the post-check), so toggling the test mid-run failed
  // the run at the post-check even though the wait had passed, or
  // attempted to load a missing Distil model after it was toggled off.
  // No snapshot passed (no other caller) reads it fresh once, here.
  // Round-8 HIGH C1: useDistil here is WANTED (ja+test), not
  // required — Distil is debug-optional with a Baberu fallback,
  // exactly as the popup treats it. The download starts below,
  // but the wait loop never waits/throws on it: missing, failed
  // (give-up), stalled, or deleted Distil returns useDistil=false
  // and the caller OCRs with Baberu. Presence at return decides.
  const useDistil = (typeof includeDistil === 'boolean') ? includeDistil : await includeDistilModels();
  let useHayai = (typeof includeHayai === 'boolean') ? includeHayai : await includeHayaiModels();
  const gate = gateOpts || {};
  const sourceLang = gate.sourceLang || '';
  // Auto + Hayai download failure: fall back to Baberu (already in
  // the gate) instead of blocking every language. Explicit ko fails.
  // failedFile is the file that just gave up: when it is a Hayai
  // file, fall back even while OTHER models are still downloading
  // (fresh install: Baberu/inpaint in flight + Hayai permanent
  // failure used to throw at once). Flipping useHayai off here does
  // not skip those models — the loop keeps waiting on everything
  // else in the gate, and only returns once they are ready, with
  // Baberu as the OCR engine. The timeout call passes no file: a
  // timeout with other models still missing is their failure too,
  // so it only falls back when Hayai is all that is left.
  // Round-2 HIGH 1: TWO Hayai files giving up in the same poll used
  // to throw on the second — the first flip set useHayai=false, so
  // the second call read as "not falling back". fellBack remembers
  // the flip: every later Hayai give-up this wait is skipped, and
  // the loop keeps waiting on Baberu (the loops below also skip
  // Hayai files outright once fellBack, so none is restarted).
  let hayaiFellBack = false;
  const hayaiFailureFallback = (state, failedFile) => {
    const action = hayaiWaitGiveUpAction({
      sourceLang, useHayai, fellBack: hayaiFellBack,
      failedGroup: failedFile && failedFile.group,
      missingGroups: ((state && state.missing) || []).map(f => f.group),
    });
    if (action === 'skip') return true;
    if (action !== 'fallback') return false;
    useHayai = false;
    hayaiFellBack = true;
    diagPush('Korean OCR download failed — auto falls back to Baberu.');
    return true;
  };
  // Round19 C1: want generations handed to downloadAll
  // below — refreshed synchronously at a proven
  // Korean-required clear, so a delete after that
  // decision still wins inside downloadAll.
  let wantGenForDownloadAll = wantGenAtWait;
  // Check downloaded before use: explicit Korean needs Hayai, but
  // a user-deleted Hayai must not silently re-download on a run.
  // Auto falls back to Baberu instead (delete landing before or
  // during this wait included — re-checked in the loop below).
  if (useHayai && (!Array.isArray(onlyGroups) || onlyGroups.includes('ocr-hayai')) &&
      await hayaiDeletedOptOut()) {
    const hs = await getModelDownloadState({ includeHayai: true, onlyGroups: ['ocr-hayai'] }).catch(() => null);
    if (hs && hs.missing.length) {
      if (sourceLang === 'auto') {
        useHayai = false;
        hayaiFellBack = true;
        diagPush('Korean OCR deleted — auto falls back to Baberu.');
      } else if (sourceLang === 'ko') {
        // Round18 C1: sourceLang is the run-start
        // snapshot — recheck fresh Korean before
        // clearing the opt-out. Switched away + deleted
        // since the snapshot: the delete sticks.
        // Round19 C1: capture the delete generation
        // before the fresh read, recheck synchronously
        // before the clear — a delete during the read
        // wins over this stale want.
        const genBeforeFreshRead =
          modelGroupDeleteGen.get('ocr-hayai') || 0;
        const fresh = await getSettings().catch(() => ({}));
        if (fresh.sourceLang !== 'ko' ||
            genBeforeFreshRead !==
              (modelGroupDeleteGen.get('ocr-hayai') || 0)) {
          throw new Error('Korean OCR is not downloaded and could not be downloaded automatically. Check your connection and try again.');
        }
        wantGenForDownloadAll = captureModelWantGens();
        // Round20 C2: the wait loop's own triggers must
        // use the refreshed generation too, not the
        // pre-delete one captured at wait entry.
        for (const [g, gen] of wantGenForDownloadAll) {
          wantGenAtWait.set(g, gen);
        }
        await setHayaiDeletedOptOut(false); // Korean selected: Hayai required, download below
      } else {
        throw new Error('Korean OCR is not downloaded and could not be downloaded automatically. Check your connection and try again.');
      }
    }
  }
  await downloadAllMissingModels('run', onlyGroups, useDistil, useHayai, gate, wantGenForDownloadAll);
  const t0 = Date.now();
  // 2.2.12: stall is tracked PER FILE, not on the aggregate byte sum.
  // The old aggregate check false-fired on a healthy slow file (its own
  // bytes grew, but slower than the 3-min window) and masked a genuinely
  // stalled file when another file was still progressing. A file is
  // stalled only when its OWN loaded bytes have not changed for 3 min.
  const perFileProgress = new Map(); // fileId -> { loaded, at }
  const restartCounts = new Map(); // fileId -> restarts this wait (fresh per run)
  const gaveUp = new Map(); // fileId -> { reason, at } (permanent / capped this wait)
  // Round-6 HIGH C5/C1: required model deleted during this
  // wait — its tombstone error/give-up is a re-wait for the
  // delete aftermath's re-download, never a throw.
  const tombstoneRewait = (f) => waitTombstoneRewaitWanted({
    group: f.group,
    errorReason: (modelDownloadErrors.get(f.id) || {}).error,
    gaveUpReason: (gaveUp.get(f.id) || modelDownloadGaveUp.get(f.id) || {}).reason,
    includeBaberu: gate.includeBaberu, includeInpaint: gate.includeInpaint,
  });
  for (;;) {
    if (isCancelled(runId)) throw Object.assign(new Error('cancelled'), { cancelled: true });
    // Hayai deleted during the wait: auto falls back instead of
    // waiting on (or resurrecting) the deleted download.
    if (useHayai && (sourceLang === 'auto' || sourceLang === 'ko') &&
        (!Array.isArray(onlyGroups) || onlyGroups.includes('ocr-hayai')) &&
        await hayaiDeletedOptOut()) {
      const hs = await getModelDownloadState({ includeHayai: true, onlyGroups: ['ocr-hayai'] }).catch(() => null);
      if (hs && hs.missing.length) {
        if (sourceLang === 'ko') {
          // Round18 C1: fresh Korean recheck before
          // clearing (snapshot may predate a switch
          // away + delete during this wait).
          // Round19 C1: gen captured before the fresh
          // read, rechecked synchronously before the
          // clear; want generations captured at the
          // clear decision and passed to downloadAll.
          const genBeforeFreshRead =
            modelGroupDeleteGen.get('ocr-hayai') || 0;
          const fresh = await getSettings().catch(() => ({}));
          if (fresh.sourceLang !== 'ko' ||
              genBeforeFreshRead !==
                (modelGroupDeleteGen.get('ocr-hayai') || 0)) {
            throw new Error('Korean OCR is not downloaded and could not be downloaded automatically. Check your connection and try again.');
          }
          const wantGenAtClear = captureModelWantGens();
          // Round20 C2: refresh the wait loop's want
          // generations at the proven clear — loop
          // restart triggers read wantGenAtWait, which
          // still held the pre-delete generation.
          for (const [g, gen] of wantGenAtClear) {
            wantGenAtWait.set(g, gen);
          }
          // Korean selected: Hayai required — clear delete and restart download.
          await setHayaiDeletedOptOut(false);
          await downloadAllMissingModels('korean-selected', ['ocr-hayai'], useDistil, true, gate, wantGenAtClear);
          continue;
        }
        useHayai = false;
        hayaiFellBack = true;
        diagPush('Korean OCR deleted during model wait — auto falls back to Baberu.');
        continue;
      }
    }
    let state;
    const wantGenAtState = wantGenAtWait;
    try { state = await getModelDownloadState({ includeDistil: false, includeHayai: useHayai, includeBaberu: gate.includeBaberu, includeInpaint: gate.includeInpaint, onlyGroups }); } catch (e) {
      throw new Error('could not check downloaded models: ' + String((e && e.message) || e).slice(0, 100));
    }
    // 2.4.41 M3-F1(b): the done-file sweep runs BEFORE the early return
    // below. It used to sit after it, so when the last missing file
    // finished, a stale error for it was never swept and lingered into
    // a later delete + re-download. A file that finished clears its
    // per-run state, so a later stall of another file never inherits a
    // stale error or count.
    for (const f of state.files) {
      if (f.done) {
        restartCounts.delete(f.id);
        gaveUp.delete(f.id);
        modelDownloadErrors.delete(f.id);
        modelByteProgress.delete(f.id);
      }
    }
    if (!state.missing.length) {
      // Only gated files: skip-inpaint/distil-off must not clear the
      // in-flight mark of a LaMa/distil download still running.
      for (const f of state.files) {
        if (f.group === 'inpaint' && gate.includeInpaint === false) continue;
        if (f.group === 'ocr-distil' && !useDistil) continue;
        modelDownloadInflight.delete(f.id);
      }
      persistModelDownloadInflight();
      // Effective Distil = wanted AND present now (a scoped
      // inpaint-only wait reports wanted unchanged; its caller
      // never OCRs). Unreadable state reads as missing: Baberu.
      let distilPresent = useDistil;
      if (useDistil && (!Array.isArray(onlyGroups) || onlyGroups.includes('ocr-distil'))) {
        const ds = await getModelDownloadState({ includeDistil: true, onlyGroups: ['ocr-distil'] }).catch(() => null);
        distilPresent = !!(ds && !ds.missing.length) &&
          !modelDeleteInProgress.has('ocr-distil');
      }
      return { useHayai, useDistil: distilPresent };
    }
    // Round20 C2: delete + proven restart during this
    // wait refreshes the loop's want generation before
    // any restart trigger below; a delete alone never does.
    for (const f of state.missing) {
      refreshModelWaitWantGen(wantGenAtWait, f.id);
    }
    // User stopped the model download (guide Stop button): fail the run
    // at once with the remedy instead of stalling to the 15-min cap.
    if (modelDownloadStopped) {
      throw new Error('model download stopped — resume it from the guide page (Settings > Show guide page) or Settings > Models');
    }
    // Round20 C2: a delete during this wait followed by a
    // proven restart refreshes the loop's want generation
    // before any restart trigger below (all loop triggers
    // read wantGenAtState); a delete alone never does.
    for (const f of state.missing) {
      refreshModelWaitWantGen(wantGenAtWait, f.id);
    }
    // Start anything not downloading yet (covers a failed ensureMlHost
    // at the top, and a download that died before writing a chunk).
    // 2.2.19: a file that never started can stall too — its trigger may
    // have died silently before the first chunk (host failed, promise
    // never settled). The old code only restarted STARTED files, so an
    // unstarted file spun until the 15-minute timeout. Restart it after
    // the same stall window (last activity is when this attempt last
    // showed bytes — a file with no progress yet falls back to its
    // start); a duplicate start is harmless (same chunk keys).
    for (const f of state.missing) {
      // Fell back this poll: Hayai files in the snapshot are done
      // being waited on — never restart or give up on them again;
      // Baberu/other files below still process in the same poll.
      if (hayaiFellBack && f.group === 'ocr-hayai') continue;
      if (tombstoneRewait(f)) {
        gaveUp.delete(f.id);
        const inflightNow = modelDownloadInflight.get(f.id);
        // Delete still running, doomed attempt still settling,
        // or the aftermath's fresh attempt already downloading:
        // keep waiting (the 15-min cap below still bounds it).
        if (modelDeleteInProgress.has(f.group) || modelDownloadAttemptLive(f.id) ||
            (inflightNow && Date.now() - modelDownloadLastActive(inflightNow) <= MODEL_DOWNLOAD_STALL_MS)) continue;
        // Aftermath already ran and nothing restarted it (its
        // trigger was blocked by the doomed attempt): heal here
        // — models-heal clears exactly the tombstone.
        await downloadAllMissingModels('models-heal', [f.group], useDistil, useHayai, gate).catch(() => {});
        continue;
      }
      // 2.4.30 (A-D1): a started file whose download died (no in-flight
      // mark — the worker was killed, the trigger failed, or a hard error
      // already cleared it) restarts at once, no 3-min wait. The stall
      // window below only applies to files that ARE in flight. Mirrors
      // the watchdog's 2.3.4 branch. A recorded hard error is gated the
      // same way as an unstarted re-trigger (permanent gives up, 429/5xx
      // backs off, network gives up after one restart).
      if (f.started && !modelDownloadInflight.has(f.id)) {
        // Mark gone but the attempt's host call is still unsettled
        // (waiting out a rate limit inside the call): it is alive, and
        // restarting would duplicate it. Wait for it to settle.
        if (modelDownloadAttemptLive(f.id)) continue;
        let counted = false;
        if (modelDownloadErrors.has(f.id) || gaveUp.has(f.id) || modelDownloadGaveUp.has(f.id)) { // round-6 C2: persisted give-up, no error record
          const decision = modelRestartDecision(f.id, restartCounts, gaveUp);
          if (decision === 'gaveup') { if (hayaiFailureFallback(state, f)) continue; throw new Error(modelWaitGiveUpMessage(f.id, gaveUp)); }
          if (decision === 'backoff') continue;
          counted = decision === 'restart';
        }
        diagPush('Model download not in flight, restarting: ' + f.id);
        perFileProgress.delete(f.id);
        if (!triggerModelDownload(f.id, wantGenAtState.get(modelGroupOf(f.id)) || 0) && counted) refundRestartCount(restartCounts, f.id);
        continue;
      }
      if (f.started) continue;
      const inflight = modelDownloadInflight.get(f.id);
      if (!inflight) {
        if (modelDownloadAttemptLive(f.id)) continue;
        // A file with a recorded hard failure is a re-trigger, not a first
        // attempt: a 404 used to re-trigger every second until the 15-min
        // cap. Gate it — permanent gives up at once, 429/5xx backs off.
        let counted = false;
        if (modelDownloadErrors.has(f.id) || gaveUp.has(f.id) || modelDownloadGaveUp.has(f.id)) { // round-6 C2: persisted give-up, no error record
          const decision = modelRestartDecision(f.id, restartCounts, gaveUp);
          if (decision === 'gaveup') { if (hayaiFailureFallback(state, f)) continue; throw new Error(modelWaitGiveUpMessage(f.id, gaveUp)); }
          if (decision === 'backoff') continue;
          counted = decision === 'restart';
        }
        if (!triggerModelDownload(f.id, wantGenAtState.get(modelGroupOf(f.id)) || 0) && counted) refundRestartCount(restartCounts, f.id);
        continue;
      }
      // A live attempt with no bytes yet may be waiting out a 429/5xx
      // inside the call — its silence is the wait, not death. Only a
      // settled attempt's stale mark means the trigger died.
      if (!modelDownloadAttemptLive(f.id) && Date.now() - modelDownloadLastActive(inflight) > MODEL_DOWNLOAD_STALL_MS) {
        const decision = modelRestartDecision(f.id, restartCounts, gaveUp);
        if (decision === 'gaveup') { if (hayaiFailureFallback(state, f)) continue; throw new Error(modelWaitGiveUpMessage(f.id, gaveUp)); }
        if (decision === 'backoff') continue;
        diagPush('Model download never started, restarting: ' + f.id);
        modelDownloadInflight.delete(f.id);
        if (!triggerModelDownload(f.id, wantGenAtState.get(modelGroupOf(f.id)) || 0)) refundRestartCount(restartCounts, f.id);
      }
    }
    const frac = state.totalBytes ? state.loadedBytes / state.totalBytes : 0;
    setProgress(runId, 'downloading', frac);
    const now = Date.now();
    const stalled = [];
    for (const f of state.missing) {
      if (!f.started) continue;
      // Live bytes, not chunk counts: a healthy download slower than
      // ~45 KB/s writes no 8 MB chunk inside the 3-min window, but its
      // byte count still grows — that is progress, not a stall.
      const loaded = modelLiveLoaded(f.id, f.loaded);
      const prev = perFileProgress.get(f.id);
      // Only an INCREASE past the max seen resets the stall timer
      // (SW-B L4): a decrease (chunk recount, resume rewind) or
      // oscillation used to reset it forever without real progress.
      if (!prev || loaded > prev.loaded) {
        perFileProgress.set(f.id, { loaded, at: now });
      } else if (now - prev.at > MODEL_DOWNLOAD_STALL_MS) {
        stalled.push(f);
      }
    }
    if (stalled.length) {
      // Stalled: a partial file whose bytes stopped growing belongs to a
      // dead download (host died, network dropped). Restart it so the wait
      // can make progress instead of hanging — but do NOT prune the kept
      // chunks: the next attempt resumes from them (downloadFileToIdb
      // resumes from kept chunks). Pruning here used to throw away good
      // bytes and restart from 0, and it undercut the in-function 429
      // wait, which can run 3 min while this branch fired at the same
      // 3 min. Only the files that are actually stalled are restarted —
      // a slow file that is still progressing is left alone.
      for (const f of stalled) {
        if (hayaiFellBack && f.group === 'ocr-hayai') continue; // same-poll second give-up: skip, wait Baberu
        if (tombstoneRewait(f)) continue; // round-6 C5: delete tombstone re-waits, never throws
        // Bytes stopped but the attempt is still unsettled: it is
        // waiting out a 429/5xx inside the call (3-5 min, no progress
        // broadcast). Restarting now duplicates the download; the
        // stall decision waits until the call settles. The progress
        // stamp stays, so a settled-then-silent file restarts at once.
        if (modelDownloadAttemptLive(f.id)) continue;
        const decision = modelRestartDecision(f.id, restartCounts, gaveUp);
        if (decision === 'gaveup') { if (hayaiFailureFallback(state, f)) continue; throw new Error(modelWaitGiveUpMessage(f.id, gaveUp)); }
        if (decision === 'backoff') continue; // keep perFileProgress: restart promptly once the back-off expires
        diagPush('Model download stalled, restarting: ' + f.id);
        modelDownloadInflight.delete(f.id);
        perFileProgress.delete(f.id);
        if (!triggerModelDownload(f.id, wantGenAtState.get(modelGroupOf(f.id)) || 0)) refundRestartCount(restartCounts, f.id);
      }
    }
    if (Date.now() - t0 > MODEL_DOWNLOAD_WAIT_MS) {
      if (hayaiFailureFallback(state)) continue;
      throw new Error('model download timed out after 15 minutes — check the connection, or open Settings → Models and tap "Download all models".');
    }
    // 1s poll: the only way to observe download completion. Live byte
    // progress arrives via ct/model-progress broadcasts (see the
    // MODEL_PROGRESS branch), so a slow download that has not flushed an
    // 8 MB chunk in 3 min is no longer mistaken for stalled; the chunk
    // counts are only the fallback when no broadcast arrived. 1s keeps
    // the pill percent fresh without hammering IndexedDB; the stall/cap
    // checks above, not the poll interval, decide when to restart or give up.
    await new Promise(r => setTimeout(r, 1000));
  }
}

// Model-download watchdog (2.3.2): a download that dies OUTSIDE a run
// never retries by itself — downloadAllMissingModels only runs at
// install/update and inside waitForModels, and it skips files that
// already wrote chunks. On a phone the ML host (offscreen document) is
// killed when the browser is backgrounded, so a big file can die
// mid-download and sit partial forever — the Vivaldi test showed a
// download stalled at 43% for ~3 minutes with no retry until a run
// started. A 1-minute alarm re-checks: a missing file that never
// started (or whose trigger died) is started, and a started file whose
// bytes stopped growing for 3 minutes is restarted (chunks kept, so it
// resumes). While a run is active the watchdog stays out of the way —
// waitForModels owns restarts then. When nothing is missing the alarm
// clears itself, so it costs nothing on a healthy install. A file that
// fails permanently (404) or hits 3 restarts without progress is given up
// on (modelDownloadGaveUp) until a run starts again or the file completes
// — it is not retried every minute forever.
const MODEL_WATCHDOG_ALARM = 'ct-model-watchdog';
const modelWatchdogProgress = new Map(); // fileId -> { loaded, at }
let ensureModelWatchdogPending = null;
function ensureModelWatchdog() {
  // Create only when missing: alarms.create with an existing name
  // replaces the alarm and restarts its period, and this runs at every
  // worker load and every download trigger — on Vivaldi Android, where
  // the worker restarts constantly, the 1-min tick was postponed
  // forever, the exact failure the watchdog exists to catch (same fix
  // as the 2.4.48 auto-watch alarm). Concurrent ensures share one
  // check, so two racing callers cannot both create.
  if (ensureModelWatchdogPending) return ensureModelWatchdogPending;
  ensureModelWatchdogPending = (async () => {
    try {
      if (typeof chrome === 'undefined' || !chrome.alarms) return;
      const existing = (typeof chrome.alarms.get === 'function')
        ? await chrome.alarms.get(MODEL_WATCHDOG_ALARM).catch(() => null)
        : null;
      if (!existing) await chrome.alarms.create(MODEL_WATCHDOG_ALARM, { periodInMinutes: 1 });
    } catch {}
  })().finally(() => { ensureModelWatchdogPending = null; });
  return ensureModelWatchdogPending;
}
function clearModelWatchdog() {
  try {
    if (typeof chrome !== 'undefined' && chrome.alarms) {
      const p = chrome.alarms.clear(MODEL_WATCHDOG_ALARM);
      if (p && p.catch) p.catch(() => {});
    }
  } catch {}
}
async function modelWatchdogTick() {
  // Round16 C4: entry capture, before any await.
  const wantGenAtTick = new Map(MODEL_GROUPS.map(g =>
    [g.id, modelGroupDeleteGen.get(g.id) || 0]));
  await loadModelDownloadStopped();
  if (modelDownloadStopped) { clearModelWatchdog(); return; }
  // Queued manual Hayai restarts (HIGH 3) are explicit user wants
  // the watchdog state below may not even include (ja/en/zh exclude
  // Hayai) — sweep them first, run or no run. Live/fresh-mark files
  // no-op inside; a settled one restarts here if its settle hook
  // was lost (SW restart).
  for (const id of [...hayaiManualRestartPending]) await maybeRestartPendingHayai(id).catch(() => {});
  // A foreground run's wait loop owns restarts while it is active.
  // The old runs.size check also starved on the pre-translate job
  // (tabId null, minutes long) and on wedged/cancelled entries that
  // never settle — nobody owned a dead download then (SW-B M2).
  sweepStaleRuns();
  for (const [, r] of runs) {
    if (r.tabId !== null && r.tabId !== undefined && !r.cancelled && !isRunStale(r)) return;
  }
  let state;
  const wantGenAtState = wantGenAtTick;
  try { state = await getModelDownloadState({ includeDistil: await includeDistilModels() }); } catch { return; }
  // 2.4.41 M3-F1(b): the done-file sweep runs BEFORE the early return
  // below, for the same reason as in waitForModels — when the last
  // missing file finished, a stale error for it was never swept.
  // Files that completed since the last tick reset their counters — a
  // later re-download (after a delete) starts from zero restarts.
  // 2.4.41 (round 2, re-audit Finding 1): the sweep also deletes a
  // PERSISTED give-up from memory, so the nothing-missing return below
  // must persist that deletion — otherwise a background restart whose
  // state fetch fails restores the stale entry from the unfiltered
  // fallback in restoreModelDownloadGaveUp, and Download-all skips the
  // file. (When the state fetch succeeds, restore skips entries for
  // files that are not missing, so this persist is defense-in-depth
  // for that path.)
  let sweptGaveUp = false;
  for (const f of state.files) {
    if (f.done) {
      modelWatchdogRestarts.delete(f.id);
      if (modelDownloadGaveUp.delete(f.id)) sweptGaveUp = true;
      modelDownloadErrors.delete(f.id);
      modelByteProgress.delete(f.id);
    }
  }
  if (!state.missing.length) {
    modelWatchdogProgress.clear();
    // A queued Hayai restart may be waiting out a fresh mark the
    // state above excludes (ja/en/zh): keep the alarm for it.
    if (!hayaiManualRestartPending.size) clearModelWatchdog();
    if (sweptGaveUp) persistModelDownloadGaveUp();
    return;
  }
  for (const f of state.missing) {
    if (!f.started) {
      const inflight = modelDownloadInflight.get(f.id);
      if (!inflight) {
        if (modelDownloadAttemptLive(f.id)) continue; // alive, waiting out a rate limit inside the call
        // Round-6 HIGH C2: a persisted give-up restored after a
        // SW restart has no error record — checking it only
        // inside the error branch restarted past the give-up.
        if (modelDownloadGaveUp.has(f.id)) continue;
        // A file with a recorded hard failure is a re-trigger, not a
        // first attempt — gate it the same way as the stall branch.
        let counted = false;
        if (modelDownloadErrors.has(f.id)) {
          const decision = modelRestartDecision(f.id, modelWatchdogRestarts, modelDownloadGaveUp);
          if (decision === 'gaveup') { diagPush('Model download gave up (' + f.id + '): ' + ((modelDownloadGaveUp.get(f.id) || {}).reason || 'too many restarts')); continue; }
          if (decision === 'backoff') continue;
          counted = decision === 'restart';
        }
        if (!triggerModelDownload(f.id, wantGenAtState.get(modelGroupOf(f.id)) || 0) && counted) refundRestartCount(modelWatchdogRestarts, f.id);
        continue;
      }
      if (!modelDownloadAttemptLive(f.id) && Date.now() - modelDownloadLastActive(inflight) > MODEL_DOWNLOAD_STALL_MS) {
        if (modelDownloadGaveUp.has(f.id)) continue;
        const decision = modelRestartDecision(f.id, modelWatchdogRestarts, modelDownloadGaveUp);
        if (decision === 'gaveup') { diagPush('Model download gave up (' + f.id + '): ' + ((modelDownloadGaveUp.get(f.id) || {}).reason || 'too many restarts')); continue; }
        if (decision === 'backoff') continue;
        diagPush('Model download never started, restarting: ' + f.id);
        modelDownloadInflight.delete(f.id);
        if (!triggerModelDownload(f.id, wantGenAtState.get(modelGroupOf(f.id)) || 0)) refundRestartCount(modelWatchdogRestarts, f.id);
      }
      continue;
    }
    // 2.3.4: no live download for a started file means it died (cancel,
    // background restart) — restart it at once, no 3-minute wait. The
    // stall window below only applies to files that ARE in flight.
    if (!modelDownloadInflight.has(f.id)) {
      if (modelDownloadAttemptLive(f.id)) continue; // alive, waiting out a rate limit inside the call
      if (modelDownloadGaveUp.has(f.id)) continue;
      let counted = false;
      if (modelDownloadErrors.has(f.id)) {
        const decision = modelRestartDecision(f.id, modelWatchdogRestarts, modelDownloadGaveUp);
        if (decision === 'gaveup') { diagPush('Model download gave up (' + f.id + '): ' + ((modelDownloadGaveUp.get(f.id) || {}).reason || 'too many restarts')); continue; }
        if (decision === 'backoff') continue;
        counted = decision === 'restart';
      }
      diagPush('Model download not in flight, restarting: ' + f.id);
      modelWatchdogProgress.delete(f.id);
      if (!triggerModelDownload(f.id, wantGenAtState.get(modelGroupOf(f.id)) || 0) && counted) refundRestartCount(modelWatchdogRestarts, f.id);
      continue;
    }
    const prev = modelWatchdogProgress.get(f.id);
    // Live bytes, not chunk counts — same slow-download fix as waitForModels.
    const loaded = modelLiveLoaded(f.id, f.loaded);
    // Increase past max-seen only (SW-B L4), same as waitForModels.
    if (!prev || loaded > prev.loaded) {
      // Real progress resets the consecutive-restart count: the watchdog
      // ticks for hours, so 3 stalls spread over a day with progress
      // between them must not strand the file. Only consecutive restarts
      // with no progress in between count toward the cap.
      // 2.4.37 (M2): except when the last recorded error is
      // deterministic (a permanent failure — e.g. the SHA-256 "twice"
      // error). A hash-failing download makes full byte progress before
      // failing, so this reset used to wipe the count every cycle and
      // the watchdog looped the 2-download cycle forever instead of
      // giving up. (With that error now classified permanent, the next
      // decision gives up at once anyway; this guard keeps the count
      // honest for a deterministic error the decision has not seen
      // yet. It cannot strand a healthy file: while the error is
      // recorded, the decision short-circuits on it before the count
      // is ever consulted.)
      const lastErr = modelDownloadErrors.get(f.id);
      if (prev && loaded > prev.loaded && !(lastErr && lastErr.error && isPermanentModelDownloadError(lastErr.error))) modelWatchdogRestarts.delete(f.id);
      modelWatchdogProgress.set(f.id, { loaded, at: Date.now() });
    } else if (Date.now() - prev.at > MODEL_DOWNLOAD_STALL_MS) {
      // Bytes stopped but the attempt is unsettled: waiting out a
      // 429/5xx inside the call, not dead. Restarting duplicates it.
      if (modelDownloadAttemptLive(f.id)) continue;
      if (modelDownloadGaveUp.has(f.id)) continue;
      const decision = modelRestartDecision(f.id, modelWatchdogRestarts, modelDownloadGaveUp);
      if (decision === 'gaveup') { diagPush('Model download gave up (' + f.id + '): ' + ((modelDownloadGaveUp.get(f.id) || {}).reason || 'too many restarts')); continue; }
      if (decision === 'backoff') continue; // keep modelWatchdogProgress: restart promptly once the back-off expires
      diagPush('Model download stalled, restarting: ' + f.id);
      modelDownloadInflight.delete(f.id);
      modelWatchdogProgress.delete(f.id);
      if (!triggerModelDownload(f.id, wantGenAtState.get(modelGroupOf(f.id)) || 0)) refundRestartCount(modelWatchdogRestarts, f.id);
    }
  }
  // 2.4.30 (A-D8): the watchdog may have set or cleared give-ups above
  // (via modelRestartDecision) — persist them so a background restart
  // does not forget a give-up and retry a dead file from scratch.
  persistModelDownloadGaveUp();
  // Nothing downloadable remains — every missing file is gave-up. The
  // alarm used to tick every minute forever in that state, waking the
  // worker and scanning IndexedDB for files it would only skip. Clear
  // it; the next download trigger (run, Settings, install) re-arms it
  // via ensureModelWatchdog, and a give-up that expires is retried
  // from those entry points, not by a perpetual wake.
  if (state.missing.every(f => modelDownloadGaveUp.has(f.id)) &&
      !hayaiManualRestartPending.size) {
    modelWatchdogProgress.clear();
    clearModelWatchdog();
  }
}

// 2.3.4: the watchdog alarm must exist from background load, not only
// after a download starts. A background restart with only partial files
// left triggers nothing (their files are started, and the old code only
// ensured the alarm inside triggerModelDownload) — so the watchdog never
// ran and the partial files sat forever. Creating it here costs one tick
// on a healthy install: the tick clears the alarm when nothing is missing.
ensureModelWatchdog();
// Same reason for the persisted in-flight marks: a background restart must
// re-read them before the first tick/run, or a still-running download gets
// a duplicate start.
modelDownloadInflightRestore = restoreModelDownloadInflight();
// 2.4.30 (A-D8): same reason for the persisted give-ups — a background
// restart must not forget a file the watchdog gave up on.
modelDownloadGaveUpRestore = restoreModelDownloadGaveUp();
// Queued manual Hayai restarts survive a SW restart the same way.
hayaiManualRestartRestore = restoreHayaiManualRestart();

// Daily support popup: the first time the user hits the 40/day free limit
// ON EACH DAY, remind them the free auto-translate limit is reached and
// offer Get Pro / the store rating / free trial / feedback once, in the
// middle of the page. Once per day — the shown date is stored, so a second
// limit hit the same day does not show it again, but tomorrow it shows
// again — until the user clicks "Do not show again" in the modal, which
// sets ctSupportPopupDismissed and the popup never shows again. The flag
// is set only when the content script confirms the modal actually rendered
// (it returns ok:true), so a render failure does not lose the popup for
// that day (2.2.12). Old installs may still carry
// { translatedTotal, shown } from the old 50-lifetime trigger, or
// { shown: true } with no date — a flag with no date is treated as shown on
// an unknown past day, so the popup can show again today.
const SUPPORT_POPUP_KEY = 'ctSupportPopup';
let supportPopupSendInFlight = false; // one send at a time — two tabs hitting the limit together must not both render
let supportPopupPendingTab = null; // second tab's request, retried once if the first send did not show
async function maybeShowSupportPopupAtLimit(tabId) {
  if (supportPopupSendInFlight) { supportPopupPendingTab = tabId; return; }
  // 2.4.22 (SW-A-1): set the guard synchronously at entry and hold it in
  // the finally below — two tabs hitting the limit together used to both
  // pass the flag and the shownDate check before either set it, rendering
  // the popup twice. The flag now covers the checks, the send, and the
  // shownDate write.
  supportPopupSendInFlight = true;
  try {
    // "Do not show again": a permanent dismiss. The content script sets
    // ctSupportPopupDismissed when the user clicks the link in the modal;
    // once set, the popup never shows again (overrides the daily rule).
    // Its own key, separate from the ctSupportPopup record, so the
    // whole-record shownDate write below can never clobber it.
    const dis = await chrome.storage.local.get('ctSupportPopupDismissed');
    if (dis && dis.ctSupportPopupDismissed) return;
    const saved = await chrome.storage.local.get(SUPPORT_POPUP_KEY);
    const rec = (saved && saved[SUPPORT_POPUP_KEY]) || {};
    if (rec.shownDate === dateStr()) return; // already shown today
    let shown = false;
    try {
      // Resolves only if the tab's content script is listening. If the tab
      // is gone, shown stays false and the next limit hit tries again — the
      // user must actually see the popup once a day. The checkout URL rides along
      // so the content script (a classic script, no imports) can render the
      // Get Pro button without a second source of truth.
      const resp = await withTimeout(chrome.tabs.sendMessage(tabId, { type: MSG.SHOW_SUPPORT, checkoutUrl: DODO_CHECKOUT_URL }, { frameId: 0 }), MSG_TIMEOUT_MS, 'show support');
      if (resp && resp.ok) shown = true;
    } catch (e) {
      // A timeout means a receiver existed but answered slowly — the
      // modal very likely rendered; recording shown stops a second
      // modal stacking on the next limit hit. A no-receiver rejection
      // means nothing rendered: retry at the next limit hit.
      if (e && /timed out/.test(String(e.message || e))) shown = true;
    }
    if (!shown) return;
    try { await chrome.storage.local.set({ [SUPPORT_POPUP_KEY]: { shown: true, shownDate: dateStr() } }); } catch {}
  } catch { /* storage read failed — try again at the next limit hit */ }
  finally {
    supportPopupSendInFlight = false;
    // A second tab hit the limit during the send: retry for it once.
    // If the first send showed, the shownDate check makes this a no-op.
    if (supportPopupPendingTab !== null && supportPopupPendingTab !== tabId) {
      const t = supportPopupPendingTab;
      supportPopupPendingTab = null;
      maybeShowSupportPopupAtLimit(t);
    } else {
      supportPopupPendingTab = null;
    }
  }
}


// Drive cache identity by file id across capture sizes (James live
// 2.6.2): pre captures the next picture at h1600, switch auto
// captures the same file at h962. Content-hash+dims cache keys
// differ, so pre reported done and auto re-OCR'd. Alias maps
// file id + Tier-1 settings segments -> the Tier-1 key pre wrote;
// lookup serves that entry (render scales it to the viewer) when
// aspect matches. Committed only after a complete Tier-1 write
// (or a complete content hit), never on lookup, so the smaller
// switch capture cannot overwrite the larger pre entry.
const DRIVE_CACHE_ALIASES_KEY = 'ctDriveCacheAliases';
const drivePendingByTab = new Map(); // tabId -> Drive file id
function driveAliasKey(driveId, tier1Key) {
  const seg = String(tier1Key || '').split('~');
  return driveId && seg.length >= 9 ? driveId + '~' + seg.slice(3).join('~') : '';
}
async function commitDriveCacheAlias(tabId, tier1Key) {
  try {
    const driveId = drivePendingByTab.get(tabId) || '';
    const key = driveAliasKey(driveId, tier1Key);
    if (!key) return;
    const got = await chrome.storage.session.get(DRIVE_CACHE_ALIASES_KEY);
    const aliases = (got && got[DRIVE_CACHE_ALIASES_KEY]) || {};
    if (aliases[key] === tier1Key) return;
    delete aliases[key];
    aliases[key] = tier1Key;
    const keys = Object.keys(aliases);
    for (const k of keys.slice(0, Math.max(0, keys.length - 200))) delete aliases[k];
    await chrome.storage.session.set({ [DRIVE_CACHE_ALIASES_KEY]: aliases });
  } catch { /* alias is an optimization; content key still works */ }
}
async function lookupDriveCacheAlias(srcUrl, tier1Key, w, h) {
  try {
    const driveId = (typeof drivePicId === 'function') ? drivePicId(srcUrl || '') : '';
    const key = driveAliasKey(driveId, tier1Key);
    if (!key) return null;
    const got = await chrome.storage.session.get(DRIVE_CACHE_ALIASES_KEY);
    const aliases = (got && got[DRIVE_CACHE_ALIASES_KEY]) || {};
    const storedKey = aliases[key];
    if (!storedKey || storedKey === tier1Key) return null;
    const entry = await pageCacheGet(storedKey);
    if (!entry || !entry.imageDataUrl || !Array.isArray(entry.blocks) || !entry.blocks.length) return null;
    if (!entry.width || !entry.height || !w || !h) return null;
    const ratio = (entry.width / entry.height) / (w / h);
    if (ratio < 0.98 || ratio > 1.02) return null;
    return { entry, tier1Key: storedKey };
  } catch { return null; }
}

// Shared page-cache lookup (normal runs + pre-translation): Tier 1 first,
// then Tier 2; legacy v1 as fallback. Shapes: a full hit returns the
// entry (blocks with translations), a Tier-1-only hit returns
// {tier1Only, entry, tier1Key}, a PARTIAL hit (incremental per-stage
// caching, 2026-12-17: OCR blocks saved, inpaint not done) returns
// {partial: true, entry, tier1Key, translations, backend} — translations
// non-null only when a usable Tier-2 also exists (translate finished,
// inpaint did not), so the caller resumes with mask/inpaint only. A
// partial is NEVER returned as a renderable entry. A legacy hit returns
// the entry, a miss returns null. `tier` is only for the diag lines.
async function lookupPageCache(rgba, w, h, settings, tabId, tier, srcUrl = '') {
  try {
    if (await isIncognitoTab(tabId)) return null;
    // Two-tier lookup: Tier 1 (target-independent) first, then Tier 2
    // (targetLang + backend). A Tier-1 hit with a new targetLang
    // translates only — skipping detect/OCR/inpaint.
    let tier1Key = await buildCacheKeyTier1(rgba, w, h, settings);
    const driveId = (typeof drivePicId === 'function') ? drivePicId(srcUrl || '') : '';
    if (driveId) drivePendingByTab.set(tabId, driveId);
    let tier1Entry = await pageCacheGet(tier1Key);
    // Dimension guard: the entry must match the CURRENT (scaled) capture
    // dims. A mismatch means the entry was stored at different dims
    // (e.g. before the R3 normalization) — treat as miss and overwrite.
    if (tier1Entry && (tier1Entry.width !== w || tier1Entry.height !== h)) {
      tier1Entry = null;
    }
    if (!tier1Entry && driveId) {
      const alias = await lookupDriveCacheAlias(srcUrl, tier1Key, w, h);
      if (alias) {
        tier1Entry = alias.entry;
        tier1Key = alias.tier1Key;
        diagPush('  Drive cache hit by file id (pre-translated at ' +
          tier1Entry.width + 'x' + tier1Entry.height + ', serving scaled).');
      }
    } else if (tier1Entry && tier1Entry.imageDataUrl && driveId) {
      await commitDriveCacheAlias(tabId, tier1Key);
    }
    if (tier1Entry) {
      const tier2Key = buildCacheKeyTier2(tier1Key, settings);
      let tier2Entry = await pageCacheGet(tier2Key);
      if (!tier2Entry) {
        // Failover entry (2026-12-17, 643595 p23/p25): pre-translate
        // selected Gemini, guard-failed, salvage/failover finished
        // with Google, so Tier-2 was keyed 'google' (audit M13) and
        // the foreground Gemini lookup missed — the whole translation
        // re-ran (~12s) despite pre-translate reporting done. Serve
        // the failover entry when it was produced FOR this exact
        // backend selection (entry.intendedBackend): the foreground
        // run would produce the same failover result. A deliberate
        // backend switch does not serve it (intended mismatch), and
        // the entry stays keyed/labelled by the actual backend.
        // Tradeoff vs M13: within the session a revisit serves the
        // failover result instead of retrying a recovered selected
        // backend; clear cache / new session retries.
        const selected = settings.translationBackend;
        const candidates = selected === 'google' ? ['gemini', 'lmstudio'] : ['google'];
        for (const cand of candidates) {
          const e = await pageCacheGet(buildCacheKeyTier2(tier1Key, settings, cand));
          if (e && e.intendedBackend === selected && e.backend === cand) { tier2Entry = e; break; }
        }
      }
      const translations = tier2Entry && tier2Entry.translations;
      // 2.3.6: an entry is only a full hit when it has a usable
      // translation — at least one non-empty string — and Tier-1
      // actually has blocks. An empty array is truthy, and all-empty
      // translations render as the original, so both used to count as
      // a hit and the page looked untranslated forever (a transient
      // OCR/translate failure saved as "no text").
      const hasBlocks = Array.isArray(tier1Entry.blocks) && tier1Entry.blocks.length > 0;
      // Alignment (SW-B L7): translations are positional; a Tier-2
      // entry whose length differs from the Tier-1 block count would
      // paint each translation on the wrong block. Treat as
      // Tier-1-only (re-translate) instead of a full hit.
      const usableTranslations = Array.isArray(translations) &&
        (!hasBlocks || translations.length === tier1Entry.blocks.length) &&
        translations.some(t => typeof t === 'string' && t.trim());
      // Partial Tier-1 (OCR saved, no inpainted base): resume point,
      // not a hit. Blocks must carry OCR text — an all-empty-text
      // partial is the same poison as an empty entry (transient OCR
      // failure), so it falls through to a full miss and re-OCRs.
      // A usable legacy full entry (older build) still beats a
      // partial, so check it before returning the partial.
      if (hasBlocks && !tier1Entry.blocks.some(b => b && typeof b.text === 'string' && b.text.trim())) {
        diagPush('  Cached OCR entry is empty (no text) — running the full pipeline instead.');
        tier1Entry = null;
      } else if (hasBlocks && !tier1Entry.imageDataUrl) {
        if (false) {
          diagPush('  Cached OCR entry is empty (no text) — running the full pipeline instead.');
          tier1Entry = null;
        } else {
          const legacy = await pageCacheGet(await buildCacheKey(rgba, w, h, settings));
          if (legacy && Array.isArray(legacy.blocks) &&
              legacy.blocks.some(b => b && typeof b.translation === 'string' && b.translation.trim())) {
            return legacy;
          }
          return {
            partial: true, entry: tier1Entry, tier1Key,
            translations: usableTranslations ? translations : null,
            backend: usableTranslations ? (tier2Entry.backend || settings.translationBackend) : null,
          };
        }
      } else if (usableTranslations && hasBlocks) {
        // Full hit: apply cached translations to the Tier-1 blocks.
        const blocks = tier1Entry.blocks.map((b, i) => ({
          ...b, translation: tier2Entry.translations[i] || '',
        }));
        return { ...tier1Entry, blocks };
      }
      // Tier-1 hit, Tier-2 miss (or unusable): translate the OCR'd
      // blocks only — but only when Tier-1 actually has blocks. A
      // Tier-1 entry with no blocks is the same poison; fall through
      // to a full miss so the pipeline re-detects instead of
      // re-rendering the original forever.
      if (hasBlocks && tier1Entry) {
        // tier1Key, not the lookup's tier2Key: the Tier-2 write after
        // translating must key by the backend that REALLY produced the
        // text (failover), so the writer recomputes the Tier-2 key from
        // tier1Key + blocks' backendUsed (see renderFromTier1).
        return { tier1Only: true, entry: tier1Entry, tier1Key };
      }
      // Poisoned entry (a transient failure saved as "no text") — worth
      // one line, so a picture that keeps re-running the full pipeline
      // shows why the cache did not hit. A normal miss (no entry at all)
      // stays silent.
      diagPush('  Cached entry is empty (no text blocks) — running the full pipeline instead.');
      tier1Entry = null;
    }
    // No Tier 1: try the legacy v1 key for backward compatibility.
    const legacy = await pageCacheGet(await buildCacheKey(rgba, w, h, settings));
    // 2.3.6: same usable check for legacy entries — blocks with no
    // non-empty translation render as the original.
    if (legacy && Array.isArray(legacy.blocks) &&
        legacy.blocks.some(b => b && typeof b.translation === 'string' && b.translation.trim())) {
      return legacy;
    }
    if (legacy) diagPush('  Cached entry is empty (no usable translation) — running the full pipeline instead.');
    return null;
  } catch (e) {
    diagPush('Cache lookup failed: ' + String((e && e.message) || e).slice(0, 120));
    return null;
  }
}

// Incremental per-stage page-cache writes (James, 2026-12-17: "save
// them right after each one is done"). The three expensive outputs are
// saved as each stage completes, not together at the end:
//   OCR done       -> Tier-1 partial {blocks, imageDataUrl: null}
//   inpaint done   -> Tier-1 complete {inpainted base + blocks}
//   translate done -> Tier-2 {translations}
// A failure/cancel in a later stage then keeps the finished stages:
// retry resumes from the partial (lookupPageCache) instead of redoing
// OCR/inpaint/translate. Each writer is best-effort (a cache failure
// must never fail the run), skipped in incognito, and returns true
// when the stage is safely stored OR legitimately not stored
// (incognito, empty guards) — false only on a write failure, so the
// completion path can backstop-retry just the failed stage. Writes
// are awaited: OCR/Tier-2 entries are a few KB (one IDB transaction,
// milliseconds against seconds of stage work), and fire-and-forget
// would lose exactly the kill-after-stage case this exists for. The
// inpainted image (the one big write) is written once, in the
// inpaint branch, overlapping the parallel translate branch.
function blocksNoTranslations(blocks) {
  return blocks.map(b => {
    const { translation, partialTranslation, ...rest } = b;
    return rest;
  });
}

// After OCR: blocks only. Never cache all-empty OCR text — a
// transient OCR failure saved as "no text" would make every retry
// resume from empty blocks and never re-OCR (same poison rule as
// the empty-entry guards). preserveImage: never downgrade a
// complete Tier-1 a concurrent run just wrote.
// Stage writers return true only when the entry was really stored,
// 'skipped' when nothing was written by design (incognito / no
// blocks / no text — truthy, so no retry loop), false on failure.
// Quota-before-render (cacheProven) must require === true: a skipped
// write used to read as proven, so a refused render lost the quota
// with no cache to serve free on retry.
async function writeOcrCache(tier1Key, w, h, blocks, effSettings, settings, tabId, mode) {
  try {
    if (await isIncognitoTab(tabId)) return 'skipped';
    if (!Array.isArray(blocks) || !blocks.length) return 'skipped';
    if (!blocks.some(b => b && typeof b.text === 'string' && b.text.trim())) return 'skipped';
    return (await pageCachePut(tier1Key, {
      imageDataUrl: null, partial: 'ocr', width: w, height: h,
      blocks: blocksNoTranslations(blocks), mode,
      sourceLang: effSettings.sourceLang,
    }, { preserveImage: true })) === true;
  } catch (e) {
    diagPush('OCR cache write failed: ' + String((e && e.message) || e).slice(0, 120));
    return false;
  }
}

// After inpaint: complete Tier-1 (inpainted base + blocks). This is
// the write writePageCache used to do at the end, moved into the
// inpaint branch. Zero blocks writes nothing (2.3.6 empty guard).
async function writeInpaintCache(tier1Key, w, h, finalDataUrl, blocks, effSettings, settings, tabId, mode) {
  try {
    if (await isIncognitoTab(tabId)) return 'skipped';
    if (!Array.isArray(blocks) || !blocks.length) return 'skipped';
    if (!blocks.some(b => b && typeof b.text === 'string' && b.text.trim())) return 'skipped';
    const stored = await pageCachePut(tier1Key, {
      imageDataUrl: finalDataUrl, width: w, height: h,
      blocks: blocksNoTranslations(blocks), mode,
      // Resolved source language ('auto' already detected above) —
      // reused verbatim on Tier-1 hits instead of re-detecting (G10).
      sourceLang: effSettings.sourceLang,
    });
    if (stored === true) await commitDriveCacheAlias(tabId, tier1Key);
    return stored === true;
  } catch (e) {
    diagPush('Inpaint cache write failed: ' + String((e && e.message) || e).slice(0, 120));
    return false;
  }
}

// After translate: Tier-2 translations. All-empty translations are
// refused (2.3.6: an all-empty Tier-2 would count as a hit and
// re-render the original; the next visit re-translates only). Keyed
// by the backend that REALLY produced the text (failover output
// cached under the selected backend would be served as its work
// after recovery, 2026-12-14 audit M13).
async function writeTranslateCache(tier1Key, blocks, settings, tabId) {
  try {
    if (await isIncognitoTab(tabId)) return 'skipped';
    // Partial translation (some bubbles failed): never store it as
    // a finished Tier-2 — a later visit would serve blank bubbles
    // as done and never retry them.
    if ((blocks || []).some(b => b && b.partialTranslation)) {
      diagPush('  Partial translation — not caching it as finished; the picture will retry.');
      return 'skipped';
    }
    const translations = (blocks || []).map(b => b.translation || '');
    if (!translations.some(t => t.trim())) return 'skipped';
    const actualBackend = blocks.find(b => b && b.backendUsed)?.backendUsed;
    return (await pageCachePut(buildCacheKeyTier2(tier1Key, settings, actualBackend), {
      translations,
      targetLang: settings.targetLang,
      backend: actualBackend || settings.translationBackend,
      intendedBackend: settings.translationBackend,
    })) === true;
  } catch (e) {
    diagPush('Translation cache write failed: ' + String((e && e.message) || e).slice(0, 120));
    return false;
  }
}

// Completion backstop (normal runs + pre-translation): write
// whichever of inpaint/translate stage saves failed earlier.
// need = {inpaint: bool, translate: bool}; both false = no-op.
// No legacy v1 write: it duplicated the image and counted as a
// second image in stats. The v1 READ fallback stays.
async function writePageCache(rgba, w, h, finalDataUrl, blocks, effSettings, settings, tabId, mode, need = { inpaint: true, translate: true }) {
  // Best-effort like the stage writers: a key-build failure here must
  // not fail a run whose work is already done (review 2026-12-17 —
  // this await sat outside any try, unlike the old writePageCache).
  let t1Key;
  try { t1Key = await buildCacheKeyTier1(rgba, w, h, settings); } catch (e) {
    diagPush('Cache write failed: ' + String((e && e.message) || e).slice(0, 120));
    return false;
  }
  // True only when every needed write was really stored — a
  // 'skipped' (incognito/no-text) write is not cache proof.
  let ok = true;
  if (need.inpaint) ok = ((await writeInpaintCache(t1Key, w, h, finalDataUrl, blocks, effSettings, settings, tabId, mode)) === true) && ok;
  if (need.translate) ok = ((await writeTranslateCache(t1Key, blocks, settings, tabId)) === true) && ok;
  return ok;
}

// ---------------------------------------------------------------- pre-translate the next page (2.2.5)
// After a run finishes, translate the next page's single picture in the
// background and write it to the page cache, so opening it is instant.
// Best-effort only: any failure just means the next page translates
// normally when visited. A picture download the worker cannot read
// falls back to a quiet background tab (fallbackCaptureViaTab);
// never chains (one page ahead only); only runs when the next page has
// exactly one picture above the size limit.
// The job's runs entry carries tabId null on purpose: cancelRunsForTab
// (new-page navigation drops the tab's old run) must not kill a job for
// the page the user just opened — joinOrCancelPretranslate decides that
// instead, by URL.
let pretranslateJob = null; // {url, runId, done} | null
const pretranslateDoneUrls = new Set(); // session: URLs already pre-translated
// Record a finished page/picture as known-done (bounded, same cap the
// job-done sites used). Foreground successes record too, not only pre
// jobs: switching back to an already-done page/picture must not cancel
// a running pre for a different target (cancel only when the switch
// target is neither the running job nor already cached/done).
function notePretranslateDone(url) {
  if (!url) return;
  pretranslateDoneUrls.add(url);
  while (pretranslateDoneUrls.size > 20) pretranslateDoneUrls.delete(pretranslateDoneUrls.values().next().value);
}
// Is this switch/discovery target already known done? General pages
// compare by page identity; Drive pictures by file id. Unknown cache
// state (worker restart, nothing recorded) answers false — the caller
// then follows the normal cancel/supersede path.
function preTargetDone(url) {
  if (!url || typeof pretranslateDoneUrls === 'undefined') return false;
  if (pretranslateDoneUrls.has(url)) return true;
  const pic = (typeof drivePicFromClaimUrl === 'function') ? drivePicFromClaimUrl(url) : '';
  for (const done of pretranslateDoneUrls) {
    if (pic && typeof sameDrivePic === 'function' && sameDrivePic(done, pic)) return true;
    if (typeof samePageUrl === 'function' && samePageUrl(done, url)) return true;
  }
  return false;
}
// Soft-failure backoff: a next page that keeps failing soft (403, no
// picture, not exactly one, all-empty translations) used to re-fetch
// and re-translate on EVERY run-finish trigger — page fetch + picture
// download each time, and Gemini quota burn on the all-empty Tier-1
// path. Record consecutive soft failures per next-page URL and skip
// re-triggering until the backoff expires; a success resets the count.
// In-memory, same scope as pretranslateDoneUrls: a worker restart
// clears it and allows one retry, which is wanted after an update,
// and persisting it would block a site that fixed itself with no
// user-visible way to clear the block. A backend/language settings
// change clears it too (maybeClearPretranslateBackoff, wired in
// storage.onChanged): fixing the backend or key must retry the next
// page on the next trigger, not after the backoff or a restart.
// Schedule reuses the page-fetch skip magnitudes: first retry after
// the 5-min transient window, doubling per consecutive failure, capped
// at the 30-min dead-host window — bounded rate, never a permanent ban.
const pretranslateSoftFails = new Map(); // nextUrl -> { fails, retryAt }
function pretranslateSoftFailBackoffMs(fails) {
  return Math.min(PAGE_FETCH_DEAD_SHORT_MS * (2 ** Math.max(0, fails - 1)), PAGE_FETCH_DEAD_MS);
}
function notePretranslateSoftFail(nextUrl) {
  const prev = pretranslateSoftFails.get(nextUrl);
  const fails = (prev ? prev.fails : 0) + 1;
  const backoffMs = pretranslateSoftFailBackoffMs(fails);
  pretranslateSoftFails.set(nextUrl, { fails, retryAt: Date.now() + backoffMs });
  while (pretranslateSoftFails.size > 20) pretranslateSoftFails.delete(pretranslateSoftFails.keys().next().value);
  diagPush('Pre-translate: soft failure ' + fails + ' for ' + nextUrl.slice(0, 80) + ' — not retrying for ' + Math.round(backoffMs / 60000) + ' min.');
}
// Settings keys whose change can fix a soft failure (backend, its
// credentials/endpoint, failover, languages). Unrelated saves (popup
// toggles, Pro validation writes) must not clear the backoff, or the
// retry storm the backoff exists to stop comes back through them.
const PRETRANSLATE_BACKOFF_RESET_KEYS = [
  'translationBackend', 'backendFailover', 'geminiApiKey',
  'lmStudioUrl', 'lmStudioKey', 'lmStudioApi', 'lmStudioModelId',
  'localLlmModel', 'sourceLang', 'targetLang', 'minImageSize', 'pretranslateNextPage',
];
function maybeClearPretranslateBackoff(newValue, oldValue) { if (newValue && oldValue && PRETRANSLATE_BACKOFF_RESET_KEYS.some(k => newValue[k] !== oldValue[k])) preSettingsGeneration++;
  const nv = newValue || {};
  const ov = oldValue || {};
  if (PRETRANSLATE_BACKOFF_RESET_KEYS.some(k => nv[k] !== ov[k])) {
    pretranslateSoftFails.clear();
    if (typeof pretranslateDoneUrls !== 'undefined') pretranslateDoneUrls.clear();
  }
  // Progress markers are only proof under the settings that settled
  // them: a backend/language/minimum change (above) or an OCR
  // engine/threshold change can find text where none was found, and
  // can fix a failure — clear them so those pictures run again.
  if (typeof progressMarkers !== 'undefined' &&
      [...PRETRANSLATE_BACKOFF_RESET_KEYS, 'ocrDistilTest', 'detectionThreshold']
        .some(k => nv[k] !== ov[k])) {
    progressMarkers.clearAll();
  }
}

// Learned next-page rules (URL-only learning, part of pre-translate; no
// toggle). nextPageRules: { [shape]: { pattern, count, misses } }, kept in
// chrome.storage.local under NEXT_PAGE_RULES_KEY so it survives restarts.
// lastTabUrl tracks the previous URL per tab for learning observations;
// predictedNext remembers what a learned rule predicted for a tab, so the
// next navigation can score it (opened it = success, jumped forward past
// it = miss, went back = no signal).
const NEXT_PAGE_RULES_KEY = 'ctNextPageRules';
let nextPageRules = null; // null until loaded
let nextPageRulesLoad = null;
let lastTabUrl = new Map();
// 2.4.31: lastTabUrl was in-memory only — a background restart (constant
// on Vivaldi Android) wiped it, so the onActivated D1 fallback ("use the
// last known URL") had no data and the trigger gave up. Persist it under
// LAST_TAB_URL_KEY on every update, restore it at worker startup, and
// seed it from chrome.tabs.query so a tab the worker never saw navigate
// still has a URL to fall back on.
const LAST_TAB_URL_KEY = 'ctLastTabUrl'; // chrome.storage.local: { [tabId]: url }
// 2.4.35 (T1-16): serialize saves through one promise chain. The old
// save built the whole-map record and fired an unawaited set: two saves
// racing (e.g. onUpdated + onRemoved, or a navigation + a restore seed)
// could land out of order, leaving storage holding the OLDER map — a
// stale URL for a live tab. Queued ops run one at a time in call order,
// and each op reads the live map when it runs (not when save was called),
// so a later save always sees the later state and always lands last.
let lastTabUrlSaveQueue = Promise.resolve();
function saveLastTabUrl() {
  lastTabUrlSaveQueue = lastTabUrlSaveQueue.then(async () => {
    try {
      const rec = {};
      for (const [id, url] of lastTabUrl) rec[id] = url;
      await chrome.storage.local.set({ [LAST_TAB_URL_KEY]: rec });
    } catch {}
  }).catch(() => {});
}
// 2.4.35 (T1-16): record a LIVE tab URL — one the page itself just
// reported (content-script AUTO_START sender.tab.url), not a stored
// guess. This is what keeps lastTabUrl fresh across a pushState
// navigation: tabs.onUpdated never fires for same-document navigation,
// but the content script's url-change fire carries the new URL, so the
// map follows the page instead of keeping the previous page's address.
function noteLiveTabUrl(tabId, url) {
  try {
    if (tabId === undefined || tabId === null || typeof url !== 'string' || !url) return;
    if (lastTabUrl.get(tabId) === url) return;
    lastTabUrl.set(tabId, url);
    saveLastTabUrl();
  } catch {}
}
async function restoreLastTabUrl() {
  try {
    const saved = await chrome.storage.local.get(LAST_TAB_URL_KEY);
    const rec = (saved && saved[LAST_TAB_URL_KEY]) || {};
    for (const [id, url] of Object.entries(rec)) {
      const n = Number(id);
      if (Number.isFinite(n) && typeof url === 'string' && url && !lastTabUrl.has(n)) lastTabUrl.set(n, url);
    }
  } catch {}
  // Seed from the live tabs: the current URL wins over a stored one,
  // and a tab the worker never saw navigate still gets an entry.
  // Prune stored entries for tabs that no longer exist (tab ids can
  // be reused, so a stale entry could hand the wrong URL to a new tab).
  try {
    const tabs = await chrome.tabs.query({});
    const live = new Set();
    for (const t of tabs || []) {
      if (t && t.id != null) {
        live.add(t.id);
        if (t.url) lastTabUrl.set(t.id, t.url);
      }
    }
    let pruned = false;
    for (const id of [...lastTabUrl.keys()]) {
      if (!live.has(id)) { lastTabUrl.delete(id); pruned = true; }
    }
    if (pruned) saveLastTabUrl();
  } catch {}
}
// 2.4.32 (T1-1): this call MUST stay after the declarations above.
// It used to sit ~200 lines earlier (with the other restores), before
// `let lastTabUrl` / `const LAST_TAB_URL_KEY` — so the storage read
// evaluated LAST_TAB_URL_KEY while it was still in the temporal dead
// zone, threw a ReferenceError that the try/catch swallowed, and the
// restore never ran at all (only the tabs.query seed half worked).
// A background restart then left the onActivated D1 fallback with no
// data — the exact failure the 2.4.31 persist was supposed to fix.
restoreLastTabUrl();
let predictedNext = new Map();
let lastLinkClick = new Map(); // tabId -> {text, href, at} (last link click, for learning link text)
function ensureNextPageRulesLoaded() {
  if (nextPageRules !== null) return Promise.resolve();
  if (!nextPageRulesLoad) {
    nextPageRulesLoad = chrome.storage.local.get(NEXT_PAGE_RULES_KEY).then(saved => {
      nextPageRules = (saved && saved[NEXT_PAGE_RULES_KEY]) || {};
    }).catch(() => { nextPageRules = {}; });
  }
  return nextPageRulesLoad;
}
let nextPageRulesSaveChain = Promise.resolve();
function saveNextPageRules() {
  // Serialized, snapshot at write time (SW-B M7): overlapping
  // fire-and-forget writes could land out of order and resurrect
  // older rules.
  nextPageRulesSaveChain = nextPageRulesSaveChain.then(async () => {
    try { await chrome.storage.local.set({ [NEXT_PAGE_RULES_KEY]: nextPageRules || {} }); } catch {}
  });
  return nextPageRulesSaveChain;
}
// Score one outcome for a learned rule (ok = the predicted page exists /
// the user opened it). A miss streak of 10 drops the rule (see
// next-page-learn.js); any success resets the streak.
function noteLearnOutcome(key, ok) {
  if (!key) return;
  nextPageRules = noteLearnResult(nextPageRules || {}, key, ok);
  saveNextPageRules();
}
// Learn from one real navigation. Runs on every URL change (changeInfo.url),
// before the auto-translate handler below.
async function observeNextPageChange(tabId, oldUrl, newUrl) {
  try {
    await ensureNextPageRulesLoaded();
    const pred = predictedNext.get(tabId);
    if (pred) {
      predictedNext.delete(tabId);
      if (newUrl === pred.url) {
        noteLearnOutcome(pred.key, true);
      } else if (pred.pattern.kind === 'link-text' || pred.pattern.kind === 'pic-link') {
        // A text or picture prediction has no number to judge direction
        // by: any other page on the same site right after it is a miss.
        try {
          if (new URL(newUrl).origin === new URL(pred.url).origin) noteLearnOutcome(pred.key, false);
        } catch {}
      } else if (urlShape(newUrl) === urlShape(pred.url)) {
        // Same series, different page: a forward jump past the prediction
        // is a miss; going back (or staying) is no signal either way.
        const fromN = patternNumber(pred.pattern, pred.sourceUrl);
        const toN = patternNumber(pred.pattern, newUrl);
        if (fromN !== null && toN !== null && toN > fromN) noteLearnOutcome(pred.key, false);
      }
    }
    const before = JSON.stringify(nextPageRules || {});
    nextPageRules = observeRules(nextPageRules || {}, oldUrl, newUrl);
    if (JSON.stringify(nextPageRules) !== before) saveNextPageRules();
    // Learn the site's "next" wording from the click that caused this
    // navigation (the click must match the new URL and be recent).
    try {
      const click = lastLinkClick.get(tabId);
      lastLinkClick.delete(tabId);
      if (click && click.href === newUrl && Date.now() - click.at <= 2000) {
        const origin = new URL(newUrl).origin;
        const beforeL = JSON.stringify(nextPageRules || {});
        nextPageRules = observeLinkRules(nextPageRules || {}, origin, click.text, oldUrl, newUrl);
        // A picture click (no text needed) teaches the picture-link rule:
        // on this site, the link around the main picture goes next.
        if (click.hasImage) {
          nextPageRules = observePicLinkRules(nextPageRules || {}, origin, oldUrl, newUrl);
        }
        if (JSON.stringify(nextPageRules) !== beforeL) saveNextPageRules();
      }
    } catch {}
  } catch {}
}

// Placeholder-name test, same token rules as content
// isPlaceholderUrl: a shared sprite/blank/pixel placeholder is many
// different pictures, never one picture's identity or fetch target
// when a real lazy URL exists (round-2 slice D).
function isPlaceholderPicUrl(url) {
  const s = String(url || '');
  if (/^data:/i.test(s)) return true;
  const segs = s.split(/[?#]/)[0].split('/').filter(Boolean);
  const file = (segs[segs.length - 1] || '').toLowerCase();
  const tokens = file.replace(/\.[a-z0-9]+$/, '').split(/[-_.]+/).filter(Boolean);
  if (tokens.includes('1x1')) return true;
  for (const seg of segs.slice(0, -1)) {
    if (/^(placeholder|blank|spacer)$/i.test(seg)) return true;
  }
  if (!tokens.length) return false;
  const GENERIC = /^(image|img|photo|pic|picture|thumb|thumbnail|small|medium|large|full|original|gif|png|jpe?g|webp|svg|\d+|\d+x\d+)$/;
  if (['placeholder', 'blank', 'spacer', 'transparent', 'empty', 'sprite'].includes(tokens[0])) {
    return tokens.slice(1).every((t) => GENERIC.test(t));
  }
  if (tokens[0] === 'pixel') return tokens.slice(1).every((t) => /^(\d+|\d+x\d+)$/.test(t));
  return false;
}

// Extract <img> URLs from a page's HTML: data-src / data-original /
// data-lazy-src / data-lazy / data-url, src, plus srcset candidates.
// Relative URLs resolve against the page. SVGs are UI, not content.
// Pure (tested).
function extractNextPageImages(html, baseUrl) {
  const out = [];
  const seen = new Set();
  // Attribute values in HTML are entity-encoded: a signed URL written
  // correctly as ?token=a&amp;exp=123 must be fetched as
  // ?token=a&exp=123. Taken verbatim, the literal &amp; breaks the
  // query and the signed URL rejects — pre-translate silently never
  // worked on sites that emit valid HTML. One decode pass (a regex
  // replace never rescans its own output, so &amp;amp; decodes once).
  const decodeEntities = (s) => String(s || '').replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/gi, (whole, body) => {
    const b = body.toLowerCase();
    if (b === 'amp') return '&';
    if (b === 'lt') return '<';
    if (b === 'gt') return '>';
    if (b === 'quot') return '"';
    if (b === 'apos') return "'";
    const n = b.startsWith('#x') ? parseInt(b.slice(2), 16) : parseInt(b.slice(1), 10);
    return Number.isFinite(n) && n > 0 && n <= 0x10FFFF ? String.fromCodePoint(n) : whole;
  });
  const tagRe = /<img\b[^>]*>/gi;
  let m;
  while ((m = tagRe.exec(html)) !== null) {
    const tag = m[0];
    const attr = (name) => {
      const r = new RegExp('(?:^|\\s)' + name + '\\s*=\\s*("([^"]*)"|\'([^\']*)\'|([^\\s>]+))', 'i');
      const a = r.exec(tag);
      return a ? decodeEntities(a[2] || a[3] || a[4] || '') : '';
    };
    // Real URL first: every lazy attribute the content script
    // reads (data-lazy / data-url included — missing them extracted
    // the shared sprite placeholder src for every picture, and the
    // identity dedupe below collapsed the chapter to that one
    // sprite). A placeholder-valued candidate never beats a real
    // one; srcset counts before a placeholder src.
    const isPh = (typeof isPlaceholderPicUrl === 'function') ? isPlaceholderPicUrl : () => false;
    const lazyCands = ['data-src', 'data-original', 'data-lazy-src', 'data-lazy', 'data-url']
      .map((n) => attr(n)).filter(Boolean);
    let src = lazyCands.find((v) => !isPh(v)) || '';
    if (!src && attr('src') && !isPh(attr('src'))) src = attr('src');
    if (!src) {
      const srcset = attr('data-srcset') || attr('data-lazy-srcset') || attr('srcset'); // round9 D2
      if (srcset) { const cands = srcset.split(',').map(x=>x.trim().split(/\s+/)).filter(x=>x[0] && !isPh(x[0])); cands.sort((a,b)=>((parseFloat((b[1]||'').replace(/[^0-9.]/g,''))||0)-(parseFloat((a[1]||'').replace(/[^0-9.]/g,''))||0))); src = cands.length ? cands[0][0] : ''; }
    }
    if (!src) {
      // Placeholder only: keep it only when the declared size says
      // it is plainly the real picture (a big sprite sheet), like
      // content storeOriginal's natural-size exception. A small /
      // undeclared shared placeholder is not a picture to fetch.
      const cand = lazyCands[0] || attr('src');
      const declared = Math.max(parseInt(attr('width'), 10) || 0, parseInt(attr('height'), 10) || 0);
      if (cand && declared >= 500) src = cand;
    }
    if (!src || /^data:/i.test(src)) continue;
    let abs;
    try { abs = new URL(src, baseUrl).href; } catch { continue; }
    if (/\.svg(\?|#|$)/i.test(abs)) continue;
    const seenKey = (typeof picIdentityKey==='function') ? picIdentityKey(abs) : abs;
    if (seen.has(seenKey)) continue;
    seen.add(seenKey);
    out.push({ url: abs, w: parseInt(attr('width'), 10) || 0, h: parseInt(attr('height'), 10) || 0 });
  }
  return out;
}

// Same page: anchor fragments ignored, route fragments kept.
// Hash-routed readers put the chapter in the fragment (#/chapter/5):
// stripping it made pre-translate join/discovery treat chapter 6 as
// the chapter-5 page (join waited on the wrong job, discovery skipped
// the real next page as already running). Route test mirrors
// routeHashOf/navIdentityOf below.
// Signed-URL params (X-Amz-*/X-Goog-* and friends) rotate per visit
// and are dropped, so the same signed picture keeps one identity
// (and one quota count) across re-signing instead of reading as a
// new picture / refusing render.
function picIdentityKey(url) {
  const raw = String(url || '');
  if (!raw) return '';
  try {
    // Relative lazy URL: parse against a dummy origin so the same
    // stable-query rules apply as content imageIdentity (which
    // resolves against the page). The old fallback stripped the
    // whole query, merging ?token=page1 / ?token=page2 showings
    // the content identity keeps distinct. Identity is then
    // path+stable query (no origin to name).
    let u = null;
    let relative = false;
    try { u = new URL(raw); } catch { u = new URL(raw, 'https://relative.invalid'); relative = true; }
    const host = u.hostname.toLowerCase();
    const fid = /(?:^|\.)google(?:usercontent)?\.com$/i.test(host) && /\/(?:d|drive-usercontent)\/([A-Za-z0-9_-]{10,})/.exec(u.pathname);
    if (fid) return 'drive:' + fid[1];
    let path = u.pathname;
    if (/^i\d+\.nhentai\.net$/i.test(host)) return 'nhentai-cdn:' + path;
    // Example@Home (hath.network): random per-visit host + port and an
    // expiring keystamp path segment — identity is the remaining
    // path (file hash + filename), like the nhentai CDN rotation.
    const isHath = /(?:^|\.)hath\.network$/i.test(host);
    if (isHath) path = '/' + path.split('/').map(seg => seg.split(';').filter(part => !/^keystamp=/i.test(part)).join(';')).filter(Boolean).join('/'); // segment may be file;keystamp=...
    let origin = u.origin;
    if (/(?:^|\.)google(?:usercontent)?\.com$/i.test(host)) {
      // googleusercontent size suffix (=w800-h600...) is a variant,
      // not identity — content identity strips it; SW/pro must too.
      path = path.replace(/=[^/]*$/, '');
      origin = origin.replace('lh3.google.com', 'lh3.googleusercontent.com');
    }
    // 'token' is NOT volatile by itself: a generic ?token=page1 /
    // ?token=page2 distinguishes pictures. It is stripped only in
    // a proven signed context (below), like 'auth'.
    const vol = new Set(['w','h','width','height','size','quality','expires','signature','sig','policy','key-pair-id','auditcontext','utm_source','utm_medium','utm_campaign','awsaccesskeyid','googleaccessid','hdnea','hdntl','hdnts','__gda__','__token__','imwidth','imheight','imdensity','imformat','impolicy','ixlib','keystamp']);
    // Azure SAS and imgix params are stripped only in their proven
    // context — bare st/se/sp/s/fit can be meaningful elsewhere.
    // Akamai token names (hdnea/hdntl/__gda__/imwidth) are
    // distinctive anywhere. Same sets as branch/pro/content.
    const azureQ = new Set(['sv','ss','srt','sp','se','st','spr','sr','si','sip','ses','sdd','skoid','sktid','skt','ske','sks','skv']);
    // Imgix delivery params only (size/format/adjustment/signature).
    // Content-defining params stay in identity: crop / fp-* pick
    // the region, blend / txt / mask overlay other content,
    // rot / flip / orient change orientation, trim changes the
    // frame — stripping them merged distinct showings into one
    // settled identity (false done / tail re-pick).
    const imgixQ = new Set(['fit','auto','fm','format','dpr','ar','q','sat','bri','con','exp','gam','sharp','blur','px','palette','colors','cs','chromasub','dl','dpi','fill','fill-color','invert','nr','nrs','bg','s','usm','usmrad','vib','high','shad','lossless','min-w','min-h','max-w','max-h']);
    const isSas = /(^|\.)(blob\.core\.windows\.net|azureedge\.net|azurefd\.net)$/.test(host) ||
      (u.searchParams.has('sig') && u.searchParams.has('sv'));
    const isImgix = host.endsWith('.imgix.net') || u.searchParams.has('ixlib');
    const signed = isSas || isImgix || [...u.searchParams.keys()].some(k => { const lk = k.toLowerCase(); return ['expires','signature','sig','policy','key-pair-id','hdnea','hdntl','hdnts','__token__','__gda__','awsaccesskeyid','googleaccessid'].includes(lk) || lk.startsWith('x-amz-') || lk.startsWith('x-goog-'); });
    const q = [...u.searchParams].filter(([k]) => {
      const lk = k.toLowerCase();
      if (((lk === 'auth' || lk === 'token') && signed) || vol.has(lk) || lk.startsWith('utm_') || lk.startsWith('x-amz-') || lk.startsWith('x-goog-')) return false;
      if (isSas && azureQ.has(lk)) return false;
      if (isImgix && imgixQ.has(lk)) return false;
      return true;
    }).sort();
    const query = q.length ? '?' + new URLSearchParams(q).toString() : '';
    if (isHath) return 'hath:' + path + query;
    return relative ? path + query : origin + path + query;
  } catch { return raw.split('#')[0]; }
}
function samePageUrl(a, b) {
  const identity = (href) => {
    const s = String(href || '');
    const i = s.indexOf('#');
    if (i < 0) return s;
    const h = s.slice(i + 1);
    const route = h && (h.includes('/') || /^\d+$/.test(h) ||
      /^[a-z_-]+=\d+/i.test(h) ||
      /^(page|chapter|ch|episode|ep|p)[-_/=]?\d+/i.test(h));
    return s.slice(0, i) + (route ? '#' + h : '');
  };
  try {
    // Normalize through URL so default ports / encoding compare equal.
    return identity(new URL(a).href) === identity(new URL(b).href);
  } catch { return identity(a) === identity(b); }
}

function preJobCancelled(job) {
  if (!job) return true;
  const r = runs.get(job.runId);
  return !r || !!r.cancelled;
}
let preJobGeneration = 0;
function queuePreRestart(job, restart, opts = {}) {
  if (!job) return job;
  const gen = preJobGeneration;
  job.restart = restart; job.restartOpts = opts;
  if (job.restartQueued) return job;
  job.restartQueued = true;
  Promise.resolve(job.done).catch(() => {}).finally(async () => {
    if (pretranslateJob) return;
    // A queued restart is a NEW pre start, not a continuation: it must
    // revalidate everything a fresh start does — fresh settings (the
    // closure's snapshot may be stale: language/backend/master/pre),
    // the quota gate, the source tab still on the source page, and
    // for Drive a still-open preview of the source picture. Skipping
    // these burned quota for a page/preview the user had left, past
    // the free limit, with stale settings.
    const o = job.restartOpts || {};
    const fresh = await getSettings().catch(() => null);
    if (!fresh || fresh.extensionEnabled === false || fresh.pretranslateNextPage === false) return;
    // Host removal / Allow-all OFF since the job queued: a restart
    // is a new pre start and must not run for a disallowed site.
    const restartGateUrl = (o.sourceUrl || job.sourceUrl) ||
      ((o.drive != null ? o.drive : job.drive) ? 'https://drive.google.com/' : job.url);
    if (!siteAllowedForUrl(fresh, restartGateUrl)) { diagPush('Pre-translate restart skipped — source site not allowed.'); return; }
    const gate = await canAutoOrPre(fresh).catch(() => null);
    if (!gate || !gate.ok) { diagPush('Pre-translate restart skipped — free limit reached.'); return; }
    const sourceTabId = o.sourceTabId != null ? o.sourceTabId : job.sourceTabId;
    const sourceUrl = o.sourceUrl || job.sourceUrl || '';
    const tab = await chrome.tabs.get(sourceTabId).catch(() => null);
    if (!tab) { diagPush('Pre-translate restart skipped — source tab gone.'); return; }
    if (o.drive != null ? o.drive : job.drive) {
      if (!/drive\.google\.com/.test(tab.url || '')) return;
      // A just-finished manual picture is the proven source (grid
      // manual has no open preview); otherwise the source picture
      // must be known and its preview live — an unknown source must
      // never guess a successor from stale/grid selection.
      if (!o.manualPicId) {
        const srcId = drivePicId(drivePicFromClaimUrl(sourceUrl));
        if (!srcId || !(await drivePreviewLive(sourceTabId, srcId))) { diagPush('Pre-translate restart skipped — Drive preview not open.'); return; }
      }
    } else if (sourceUrl && navIdentityOf(tab.url || '') !== navIdentityOf(sourceUrl)) {
      diagPush('Pre-translate restart skipped — source page changed.'); return;
    }
    if (!pretranslateJob && gen === preJobGeneration && job.restart) { const r=job.restart; job.restart=null; try { r(fresh); } catch {} }
  });
  return job;
}

// Exactly one qualifying picture -> translate it; zero or more than one
// -> do nothing. Pure (tested).
function pickSingleQualifying(withSize, minSize) {
  const qualifying = withSize.filter(x => Math.max(x.w || 0, x.h || 0) >= minSize);
  return qualifying.length === 1 ? qualifying[0] : null;
}

// Resolve candidate sizes for runPretranslate (re-audit M3).
// probe(url) downloads one picture and returns {rgba,w,h}.
// - A declared-size qualifier is NOT probed: probing it made a
//   probe 403/timeout skip a picture that pretranslateImage would
//   have captured via its background-tab fallback, and downloaded
//   every candidate on the normal single-picture page. Its actual
//   dims are still verified in pretranslateImage after capture.
//   Accepted cost: a display-inflated declared size (800px display,
//   300px file) counts as the qualifier and is then rejected there
//   with no second candidate tried.
// - Unknown / partly-declared sizes are probed (cap 8 attempts)
//   to verify them; both dims declared below the minimum is not
//   probed (a small display of a big file is the one miss kept:
//   probing every thumbnail on icon-heavy pages is the unbounded
//   cost the cap exists to avoid).
// - A probe failure skips that candidate: it had no qualifying
//   declared size to fall back to, and size is never guessed. A
//   declared qualifier never reaches the probe, so a probe
//   403/timeout can no longer skip it.
// - Only the FIRST qualifying probe's pixels are retained (the
//   likely target, reused by pretranslateImage); every other
//   probe's RGBA is dropped as soon as its size is known, instead
//   of holding up to 8 capped RGBA buffers until selection.
async function resolvePretranslateSizes(candidates, minSize, probe) {
  const withSize = [];
  let downloads = 0;
  const ordered = [...candidates].sort((a, b) => Math.max(b.w || 0, b.h || 0) - Math.max(a.w || 0, a.h || 0));
  const qualifies = (x) => Math.max(x.w || 0, x.h || 0) >= minSize;
  for (const c of ordered) {
    let w = c.w || 0, h = c.h || 0;
    let probed = null;
    const declaredQualifies = Math.max(w, h) >= minSize;
    const declaredBelowMin = w > 0 && h > 0 && Math.max(w, h) < minSize;
    if (!declaredQualifies && !declaredBelowMin && downloads < 8) {
      // 2.4.22 (SW-A-4): count every probe attempt, not just
      // successes — failed probes used to loop unbounded (one
      // ~11s probe per sizeless picture on a blocking host).
      downloads++;
      try {
        const px = await probe(c.url);
        w = px.w; h = px.h; probed = px;
      } catch (e) {
        if (e && e.cancelled) throw e;
        // A redirecting picture (Chrome opaque redirect) is not a
        // failed candidate: its size is unknown, not small. Keep it
        // as a possible qualifier — dropping it made every
        // redirecting CDN picture invisible to pre-translate. If it
        // ends up the only possible picture, capture (guarded tab
        // fallback included) verifies its real size.
        if (e && e.redirectUnverifiable) {
          diagPush('Pre-translate: size check hit a redirect, keeping candidate ' + c.url.slice(0, 80));
          withSize.push({ url: c.url, w, h, probed: null, unverifiable: true });
          continue;
        }
        withSize.dropped = (withSize.dropped || 0) + 1;
        diagPush('Pre-translate: size check failed, skipping ' + c.url.slice(0, 80) + ': ' + String((e && e.message) || e).slice(0, 80));
        continue;
      }
    }
    // Retain pixels only for the first qualifier; a non-qualifier
    // or a second qualifier (which ends the search with no target)
    // releases its RGBA here, not at selection time.
    if (probed && !(qualifies({ w, h }) && !withSize.some(qualifies))) probed = null;
    withSize.push({ url: c.url, w, h, probed });
    if (withSize.filter(qualifies).length >= 2) break;
  }
  return withSize;
}

function cancelPretranslate() {
  const job = pretranslateJob;
  if (!job) return;
  const r = runs.get(job.runId);
  if (r && !r.cancelled) {
    try { abortRunResources(job.runId, r); } catch { /* already gone */ }
  }
  // The job's own finally clears the slot when it settles; a new job
  // replaces the slot first, so this never clears a newer job.
}

// Site-allowed check for a page URL under a settings snapshot
// (host removal / Allow-all OFF gates). Drive claim URLs carry
// drive.google.com as host, so Drive follows the same rule.
function siteAllowedForUrl(settings, url) {
  try {
    const host = hostOf(url || '');
    return !!host && !!(settings && (settings.allowAllSites || isSiteAllowed(host, settings.siteWhitelist || [])));
  } catch { return false; }
}
// A foreground run for the pre job's own picture is joining that
// job (or about to join it): it waits on job.done, then does the
// work itself. When the user leaves that picture — preview closed
// (proven) or a proven switch away — cancelling only the pre woke
// the joining run, which claim-fetched the closed picture, painted
// the grid thumbnail and counted quota. Cancel the joining run
// first, so its join wait aborts before the pre settles. Only the
// job's picture on the job's source tab; a run for any other
// picture/page is untouched.
function cancelJoiningDriveRun(tabId, job) {
  try {
    if (!job || typeof runs === 'undefined') return;
    const jobPicId = (typeof drivePicId === 'function') ? drivePicId(job.url || '') : '';
    if (!jobPicId) return;
    const isJoining = (r) => !!(r && r.tabId === tabId && !r.drivePre && !r.cancelled &&
      ((r.picId && r.picId === jobPicId) ||
       (typeof drivePicId === 'function' && typeof drivePicFromClaimUrl === 'function' &&
        drivePicId(drivePicFromClaimUrl(r.pageUrl || '')) === jobPicId)));
    let found = false;
    for (const r of runs.values()) if (isJoining(r)) { found = true; break; }
    if (!found) return;
    diagPush('Drive preview closed / switched away — cancelling the run joining the pre-translate of that picture.');
    if (typeof cancelRunsWhere === 'function') cancelRunsWhere(isJoining, { quietPill: true }).catch(() => {});
    else if (typeof abortRunResources === 'function') {
      for (const [id, r] of runs) if (isJoining(r)) abortRunResources(id, r, { quietPill: true });
    }
  } catch {}
}
// General-page twin of cancelJoiningDriveRun: a foreground run for
// the pre job's queued page is joining that job (waiting on
// job.done). A proven switch away that cancels only the pre woke
// the joining run, which redid and painted the page just left.
// Cancel it first. Only the queued page (or its aliases) on the
// job's source tab; source-page and other-tab runs are untouched.
// Manual joining runs carry no pageUrl, so tabUrl (stamped at run
// start) names their page too.
function cancelJoiningGeneralRun(tabId, job) {
  try {
    if (!job || job.drive || typeof runs === 'undefined') return;
    const targets = [job.url, ...(Array.isArray(job.aliases) ? job.aliases : [])].filter(Boolean);
    if (!targets.length) return;
    const same = (a, b) => (typeof samePageUrl === 'function')
      ? samePageUrl(a, b)
      : ((typeof navIdentityOf === 'function') ? navIdentityOf(a || '') === navIdentityOf(b || '') : a === b);
    const isJoining = (r) => {
      if (!r || r.tabId !== tabId || r.drivePre || r.cancelled) return false;
      const page = r.pageUrl || r.tabUrl || '';
      return !!page && targets.some((u) => same(page, u));
    };
    let found = false;
    for (const r of runs.values()) if (isJoining(r)) { found = true; break; }
    if (!found) return;
    diagPush('Switched away — cancelling the run joining the pre-translate of that page.');
    if (typeof cancelRunsWhere === 'function') cancelRunsWhere(isJoining, { quietPill: true }).catch(() => {});
    else if (typeof abortRunResources === 'function') {
      for (const [id, r] of runs) if (isJoining(r)) abortRunResources(id, r, { quietPill: true });
    }
  } catch {}
}
// Non-queued switch cancels pre even when the auto gate skips
// (auto off / host / inactive return before runPipeline's
// join-or-cancel, so the job kept going and counted quota for a
// page/picture the user had left). Only the job's own source tab,
// and only when the claim is neither the queued target nor the
// source page/picture (Drive: proven switch only, see below).
function cancelPreOnSwitch(tabId, claimUrl, source) {
  try {
    const job = (typeof pretranslateJob !== 'undefined') ? pretranslateJob : null;
    if (!job || job.sourceTabId !== tabId || preJobCancelled(job)) return;
    if (job.drive) {
      // Drive pre (tabId null in runs) survived a proven switch away
      // whenever the auto gate skipped (host/off/disabled/inactive):
      // it finished and counted quota for a picture already left.
      // Cancel only on proof: a different Drive picture, a non-Drive
      // claim on the source tab, or a Drive-folder claim from a
      // proven-flip source (content:/page-nav). A worker
      // tab-activated folder claim is ambiguous — the preview may
      // still be open — and never cancels. The queued target, the
      // source picture, and an already-done target keep the job.
      const claim = String(claimUrl || '');
      if (!claim) return;
      const claimPicId = drivePicId(drivePicFromClaimUrl(claim));
      const jobPicId = drivePicId(job.url);
      // Already-done target keeps the job for every claim type —
      // a non-Drive done page included (only Drive-pic claims
      // checked this before, so flipping to a done page cancelled
      // the pre the model says to keep). But a proven claim that
      // is NOT the queued picture (source / done picture / done
      // page) means the user left the queued picture: the run
      // joining its pre must stop, or it waits, paints the left
      // picture and blocks the current page. Cancel joining only,
      // keep the pre. A folder claim proves nothing (preview may
      // still be open on the queued picture) — joining kept.
      if (typeof preTargetDone === 'function' && preTargetDone(claim)) {
        const folderClaim = !claimPicId && /drive\.google\.com/.test(claim);
        if (!folderClaim && claimPicId !== jobPicId) cancelJoiningDriveRun(tabId, job);
        return;
      }
      if (claimPicId) {
        const sourcePicId = drivePicId(drivePicFromClaimUrl(job.sourceUrl || ''));
        if (claimPicId === jobPicId) return; // queued picture itself: joining is current
        if (claimPicId === sourcePicId) { cancelJoiningDriveRun(tabId, job); return; }
      } else if (/drive\.google\.com/.test(claim)) {
        // Folder claim: NOT proof of a switch by itself. The
        // folder document's content script fires content:poll /
        // visibilitychange folder claims while the preview is
        // still open over it (tab switch back, poll tick), and
        // cancelling on those killed the pre for the next
        // picture while the user was still reading the source.
        // Cancel only on proof the preview is closed: the top
        // frame answers ct/drive-current-picture with no open
        // viewer. No answer (dead script, timeout) is ambiguous
        // and keeps the job — never cancel on ambiguity. A
        // worker folder claim (stale tab URL) still never
        // cancels, proof or not.
        if (!/^(content:|page-nav)/.test(String(source || ''))) return;
        const jobAtClaim = job;
        (async () => {
          let r = null;
          try { r = await withTimeout(chrome.tabs.sendMessage(tabId, { type: 'ct/drive-current-picture' }, { frameId: 0 }), MSG_TIMEOUT_MS, 'drive current'); } catch { r = null; }
          if (!r || r.ok !== true) return; // ambiguous: keep
          if (r.viewer && (r.open ?? r.visible)) return; // preview still open: keep
          if (pretranslateJob !== jobAtClaim || preJobCancelled(jobAtClaim)) return;
          diagPush('Pre-translate cancelled — Drive preview closed.');
          cancelJoiningDriveRun(tabId, jobAtClaim);
          cancelPretranslate();
        })().catch(() => {});
        return;
      }
      diagPush('Pre-translate cancelled — switched away from the Drive picture.');
      cancelJoiningDriveRun(tabId, job);
      cancelPretranslate();
      return;
    }
    const idOf = (u) => (typeof navIdentityOf === 'function') ? navIdentityOf(u || '') : String(u || '');
    const claim = idOf(claimUrl);
    if (!claim || claim === idOf(job.url)) return;
    if (Array.isArray(job.aliases) && job.aliases.some(a => idOf(a) === claim)) return;
    // Switch back to the source page, or to an already-done page:
    // the pre stays (serving the claim needs no new work), but a
    // proven claim that is not the queued page means the user
    // left it — cancel the joining run only, or it waits on the
    // pre, paints the left page and blocks the current one.
    if (claim === idOf(job.sourceUrl)) {
      if (typeof cancelJoiningGeneralRun === 'function') cancelJoiningGeneralRun(tabId, job);
      return;
    }
    if (typeof preTargetDone === 'function' && preTargetDone(claimUrl)) {
      if (typeof cancelJoiningGeneralRun === 'function') cancelJoiningGeneralRun(tabId, job);
      return;
    }
    diagPush('Pre-translate cancelled — switched to a different page.');
    if (typeof cancelJoiningGeneralRun === 'function') cancelJoiningGeneralRun(tabId, job);
    cancelPretranslate();
  } catch {}
}

// Persisted pre-translate job (2.3.19): the job lived only in memory, so
// a background restart killed it silently with no retry. The pending
// record is one slot in storage (a job is a singleton): the next page
// URL, the source tab + URL, the learned rule key, and how many times it
// has already been resumed. The page cache is the progress record —
// pictures already translated are cache hits, so a resumed job only
// does the rest.
const PRETRANSLATE_PENDING_KEY = 'ct-pretranslate-pending';
const MAX_PRETRANSLATE_RESUMES = 2; // same bound as orphan auto-resume
let pretranslateRecordChain = Promise.resolve();
function persistPretranslateJob(rec) {
  // Persist and clear share one chain (SW-B M7): a clear queued
  // behind a persist must not delete the newer job's record, and a
  // persist must not resurrect a cleared one.
  pretranslateRecordChain = pretranslateRecordChain.then(async () => {
    try { await chrome.storage.local.set({ [PRETRANSLATE_PENDING_KEY]: rec }); } catch {}
  });
  return pretranslateRecordChain;
}
function clearPretranslateJob(nextUrl) {
  pretranslateRecordChain = pretranslateRecordChain.then(async () => {
    try {
      const rec = (await chrome.storage.local.get(PRETRANSLATE_PENDING_KEY))[PRETRANSLATE_PENDING_KEY];
      if (rec && (!nextUrl || rec.nextUrl === nextUrl)) await chrome.storage.local.remove(PRETRANSLATE_PENDING_KEY);
    } catch {}
  });
  return pretranslateRecordChain;
}
// Pure decision for recoverPretranslateJob (tested): 'resume' when the job
// is still wanted and the source tab is still on the source page; 'drop'
// otherwise, with the reason in the second element.
function pretranslateResumeDecision(rec, tab, settingsOn) {
  if (!rec || !rec.nextUrl) return ['drop', 'no pending job'];
  if (!settingsOn) return ['drop', 'pre-translate off'];
  if ((rec.attempts || 0) >= MAX_PRETRANSLATE_RESUMES) return ['drop', 'attempts ' + (rec.attempts || 0) + ' of ' + MAX_PRETRANSLATE_RESUMES];
  if (!tab || navIdentityOf(tab.url) !== navIdentityOf(rec.sourceUrl)) return ['drop', 'source tab gone or page changed'];
  return ['resume', ''];
}
// Start one pre-translate job for a known next page: fresh runId, runs
// entry (tabId null, like before), keep-alive, and the done promise that
// clears the pending record when it settles. Both the fresh trigger
// (pretranslateNextPage) and the restart resume (recoverPretranslateJob)
// start jobs here, so there is one copy of the lifecycle.
// Max-1 pre-translate: a superseding job occupies the slot at once
// (join/dedupe see the new target), but its WORK waits for the
// cancelled old job to fully settle. Starting work immediately ran
// two jobs concurrently while the old one unwound (ML + quota races).
async function awaitOldPreJob(oldJob, runId) {
  if (!oldJob || !oldJob.done) return;
  let settled = false;
  Promise.resolve(oldJob.done).then(() => { settled = true; }, () => { settled = true; });
  while (!settled) {
    checkCancelled(runId);
    touchRun(runId);
    await Promise.race([
      Promise.resolve(oldJob.done).catch(() => {}),
      new Promise(res => setTimeout(res, 30000)),
    ]);
  }
  checkCancelled(runId);
}
function startPretranslateJob(nextUrl, sourceTabId, sourceUrl, settings, learnedKey, attempts = 0, startedAt = Date.now()) {
  if (pretranslateJob && !pretranslateJob.drive && samePageUrl(pretranslateJob.url, nextUrl)) {
    if (!preJobCancelled(pretranslateJob)) return pretranslateJob;
    return queuePreRestart(pretranslateJob, (fresh) => startPretranslateJob(nextUrl, sourceTabId, sourceUrl, fresh || settings, learnedKey, attempts, startedAt), { sourceTabId, sourceUrl, drive: false });
  }
  // Discovery target already done: never supersede a running job
  // for a cache hit.
  if (pretranslateJob && !preJobCancelled(pretranslateJob) && preTargetDone(nextUrl)) return pretranslateJob;
  const oldJob = pretranslateJob;
  cancelPretranslate(); // global max 1: starting supersedes any existing job
  const runId = 'pre-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  const job = { url: nextUrl, runId, done: null, learnedKey: learnedKey || null, sourceUrl: sourceUrl || '', sourceTabId, settingsGen: preSettingsGeneration };
  pretranslateJob = job; preJobGeneration++;
  const abortController = new AbortController();
  runs.set(runId, { cancelled: false, tabId: null, sourceTabId, stage: 'pretranslate', abortController, startedAt: Date.now(), lastProgressAt: Date.now(), seq: ++runSeq });
  keepAliveStart(runId);
  persistPretranslateJob({ nextUrl, sourceUrl, sourceTabId, learnedKey: job.learnedKey, startedAt, attempts });
  job.done = (async () => {
    try {
      await awaitOldPreJob(oldJob, runId);
      // Only a real success (translated and cached, or already cached)
      // marks the page done. Soft failures resolve too — no picture,
      // not exactly one, download failed, blank, no text, extension
      // off — and marking those done blocked every retry for the rest
      // of the worker's lifetime, so one transient 403 permanently
      // killed pre-translate for that page.
      const doneOk = await runPretranslate(job, sourceTabId, settings);
      if (doneOk === 'off') { /* pre turned off: no done, no backoff */ }
      else if (doneOk && !runs.get(runId)?.cancelled && job.settingsGen === preSettingsGeneration) {
        notePretranslateDone(nextUrl);
        pretranslateSoftFails.delete(nextUrl); // success resets the backoff
      } else if (runs.get(runId)?.cancelled) {
        diagPush('Pre-translate cancelled for ' + nextUrl);
      } else if (job.settingsGen !== preSettingsGeneration) {
        diagPush('Pre-translate: settings changed during job — not marking done/backoff.');
      } else {
        // Soft failure (403/no picture/all-empty/...): back off instead
        // of re-fetching + re-translating on every later trigger.
        notePretranslateSoftFail(nextUrl);
      }
    } catch (e) {
      if (e && e.cancelled) diagPush('Pre-translate cancelled for ' + nextUrl);
      else {
        diagPush('Pre-translate skipped ' + nextUrl + ': ' + String((e && e.message) || e).slice(0, 120));
        // A thrown failure (next-page 403/404/429, fetch error) is the
        // same retry-storm shape as a soft false — same backoff. A
        // cancel is not a failure: the user navigated, retry stays free.
        if (job.settingsGen === preSettingsGeneration) notePretranslateSoftFail(nextUrl);
      }
    } finally {
      runs.delete(runId);
      emitDebugDeadRuns.delete(runId);
      keepAliveStop(runId);
      if (pretranslateJob === job) pretranslateJob = null;
      clearPretranslateJob(nextUrl);
    }
  })();
  return job;
}


// Drive pre uses the SAME singleton queue as general pre (max 1 total):
// one pretranslateJob slot, done set, soft-fail backoff, persisted resume.
// Identity is the picture (Google file id), not the folder page URL.
function drivePicId(url) {
  // Google hosts only: a non-Drive /d/<id>/ path must not share the
  // Drive quota/identity key (other identity copies already require
  // a google/googleusercontent host).
  try {
    const u = new URL(String(url || ''));
    if (!/(?:^|\.)google(?:usercontent)?\.com$/i.test(u.hostname)) return '';
    const m = /\/(?:d|drive-usercontent)\/([A-Za-z0-9_-]{10,})/.exec(decodeURIComponent(u.pathname));
    return m ? m[1] : '';
  } catch { return ''; }
}
function drivePicFromClaimUrl(url) {
  const m = /#pic=([^&]+)/.exec(String(url || ''));
  if (!m) return '';
  try { return decodeURIComponent(m[1]); } catch { return m[1]; }
}
function sameDrivePic(a, b) {
  if (!a || !b) return false;
  const ia = drivePicId(a), ib = drivePicId(b);
  if (ia && ib) return ia === ib;
  try {
    const ua = new URL(a), ub = new URL(b);
    const google = (h) => /(?:^|\.)google(?:usercontent)?\.com$/i.test(h);
    return ua.pathname === ub.pathname && (ua.hostname === ub.hostname || (google(ua.hostname) && google(ub.hostname)));
  } catch { return a === b; }
}
function driveViewerFrameFor(tabId, expected) {
  let rec = null;
  try { rec = (typeof driveViewerFrames !== 'undefined') ? driveViewerFrames.get(tabId) : null; } catch { return null; }
  if (rec == null) return null;
  const frameId = (typeof rec === 'number') ? rec : rec.frameId;
  const recPicId = (typeof rec === 'object' && rec) ? (rec.picId || '') : '';
  const expId = drivePicId(expected || '') || (/^[A-Za-z0-9_-]{10,}$/.test(String(expected || '')) ? String(expected) : '');
  if (expId && recPicId && expId !== recPicId) return null;
  return frameId != null ? frameId : null;
}
// Proven-open viewer frame for one picture (branch parity, on main
// primitives): the recorded frame counts only while the preview is
// live on THIS picture; re-read the record after the live check so a
// flip during it cannot hand back the old frame.
async function resolveDriveViewerFrame(tabId, wantPicId) {
  if (!wantPicId || driveViewerFrameFor(tabId, wantPicId) == null) return null;
  const live = await drivePreviewLive(tabId, wantPicId).catch(() => '');
  if (!live) return null;
  return driveViewerFrameFor(tabId, wantPicId);
}
function forgetDriveViewer(tabId, frameId) {
  try {
    const rec = driveViewerFrames.get(tabId);
    const cur = (typeof rec === 'number') ? rec : (rec && rec.frameId);
    if (frameId == null || cur === frameId) driveViewerFrames.delete(tabId);
  } catch {}
}
// Round16 A (branch parity): broadcast discovery for a
// viewer frame that never registered — a small token
// preview is below the claim floor, so no claim ever named
// its frame, and a manual Translate threw not-ready over
// the open preview. Only the viewer iframe answers
// ct/drive-viewer-live; it re-registers via
// ct/drive-viewer-here (sender.frameId). A proven-closed
// or different-picture viewer is never targeted.
async function discoverDriveViewerFrame(tabId, expected) {
  let r = null;
  try {
    r = await withTimeout(chrome.tabs.sendMessage(tabId,
      { type: 'ct/drive-viewer-live' }), MSG_TIMEOUT_MS, 'drive viewer live');
  } catch { return null; }
  if (!r || r.ok !== true || r.open === false) return null;
  const expId = drivePicId(expected || '') ||
    (/^[A-Za-z0-9_-]{10,}$/.test(String(expected || '')) ? String(expected) : '');
  if (expId && r.picId && r.picId !== expId) return null;
  // The here registration races this reply on another
  // channel; wait briefly for the frame record to land.
  for (let i = 0; i < 10; i++) {
    const frame = driveViewerFrameFor(tabId, expected);
    if (frame != null) return frame;
    await new Promise(res => setTimeout(res, 50));
  }
  return driveViewerFrameFor(tabId, expected);
}
// Preview-live proof: ask the viewer frame itself (or the top frame
// about its viewer iframe), targeted by frameId — never stale
// lastDriveFileId alone. A closed preview left that id behind, so a
// pending drain started auto on the grid, failed, and its catch
// pre-translated the next picture: quota burn for a closed preview.
// Returns the live picture id ('open' when identity is unknown), or
// '' when no open preview is proven.
async function drivePreviewLive(tabId, picId) {
  const want = picId || ((typeof lastDriveFileId !== 'undefined') ? lastDriveFileId.get(tabId) : '') || '';
  const lastId = (typeof lastDriveFileId !== 'undefined') ? (lastDriveFileId.get(tabId) || '') : '';
  // A newer claim already named a different picture: the preview
  // flipped, so an open token viewer cannot prove the old source.
  if (want && lastId && lastId !== want) return '';
  const ask = async (frameId) => {
    try { return await withTimeout(chrome.tabs.sendMessage(tabId, { type: 'ct/drive-current-picture' }, { frameId }), MSG_TIMEOUT_MS, 'drive current'); }
    catch { return null; }
  };
  const rec0 = (typeof driveViewerFrames !== 'undefined') ? driveViewerFrames.get(tabId) : null;
  const recPicId = (rec0 && typeof rec0 === 'object') ? (rec0.picId || '') : '';
  const claimConflict = !!(want && recPicId && recPicId !== want);
  const probe = async () => {
    const frame = driveViewerFrameFor(tabId, want);
    let r = frame != null ? await ask(frame) : null;
    let provenClosed = false;
    let provenDifferent = false;
    const viewerOpen = !!(r && r.viewer && (r.open ?? r.visible));
    const viewerId = (r && r.id) || '';
    // Ask the top frame when the viewer cannot name the picture
    // (token viewer URL: auto proved the file id from its claim and
    // fetched by that id, but the viewer/top iframe URL carries no
    // id to echo back), when it does not answer, or when it names a
    // different picture (it may be a stale frame; the top iframe is
    // the current preview). Top layout also proves a retained
    // viewer document is really closed, not merely token-named.
    if (!viewerOpen || !viewerId || (want && viewerId !== want)) {
      const top = await ask(0);
      if (top && top.viewer && (top.open ?? top.visible)) {
        if (want && top.id && top.id !== want) provenDifferent = true;
        else r = top;
      } else if (top && top.viewer === false) {
        provenClosed = true;
      } else if (top && top.viewer && !(top.open ?? top.visible)) {
        provenClosed = true;
      } else if (viewerOpen && want && viewerId && viewerId !== want) {
        provenDifferent = true;
      }
    }
    return { r, provenClosed, provenDifferent };
  };
  let { r, provenClosed, provenDifferent } = await probe();
  const liveOpen = !!(r && r.viewer && (r.open ?? r.visible));
  if (!liveOpen && !provenClosed && !provenDifferent &&
      typeof ensureContent === 'function') {
    // Stale/absent content registration (the Settings-tab switch
    // used to be what injected it): inject once, then re-probe the
    // same preview instead of skipping pre-translate.
    const injected = await ensureContent(tabId, { log: false }).catch(() => false);
    if (injected) ({ r, provenClosed, provenDifferent } = await probe());
  }
  if (provenClosed || provenDifferent) return '';
  if (!r || !r.viewer || !(r.open ?? r.visible)) return '';
  if (want && r.id && r.id !== want) return '';
  // A registered viewer claim for a different picture vetoes token
  // acceptance (known-id proof above still wins over a stale frame).
  if (want && !r.id && claimConflict) return '';
  // Token preview proven open with no conflicting id anywhere:
  // identity comes from the claim that just ran auto (lastDriveFileId
  // / registered viewer frame / source claim), exactly the state
  // auto used for its file-id fallback. Returning want lets pre
  // queue the next picture cache-only from that same state.
  return r.id || want || 'open';
}
let driveSwitchPending = new Map(); // tabId -> {source, claimUrl, picId, at}
let preSettingsGeneration = 0;
let manualStartGeneration = 0; // latest manual/grant/popup start wins; earlier claim aborts after cancels
const drivePendingTimers = new Map();
const DRIVE_PENDING_MAX_MS = 10 * 60 * 1000; // same bound as general pending
function scheduleDrivePendingDrain(tabId, delayMs = 5000) {
  if (drivePendingTimers.has(tabId)) return;
  const t = setTimeout(() => { drivePendingTimers.delete(tabId); drainDriveSwitchPending(tabId).catch(() => {}); }, delayMs);
  drivePendingTimers.set(tabId, t);
}
// Queue a Drive pending claim, preserving the original queue time for
// the same claim/picture: drain retries re-queue through
// maybeAutoStart, and refreshing `at` each time would defeat expiry.
function queueDriveSwitchPending(tabId, source, claimUrl, picId) {
  if (!claimUrl || tabId == null) return;
  const pic = picId || drivePicId(drivePicFromClaimUrl(claimUrl)) || '';
  const prev = driveSwitchPending.get(tabId);
  const at = (prev && prev.claimUrl === claimUrl && prev.picId === pic && prev.at) ? prev.at : Date.now();
  driveSwitchPending.set(tabId, { source, claimUrl, picId: pic, at });
  scheduleDrivePendingDrain(tabId);
}
async function drainDriveSwitchPending(tabId) {
  const pend = driveSwitchPending.get(tabId);
  if (!pend) return;
  const drop = (why) => {
    if (driveSwitchPending.get(tabId) === pend) driveSwitchPending.delete(tabId);
    if (why) diagPush(why);
  };
  // No expiry while the preview still proves this picture: a flip
  // queued behind a long manual run must drain when it finishes,
  // however long that took. Expiry only bounds the retry loop
  // below when maybeAutoStart keeps answering non-terminal.
  // Stale pending re-read: fresh tab, still Drive, still same picture.
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab || !/drive\.google\.com/.test(tab.url || '')) { drop(''); return; }
  const curId = (typeof lastDriveFileId !== 'undefined') ? lastDriveFileId.get(tabId) : '';
  if (pend.picId && curId && pend.picId !== curId) { drop(''); return; }
  if (!(await drivePreviewLive(tabId, pend.picId))) {
    drop('Drive pending dropped — preview is not open anymore.');
    return;
  }
  if (driveSwitchPending.get(tabId) !== pend) return; // superseded while proving
  // Blockers: a live foreground run on this tab, or the pre job for
  // THIS picture (current first via cache pop when it settles). A
  // pre job for a DIFFERENT picture never blocks the current
  // picture: maybeAutoStart/join decide keep-vs-cancel for it
  // (source/done targets keep it, a non-queued switch cancels it).
  const liveRunId = (typeof findLiveRunOnTab === 'function') ? findLiveRunOnTab(tabId, 'drive-pending') : null;
  if (liveRunId) { scheduleDrivePendingDrain(tabId); return; }
  // Another tab's foreground run blocks too (general drain already
  // checks this): without it maybeAutoStart answered 'other-tab'
  // non-terminal and the pending expired behind a long run on the
  // other tab even though this preview stayed current.
  if ((typeof foregroundRunState === 'function') && foregroundRunState(tabId).other) { scheduleDrivePendingDrain(tabId); return; }
  const jobNow = (typeof pretranslateJob !== 'undefined') ? pretranslateJob : null;
  // Token pending (picId unknown) blocks on ANY same-tab Drive pre:
  // identity is unproven, so it may be the pre job's own picture —
  // draining started a concurrent duplicate foreground run instead
  // of joining/waiting. Unknown is never proof of a non-queued
  // switch (the early gate queued it for exactly that reason), so
  // wait for the pre to settle; its finish drains this pending.
  if (jobNow && jobNow.drive && jobNow.sourceTabId === tabId &&
      (!pend.picId ||
       sameDrivePic(jobNow.url, 'https://lh3.googleusercontent.com/u/0/d/' + pend.picId)) &&
      !preJobCancelled(jobNow)) { scheduleDrivePendingDrain(tabId); return; }
  // Duplicate auto for this picture already finished and its next
  // pre is running: pending is served, draining would re-serve.
  const fired = autoFired.get(tabId);
  if (fired && fired.url === pend.claimUrl && fired.at > (pend.at || 0)) { drop(''); return; }
  const cur = autoFired.get(tabId);
  if (cur && cur.url === pend.claimUrl) autoFired.delete(tabId); // only our pending claim
  const started = await maybeAutoStart(tabId, { ...tab, url: pend.claimUrl }, pend.source, false, true).catch(() => null);
  if (driveSwitchPending.get(tabId) !== pend) return; // re-queued / superseded
  if (started && (started.started || ['off','disabled','host','inactive','navigated','limit','dedupe','live-own','manual-preempt','drive-folder'].includes(started.skipped))) { drop(''); return; }
  // 'other-tab' is a live blocker, not staleness: never expiry-drop
  // a still-current claim queued behind another tab's run.
  if (started && started.skipped === 'other-tab') { scheduleDrivePendingDrain(tabId); return; }
  if (Date.now() - (pend.at || 0) > DRIVE_PENDING_MAX_MS) { drop('Drive pending auto dropped — expired.'); return; }
  scheduleDrivePendingDrain(tabId);
}
// General/nhentai page flip during a live run: the flip trigger got
// 'live-own' and nothing queued it — the content latch treats
// live-own as handled, so the current page was lost (or waited for a
// stray poll) once the old run finished. Same shape as the Drive
// queue above: one pending claim per tab, latest flip wins, drain
// on run finish with a timer backstop, expiry bounds the retry.
let generalSwitchPending = new Map(); // tabId -> {source, claimUrl, at}
// Manual run owns its page/picture: a queued auto flip for the SAME
// page/picture is served by the manual run — draining it after would
// re-auto the same page (redundant run + second beep). A pending
// claim for a different page/picture (user flipped during the manual
// run) is untouched and drains normally.
function clearPendingForManual(tabId, pageUrl, picId) {
  try {
    const gen = generalSwitchPending.get(tabId);
    if (gen && pageUrl) {
      const idOf = (u) => (typeof navIdentityOf === 'function') ? navIdentityOf(u || '') : String(u || '');
      if (idOf(gen.claimUrl) === idOf(pageUrl)) generalSwitchPending.delete(tabId);
    }
    const drv = driveSwitchPending.get(tabId);
    if (drv && picId && drv.picId && drv.picId === picId) driveSwitchPending.delete(tabId);
  } catch {}
}
const generalPendingTimers = new Map();
// Drop queued switch claims (flip queued behind a live run) + timers.
// Cancel and manual start must clear them: the cancelled/manual run's
// finally drains pending, so a stale queued auto restarted right
// after Cancel, or ran a full auto page after a manual send.
function clearSwitchPending(tabId) {
  try { driveSwitchPending.delete(tabId); } catch {}
  try { const t = drivePendingTimers.get(tabId); if (t) { clearTimeout(t); drivePendingTimers.delete(tabId); } } catch {}
  try { generalSwitchPending.delete(tabId); } catch {}
  try { const t = generalPendingTimers.get(tabId); if (t) { clearTimeout(t); generalPendingTimers.delete(tabId); } } catch {}
}
function clearAllSwitchPending(exceptTabId = null) {
  const ids = new Set([...driveSwitchPending.keys(), ...generalSwitchPending.keys(),
    ...drivePendingTimers.keys(), ...generalPendingTimers.keys()]);
  for (const id of ids) if (id !== exceptTabId) clearSwitchPending(id);
}
const GENERAL_PENDING_MAX_MS = 10 * 60 * 1000; // same bound as Drive pending
function scheduleGeneralPendingDrain(tabId, delayMs = 5000) {
  if (generalPendingTimers.has(tabId)) return;
  const t = setTimeout(() => { generalPendingTimers.delete(tabId); drainGeneralSwitchPending(tabId).catch(() => {}); }, delayMs);
  generalPendingTimers.set(tabId, t);
}
function queueGeneralSwitchPending(tabId, source, claimUrl) {
  if (!claimUrl || tabId == null) return;
  const prev = generalSwitchPending.get(tabId);
  // Preserve the original queue time for the same page: drain
  // retries re-queue through maybeAutoStart, and refreshing `at`
  // each time would defeat the expiry (Drive queue, same rule).
  const at = (prev && prev.claimUrl === claimUrl && prev.at) ? prev.at : Date.now();
  generalSwitchPending.set(tabId, { source, claimUrl, at });
  if (!prev || prev.claimUrl !== claimUrl) diagPush('Auto-translate queued — page flip during a live run: ' + claimUrl.slice(0, 120));
  scheduleGeneralPendingDrain(tabId);
}
async function drainGeneralSwitchPending(tabId) {
  const pend = generalSwitchPending.get(tabId);
  if (!pend) return;
  const drop = (why) => {
    if (generalSwitchPending.get(tabId) === pend) generalSwitchPending.delete(tabId);
    if (why) diagPush(why);
  };
  const expired = Date.now() - (pend.at || 0) > GENERAL_PENDING_MAX_MS;
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) { drop(''); return; }
  // Still on the queued page? tab.url can lag a navigation (Vivaldi),
  // so a mismatch asks the page itself; a live answer naming another
  // page is a flip away — drop. No answer + stale tab.url retries
  // until expiry instead of guessing either way.
  const navId = (typeof navIdentityOf === 'function') ? navIdentityOf : (u) => String(u || '');
  if (navId(tab.url || '') !== pend.claimUrl) {
    const live = (typeof askLiveUrl === 'function') ? await askLiveUrl(tabId, false).catch(() => null) : null;
    if (generalSwitchPending.get(tabId) !== pend) return; // superseded while checking
    if (live && navId(live) !== pend.claimUrl) { drop(''); return; }
    if (!live) { if (expired) drop('Pending auto dropped — expired, page unproven: ' + pend.claimUrl.slice(0, 120)); else scheduleGeneralPendingDrain(tabId); return; }
  }
  if (!tab.active) { if (expired) drop('Pending auto dropped — expired on an inactive tab: ' + pend.claimUrl.slice(0, 120)); else scheduleGeneralPendingDrain(tabId); return; }
  // Blockers: live run on this tab, or another tab owns the worker.
  // Run finish also drains; the timer is the backstop.
  const liveRunId = (typeof findLiveRunOnTab === 'function') ? findLiveRunOnTab(tabId, 'general-pending') : null;
  if (liveRunId) { scheduleGeneralPendingDrain(tabId); return; }
  if ((typeof foregroundRunState === 'function') && foregroundRunState(tabId).other) { scheduleGeneralPendingDrain(tabId); return; }
  const fired = (typeof autoFired !== 'undefined') ? autoFired.get(tabId) : null;
  if (fired && fired.url === pend.claimUrl) {
    // A claim newer than the queue means a fresh auto already
    // started for this page after the flip — pending is served,
    // draining would only re-serve cache. Our own older claim
    // must not dedupe-block the drain.
    if (fired.at > (pend.at || 0)) { drop(''); return; }
    autoFired.delete(tabId);
  }
  const started = await maybeAutoStart(tabId, { ...tab, url: pend.claimUrl }, pend.source, false).catch(() => null);
  if (generalSwitchPending.get(tabId) !== pend) return; // re-queued / superseded
  if (started && (started.started || ['off','disabled','host','navigated','limit','dedupe','manual-preempt','drive-folder'].includes(started.skipped))) { drop(''); return; }
  if (started && started.skipped === 'other-tab') { scheduleGeneralPendingDrain(tabId); return; }
  if (expired) { drop('Pending auto dropped — expired: ' + pend.claimUrl.slice(0, 120)); return; }
  scheduleGeneralPendingDrain(tabId); // live-own / error retry, bounded by expiry
}
function startDrivePretranslateJob(picUrl, sourceTabId, sourceUrl, settings, attempts = 0, startedAt = Date.now(), manualPicId = null) {
  if (pretranslateJob && pretranslateJob.drive && sameDrivePic(pretranslateJob.url, picUrl)) {
    if (!preJobCancelled(pretranslateJob)) return pretranslateJob;
    return queuePreRestart(pretranslateJob, (fresh) => startDrivePretranslateJob(picUrl, sourceTabId, sourceUrl, fresh || settings, attempts, startedAt, manualPicId), { sourceTabId, sourceUrl, drive: true, manualPicId: manualPicId || null });
  }
  if (pretranslateJob && !preJobCancelled(pretranslateJob) && preTargetDone(picUrl)) return pretranslateJob;
  const oldJob = pretranslateJob;
  cancelPretranslate(); // global max 1: different job superseded, same as general
  const runId = 'pre-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  const job = { url: picUrl, runId, done: null, drive: true, sourceTabId, sourceUrl: sourceUrl || '', settingsGen: preSettingsGeneration };
  pretranslateJob = job; preJobGeneration++;
  runs.set(runId, { cancelled: false, tabId: null, sourceTabId, drivePre: true, stage: 'pretranslate', abortController: new AbortController(), startedAt: Date.now(), lastProgressAt: Date.now(), seq: ++runSeq, auto: true });
  keepAliveStart(runId);
  persistPretranslateJob({ nextUrl: picUrl, sourceUrl, sourceTabId, drive: true, startedAt, attempts, manualPicId: manualPicId || null });
  job.done = (async () => {
    try {
      await awaitOldPreJob(oldJob, runId);
      const fresh = await getSettings().catch(() => null); if (fresh && (fresh.extensionEnabled === false || fresh.pretranslateNextPage === false)) return;
      const r = await runPipeline(sourceTabId, { srcUrl: picUrl, auto: true, drivePre: true, runId });
      if ((r && r.cancelled) || runs.get(runId)?.cancelled) {
        diagPush('Pre-translate cancelled for ' + picUrl);
      } else if (r && r.ok && r.noText) { diagPush('Pre-translate Drive: no usable translation — retryable.'); if (job.settingsGen === preSettingsGeneration) notePretranslateSoftFail(picUrl); }
      else if (r && r.ok && job.settingsGen === preSettingsGeneration) {
        notePretranslateDone(picUrl);
        pretranslateSoftFails.delete(picUrl);
        diagPush('Pre-translate: done ' + picUrl.slice(0, 100));
      } else if (r && r.ok) { diagPush('Pre-translate: settings changed during Drive job — not marking done.'); }
      else {
        diagPush('Pre-translate Drive next failed: ' + String((r && r.error) || 'unknown').slice(0, 120));
        if (job.settingsGen === preSettingsGeneration) notePretranslateSoftFail(picUrl);
      }
    } catch (e) {
      if (e && e.cancelled) diagPush('Pre-translate cancelled for ' + picUrl);
      else { diagPush('Pre-translate Drive next failed: ' + String((e && e.message) || e).slice(0, 120)); if (job.settingsGen === preSettingsGeneration) notePretranslateSoftFail(picUrl); }
    } finally {
      runs.delete(runId); keepAliveStop(runId);
      if (pretranslateJob === job) pretranslateJob = null;
      clearPretranslateJob(picUrl);
      drainDriveSwitchPending(sourceTabId).catch(() => {});
    }
  })();
  return job;
}

// Pure decision for joinOrCancelPretranslate (tested): 'join' when a
// background job is already translating this page, 'cancel' when an AUTO
// run starts for another page (the user navigated away), 'keep' when a
// MANUAL run starts for another page (right-click / popup on the source
// page — the user never navigated, so the job keeps running), 'none'
// when there is no job. isAuto defaults to true for old callers.
function joinOrCancelDecision(jobUrl, tabUrl, isAuto = true) {
  if (!jobUrl) return 'none';
  if (jobUrl && tabUrl && samePageUrl(jobUrl, tabUrl)) return 'join';
  if (isAuto === false) return 'keep';
  return 'cancel';
}

// A normal run starting for the page a background job is already
// translating: keep the job and wait for it — its cache write makes this
// run a cache hit. An auto run for another page cancels the job (the user
// went elsewhere); a manual run for another page leaves it alone.
async function joinOrCancelPretranslate(runId, tabUrl, isAuto = true, tabId = null, keepDriveNext = false, cacheOnly = false, manualSrc = null) {
  const job = pretranslateJob;
  if (!job || preJobCancelled(job)) return;
  let decision;
  if (job.drive) {
    const pic = drivePicFromClaimUrl(tabUrl) || manualSrc || '';
    const sourcePic = drivePicFromClaimUrl(job.sourceUrl || '');
    if (pic && sameDrivePic(job.url, pic)) decision = 'join';
    else if (isAuto === false || cacheOnly) decision = 'keep'; // cache-only serve never cancels pre
    else if (keepDriveNext && tabId != null && job.sourceTabId === tabId) decision = 'keep'; // pending-drain auto: next pre already queued, never cancel it
    else if (pic && sourcePic && sameDrivePic(pic, sourcePic) && tabId != null && job.sourceTabId === tabId) decision = 'keep'; // auto rerun of the SOURCE picture: its own next pre stays
    else if (!pic && tabId != null && job.sourceTabId === tabId && /drive\.google\.com/.test(tabUrl || '')) decision = 'keep'; // duplicate/current rerun, not a switch
    else if (pic && preTargetDone(pic)) decision = 'keep'; // already-done target: cache pop, pre stays
    else decision = 'cancel'; // auto switch to non-queued picture / other page
  } else if (tabId != null && job.sourceTabId === tabId && job.sourceUrl && samePageUrl(job.sourceUrl, tabUrl) && !samePageUrl(job.url, tabUrl)) {
    // Auto rerun on the SOURCE page (duplicate trigger, cache serve,
    // already-translated early path): the user never left, so this
    // run must not cancel its own next-page pre.
    decision = 'keep';
  } else if (preTargetDone(tabUrl) && !samePageUrl(job.url, tabUrl)) {
    decision = 'keep'; // already-done switch target: cache pop, running pre stays
  } else decision = (job.aliases && job.aliases.some(a=>samePageUrl(a, tabUrl))) ? 'join' : (cacheOnly && joinOrCancelDecision(job.url, tabUrl, isAuto) === 'cancel' ? 'keep' : joinOrCancelDecision(job.url, tabUrl, isAuto));
  if (decision === 'join') {
    try { setProgress(runId, 'capture', 0.01); } catch { /* pill is best-effort */ }
    // Flip to the picture/page the pre job is already translating
    // (James, 2026-12-30): the pre is only cancelled on a switch to
    // a NON-queued, non-cached target — never here. The old 60s join
    // timeout cancelled the running pre and restarted the same work
    // in the foreground. Wait for the job to settle instead: its
    // cache write serves this run, with no concurrent duplicate and
    // no retry loop. The job's own ML/network waits are bounded, and
    // Cancel / flip-away abort this wait at once (flip-away cancels
    // the pre through the switch path, as before). The liveness
    // beat keeps this run from looking wedged during a long pre, so
    // a later trigger cannot start a duplicate on top of the join.
    const joinSignal = runs.get(runId)?.abortController?.signal;
    let onJoinAbort = null;
    const waitForJob = () => Promise.race([
      job.done,
      new Promise((_, rej) => {
        if (!joinSignal) return;
        const abortErr = () => Object.assign(new Error('cancelled'), { cancelled: true, joinAbort: true });
        if (joinSignal.aborted) { rej(abortErr()); return; }
        onJoinAbort = () => rej(abortErr());
        joinSignal.addEventListener('abort', onJoinAbort, { once: true });
      }),
    ]);
    try {
      if (typeof withLivenessBeat === 'function' && typeof touchRun === 'function') {
        await withLivenessBeat(() => touchRun(runId), waitForJob);
      } else {
        await waitForJob();
      }
    } catch (e) {
      if (e && e.joinAbort) throw e;
      // The job itself ended in failure/cancel: it is no longer
      // running, so this run doing the work is not a duplicate.
    } finally {
      if (joinSignal && onJoinAbort) { try { joinSignal.removeEventListener('abort', onJoinAbort); } catch {} }
    }
    // 2.2.12: a run cancelled while waiting for the job must stop here,
    // not do the injection + inventory work and abort later.
    checkCancelled(runId);
    return;
  }
  if (decision === 'keep') return; // manual run on the source page: job keeps running
  cancelPretranslate();
}

// Fresh master-switch read for pre-translate starts. Discovery and
// recovery both await (page message, quota gate), and the user can
// flip OFF during those awaits — a check only at entry let a new job
// start after OFF. Fail open on a read error (snapshot behavior).
async function extensionOffFresh() {
  try {
    const fresh = await getSettings();
    return !!(fresh && fresh.extensionEnabled === false);
  } catch { return false; }
}

// Fire-and-forget entry: called after a run finishes. Starts a background
// job for the next page, or does nothing (setting off, no next page,
// incognito, already done).
let pretranslateDiscovery = false; // global max-1 discovery lock
let pretranslateDiscoveryPending = null; // latest-wins queued discovery
async function pretranslateNextPage(sourceTabId, sourceUrl, settings, opts = {}) {
  if (pretranslateDiscovery) { pretranslateDiscoveryPending = { sourceTabId, sourceUrl, settings, opts }; return; }
  pretranslateDiscovery = true;
  try {
    let cur = { sourceTabId, sourceUrl, settings, opts };
    while (cur) {
      const thisCur = cur; cur = null;
      try { await pretranslateNextPageInner(thisCur.sourceTabId, thisCur.sourceUrl, thisCur.settings, thisCur.opts || {}); }
      catch (e) { diagPush('Pre-translate discovery failed: ' + String((e && e.message) || e).slice(0, 120)); }
      cur = pretranslateDiscoveryPending; pretranslateDiscoveryPending = null;
    }
  } finally { pretranslateDiscovery = false; }
}
async function pretranslateNextPageInner(sourceTabId, sourceUrl, settings, opts = {}) {
  if (!settings || settings.pretranslateNextPage === false) return;
  { const fresh = await getSettings().catch(() => null);
    if (fresh && (fresh.extensionEnabled === false || fresh.pretranslateNextPage === false)) { diagPush('Extension/pre-translate off — skipping pre-translate.'); return; }
    if (fresh) settings = fresh;
    const t0 = await chrome.tabs.get(sourceTabId).catch(() => null);
    // A closed source tab is not "unchanged": null used to pass every
    // check below and the learned-rule path (which never asks the
    // page) started a quota-counting job for a tab that is gone —
    // including queued discovery that ran after the tab closed.
    if (!t0) { diagPush('Pre-translate: source tab gone — skipping discovery.'); return; }
    if (sourceUrl && !/drive\.google\.com/.test(sourceUrl) && navIdentityOf(t0.url || '') !== navIdentityOf(sourceUrl)) { diagPush('Pre-translate: source page changed — skipping stale discovery.'); return; }
    if (/drive\.google\.com/.test(sourceUrl || '') && !/drive\.google\.com/.test(t0.url || '')) return;
    // Host removal / Allow-all OFF: no new pre for a source site
    // that is no longer allowed (Drive source host follows the
    // same rule). settings is fresh when the read above landed.
    if (!siteAllowedForUrl(settings, sourceUrl)) { diagPush('Pre-translate: source site not allowed — skipping discovery.'); return; } }
  if (await extensionOffFresh()) { diagPush('Extension off — skipping pre-translate.'); return; }
  // Freemium gate: pre-translate counts against the 40/day free limit
  // unless Pro is active. A stale Pro validation re-checks in the background.
  {
    const gate = await canAutoOrPre(settings);
    if (!gate.ok) { diagPush('Pre-translate skipped — free limit reached (' + gate.used + '/' + gate.limit + ' images today).'); return; }
    if (gate.pro && proCheckDue(settings)) validateProLicense(settings).then(r => { if (r && r.ok === false) diagPush('Pro license check failed: ' + (r.error || 'unknown') + ' — keeping Pro state.'); }).catch(() => {});
  }
  try { if (await isIncognitoTab(sourceTabId)) return; } catch { /* proceed */ }
  // NOTE: no cancelPretranslate here (SW-B M4). Cancelling before
  // discovery killed a same-URL job that was about to finish, and a
  // no-next-page outcome left nothing running. The cancel decision
  // happens after the next URL is known, below.
  // Learned rule first: if this site has an active learned rule, build the
  // next URL from it directly — no link needed. Otherwise ask the page
  // (built-in rules: rel=next, link text, +1, dash+1, ?page=).
  // Drive preview: right-arrow next file pre-translate (James,
  // 2026-12-28). Translate next grid file now; cache/render thumbnail,
  // preview auto on open reuses pipeline.
  if (/drive\.google\.com/.test(sourceUrl || '')) {
    try {
      // Source picture must be proven: a just-finished manual
      // picture (explicit, grid included), or the claim picture
      // with its preview live. Unknown source (picId='') skips —
      // never guess a successor from stale lastDriveFileId or the
      // grid's aria-selected thumbnail.
      const srcPicId = opts.manualPicId || drivePicId(drivePicFromClaimUrl(sourceUrl));
      if (!srcPicId) { diagPush('Pre-translate: Drive source picture unknown — skipping.'); return; }
      if (!opts.manualPicId) {
        if (lastDriveFileId.get(sourceTabId) && lastDriveFileId.get(sourceTabId) !== srcPicId) return;
        if (!(await drivePreviewLive(sourceTabId, srcPicId))) { diagPush('Pre-translate: Drive preview is not open — skipping next picture.'); return; }
      }
      const r = await withTimeout(chrome.tabs.sendMessage(sourceTabId, { type: 'ct/drive-next-picture', currentId: srcPicId }, { frameId: 0 }), MSG_TIMEOUT_MS, 'drive next');
      if (r && r.url) {
        if (pretranslateDoneUrls.has(r.url)) return;
        const sf = pretranslateSoftFails.get(r.url);
        if (sf && Date.now() < sf.retryAt) { diagPush('Pre-translate: skipping Drive picture — soft-failure backoff (' + sf.fails + ' failure(s)).'); return; }
        if (pretranslateJob && pretranslateJob.drive && sameDrivePic(pretranslateJob.url, r.url)) {
          if (preJobCancelled(pretranslateJob)) queuePreRestart(pretranslateJob, (fresh) => pretranslateNextPage(sourceTabId, sourceUrl, fresh || settings, opts), { sourceTabId, sourceUrl, drive: true, manualPicId: opts.manualPicId || null });
          return;
        }
        // Next picture already done: discovery must not supersede a
        // running job for a cache hit.
        if (preTargetDone(r.url)) return;
        { const fresh2 = await getSettings().catch(() => null);
          if (fresh2 && (fresh2.extensionEnabled === false || fresh2.pretranslateNextPage === false || !siteAllowedForUrl(fresh2, sourceUrl))) return;
          if (fresh2) settings = fresh2; }
        { const t1 = await chrome.tabs.get(sourceTabId).catch(() => null);
          if (!t1 || !/drive\.google\.com/.test(t1.url || '')) return;
          if (!opts.manualPicId) {
            if (lastDriveFileId.get(sourceTabId) && lastDriveFileId.get(sourceTabId) !== srcPicId) return;
            if (!(await drivePreviewLive(sourceTabId, srcPicId))) return;
          } }
        diagPush('Pre-translate: Drive next picture ' + r.url.slice(0, 100));
        startDrivePretranslateJob(r.url, sourceTabId, sourceUrl, settings, 0, Date.now(), opts.manualPicId || null);
      } else diagPush('Pre-translate: no Drive next picture found (' + ((r && r.diag) || 'no answer') + ').');
    } catch (e) { diagPush('Pre-translate Drive next failed: ' + String((e && e.message) || e).slice(0, 120)); }
    return;
  }
  let nextUrl = null;
  let learned = null;
  try {
    await ensureNextPageRulesLoaded();
    const active = activeRuleFor(nextPageRules || {}, sourceUrl || '');
    if (active) {
      const cand = applyPattern(active.pattern, sourceUrl);
      if (cand && cand !== sourceUrl) { nextUrl = cand; learned = active; }
    }
  } catch {}
  if (!nextUrl) {
    try {
      // Learned link text for this site (its own "next" wording, e.g.
      // Romanian "următorul") goes to the page first; the page falls back
      // to the built-in rules when nothing matches. picLinkActive tells
      // the page whether the learned picture-link rule applies here.
      let linkRules = [];
      let picLinkActive = false;
      try {
        const origin = new URL(sourceUrl || '').origin;
        linkRules = activeLinkTexts(nextPageRules || {}, origin);
        picLinkActive = activePicLinkRule(nextPageRules || {}, origin) !== null;
      } catch {}
      const r = await withTimeout(chrome.tabs.sendMessage(sourceTabId, { type: MSG.NEXT_PAGE_URL, learnedTexts: linkRules.map(x => x.text), picLinkActive }, { frameId: 0 }), MSG_TIMEOUT_MS, 'next page url');
      nextUrl = r && r.url;
      if (r && r.learnedText) {
        const hit = linkRules.find(x => x.text === r.learnedText);
        if (hit) {
          try {
            const origin = new URL(sourceUrl || '').origin;
            learned = { pattern: { kind: 'link-text', origin, text: r.learnedText }, key: hit.key };
          } catch {}
        }
      } else if (r && r.picLink) {
        try {
          const origin = new URL(sourceUrl || '').origin;
          const pic = activePicLinkRule(nextPageRules || {}, origin);
          if (pic) learned = pic;
        } catch {}
      }
    } catch {
      diagPush('Pre-translate: tab gone, cannot ask for the next page.');
      return; /* tab gone / no content script */
    }
  }
  // Log the miss: a silent return here left no trace in the diag log,
  // so a "pre-translate does not work" report had nothing to check.
  if (!nextUrl) {
    diagPush('Pre-translate: no next page found from ' + (sourceUrl || ''));
    return;
  }
  if (preTargetDone(nextUrl)) return; // cache-hit target never supersedes
  // Soft-failure backoff: this next page failed recently — do not
  // re-fetch/re-translate it on every trigger. (The restart-resume
  // path is not gated here: it is a bounded continuation, and its own
  // failure records the backoff for future triggers.)
  const softFail = pretranslateSoftFails.get(nextUrl);
  if (softFail && Date.now() < softFail.retryAt) {
    diagPush('Pre-translate: skipping ' + nextUrl.slice(0, 80) + ' — soft-failure backoff (' + softFail.fails + ' failure(s), retry in ' + Math.max(1, Math.round((softFail.retryAt - Date.now()) / 60000)) + ' min).');
    return;
  }
  // Master OFF during discovery: do not start (and do not cancel a
  // running job either — the flip's own cancel path owns that).
  if (await extensionOffFresh()) { diagPush('Extension off during discovery — skipping pre-translate.'); return; }
  // A job already translating this exact next page keeps running —
  // restarting it would redo finished work.
  if (pretranslateJob && samePageUrl(pretranslateJob.url, nextUrl)) {
    if (preJobCancelled(pretranslateJob)) queuePreRestart(pretranslateJob, (fresh) => pretranslateNextPage(sourceTabId, sourceUrl, fresh || settings, opts), { sourceTabId, sourceUrl, drive: /drive\.google\.com/.test(sourceUrl || ''), manualPicId: opts.manualPicId || null });
    return;
  }
  if (preTargetDone(nextUrl)) return; // cache-hit target never supersedes
  { const fresh3 = await getSettings().catch(() => null);
    if (fresh3 && (fresh3.extensionEnabled === false || fresh3.pretranslateNextPage === false || !siteAllowedForUrl(fresh3, sourceUrl))) return;
    if (fresh3) settings = fresh3;
    const t2 = await chrome.tabs.get(sourceTabId).catch(() => null);
    if (!t2) { diagPush('Pre-translate: source tab closed during discovery — skipping.'); return; }
    if (navIdentityOf(t2.url || '') !== navIdentityOf(sourceUrl)) { diagPush('Pre-translate: source page changed during discovery — skipping.'); return; } }
  // A different next page supersedes the old job.
  cancelPretranslate();
  // Remember the prediction so the next navigation can score it.
  if (learned) predictedNext.set(sourceTabId, { url: nextUrl, key: learned.key, sourceUrl, pattern: learned.pattern });
  startPretranslateJob(nextUrl, sourceTabId, sourceUrl, settings, learned ? learned.key : null);
}

// Resume a pre-translate job the background restart killed (2.3.19).
// Runs once at background load, next to recoverOrphanedRuns. Same guards
// as orphan auto-resume: at most 2 resumes, and the source tab must still
// be open on the source page. A settings read failure leaves the record
// for the next load instead of dropping the job.
async function recoverPretranslateJob() {
  try {
    // A job already running (started by a trigger before this
    // recovery read landed) wins — resuming would duplicate it and
    // clear its record (SW-B M8).
    if (pretranslateJob) return;
    const rec = (await chrome.storage.local.get(PRETRANSLATE_PENDING_KEY))[PRETRANSLATE_PENDING_KEY];
    if (!rec || !rec.nextUrl) return;
    if (pretranslateJob) return;
    const settings = await getSettings().catch(() => null);
    if (!settings) return;
    // Master switch: a pending job is dropped like the pre-translate-off
    // path below — the next successful run re-creates it if still wanted.
    if (settings.extensionEnabled === false) {
      diagPush('Pre-translate: resume skipped — extension off: ' + rec.nextUrl);
      await clearPretranslateJob(rec.nextUrl);
      return;
    }
    // Host removal / Allow-all OFF while the worker was down: the
    // resumed job must not run for a site no longer allowed.
    const recGateUrl = rec.sourceUrl || (rec.drive ? 'https://drive.google.com/' : rec.nextUrl);
    if (!siteAllowedForUrl(settings, recGateUrl)) {
      diagPush('Pre-translate: resume skipped — source site not allowed: ' + rec.nextUrl);
      await clearPretranslateJob(rec.nextUrl);
      return;
    }
    const tab = await chrome.tabs.get(rec.sourceTabId).catch(() => null);
    if (rec.drive) {
      const srcPic = drivePicFromClaimUrl(rec.sourceUrl || '');
      const srcId = drivePicId(srcPic);
      // After a worker restart lastDriveFileId is empty: unknown current
      // picture is not proof the source changed. Derive from tab URL,
      // else ask the page (viewer frame / selected thumbnail).
      let curId = drivePicId(tab && tab.url || '') || ((typeof lastDriveFileId !== 'undefined') ? lastDriveFileId.get(rec.sourceTabId) : '');
      if (srcId && !curId && tab && /drive\.google\.com/.test(tab.url || '')) {
        try {
          const cur = await withTimeout(chrome.tabs.sendMessage(rec.sourceTabId, { type: 'ct/drive-current-picture' }), MSG_TIMEOUT_MS, 'drive current');
          if (cur && cur.id) curId = cur.id;
        } catch {}
      }
      if (settings.pretranslateNextPage === false || (rec.attempts || 0) >= MAX_PRETRANSLATE_RESUMES || !tab || !/drive\.google\.com/.test(tab.url || '') || (srcId && curId && srcId !== curId)) { await clearPretranslateJob(rec.nextUrl); return; }
      // Manual-grid source (round6 A3): persisted manualPicId is
      // the source proof discovery already made — tab still on
      // Drive + source picture matches (gates above) resumes with
      // NO preview proof. Preview sources keep preview-live proof.
      const manualGridProof = !!(rec.manualPicId && srcId && rec.manualPicId === srcId);
      if (!manualGridProof && !(await drivePreviewLive(rec.sourceTabId, srcId))) { await clearPretranslateJob(rec.nextUrl); return; }
      const gate2 = await canAutoOrPre(settings);
      if (!gate2.ok) { await clearPretranslateJob(rec.nextUrl); return; }
      if (pretranslateJob) return;
      if (await extensionOffFresh()) { await clearPretranslateJob(rec.nextUrl); return; }
      if (pretranslateJob) return;
      diagPush('Pre-translate: resuming Drive picture after background restart.');
      startDrivePretranslateJob(rec.nextUrl, rec.sourceTabId, rec.sourceUrl, settings, (rec.attempts || 0) + 1, rec.startedAt, rec.manualPicId || null);
      return;
    }
    const [decision, reason] = pretranslateResumeDecision(rec, tab, settings.pretranslateNextPage !== false);
    if (decision !== 'resume') {
      diagPush('Pre-translate: resume skipped ' + rec.nextUrl + ': ' + reason);
      await clearPretranslateJob(rec.nextUrl);
      return;
    }
    // Quota gate before resume (SW-B M8): the fresh-trigger path
    // checks canAutoOrPre; a resume at the free limit would do
    // counted work past it.
    const gate = await canAutoOrPre(settings);
    if (!gate.ok) {
      diagPush('Pre-translate: resume skipped — free limit reached (' + gate.used + '/' + gate.limit + ' images today): ' + rec.nextUrl);
      await clearPretranslateJob(rec.nextUrl);
      return;
    }
    if (pretranslateJob) return;
    // Master OFF during recovery awaits: same re-read as discovery.
    if (await extensionOffFresh()) {
      diagPush('Pre-translate: resume skipped — extension off: ' + rec.nextUrl);
      await clearPretranslateJob(rec.nextUrl);
      return;
    }
    if (await extensionOffFresh()) { await clearPretranslateJob(rec.nextUrl); return; }
    if (pretranslateJob) return;
    const attempts = (rec.attempts || 0) + 1;
    diagPush('Pre-translate: resuming ' + rec.nextUrl + ' after background restart (attempt ' + attempts + ' of ' + MAX_PRETRANSLATE_RESUMES + ').');
    startPretranslateJob(rec.nextUrl, rec.sourceTabId, rec.sourceUrl, settings, rec.learnedKey, attempts, rec.startedAt);
  } catch (e) {
    diagPush('Pre-translate: resume failed: ' + String((e && e.message) || e).slice(0, 120));
  }
}


// Next-page HTML via a guarded background tab: the Chrome fallback
// when the worker fetch hits a redirect it cannot verify (manual
// mode answers opaque, no Location). The tab follows the redirect
// like the user's own navigation would, with private-host requests
// blocked before they are sent (openGuardedTab), and the rendered
// document's HTML is read back. Reading needs host permission for
// the final page — normally the source site's own grant, since a
// next-page link stays on site; a cross-host redirect without a
// grant fails as redirectUnverifiable, which is NOT scored as a
// learned-rule miss (the prediction may be right, we just cannot
// read the page). Returns {html, finalUrl}.
async function fetchNextPageHtmlViaTab(nextUrl, sourceTabId, { signal = null, sourceUrl = '' } = {}) {
  const sourceHost = hostOf(sourceUrl) || '';
  let sourceIncognito = false;
  try {
    const srcTab = await chrome.tabs.get(sourceTabId);
    sourceIncognito = !!srcTab.incognito;
  } catch {
    throw Object.assign(
      new Error('next page tab read refused: could not inspect the source tab'),
      { status: 403, redirectUnverifiable: true });
  }
  if (signal && signal.aborted) throw Object.assign(new Error('cancelled'), { cancelled: true });
  let waiter = null;
  let tabId, ruleIds;
  try {
    ({ tabId, ruleIds } = await openGuardedTab(nextUrl, {
      incognito: sourceIncognito, sourceHost,
      beforeNavigate: (id) => {
        waiter = tabLoadWaiter(id, { sourceHost, timeoutMs: 15000, signal, what: 'next page fetch' });
      },
    }));
  } catch (e) {
    if (waiter) waiter.cancel();
    // No guarded tab (no allow-all grant / no Chromium LNA): read
    // the next page from the source page context instead
    // (same-origin only; the content script applies the same-host
    // rule per hop). A failure here is redirectUnverifiable —
    // never a learned-rule miss.
    if (e && e.guardUnavailable) {
      try {
        const r = await withTimeout(
          chrome.tabs.sendMessage(sourceTabId, { type: 'ct/fetch-next-page-html', url: nextUrl, sourceUrl }, { frameId: 0 }),
          20000, 'next page content fetch');
        if (!r || !r.ok || typeof r.html !== 'string') {
          throw new Error((r && r.error) || 'next page content fetch failed');
        }
        if (isPrivateHost(hostOf(r.finalUrl || '') || '') && !isSameHost(hostOf(r.finalUrl), sourceHost)) throw privateHostBlockedError('next page fetch');
        return { html: r.html, finalUrl: r.finalUrl || nextUrl };
      } catch (e2) {
        if (e2 && e2.privateBlocked) throw e2;
        throw Object.assign(
          new Error('next page redirect could not be verified: ' + String((e2 && e2.message) || e2).slice(0, 120)),
          { status: 403, redirectUnverifiable: true });
      }
    }
    throw e;
  }
  try {
    let finalUrl;
    try {
      finalUrl = await waiter.promise;
    } catch (e) {
      if (e && (e.cancelled || e.privateBlocked)) throw e;
      // Error page / timeout: the chain could not be verified to a
      // readable page. Not a learned-rule miss.
      throw Object.assign(e, { status: 403, redirectUnverifiable: true });
    }
    let html = '';
    try {
      const results = await withTimeout(chrome.scripting.executeScript({
        target: { tabId },
        func: () => (document.documentElement ? document.documentElement.outerHTML : ''),
      }), MSG_TIMEOUT_MS, 'next page HTML read');
      html = (results && results[0] && typeof results[0].result === 'string') ? results[0].result : '';
    } catch (e) {
      throw Object.assign(
        new Error('next page HTML could not be read in a tab (missing host permission for the redirected page?): ' +
          String((e && e.message) || e).slice(0, 120)),
        { status: 403, redirectUnverifiable: true });
    }
    if (html.length > 5 * 1024 * 1024) throw new Error('next page too big');
    return { html, finalUrl };
  } finally {
    await closeGuardedTab(tabId, ruleIds);
  }
}

async function runPretranslate(job, sourceTabId, settings) {
  const runId = job.runId;
  { const freshOff = await getSettings().catch(() => null); if (freshOff && (freshOff.extensionEnabled === false || freshOff.pretranslateNextPage === false)) return 'off'; if (freshOff) settings = freshOff; }
  // Last gate before any fetch/work, whatever path started the job.
  try { await loadGpuInpaintDead(); } catch {}
  const nextUrl = job.url;
  // ---- fetch the next page (15s cap; credentials 'include' so the
  // site's cookies ride along — the fetch runs from the extension origin,
  // so 'same-origin' would send none cross-origin).
  let html;
  let htmlBaseUrl = nextUrl;
  {
    // TODO: why 15s here, when image downloads elsewhere get 11s? No
    // origin for 15s in the code — verify against real next-page fetch
    // times on slow connections before trusting it. The wait itself is
    // justified: fetch has no stall signal, so an AbortController timer
    // is the only bound; only the duration is unproven.
    const ctrl = new AbortController();
    const to = setTimeout(() => ctrl.abort(), 15000);
    // 2.4.22 (SW-A-9): cancelling the job aborts this fetch too — the
    // job's abort signal drives the fetch controller, so a cancel
    // mid-fetch does not wait out the 15s timer.
    const runSignal = runs.get(runId)?.abortController?.signal;
    const onJobAbort = () => { try { ctrl.abort(); } catch {} };
    if (runSignal) {
      if (runSignal.aborted) ctrl.abort();
      else runSignal.addEventListener('abort', onJobAbort, { once: true });
    }
    try {
      // Same redirect guard as image downloads: credentials ride
      // along, so a next-page link redirecting into localhost must
      // be refused before the hop is requested (public source page).
      const res = await fetchWithRedirectGuard(nextUrl,
        { credentials: 'include', signal: ctrl.signal, headers: { Accept: 'text/html,*/*' } },
        { sourceHost: hostOf(job.sourceUrl) || '', what: 'next page fetch' });
      if (!res.ok) {
        // 429: read Retry-After and score the learned rule as a miss
        // WITHOUT retrying immediately — the catch below scores the miss;
        // retrying into a rate limit now would make it worse.
        if (res.status === 429) {
          const ra = parseRetryAfterMs(res.headers);
          diagPush(`Pre-translate: next page rate-limited (HTTP 429)${ra != null ? ', retry after ' + Math.round(ra / 1000) + 's' : ', no wait time given'} — not retrying.`);
          throw new Error('next page fetch rate-limited: HTTP 429');
        }
        // 404/410: the next page does not exist — a miss for the learned
        // rule, not a generic failure.
        if (res.status === 404 || res.status === 410) {
          diagPush(`Pre-translate: next page does not exist (HTTP ${res.status}).`);
          throw new Error('next page does not exist: HTTP ' + res.status);
        }
        throw new Error('next page fetch failed: HTTP ' + res.status);
      }
      // Content-Type: an HTML error page served as 200 must not be
      // parsed as the next page.
      const pageCtype = (res.headers.get('content-type') || '').toLowerCase();
      if (pageCtype && !pageCtype.includes('text/html')) throw new Error('next page returned ' + pageCtype.split(';')[0].trim() + ', not HTML');
      const len = Number(res.headers.get('content-length') || 0);
      if (len > 5 * 1024 * 1024) throw new Error('next page too big');
      // Enforce the cap while streaming too (SW-B M10): chunked
      // responses carry no content-length, so the header check alone
      // let an unbounded body into memory.
      html = new TextDecoder().decode(await readResponseBytesCapped(res, 5 * 1024 * 1024));
      if (res.url && res.url !== nextUrl) job.aliases = [...(job.aliases||[]), res.url];
      // NOTE: a successful fetch is NOT scored — the URL merely exists,
      // which says nothing about whether it is the right next page. Only
      // the user's next navigation scores success (they opened the
      // predicted page); a fetch failure scores a miss below.
    } catch (e) {
      // A cancelled job is not a missed prediction — surface the quiet
      // 'cancelled' error instead of scoring the learned rule down.
      if (isCancelled(runId)) checkCancelled(runId);
      // Chrome answers a manual-redirect fetch opaque, so ANY
      // redirecting next page (http->https, trailing slash, locale
      // hop) lands here unverifiable — the prediction may be exactly
      // right. Read the page in a guarded background tab instead of
      // failing, and never score this as a learned-rule miss: that
      // poisoned the rule for every redirecting reader. A tab-read
      // failure (blocked private hop, no host grant for the final
      // page) also throws without scoring.
      if (e && e.redirectUnverifiable) {
        diagPush('Pre-translate: next page redirects (target unverifiable by fetch) — reading it in a guarded background tab: ' + nextUrl.slice(0, 80));
        const viaTab = await fetchNextPageHtmlViaTab(nextUrl, sourceTabId, {
          signal: runSignal, sourceUrl: job.sourceUrl || '',
        });
        html = viaTab.html;
        htmlBaseUrl = viaTab.finalUrl;
        if (htmlBaseUrl !== nextUrl) diagPush('Pre-translate: next page redirected to ' + htmlBaseUrl.slice(0, 80));
      } else {
        // The predicted page failed to load: the learned rule missed.
        // Private-blocked is not a miss either (the link was hostile,
        // not wrong).
        if (job.learnedKey && !(e && (e.privateBlocked || e.redirectUnverifiable))) noteLearnOutcome(job.learnedKey, false);
        throw e;
      }
    } finally { clearTimeout(to); if (runSignal) { try { runSignal.removeEventListener('abort', onJobAbort); } catch {} } }
  }
  checkCancelled(runId);
  // ---- find the one picture. A next link that IS an image counts directly.
  if (htmlBaseUrl && htmlBaseUrl !== nextUrl) { job.aliases = [...(job.aliases||[]), htmlBaseUrl]; }
  let candidates = extractNextPageImages(html, htmlBaseUrl);
  if (!candidates.length && /\.(jpe?g|png|webp|avif|gif)(\?|#|$)/i.test(nextUrl)) {
    candidates = [{ url: nextUrl, w: 0, h: 0 }];
  }
  if (!candidates.length) { diagPush('Pre-translate: no pictures on ' + nextUrl); return false; }
  // ---- resolve sizes (resolvePretranslateSizes, re-audit M3):
  // declared qualifiers are not probed, unknown sizes are probed
  // (cap 8) until 2 qualify — then there is no single picture.
  const minSize = settings.minImageSize ?? 460;
  const withSize = await resolvePretranslateSizes(candidates, minSize, async (url) => {
    const px = await fetchImagePixels(url, htmlBaseUrl, { sourceUrl: job.sourceUrl || '', signal: runs.get(runId)?.abortController?.signal });
    checkCancelled(runId);
    return px;
  });
  let target = pickSingleQualifying(withSize, minSize);
  if (!target && !withSize.dropped) {
    // No proven qualifier, but exactly one candidate could still
    // qualify (redirect-unverifiable size, or a partly-declared size
    // the probe cap never reached) and every other candidate is a
    // proven non-qualifier: that one picture is the page's picture.
    // Capture rechecks its real dims before any quota counts.
    const possible = withSize.filter(x => Math.max(x.w || 0, x.h || 0) < minSize &&
      (x.unverifiable || !x.w || !x.h));
    if (possible.length === 1 && !withSize.some(x => Math.max(x.w || 0, x.h || 0) >= minSize)) {
      target = possible[0];
      diagPush('Pre-translate: only possible picture has unverified size — capturing to verify: ' + target.url.slice(0, 80));
    }
  }
  if (!target) {
    diagPush(`Pre-translate: ${withSize.filter(x => Math.max(x.w, x.h) >= minSize).length} qualifying pictures on ${nextUrl} (need exactly 1) — skipping.`);
    return false;
  }
  const probedTarget = target.probed || null;
  for (const x of withSize) x.probed = null; // release other probes' pixels before the job runs
  return await pretranslateImage(job, target.url, htmlBaseUrl, sourceTabId, settings, probedTarget);
}

// Translate one picture headlessly into the page cache: no tab, no pill,
// no render. Mirrors runOneImage's stages (capture -> cache -> detect ->
// blocks -> OCR -> translate + mask/inpaint -> cache write) with the
// tab-bound steps removed.

// Saved pre-translate debug stages (James 2026-12-17): pre-translate
// runs 1 page ahead in the background, so its stage outputs are saved
// here (debug mode only) keyed by the picture's Tier-1 cache key.
// When the user switches to that page and the picture serves from
// cache, runOneImage fills the normal debug tab row back with these
// payloads. Only the latest pre-translated picture is kept (evicts
// previous). Persisted in storage.local (debug mode only): Firefox
// MV3 background is a non-persistent event page and Chrome's worker
// also unloads when idle, so memory-only stages were lost while the
// user read the current page — arrival then showed cached tab only,
// no backfill (Mac FF 1.9.0). Payloads are 420px thumbs + rows, a
// few hundred KB typical; size-guarded below.
let preDebugSaved = null; // {key, pageUrl, imageUrl, at, stages:{stage:payload}, bytes}
const PRE_DEBUG_MAX_BYTES = 6 * 1024 * 1024;
const PRE_DEBUG_STORAGE_KEY = 'ctPreDebugSaved';
let preDebugPersistChain = Promise.resolve();
function persistPreDebugSaved() {
  const snapshot = preDebugSaved;
  preDebugPersistChain = preDebugPersistChain.then(async () => {
    try {
      if (snapshot) await chrome.storage.local.set({ [PRE_DEBUG_STORAGE_KEY]: snapshot });
      else await chrome.storage.local.remove(PRE_DEBUG_STORAGE_KEY);
    } catch {}
  });
  return preDebugPersistChain;
}
async function loadPreDebugSaved() {
  if (preDebugSaved) return preDebugSaved;
  try {
    const got = await chrome.storage.local.get(PRE_DEBUG_STORAGE_KEY);
    const rec = got && got[PRE_DEBUG_STORAGE_KEY];
    if (rec && typeof rec.key === 'string' && rec.stages && typeof rec.stages === 'object') {
      preDebugSaved = rec;
    }
  } catch {}
  return preDebugSaved;
}
function savePreDebugStage(stage, payload) {
  if (!preDebugSaved) return;
  let bytes = 0;
  try { bytes = JSON.stringify(payload).length; } catch { return; }
  if (preDebugSaved.bytes + bytes > PRE_DEBUG_MAX_BYTES) {
    // Over guard: keep text/rows, drop the image thumb for this stage.
    const { image, mask, crops, ...rest } = payload;
    payload = { ...rest, note: ((rest.note || '') + ' (image dropped: saved-debug size guard)').trim() };
    try { bytes = JSON.stringify(payload).length; } catch { return; }
    if (preDebugSaved.bytes + bytes > PRE_DEBUG_MAX_BYTES) return;
  }
  const old = preDebugSaved.stages[stage];
  if (old) { try { preDebugSaved.bytes -= JSON.stringify(old).length; } catch {} }
  preDebugSaved.stages[stage] = payload;
  preDebugSaved.bytes += bytes;
  persistPreDebugSaved();
}


// On a cache hit, restore saved pre-translate stages into the normal
// debug tab row if this picture is the one just pre-translated
// (James 2026-12-17). Returns true when restored. Long-ago cached
// pic (no saved stages / key mismatch): false, cached tab only.
async function restorePreDebugStages(imgEmitDebug, rgba, w, h, settings) {
  if (!settings.debugMode) return false;
  await loadPreDebugSaved();
  if (!preDebugSaved) { diagPush('Debug backfill: no saved pre-translate stages.'); return false; }
  let key;
  try { key = await buildCacheKeyTier1(rgba, w, h, settings); } catch { return false; }
  if (key !== preDebugSaved.key) {
    diagPush('Debug backfill: saved stages are for a different picture/settings (key mismatch), cached tab only.');
    return false;
  }
  const order = ['capture', 'detect', 'blocks', 'ocr', 'mask', 'translate', 'inpaint', 'render'];
  let restored = 0;
  for (const stage of order) {
    const payload = preDebugSaved.stages[stage];
    if (payload) { await imgEmitDebug(stage, payload); restored++; }
  }
  return restored > 0;
}

async function pretranslateImage(job, imageUrl, pageUrl, sourceTabId, settings, probedPixels = null) {
  const runId = job.runId;
  // Debug stages for the background run are SAVED, not shown (James
  // 2026-12-17): filled back into the normal tab row when the user
  // switches to this page and it serves from cache. Debug off: no save.
  const preEmit = (stage, payload) => {
    if (settings.debugMode) savePreDebugStage(stage,
      { ...payload, title: (payload.title || stage) + ' — pre-translate' });
  };
  const preT0 = performance.now();
  // Master switch: a job that started before the flip must not translate
  // this picture. (The entry gate in pretranslateNextPage re-reads fresh;
  // this is the backstop for a job already running.)
  if (settings && settings.extensionEnabled === false) { diagPush('Extension off — skipping pre-translate.'); return false; }
  const pxKeys = [];
  try {
    // ---- capture: worker-fetch first, background tab on 403/blocked.
    // The background tab is a real tab the host serves, so it reads
    // pictures worker-fetch cannot. Quiet: pre-translate runs in the
    // background, so no pill notice on the user's current page.
    let rgba, w, h;
    try {
      // Reuse the size probe's pixels (SW-B L5): the chosen picture
      // was already downloaded once to learn its size.
      if (probedPixels && probedPixels.rgba) ({ rgba, w, h } = probedPixels);
      else ({ rgba, w, h } = await fetchImagePixels(imageUrl, pageUrl, { sourceUrl: job.sourceUrl || '', signal: runs.get(runId)?.abortController?.signal }));
    } catch (e) {
      if (e && e.cancelled) throw e;
      // A dead link (404) or a rate-limited host (429) must not open a
      // background tab: the tab would hit the same dead/rate-limited URL.
      // Skip the candidate instead.
      if (e && e.privateBlocked) {
        diagPush('Pre-translate: private/localhost picture from a public page, skipping: ' + imageUrl.slice(0, 80));
        return false;
      }
      if (e && (e.status === 404 || e.status === 429)) {
        diagPush('Pre-translate: picture download failed, skipping (' + (e.status === 404 ? 'image link no longer exists, HTTP 404' : 'image host rate-limiting, HTTP 429') + '): ' + imageUrl.slice(0, 80));
        return false;
      }
      try {
        ({ rgba, w, h } = await fallbackCaptureViaTab(sourceTabId, imageUrl, true, job.sourceUrl || '', job.runId || null));
        diagPush('Pre-translate: download blocked, read via background tab.');
      } catch (e2) {
        diagPush('Pre-translate: picture download failed, skipping: ' + String((e2 && e2.message) || e2).slice(0, 120) +
          (e2 && e2.guardUnavailable
            ? ' — redirect could not be verified without allow-all-sites; it will translate in the foreground when opened, and this page backs off before any retry.'
            : ''));
        return false;
      }
    }
    checkCancelled(runId);
    // Actual dims recheck: declared/display size qualified it, the
    // real file may be below the minimum (SW-B L5).
    if (Math.max(w, h) < (settings.minImageSize ?? 460)) {
      diagPush('Pre-translate: picture is ' + w + 'x' + h + ', below the minimum size — skipping.');
      return false;
    }
    if (isBlankCapture(rgba)) { diagPush('Pre-translate: blank picture, skipping.'); return false; }
    diagPush('Pre-translate: picture ' + w + 'x' + h + ' ' + imageUrl.slice(0, 80));
    {
      const cs = renderScale(w, h);
      if (cs < 1) {
        const sw = Math.max(1, Math.round(w * cs)), sh = Math.max(1, Math.round(h * cs));
        rgba = resizeBilinearRGBA(rgba, w, h, sw, sh);
        w = sw; h = sh;
      }
    }
    let preUseHayai = await hayaiEffectiveUse(settings.sourceLang);
    // Round-8 HIGH C1 (pre twin): effective Distil by presence
    // before the cache lookup; missing/failed/deleted falls
    // back to Baberu, download proceeds via the wait below.
    const preDistilWanted = distilDownloadWanted(settings);
    let preUseDistil = preDistilWanted;
    if (preUseDistil) {
      const ds0 = await getModelDownloadState({ includeDistil: true, onlyGroups: ['ocr-distil'] }).catch(() => null);
      if (distilBaberuFallbackWanted({
        useDistil: true, missing: !ds0 || !!ds0.missing.length,
        deleteInProgress: modelDeleteInProgress.has('ocr-distil'),
      })) {
        preUseDistil = false;
        diagPush('Pre-translate: Distil OCR not downloaded — Japanese falls back to Baberu.');
      }
    }
    setCacheOcrEngine(settings, preUseHayai, preUseDistil);
    // Start the saved-debug record for THIS picture (evicts previous).
    // Key = Tier-1 cache key of the normalized capture, the same key
    // the switch-to-page cache hit will compute. Capture stage is
    // saved here too (after normalize, so dims match the key).
    if (settings.debugMode) {
      preDebugSaved = {
        key: await buildCacheKeyTier1(rgba, w, h, settings),
        pageUrl, imageUrl, at: Date.now(), stages: {}, bytes: 0,
      };
      preEmit('capture', { title: 'Captured page', image: await rgbaToDataURL(rgba, w, h), w, h, ms: Math.round(performance.now() - preT0) });
    }
    // ---- cache lookup: a full/Tier-1 hit means nothing (or only
    // translation) to do. A PARTIAL hit (per-stage caching) resumes
    // below with detect/OCR (and translate, when cached) skipped —
    // it must NOT report done here.
    const cacheHit = await lookupPageCache(rgba, w, h, settings, sourceTabId, 'pretranslate', imageUrl);
    let partialEntry = null, cachedTranslations = null, cachedBackend = null;
    const stageSaved = { ocr: false, inpaint: false, translate: false };
    let tier1Key = null;
    try { tier1Key = await buildCacheKeyTier1(rgba, w, h, settings); } catch { /* backstop rebuilds */ }
    if (cacheHit && cacheHit.partial) {
      partialEntry = cacheHit.entry;
      cachedTranslations = cacheHit.translations;
      cachedBackend = cacheHit.backend;
      tier1Key = cacheHit.tier1Key;
      stageSaved.ocr = true;
      if (cachedTranslations) stageSaved.translate = true;
      diagPush('Pre-translate: resuming from cached ' + (cachedTranslations ? 'OCR + translation' : 'OCR') + ' ' + imageUrl.slice(0, 80));
      preEmit('cached', {
        title: 'Cached picture — partial (resume)',
        note: cachedTranslations
          ? 'Partial cache hit: OCR + translation from cache, only mask/inpaint ran.'
          : 'Partial cache hit: OCR from cache, mask/inpaint/translate ran.',
        rows: (partialEntry.blocks || []).map((b, i) => ({ text: b.text, translation: cachedTranslations ? cachedTranslations[i] : b.translation })),
        w, h,
      });
    } else if (cacheHit) {
      // Already cached is a real done — unless the Tier-1-only path
      // produced all-empty translations, which stored nothing usable
      // and must stay retryable.
      let cachedOk = true;
      if (cacheHit.tier1Only) cachedOk = await pretranslateTier1Only(job, cacheHit.entry, cacheHit.tier1Key, settings, imageUrl);
      // Cache-hit retry lands quota debt from the failed first count.
      if (cachedOk) await flushQuotaDebt(settings, 'pre-translate').catch(() => -1);
      diagPush('Pre-translate: already cached ' + imageUrl.slice(0, 80));
      preEmit('cached', {
        title: 'Cached picture — already cached',
        note: cacheHit.tier1Only ? 'Tier-1 hit: translated from cached OCR blocks.' : 'Full cache hit: nothing to do.',
        rows: ((cacheHit.blocks || cacheHit.entry?.blocks) || []).map(b => ({ text: b.text, translation: b.translation })),
        w, h,
      });
      return cachedOk;
    }
    checkCancelled(runId);
    if (settings.sourceLang === 'auto' && !preUseHayai) diagPush('Pre-translate: Korean OCR deleted — auto falls back to Baberu.');
    if (!partialEntry || !settings.bypassInpaint) {
      const waited = await waitForModels(runId, preDistilWanted, preUseHayai, partialEntry ? ['inpaint'] : undefined,
        { sourceLang: settings.sourceLang, includeInpaint: !settings.bypassInpaint, includeBaberu: !(settings.sourceLang === 'ko' && preUseHayai) });
      if (!partialEntry && waited && ((typeof waited.useHayai === 'boolean' && waited.useHayai !== preUseHayai) ||
          (preUseDistil && waited.useDistil === false))) {
        if (typeof waited.useHayai === 'boolean') preUseHayai = waited.useHayai;
        if (preUseDistil && waited.useDistil === false) preUseDistil = false;
        setCacheOcrEngine(settings, preUseHayai, preUseDistil);
        try { tier1Key = await buildCacheKeyTier1(rgba, w, h, settings); } catch {}
      }
    }
    // Round-7 HIGH C4 (pre twin): detector/inpaint deleted
    // after the wait above — re-wait + retry the current
    // picture once, like foreground detect/inpaint and the
    // pre OCR recovery below.
    const preGroupMissing = async (group) => {
      const gs = await getModelDownloadState({ onlyGroups: [group] }).catch(() => null);
      return !!(gs && gs.missing.length);
    };
    const preRewait = async (onlyGroups) => {
      const waited = await waitForModels(runId, preDistilWanted, preUseHayai, onlyGroups,
        { sourceLang: settings.sourceLang, includeInpaint: !settings.bypassInpaint, includeBaberu: !(settings.sourceLang === 'ko' && preUseHayai) });
      if (!onlyGroups && waited && ((typeof waited.useHayai === 'boolean' && waited.useHayai !== preUseHayai) ||
          (preUseDistil && waited.useDistil === false))) {
        if (typeof waited.useHayai === 'boolean') preUseHayai = waited.useHayai;
        if (preUseDistil && waited.useDistil === false) preUseDistil = false;
        setCacheOcrEngine(settings, preUseHayai, preUseDistil);
        try { tier1Key = await buildCacheKeyTier1(rgba, w, h, settings); } catch {}
      }
    };
    // ---- detection (+ tall-image slicing). Skipped on partial resume.
    let blocks = null;
    let effSettings = settings;
    if (partialEntry) {
      blocks = partialEntry.blocks.map(b => ({ ...b }));
      if (settings.sourceLang === 'auto') {
        effSettings = { ...settings, sourceLang: partialEntry.sourceLang || detectPageLang(blocks.map(b => b.text)) || 'ja' };
      }
      for (const b of blocks) if (!b.source_lang) b.source_lang = effSettings.sourceLang;
    } else {
    let detections;
    const callPreDetect = async () => {
    if (h / w > 3.5) {
      detections = await detectSliced(rgba, w, h, settings.detectionThreshold, runId, pxKeys);
    } else {
      const pxKey = `detect:${runId}`;
      pxKeys.push(pxKey);
      await pixelPut(pxKey, rgba.buffer);
      const r = await callMlChecked(runId, { type: MSG.ML_DETECT, key: pxKey, width: w, height: h, threshold: settings.detectionThreshold, runId, recycleAfter: true });
      detections = r.boxes;
    }
    };
    try {
      await callPreDetect();
    } catch (e) {
      if (e && e.cancelled) throw e;
      if (!(await preGroupMissing('detector'))) throw e;
      diagPush('Pre-translate: detector deleted during detection — re-downloading for this picture.');
      await preRewait(undefined);
      await callPreDetect();
    }
    checkCancelled(runId);
    preEmit('detect', {
      title: `Detection — ${detections.length} boxes @ ≥${settings.detectionThreshold}`,
      boxes: detections, w, h, threshold: settings.detectionThreshold,
      image: settings.debugMode ? await rgbaToDataURL(rgba, w, h) : null,
    });
    // ---- text blocks
    blocks = buildBlocks(detections, w, h, rgba, settings);
    preEmit('blocks', {
      title: `Text blocks — ${blocks.length}`,
      blocks: blocks.map((b, i) => ({ i, text_class: b.text_class, xyxy: b.xyxy.map(v => Math.round(v)) })),
    });
    // No text: nothing to translate or cache (writePageCache refuses
    // empty blocks), and nothing to count toward the free quota.
    if (!blocks.length) { diagPush('Pre-translate: no text in ' + imageUrl.slice(0, 80)); return false; }
    // ---- OCR
    const crops = [];
    for (const [i, b] of blocks.entries()) {
      const c = cropForBlock(rgba, w, h, b.xyxy, b.bubble_xyxy);
      if (!c) continue;
      const pxKey = `ocr:${runId}:${i}`;
      pxKeys.push(pxKey);
      await pixelPut(pxKey, c.data.buffer);
      crops.push({ id: i, key: pxKey, width: c.w, height: c.h });
    }
    if (crops.length) {
      // Delete during detect (HIGH 4, pre twin): re-wait before OCR
      // and recover once on a load-time delete, exactly like the
      // foreground run — auto Baberu / Korean re-download for the
      // current picture, never the generic missing-model error.
      const rewaitHayai = async () => {
        const waited = await waitForModels(runId, preDistilWanted, preUseHayai, undefined,
          { sourceLang: settings.sourceLang, includeInpaint: !settings.bypassInpaint, includeBaberu: !(settings.sourceLang === 'ko' && preUseHayai) });
        if (waited && ((typeof waited.useHayai === 'boolean' && waited.useHayai !== preUseHayai) ||
            (preUseDistil && waited.useDistil === false))) {
          if (typeof waited.useHayai === 'boolean') preUseHayai = waited.useHayai;
          if (preUseDistil && waited.useDistil === false) preUseDistil = false;
          setCacheOcrEngine(settings, preUseHayai, preUseDistil);
          try { tier1Key = await buildCacheKeyTier1(rgba, w, h, settings); } catch {}
        }
      };
      const hayaiMissing = async () => {
        if (!preUseHayai) return false;
        const hs = await getModelDownloadState({ includeHayai: true, onlyGroups: ['ocr-hayai'] }).catch(() => null);
        return !!(hs && hs.missing.length);
      };
      // Round-5 HIGH C1 (Baberu twin): required Baberu deleted
      // during detect/pre-OCR re-waits the same way — the delete
      // aftermath re-downloads it; never the generic error.
      const baberuMissing = async () => {
        if (settings.sourceLang === 'ko' && preUseHayai) return false;
        const bs = await getModelDownloadState({ onlyGroups: ['ocr-baberu'] }).catch(() => null);
        return baberuOcrDeleteRecovery({
          includeBaberu: !(settings.sourceLang === 'ko' && preUseHayai),
          missing: !!(bs && bs.missing.length),
        });
      };
      // Distil deleted during detect: flip to Baberu before OCR.
      if (preUseDistil) {
        const ds = await getModelDownloadState({ includeDistil: true, onlyGroups: ['ocr-distil'] }).catch(() => null);
        if (distilBaberuFallbackWanted({
          useDistil: true, missing: !!(ds && ds.missing.length),
          deleteInProgress: modelDeleteInProgress.has('ocr-distil'),
        })) {
          preUseDistil = false;
          setCacheOcrEngine(settings, preUseHayai, preUseDistil);
          try { tier1Key = await buildCacheKeyTier1(rgba, w, h, settings); } catch {}
          diagPush('Pre-translate: Distil OCR deleted — Japanese falls back to Baberu for this picture.');
        }
      }
      if (await hayaiMissing() || await baberuMissing()) await rewaitHayai();
      const callPreOcr = () => callMlChecked(runId, {
        type: MSG.ML_OCR, runId, sourceLang: settings.sourceLang, useDistil: preUseDistil, useHayai: preUseHayai,
        crops: crops.map(({ id, key, width, height }) => ({ id, key, width, height })),
      });
      let r;
      try {
        r = await callPreOcr();
      } catch (e) {
        if (e && e.cancelled) throw e;
        const recovery = hayaiOcrDeleteRecovery({
          sourceLang: settings.sourceLang, useHayai: preUseHayai,
          missing: await hayaiMissing(),
        });
        const baberuRecovery = recovery === 'none' && await baberuMissing();
        // Round-8 HIGH C1 (pre Distil twin): deleted during OCR
        // load flips to Baberu, no re-wait (Baberu gated ready).
        let distilRecovery = false;
        if (preUseDistil) {
          const ds = await getModelDownloadState({ includeDistil: true, onlyGroups: ['ocr-distil'] }).catch(() => null);
          distilRecovery = distilBaberuFallbackWanted({
            useDistil: true, missing: !!(ds && ds.missing.length),
            deleteInProgress: modelDeleteInProgress.has('ocr-distil'),
          });
        }
        if (recovery === 'none' && !baberuRecovery && !distilRecovery) throw e;
        if (distilRecovery) {
          preUseDistil = false;
          setCacheOcrEngine(settings, preUseHayai, preUseDistil);
          try { tier1Key = await buildCacheKeyTier1(rgba, w, h, settings); } catch {}
          diagPush('Pre-translate: Distil OCR deleted during OCR — Japanese falls back to Baberu for this picture.');
        }
        if (recovery !== 'none' || baberuRecovery) {
          diagPush(baberuRecovery
            ? 'Pre-translate: Baberu OCR deleted during OCR — re-downloading for this picture.'
            : 'Pre-translate: Korean OCR deleted during OCR — ' +
              (recovery === 'baberu' ? 'auto falls back to Baberu for this picture.' : 're-downloading for this picture.'));
          await rewaitHayai();
        }
        r = await callPreOcr();
      }
      for (const res of r.results) {
        blocks[res.id].text = res.text;
        if (res.bad) diagPush('OCR bad block dropped (crop ' + res.id + '): ' + String(res.badText || '').slice(0, 80)); else if (res.fallbackKept) diagPush('OCR fallback failed — kept Hayai text (crop ' + res.id + ').');
      }
    }
    checkCancelled(runId);
    if (settings.debugMode) {
      const thumbs = [];
      for (const c of crops.slice(0, 40)) {
        const px = await pixelTake(c.key).catch(() => null);
        if (px) { await pixelPut(c.key, px); thumbs.push({ id: c.id, text: blocks[c.id].text, thumb: await rgbaToDataURL(new Uint8ClampedArray(px), c.width, c.height, 200) }); }
      }
      preEmit('ocr', { title: `OCR — ${crops.length} crops`, crops: thumbs });
    }
    // ---- source language
    if (settings.sourceLang === 'auto') {
      const detected = detectPageLang(blocks.map(b => b.text));
      effSettings = { ...settings, sourceLang: detected || 'ja' };
      for (const b of blocks) b.source_lang = effSettings.sourceLang;
    }
    // OCR done: save partial Tier-1 NOW (per-stage caching).
    if (tier1Key) stageSaved.ocr = await writeOcrCache(tier1Key, w, h, blocks, effSettings, settings, sourceTabId, 'replace');
    } // end fresh detect/blocks/OCR (skipped on partial resume)
    // Failover is free, not a Pro feature (2026-11-26): never gated by
    // the daily limit, so a Gemini failure always falls over to Google.
    // ---- translate + mask/inpaint in parallel; render waits for both.
    const entry = runs.get(runId);
    const abortController = (entry && entry.abortController) || new AbortController();
    const runTranslate = async () => {
      // Partial resume with cached translations: no backend call.
      if (cachedTranslations) {
        blocks.forEach((b, i) => { b.translation = cachedTranslations[i] || ''; b.backendUsed = cachedBackend || settings.translationBackend; });
        return;
      }
      // 30s aborts the CURRENT attempt so translateBlocks can fail over;
      // the 60s backstop kills a run wedged past stall (30s) + rescue
      // (20s) — the same pattern as runOneImage and pretranslateTier1Only,
      // so a hung translate cannot leave the pre-translate job unsettled
      // forever. 30s also matches the deadlineMs=30000 passed to
      // translateBlocks below.
      const TRANSLATE_TIMEOUT_MS = 30000;
      const TRANSLATE_BACKSTOP_MS = 60000;
      let timeoutId = null, backstopId = null;
      // 2.4.22 (SW-B-1): per-translate controller, like renderFromTier1 —
      // the 30s timer aborts only THIS translate. Aborting the run-shared
      // controller poisoned every later image in the run (its primary
      // backend never tried again; Google-primary runs failed outright).
      // A real run cancel still propagates via the run controller listener.
      const translateController = new AbortController();
      if (abortController.signal?.aborted) { try { translateController.abort(); } catch {} }
      else abortController.signal?.addEventListener('abort', () => { try { translateController.abort(); } catch {} }, { once: true });
      timeoutId = setTimeout(() => { try { translateController.abort(); } catch {} }, TRANSLATE_TIMEOUT_MS);
      const backstopP = new Promise((_, reject) => {
        backstopId = setTimeout(() => {
          // Abort the work too (SW-C L7): rejecting the race alone
          // left the backend call running and burning quota.
          try { translateController.abort(); } catch {}
          reject(new Error('translate timed out — the translation backend may be stuck'));
        }, TRANSLATE_BACKSTOP_MS);
      });
      // Pre-translate runs in the background — log the failover to the
      // diag log, but show no pill (the user is not on this page).
      const failoverNotice = (p) => {
        if (p && p.failoverFrom && p.failoverTo) {
          logFailoverLine(p, 'Pre-translate:');
        }
      };
      let translated;
      try {
        translated = await Promise.race([
          translateBlocks(blocks, effSettings, failoverNotice, translateController.signal, 30000, () => isCancelled(runId)),
          backstopP,
        ]);
      } finally {
        if (timeoutId) clearTimeout(timeoutId);
        if (backstopId) clearTimeout(backstopId);
      }
      blocks.forEach((b, i) => { b.translation = translated[i]; });
      // Translate done: save Tier-2 NOW (per-stage caching).
      if (tier1Key) stageSaved.translate = await writeTranslateCache(tier1Key, blocks, settings, sourceTabId);
      checkCancelled(runId);
    };
    const runMaskInpaint = async () => {
      checkCancelled(runId);
      // Skip-inpaint (Debug setting): skip LaMa entirely — the page cache gets
      // the original image, and the text renders over it.
      if (settings.bypassInpaint) {
        const inpainted = new Uint8ClampedArray(rgba);
        const finalDataUrl = await rgbaToDataURL(inpainted, w, h, Math.max(w, h));
        if (tier1Key) stageSaved.inpaint = await writeInpaintCache(tier1Key, w, h, finalDataUrl, blocks, effSettings, settings, sourceTabId, 'replace');
        return { inpainted, finalDataUrl };
      }
      // Deleted after OCR: re-wait before mask/inpaint (C4).
      if (await preGroupMissing('inpaint')) {
        diagPush('Pre-translate: inpaint model deleted — re-downloading for this picture.');
        await preRewait(['inpaint']);
      }
      const pageGray = toGrayU8(rgba, w, h);
      const { mask: fullMask, entries } = generateMask(rgba, w, h, pageGray, blocks, 5);
      preEmit('mask', {
        title: `Mask — ${entries.length} block masks`,
        mask: settings.debugMode ? await rgbaToDataURL(maskToRGBA(fullMask, w, h), w, h) : null,
      });
      const spreadMap = await readInpaintSpread();
      const mergeKey = directHandlers() ? 'wasm1' : 'gpu';
      const mergeSpread = spreadMap[mergeKey] || INPAINT_COST_SPREAD;
      const { boxes: patchBoxes } = mergeBoxesByCost(entries, {
        tileMax: directHandlers() ? TILE_MAX : 1024,
        ...(directHandlers() ? INPAINT_COST.wasm1 : INPAINT_COST.gpu),
        spread: mergeSpread,
      });
      const patches = [];
      for (const [i, pb] of patchBoxes.entries()) {
        checkCancelled(runId);
        const [x1, y1, x2, y2] = pb.map(Math.round);
        const pxKey = `inpaint:${runId}:${i}`;
        const maskKey = `inpaint-mask:${runId}:${i}`;
        pxKeys.push(pxKey, maskKey);
        await pixelPut(pxKey, cropRGBA(rgba, w, x1, y1, x2, y2).data.buffer);
        const maskData = cropMask1(fullMask, w, x1, y1, x2, y2);
        await pixelPut(maskKey, maskData.buffer);
        patches.push({ id: i, x: x1, y: y1, key: pxKey, maskKey, maskData, width: x2 - x1, height: y2 - y1 });
      }
      const inpainted = new Uint8ClampedArray(rgba);
      if (patches.length) {
        const wirePatches = patches.map(({ id, key, maskKey, width, height }) => ({ id, key, maskKey, width, height }));
        let r;
        let gpuDowngraded = false;
        const callPreInpaintMl = async () => {
        if (directHandlers() && !gpuDowngraded && gpuInpaintAllowed() && typeof navigator !== 'undefined' && navigator.gpu) {
          try {
            r = await runGpuInpaint({
              runId, patches: wirePatches,
              onProgress: () => {},
              diag: diagPush,
              isCancelled: () => isCancelled(runId),
            });
          } catch (e) {
            checkCancelled(runId);
            if (await preGroupMissing('inpaint')) throw e; // delete, not GPU failure
            gpuDowngraded = true;
            if (e && e.gpuSkipped) {
              // Worker start/import failure or queued-job skip (2026-12-14
              // audit): not a GPU failure — never mark GPU dead for it.
              diagPush('Pre-translate: Inpaint skipped GPU (' + String((e && e.message) || e).slice(0, 80) + '), using WASM.');
            } else {
              diagPush('Pre-translate: Inpaint fell back to WASM (GPU failed: ' + String((e && e.message) || e).slice(0, 80) + ').');
              markGpuInpaintDead().catch(() => {});
            }
            r = await callMlChecked(runId, { type: MSG.ML_INPAINT, runId, patches: wirePatches, recycleAfter: true });
          }
        } else if (!directHandlers() && !gpuDowngraded && gpuInpaintAllowed()) {
          try {
            r = await runChromeGpuInpaint({
              runId, patches: wirePatches,
              onProgress: () => {},
              diag: diagPush,
              isCancelled: () => isCancelled(runId),
            });
          } catch (e) {
            checkCancelled(runId);
            if (await preGroupMissing('inpaint')) throw e; // delete, not GPU failure
            if (e && e.gpuSkipped) {
              diagPush('Pre-translate: Inpaint skipped GPU (' + String((e && e.message) || e).slice(0, 80) + '), using WASM.');
              r = await callMlChecked(runId, { type: MSG.ML_INPAINT, runId, patches: wirePatches, recycleAfter: true });
            } else {
              gpuDowngraded = true;
              diagPush('Pre-translate: Inpaint fell back to WASM (GPU failed: ' + String((e && e.message) || e).slice(0, 80) + ').');
              markGpuInpaintDead().catch(() => {});
              r = await callMlChecked(runId, { type: MSG.ML_INPAINT, runId, patches: wirePatches, recycleAfter: true });
            }
          }
        } else {
          r = await callMlChecked(runId, {
            type: MSG.ML_INPAINT, runId,
            patches: wirePatches, recycleAfter: true,
          });
        }
        };
        try {
          await callPreInpaintMl();
        } catch (e) {
          // Delete during inpaint load: re-wait, retry once.
          if (e && e.cancelled) throw e;
          if (!(await preGroupMissing('inpaint'))) throw e;
          diagPush('Pre-translate: inpaint model deleted during inpaint — re-downloading for this picture.');
          await preRewait(['inpaint']);
          await callPreInpaintMl();
        }
        for (const res of r.results) {
          const p = patches[res.id];
          pxKeys.push(res.key);
          const buf = await pixelTake(res.key);
          pasteMaskedRGBA(inpainted, w,
            { data: new Uint8ClampedArray(buf), w: p.width, h: p.height },
            { data: p.maskData, w: p.width, h: p.height },
            p.x, p.y);
        }
      }
      // Inpaint done: encode + save complete Tier-1 NOW.
      const finalDataUrl = await rgbaToDataURL(inpainted, w, h, Math.max(w, h));
      if (tier1Key) stageSaved.inpaint = await writeInpaintCache(tier1Key, w, h, finalDataUrl, blocks, effSettings, settings, sourceTabId, 'replace');
      return { inpainted, finalDataUrl };
    };
    const [, inpaintOut] = await Promise.all([runTranslate(), runMaskInpaint()]);
    const inpainted = inpaintOut.inpainted;
    // Round9 B1: both stage saves landed = cache proven = work
    // done. Persist quota debt NOW, awaited, before the cancel
    // check — cancel/death here counted zero and the cached
    // picture then served free. Same entry (incognito hashed in
    // pro.js) rides the count below, distinct-once.
    let quotaEntryPre = null;
    let quotaDebtPre = false;
    if (stageSaved.inpaint === true && stageSaved.translate === true &&
        blocks.some(b => typeof b.translation === 'string' && b.translation.trim())) {
      quotaEntryPre = { key: imageUrl, w, h, incognito: await isIncognitoTab(sourceTabId) };
      await recordQuotaDebt([quotaEntryPre], settings);
      quotaDebtPre = true;
    }
    checkCancelled(runId);
    preEmit('translate', {
      title: `Translation — ${BACKEND_LABEL[blocks[0]?.backendUsed || settings.translationBackend] || settings.translationBackend}`,
      rows: blocks.map(b => ({ text: b.text, translation: b.translation })),
    });
    preEmit('inpaint', {
      title: 'Inpainted page (mask applied)',
      image: settings.debugMode ? await rgbaToDataURL(inpainted, w, h) : null,
    });
    // ---- backstop cache write (no render): stages already saved
    // themselves; retry only a failed stage save.
    const finalDataUrl = inpaintOut.finalDataUrl || await rgbaToDataURL(inpainted, w, h, Math.max(w, h));
    let cacheProvenPre = stageSaved.inpaint === true && stageSaved.translate === true;
    if (!cacheProvenPre) {
      cacheProvenPre = (await writePageCache(rgba, w, h, finalDataUrl, blocks, effSettings, settings, sourceTabId, 'replace',
        { inpaint: stageSaved.inpaint !== true, translate: stageSaved.translate !== true })) === true;
    }
    // All-empty translations are not a usable translation: writePageCache
    // kept Tier-1 but stored no Tier-2, so the next visit re-translates.
    // Charging quota for it took 1 of the free 40 for work that produced
    // nothing, and marking the page done blocked the retry. Neither.
    const hasTranslation = blocks.some(b => typeof b.translation === 'string' && b.translation.trim());
    // Backstop write just proved the cache: same debt, same
    // moment, before the cancel check (round9 B1).
    if (hasTranslation && cacheProvenPre && !quotaDebtPre) {
      quotaEntryPre = { key: imageUrl, w, h, incognito: await isIncognitoTab(sourceTabId) };
      await recordQuotaDebt([quotaEntryPre], settings);
      quotaDebtPre = true;
    }
    checkCancelled(runId); // cancelled/superseded pre: debt above already landed
    let quotaCountedPre = false;
    if (hasTranslation && !cacheProvenPre) { diagPush('Pre-translate: cache write not proven, not counting quota: ' + imageUrl.slice(0, 80)); return false; }
    if (hasTranslation && cacheProvenPre) { quotaCountedPre = (await countQuotaLogged([quotaEntryPre || { key: imageUrl, w, h, incognito: true /* round12 B2: fail closed */ }], settings, 'pre-translate')) >= 0; if (!quotaCountedPre) return false; }
    if (!hasTranslation) {
      diagPush('Pre-translate: all translations empty, not counting quota: ' + imageUrl.slice(0, 80));
      return false;
    }
    diagPush('Pre-translate: done ' + imageUrl.slice(0, 80));
    preEmit('render', {
      title: 'Pre-translate done — cached, no render',
      note: 'Next visit renders from cache. Total pre-translate time below.',
      ms: Math.round(performance.now() - preT0),
      image: settings.debugMode ? await rgbaToDataURL(inpainted, w, h) : null,
    });
    preEmit('diaglog', { title: 'Diagnostic log', log: diagLogBuf.join('\n') });
    // Freemium: one newly translated image against the free daily limit.
    // Pro users are not counted. Distinct images only — a re-translation
    // of the same URL is free. One image counts as one, whatever its
    // height (long strips are 1:1). Pre-translate only runs when it is
    // on, so a Pro feature is always on here, but the gate keeps the
    // rule in one place (anyProFeatureOn).
    if (!quotaCountedPre && (await countQuotaLogged([quotaEntryPre || { key: imageUrl, w, h, incognito: true /* round12 B2: fail closed */ }], settings, 'pre-translate')) < 0) return false;
    return true;
  } finally {
    for (const k of pxKeys.splice(0)) await pixelDrop(k);
  }
}

// Tier-1 hit, Tier-2 miss: translate the OCR'd blocks only, store Tier-2.
async function pretranslateTier1Only(job, tier1Entry, tier1Key, settings, imageUrl) {
  const runId = job.runId;
  checkCancelled(runId);
  const blocks = tier1Entry.blocks.map(b => ({ ...b }));
  let effSettings = settings;
  if (settings.sourceLang === 'auto') {
    const resolved = tier1Entry.sourceLang || detectPageLang(blocks.map(b => b.text));
    effSettings = { ...settings, sourceLang: resolved || 'ja' };
  }
  // Failover is free, not a Pro feature (2026-11-26): never gated by
  // the daily limit, so a Gemini failure always falls over to Google.
  const entry = runs.get(runId);
  const abortController = (entry && entry.abortController) || new AbortController();
  // 30s aborts the current attempt so translateBlocks can fail over; the
  // 60s backstop kills a run wedged past stall (30s) + rescue (20s) — the
  // same pattern as runOneImage and pretranslateImage, so a hung translate
  // cannot leave the pre-translate job unsettled forever.
  const TRANSLATE_TIMEOUT_MS = 30000;
  const TRANSLATE_BACKSTOP_MS = 60000;
  let timeoutId = null, backstopId = null;
  // 2.4.22 (SW-B-1): per-translate controller, like renderFromTier1 —
  // the 30s timer aborts only THIS translate (see pretranslateImage).
  const translateController = new AbortController();
  if (abortController.signal?.aborted) { try { translateController.abort(); } catch {} }
  else abortController.signal?.addEventListener('abort', () => { try { translateController.abort(); } catch {} }, { once: true });
  timeoutId = setTimeout(() => { try { translateController.abort(); } catch {} }, TRANSLATE_TIMEOUT_MS);
  const backstopP = new Promise((_, reject) => {
    backstopId = setTimeout(() => {
      try { translateController.abort(); } catch {}
      reject(new Error('translate timed out — the translation backend may be stuck'));
    }, TRANSLATE_BACKSTOP_MS);
  });
  // Pre-translate runs in the background — log the failover to the diag
  // log, but show no pill (the user is not on this page).
  const failoverNotice = (p) => {
    if (p && p.failoverFrom && p.failoverTo) {
      logFailoverLine(p, 'Pre-translate:');
    }
  };
  let translated;
  try {
    translated = await Promise.race([
      translateBlocks(blocks, effSettings, failoverNotice, translateController.signal, 30000, () => isCancelled(runId)),
      backstopP,
    ]);
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
    if (backstopId) clearTimeout(backstopId);
  }
  checkCancelled(runId);
  // All-empty translations stored nothing usable (the Tier-2 put below
  // is skipped for exactly that reason) — charging quota for them took
  // 1 of the free 40 for no translation. Count only a real result,
  // and report not-done so the page stays retryable.
  const hasTranslation = Array.isArray(translated) && translated.some(t => typeof t === 'string' && t.trim());
  if (blocks.some(b => b && b.partialTranslation)) {
    diagPush('Pre-translate: partial translation — not caching/counting, foreground will retry: ' + imageUrl.slice(0, 80));
    return false;
  }
  let tier2Saved = !hasTranslation;
  try {
    // 2.3.6: never store an all-empty tier-2 entry — it would count as
    // a hit (an empty array is truthy) and re-render the original.
    if (hasTranslation) {
      // Key by the backend that REALLY produced the text, like
      // writePageCache — failover output under the selected backend's
      // key would be served as its work after recovery (audit M13).
      const actualBackend = blocks.find(b => b && b.backendUsed)?.backendUsed;
      // Proof only when the put stored: a skipped write (cache
      // disabled / oversize) refuses quota below, like the full
      // pre path — counting it charged for nothing cached.
      tier2Saved = (await pageCachePut(buildCacheKeyTier2(tier1Key, settings, actualBackend), {
        translations: translated,
        targetLang: settings.targetLang,
        backend: actualBackend || settings.translationBackend,
        intendedBackend: settings.translationBackend,
      })) === true;
    }
  } catch (e) {
    diagPush('Pre-translate tier-2 cache write failed: ' + String((e && e.message) || e).slice(0, 120));
  }
  if (hasTranslation && !tier2Saved) return false;
  if (!hasTranslation) {
    diagPush('Pre-translate: all translations empty, not counting quota: ' + imageUrl.slice(0, 80));
    return false;
  }
  // Round9 B1: Tier-2 proven above — debt now, awaited, before
  // the cancel check/count. Source tab names incognito (hashed
  // in pro.js); same entry rides the count, distinct-once.
  const quotaEntryPre1 = { key: imageUrl, w: tier1Entry.width, h: tier1Entry.height,
    incognito: await isIncognitoTab((job && job.sourceTabId != null) ? job.sourceTabId : (runs.get(runId)?.sourceTabId)) };
  await recordQuotaDebt([quotaEntryPre1], settings);
  checkCancelled(runId); // cancelled/superseded pre: debt above already landed
  // Freemium: one newly translated image against the free daily limit
  // (SC-7) — same as the full pre-translate path. Distinct images only.
  if ((await countQuotaLogged([quotaEntryPre1], settings, 'pre-translate')) < 0) return false;
  return true;
}

async function runPipeline(tabId, opts = {}) {
  const manualSrc = opts.srcUrl || null;
  const runId = opts.runId || ('run-' + Date.now().toString(36) + '-' + (runSeq++) + '-' + Math.random().toString(36).slice(2, 8));
  // AbortController for in-flight translation fetches — aborted on cancel so
  // a 50-block translate doesn't keep burning quota after the user cancelled.
  const abortController = new AbortController();
  // Live page address the run started on, when the trigger knew it
  // (auto trigger URL, orphan-resume original page). Sent with
  // RUN_STARTED and every render so the page can refuse to paint this
  // run's translation after an SPA navigation. Absent on manual paths
  // whose only URL is the possibly-stale tab object — there the page
  // stamps its own location when RUN_STARTED arrives, which is truth;
  // a stale worker-side URL would refuse honest renders.
  const runPageUrl = (typeof opts.pageUrl === 'string' && opts.pageUrl) ? opts.pageUrl : '';
  const priorRun = runs.get(runId);
  runs.set(runId, { cancelled: !!(priorRun && priorRun.cancelled), tabId: opts.drivePre ? null : tabId, sourceTabId: tabId, drivePre: !!opts.drivePre, abortController, startedAt: Date.now(), lastProgressAt: Date.now(), pageUrl: runPageUrl, picId: (typeof drivePicId === 'function') ? (drivePicId(manualSrc || '') || drivePicId(drivePicFromClaimUrl(runPageUrl || ''))) : '', seq: ++runSeq, auto: !!opts.auto });
  // Provisional pre-inventory claim preempt: a manual run supersedes a
  // pending auto claim on this tab before it reaches inventory.
  // maybeAutoStart re-checks its claim before starting, so deleting it
  // here actually stops that auto start (it used to proceed and cancel
  // this manual run).
  // Only a claim for the manual run's OWN page/picture is preempted.
  // A delayed manual start (grant prompt, cancel await) must not
  // delete a newer flip claim for a different page/picture: that
  // claim queues behind this run and drains when it finishes.
  // manualPageUrl is the page the user acted on, never the tab's
  // current URL (which may already be the flipped-to page).
  const manualPageUrl = (typeof opts.manualPageUrl === 'string') ? opts.manualPageUrl : '';
  if (!opts.auto && typeof autoStartPending !== 'undefined') {
    const claim = autoStartPending.get(tabId);
    if (claim) {
      const idOf = (u) => (typeof navIdentityOf === 'function') ? navIdentityOf(u || '') : String(u || '');
      const claimPicId = (typeof drivePicId === 'function') ? drivePicId(drivePicFromClaimUrl(claim.url || '')) : '';
      const manualPicId = (typeof drivePicId === 'function') ? drivePicId(manualSrc || '') : '';
      if ((manualPageUrl && idOf(claim.url) === idOf(manualPageUrl)) ||
          (manualPicId && claimPicId && manualPicId === claimPicId)) {
        autoStartPending.delete(tabId);
        diagPush('Manual run preempted a provisional auto-translate claim on this tab.');
      }
    }
  }
  // A foreground run just started — gray out the right-click send item
  // (it is global, so it grays out on every tab until the run ends).
  refreshContextMenuEnabled();
  // Run footer numbers — function scope, so the catch block can log the
  // run footer on failure/cancel too. A let/const declared inside the try
  // is invisible to the catch (that was a ReferenceError: the footer
  // crashed instead of logging). runTotal/runAlreadyDone match the run
  // header; doneImgs counts the pictures translated in this run.
  let runTotal = 0, runAlreadyDone = 0;
  let pipeRef = null; // pipelined queue state, for footer totals (SW-C M5)
  let forceLoadPartial = false; // hidden-tab partial force-load; function scope so the catch can read it
  const diagProgressFailsAtStart = (typeof diagProgressFails !== 'undefined') ? diagProgressFails : 0;
  const doneImgs = [];
  // Finished pictures that count toward the free daily quota (auto runs
  // only — see countFinishedQuota below). Function scope, like doneImgs,
  // so the catch can count a partial run's finished pictures too: a run
  // that finished 5 pictures and then threw used to count 0.
  const doneCountEntries = [];
  let noTextImgs = 0; // pictures that finished with no detectable text (SW-B-4)
  let settledNew = 0; // pictures newly marked no-text/failed this run (continuation progress)
  let translationPartialImgs = 0; // pictures rendered partial (some bubbles failed) this run
  let doneUntranslated = 0; // pictures done this run that were untranslated at pick (continuation progress; a manual re-run of an already-translated picture is not progress toward a lazy tail)
  // 2.1.20: show the persisted bench trace at the top of this run's log,
  // so one paste shows the full bench history (trigger, start, saves)
  // even after a worker restart wiped the in-memory lines.
  // 2.1.29: replay only the last 10 real lines (was 30), filter out the
  // retired lines, and trim the stored list to the last 5 real lines at
  // run start so the old noise is purged from storage, not just hidden.
  try {
    chrome.storage.local.get('benchTrace').then((saved) => {
      const arr = (saved && Array.isArray(saved.benchTrace)) ? saved.benchTrace : [];
      const kept = arr.filter((e) => e && !benchTraceIsRetired(e.line));
      const trimmed = kept.slice(-5);
      if (trimmed.length !== arr.length) {
        try { chrome.storage.local.set({ benchTrace: trimmed }); } catch {}
      }
    }).catch(() => {});
  } catch {}
  // Auto-resume needs the page address (same-page check) and the resume
  // count (loop guard) in the run record. Read the tab URL now, at run start.
  let runTabUrl = '';
  // Round12 B2: fail CLOSED. A failed tabs.get used to leave
  // runIncognito false, so an incognito run's quota entry
  // persisted the plain picture URL instead of its hash.
  // isIncognitoTab is the fail-closed probe (uninspectable =
  // incognito); a proven normal tab still reads false.
  let runIncognito = true;
  try {
    const t0 = await chrome.tabs.get(tabId).catch(() => null);
    runTabUrl = runPageUrl || (t0 && t0.url) || '';
    runIncognito = t0 ? !!t0.incognito : await isIncognitoTab(tabId);
  } catch { runIncognito = true; }
  // Stamp the run's page on its entry (manual runs carry no
  // pageUrl): a page flip during this run is then provable, so
  // maybeAutoStart queues the flipped-to page instead of losing
  // it to 'live-own' — and a same-page duplicate still never queues.
  { const entry = runs.get(runId); if (entry && runTabUrl) entry.tabUrl = runTabUrl; }
  if (!opts.auto && !opts.drivePre && typeof clearPendingForManual === 'function') {
    clearPendingForManual(tabId, manualPageUrl, (typeof drivePicId === 'function') ? (drivePicId(manualSrc || '') || drivePicId(drivePicFromClaimUrl(runPageUrl || ''))) : '');
  }
  // Pre-translate source for a finished run, manual included: a
  // manual Drive picture names itself by file id (tab URL is the
  // folder), so next-picture discovery starts from the right file.
  const preSourceFor = (url) => {
    const u = url || runTabUrl || '';
    const picId = (typeof drivePicId === 'function') ? drivePicId(manualSrc || '') : '';
    if (picId && /drive\.google\.com/.test(u) && !u.includes('#pic=')) {
      return u + '#pic=' + encodeURIComponent(manualSrc);
    }
    return u;
  };
  // Pre-translate trigger for auto AND manual finishes: a manual
  // Drive picture is the proven source for next-picture discovery
  // (grid manual included — no open preview needed).
  const triggerPretranslate = (url) => {
    if (opts.drivePre || opts.cacheOnlyAuto || !settings) return;
    try {
      const manualPicId = manualSrc ? drivePicId(manualSrc) : '';
      pretranslateNextPage(tabId, preSourceFor(url), settings, manualPicId ? { manualPicId } : {});
    } catch {}
  };
  const quotaKeyFor = (img) => {
    if (typeof drivePicId !== 'function') return (img && img.src) || '';
    const imgId = drivePicId((img && img.src) || '');
    if (imgId) return 'https://lh3.googleusercontent.com/u/0/d/' + imgId;
    // Run-level Drive id only for the single viewer/manual picture it
    // names (token src with no file id) — never for every image in a run.
    const runIdForPic = drivePicId(manualSrc || '') || drivePicId(drivePicFromClaimUrl(runPageUrl || ''));
    if (runIdForPic && (manualSrc || (img && img.frameId != null))) return 'https://lh3.googleusercontent.com/u/0/d/' + runIdForPic;
    if (img && img.frameId != null && typeof driveViewerFrames !== 'undefined') {
      const rec = driveViewerFrames.get(tabId);
      if (rec && typeof rec === 'object' && rec.frameId === img.frameId && rec.picId) return 'https://lh3.googleusercontent.com/u/0/d/' + rec.picId;
    }
    return (img && img.src) || '';
  };
  if (!opts.drivePre) persistRunRecord(runId, tabId, 'capture', {
    resumes: opts.resume ? (opts.resumeCount || 0) + 1 : 0,
    degraded: !!opts.degraded,
    url: runTabUrl,
    auto: !!opts.auto,
    pageUrl: runPageUrl,
    srcUrl: manualSrc || '',
    uid: opts.uid || '',
    scope: manualSrc ? 'picture' : 'page',
  }); // FIX1: see helpers above.
  const timings = {};
  const pipelineT0 = performance.now(); // overall wall-clock for this run
  const pxKeys = []; // IDB pixel-bus keys created this run; dropped in finally
  let result;
  // Settings for this run. Declared here (not inside the try) so the
  // catch below can read it: a const inside try is block-scoped to try
  // and referencing it in catch throws 'settings is not defined'.
  let settings = null;
  // Freemium counting, one place for the success and partial-failure
  // paths. ONLY auto-translate finished pictures count: manual
  // translate (popup, pill, menu, grant re-run) is free and unlimited,
  // always — that is the promise in the support modal ("Manual
  // translate is still FREE"). The old gate counted any run while a
  // Pro feature was on, so 40 manual pictures silently exhausted the
  // auto quota. Pre-translate counts at its own sites. Entries are
  // spliced out so the two paths can never double-count, and cache
  // serves never enter the list (see the per-image loop).
  const countFinishedQuota = async () => {
    if (!opts.auto || !settings || !doneCountEntries.length) return;
    // Swept wedged run (re-audit M1): it counts no quota at all.
    // Its replacement owns the page now and either cache-serves
    // these pictures (free) or redoes and counts them itself;
    // counting here too is the double-count the sweep exists to
    // prevent. An ordinary user cancel has no tombstone and its
    // finished pictures still count in the catch below.
    if (typeof sweptRunTombstones !== 'undefined' && sweptRunTombstones.has(runId)) return;
    if (proIsActive(settings) || !anyProFeatureOn(settings)) {
      // Log the skip once and drop the entries: countFinishedQuota runs
      // on both success and catch paths, and keeping the entries would
      // log the same skip twice.
      diagPush('Quota: not counted (auto) — ' + (proIsActive(settings) ? 'Pro active.' : 'auto/pre-translate both off.'));
      doneCountEntries.splice(0, doneCountEntries.length);
      return;
    }
    // Splice only AFTER the write lands: splicing first meant a storage
    // throw lost the count silently (the catch-path retry saw an empty
    // list) and turned a successful run into a reported failure. On a
    // throw the entries stay for the catch-path call to retry, the
    // failure is logged, and the run result is untouched.
    const entries = doneCountEntries.slice();
    try {
      const counted = await addProUsageForImages(entries, (r) => {
        if (r.added > 0) diagPush('Quota: +' + r.added + ' counted (auto), today ' + r.total + '/' + PRO_FREE_DAILY_LIMIT + '.');
        else diagPush('Quota: not counted (auto) — ' + (r.reason || 'unknown')
          + (Number.isFinite(r.total) ? ', today ' + r.total + '/' + PRO_FREE_DAILY_LIMIT : '') + '.');
      });
      if (counted >= 0) doneCountEntries.splice(0, entries.length);
      else diagPush('Quota count write failed — entries kept for retry.');
    } catch (e) {
      diagPush('Quota count write failed (' + entries.length + ' picture(s) not counted yet): ' + String((e && e.message) || e).slice(0, 120));
    }
  };
  // Record one finished picture's quota entry AND persist it as
  // pending debt right now (round7 B3): doneCountEntries alone is
  // memory-only, so a worker death before countFinishedQuota lost
  // the count and the cache-served retry was free forever. The
  // debt flushes distinct-once on the next count/gate, so the
  // run-end count landing first never double-counts. Auto only —
  // manual never counts and never persists debt — and only when
  // the count would apply (not Pro, a Pro feature on), matching
  // countFinishedQuota's gate. Incognito keys are hashed inside
  // recordPendingProUsage before anything is stored.
  const pushDoneCountEntry = (img) => {
    const entry = { key: quotaKeyFor(img), w: img.w, h: img.h, incognito: runIncognito };
    doneCountEntries.push(entry);
    if (opts.auto && settings && !proIsActive(settings) && anyProFeatureOn(settings) &&
        typeof recordPendingProUsage === 'function') {
      return recordPendingProUsage([entry]).catch(() => {});
    }
    return null;
  };
  try {
    // 2.2.12: getSettings() lives inside the try now. It used to run before
    // the try, so a throw leaked the run record (persisted above) and the
    // runs-map entry — orphan recovery could later auto-resume a run that
    // never started.
    settings = await getSettings();
    // Master switch (popup header): when the extension is off, nothing
    // runs — no auto, no manual, no grant re-run, no resume. Silent: no
    // error pill, no quota count (nothing finished). Returns like a quiet
    // cancel, so the auto handler and the context-menu path take no
    // failure path (no warn, no dedupe clear, no 403 fallback).
    if (settings.extensionEnabled === false) {
      diagPush('Extension off — skipping run.');
      result = { runId, ok: false, cancelled: true, skipped: 'disabled' };
      return result;
    }
    // Land quota debt from an earlier failed count write before any
    // cache serve in this run can make that picture free forever.
    await flushQuotaDebt(settings, 'quota-debt').catch(() => -1);
    // 2.4.31 (R6): snapshot the Distil test flag ONCE for this run —
    // the wait, the download-all, and the post-wait re-check below all
    // use this one value, and the OCR engine choice
    // (settings.ocrDistilTest) is the same run-start snapshot, so
    // toggling the test mid-run cannot flip the gate.
    const runDistilWanted = distilDownloadWanted(settings); // ja+test only
    // Round-8 HIGH C1: effective Distil is decided by presence
    // at run start, BEFORE the cache lookup — missing/failed/
    // deleted Distil falls back to Baberu for the whole run
    // (cache key included) while its download proceeds in the
    // background via ensureModels; the next run uses Distil
    // once present. Never a required gate, like the popup.
    let runUseDistil = runDistilWanted;
    if (runUseDistil) {
      const ds0 = await getModelDownloadState({ includeDistil: true, onlyGroups: ['ocr-distil'] }).catch(() => null);
      if (distilBaberuFallbackWanted({
        useDistil: true, missing: !ds0 || !!ds0.missing.length,
        deleteInProgress: modelDeleteInProgress.has('ocr-distil'),
      })) {
        runUseDistil = false;
        diagPush('Distil OCR not downloaded — Japanese falls back to Baberu for this run.');
      }
    }
    let runUseHayai = await hayaiEffectiveUse(settings.sourceLang);
    setCacheOcrEngine(settings, runUseHayai, runUseDistil);
    if (settings.sourceLang === 'auto' && !runUseHayai) diagPush('Korean OCR deleted — auto falls back to Baberu.');
    if (opts.degraded) {
      // Degraded resume after an ML death: skip inpaint only. Distil
      // (31MB) stays — dropping it forced Baberu (122MB), a bigger peak.
      settings = { ...settings, bypassInpaint: true };
      diagPush('Degraded resume: inpaint off for this run, smallest OCR kept (low-memory safety).');
    }
    // A run starting before the startup GPU-dead load landed would
    // retry a known-dead GPU (SW-A L1 remainder). The load is one
    // storage read, already in flight since worker start.
    try { await loadGpuInpaintDead(); } catch {}
    keepAliveStart(runId); // FIX2: hold the background alive for this run only; released in finally.
    // ML worker warm-up (item 6, 2026-11-26 — James: start it from the
    // beginning of the whole pipeline): on Firefox the ML worker is only
    // started lazily at the first ML call (the LaMa preload below), and
    // its 5s ready wait can kill a slow worker before it finishes
    // loading. Start it here, at run start, so it warms up during the
    // model wait + capture + inventory instead. Fire-and-forget — the run
    // never waits for it; the first ML call still waits up to 5s for
    // ready as before. No-op on Chrome (no worker there).
    warmUpMlWorker();
    // Show the pill at once (1%): before this, a cache-hit run showed
    // nothing for seconds (waitForModels + capture) and then jumped
    // 2% -> 100%, so the user thought it was stuck. The pill must
    // appear the moment the run starts.
    try { setProgress(runId, 'capture', 0.01); } catch { /* pill is best-effort */ }
    // B2 (2.4.30): tell the page this run is current BEFORE the model wait.
    // The content script only accepts progress/error from latestRunId, and
    // latestRunId is set by RUN_STARTED — which used to arrive only after
    // waitForModels + LaMa preload + ML_DIAG + join. On a tab whose script
    // already ran a previous run, every early tick (capture 1%, model
    // download) and the run's error were dropped, so a failing run showed
    // nothing at all. This send is best-effort: it fails silently when the
    // script is not injected yet, and the ping below still checks that.
    if (!opts.drivePre) { try { const p = chrome.tabs.sendMessage(tabId, { type: MSG.RUN_STARTED, runId, auto: !!opts.auto, ...(runPageUrl ? { pageUrl: runPageUrl } : {}) }); if (p && p.catch) p.catch(() => {}); } catch {} }
    // Auto-download (2.2.2): if the models are not here yet (install
    // download still going, or it never ran), fetch them now and wait,
    // showing progress in the pill, instead of failing the run.
    // 2.4.30 (R2): the model wait is LAZY — it runs on first ML use, in
    // runOneImage, AFTER the page-cache lookup. A cache serve needs no
    // ML, so a run that is a full cache hit must not wait for models
    // (on a page revisited while models are still downloading, the old
    // eager wait held the pill hostage before the cached translation
    // could render). The gate itself is unchanged: 2.2.19 still holds —
    // no ML call runs before the wait, and a post-wait re-check fails
    // the run instead of letting ML touch a missing model. The wait and
    // the one-time ML prep below run once per run (modelsReady /
    // mlPrepped), on the first picture that actually needs ML. A wait
    // failure is sticky (modelsError) — the per-image loop continues to
    // the next picture on a throw, and without it every picture would
    // re-wait instead of failing fast with the same error.
    let modelsReady = false, modelsError = null, cacheEngineFlipped = false;
    let modelsHayaiDeleteGen = hayaiDeleteGeneration;
    let modelsBaberuDeleteGen = baberuDeleteGeneration;
    let modelsDetectorDeleteGen = detectorDeleteGeneration;
    let modelsInpaintDeleteGen = inpaintDeleteGeneration;
    let modelsDistilDeleteGen = distilDeleteGeneration;
    let inpaintReady = false, inpaintError = null;
    // onlyInpaint: partial-cache resume (OCR cached) needs only the
    // inpainter — gating it on the OCR model blocked a cached picture
    // behind a deleted/missing OCR download it will never use.
    async function ensureModels(onlyInpaint = false) {
      // Hayai deleted mid-run, after modelsReady: the cached flag
      // would send OCR to a deleted model and the offscreen load
      // throws generic "not in local cache". Re-check per picture
      // AND again before the current picture's OCR (full pictures
      // only — a partial resume never OCRs): the opt-out read, or
      // a delete generation newer than the ready stamp (a Korean
      // delete clears its opt-out and re-downloads, so the opt-out
      // alone reads clean while the bytes are still missing).
      // Missing Hayai drops back into the wait below: auto falls
      // back to Baberu there, explicit Korean re-downloads (or
      // fails clearly) — for the CURRENT picture, not the next.
      // Round-8 HIGH C2: the re-check also runs behind a sticky
      // modelsError — auto + Hayai wait failed, then the user
      // deleted Hayai: the ready-only check never ran, the
      // sticky presence re-check below kept throwing on the
      // missing Hayai, and Baberu fallback never happened.
      // Auto flips to Baberu here (cache engine included) and
      // clears the sticky error into the wait below; explicit
      // Korean clears it into the re-download wait.
      if (!onlyInpaint && (modelsReady || modelsError) && runUseHayai &&
          (settings.sourceLang === 'auto' || settings.sourceLang === 'ko') &&
          (hayaiDeleteGeneration !== modelsHayaiDeleteGen ||
           await hayaiDeletedOptOut())) {
        const hs = await getModelDownloadState({ includeHayai: true, onlyGroups: ['ocr-hayai'] }).catch(() => null);
        if (hs && hs.missing.length) {
          modelsReady = false;
          modelsError = null;
          if (settings.sourceLang === 'auto') {
            runUseHayai = false;
            setCacheOcrEngine(settings, runUseHayai, runUseDistil);
            cacheEngineFlipped = true;
            diagPush('Korean OCR deleted — auto falls back to Baberu for the current picture.');
          } else {
            diagPush('Korean OCR deleted mid-run — re-checking models for the current picture.');
          }
        } else if (hs) {
          modelsHayaiDeleteGen = hayaiDeleteGeneration; // delete + re-download already done
          if (modelsError) { modelsError = null; modelsReady = false; }
        }
      }
      // Round-8 HIGH C1 (Distil twin): deleted mid-run under
      // ja+test — flip to Baberu for the current picture.
      // Baberu was in the ja gate, so modelsReady stands; a
      // sticky error from another model also stands (the
      // sticky re-check below excludes Distil).
      if (!onlyInpaint && runUseDistil &&
          (distilDeleteGeneration !== modelsDistilDeleteGen ||
           modelDeleteInProgress.has('ocr-distil'))) {
        const ds = await getModelDownloadState({ includeDistil: true, onlyGroups: ['ocr-distil'] }).catch(() => null);
        if (distilBaberuFallbackWanted({
          useDistil: true, missing: !!(ds && ds.missing.length),
          deleteInProgress: modelDeleteInProgress.has('ocr-distil'),
        })) {
          runUseDistil = false;
          setCacheOcrEngine(settings, runUseHayai, runUseDistil);
          cacheEngineFlipped = true;
          diagPush('Distil OCR deleted — Japanese falls back to Baberu for the current picture.');
        } else if (ds) {
          modelsDistilDeleteGen = distilDeleteGeneration; // delete + re-download already done
        }
      }
      // Round-5 HIGH C1 (Baberu twin): Baberu deleted mid-run
      // while required (every source except explicit Korean with
      // Hayai) — the cached modelsReady sent this and every later
      // picture's OCR to deleted bytes. A newer delete generation
      // (or a delete still in flight) re-checks presence: missing
      // drops back into the wait below, whose download the delete
      // aftermath / heal already started; present again (delete +
      // re-download done) clears a sticky modelsError from the
      // deleted window so later pictures recover too.
      if (!onlyInpaint && (modelsReady || modelsError) &&
          !(settings.sourceLang === 'ko' && runUseHayai) &&
          (baberuDeleteGeneration !== modelsBaberuDeleteGen ||
           modelDeleteInProgress.has('ocr-baberu'))) {
        const bs = await getModelDownloadState({ onlyGroups: ['ocr-baberu'] }).catch(() => null);
        if (bs && bs.missing.length) {
          modelsReady = false;
          modelsError = null;
          diagPush('Baberu OCR deleted mid-run — re-checking models for the current picture.');
        } else if (bs) {
          modelsBaberuDeleteGen = baberuDeleteGeneration;
          if (modelsError) { modelsError = null; modelsReady = false; }
        }
      }
      // Round-6 HIGH C1 (detector/inpaint twin): deleted
      // mid-run while required (inpaint: skip-inpaint off) —
      // the cached ready flag sent detect/inpaint to deleted
      // bytes. A newer delete generation (or a delete in
      // flight) re-checks presence: missing drops back into
      // the wait below (delete aftermath re-downloads it);
      // present again clears a sticky error from the window.
      {
        const recheckGroups = [];
        if (!onlyInpaint && (detectorDeleteGeneration !== modelsDetectorDeleteGen ||
            modelDeleteInProgress.has('detector'))) recheckGroups.push('detector');
        if (!settings.bypassInpaint && (inpaintDeleteGeneration !== modelsInpaintDeleteGen ||
            modelDeleteInProgress.has('inpaint'))) recheckGroups.push('inpaint');
        if (recheckGroups.length && (modelsReady || modelsError || inpaintReady || inpaintError)) {
          const rs = await getModelDownloadState({ onlyGroups: recheckGroups }).catch(() => null);
          if (rs && rs.missing.length) {
            modelsReady = false; modelsError = null;
            inpaintReady = false; inpaintError = null;
            diagPush('Required model deleted mid-run — re-checking models for the current picture.');
          } else if (rs) {
            modelsDetectorDeleteGen = detectorDeleteGeneration;
            modelsInpaintDeleteGen = inpaintDeleteGeneration;
            if (modelsError || inpaintError) {
              modelsError = null; inpaintError = null;
              modelsReady = false; inpaintReady = false;
            }
          }
        }
      }
      if (onlyInpaint ? (modelsReady || inpaintReady) : modelsReady) return;
      // Round-7 HIGH C2: a sticky wait error must not fail every
      // later picture forever — the download can finish after
      // the wait gave up (watchdog / manual Download / another
      // run). Presence of ALL required groups clears the sticky
      // error and falls through to the wait below, which
      // re-validates and stamps ready; still missing keeps the
      // fast sticky throw (no re-wait per picture).
      const stickyError = onlyInpaint ? inpaintError : modelsError;
      if (stickyError) {
        const ps = await getModelDownloadState({
          includeDistil: false, includeHayai: runUseHayai, // Distil optional: never blocks sticky recovery
          includeInpaint: !settings.bypassInpaint,
          includeBaberu: !(settings.sourceLang === 'ko' && runUseHayai),
          onlyGroups: onlyInpaint ? ['inpaint'] : undefined,
        }).catch(() => null);
        if (!ps || ps.missing.length) throw stickyError;
        diagPush('Models finished downloading after the earlier wait failed — recovering for the current picture.');
        if (onlyInpaint) inpaintError = null;
        else { modelsError = null; inpaintError = null; }
      }
      try {
        // 2.2.19: the wait is the gate for EVERY run — manual Translate,
        // right-click Send, auto, resume. No ML call runs before it, so
        // a run can never reach "model not in local cache" mid-pipeline.
        persistDiagStage(runId, 'models-wait');
        const gateOpts = { sourceLang: settings.sourceLang, includeInpaint: !settings.bypassInpaint, includeBaberu: !(settings.sourceLang === 'ko' && runUseHayai) };
        const waited = await waitForModels(runId, runDistilWanted, runUseHayai, onlyInpaint ? ['inpaint'] : undefined, gateOpts);
        // Auto fallback during the wait (Hayai deleted): the OCR
        // engine flag follows, so ML_OCR uses Baberu, not Hayai.
        if (waited && typeof waited.useHayai === 'boolean' && waited.useHayai !== runUseHayai) { runUseHayai = waited.useHayai; if (!onlyInpaint) { setCacheOcrEngine(settings, runUseHayai, runUseDistil); cacheEngineFlipped = true; } }
        // Distil down-flip only: present at run start but gone
        // by wait end (deleted/failed) falls back to Baberu; a
        // download finishing mid-run never flips a Baberu run
        // up (its cache lookup already ran under Baberu).
        if (!onlyInpaint && runUseDistil && waited && waited.useDistil === false) {
          runUseDistil = false;
          setCacheOcrEngine(settings, runUseHayai, runUseDistil);
          cacheEngineFlipped = true;
          diagPush('Distil OCR unavailable — Japanese falls back to Baberu for this run.');
        }
        // 2.2.19: never start ML with a model still missing — if the wait
        // ever returns early, fail here with a clear error instead of
        // hitting "model not in local cache" at detect/OCR/inpaint.
        // 2.4.31 (R6): the re-check uses the same run-start snapshot as
        // the wait — a fresh read here could disagree with the wait and
        // fail a run that already passed.
        const st = await getModelDownloadState({ includeDistil: false, includeHayai: runUseHayai, includeInpaint: !settings.bypassInpaint, includeBaberu: !(settings.sourceLang === 'ko' && runUseHayai), onlyGroups: onlyInpaint ? ['inpaint'] : undefined }).catch(() => null);
        if (st && st.missing.length) {
          throw new Error('models are not ready (' + st.missing.map(f => f.id).join(', ') + ' still missing) — the download did not finish; open Settings → Models and tap "Download all models".');
        }
        if (onlyInpaint) { inpaintReady = true; modelsInpaintDeleteGen = inpaintDeleteGeneration; } else { modelsReady = true; inpaintReady = true; modelsHayaiDeleteGen = hayaiDeleteGeneration; modelsBaberuDeleteGen = baberuDeleteGeneration; modelsDetectorDeleteGen = detectorDeleteGeneration; modelsInpaintDeleteGen = inpaintDeleteGeneration; modelsDistilDeleteGen = distilDeleteGeneration; }
      } catch (e) {
        // Cancellation is not a model failure: making it sticky
        // turned every later picture's error into 'cancelled' even
        // when the run continued (SW-B L9).
        if (!(e && e.cancelled)) { if (onlyInpaint) inpaintError = e; else modelsError = e; }
        throw e;
      }
    }
    let mlPrepped = false;
    async function ensureMlPrepped() {
      if (mlPrepped) return;
      mlPrepped = true;
      // Firefox: pre-load the 206MB LaMa first, before detector/OCR fragment the
      // WASM heap. A fragmented heap can't provide the contiguous block LaMa needs.
      // (2.2.19: moved after the model gate — the preload is an ML call, and
      // no ML runs before the models are ready.)
      // Skip-inpaint (Debug setting): never load LaMa at all.
      // iOS (Orion) low-memory: never preload — ensureModel keeps only
      // one model resident there, so a preloaded LaMa would be released
      // at detect anyway; loading 206MB first only adds peak memory.
      const lowMemoryDevice = isLowMemoryDevice();
      if (directHandlers() && !settings.bypassInpaint && !lowMemoryDevice) {
        persistDiagStage(runId, 'lama-preload');
        // 2.4.35 (T1-17): heartbeat — the 206MB LaMa preload is a long ML
        // call with no progress tick; queued behind another job's ML call
        // it could stay silent past the 5-minute staleness bound.
        // callMl bounds it (90s default timeout), so the beat cannot mask
        // a wedged load. Silent stamp: there is no pill stage for this.
        try { await withLivenessBeat(() => touchRun(runId), () => callMl({ type: MSG.ML_ENSURE, model: 'inpaint' })); } catch (e) { diagPush('Inpaint preload failed, loading on demand: ' + String((e && e.message) || e).slice(0, 120)); }
      }
      // MEASURE1: thread-info diagnostic (best-effort, never fails the run).
      // Served by the same ML host as compute (worker on Firefox, offscreen
      // doc on Chrome — see ML_WORKER_TYPES in ml-bridge.js), so the numbers
      // describe the realm actually running WASM, not the background page.
      try {
        // 2.4.35 (T1-17): heartbeat — same silent-ML-call case as the
        // LaMa preload above (ML_DIAG is 10s in ml-bridge, but queueing
        // behind another job's ML call can still push the silence out).
        const d = await withLivenessBeat(() => touchRun(runId), () => callMl({ type: MSG.ML_DIAG, runId }, { tabId }));
        if (d) diagPush('ML_DIAG realm=' + (d.realm || d.context || '?') + ' lowmem=' + !!d.lowMemory +
          ' touch=' + d.touch + ' SAB=' + !!d.sharedArrayBuffer + ' threads=' + d.numThreads +
          ' cores=' + d.hardwareConcurrency + ' resident=[' + ((d.resident || []).join(',')) + ']' +
          (d.jsHeapMB != null ? ' jsHeap=' + d.jsHeapMB + 'MB' : '') +
          (d.deviceMemory != null ? ' deviceMemory=' + d.deviceMemory + 'GB' : '') +
          ' ua=' + String(d.ua || '').slice(0, 100));
        // First-startup detection, ML-realm number: if onInstalled missed
        // it (or the SW number differed), this first run saves it. Only
        // saves when missing or changed, never blocks the run.
        saveDetectedCores(d && d.hardwareConcurrency, 'thread-info');
      } catch (e) {
        diagPush('Could not read thread info: ' + String((e && e.message) || e).slice(0, 120));
      }
      // Chrome GPU1 (2.0.7): warm the shared GPU worker NOW, at first ML
      // use, so the ~6s LaMa load overlaps detect/OCR/translate instead
      // of blocking the inpaint stage. Fire and forget — the run never
      // waits for it. If the worker is already warm this is ~free; if
      // warmup fails the normal GPU path still falls back to WASM.
      // Placed after ML_DIAG, so the offscreen doc is proven alive and
      // listening. Firefox already preloads above (awaited, for heap
      // reasons), so this is Chrome-only.
      if (!directHandlers() && !isLowMemoryDevice() && !settings.bypassInpaint) {
        try {
          const p = chrome.runtime.sendMessage({ type: MSG.ML_GPU_WARMUP, runId });
          if (p && p.catch) p.catch(() => {});
        } catch {}
      }
    }
    // Inject the overlay early so debug-stage payloads have a panel to land in.
    // content.js guards against double-injection; the canvas stays empty until render.
    // Gate on the host permission first: without it injection always fails, and
    // the error below names the fix instead of a cryptic browser message.
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    // The trigger's live URL is truth when known (SW-C M4): the tab
    // object can hold the previous page on Vivaldi, and tabUrl drives
    // the permission host, pre-translate join, referrer and record.
    const tabUrl = runPageUrl || (tab && tab.url) || '';
    const tabHost = hostOf(tabUrl);
    // 2.1.57: store the page address again now that it is known for sure.
    // The run-start read can miss (tab still restoring after a background
    // restart), and a record without it can never auto-resume.
    if (tabUrl && !opts.drivePre) persistRunRecord(runId, tabId, persistedStageByRun.get(runId) || 'capture', { url: tabUrl });
    if (tabHost && !(await hasPageHostAccess(tabHost, tabUrl))) {
      throw settings.allowAllSites
        ? new Error('"Allow all sites" is on, but the extension no longer has access to all sites (the permission may have been revoked) — reopen Settings → Site access and turn it back on.')
        : hostAccessError(tabHost);
    }
    // Pre-translation join-or-cancel: if a background job is already
    // translating THIS page, wait for it (its cache write makes this run
    // a cache hit); an auto run for another page cancels the job (the user
    // went elsewhere); a manual run for another page leaves it alone.
    persistDiagStage(runId, 'pretranslate-join');
    if (!opts.drivePre) await joinOrCancelPretranslate(runId, tabUrl, !!opts.auto, tabId, !!opts.drivePending, !!opts.cacheOnlyAuto, manualSrc);
    // Ping the content script first: if it answers, it is already in the
    // page and the injection is skipped — on Orion the injection can hang
    // forever (neither resolve nor reject), so a run must never wait on it
    // when the script is already there. The ping IS the RUN_STARTED message
    // (it replies {ok:true}), so a successful ping has already told the
    // page this run is the current one.
    let contentScriptReady = false;
    try {
      await withTimeout(chrome.tabs.sendMessage(tabId, opts.drivePre ? { type: 'ct/get-url' } : { type: MSG.RUN_STARTED, runId, auto: !!opts.auto, ...(runPageUrl ? { pageUrl: runPageUrl } : {}) }), MSG_TIMEOUT_MS, 'content script ping');
      contentScriptReady = true;
      // 2.4.30 (B3): the script is listening now — re-send the run's
      // current progress once, so the pill appears at once instead of
      // waiting for the next stage tick. The early capture 1% send
      // (above) may have gone nowhere (the script was not there yet).
      if (currentRun && currentRun.runId === runId) {
        try { setProgress(runId, currentRun.stage, currentRun.progress); } catch {}
      }
    } catch { /* no content script yet — inject it below */ }
    if (!contentScriptReady) {
      try {
        await ensureContent(tabId, { url: tabUrl, throwOnFail: true });
      } catch (e) {
        const msg = String((e && e.message) || e);
        if (/host permission/i.test(msg) && tabHost) throw hostAccessError(tabHost);
        // Injection/ping failure does not prove the script is absent
        // (Orion timeouts on a standard page). Fall through to the
        // inventory attempt: if the script is there, list-images works;
        // if not, inventory throws its own distinct not-answering error.
        diagPush('Content injection not confirmed (' + msg.slice(0, 80) + ') — trying picture inventory directly.');
      }
      // Tell the page this run is the current one. A render from any older run
      // (e.g. a page the user already left) is ignored by the content script.
      // (2.1.60: the run-start marker clear now keeps markers on pictures
      // still showing a data URL, so no resume flag is needed here.)
      try {
        await withTimeout(chrome.tabs.sendMessage(tabId, opts.drivePre ? { type: 'ct/get-url' } : { type: MSG.RUN_STARTED, runId, auto: !!opts.auto, ...(runPageUrl ? { pageUrl: runPageUrl } : {}) }), MSG_TIMEOUT_MS, 'content script ping');
        // 2.4.30 (B3): same re-send as the ping path above — the script
        // was just injected, so it missed the run's early progress.
        if (currentRun && currentRun.runId === runId) {
          try { setProgress(runId, currentRun.stage, currentRun.progress); } catch {}
        }
      } catch { /* content script not there yet */ }
    }
    persistDiagStage(runId, 'inventory');
    // Auto-translate only: lazy pictures below the fold have not loaded
    // yet, so the inventory would skip them. Force the page to load
    // every picture first (content script scrolls through the page, then
    // jumps back). Best-effort with a timeout — a failure or timeout
    // must never block the run; translate whatever loaded.
    // Pipelined auto (James's order: "wait only for the pictures that
    // will be translated ... as soon as first qualified pic is loaded,
    // it can start translating the first. do not wait everything to
    // start"): force-load runs in the BACKGROUND — the run does not await
    // the whole load before starting. It polls ct/list-images until the
    // first qualifying picture appears, translates pictures from a work
    // queue as they load (see refillPipelineQueue, called from the
    // per-image loop), and ends when force-load has settled AND the queue
    // is empty AND a final poll finds nothing new. Manual PAGE runs
    // pipeline the same way (James, myreadingmanga 2026-12-30: a
    // manual Translate inventoried only the 3 loaded pictures, the
    // 27 lazy ones were never force-loaded, and the run ended
    // "done" after 2). A manual single picture (manualSrc) and
    // Drive pre-translate never pipeline.
    const isPipelined = !!(!manualSrc && !opts.drivePre); // cache-only too: lazy pictures must load to cache-pop
    let forceLoadSettled = false;
    // Queue state for the pipelined page run.
    // pickedCount counts every eligible picture ever picked (including
    // already-translated ones — the per-run cap is applied before that
    // skip, as getPipelineImages does); alreadyDone counts the
    // already-translated pictures dropped per batch; lastProgress is the
    // progress high-water mark (the pill never goes backwards as the
    // total grows); gatedCount is how many pictures the initial
    // permission gate covered (later pictures are checked per image).
    let pipe = null;
    let refillPipelineQueue = null;
    if (isPipelined) {
      pipe = { seen: new Set(), pickedCount: 0, skippedDetail: [], skippedSeen: new Set(), alreadyDone: 0, ignored: 0, lastProgress: 0, gatedCount: 0, lateMissingHosts: [], unresolved: null, blockedBig: null, inventoryMissing: null, settledFailedSkipped: 0, inventoryImages: null,
        // Manual page run re-translates already-translated pictures
        // fresh (user tapped Translate); auto/resume drops them.
        keepTranslated: !!(!opts.auto && !opts.resume) };
      pipeRef = pipe;
    }
    if (!manualSrc && !opts.drivePre) {
      // TODO: the 20s cap has no measured origin in the code — scroll time
      // grows with page length, so a very long chapter may always time out
      // here. Best-effort only (a timeout never blocks the run), so the
      // cost is a slow start, not a failure. No event exists — the content
      // script's reply is the only completion signal. The 20s cap stays:
      // the race below settles the run's completion signal at 20s even if
      // the content script is still scrolling.
      // A synchronous throw from sendMessage (dead tab) must not fail the
      // run — force-load is best-effort, as the old awaited version's
      // try/catch was. Mark it settled so the wait loop below does not
      // spin forever on a signal that will never come.
      let forceLoadPromise;
      try {
        forceLoadPromise = Promise.race([
          chrome.tabs.sendMessage(tabId, { type: 'ct/force-load-images' }, { frameId: 0 }),
          new Promise((_, rej) => setTimeout(() => rej(new Error('force-load timeout')), 20000)),
        ]);
      } catch (e) {
        forceLoadPartial = true;
        diagPush('Force-load skipped: ' + String((e && e.message) || e).slice(0, 80));
        forceLoadSettled = true;
        forceLoadPromise = Promise.reject(e);
        forceLoadPromise.catch(() => {});
      }
      forceLoadPromise.then(
        r => {
          if (!r || r.ok === false) forceLoadPartial = true;
          if (r && r.partial) { forceLoadPartial = true; diagPush('Force-load partial (incomplete load) — a visible trigger may find more pictures.'); }
          diagPush('Force-load: ' + (r && r.ok ? (r.loaded + '/' + r.total + ' pictures loaded in ' + r.ms + 'ms' + (r.scrolled ? ' (' + r.steps + ' scroll steps)' : '') + ((r.filterSkipped || 0) ? ', ' + r.filterSkipped + ' skipped' : '')) : 'failed: ' + String((r && r.error) || 'no reply').slice(0, 80)));
          if (r && r.partial) { forceLoadPartial = true; diagPush('Force-load partial (incomplete load) — a visible trigger may find more pictures.'); }
          forceLoadSettled = true;
        },
        e => {
          forceLoadPartial = true;
          diagPush('Force-load skipped: ' + String((e && e.message) || e).slice(0, 80));
          forceLoadSettled = true;
        },
      );
    }
    // Pipelined inventory helpers. pollPipelineImages is the non-throwing
    // wrapper around getPipelineImages: while force-load is still running
    // an empty inventory only means "not loaded yet", so it returns null
    // instead of throwing; once force-load has settled it rethrows the
    // original "no pictures" error, so a truly empty page fails exactly
    // as before. takeNewPipelineImages absorbs one poll into the queue
    // state: dedupes by uid (falling back to src), enforces the cumulative
    // 50-image cap across polls (pictures past the cap go to
    // skippedDetail with the over-cap reason, as getPipelineImages does),
    // accumulates skippedDetail (deduped by src+reason), drops
    // already-translated pictures (counted in pipe.alreadyDone), and
    // removes a stale skip entry when a picture qualifies after all
    // (e.g. its displayed size grew once loaded).
    const pollPipelineImages = async () => {
      try {
        return await getPipelineImages(tabId, settings, tabUrl, { srcUrl: manualSrc, uid: opts.uid || null, frameId: opts.frameId, quiet: true, auto: !!opts.auto });
      } catch (e) {
        if (!forceLoadSettled) return null;
        throw e;
      }
    };
    const takeNewPipelineImages = (r, target) => {
      if (!pipe || !r) return;
      // Skip detail dedupes by OCCURRENCE (uid when known): the
      // same picture shown twice past the cap is two missed
      // showings, and src-only dedupe collapsed them into one
      // over-cap count. Same occurrence across polls keeps its
      // uid, so it still dedupes.
      const detailKey = (d) => (d.uid ? 'uid:' + d.uid + '|' : '') + (d.src || '') + '|' + (d.reason || '');
      const removeDetailFor = (im, overCapOnly) => {
        const si = pipe.skippedDetail.findIndex(d =>
          (!overCapOnly || String(d.reason || '').startsWith('over ')) &&
          ((d.uid && im.uid && d.uid === im.uid) || (!d.uid && !im.uid && d.src && d.src === im.src)));
        if (si >= 0) { pipe.skippedSeen.delete(detailKey(pipe.skippedDetail[si])); pipe.skippedDetail.splice(si, 1); }
      };
      if (Array.isArray(r.skippedDetail)) {
        for (const d of r.skippedDetail) {
          const key = detailKey(d);
          if (!pipe.skippedSeen.has(key)) { pipe.skippedSeen.add(key); pipe.skippedDetail.push(d); }
        }
      }
      if (typeof r.ignored === 'number') pipe.ignored = r.ignored;
      if (typeof r.settledFailedSkipped === 'number') pipe.settledFailedSkipped = r.settledFailedSkipped;
      if (Array.isArray(r.inventoryImages)) pipe.inventoryImages = r.inventoryImages;
      if (typeof r.unresolved === 'number') pipe.unresolved = r.unresolved;
      if (typeof r.blockedBig === 'number') pipe.blockedBig = r.blockedBig;
      if (Array.isArray(r.inventoryMissing)) { pipe.inventoryMissing = r.inventoryMissing; pipe.inventoryHostsChecked = new Set(r.inventoryHosts || []); }
      else if (Array.isArray(r.inventoryHosts) && pipe.inventoryHostsChecked &&
               r.inventoryHosts.some(h => !pipe.inventoryHostsChecked.has(h))) {
        // Big picture appended during refill on a host the checked
        // inventory never saw: proof is stale, fail closed.
        pipe.inventoryMissing = null;
      }
      // Translated occurrences count done — ALL of them, including
      // past the cap (they are not over-cap work). Deduped by
      // occurrence across polls, and against the picked list
      // below (a picked translated picture is the same showing).
      // Manual keepTranslated: a translated picture IN the picked
      // list is fresh work for the queue below, never already-done;
      // only the unpicked translated tail counts done here.
      const pickedKeys = new Set((r.images || []).map(im =>
        (im.uid ? 'uid:' + im.uid + '|' : '') + 'src:' + (im.src || '')));
      for (const im of r.translatedImages || []) {
        const key = (im.uid ? 'uid:' + im.uid + '|' : '') + 'src:' + (im.src || '');
        if (pipe.seen.has(key)) continue;
        if (pipe.keepTranslated && pickedKeys.has(key)) continue;
        pipe.seen.add(key);
        pipe.alreadyDone++;
        removeDetailFor(im, true);
      }
      for (const im of r.images || []) {
        const key = (im.uid ? 'uid:' + im.uid + '|' : '') + 'src:' + (im.src || '');
        if (pipe.seen.has(key)) continue;
        pipe.seen.add(key);
        if (im.translated && !pipe.keepTranslated) { pipe.alreadyDone++; continue; }
        if (pipe.pickedCount >= MAX_IMAGES_PER_PAGE) {
          const d = { w: im.w || 0, h: im.h || 0, src: im.src || '', uid: im.uid || '', reason: `over ${MAX_IMAGES_PER_PAGE}-image per-run cap` };
          const k2 = detailKey(d);
          if (!pipe.skippedSeen.has(k2)) { pipe.skippedSeen.add(k2); pipe.skippedDetail.push(d); }
          continue;
        }
        pipe.pickedCount++;
        removeDetailFor(im, false);
        target.push(im);
      }
    };
    // Wait for the first qualifying picture before taking the inventory
    // below — the inventory throws on an empty page, and while force-load
    // is still running "empty" only means "not loaded yet". Polls every
    // ~500ms. If force-load settles with nothing, the inventory below
    // throws the original error, exactly as before.
    if (isPipelined) {
      let pollDelay = 500;
      for (;;) {
        checkCancelled(runId);
        let r = null;
        try { r = await pollPipelineImages(); } catch (e) {
          // Cache-only serve: an inventory failure is a quiet miss,
          // not an error pill (the inventory call below already
          // answers this way; this poll throw made it unreachable
          // on the pipelined cache-only path). A cancel still throws.
          if (!opts.cacheOnlyAuto || (e && e.cancelled)) throw e;
          diagPush('Cache-only: no loaded picture inventory — staying quiet.');
          try { setProgress(runId, 'idle', 0); } catch {}
          result = { runId, ok: true, images: 0, imageSrcs: [], failed: [], noText: true, ...(forceLoadPartial ? { partial: true } : {}) };
          return result;
        }
        if (r && (r.images || []).length) break;
        if (forceLoadSettled) break;
        // 2.4.35 (T1-17): heartbeat — force-load can scroll a very long
        // chapter for minutes with no stage tick, and the run would look
        // wedged to the next trigger. Silent stamp each poll.
        touchRun(runId);
        pollDelay = Math.min(2000, Math.round(pollDelay * 1.5));
        await new Promise(res => setTimeout(res, pollDelay));
      }
    }
    // ---- 1. inventory: every qualifying picture on the page (multi-pic).
    // Each one then runs the full pipeline; per-image stage progress maps onto
    // its slice of the overall run, debug titles carry the image index, and one
    // bad picture never kills the rest of the run.
    let inv;
    try {
      inv = await getPipelineImages(tabId, settings, tabUrl, { srcUrl: manualSrc, uid: opts.uid || null, frameId: opts.frameId, auto: !!opts.auto });
    } catch (e) {
      if (!opts.cacheOnlyAuto) throw e;
      diagPush('Cache-only: no loaded picture inventory — staying quiet.');
      try { setProgress(runId, 'idle', 0); } catch {}
      result = { runId, ok: true, images: 0, imageSrcs: [], failed: [], noText: true, ...(forceLoadPartial ? { partial: true } : {}) };
      return result;
    }
    // Round9 D1: settled inventory window + known eligible tail
    // past the cap. Running the settled batch settles nothing
    // new, so the progress-gated over-cap continuation never
    // refired and the tail stopped. Page inventory windows
    // (each capped inventory rotates) until a window holds work
    // or every window was seen — bounded by the window count
    // derived from the eligible head, never an open loop.
    // Pipelined page runs, manual included.
    if (isPipelined) {
      const seenWindowOffsets = new Set();
      while ((inv.inventoryTailEligible || 0) > 0 && !(inv.workCount > 0)) {
        const off = inv.inventoryWindowOffset || 0;
        if (seenWindowOffsets.has(off)) break;
        seenWindowOffsets.add(off);
        const windowCount = inv.inventoryWindowHead > 0
          ? Math.ceil(inv.inventoryWindowHead / 1000) : 0;
        if (windowCount && seenWindowOffsets.size > windowCount) break;
        checkCancelled(runId);
        diagPush('Inventory window holds no untranslated work but ' +
          inv.inventoryTailEligible + ' eligible picture(s) sit past the cap — paging to the next inventory window.');
        inv = await getPipelineImages(tabId, settings, tabUrl, { srcUrl: manualSrc, uid: opts.uid || null, frameId: opts.frameId, auto: !!opts.auto });
      }
    }
    let { images, skipped, skippedDetail, ignored, inventoryHosts, inventoryMissing, inventoryTotal, unresolved: invUnresolved, blockedBig: invBlockedBig, settledFailedSkipped: invSettledFailed, translatedImages: invTranslatedImages, translatedCount: invTranslatedCount, inventoryImages: invInventoryImages } = inv;
    if (isPipelined) {
      // First batch through the queue state: already-translated pictures
      // are dropped here (counted in pipe.alreadyDone) instead of by the
      // shared skip below, and the per-poll skip strings are deferred —
      // the cumulative strings are built after the loop, once the total
      // is known. skippedDetail here IS pipe.skippedDetail (same array),
      // so later polls keep accumulating into it.
      const firstBatch = [];
      takeNewPipelineImages({ images, skippedDetail, ignored, unresolved: invUnresolved, blockedBig: invBlockedBig, inventoryMissing, inventoryHosts, settledFailedSkipped: invSettledFailed, translatedImages: invTranslatedImages, inventoryImages: invInventoryImages }, firstBatch);
      images = firstBatch;
      skipped = [];
      skippedDetail = pipe.skippedDetail;
      ignored = pipe.ignored;
      // Refill the work queue from later polls. Appends newly loaded
      // pictures straight onto `images` — the per-image loop below
      // iterates that same array, so appended pictures are picked up in
      // order. Called at the end of each picture: a quick poll when more
      // pictures are already queued, and a ~500ms poll loop (until new
      // pictures arrive or force-load settles) when the queue is empty.
      // Ends when force-load has settled AND the queue is empty AND a
      // final poll finds nothing new.
      let refillDelay = 500;
      refillPipelineQueue = async (waitForMore) => {
        for (;;) {
          checkCancelled(runId);
          let r = null;
          try { r = await pollPipelineImages(); } catch { r = null; }
          if (r) {
            const before = images.length;
            takeNewPipelineImages(r, images);
            if (images.length > before) return;
          }
          if (forceLoadSettled) {
            let extra = null;
            try { extra = await getPipelineImages(tabId, settings, tabUrl, { srcUrl: manualSrc, uid: opts.uid || null, frameId: opts.frameId, quiet: true, auto: !!opts.auto }); } catch { extra = null; }
            if (extra) takeNewPipelineImages(extra, images);
            return;
          }
          if (!waitForMore) return;
          // 2.4.35 (T1-17): heartbeat — same force-load wait as the
          // first-picture loop above (queue refill while pictures load).
          touchRun(runId);
          refillDelay = Math.min(2000, Math.round(refillDelay * 1.5));
          await new Promise(res => setTimeout(res, refillDelay));
        }
      };
    }
    // Skip pictures already translated (they show the translated render).
    // Resumed runs: the dead run already finished them, so the resumed run
    // finishes from where the old one left instead of redoing the page.
    // Auto runs: a late page-load signal can fire after the page is already
    // translated (the 2-min dedupe has expired), and re-translating them
    // wastes time and API calls. Manual runs never skip — the user tapped
    // Translate, so they want a fresh translation (e.g. after changing the
    // target language).
    let alreadyDone = 0;
    if ((opts.resume || opts.auto) && !manualSrc) {
      if (pipe) {
        // Pipelined: takeNewPipelineImages already dropped the
        // already-translated pictures (counted in pipe.alreadyDone), so
        // `images` holds only pictures left to translate.
        alreadyDone = pipe.alreadyDone;
        if (!images.length) {
          if (!forceLoadSettled) {
            // Nothing to translate YET — more pictures may still load.
            // The per-image loop below cannot run on an empty list, so
            // wait here for new pictures (or force-load settling) before
            // the gate; the loop's refill then keeps polling.
            await refillPipelineQueue(true);
            alreadyDone = pipe.alreadyDone;
          }
          if (!images.length && forceLoadSettled) {
            // Everything is already translated — nothing left to do.
            // (Refill above already ran the final poll, so this is final.)
            diagPush(`All ${pipe.alreadyDone} picture${pipe.alreadyDone === 1 ? '' : 's'} already translated — nothing to do.`);
            // Known-done for switch/discovery: this early return
            // never recorded it, so after a worker restart / done-set
            // eviction a flip back here cancelled a running pre
            // instead of keeping it. Gate: something was actually
            // translated, force-load was not partial, and no picture
            // was skipped over the per-run cap. A cache-only
            // all-translated serve is proven cached and may record.
            // Full-page proof also needs zero unresolved (still
            // loading) and zero blocked-big (failed/hidden)
            // pictures and no missing host permission — one such
            // picture left untranslated poisoned the done record.
            // A Drive picture record needs no page proof.
            const pipeDonePicId = drivePicId(drivePicFromClaimUrl(runPageUrl || ''));
            if (!opts.drivePre && !forceLoadPartial && pipe.alreadyDone > 0 &&
                !pipe.settledFailedSkipped && !pageHasFailedMarker(tabId, tabUrl, failedMarkerScope(pipeDonePicId, pipe.inventoryImages, manualSrc, opts.uid)) &&
                !pipe.skippedDetail.some(d => !d.translated && String(d.reason || '').startsWith('over ')) &&
                (pipeDonePicId || (pipe.unresolved === 0 && pipe.blockedBig === 0 &&
                  pipe.inventoryMissing && !pipe.inventoryMissing.length))) {
              notePretranslateDone(pipeDonePicId ? 'https://lh3.googleusercontent.com/u/0/d/' + pipeDonePicId : tabUrl);
            }
            ignored = pipe.ignored;
            timings.total = Math.round(performance.now() - pipelineT0);
            setProgress(runId, 'done', 1, { backendLabel: settings.translationBackend });
            try {
              await withTimeout(opts.drivePre ? Promise.resolve() : chrome.tabs.sendMessage(tabId, {
                type: 'ct/run-summary', runId, images: 0, failed: [], ignored,
                resumed: !!opts.resume, alreadyDone,
              }), MSG_TIMEOUT_MS, 'run summary');
            } catch {}
            if (settings.debugMode) await sendDiagLog(tabId, runId);
            // 2.4.22 (SW-B-5): the normal success path pre-translates the
            // next page — this early return used to skip it entirely.
            triggerPretranslate(tabUrl);
            result = { runId, ok: true, images: 0, imageSrcs: [], failed: [], ...((forceLoadPartial || (pipeRef && pipeRef.unresolved > 0) || (Array.isArray(skippedDetail) && skippedDetail.some(d => !d.translated && String(d.reason || '').startsWith('over ')))) ? { partial: true } : {}), unresolved: (pipeRef && pipeRef.unresolved) || 0, forceLoadPartial, progress: 0, resumed: !!opts.resume, alreadyDone };
            return result;
          }
          // Fresh pictures arrived while waiting — fall through to the
          // gate and the queue loop with them.
        }
      } else {
      // Translated counts done by occurrence, past the cap too:
      // the picked list only holds the first cap of them.
      alreadyDone = (typeof invTranslatedCount === 'number')
        ? invTranslatedCount : images.filter(im => im.translated).length;
      // 2.1.57: always count, even when 0 — a resumed run that finds
      // nothing already done is the clue that the inventory disagrees
      // with the recovery check (e.g. the page reloaded between the two).
      // The count goes in the run header below, not its own line.
      if (images.some(im => im.translated)) {
        images = images.filter(im => !im.translated);
      }
      if (!images.length) {
        // Everything is already translated — nothing left to do.
        diagPush(`All ${alreadyDone} picture${alreadyDone === 1 ? '' : 's'} already translated — nothing to do.`);
        // Same known-done record as the pipelined early return
        // above, with the normal-finish manual gate: a manual
        // single non-Drive picture never records the whole page;
        // a manual Drive picture records that picture (manualSrc),
        // never the folder tabUrl. Full-page record needs the
        // unresolved/blocked-big/missing-host proof too.
        const donePicId = drivePicId(manualSrc || '') || drivePicId(drivePicFromClaimUrl(runPageUrl || ''));
        if (!opts.drivePre && !forceLoadPartial && alreadyDone > 0 &&
            !invSettledFailed && !pageHasFailedMarker(tabId, tabUrl, failedMarkerScope(donePicId, invInventoryImages, manualSrc, opts.uid)) &&
            !(Array.isArray(skippedDetail) && skippedDetail.some(d => !d.translated && String(d.reason || '').startsWith('over '))) &&
            (donePicId || (!manualSrc && invUnresolved === 0 && invBlockedBig === 0 &&
              inventoryMissing && !inventoryMissing.length))) {
          notePretranslateDone(donePicId ? 'https://lh3.googleusercontent.com/u/0/d/' + donePicId : tabUrl);
        }
        timings.total = Math.round(performance.now() - pipelineT0);
        setProgress(runId, 'done', 1, { backendLabel: settings.translationBackend });
        try {
          await withTimeout(opts.drivePre ? Promise.resolve() : chrome.tabs.sendMessage(tabId, {
            type: 'ct/run-summary', runId, images: 0, failed: [], ignored,
            resumed: !!opts.resume, alreadyDone,
          }), MSG_TIMEOUT_MS, 'run summary');
        } catch {}
        if (settings.debugMode) await sendDiagLog(tabId, runId);
        // 2.4.22 (SW-B-5): same as the pipelined branch above.
        triggerPretranslate(tabUrl);
        result = { runId, ok: true, images: 0, imageSrcs: [], failed: [], ...((forceLoadPartial || (pipeRef && pipeRef.unresolved > 0) || (Array.isArray(skippedDetail) && skippedDetail.some(d => !d.translated && String(d.reason || '').startsWith('over ')))) ? { partial: true } : {}), unresolved: (pipeRef && pipeRef.unresolved) || 0, forceLoadPartial, progress: 0, resumed: !!opts.resume, alreadyDone };
        return result;
      }
      }
    }
    // Run header numbers (logged once, after the permission gate below):
    // total pictures found and how many were already translated. Pipelined
    // counts from the queue state; otherwise the filtered list plus the
    // already-done count. Skipped (below-min / over-cap) pictures are not
    // listed here — the run-end footer names them.
    if (pipe) alreadyDone = pipe.alreadyDone;
    runTotal = pipe ? pipe.pickedCount + pipe.alreadyDone : images.length + alreadyDone;
    runAlreadyDone = alreadyDone;
    // Manual page run: translated pictures past the cap count done
    // in the header/footer totals (not over-cap, not missed). The
    // picked translated pictures re-translate fresh, so only the
    // tail beyond the picked batch is already-done here.
    if (!pipe && !opts.auto && !opts.resume && !manualSrc &&
        typeof invTranslatedCount === 'number') {
      const translatedTail = Math.max(0,
        invTranslatedCount - images.filter(im => im.translated).length);
      runTotal += translatedTail;
      runAlreadyDone += translatedTail;
    }
    // Permission gate: ask for ALL possible permissions ONCE, BEFORE the run
    // starts — the page host and every picture host (exact + wildcard), in a
    // single permissions.request. Do not rely on the contains check to decide
    // what is missing: it said i4 was permitted, yet the fallback tab still
    // failed there with "Missing host permission". permissions.request only
    // prompts for what is not yet granted, so if everything is already
    // allowed it resolves at once and the run proceeds. If the prompt cannot
    // show or the user denies it, re-check and fall back to the gate error
    // so the popup still offers the grant button.
    const pageHost = hostOf(tabUrl) || '';
    const allOrigins = new Set();
    // Related hosts only (James, 2026-12-30): page + picture hosts
    // in this run. A new related host later prompts for that host
    // only. Never <all_urls> for a per-site allow.
    const picHosts = [];
    for (const im of images || []) {
      try {
        const h = new URL(im.src).hostname.toLowerCase();
        if (h) picHosts.push(h);
      } catch { /* unparsable src — skipped by the contains check below */ }
    }
    for (const h of inventoryHosts || []) if (h) picHosts.push(h);
    try { const mh = hostOf(manualSrc || ''); if (mh) picHosts.push(mh); } catch {}
    for (const o of siteGrantOrigins(pageHost, picHosts)) allOrigins.add(o);
    // Only prompt from a user gesture (manual Translate). On an auto run
    // permissions.request always fails ("may only be called from a user
    // input handler"), so calling it there is a wasted round-trip and a
    // "prompt failed" line in every run's log. Auto runs skip straight
    // to the contains check below; if a host is missing, the gate error
    // tells the user to open the popup and tap Grant (a real gesture).
    // 2.4.35 (Tier 1 #24): the prompt is bounded by
    // PERMISSION_PROMPT_TIMEOUT_MS via withTimeout — a prompt that never
    // fires used to stall the run here forever. The timeout rejection is
    // caught like a prompt failure and the contains check below decides.
    // 2.4.36: a grant that lands just after the timeout still rescues
    // the run — the prompt dialog stays open and its promise stays
    // pending after the timeout, so the gate gives it a bounded grace
    // window (PERMISSION_PROMPT_LATE_GRANT_GRACE_MS) to settle before
    // the gate decides. A prompt that never fires burns the grace and
    // the gate still fails — the total wait is bounded (30s + grace),
    // never forever. A grant landing after the gate already failed is
    // too late: nothing here re-runs a failed run.
    // No liveness beat here: the whole wait is 60s at most, far under
    // the 5-minute staleness bound, and the 2.4.35 T1-17 beat (a 60s
    // interval around a 30s wait) could never tick — dead code, removed.
    // 2.4.37 (L5-LOW): the prompt result used to be assigned to
    // promptGranted here and never read — the gate decides purely from
    // the contains check below, so the prompt is awaited for its side
    // effect (the grant landing) only, and its return value is dropped.
    let gateSiteRemoved = false;
    if (!opts.auto) {
      // Round18 B1: this prompt was unmarked — a remove
      // while it was open left no tombstone origins,
      // owners recorded unguarded, and the run proceeded
      // on a removed site. Mark it like every other
      // grant entry point.
      const gateMarkerAt = Date.now();
      const gateMarkerToken = pageHost
        ? writePendingSiteGrant(pageHost, [...allOrigins], picHosts, 'grant')
        : '';
      // Round19 B1: no await between marker initiation
      // and the prompt (Firefox gesture); provenance
      // resolver queue-settles on the marker write.
      const promptP = promptForHostPermissions([...allOrigins]);
      // UI-1 provenance (2026-12-14 Tier 2): when the prompt grants,
      // record these patterns as owned by the page site so removing
      // that site revokes exactly them. Fire-and-forget on settle —
      // a late grant inside the grace window records too.
      // Round12 B3: provenance is awaited below once the prompt
      // has settled, before the gate/rerun — a revoke queued
      // after this record sees the owner. A grant landing after
      // the grace window still records via this same promise
      // (queue-ordered in the background owner).
      let promptSettled = false;
      const provenanceP = promptP.then(async (g) => {
        promptSettled = true;
        if (gateMarkerToken) stopPendingSiteGrantHeartbeat(gateMarkerToken);
        if (gateMarkerToken) {
          await awaitPendingSiteGrantWrite(gateMarkerToken);
        }
        // Round18 B1: removed while the prompt was open
        // — revoke what Allow newly granted, record no
        // owners, and the gate below refuses the run.
        if (pageHost && await siteRemovedAfterIntent(pageHost, gateMarkerAt)
            .catch(() => false)) {
          gateSiteRemoved = true;
          if (g) {
            await revokeGrantedAfterRemove(pageHost,
              [...allOrigins], gateMarkerAt, gateMarkerToken,
              { justAnswered: true }).catch(() => {});
          }
          if (gateMarkerToken) {
            await clearPendingSiteGrant(pageHost, gateMarkerToken)
              .catch(() => {});
          }
          return;
        }
        if (g && pageHost) {
          const recorded = await recordGrantOwners([...allOrigins],
            'site:' + pageHost, { host: pageHost, intentAt: gateMarkerAt })
            .catch(() => {});
          if (recorded === false) {
            gateSiteRemoved = true;
            await revokeGrantedAfterRemove(pageHost,
              [...allOrigins], gateMarkerAt, gateMarkerToken,
              { justAnswered: true }).catch(() => {});
          } else {
            await clearMissingHostsForSite(pageHost, picHosts).catch(() => {});
          }
        }
        if (gateMarkerToken) {
          await clearPendingSiteGrant(pageHost, gateMarkerToken)
            .catch(() => {});
        }
      }).catch(() => { promptSettled = true; });
      try {
        await withTimeout(promptP, PERMISSION_PROMPT_TIMEOUT_MS, 'host permission prompt');
      } catch (e) {
        // Timeout — the prompt may still be open and the user may still
        // grant. Wait out the grace window on the same still-pending
        // prompt promise; a late grant inside it lands before the
        // contains check below, so the check passes. A prompt that never
        // fires never settles, so the grace timeout rejects and the gate fails.
        try {
          await withTimeout(promptP, PERMISSION_PROMPT_LATE_GRANT_GRACE_MS, 'late host permission grant');
        } catch { /* grace expired — prompt never fired; contains check below decides */ }
      }
      if (promptSettled) await provenanceP;
      if (gateSiteRemoved) {
        throw new Error(`"${pageHost}" was removed from your site access list — allow it again to translate this site.`);
      }
    }
    const gateMissing = opts.cacheOnlyAuto ? [] : await checkImageHostPermissions(images, tabUrl);
    // Known tail hosts (inventoryMissing: eligible pictures past
    // the cap / not in this batch) belong in the SAME ask. The
    // gate error used to name only this batch's hosts, so the user
    // granted those, re-ran, and only then was asked for the tail
    // host — one ask per host. Recheck the tail after the manual
    // prompt above: inventoryMissing was measured before it, and a
    // tail host the prompt just granted must not be asked again
    // (or block the done record as still missing).
    let tailMissing = [];
    if (Array.isArray(inventoryMissing) && inventoryMissing.length) {
      tailMissing = opts.cacheOnlyAuto ? [...inventoryMissing]
        : await checkImageHostPermissions(inventoryMissing.map(h => ({ src: (parseSchemeHostEntry(h) && parseSchemeHostEntry(h).scheme) ? h + '/' : '//' + h + '/' })), tabUrl); // scheme entry rechecks its scheme; bare = legacy any-scheme (round9 B2)
      inventoryMissing = tailMissing;
    }
    if (pipe) pipe.lateMissingHosts = [...tailMissing];
    const missingHosts = [...new Set([...gateMissing, ...tailMissing])];
    if (gateMissing.length) {
      const label = missingHosts.map(h => displayHost(h, pageHost)).join(', ');
      await surfaceMissingHosts(tabId, missingHosts, { ...opts, runId, pageUrl: tabUrl });
      const gateErr = new Error(
        `Pictures on ${label} need permission — open the extension popup and tap "Grant access", then run translate again. (${missingHosts.length} host${missingHosts.length > 1 ? 's' : ''} missing permission)`,
      );
      gateErr.grantHost = missingHosts[0];
      gateErr.grantHosts = missingHosts;
      throw gateErr;
    } else {
      // Gate passed — log which hosts were checked, so a pass is visible
      // in the log too (not only a block). Without this, a run that
      // translates 8 of 30 shows no gate line at all, and permission for
      // the listed hosts cannot be confirmed from the log.
      const gateHosts = [...new Set((images || []).map(im => { try { return new URL(im.src).hostname.toLowerCase(); } catch { return ''; } }).filter(Boolean))];
      // Run header — one line: how many pictures, on which hosts, how
      // many already translated. (Human-readable log, James, 2026-11-26.)
      const headerHosts = (inventoryHosts && inventoryHosts.length ? inventoryHosts : gateHosts).join(', ') || 'this page';
      // A missing grant on a big picture that did NOT make the inventory
      // (e.g. still loading) does not block this run — it is not being
      // translated — but it is logged, so the reason it never appears is
      // visible. (The old "inventory-diag big-pic hosts" line did this.)
      if (tailMissing.length) { diagPush('Host permission missing for ' + tailMissing.join(', ') + ' (pictures not in this run).');
        // Cache-only auto (round7 B2): the tail hosts were never
        // permission-checked (cache serve needs no fetch grant) and
        // this run must not pill/open the grant popup over pictures
        // it is not translating — record only, like a background pre.
        await surfaceMissingHosts(tabId, tailMissing, { ...opts, runId, pageUrl: tabUrl, recordOnly: !!opts.cacheOnlyAuto }); }
      // Pipelined: more pictures may still load, so the header count
      // is "so far", not the final total (SW-C M5).
      diagPush(`Run (v${BUILD} ${COMMIT}): ${runTotal} picture${runTotal === 1 ? '' : 's'}${pipe ? ' so far' : ''} on ${headerHosts}, ${runAlreadyDone} already translated, all hosts allowed`);
    }
    // Pipelined: the gate above covered exactly these pictures. Pictures
    // appended to `images` later were never seen by it, so the loop
    // checks each of them per image instead (see below).
    if (pipe) pipe.gatedCount = images.length;
    const failedImgs = [];
    // URLs of the finished images, for the free daily quota — the quota
    // counts distinct images only, so a re-translation of the same URL
    // is free (see addProUsageForImages).
    const doneSrcs = [];
    // doneCountEntries (function scope, above): finished images with
    // their size, for the quota count — one image counts as one,
    // whatever its height (long strips are 1:1). Cache serves are
    // excluded there: revisiting a cached page does no translation
    // work, so it must not count again (the distinct-URL dedupe is
    // per-day only, so a next-day revisit used to recount).
    // Per-picture failure detail for the run-end missed accounting (size,
    // host, reason) — failedImgs only carries the message string.
    const missedDetail = [];
    // Skipped pictures (below min size, over the cap) count as "not
    // translated" in the run summary, so the user knows why some pictures
    // on the page did not change.
    if (skipped.length) failedImgs.push(...skipped);
    let fallbackUrl = null;
    const fallbackGrantHosts = []; // hidden redirect hosts from fallback-tab reads
    let lastDoneExtra = null;
    let multi = images.length > 1;
    // GPU1 per-run downgrade: set on any GPU failure (error or hang),
    // so GPU is never retried again in THIS run. Next run tries GPU
    // fresh (per-run stick only, per spec). Shared across images in
    // this run; dies with the run in finally (runs.delete(runId)).
    let gpuDowngradedThisRun = false;
    // Per-image worker (nested: closes over runId, settings, tabId, tabUrl,
    // manualSrc, abortController, gpuDowngradedThisRun, opts). One image's
    // pixels are loaded just before its stages run; its pixel-bus keys are
    // dropped by the caller after each image, so only one image's bytes are
    // ever live alongside the WASM sessions.
    async function runOneImage(img, imgSetProgress, imgEmitDebug, imgTimings, imgPxKeys, imgT0, preCaptured, imgNo) {
      // Quota entry recorded when the picture's work is DONE (cache
      // written), not when render succeeds (James, 2026-12-17): a
      // render failure/cancel after completion keeps the cache, the
      // retry cache-serves free, and this entry is the one count.
      // The per-image loop skips its own push when quotaCounted is
      // set on the result. Manual runs never push (opts.auto gate;
      // countFinishedQuota also gates on it).
      let quotaEntryPushed = false;
      const noteWorkDone = () => {
        if (quotaEntryPushed || !opts.auto || !img.src) return;
        quotaEntryPushed = true;
        return pushDoneCountEntry(img);
      };
      // ---- 1. capture: the page's own picture (min-size gated), else viewport
      imgSetProgress('capture', 0.02);
      let t0 = performance.now();
      let rgba, w, h, mode, tier, attempts;
      // Per-image preCaptured wins (auto 403 fallback, one image at a time);
      // the run-level opts.preCaptured is the manual-send fallback for the
      // whole run. Either way the pixels were read from a background tab
      // where the image is same-origin, so skip the download tiers.
      const pre = preCaptured || opts.preCaptured;
      if (pre) {
        // 403 fallback: pixels were read from a background tab where the image
        // is same-origin. Skip the download tiers entirely; the rest of the
        // pipeline (detect → OCR → translate → inpaint → render) runs normally
        // on the original tab, replacing the picture in place.
        ({ rgba, w, h } = pre);
        mode = 'replace';
        tier = 'fallback-tab';
      } else {
        // 2.4.35 (T1-17): heartbeat — capture is bounded at 120s per
        // image, but a slow tier chain (page canvas 500ms + page fetch
        // 11s + worker fetch) on a stalled host, repeated across the
        // fallback path, can keep the run silent long enough to look
        // dead to the next trigger. Re-stamp the capture tick.
        try {
          // Cache-only still captures through the fetch tiers: a
          // pre-cached CORS/lazy picture has no readable page canvas,
          // and hashing its pixels is the only way to serve the
          // cache. A miss below returns noText — no new translation
          // runs and nothing counts.
          ({ rgba, w, h, mode, tier, attempts } = await withLivenessBeat(() => imgSetProgress('capture', 0.02), () => loadPipelineImagePixels(tabId, img, settings, tabUrl, { srcUrl: manualSrc, runId })));
        } catch (e) {
          if (opts.cacheOnlyAuto && !(e && e.cancelled)) return { ok: true, noText: true, cached: false };
          throw e;
        }
      }
      imgTimings.capture = Math.round(performance.now() - t0);
      // 2.4.5 fix 1: a fallback-tab picture's pixels were read before this
      // timer started, so the line above is ~0ms. The real read time rides
      // on pre.captureMs (timed inside fallbackCaptureViaTab) — use it.
      if (pre && pre.captureMs != null) imgTimings.capture = pre.captureMs;
      imgTimings.tier = tier;
      // Human-readable capture: one picture line (size, download bytes)
      // and one capture line (which tier won, how long, what the failed
      // tiers hit — plain words, not browser errors). The log answers
      // "internet or local?" on its own: page canvas is local (the picture
      // was already in the page); page/worker-fetch download it, so a slow
      // fetch with a big byte count is the server or the connection.
      const capAttempts = attempts || [];
      const capWin = capAttempts.find(a => a.ok);
      diagPush(`Picture ${imgNo || '?'}: ${w}x${h}${capWin && capWin.bytes != null ? ', ' + fmtBytes(capWin.bytes) : ''}`);
      const capFails = capAttempts.filter(a => !a.ok);
      let capLine = `  Captured by ${plainTierName(tier)} in ${imgTimings.capture} ms`;
      if (capFails.length) {
        const whys = capFails.map(a => {
          const t = a.tier === 'page-canvas' ? 'Page canvas' : a.tier === 'page-fetch' ? 'page fetch' : plainTierName(a.tier);
          return t + ' ' + shortCaptureWhy(a.error);
        });
        capLine += '. ' + whys.join(', ');
      }
      diagPush(capLine + '.');
      // Single source of truth for dimensions: normalize ALL capture tiers to
      // renderScale dims HERE, once. Tier 1a (page canvas) already downscales,
      // but tiers 1b/1c (fetches) return full-res — without this, detector
      // boxes, cache keys, and Tier-1 entries disagree on the coordinate system.
      // Everything downstream (detect, OCR, inpaint, cache) uses these scaled w/h.
      {
        const cs = renderScale(w, h);
        if (cs < 1) {
          const sw = Math.max(1, Math.round(w * cs)), sh = Math.max(1, Math.round(h * cs));
          rgba = resizeBilinearRGBA(rgba, w, h, sw, sh);
          w = sw; h = sh;
        }
      }
      const capMean = meanBrightness(rgba);
      if (opts.cacheOnlyAuto && isBlankCapture(rgba)) return { ok: true, noText: true, cached: false };
      if (isBlankCapture(rgba)) {
        throw new Error(
          `captured image came back blank (all pixels black) via "${tier}" — ` +
          `the page's picture could not be read. Reload the page and try again; ` +
          `if it persists, the site may be blocking pixel access.`);
      }
      // The data-URL image is only built in debug mode — in normal runs this
      // PNG encode of the full page is pure overhead.
      await imgEmitDebug('capture',
        { title: `Captured page — ${tier}, mean brightness ${capMean.toFixed(3)}`, image: settings.debugMode ? await rgbaToDataURL(rgba, w, h) : null, w, h, bytes: (capWin && capWin.bytes != null ? capWin.bytes : null), ms: imgTimings.capture });

      // ---- 1b. page cache: a page translated earlier in this session renders
      // instantly — no detection, OCR, inpaint, or translation. The stored entry
      // is re-sent as ct/render, so the content script re-composites the text
      // with the CURRENT font settings; font-size tweaks never invalidate it.
      // An early return inside try still runs the finally below (runs.delete +
      // dropping staged pixel payloads), so cleanup is unchanged.
      checkCancelled(runId);
      const cacheHit = await lookupPageCache(rgba, w, h, settings, tabId, tier, manualSrc || img.src);
      if (opts.cacheOnlyAuto && !(cacheHit && !cacheHit.partial && !cacheHit.tier1Only)) return { ok: true, noText: true, cached: false };
      // Incremental per-stage caching (2026-12-17): a partial hit
      // (OCR saved, inpaint not done; translations too when translate
      // finished) resumes the pipeline below with those stages
      // skipped. tier1Key is computed once here (digest memoized)
      // and reused by every stage save. stageSaved tracks which
      // stage saves landed; the completion backstop retries only
      // the ones that failed.
      let partialEntry = null, cachedTranslations = null, cachedBackend = null;
      const stageSaved = { ocr: false, inpaint: false, translate: false };
      let tier1Key = null;
      try { tier1Key = await buildCacheKeyTier1(rgba, w, h, settings); } catch { /* stage saves retry key build via backstop */ }
      if (cacheHit && cacheHit.partial) {
        partialEntry = cacheHit.entry;
        cachedTranslations = cacheHit.translations;
        cachedBackend = cacheHit.backend;
        tier1Key = cacheHit.tier1Key;
        stageSaved.ocr = true;
        if (cachedTranslations) stageSaved.translate = true;
        diagPush('  Resuming from cached ' + (cachedTranslations ? 'OCR + translation' : 'OCR') + ' — detect/OCR' + (cachedTranslations ? '/translate' : '') + ' skipped.');
        await restorePreDebugStages(imgEmitDebug, rgba, w, h, settings);
        await imgEmitDebug('cached', {
          title: 'Cached picture — partial (resume)',
          note: cachedTranslations
            ? 'Partial cache hit: OCR + translation from cache, only mask/inpaint ran on this visit.'
            : 'Partial cache hit: OCR from cache, mask/inpaint/translate ran on this visit.',
          rows: (partialEntry.blocks || []).map((b, i) => ({ text: b.text, translation: cachedTranslations ? cachedTranslations[i] : b.translation })),
          w, h, ms: imgTimings.capture,
        });
      } else if (cacheHit) {
        if (cacheHit.tier1Only) {
          // Translate-only path: Tier-1 gave us inpainted base + OCR blocks.
          // Translate to the new targetLang, store Tier-2, render.
          if (opts.drivePre) { const ok = await pretranslateTier1Only({ runId }, cacheHit.entry, cacheHit.tier1Key, settings, manualSrc || img.src); return { ok, cached: ok }; }
          const tier1Res = await renderFromTier1(tabId, runId, cacheHit.entry, cacheHit.tier1Key,
            settings, imgTimings, manualSrc || img.src, rgba, w, h, mode, tier, img.uid, imgSetProgress, noteWorkDone, img.frameId, !!img.frameUnknown);
          if (tier1Res) tier1Res.quotaCounted = quotaEntryPushed;
          const restoredPre = await restorePreDebugStages(imgEmitDebug, rgba, w, h, settings);
          await imgEmitDebug('cached', {
            title: 'Cached picture — Tier-1 (translate only)',
            note: restoredPre
              ? 'Pre-translated just now: stage tabs restored from the background pre-translate run. Only translation ran on this visit.'
              : 'Tier-1 cache hit: detect / OCR / mask / inpaint from cache, only translation ran.',
            rows: (cacheHit.entry.blocks || []).map(b => ({ text: b.text, translation: b.translation })),
            w, h, ms: imgTimings.translate,
          });
          if (tier1Res && tier1Res.ok && Number.isFinite(imgTimings.translate)) {
            diagPush(`  Translated by ${tier1Res.doneExtra?.backendLabel || settings.translationBackend} in ${imgTimings.translate} ms.`);
          }
          return tier1Res;
        }
        diagPush('  Served from cache.');
        const restoredPre = await restorePreDebugStages(imgEmitDebug, rgba, w, h, settings);
        await imgEmitDebug('cached', {
          title: 'Cached picture — served from cache',
          note: restoredPre
            ? 'Pre-translated just now: stage tabs restored from the background pre-translate run.'
            : 'Full cache hit: detect / OCR / mask / inpaint / translate skipped. Rows are the stored blocks.',
          rows: (cacheHit.blocks || []).map(b => ({ text: b.text, translation: b.translation })),
          w, h, ms: imgTimings.capture,
        });
        if (opts.drivePre) return { ok: true, cached: true };
        return await renderFromPageCache(tabId, runId, cacheHit, settings, imgTimings, manualSrc || img.src, { fromCache: true, uid: img.uid, onProgress: imgSetProgress, frameId: img.frameId, frameUnknown: !!img.frameUnknown });
      }

      // ---- 2. detection (+ tall-image slicing). Skipped on a
      // partial resume: blocks come from the cached OCR entry.
      let blocks = null;
      let effSettings = settings;
      if (partialEntry) {
        blocks = partialEntry.blocks.map(b => ({ ...b }));
        if (settings.sourceLang === 'auto') {
          effSettings = { ...settings, sourceLang: partialEntry.sourceLang || detectPageLang(blocks.map(b => b.text)) || 'ja' };
        }
        for (const b of blocks) if (!b.source_lang) b.source_lang = effSettings.sourceLang;
        imgTimings.detect = 0; imgTimings.blocks = 0; imgTimings.ocr = 0;
        imgTimings.blockCount = blocks.length;
        // Inpaint still needs ML (mask is pure JS); bypass-inpaint
        // resume needs no model at all.
        if (!settings.bypassInpaint) { await ensureModels(true); await ensureMlPrepped(); }
      } else {
      checkCancelled(runId);
      // Detect checkpoint resume: exact-picture geometry saved before a
      // previous OCR death — skip detect, go straight to OCR below.
      let checkpointBlocks = null;
      try {
        if (tier1Key) {
          const got = await chrome.storage.local.get('ctDetectCheckpoint');
          const cp = got && got.ctDetectCheckpoint;
          if (cp && checkpointKeyMatches(cp.key, tier1Key) && ocrCheckpointFresh(cp) && cp.w === w && cp.h === h && Array.isArray(cp.blocks) && cp.blocks.length) checkpointBlocks = cp.blocks;
        }
      } catch {}
      if (checkpointBlocks) {
        blocks = checkpointBlocks.map(x => ({ ...x, text: '' }));
        imgTimings.detect = 0; imgTimings.blocks = 0; imgTimings.blockCount = blocks.length;
        diagPush('  Resuming from detect checkpoint (' + blocks.length + ' block(s)) — detect skipped, OCR next.');
        await ensureModels(); await ensureMlPrepped();
      } else {
      // 2.4.30 (R2): the model wait is lazy — it runs here, after the
      // cache lookup above, so a full cache hit never waits for models.
      // The one-time ML prep (LaMa preload / thread info / GPU warmup)
      // runs with it, on the first picture that needs ML.
      await ensureModels();
      if (cacheEngineFlipped && !partialEntry) { cacheEngineFlipped = false; try { tier1Key = await buildCacheKeyTier1(rgba, w, h, settings); } catch {} }
      await ensureMlPrepped();
      imgSetProgress('detect', 0.1);
      t0 = performance.now();
      let detections, detectInputMean = null;
      const callDetect = async () => {
      if (h / w > 3.5) {
        // 2.4.32 (T1-2): per-slice tick — the sliced loop is the only
        // multi-call detect path, and without a tick a tall strip goes
        // silent past the 5-minute staleness bound (see detectSliced).
        // The pre-translate call site passes no tick: pre-translate runs
        // are exempt from the staleness readers, and ticking there would
        // broadcast stray progress for a run with no pill.
        detections = await detectSliced(rgba, w, h, settings.detectionThreshold, runId, imgPxKeys,
          (done, total) => imgSetProgress('detect', 0.1 + 0.15 * done / total));
      } else {
        // NOTE: pixel bytes go through the IDB pixel bus — chrome.runtime
        // messaging drops ArrayBuffers sent from the service worker.
        const pxKey = `detect:${runId}`;
        imgPxKeys.push(pxKey);
        await pixelPut(pxKey, rgba.buffer);
        // 2.4.35 (T1-17): heartbeat — the non-sliced detect had none, so
        // one call (+ its retry, + queueing behind another job's ML call)
        // could stay silent most of the 5-minute staleness bound with
        // ticks only at completion. Same re-stamp as the OCR beat below.
        // (ml-bridge caps ML_DETECT at 30s, so the single-call silence is
        // 60s with retry — the beat covers the queueing case, where a
        // pre-translate ML call ahead of it pushes the total past 5 min.)
        const r = await withLivenessBeat(() => imgSetProgress('detect', 0.1), () => callMlChecked(runId, { type: MSG.ML_DETECT, key: pxKey, width: w, height: h, threshold: settings.detectionThreshold, runId, recycleAfter: true }));
        detections = r.boxes;
        detectInputMean = r.inputMean;
        if (detectInputMean != null && detectInputMean < 0.004) {
          throw new Error(`the detector received a blank image (input mean ${detectInputMean}) ` +
            `although the capture looked fine (mean ${capMean.toFixed(3)}) — pixel data was lost ` +
            `between capture and detection. Reload the page and try again.`);
        }
      }
      };
      try {
        await callDetect();
      } catch (e) {
        // Round-7 HIGH C4 (detector twin): detector deleted
        // after ensureModels, during detect load — re-enter
        // the wait (delete aftermath re-downloads it) and
        // retry the CURRENT picture once, never the generic
        // missing-model error. Present detector = genuine
        // failure, original error stands.
        if (e && e.cancelled) throw e;
        const ds = await getModelDownloadState({ onlyGroups: ['detector'] }).catch(() => null);
        if (!ds || !ds.missing.length) throw e;
        diagPush('Detector deleted during detection — re-downloading for this picture.');
        modelsReady = false; modelsError = null;
        await ensureModels();
        await callDetect();
      }
      // Stage time is wall-clock from stage start (t0, set when the stage
      // received the captured pixels) to when the detections are ready.
      // r.ms is the worker's own compute time only — it misses pixelPut,
      // message transit, the ML queue wait, the ready wait, and model load.
      // The stage clock starts when the stage gets its input (James's rule)
      // and counts everything after that. Same measurement for the sliced
      // and non-sliced paths.
      imgTimings.detect = Math.round(performance.now() - t0);
      imgSetProgress('detect', 0.25);
      await imgEmitDebug('detect', {
        title: `Detection — ${detections.length} boxes @ ≥${settings.detectionThreshold}` +
          (detectInputMean != null ? ` (detector input mean ${detectInputMean})` : ''),
        boxes: detections, w, h, threshold: settings.detectionThreshold, ms: imgTimings.detect,
        image: settings.debugMode ? await rgbaToDataURL(rgba, w, h) : null,
      });

      // ---- 3. text blocks
      checkCancelled(runId);
      t0 = performance.now();
      blocks = buildBlocks(detections, w, h, rgba, settings);
      imgTimings.blocks = Math.round(performance.now() - t0);
      imgTimings.blockCount = blocks.length;
      imgSetProgress('blocks', 0.3);
      // Promotion visibility: how many blocks came from bubbles with no
      // text box. 0 on a page where detection is already good (no-op).
      // A large number here on other pages would mean over-firing.
      if (blocks.promotedCount) diagPush(`  ${blocks.promotedCount} text block${blocks.promotedCount === 1 ? '' : 's'} came from bubbles with no text box.`);
      await imgEmitDebug('blocks', {
        title: `Text blocks — ${blocks.length}` + (blocks.promotedCount ? ` (${blocks.promotedCount} promoted from bubbles)` : ''),
        blocks: blocks.map((b, i) => ({
          i, text_class: b.text_class,
          xyxy: b.xyxy.map(v => Math.round(v)),
          bubble_xyxy: b.bubble_xyxy ? b.bubble_xyxy.map(v => Math.round(v)) : null,
          font_color: b.font_color,
        })),
        ms: imgTimings.blocks,
      });
      // No text found: nothing to translate, inpaint, render, or cache
      // (writePageCache refuses empty blocks, so the next visit
      // re-detects). Return early so the picture is NOT counted toward
      // the free quota either — counting it would charge the user for
      // nothing, and again on every revisit. The caller skips it in
      // doneImgs/doneCountEntries when r.noText is set.
      if (!blocks.length) { diagPush('  No text in this picture.'); return { ok: true, noText: true }; }
      // Detect checkpoint: if the process dies in OCR (Orion), the next
      // run on this exact picture skips detect and goes straight to OCR.
      try {
        if (tier1Key) await chrome.storage.local.set({ ctDetectCheckpoint: {
          key: checkpointKeyFor(tier1Key), w, h, at: Date.now(),
          blocks: blocks.map(b => ({ xyxy: b.xyxy, bubble_xyxy: b.bubble_xyxy, text_class: b.text_class, font_color: b.font_color, source_lang: b.source_lang || '' })),
        } });
      } catch {}

      } // end fresh detect/blocks (skipped on detect-checkpoint resume)
      // ---- 4. OCR (sequential — the mask stage needs blk.text, so it must
      // wait for OCR; see buildBlockMaskData's `if (!blk.text ...)` guard).
      checkCancelled(runId);
      imgSetProgress('ocr', 0.38);
      {
        // DIAG (2.0.9): prep = crop building + pixelPut; call = the ML round
        // trip; load rides on r.loadMs. The stage time (imgTimings.ocr) is
        // wall-clock from ocrPrepT0, so it includes prep, transit, queue
        // wait, and model load if it happens during the stage. r.ms is the
        // worker's own compute time only and under-counts the stage.
        const ocrPrepT0 = performance.now();
        const crops = [];
        const ocrStats = new Map();
        let ocrEngineLabel = '', ocrCallMs = 0;
        const lowMemOcr = isLowMemoryDevice();
        // Per-crop checkpoint (low-memory only): attempt persisted BEFORE
        // each ML call, result persisted right after. A process kill
        // resumes at the next unfinished crop; a crop killing twice is
        // skipped failed. Desktop keeps the one batch call.
        let ocrCp = null;
        const saveOcrCp = async () => { try { if (ocrCp) await chrome.storage.local.set({ ctOcrCheckpoint: ocrCp }); } catch {} };
        if (lowMemOcr && tier1Key) {
          try {
            const got = await chrome.storage.local.get('ctOcrCheckpoint');
            const cp = got && got.ctOcrCheckpoint;
            ocrCp = validOcrCheckpoint(cp, tier1Key, w, h, blocks.length) ? cp : newOcrCheckpoint(checkpointKeyFor(tier1Key), w, h, blocks.length);
          } catch { ocrCp = newOcrCheckpoint(checkpointKeyFor(tier1Key), w, h, blocks.length); }
          const prog = ocrCheckpointProgress(ocrCp);
          if (prog.done || prog.failed) diagPush('  OCR checkpoint resume: ' + prog.done + ' done, ' + prog.failed + ' failed-skipped, ' + prog.remaining + ' remaining.');
          for (let i = 0; i < blocks.length; i++) {
            const st = ocrCropState(ocrCp, i);
            if (st === 'done') {
              const res = ocrCp.results[i];
              blocks[i].text = res.text;
              ocrStats.set(i, { chars: res.chars, chunks: res.chunks, hitCeiling: res.hitCeiling, stopped: res.stopped, skipped: !!res.skipped });
            } else if (st === 'failed') {
              diagPush('  OCR crop ' + i + ' failed: killed the background at normal, half-size, and split. Reporting failure, not skipping.');
              // Clear the checkpoint: keeping it made every later run
              // fail permanently at this crop. Next run starts fresh.
              try { await chrome.storage.local.remove(['ctDetectCheckpoint', 'ctOcrCheckpoint']); } catch {}
              throw new Error('OCR could not read one text bubble on this device (the background died at normal, half-size, and split attempts). Translation stopped instead of skipping it.');
            }
          }
          await saveOcrCp();
        }
        const pendingIds = blocks.map((b, i) => i).filter(i => !ocrCp || ocrCropState(ocrCp, i) === 'pending');
        if (!lowMemOcr) {
          for (const i of pendingIds) {
            const b = blocks[i];
            const c = cropForBlock(rgba, w, h, b.xyxy, b.bubble_xyxy);
            if (!c) continue;
            const pxKey = `ocr:${runId}:${i}`;
            imgPxKeys.push(pxKey);
            await pixelPut(pxKey, c.data.buffer);
            crops.push({ id: i, key: pxKey, data: settings.debugMode ? c.data : null, width: c.w, height: c.h, x: c.x, y: c.y, bw: b.xyxy[2] - b.xyxy[0], bh: b.xyxy[3] - b.xyxy[1] });
          }
        }
        const ocrPrepMs = Math.round(performance.now() - ocrPrepT0);
        // Delete during detect/blocks (HIGH 4): re-check models
        // before OCR so the CURRENT picture recovers — auto
        // Baberu, Korean re-download — instead of failing on the
        // offscreen generic missing-model error. A flip rebuilds
        // the Tier-1 key under the engine that will actually OCR.
        await ensureModels();
        if (cacheEngineFlipped) { cacheEngineFlipped = false; try { tier1Key = await buildCacheKeyTier1(rgba, w, h, settings); } catch {} }
        diagPush('  OCR prep: ' + pendingIds.length + ' crop(s) pending in ' + ocrPrepMs + 'ms; dispatching ML_OCR' + (lowMemOcr ? ' one crop at a time (checkpointed).' : '.'));
        try { persistDiagStage(runId, 'ocr-load'); } catch {}
        const ocrCallT0 = performance.now();
        const ocrWaitT0 = Date.now();
        const ocrBeat = setInterval(() => {
          diagPush('  OCR waiting ' + Math.round((Date.now() - ocrWaitT0) / 1000) + 's (background alive; ML worker in load/inference).');
          try { touchRun(runId); } catch {}
        }, 15000);
        try {
          if (lowMemOcr) {
            // Sequential: build one crop, mark attempt, call, persist
            // result, drop pixels — never all crops resident at once.
            // Retry after a kill is smaller: attempt 2 half-size,
            // attempt 3 split in two halves. Still dying = failed run,
            // never a skipped bubble counted as success.
            for (let pi = 0; pi < pendingIds.length; pi++) { const i = pendingIds[pi];
              checkCancelled(runId);
              const b = blocks[i];
              let c = cropForBlock(rgba, w, h, b.xyxy, b.bubble_xyxy);
              if (!c) { if (ocrCp) { recordOcrResult(ocrCp, { id: i, text: '', skipped: true }); await saveOcrCp(); } continue; }
              const attempt = ocrCp ? (ocrCp.attempts[i] || 0) + 1 : 1;
              const strategy = ocrStrategyForAttempt(attempt);
              if (strategy !== 'normal') diagPush('  OCR crop ' + i + ' retry attempt ' + attempt + ': ' + strategy + ' (previous attempt killed the background).');
              if (ocrCp) { markOcrAttempt(ocrCp, i); await saveOcrCp(); }
              // Sub-crops for this strategy: [crop] normal/half, two halves split.
              let subs = [];
              if (strategy === 'half') {
                const dw = Math.max(1, Math.round(c.w / 2)), dh = Math.max(1, Math.round(c.h / 2));
                subs = [{ data: resizeBilinearRGBA(c.data, c.w, c.h, dw, dh), w: dw, h: dh }];
              } else if (strategy === 'split') {
                if (c.w >= c.h) {
                  const mx = Math.floor(c.w / 2);
                  subs = [cropRGBA(c.data, c.w, 0, 0, mx, c.h), cropRGBA(c.data, c.w, mx, 0, c.w, c.h)];
                } else {
                  const my = Math.floor(c.h / 2);
                  subs = [cropRGBA(c.data, c.w, 0, 0, c.w, my), cropRGBA(c.data, c.w, 0, my, c.w, c.h)];
                }
              } else subs = [{ data: c.data, w: c.w, h: c.h }];
              crops.push({ id: i, key: `ocr:${runId}:${i}`, data: null, x: c.x, y: c.y, width: c.w, height: c.h });
              c = null;
              const texts = [];
              let lastRes = null;
              try {
              for (let si = 0; si < subs.length; si++) {
                const sub = subs[si];
                const pxKey = `ocr:${runId}:${i}:${si}`;
                imgPxKeys.push(pxKey);
                await pixelPut(pxKey, sub.data.buffer);
                const cropMsg = { id: i, key: pxKey, width: sub.w, height: sub.h };
                subs[si] = null;
                const r = await withLivenessBeat(() => imgSetProgress('ocr', 0.38), () => callMlChecked(runId, {
                  type: MSG.ML_OCR, runId, sourceLang: settings.sourceLang, useDistil: runUseDistil, useHayai: runUseHayai,
                  debug: !!settings.debugMode,
                  // Recycle only after the LAST crop's last sub-crop:
                  // per-crop recycle reloaded the OCR model for every
                  // crop (HIGH3), and a split crop's first half is not
                  // a stage boundary either.
                  recycleAfter: pi === pendingIds.length - 1 && si === subs.length - 1,
                  crops: [cropMsg],
                }));
                ocrEngineLabel = (MODEL_GROUPS.find(g => g.id === r.engine) || {}).label || r.engine || '';
                imgTimings.ocrEngine = r.engine || '';
                lastRes = (r.results && r.results[0]) || { id: i, text: '', chars: 0 };
                if (lastRes.text && lastRes.text.trim()) texts.push(lastRes.text.trim());
                try { await pixelDrop(pxKey); } catch {}
              }
              } catch (e) {
                // Survived error (timeout/cancel/model): only a process
                // kill may burn the attempt — roll it back.
                if (ocrCp) { unmarkOcrAttempt(ocrCp, i); await saveOcrCp(); }
                throw e;
              }
              subs = null;
              const combined = { ...(lastRes || {}), id: i, text: texts.join(' '), chars: texts.join(' ').length, skipped: false };
              blocks[i].text = combined.text;
              if (combined.bad) diagPush('OCR bad block dropped (crop ' + i + '): ' + String(combined.badText || '').slice(0, 80)); else if (combined.fallbackKept) diagPush('OCR fallback failed — kept Hayai text (crop ' + i + ').');
              ocrStats.set(i, { chars: combined.chars, chunks: combined.chunks || 0, hitCeiling: !!combined.hitCeiling, stopped: combined.stopped || '', skipped: false });
              if (ocrCp) { recordOcrResult(ocrCp, combined); await saveOcrCp(); }
              const prog = ocrCp ? ocrCheckpointProgress(ocrCp) : null;
              if (prog) imgSetProgress('ocr', 0.38 + 0.17 * (prog.done + prog.failed) / Math.max(1, prog.done + prog.failed + prog.remaining));
            }
          } else if (crops.length) {
            const callOcr = () => withLivenessBeat(() => imgSetProgress('ocr', 0.38), () => callMlChecked(runId, {
              type: MSG.ML_OCR, runId, sourceLang: settings.sourceLang, useDistil: runUseDistil, useHayai: runUseHayai,
              debug: !!settings.debugMode, recycleAfter: !runUseDistil,
              crops: crops.map(({ id, key, width, height }) => ({ id, key, width, height })),
            }));
            let r;
            try {
              r = await callOcr();
          } catch (e) {
            // Delete landing after the re-check, during OCR load:
            // same recovery, once. ensureModels re-enters the wait
            // (auto fallback / Korean re-download); its failure is
            // the clear download error, never the generic missing
            // one. Anything else keeps the original error.
            if (e && e.cancelled) throw e;
            const hs = runUseHayai
              ? await getModelDownloadState({ includeHayai: true, onlyGroups: ['ocr-hayai'] }).catch(() => null)
              : null;
            const recovery = hayaiOcrDeleteRecovery({
              sourceLang: settings.sourceLang, useHayai: runUseHayai,
              missing: !!(hs && hs.missing.length),
            });
            // Round-5 HIGH C1 (Baberu twin): required Baberu
            // deleted during OCR load recovers the same way —
            // re-enter the wait (delete aftermath re-downloads
            // it) and retry this picture once.
            let baberuRecovery = false;
            if (recovery === 'none' &&
                !(settings.sourceLang === 'ko' && runUseHayai)) {
              const bs = await getModelDownloadState({ onlyGroups: ['ocr-baberu'] }).catch(() => null);
              baberuRecovery = baberuOcrDeleteRecovery({
                includeBaberu: true, missing: !!(bs && bs.missing.length),
              });
            }
            // Round-8 HIGH C1 (Distil twin): deleted during OCR
            // load under ja+test flips to Baberu and retries
            // this picture — Baberu was gated ready, so no
            // re-wait unless Baberu/Hayai recovery also fires.
            let distilRecovery = false;
            if (runUseDistil) {
              const ds = await getModelDownloadState({ includeDistil: true, onlyGroups: ['ocr-distil'] }).catch(() => null);
              distilRecovery = distilBaberuFallbackWanted({
                useDistil: true, missing: !!(ds && ds.missing.length),
                deleteInProgress: modelDeleteInProgress.has('ocr-distil'),
              });
            }
            if (recovery === 'none' && !baberuRecovery && !distilRecovery) throw e;
            if (distilRecovery) {
              runUseDistil = false;
              setCacheOcrEngine(settings, runUseHayai, runUseDistil);
              cacheEngineFlipped = true;
              diagPush('Distil OCR deleted during OCR — Japanese falls back to Baberu for this picture.');
            }
            if (recovery !== 'none' || baberuRecovery) {
              diagPush(baberuRecovery
                ? 'Baberu OCR deleted during OCR — re-downloading for this picture.'
                : 'Korean OCR deleted during OCR — ' +
                  (recovery === 'baberu' ? 'auto falls back to Baberu for this picture.' : 're-downloading for this picture.'));
              modelsReady = false;
              modelsError = null;
              await ensureModels();
            }
            if (cacheEngineFlipped) { cacheEngineFlipped = false; try { tier1Key = await buildCacheKeyTier1(rgba, w, h, settings); } catch {} }
            r = await callOcr();
          }

            ocrEngineLabel = (MODEL_GROUPS.find(g => g.id === r.engine) || {}).label || r.engine || '';
            imgTimings.ocrEngine = r.engine || '';
            for (const res of r.results) {
              blocks[res.id].text = res.text;
              if (res.bad) diagPush('OCR bad block dropped (crop ' + res.id + '): ' + String(res.badText || '').slice(0, 80)); else if (res.fallbackKept) diagPush('OCR fallback failed — kept Hayai text (crop ' + res.id + ').');
              ocrStats.set(res.id, { chars: res.chars, chunks: res.chunks, hitCeiling: res.hitCeiling, stopped: res.stopped, skipped: !!res.skipped });
            }
          }
        } finally { clearInterval(ocrBeat); }
        ocrCallMs = Math.round(performance.now() - ocrCallT0);
        // Stage time is wall-clock from stage start (ocrPrepT0, set when the
        // stage received the blocks) to when the OCR results are assigned.
        // It includes prep (crop building + pixelPut), message transit, the
        // ML queue wait, the ready wait, and model load if it happens during
        // the stage (first run). ocrCallMs / ocrPrepMs stay measured as
        // diagnostics (call and prep splits).
        imgTimings.ocr = Math.round(performance.now() - ocrPrepT0);
        imgSetProgress('ocr', 0.55);
        const ocrThumbs = [];
        // Thumbnails are debug-panel only — skip the 40 canvas encodes in normal runs.
        if (settings.debugMode) {
          for (const c of crops.filter(x => x.data).slice(0, 40)) {
            ocrThumbs.push({
              id: c.id, text: blocks[c.id].text,
              ...(ocrStats.get(c.id) || {}),
              thumb: await rgbaToDataURL(c.data, c.width, c.height, 200),
            });
          }
        }
        const ocrTextCount = blocks.filter(b => b.text && b.text.trim()).length;
        const clippedCount = [...ocrStats.values()].filter(s => s.hitCeiling).length;
        await imgEmitDebug('ocr', {
          title: `OCR — ${crops.length} crops, ${ocrTextCount} with text${ocrEngineLabel ? ` (${ocrEngineLabel})` : ''}` +
            (clippedCount ? `, ${clippedCount} hit the 256-char model cap (re-OCR'd in chunks)` : ''),
          crops: ocrThumbs, ms: imgTimings.ocr,
        });
      }

      // Auto-detect source language: Baberu reads all four scripts, so vote
      // across the OCR'd blocks. Undetectable -> 'ja', the old default.
      if (settings.sourceLang === 'auto') {
        const detected = detectPageLang(blocks.map(b => b.text));
        effSettings = { ...settings, sourceLang: detected || 'ja' };
        for (const b of blocks) b.source_lang = effSettings.sourceLang;
      }
      // OCR done: save blocks NOW (partial Tier-1), before the
      // parallel branches — a translate/inpaint failure or cancel
      // after this point no longer discards the OCR work.
      if (tier1Key) stageSaved.ocr = await writeOcrCache(tier1Key, w, h, blocks, effSettings, settings, tabId, mode);
      try { await chrome.storage.local.remove(['ctDetectCheckpoint', 'ctOcrCheckpoint']); } catch {}
      } // end fresh detect/blocks/OCR (skipped on partial resume)
      // Blocks exist but OCR read no text in any of them: same
      // no-text outcome as zero blocks above. Return BEFORE
      // translate/mask/inpaint — the old path ran all three on empty
      // text, rendered the inpainted base, and noteWorkDone counted
      // the picture toward the free quota for producing nothing
      // (and again on every revisit, since writeOcrCache rightly
      // refuses to cache all-empty OCR). A partial resume cannot
      // reach this: lookupPageCache already rejects all-empty
      // partials. The caller skips doneImgs/doneCountEntries on
      // r.noText.
      if (!blocks.some(b => b && typeof b.text === 'string' && b.text.trim())) {
        diagPush('  No text in this picture (OCR found no text).');
        return { ok: true, noText: true };
      }
      // Failover is free, not a Pro feature (2026-11-26): never gated by
      // the daily limit, so a Gemini failure always falls over to Google.

      // ---- 5+6+7. translate || (mask -> inpaint). Translate and mask both need
      // only the OCR text and are independent of each other (translate: network
      // I/O here; mask: CPU here). Inpaint needs the mask, so it chains off the
      // mask promise and starts as soon as the mask is done — it does not wait
      // for translate. Render waits for both translate and inpaint.
      checkCancelled(runId);
      const par = { translate: 0, mask: 0, inpaint: 0 };
      let parMax = 0.58;
      const parProgress = (branch, frac) => {
        par[branch] = frac;
        parMax = Math.max(parMax, 0.58 + 0.32 * (par.translate + par.mask + par.inpaint) / 3);
        imgSetProgress(branch, parMax);
      };
      // Long tiled inpaints feed per-tile progress through this (Firefox: the
      // ML host shares this page; Chrome: forwarded from the offscreen doc).
      // The pill keeps moving instead of looking stalled at one percentage
      // for minutes.
      runs.get(runId).onInpaintProgress = (frac) => parProgress('inpaint', frac);
      const runTranslate = async () => {
        parProgress('translate', 0);
        const t0t = performance.now();
        // Partial resume with cached translations: no backend call.
        if (cachedTranslations) {
          blocks.forEach((b, i) => { b.translation = cachedTranslations[i] || ''; b.backendUsed = cachedBackend || settings.translationBackend; });
          parProgress('translate', 1);
          await imgEmitDebug('translate', {
            title: `Translation — from cache (${BACKEND_LABEL[cachedBackend] || cachedBackend || settings.translationBackend})`,
            rows: blocks.map(b => ({ text: b.text, translation: b.translation, backend: b.backendUsed })),
            ms: 0,
          });
          return { translateMs: 0 };
        }
        // 30s aborts the CURRENT attempt so translateBlocks can fail over:
        // rejecting the race directly used to bypass failover entirely, so a
        // stalled backend never failed over. The 60s backstop kills a
        // run wedged past stall (30s) + rescue (20s).
        const TRANSLATE_TIMEOUT_MS = 30000;
        const TRANSLATE_BACKSTOP_MS = 60000;
        let timeoutId = null, backstopId = null;
        // 2.4.22 (SW-B-1): per-translate controller, like renderFromTier1 —
        // the 30s timer aborts only THIS translate, not the run-shared
        // controller (see pretranslateImage for why that poisoned the run).
        const translateController = new AbortController();
        if (abortController.signal?.aborted) { try { translateController.abort(); } catch {} }
        else abortController.signal?.addEventListener('abort', () => { try { translateController.abort(); } catch {} }, { once: true });
        timeoutId = setTimeout(() => {
          try { translateController.abort(); } catch { /* already aborted */ }
        }, TRANSLATE_TIMEOUT_MS);
        const backstopP = new Promise((_, reject) => {
          backstopId = setTimeout(() => {
            try { translateController.abort(); } catch {}
            reject(new Error('translate timed out — the translation backend may be stuck'));
          }, TRANSLATE_BACKSTOP_MS);
        });
        let translated;
        try {
          const failoverNotice = (p) => {
            if (p && p.failoverFrom && p.failoverTo) {
              logFailoverLine(p);
              chrome.tabs.sendMessage(tabId, {
                type: MSG.PILL_NOTICE,
                text: `Engine ${p.failoverFrom} failed — retrying with ${p.failoverTo}`,
                sticky: false,
              }).catch(() => {});
            }
          };
          translated = await Promise.race([
            translateBlocks(blocks, effSettings, failoverNotice, translateController.signal, 30000, () => isCancelled(runId)),
            backstopP,
          ]);
        } finally {
          if (timeoutId) clearTimeout(timeoutId);
          if (backstopId) clearTimeout(backstopId);
        }
        blocks.forEach((b, i) => { b.translation = translated[i]; });
        const translateMs = Math.round(performance.now() - t0t);
        // Translate done: save Tier-2 NOW, before any cancel check —
        // an inpaint failure/cancel after this must not discard the
        // translation (per-stage caching, 2026-12-17).
        if (tier1Key) stageSaved.translate = await writeTranslateCache(tier1Key, blocks, settings, tabId);
        checkCancelled(runId);
        parProgress('translate', 1);
        await imgEmitDebug('translate', {
          // Title shows the backend that ACTUALLY translated, not the
          // configured one — after failover they differ, and the old title
          // always said Google even when Gemini/LM Studio did the work.
          title: `Translation — ${BACKEND_LABEL[blocks[0]?.backendUsed || settings.translationBackend] || settings.translationBackend}`,
          rows: blocks.map(b => ({ text: b.text, translation: b.translation, backend: b.backendUsed || settings.translationBackend })),
          ms: translateMs,
        });
        return { translateMs };
      };
      const runMask = async () => {
        parProgress('mask', 0);
        const t0m = performance.now();
        const pageGray = toGrayU8(rgba, w, h);
        const { mask: fullMask, entries } = generateMask(rgba, w, h, pageGray, blocks, 5);
        const maskMs = Math.round(performance.now() - t0m);
        parProgress('mask', 1);
        await imgEmitDebug('mask', {
          title: `Mask — ${entries.length} block masks`,
          mask: settings.debugMode ? await rgbaToDataURL(maskToRGBA(fullMask, w, h), w, h) : null, ms: maskMs,
        });
        return { fullMask, entries, maskMs };
      };
      // Inpaint done: encode + save complete Tier-1 NOW (per-stage
      // caching, 2026-12-17) — a translate failure/cancel after this
      // must not discard the inpaint. The encode overlaps the
      // parallel translate branch on Chrome; the completion path
      // reuses finalDataUrl instead of re-encoding.
      const saveInpaintStage = async (inpainted) => {
        const finalDataUrl = await rgbaToDataURL(inpainted, w, h, Math.max(w, h));
        if (tier1Key) stageSaved.inpaint = await writeInpaintCache(tier1Key, w, h, finalDataUrl, blocks, effSettings, settings, tabId, mode);
        return finalDataUrl;
      };
      const runInpaint = async ({ fullMask, entries, maskMs }) => {
        checkCancelled(runId);
        // Skip-inpaint (Debug setting): skip LaMa entirely — the translated text
        // renders over the original image. The model is never loaded, so
        // a device that dies loading LaMa stays alive.
        if (settings.bypassInpaint) {
          parProgress('inpaint', 1);
          const inpainted = new Uint8ClampedArray(rgba);
          const finalDataUrl = await saveInpaintStage(inpainted);
          return { inpainted, finalDataUrl, inpaintMs: 0, maskMs, totalInpaintMs: 0 };
        }
        // Round-7 HIGH C4: inpaint deleted after OCR (during
        // translate/mask) — re-check before the ML call so the
        // CURRENT picture re-waits for the delete aftermath's
        // re-download instead of failing on deleted bytes.
        // Ready + no delete since = returns at once.
        await ensureModels(true);
        parProgress('inpaint', 0);
        const t0i = performance.now();
        // DIAG (2.0.5): phase split of the inpaint stage, so one Mac run
        // shows where the stage time goes (prep / model load / GPU run /
        // paste / round-trip call / stage total). loadMs/readyMs ride on
        // r from the ML handler; the rest is timed here.
        let inpaintPath = 'wasm';
        let prepMs = 0, callMs = 0, pasteMs = 0, splitLoadMs = 0, splitReadyMs = null, splitTileMax = 0, splitHostMs = null, splitDocMs = null;
        // 2.0.27: the merge uses the LEARNED spread for this path
        // (gpu on Chrome, wasm1 on Firefox), starting at 1.3 and
        // adjusting from real runs (see readInpaintSpread above).
        const spreadMap = await readInpaintSpread();
        const mergeKey = directHandlers() ? 'wasm1' : 'gpu';
        const mergeSpread = spreadMap[mergeKey] || INPAINT_COST_SPREAD;
        const { boxes: patchBoxes, predictedMs, counts: patchCounts } = mergeBoxesByCost(entries, {
          // 2.0.14: cost-based merge (see textblock.js) — merge only when
          // the merged patch is predicted cheaper than the two apart.
          // Expected path: Chrome tries GPU first (tileMax 1024); Firefox
          // is WASM 1-thread (tileMax 512). A Chrome GPU failure falls back
          // to WASM on these same patches, as before.
          tileMax: directHandlers() ? TILE_MAX : 1024,
          ...(directHandlers() ? INPAINT_COST.wasm1 : INPAINT_COST.gpu),
          spread: mergeSpread,
        });
        const patches = [];
        for (const [i, pb] of patchBoxes.entries()) {
          checkCancelled(runId);
          const [x1, y1, x2, y2] = pb.map(Math.round);
          const pxKey = `inpaint:${runId}:${i}`;
          const maskKey = `inpaint-mask:${runId}:${i}`;
          imgPxKeys.push(pxKey, maskKey);
          await pixelPut(pxKey, cropRGBA(rgba, w, x1, y1, x2, y2).data.buffer);
          // Keep the mask bytes in memory too: the offscreen handler only
          // peeks the pixel-store copy (inputs are dropped by the pipeline
          // finally, not on read), but we need the mask again at compositing
          // time for mask-aware paste. pixelPut copies, so this view stays
          // valid.
          const maskData = cropMask1(fullMask, w, x1, y1, x2, y2);
          await pixelPut(maskKey, maskData.buffer);
          patches.push({ id: i, x: x1, y: y1, key: pxKey, maskKey, maskData, width: x2 - x1, height: y2 - y1 });
        }
        prepMs = Math.round(performance.now() - t0i);
        const inpainted = new Uint8ClampedArray(rgba);
        let inpaintMs = 0;
        if (patches.length) {
          const wirePatches = patches.map(({ id, key, maskKey, width, height }) => ({ id, key, maskKey, width, height }));
          let r;
          // GPU1 (Firefox only): LaMa on WebGPU in a dedicated worker,
          // tried first when the browser exposes WebGPU. Any GPU failure
          // except user cancel (error, buffer error, OOM, or a hang
          // caught by the 60s inactivity watchdog in ml-bridge.js)
          // downgrades to WASM and retries once via the preloaded shared
          // worker, then sticks to WASM for the rest of this run. The
          // full error text is logged (no cut) so the panel log shows
          // exactly how GPU died. Cancelled runs never fall back:
          // checkCancelled throws before the downgrade. Chrome takes
          // the GPU1-Chrome branch below (offscreen-document GPU worker).
          // If WebGPU is not exposed, one line explains why GPU was
          // skipped, so a missing navigator.gpu is visible, not silent.
          const callT0 = performance.now();
          const inpaintMissingNow = async () => {
            const is = await getModelDownloadState({ onlyGroups: ['inpaint'] }).catch(() => null);
            return !!(is && is.missing.length);
          };
          const callInpaintMl = async () => {
          if (directHandlers() && !gpuDowngradedThisRun && !(typeof navigator !== 'undefined' && navigator.gpu)) {
            // The branch was empty: the comment above promised this
            // line, so a Firefox without WebGPU silently took WASM
            // with no trace in the log. Downgrade for the rest of
            // the run too — navigator.gpu cannot appear mid-run, and
            // the flag bounds this to one line per run instead of
            // one per picture.
            gpuDowngradedThisRun = true;
            diagPush('  Inpaint skipped GPU (no WebGPU in this browser), using WASM.');
          }
          if (directHandlers() && !gpuDowngradedThisRun && gpuInpaintAllowed() && typeof navigator !== 'undefined' && navigator.gpu) {
            try {
              // 2.4.35 (T1-17): heartbeat — per-tile progress (onProgress
              // below) only ticks when a tile finishes, so one huge tile
              // (or a stalled GPU worker that has not yet tripped its
              // inactivity watchdog) can stay silent past the 5-minute
              // staleness bound. Silent stamp: onProgress already moves
              // the pill whenever a tile finishes, so the beat only needs
              // to prove liveness while none does. The watchdog still
              // bounds the wait itself, so the beat cannot mask a wedged
              // GPU run — it only covers the silence.
              r = await withLivenessBeat(() => touchRun(runId), () => withMlTypeInFlight(runId, MSG.ML_GPU_INPAINT, () => runGpuInpaint({
                runId, patches: wirePatches,
                onProgress: (frac) => parProgress('inpaint', frac),
                diag: diagPush,
                isCancelled: () => isCancelled(runId),
              })));
              inpaintPath = 'gpu';
            } catch (e) {
              checkCancelled(runId);
              // Deleted during GPU load is not a GPU failure:
              // no downgrade/dead-mark — outer retry re-waits.
              if (await inpaintMissingNow()) throw e;
              gpuDowngradedThisRun = true;
              if (e && e.gpuSkipped) {
                // Worker start/import failure or queued-job skip
                // (2026-12-14 audit): not a GPU failure — never mark
                // GPU dead for it (Chrome branch already checks this).
                inpaintPath = 'gpu-skipped-wasm';
                diagPush('  Inpaint skipped GPU (' + String((e && e.message) || e).slice(0, 80) + '), using WASM.');
              } else {
                inpaintPath = 'gpu-failed-wasm';
                diagPush('  Inpaint fell back to WASM (GPU failed: ' + String((e && e.message) || e).slice(0, 80) + ').');
                markGpuInpaintDead().catch(() => {});
              }
              // 2.4.32 (T1-2): heartbeat — a single-tile WASM inpaint
              // has no per-tile tick, so one call can stay silent 240s
              // (120s + one 120s retry) with ticks only at completion.
              r = await withLivenessBeat(() => parProgress('inpaint', par.inpaint), () => callMlChecked(runId, { type: MSG.ML_INPAINT, runId, patches: wirePatches, recycleAfter: true }));
            }
          } else if (!directHandlers() && !gpuDowngradedThisRun && gpuInpaintAllowed()) {
          // GPU1-Chrome: LaMa on WebGPU in a dedicated worker spawned by
          // the offscreen document (the SW cannot spawn workers). Tried
          // first on Chrome; the document decides GPU availability in its
          // own realm (its navigator.gpu, not the SW's). Any GPU failure
          // except user cancel (error or a hang caught by the 60s
          // inactivity watchdog in ml-bridge.js) downgrades to WASM and
          // retries once via the offscreen document, then sticks to WASM
          // for the rest of this run. GPU_SKIPPED (no navigator.gpu in
          // the doc realm, worker creation/ready failure) logs "skipped"
          // and falls back to the single WASM path. Full error text is
          // logged (no cut). Cancelled runs never fall back:
          // checkCancelled throws before the downgrade.
            try {
              // 2.4.35 (T1-17): heartbeat — same single-huge-tile silence
              // as the Firefox GPU attempt above (silent stamp, same reason).
              r = await withLivenessBeat(() => touchRun(runId), () => withMlTypeInFlight(runId, MSG.ML_GPU_INPAINT, () => runChromeGpuInpaint({
                runId, patches: wirePatches,
                onProgress: (frac) => parProgress('inpaint', frac),
                diag: diagPush,
                isCancelled: () => isCancelled(runId),
              })));
              inpaintPath = 'gpu';
            } catch (e) {
              checkCancelled(runId);
              if (await inpaintMissingNow()) throw e; // delete, not GPU failure (above)
              if (e && e.gpuSkipped) {
                inpaintPath = 'gpu-skipped-wasm';
                diagPush('  Inpaint skipped GPU (' + String((e && e.message) || e).slice(0, 80) + '), using WASM.');
                // 2.4.32 (T1-2): heartbeat — see the WASM fallback above.
                r = await withLivenessBeat(() => parProgress('inpaint', par.inpaint), () => callMlChecked(runId, { type: MSG.ML_INPAINT, runId, patches: wirePatches, recycleAfter: true }));
              } else {
                gpuDowngradedThisRun = true;
                inpaintPath = 'gpu-failed-wasm';
                diagPush('  Inpaint fell back to WASM (GPU failed: ' + String((e && e.message) || e).slice(0, 80) + ').');
                markGpuInpaintDead().catch(() => {});
                // 2.4.32 (T1-2): heartbeat — see the WASM fallback above.
                r = await withLivenessBeat(() => parProgress('inpaint', par.inpaint), () => callMlChecked(runId, { type: MSG.ML_INPAINT, runId, patches: wirePatches, recycleAfter: true }));
              }
            }
          } else {
            // Single WASM inpaint (2.1.27): the Firefox 2-worker pool
            // (POOL1) was removed — it never beat single (83.5s pool vs
            // 80.5s single on the standard page, 2026-11-04), and on this
            // Mac it never ran anyway (Firefox has GPU, GPU fails, then
            // single WASM). One big patch sets the floor no split can beat.
            // 2.4.32 (T1-2): heartbeat — see the WASM fallback above.
            r = await withLivenessBeat(() => parProgress('inpaint', par.inpaint), () => callMlChecked(runId, {
              type: MSG.ML_INPAINT, runId,
              patches: wirePatches, recycleAfter: true,
            }));
          }
          };
          try {
            await callInpaintMl();
          } catch (e) {
            // Round-7 HIGH C4: delete landing after the ensure
            // above, during inpaint load — re-wait and retry
            // the CURRENT picture once. Present = genuine
            // failure, original error stands.
            if (e && e.cancelled) throw e;
            if (!(await inpaintMissingNow())) throw e;
            diagPush('Inpaint model deleted during inpaint — re-downloading for this picture.');
            modelsReady = false; modelsError = null;
            inpaintReady = false; inpaintError = null;
            await ensureModels(true);
            await callInpaintMl();
          }
          inpaintMs = r.ms;
          callMs = Math.round(performance.now() - callT0);
          splitLoadMs = (r && r.loadMs) || 0;
          splitReadyMs = (r && r.readyMs != null) ? r.readyMs : null;
          splitTileMax = (r && r.tileMax) || 0;
          // BUGFIX (2.1.11): r is block-scoped (declared inside the
          // patches block above) but the timing line below sits outside it
          // — reading r there threw 'r is not defined' and killed the run
          // after inpaint finished. Hoist the two timing values like
          // splitLoadMs above, so the line below reads them, not r.
          splitHostMs = (r && r.hostMs != null) ? r.hostMs : null;
          splitDocMs = (r && r.docMs != null) ? r.docMs : null;
          // MEASURE1: tile shape of this page, from the handler's count.
          const pasteT0 = performance.now();
          for (const res of r.results) {
            const p = patches[res.id];
            imgPxKeys.push(res.key);
            const buf = await pixelTake(res.key);
            // Use the in-memory mask copy (p.maskData): the pixel-store copy
            // is only peeked by the handler and dropped by the pipeline
            // finally, so it may still be there — but maskData is the copy
            // this stage owns.
            pasteMaskedRGBA(inpainted, w,
              { data: new Uint8ClampedArray(buf), w: p.width, h: p.height },
              { data: p.maskData, w: p.width, h: p.height },
              p.x, p.y);
          }
          pasteMs = Math.round(performance.now() - pasteT0);
          // 2.0.27: LEARN the spread from this run's merged patches.
          // For a merged patch, the base model (no spread) predicts
          // patchCostMs; the per-pixel part of (actual / predicted) is
          // the measured spread for that patch. Fast-path patches never
          // ran the model, so they carry no signal and are skipped.
          // Only merged patches count — a single-box patch never used
          // the spread. The median ratio of the run moves the stored
          // spread 10% toward it (damped, clamped), so one noisy run
          // cannot overfit it. The key is the path that actually ran
          // (gpu, or wasm on Chrome fallback, or wasm1 on Firefox).
          try {
            const actualKey = inpaintPath === 'gpu' ? 'gpu' : (directHandlers() ? 'wasm1' : 'wasm');
            const actualCost = INPAINT_COST[actualKey] || INPAINT_COST.gpu;
            const actualTileMax = splitTileMax || (actualKey === 'gpu' ? 1024 : TILE_MAX);
            const ratios = [];
            if (r && Array.isArray(r.patchStats) && Array.isArray(patchCounts)) {
              for (const ps of r.patchStats) {
                if (ps.fast) continue;
                if (!patchCounts[ps.id] || patchCounts[ps.id] < 2) continue;
                const w = Number(ps.w), h = Number(ps.h), tiles = Number(ps.tiles), ms = Number(ps.ms);
                if (!w || !h || !tiles || !ms) continue;
                const base = patchCostMs(w, h, actualTileMax, actualCost.fixedMs, actualCost.perPxMs);
                const fixedPart = tiles * actualCost.fixedMs;
                const perPxPart = base - fixedPart;
                const actualPerPx = ms - fixedPart;
                // Only use patches where the per-pixel part beats the fixed
                // overhead — otherwise the ratio is noise in the fixed cost.
                if (perPxPart <= fixedPart || actualPerPx <= 0) continue;
                const ratio = actualPerPx / perPxPart;
                if (Number.isFinite(ratio)) ratios.push(Math.min(3, Math.max(0.5, ratio)));
              }
            }
            if (ratios.length) {
              ratios.sort((a, b) => a - b);
              const median = ratios[Math.floor(ratios.length / 2)];
              const cur = (await readInpaintSpread())[actualKey] || INPAINT_COST_SPREAD;
              const next = Math.min(INPAINT_SPREAD_MAX, Math.max(INPAINT_SPREAD_MIN, cur * (1 - INPAINT_SPREAD_LEARN) + median * INPAINT_SPREAD_LEARN));
              if (Math.abs(next - cur) >= 0.005) {
                const map = await readInpaintSpread();
                map[actualKey] = Math.round(next * 100) / 100;
                await saveInpaintSpread(map);
              }
            }
          } catch {}
        }
        const totalInpaintMs = Math.round(performance.now() - t0i);
        const finalDataUrl = await saveInpaintStage(inpainted);
        parProgress('inpaint', 1);
        await imgEmitDebug('inpaint', {
          title: `Inpaint — ${patches.length} patches`,
          image: settings.debugMode ? await rgbaToDataURL(inpainted, w, h) : null, ms: inpaintMs,
        });
        return { inpainted, finalDataUrl, inpaintMs, maskMs, totalInpaintMs };
      };

      // Firefox runs ML in-process on a single thread: WASM inpaint blocks the
      // event loop, freezing the parallel translate branch and the UI. Run the
      // stages sequentially there; Chrome keeps the parallel pipeline (ML is in
      // the offscreen document on its own thread).
      let translateOut, inpaintOut;
      if (directHandlers()) {
        // Firefox: translation runs on a Web Worker (own thread) and ML runs
        // on the ML worker — the main thread only orchestrates, so it stays
        // free to monitor and restart both. (Mask is synchronous JS on the
        // main thread, but it is bounded and fast, not WASM.)
        // imgTimings.translate is the worker round-trip ONLY: t0t is set at
        // postMessage and translateEnd at the final reply, so mask/inpaint
        // (which run while the worker works) are NOT counted in it.
        let t0t = 0, translateEnd = 0;
        // Partial resume with cached translations: no worker at all.
        const workerUrl = chrome.runtime.getURL('src/background/translate-worker.js');
        const tWorker = cachedTranslations ? null : new Worker(workerUrl, { type: 'module' });
        // Track for cancellation: cancelRunsForTab terminates this immediately
        // instead of waiting for the 60s backstop or natural completion.
        runs.get(runId).translateWorker = tWorker;
        // Hoisted so the catch block below can cancel the 60s timer on early
        // mask/inpaint failure — otherwise it fires pointlessly after terminate.
        let translateTimeout = null;
        let translateReject = null;
        const killTranslateWorker = (err) => {
          if (translateTimeout) { clearTimeout(translateTimeout); translateTimeout = null; }
          try { tWorker.terminate(); } catch { /* already terminated */ }
          // If killed externally (cancel), the promise would otherwise hang
          // forever — no onmessage/onerror fires on a terminated worker.
          if (err && translateReject) { const rej = translateReject; translateReject = null; rej(err); }
        };
        // cancelRunsForTab uses this to abort the in-flight worker immediately.
        runs.get(runId).killTranslateWorker = killTranslateWorker;
        const translateP = cachedTranslations
          ? Promise.resolve({ translated: cachedTranslations, backendUsed: cachedBackend || settings.translationBackend })
          : new Promise((resolve, reject) => {
          translateReject = reject;
          // 60s backstop only: the worker's own 30s abort triggers failover
          // inside translateBlocks, and stall (30s) + rescue (20s) needs up
          // to ~50s — a 30s kill here would murder the rescue.
          translateTimeout = setTimeout(() => {
            translateTimeout = null;
            tWorker.terminate();
            reject(new Error('translate worker timeout'));
          }, 60000);
          tWorker.onmessage = (e) => {
            // Failover notices arrive before the final ok/error — show a pill
            // but don't settle the promise.
            if (e.data && e.data.type === 'failover-notice') {
              logFailoverLine(e.data);
              if (!opts.drivePre) chrome.tabs.sendMessage(tabId, {
                type: MSG.PILL_NOTICE,
                text: `Engine ${e.data.failoverFrom} failed — retrying with ${e.data.failoverTo}`,
                sticky: false,
              }).catch(() => {});
              return;
            }
            killTranslateWorker();
            translateEnd = performance.now();
            if (e.data.ok) resolve({ translated: e.data.translated, backendUsed: e.data.backendUsed, partialBadIndices: e.data.partialBadIndices || [] });
            else reject(new Error(e.data.error));
          };
          tWorker.onerror = (err) => {
            killTranslateWorker();
            translateEnd = performance.now();
            reject(err instanceof Error ? err : new Error(String(err)));
          };
          t0t = performance.now();
          tWorker.postMessage({
            blocks: blocks.map(b => ({ text: b.text })),
            settings: effSettings,
          });
        });
        // Main thread: mask → inpaint (linear, WASM may block but worker continues)
        // If mask/inpaint throws first, translateP would reject with no handler
        // (unhandled rejection) and the worker would linger until its timeout —
        // attach a handler and stop the worker on the way out.
        translateP.catch(() => {});
        let maskRes, translated;
        try {
          maskRes = await runMask();
          inpaintOut = await runInpaint(maskRes);
          // Collect translation from worker
          translated = await translateP;
        } catch (e) {
          // Pass the error so translateReject fires — otherwise translateP
          // pends forever, leaking the closure chain per failed Firefox run.
          killTranslateWorker(e instanceof Error ? e : new Error(String(e)));
          throw e;
        }
        try { if (tWorker) tWorker.terminate(); } catch { /* already terminated by onmessage */ }
        const ffPartialBad = new Set(translated.partialBadIndices || []);
        blocks.forEach((b, i) => {
          b.translation = translated.translated[i];
          b.backendUsed = translated.backendUsed;
          if (ffPartialBad.has(i)) b.partialTranslation = true;
          else delete b.partialTranslation;
        });
        translated = translated.translated;
        const translateMs = cachedTranslations ? 0 : Math.round(translateEnd - t0t);
        // Translate done: save Tier-2 NOW, before the cancel check
        // (per-stage caching; inpaint already saved in its branch).
        if (!cachedTranslations && tier1Key) stageSaved.translate = await writeTranslateCache(tier1Key, blocks, settings, tabId);
        checkCancelled(runId);
        parProgress('translate', 1);
        await imgEmitDebug('translate', {
          // Same as the main path: the actual backend, not the configured one.
          title: `Translation — ${BACKEND_LABEL[blocks[0]?.backendUsed || settings.translationBackend] || settings.translationBackend}`,
          rows: blocks.map(b => ({ text: b.text, translation: b.translation, backend: b.backendUsed || settings.translationBackend })),
          ms: translateMs,
        });
        translateOut = { translateMs };
      } else {
        const maskP = runMask();
        const inpaintP = maskP.then(runInpaint);
        const translateP = runTranslate();
        // If either branch fails, stop the other branch of THIS image so
        // it does not burn CPU/network on a dead image. Record the first
        // REAL branch failure: without it, the run catch below sees the
        // abort flag and reports quiet 'cancelled', swallowing the actual
        // error (inpaint/timeout failures showed no notification at all).
        // Not recorded for user cancels (their errors must stay quiet) or
        // for cancel-marked errors (those are the abort itself, not a
        // failure).
        // 2.2.12: do NOT set the run-level `cancelled` flag here. That
        // made one image's branch failure abort the whole multi-pic run
        // (the per-image loop treats `isCancelled` as fatal), defeating
        // per-image fault isolation. The other branch is stopped by its
        // own timeout (translate 30s, inpaint ML timeout) and its result
        // is discarded; the run continues to the next image.
        const cancelOnFail = p => p.catch(e => {
          const r = runCancelState(runId);
          if (r) {
            if (!r.userCancelled && !e.cancelled && !r.branchError) r.branchError = e;
          }
          throw e;
        });
        [translateOut, inpaintOut] = await Promise.all([cancelOnFail(translateP), cancelOnFail(inpaintP)]);
      }
      imgTimings.translate = translateOut.translateMs;
      // One translate line per picture: which engine actually translated
      // (after failover it differs from the configured one) and how long.
      diagPush(`  Translated by ${BACKEND_SHORT_LABEL[blocks[0]?.backendUsed || settings.translationBackend] || settings.translationBackend} in ${translateOut.translateMs} ms.`);
      imgTimings.mask = inpaintOut.maskMs;
      imgTimings.inpaint = inpaintOut.totalInpaintMs;
      const { inpainted } = inpaintOut;

      // ---- 8. backstop cache, quota, then render. Each stage
      // already saved its own output as it finished (OCR partial,
      // inpaint Tier-1, translate Tier-2 — James, 2026-12-17); this
      // only retries a stage save that FAILED, so the inpainted
      // image is not written twice on the happy path. No
      // checkCancelled before it: a cancel/navigation landing after
      // completion must not discard finished work. Quota counts
      // here, at work completion, exactly once (noteWorkDone) —
      // unchanged by per-stage caching: a partial resume that
      // completes counts once, its retry full-hits and counts zero,
      // and same-URL-per-day dedupe covers a counted-then-partial
      // retry. Heartbeat: IDB round trip with no bound of its own.
      // All-empty translations (guard-off backends, cached partials):
      // rendering would show the inpainted/erased picture with no text
      // over it, and noteWorkDone would count quota for nothing.
      // Same no-text outcome as all-empty OCR above.
      if (!blocks.some(b => b && typeof b.translation === 'string' && b.translation.trim())) {
        diagPush('  No translation in this picture (all translations empty) — not rendered, not counted.');
        return { ok: true, noText: true, emptyTranslation: true };
      }
      imgSetProgress('render', 0.96);
      const finalDataUrl = inpaintOut.finalDataUrl || await rgbaToDataURL(inpainted, w, h, Math.max(w, h));
      // Partial translation: render finished bubbles, but the
      // picture is not finished — no Tier-2 cache, no quota, and
      // the run stays partial so a bounded refire retries it.
      const partialBad = blocks.filter(b => b && b.partialTranslation).length;
      let cacheProven = !partialBad && stageSaved.inpaint === true && stageSaved.translate === true;
      if (!cacheProven) {
        const need = { inpaint: stageSaved.inpaint !== true, translate: !partialBad && stageSaved.translate !== true };
        if (need.inpaint || need.translate) {
          cacheProven = (await withLivenessBeat(() => imgSetProgress('render', 0.96), () => writePageCache(rgba, w, h, finalDataUrl, blocks, effSettings, settings, tabId, mode,
            need))) === true && !partialBad;
        }
      }
      if (cacheProven) await noteWorkDone(); // debt persisted at cache proof (round9 B1)
      // Render: translated text composited onto the image.
      // mode 'replace' swaps the page's original <img>; 'overlay' shows it in the overlay.
      // NOTE: the finished picture travels as a WebP data URL — raw pixel buffers
      // don't survive chrome.tabs messaging from the service worker either.
      // Same tick as the send below: a cancellation can never slip in between
      // and let a stale render reach the tab (sendRender re-checks too).
      checkCancelled(runId);
      imgTimings.total = Math.round(performance.now() - imgT0);
      // 2.4.35 (T1-17): heartbeat — same render round-trip silence as
      // renderFromPageCache above (a dead content script that never
      // replies keeps the run silent past the staleness bound).
      const renderRes = opts.drivePre ? { renderMs: 0 } : await withLivenessBeat(() => imgSetProgress('render', 0.96), () => sendRender(tabId, runId, mode, finalDataUrl, w, h, blocks, imgTimings, settings.debugMode, { srcUrl: manualSrc || img.src, uid: img.uid, noViewer: !!opts.drivePre, frameId: img.frameId, frameUnknown: !!img.frameUnknown }));
      // The content script measures the render (canvas compose + text draw)
      // and returns it on the RENDER reply; the benchmark log needs it.
      if (!cacheProven && opts.drivePre) return { ok: false, cached: false, error: 'cache write not proven' };
      if (!cacheProven && !partialBad) await noteWorkDone(); // render succeeded (sendRender throws on failure)
      imgTimings.render = (renderRes && Number.isFinite(renderRes.renderMs)) ? Math.round(renderRes.renderMs) : 0;
      // 2.4.5 fix 2: total was set before the render, so the bench log's
      // total left render out while the panel breakdown included it.
      // Recompute the wall clock now that the render is done.
      imgTimings.total = Math.round(performance.now() - imgT0);
      // Fresh path done: report this image's backend for the final pill.
      return { ok: true, quotaCounted: quotaEntryPushed, ...(partialBad ? { partialTranslation: partialBad } : {}), doneExtra: { backendLabel: BACKEND_SHORT_LABEL[blocks?.[0]?.backendUsed || settings.translationBackend] || settings.translationBackend } };
    }
    // Progress markers: a no-text/failed finish settles the picture
    // for ordering on this page this session (never quota, never a
    // cached translation). Cache-only no-text is a cache MISS, not
    // proof of no text — never marked. A single-picture manual send
    // and Drive pre-translate have no page ordering to advance.
    const markSettled = (img, kind) => {
      if (manualSrc || opts.drivePre) return;
      // Round8 B1: cache-only miss/failure is not settled proof,
      // but with NO marker a >50 cache-miss head re-picked itself
      // every visit (progress 0, no continuation) and the cached
      // tail was abandoned. Note a session cacheMiss rotation
      // marker instead: tier-0 attempt order moves the head
      // behind the tail, and a NEW marker counts as continuation
      // progress — never a settled/failed mark.
      if (opts.cacheOnlyAuto) {
        if (notePageProgress(tabId, tabUrl, img, 'cacheMiss')) settledNew++;
        return;
      }
      if (notePageProgress(tabId, tabUrl, img, kind)) settledNew++;
    };
    // A translated finish records its attempt order ('done'
    // marker): a >cap translated head re-translated this batch
    // moves behind the translated tail, so the next manual batch
    // reaches the tail instead of re-picking the head. It also
    // replaces any stale failed/no-text marker for that showing,
    // so a now-translated picture never blocks the done record.
    // A manual single-picture success only clears its stale
    // marker (no page ordering to advance); Drive pre never marks.
    const markDone = (img) => {
      if (opts.drivePre) return;
      if (manualSrc) { clearPageProgress(tabId, tabUrl, img); return; }
      notePageProgress(tabId, tabUrl, img, 'done');
    };
    // Partial translation: finished bubbles rendered, failed ones
    // blank. The 'partial' marker keeps the picture pickable on a
    // refire (ahead of finished pictures) and blocks the done
    // record until a retry completes it. A first partial marker
    // is continuation progress; a repeat is not (no loop).
    const markPartial = (img) => {
      if (opts.drivePre || opts.cacheOnlyAuto) return;
      if (notePageProgress(tabId, tabUrl, img, 'partial')) settledNew++;
    };
    for (const [imgIdx, img] of images.entries()) {
      // 2.4.22 (SW-B-3): a previous picture's branch failure must not
      // poison this picture — a stale branchError turned a later user
      // cancel into a noisy failure and misattributed the final error.
      { const _r = runCancelState(runId); if (_r) _r.branchError = null; }
      // A cancelled/swept run starts no further picture (M1).
      checkCancelled(runId);
      // Pipelined: `images` grows as later pictures load (refill appends
      // at the end of each picture — array iterators see appended items),
      // so the label and total are read fresh for each picture.
      const imgLabel = multi ? ` — image ${imgIdx + 1}/${images.length} (${img.w}×${img.h})` : '';
      const imgBase = imgIdx / images.length, imgSpan = 1 / images.length;
      // Progress high-water mark (pipelined): the total grows as new
      // pictures are found, so a naive done/total fraction would go
      // backwards mid-image. Clamp to the highest progress shown so far.
      // On the manual path fractions are already monotonic, so the clamp
      // is a no-op there.
      const imgSetProgress = (stage, frac, extra) => {
        const raw = imgBase + frac * imgSpan;
        if (!pipe) { setProgress(runId, stage, raw, extra || {}); return; }
        const v = Math.max(pipe.lastProgress, Math.min(1, raw));
        pipe.lastProgress = v;
        setProgress(runId, stage, v, extra || {});
      };
      const imgEmitDebug = (stage, payload) => emitDebug(runId, tabId, settings, stage, { ...payload, title: (payload.title || stage) + imgLabel });
      const imgTimings = {};
      const imgPxKeys = [];
      const imgT0 = performance.now();
      try {
        // Pipelined auto only: a picture that arrived after the initial
        // gate was never checked upfront — the run cannot know later
        // hosts upfront (the old code threw for the whole run because it
        // knew all hosts before starting). Check this picture's host now;
        // a missing grant fails just this picture (per-image fault
        // isolation — the catch below records it and the next picture
        // runs) instead of failing the whole run.
        if (pipe && imgIdx >= pipe.gatedCount && !opts.cacheOnlyAuto) {
          const lateMissing = await checkImageHostPermissions([img], tabUrl);
          if (lateMissing.length) {
            // Surface EVERY late host, cumulatively: only the
            // first used to pill/open the popup, later hosts were
            // merely recorded, so the already-open popup's grant
            // click missed them. A new host re-surfaces the full
            // list (pill + popup, whose missing-host storage
            // listener refreshes the grant row); a repeat host was
            // already in that ask.
            const fresh = lateMissing.filter(h => !pipe.lateMissingHosts.includes(h));
            pipe.lateMissingHosts.push(...fresh);
            if (fresh.length) await surfaceMissingHosts(tabId, [...pipe.lateMissingHosts], { ...opts, runId, pageUrl: tabUrl });
            else await recordMissingHosts(hostOf(tabUrl) || '', lateMissing);
            const lateErr = new Error(`Pictures on ${lateMissing.map(h => displayHost(h, hostOf(tabUrl) || '')).join(', ')} need permission — open the extension popup and tap the highlighted "Grant access", then run translate again.`);
            lateErr.grantHost = pipe.lateMissingHosts[0]; lateErr.grantHosts = [...pipe.lateMissingHosts];
            throw lateErr;
          }
        }
        const r = await runOneImage(img, imgSetProgress, imgEmitDebug, imgTimings, imgPxKeys, imgT0, undefined, imgIdx + 1);
        // No text in this picture: nothing was translated, nothing was
        // cached, so it counts as neither translated nor quota. It is
        // not a failure either — it just has no text.
        if (r && r.ok === false) { failedImgs.push('image ' + (imgIdx + 1) + ': ' + (r.error || 'translation failed')); markSettled(img, 'failed'); }
        else if (!r || !r.noText) {
          if (r && r.partialTranslation) { translationPartialImgs++; markPartial(img); }
          else markDone(img);
          doneImgs.push(imgIdx + 1); if (!img.translated) doneUntranslated++;
          if (img.src) {
            doneSrcs.push(img.src);
            if (!(r && r.partialTranslation) && (!r || !r.cached) && !(r && r.quotaCounted)) pushDoneCountEntry(img);
          }
        } else { noTextImgs++; markSettled(img, 'noText'); }
        if (r && r.doneExtra) lastDoneExtra = r.doneExtra;
        // Benchmark log: one entry per finished full run (imgTimings.total
        // is only set on the full path — cache hits and no-text pictures
        // never reach it, so they are not recorded). Fire-and-forget:
        // logging must never slow or fail a run.
        if (r && r.ok && !r.noText && Number.isFinite(imgTimings.total)) {
          recordBenchRun({
            t: new Date().toISOString(),
            v: chrome.runtime.getManifest().version,
            br: (typeof navigator !== 'undefined' && navigator.userAgent.includes('Firefox')) ? 'Firefox' : 'Chrome',
            host: hostOf(img.src) || '',
            img: img.w + 'x' + img.h,
            blk: imgTimings.blockCount || 0,
            ocr: imgTimings.ocrEngine || '',
            be: settings.translationBackend || '',
            tier: imgTimings.tier || '',
            cap: imgTimings.capture || 0, det: imgTimings.detect || 0,
            blkMs: imgTimings.blocks || 0, ocrMs: imgTimings.ocr || 0,
            tr: imgTimings.translate || 0, mask: imgTimings.mask || 0,
            inp: imgTimings.inpaint || 0, ren: imgTimings.render || 0,
            total: imgTimings.total,
          }).catch(() => {});
        }
      } catch (e) {
        // Only a USER cancel aborts the whole run. A per-image failure —
        // even one that throws 'cancelled' (e.g. a translate timeout-abort)
        // — is recorded and the next picture runs. The old check
        // (`e.cancelled || isCancelled`) rethrew on any branch failure,
        // so one bad picture killed a 50-image run (2.2.12).
        if (e && runCancelState(runId)?.userCancelled) throw e;
        if (/Out of memory/i.test(String((e && e.message) || ''))) throw e;
        // 403 auto fallback (auto path only — manual send has its own
        // fallback in the handler, so it must not double-attempt): the
        // image server refused the download, but a background tab reads it
        // same-origin. Try it once for this image; the original 403 error
        // is recorded only if the tab read fails too.
        let recovered = false;
        if (e && e.fallbackUrl && !manualSrc && !opts.cacheOnlyAuto) {
          try {
            // 2.4.35 (T1-17): heartbeat — same capture silence as the
            // main capture path above (background-tab read of a blocked
            // image can take minutes on a slow host).
            // No heartbeat here: this path is bounded under the 5-minute
            // staleness guard without one. The run's last tick was the
            // capture tick at the start of this image; the failing capture
            // took at most LOAD_IMAGE_OVERALL_CAP_MS (120s) and one
            // fallbackCaptureViaTab call is at most 2 attempts x (20s tab
            // load + 5s inject + 30s pixel read) + 1s retry wait = 111s,
            // so the longest silence is ~231s. The retry's runOneImage
            // ticks capture again at its start. (Exact line kept:
            // multi-pic-test asserts it verbatim.)
            const pre = await fallbackCaptureViaTab(tabId, e.fallbackUrl, false, runTabUrl, runId);
            const r2 = await runOneImage(img, imgSetProgress, imgEmitDebug, imgTimings, imgPxKeys, imgT0, pre, imgIdx + 1);
            // No text: same as above — not translated, not counted.
            if (!r2 || !r2.noText) {
              if (r2 && r2.partialTranslation) { translationPartialImgs++; markPartial(img); }
              else markDone(img);
              doneImgs.push(imgIdx + 1); if (!img.translated) doneUntranslated++;
              if (img.src) {
                doneSrcs.push(img.src);
                if (!(r2 && r2.partialTranslation) && (!r2 || !r2.cached) && !(r2 && r2.quotaCounted)) pushDoneCountEntry(img);
              }
            } else { noTextImgs++; markSettled(img, 'noText'); }
            if (r2 && r2.doneExtra) lastDoneExtra = r2.doneExtra;
            recovered = true;
          } catch (e2) {
            // Log the tab failure reason to the diag log (not just the
            // console): the original error alone hides WHY the tab read
            // failed (timeout, redirect, server refused the tab too).
            diagPush(`Picture ${imgIdx + 1}: background tab read failed — ${String((e2 && e2.message) || e2).slice(0, 160)}`);
            // Hidden redirect host: ride the terminal error so the
            // pill Allow names it (surfaceMissingTabHost already
            // recorded + highlighted it in the popup).
            if (e2 && e2.grantHost) { for (const gh of (Array.isArray(e2.grantHosts) && e2.grantHosts.length ? e2.grantHosts : [e2.grantHost])) if (!fallbackGrantHosts.includes(gh)) fallbackGrantHosts.push(gh); }
            console.warn('[ct] auto fallback capture failed for image ' + (imgIdx + 1) + ':', String((e2 && e2.message) || e2).slice(0, 120));
          }
        }
        if (!recovered) {
          if (e && e.fallbackUrl && !fallbackUrl) fallbackUrl = e.fallbackUrl;
          markSettled(img, 'failed');
          failedImgs.push(`image ${imgIdx + 1} (${img.w}×${img.h}): ${String((e && e.message) || e).slice(0, 120)}`);
          missedDetail.push({ idx: imgIdx + 1, w: img.w || 0, h: img.h || 0, src: img.src || '', reason: String((e && e.message) || e).slice(0, 120) });
        }
      } finally {
        for (const k of imgPxKeys.splice(0)) await pixelDrop(k);
      }
      // Pipelined work queue: pull newly loaded pictures into `images`
      // (the iterator above picks appended items up in order). A quick
      // poll while pictures are still queued; a wait (poll every ~500ms
      // until new pictures arrive or force-load settles) when this was
      // the last known picture.
      if (pipe) {
        await refillPipelineQueue(imgIdx >= images.length - 1);
        if (images.length > 1) multi = true;
      }
    }
    if (pipe) {
      // Cumulative accounting for the pipelined run: the per-poll skip
      // strings were deferred (counts grow as pictures load), so build
      // them now from the accumulated skippedDetail and count them as
      // not-translated in the summary, as the old code did up front.
      // alreadyDone/ignored likewise take their final cumulative values
      // (later batches may have added already-translated pictures).
      const belowMin = pipe.skippedDetail.filter(d => String(d.reason || '').startsWith('below min size')).length;
      const overCap = pipe.skippedDetail.filter(d => String(d.reason || '').startsWith('over ')).length;
      const minSize = settings.minImageSize || 460;
      const cumSkipped = [];
      if (belowMin) cumSkipped.push(`${belowMin} below the minimum image size of ${minSize}px (change it in Settings)`);
      if (overCap) cumSkipped.push(`${overCap} over the ${MAX_IMAGES_PER_PAGE}-image per-run cap`);
      if (cumSkipped.length) {
        failedImgs.push(...cumSkipped);
      }
      alreadyDone = pipe.alreadyDone;
      ignored = pipe.ignored;
    }
    // Cancelled/swept while the last picture settled: classify as
    // cancelled, never as a successful done over the replacement
    // run (re-audit M1). The catch counts an ordinary cancel's
    // finished pictures; a swept run counts none (above).
    checkCancelled(runId);
    // Lazy tail still loading / blocked at the final poll: the run
    // is partial, never a false "done" (myreadingmanga: 27 big
    // pictures not loaded yet, run ended done after 2).
    const unresolvedTail = (pipeRef && typeof pipeRef.unresolved === 'number') ? pipeRef.unresolved : 0;
    const blockedTail = (pipeRef && typeof pipeRef.blockedBig === 'number') ? pipeRef.blockedBig : 0;
    if (!doneImgs.length) {
      // Work-done quota entries exist even with zero done pictures
      // (translation finished + cached, render then failed). The
      // no-text / over-cap partial returns below skipped the count,
      // so that finished work was free and its cache-serve retry
      // counted nothing either (round5 B2). Count once here; the
      // terminal throw's catch retry sees spliced entries (or
      // retries a failed write), never a double count.
      await countFinishedQuota();
      // Over-cap tail still unmarked: settled head pictures are
      // marked now, so the next batch picks the tail. Progress is
      // newly settled pictures — a no-text/failed head advances
      // instead of blocking the tail forever.
      const overCapTail = ((pipeRef && Array.isArray(pipeRef.skippedDetail)) ? pipeRef.skippedDetail : (Array.isArray(skippedDetail) ? skippedDetail : []))
        .filter(d => !d.translated && String(d.reason || '').startsWith('over ')).length;
      // Pipelined cumSkipped strings (below-min / over-cap counts)
      // ride in failedImgs for the summary; they are not failures.
      const realFailed = failedImgs.filter(f => !/over the \d+-image per-run cap|below the minimum image size/.test(String(f)));
      // 2.4.22 (SW-B-4): every picture finished as no-text — the page
      // simply has no text. Return ok with a note, not an error pill.
      if (noTextImgs > 0 && !realFailed.length) {
        diagPush(`No text found in any of the ${noTextImgs} picture${noTextImgs === 1 ? '' : 's'} — nothing to translate.`);
        timings.total = Math.round(performance.now() - pipelineT0);
        if (opts.cacheOnlyAuto) setProgress(runId, 'idle', 0);
        else setProgress(runId, 'done', 1, lastDoneExtra || { backendLabel: settings.translationBackend });
        try {
          await withTimeout(opts.drivePre ? Promise.resolve() : chrome.tabs.sendMessage(tabId, {
            type: 'ct/run-summary', runId, images: 0, failed: [], ignored,
            ...(opts.resume ? { resumed: true, alreadyDone } : {}),
          }), MSG_TIMEOUT_MS, 'run summary');
        } catch {}
        if (settings.debugMode) await sendDiagLog(tabId, runId);
        // forceLoadPartial rides along like every other ok return:
        // without it a hidden-tab all-no-text run consumed the auto
        // dedupe window and the visible trigger never re-ran to find
        // the pictures force-load could not scroll to.
        result = { runId, ok: true, images: 0, imageSrcs: [], failed: [], noText: true,
          ...((forceLoadPartial || overCapTail || unresolvedTail || blockedTail) ? { partial: true } : {}),
          overCap: overCapTail, unresolved: unresolvedTail, blockedBig: blockedTail,
          forceLoadPartial, progress: settledNew,
          ...(opts.resume ? { resumed: true, alreadyDone } : {}) };
        // Whole page checked and nothing left over the cap: known
        // done for switch/discovery, same proof as a translated
        // finish. A cache-only miss is not proof (never marked).
        const noTextDonePicId = drivePicId(manualSrc || '') || drivePicId(drivePicFromClaimUrl(runPageUrl || ''));
        const noTextProof = noTextDonePicId || (!manualSrc &&
          (pipeRef ? (pipeRef.unresolved === 0 && pipeRef.blockedBig === 0 && pipeRef.inventoryMissing && !pipeRef.inventoryMissing.length)
                   : (invUnresolved === 0 && invBlockedBig === 0 && inventoryMissing && !inventoryMissing.length)));
        if (!opts.drivePre && !opts.cacheOnlyAuto && !forceLoadPartial && !overCapTail &&
            !pageHasFailedMarker(tabId, tabUrl, failedMarkerScope(noTextDonePicId, pipeRef ? pipeRef.inventoryImages : invInventoryImages, manualSrc, opts.uid)) && noTextProof) {
          notePretranslateDone(noTextDonePicId ? 'https://lh3.googleusercontent.com/u/0/d/' + noTextDonePicId : tabUrl);
        }
        // Continuation first: pre-translate waits for the tail.
        if (!lazyContinuationWanted(result)) triggerPretranslate(tabUrl);
        return result;
      }
      // All failed/no-text but the tail is still unmarked and this
      // batch newly settled the head: partial, not a terminal
      // error — auto continues to the tail in this visit, a manual
      // run reaches it on the next tap. The final batch (no tail)
      // still throws below, so real failures surface.
      if ((overCapTail > 0 || unresolvedTail > 0 || forceLoadPartial) && settledNew > 0 && !opts.drivePre) { // cache-only: settledNew = new cacheMiss rotation (round8 B1)
        diagPush(`Lazy/over-cap tail: ${overCapTail} picture(s) past the ${MAX_IMAGES_PER_PAGE}-image cap, ${unresolvedTail} still loading — head settled (${settledNew} newly no-text/failed), tail is next.`);
        timings.total = Math.round(performance.now() - pipelineT0);
        setProgress(runId, 'done', 1, lastDoneExtra || { backendLabel: settings.translationBackend });
        try {
          await withTimeout(chrome.tabs.sendMessage(tabId, {
            type: 'ct/run-summary', runId, images: 0, failed: failedImgs, ignored,
            ...(opts.resume ? { resumed: true, alreadyDone } : {}),
          }), MSG_TIMEOUT_MS, 'run summary');
        } catch {}
        if (settings.debugMode) await sendDiagLog(tabId, runId);
        result = { runId, ok: true, images: 0, imageSrcs: [], failed: failedImgs, partial: true,
          overCap: overCapTail, unresolved: unresolvedTail, blockedBig: blockedTail,
          forceLoadPartial, progress: settledNew,
          ...(opts.resume ? { resumed: true, alreadyDone } : {}) };
        if (!lazyContinuationWanted(result)) triggerPretranslate(tabUrl);
        return result;
      }
      // Nothing settled this batch but pictures are still loading:
      // true partial, not a terminal error and never false done.
      // Zero progress = no worker continuation (loop guard); the
      // content partial refire (auto) / next manual tap retries.
      if ((unresolvedTail > 0 || forceLoadPartial) && !realFailed.length && !opts.drivePre) {
        diagPush(`Run partial. 0 pictures done, ${unresolvedTail} still loading — force-load did not finish them this batch.`);
        timings.total = Math.round(performance.now() - pipelineT0);
        setProgress(runId, opts.cacheOnlyAuto ? 'idle' : 'done', opts.cacheOnlyAuto ? 0 : 1, lastDoneExtra || { backendLabel: settings.translationBackend });
        try {
          await withTimeout(chrome.tabs.sendMessage(tabId, {
            type: 'ct/run-summary', runId, images: 0, failed: failedImgs, ignored,
            ...(opts.resume ? { resumed: true, alreadyDone } : {}),
          }), MSG_TIMEOUT_MS, 'run summary');
        } catch {}
        if (settings.debugMode) await sendDiagLog(tabId, runId);
        result = { runId, ok: true, images: 0, imageSrcs: [], failed: failedImgs, partial: true,
          overCap: overCapTail, unresolved: unresolvedTail, blockedBig: blockedTail,
          forceLoadPartial, progress: settledNew,
          ...(opts.resume ? { resumed: true, alreadyDone } : {}) };
        return result;
      }
      const err = new Error('no picture could be translated (' + failedImgs.join('; ').slice(0, 400) + ')');
      if (fallbackUrl) err.fallbackUrl = fallbackUrl;
      // Late missing hosts ride the terminal error too, so the
      // popup grant row names every one of them in one ask.
      const terminalGrantHosts = [...new Set([
        ...((pipeRef && pipeRef.lateMissingHosts) || []), ...fallbackGrantHosts])];
      if (terminalGrantHosts.length) {
        err.grantHost = terminalGrantHosts[0];
        err.grantHosts = terminalGrantHosts;
      }
      throw err;
    }
    timings.total = Math.round(performance.now() - pipelineT0);
    setProgress(runId, 'done', 1, lastDoneExtra || { backendLabel: settings.translationBackend });
    // Complete missed accounting, written LAST so it can never be pushed
    // out of the log buffer: every picture not translated, with size, host
    // and reason. The skipped (below-min / over-cap) pictures never reach
    // the per-image loop, so they only exist in skippedDetail; the capture
    // failures are in missedDetail. Together they name all of them — a run
    // that misses 6 of 30 lists all 6, not just the ones that failed
    // capture.
    // Run footer (human-readable log, James): one line with the outcome,
    // then one line per missed picture. Written last so it survives.
    // Footer totals refresh from the pipeline queue (SW-C M5): the
    // header-time snapshot undercounts pictures picked later.
    if (pipeRef) { runTotal = pipeRef.pickedCount + pipeRef.alreadyDone; runAlreadyDone = pipeRef.alreadyDone; }
    try {
      const missed = [...(skippedDetail || []), ...missedDetail];
      // Done counts the pictures translated in this run plus the ones that
      // were already translated (header total, so the two lines agree).
      const doneCount = doneImgs.length + runAlreadyDone;
      const tailPartial = unresolvedTail > 0 || blockedTail > 0 || forceLoadPartial || translationPartialImgs > 0;
      diagPush(`Run ${tailPartial ? 'partial' : 'done'}. ${doneCount} of ${runTotal} picture${runTotal === 1 ? '' : 's'} done${missed.length ? ', ' + missed.length + ' missed' : ''}${unresolvedTail ? ', ' + unresolvedTail + ' still loading' : ''}${translationPartialImgs ? ', ' + translationPartialImgs + ' partial translation (will retry)' : ''}.`);
      if (blockedTail) diagPush(`  ${blockedTail} big picture(s) could not load (failed/hidden) — not counted done.`);
      const pfDelta = (typeof diagProgressFails !== 'undefined' ? diagProgressFails : 0) - diagProgressFailsAtStart;
      if (pfDelta > 0) diagPush('  (' + pfDelta + ' progress update(s) could not be delivered to the page.)');
      for (const m of missed) diagPush(`  Missed ${m.idx ? '#' + m.idx + ' ' : ''}${m.w}x${m.h} ${hostOf(m.src) || '?'} — ${m.reason}`);
    } catch { /* accounting is best-effort — the run already succeeded */ }
    // Surface the outcome on the PAGE too: runs take minutes and the popup is
    // usually closed by the time the last picture finishes, so without this a
    // partial run (skips, per-image failures, ignored tiny images) is silent.
    try {
      await withTimeout(opts.drivePre ? Promise.resolve() : chrome.tabs.sendMessage(tabId, {
        type: 'ct/run-summary', runId, images: doneImgs.length,
        failed: failedImgs, ignored,
        ...(opts.resume ? { resumed: true, alreadyDone } : {}),
      }), MSG_TIMEOUT_MS, 'run summary');
    } catch { /* content script may have been removed mid-run */ }
    // Pre-translate the next page (best-effort, fire-and-forget — the job
    // handles its own errors and never touches this run's result).
    if (settings.debugMode) await sendDiagLog(tabId, runId);
    // Over-cap tail (>50 auto): this batch is partial, and with real
    // progress (translated or newly settled no-text/failed) the
    // caller refires auto for the tail in the same visit (queue
    // gates re-checked there) BEFORE pre-translate starts. Settled
    // pictures are skipped by the next batch's pick, so the tail
    // is reached; a batch settling nothing new never refires — see
    // overCapContinuationWanted.
    const overCapCount = ((pipeRef && Array.isArray(pipeRef.skippedDetail)) ? pipeRef.skippedDetail : (Array.isArray(skippedDetail) ? skippedDetail : []))
      .filter(d => !d.translated && String(d.reason || '').startsWith('over ')).length;
    const continuationPlanned = !!(!manualSrc && !opts.drivePre &&
      lazyContinuationWanted({ ok: true, partial: true, overCap: overCapCount,
        unresolved: unresolvedTail, forceLoadPartial,
        translationPartial: translationPartialImgs,
        progress: doneUntranslated + settledNew }));
    result = { runId, ok: true, images: doneImgs.length, imageSrcs: doneSrcs, failed: failedImgs,
      ...((forceLoadPartial || overCapCount || unresolvedTail || blockedTail || translationPartialImgs) ? { partial: true } : {}),
      overCap: overCapCount, unresolved: unresolvedTail, blockedBig: blockedTail,
      translationPartial: translationPartialImgs,
      forceLoadPartial, progress: doneUntranslated + settledNew,
      ...(opts.resume ? { resumed: true, alreadyDone } : {}) };
    // Known-done for switch/discovery decisions: a later switch back
    // to this page/picture cache-pops and must not cancel a running
    // pre. Only a clean finish (no missed pictures) proves it.
    const donePicId = drivePicId(manualSrc || '') || drivePicId(drivePicFromClaimUrl(runPageUrl || ''));
    const overCapSkipped = ((pipeRef && Array.isArray(pipeRef.skippedDetail)) ? pipeRef.skippedDetail : (Array.isArray(skippedDetail) ? skippedDetail : []))
      .some(d => !d.translated && String(d.reason || '').startsWith('over '));
    const doneProof = donePicId || (!manualSrc &&
      (pipeRef ? (pipeRef.unresolved === 0 && pipeRef.blockedBig === 0 && pipeRef.inventoryMissing && !pipeRef.inventoryMissing.length)
               : (invUnresolved === 0 && invBlockedBig === 0 && inventoryMissing && !inventoryMissing.length)));
    // No-text pictures are checked, not missed: they do not block
    // the done record. A failed marker left from an earlier batch
    // on this page does — that picture is still untranslated.
    if (!opts.drivePre && !opts.cacheOnlyAuto && !forceLoadPartial &&
        !unresolvedTail && !blockedTail && !translationPartialImgs &&
        !failedImgs.length && !missedDetail.length && !overCapSkipped &&
        !pageHasFailedMarker(tabId, tabUrl, failedMarkerScope(donePicId, pipeRef ? pipeRef.inventoryImages : invInventoryImages, manualSrc, opts.uid)) &&
        doneProof) {
      // A manual single non-Drive picture, a cache-only serve with
      // misses, and a hidden-tab partial finish do NOT prove the
      // whole page done — recording it poisoned discovery/switch
      // decisions for a page that was never fully cached.
      notePretranslateDone(donePicId ? 'https://lh3.googleusercontent.com/u/0/d/' + donePicId : tabUrl);
    }
    // Freemium: auto-translate finished pictures count toward the free
    // daily quota; manual translate never counts (see
    // countFinishedQuota). A partial run counts in the catch below.
    await countFinishedQuota();
    if (continuationPlanned) {
      diagPush(`Lazy/over-cap tail: ${overCapCount} picture(s) past the ${MAX_IMAGES_PER_PAGE}-image cap, ${unresolvedTail} still loading — continuing on this page before pre-translate.`);
    } else triggerPretranslate(tabUrl);
  } catch (e) {
    // No-pictures / all-below-minimum on an AUTO run is quiet
    // (ad/landing pages). No negative cache: it blocked SPA pages
    // that gained pictures at the same URL; the 2-min auto dedupe
    // (kept because this returns ok) bounds re-asking.
    if (opts.auto && !opts.resume && e && e.noPicsProven) {
      diagPush('Auto-translate: no usable pictures on this page (proven) — staying quiet.');
      // Terminal quiet progress: without it the sticky capture pill and
      // the tab keep-alive stay live forever on a picture-less page.
      try { setProgress(runId, 'idle', 0); } catch {}
      result = { runId, ok: true, images: 0, imageSrcs: [], failed: [], noPics: true, ...(forceLoadPartial ? { partial: true } : {}) };
      return result;
    }
    let msg;
    // A user-cancelled run stays 'cancelled' even if the in-flight work
    // later fails (e.g. ML times out after Cancel) — the user asked to
    // stop, so a later error must not surface as a failure. But a BRANCH
    // failure (recorded by cancelOnFail) is not a user cancel: the abort
    // flag it sets must not swallow it. Prefer the recorded failure so
    // inpaint/timeout/translate errors always notify.
    // runCancelState, not runs.get: a swept run's entry is gone,
    // and its tombstone carries this classification (M1) — reading
    // the deleted entry made its late failure a real error.
    const cancelState = runCancelState(runId);
    const branchError = cancelState?.branchError;
    let quietCancel = (cancelState?.userCancelled || ((e && e.cancelled) || isCancelled(runId))) && !branchError;
    // 2.4.37 (L6-LOW-1): mark the run dead SYNCHRONOUSLY at catch entry,
    // before the awaits below (content-script inject, emitDebug,
    // sendDiagLog). Until the finally deletes the record, the failed run
    // still sat in `runs` non-cancelled and non-stale, so a trigger
    // re-checking in that window skipped once. `cancelled` is the
    // existing dead marker — every live-run scan already excludes
    // cancelled runs — and it is set AFTER the reads above captured
    // branchError/userCancelled, so it cannot flip this run's outcome.
    // Only `cancelled` is set, never `userCancelled`: this run failed,
    // it was not cancelled by the user, and the distinction matters to
    // the branch-error logic. The record itself stays until the finally,
    // so setProgress/broadcastError below still find its tabId.
    const deadEntry = runs.get(runId);
    if (deadEntry) deadEntry.cancelled = true;
    try { await countFinishedQuota(); } catch {}
    if (!quietCancel && runTabUrl) triggerPretranslate(runTabUrl);
    if (quietCancel) {
      setProgress(runId, (deadEntry && deadEntry.quietCancelPill) ? 'idle' : 'cancelled', 0);
      msg = 'cancelled';
    } else {
      const err = branchError || e;
      msg = String((err && err.message) || err);
      // A render that lost to a newer run ('stale run') is not a failure:
      // the user moved to another page and the new run owns the tab now.
      // Treat it as a quiet cancel — no error pill, and the auto dedupe
      // stays (the new run already recorded it). Otherwise a fast
      // page-flip leaves 'Render failed' on every page and the dedupe
      // clears, so the next flip re-runs and fails the same way.
      if (msg.includes('stale run')) {
        quietCancel = true;
        setProgress(runId, 'cancelled', 0);
        msg = 'cancelled';
      } else {
        if (!opts.drivePre) broadcastError(runId, msg, err && err.grantHost ? { host: err.grantHost, label: (err.grantHosts && err.grantHosts.length > 1) ? err.grantHosts.map(h => displayHost(h, hostOf(runTabUrl) || '')).join(', ') : displayHost(err.grantHost, hostOf(runTabUrl) || ''), hosts: err.grantHosts || null,
          // Preserve the manual single-picture scope for the pill Allow re-run.
          ...(manualSrc ? { srcUrl: manualSrc } : {}),
          ...(opts.uid ? { uid: opts.uid } : {}),
          ...(opts.frameId != null ? { frameId: opts.frameId } : {}) } : null);
        if (!opts.drivePre) try {
          await withTimeout(chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: CONTENT_SCRIPT_FILES }), MSG_TIMEOUT_MS, 'content script injection');
          // Show the debug panel on failure too (emitDebug sets debug:true and
          // respects debugMode) — otherwise a capture-stage failure leaves
          // James with only the error text and no stage/tier diagnostics.
          if (settings) await emitDebug(runId, tabId, settings, 'error', { title: 'Error', error: msg });
        } catch { /* ignore */ }
      }
    }
    // DIAGNOSTIC (temporary): one self-contained summary line, so ANY
    // paste containing it shows the true totals and the outcome.
    // Run footer for a failed/cancelled run: outcome + how many pictures
    // finished. No run id, no progress-send counts — noise. runTotal and
    // doneImgs live in function scope (see above) so this catch can read
    // them; a try-scoped let/const is invisible here.
    {
      if (pipeRef) { runTotal = pipeRef.pickedCount + pipeRef.alreadyDone; runAlreadyDone = pipeRef.alreadyDone; }
      const doneCount = doneImgs.length + runAlreadyDone;
      if (msg === 'cancelled') {
        diagPush(`Run cancelled. ${doneCount} of ${runTotal} picture${runTotal === 1 ? '' : 's'} done.`);
      } else {
        diagPush(`Run failed: ${String(msg).slice(0, 120)}. ${doneCount} of ${runTotal} picture${runTotal === 1 ? '' : 's'} done.`);
      }
      const pfDelta = (typeof diagProgressFails !== 'undefined' ? diagProgressFails : 0) - diagProgressFailsAtStart;
      if (pfDelta > 0) diagPush('  (' + pfDelta + ' progress update(s) could not be delivered to the page.)');
    }
    // DIAGNOSTIC (temporary): send AFTER the summary is pushed, so the
    // panel log includes it. Error runs only (not user cancels), and only
    // when debug mode is on — otherwise the panel pops up even though the
    // user turned it off.
    if (!quietCancel && !opts.drivePre && settings && settings.debugMode) await sendDiagLog(tabId, runId);
    result = { runId, ok: false, error: msg, cancelled: !!quietCancel,
      ...(e && e.fallbackUrl ? { fallbackUrl: e.fallbackUrl } : {}) };
  } finally {
    runs.delete(runId);
    // Manual finish: same-page pending was served by this run.
    if (!opts.auto && !opts.drivePre && typeof clearPendingForManual === 'function') {
      clearPendingForManual(tabId, manualPageUrl, (typeof drivePicId === 'function') ? (drivePicId(manualSrc || '') || drivePicId(drivePicFromClaimUrl(runPageUrl || ''))) : '');
    }
    // A Drive picture queued behind this run (flip during live run)
    // drains now that the blocker settled; timer is only a backstop.
    if (!opts.drivePre && typeof driveSwitchPending !== 'undefined' && driveSwitchPending.has(tabId)) {
      drainDriveSwitchPending(tabId).catch(() => {});
    }
    // Same for a general page flip queued behind this run.
    if (!opts.drivePre && typeof generalSwitchPending !== 'undefined' && generalSwitchPending.has(tabId)) {
      drainGeneralSwitchPending(tabId).catch(() => {});
    }
    // Pipeline settled: the swept-run tombstone has done its job.
    if (typeof sweptRunTombstones !== 'undefined') sweptRunTombstones.delete(runId);
    emitDebugDeadRuns.delete(runId);
    // The run ended — re-enable the right-click send item if no other
    // foreground run is active (the helper checks the runs map).
    refreshContextMenuEnabled();
    clearRunRecord(runId); // FIX1: run ended, drop its persisted record.
    // Manual finish: same-page pending was served by this run.
    if (!opts.auto && !opts.drivePre && typeof clearPendingForManual === 'function') {
      clearPendingForManual(tabId, manualPageUrl, (typeof drivePicId === 'function') ? (drivePicId(manualSrc || '') || drivePicId(drivePicFromClaimUrl(runPageUrl || ''))) : '');
    }
    // A Drive claim queued behind this run (flip to a non-queued
    // picture during a live run) starts now; drain re-proves the
    // preview is still open before starting anything.
    if (!opts.drivePre && typeof driveSwitchPending !== 'undefined' && driveSwitchPending.has(tabId)) {
      setTimeout(() => { drainDriveSwitchPending(tabId).catch(() => {}); }, 0);
    }
    // Same for a general page flip queued behind this run.
    if (!opts.drivePre && typeof generalSwitchPending !== 'undefined' && generalSwitchPending.has(tabId)) {
      setTimeout(() => { drainGeneralSwitchPending(tabId).catch(() => {}); }, 0);
    }
    // Drop any pixel payloads this run staged but never got taken.
    for (const k of pxKeys) await pixelDrop(k);
    keepAliveStop(runId); // FIX2: release the run-scoped hold last, after all cleanup.
  }
  // Chrome 2.0.13: after a successful run, measure the best WASM thread
  // count once, in the background (ML_BENCH_THREADS). The run does not
  // wait for the bench itself, but the trigger is confirmed: 2.1.15 made
  // it await the reply and retry (up to 3 tries, 3s each) instead of
  // fire-and-forget, because a send to a dead doc was lost silently.
  // 2.1.59: the bench is Chrome-only (it runs in the offscreen doc).
  // Firefox WASM runs 1 thread, so there is nothing to measure, and
  // there is no offscreen doc to receive the trigger — it failed 3
  // times + 2 min of keepalive pings after every Firefox run. Skip it
  // on Firefox (directHandlers() is set there); the else below only
  // logs a run that actually failed.
  // 2.0.25: gate the trigger here too. The offscreen doc also skips when
  // it sees a complete save, but in 2.0.24 the bench re-measured after
  // every run, so check in the service worker as well — if a complete
  // full-chain result is already saved for this machine, do not send the
  // trigger at all. Fail open: any error or missing value still sends it.
  if (result && result.ok && !opts.drivePre && !directHandlers()) {
    // Fire-and-forget (SW-C L11): the trigger confirmation below can
    // take seconds (3 tries x 3s + host ensure); the run's result
    // must not wait on bench bookkeeping.
    (async () => {
    try {
      // 2.1.25: log only lines that tell something. The old code logged
      // "run ok, checking saved count" + "already measured N, skipping"
      // after EVERY run — in the steady state (bench done) that is dozens
      // of identical lines and tells nothing. Now: silence when the bench
      // is already measured (the persisted trace already shows "bench done
      // best N"); log only when the bench will actually run, or on error.
      let alreadyMeasured = false;
      try {
        const saved = await chrome.storage.local.get('measuredThreads');
        const m = saved && saved.measuredThreads;
        const cores = (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || 4;
        if (m && m.method === 'full-chain' && m.hardwareConcurrency === cores && Number.isInteger(m.threads)) {
          alreadyMeasured = true;
        } else {
          benchTracePush('threads bench trigger: no complete save (method=' + (m && m.method) + ' threads=' + (m && m.threads) + '), will send');
        }
      } catch (e) {
        benchTracePush('threads bench trigger: storage read failed: ' + String((e && e.message) || e) + ' — will send anyway');
      }
      if (!alreadyMeasured) {
        // The doc can be discarded once the run ends; a trigger sent to
        // a dead doc is lost (sendMessage rejects: no listener) and the
        // bench never runs — single OCR then keeps the raw core count.
        // The 2.1.14 run proved this: bench status stayed 'none', so the
        // bench never started at all. Confirm delivery: await the reply
        // (the doc's handler replies at once) and retry after re-ensuring
        // the host if it fails. Up to 3 tries, 3s each. The outcome is
        // logged (it contains 'threads bench', so it survives into the
        // next run's panel log) AND saved to storage (2.1.16): the log
        // line is lost if the service worker restarts before the next
        // run, but storage survives, so the persisted trace can
        // show whether the trigger was delivered.
        let delivered = false;
        let attempts = 0;
        let lastError = '';
        for (let attempt = 0; attempt < 3 && !delivered; attempt++) {
          attempts = attempt + 1;
          try {
            await ensureMlHost();
            benchTracePush('threads bench trigger attempt ' + attempts + ': host alive');
          } catch (e) {
            lastError = 'ensureMlHost: ' + String((e && e.message) || e);
            benchTracePush('threads bench trigger attempt ' + attempts + ': ensureMlHost failed: ' + lastError);
          }
          try {
            // 3s: the doc's handler replies at once, so any wait past 3s
            // means the doc is dead or gone — the timeout is a liveness
            // check, not a latency budget. No event confirms delivery;
            // the sendMessage reply is the only signal.
            const reply = await Promise.race([
              chrome.runtime.sendMessage({ type: MSG.ML_BENCH_THREADS }),
              new Promise((_, rej) => setTimeout(() => rej(new Error('bench trigger timeout')), 3000)),
            ]);
            delivered = true;
            benchTracePush('threads bench trigger attempt ' + attempts + ': delivered, reply=' + JSON.stringify(reply || null));
          } catch (e) {
            lastError = String((e && e.message) || e);
            benchTracePush('threads bench trigger attempt ' + attempts + ': send failed: ' + lastError);
          }
        }
        benchTracePush('threads bench trigger ' + (delivered ? 'delivered' : 'FAILED after 3 tries') + (delivered ? '' : ' last error: ' + lastError));
        try { await chrome.storage.local.set({ benchTrigger: { delivered, attempts, at: new Date().toISOString(), lastError } }); } catch {}
      }
    } catch (e) {
      try { benchTracePush('threads bench trigger: outer error: ' + String((e && e.message) || e)); } catch {}
    }
    // 2.1.21 (approach C): keep the doc alive while the bench runs. The
    // doc may be discarded once the run ends, killing a bench in flight.
    // The SW pings the doc every 15s for 2 minutes after a run; the doc
    // logs each ping and does NOT cancel the bench for it. If the bench
    // saves 'done', the pings stop early. Each ping logs its outcome, so
    // one run shows whether the pings reached the doc. Fire-and-forget:
    // the run does not wait for the pings.
    // 2.1.25: check benchStatus BEFORE starting. In the steady state
    // (bench done) the old code logged "pings starting" + "bench done,
    // stopping pings" after every run — noise. Now: silent return when
    // done, no pings, no lines.
    (async function startBenchKeepalivePings() {
      try {
        const saved = await chrome.storage.local.get('benchStatus');
        const st = saved && saved.benchStatus;
        if (st && st.state === 'done') return;
        // 2.4.22 (SW-B-7): skip starting when no bench is pending/running
        // at all — no benchStatus record means no bench will ever finish,
        // so the pings would run 40x for nothing after every run.
        if (!st) return;
      } catch {}
      let count = 0;
      const maxPings = 40; // 40 x 15s = 10 minutes (was 8 x 15s = 2 min)
      // 2.4.22 (SW-B-7): keep pinging until benchStatus is 'done' (the
      // tick checks that each round), with the 10 min cap as the only
      // stop — a bench slower than 2 min used to lose its keepalive and
      // the doc could be discarded mid-bench.
      benchTracePush('threads bench keepalive: pings starting (15s x 40)');
      const tick = async () => {
        try {
          const saved = await chrome.storage.local.get('benchStatus');
          const st = saved && saved.benchStatus;
          if (st && st.state === 'done') { benchTracePush('threads bench keepalive: bench done, stopping pings'); return; }
        } catch {}
        if (count >= maxPings) { benchTracePush('threads bench keepalive: 10 min up, stopping pings'); return; }
        count++;
        try {
          await ensureMlHost();
          const reply = await chrome.runtime.sendMessage({ type: MSG.ML_BENCH_KEEPALIVE });
          benchTracePush('threads bench keepalive ping ' + count + ': ok reply=' + JSON.stringify(reply || null));
        } catch (e) {
          benchTracePush('threads bench keepalive ping ' + count + ': failed: ' + String((e && e.message) || e));
        }
        setTimeout(tick, 15000);
      };
      setTimeout(tick, 15000);
    })();
    })().catch(() => {});
  } else if (!result || !result.ok) {
    benchTracePush('threads bench trigger: run not ok (ok=' + (result && result.ok) + '), skipping');
  }
  // (Firefox + run ok: bench skipped silently — Chrome-only, steady state.)
  return result;
}

// Tall-image detection: vertical slices (ratio 3.0, overlap 0.2), merge.
// 2.4.32 (T1-2): onSlice(done, total) is called after every slice
// completes — the caller re-stamps progress there. Without it a tall
// strip goes silent for the whole loop (up to 60s per slice: 30s
// ML_DETECT timeout + one retry; 7 slices x 45s = 315s > the 5-minute
// staleness bound) and the next trigger cancels a live run as "dead".
async function detectSliced(rgba, w, h, threshold, runId, pxKeys, onSlice) {
  const sliceH = Math.round(w * 3.0);
  const step = Math.round(sliceH * 0.8);
  const total = Math.max(1, Math.ceil(h / step));
  let done = 0;
  const all = [];
  const seams = [];
  for (let y0 = 0; y0 < h; y0 += step) {
    checkCancelled(runId);
    const y1 = Math.min(h, y0 + sliceH);
    const c = cropRGBA(rgba, w, 0, y0, w, y1);
    const pxKey = `detect:${runId}:slice${y0}`;
    pxKeys.push(pxKey);
    await pixelPut(pxKey, c.data.buffer);
    const r = await callMlChecked(runId, {
      type: MSG.ML_DETECT, key: pxKey, width: w, height: c.h, threshold, runId,
      // SW already sliced; detector must not strip again (double seams).
      noStrip: true,
      // Recycle only after the LAST slice (per-slice recycle would
      // reload the detector for every slice, like per-crop OCR did).
      recycleAfter: y1 >= h,
    });
    for (const b of r.boxes) {
      all.push({ ...b, xyxy: [b.xyxy[0], b.xyxy[1] + y0, b.xyxy[2], b.xyxy[3] + y0] });
    }
    done++;
    if (onSlice) { try { onSlice(done, total); } catch {} }
    if (y1 >= h) break;
    seams.push(y1);
  }
  // Dedup overlap-zone doubles and merge bubbles split across slice seams.
  return dedupAndMergeSeams(all, seams, true);
}

// ---------------------------------------------------------------- auto-translate on page load
// Fires the pipeline automatically when an allowed page finishes loading —
// no button click needed. One run per page load; only for the active tab.
const autoFired = new Map(); // tabId -> {url, at}
chrome.tabs.onRemoved.addListener(tabId => {
  // Cancel runs on tab close, manual included: their ML must stop
  // now, not at the next stage boundary — a manual run left going
  // blocks auto on other tabs (other-tab) until it settles.
  try { cancelRunsWhere(r => r.tabId === tabId).catch(() => {}); } catch {}
  // The pre-translate job's source tab is gone: cancel it (general
  // and Drive) instead of finishing and counting quota for a closed
  // tab, and drop its pending/discovery/Drive state for this tab.
  try {
    if (pretranslateJob && pretranslateJob.sourceTabId === tabId) cancelPretranslate();
    if (pretranslateDiscoveryPending && pretranslateDiscoveryPending.sourceTabId === tabId) pretranslateDiscoveryPending = null;
    driveSwitchPending.delete(tabId);
    const t = drivePendingTimers.get(tabId);
    if (t) { clearTimeout(t); drivePendingTimers.delete(tabId); }
    if (typeof generalSwitchPending !== 'undefined') generalSwitchPending.delete(tabId);
    if (typeof generalPendingTimers !== 'undefined') { const gt = generalPendingTimers.get(tabId); if (gt) { clearTimeout(gt); generalPendingTimers.delete(tabId); } }
    if (typeof driveViewerFrames !== 'undefined') driveViewerFrames.delete(tabId);
    if (typeof lastDriveFileId !== 'undefined') lastDriveFileId.delete(tabId);
  } catch {}
  autoFired.delete(tabId); autoWatchLastByTab.delete(tabId); autoWatchLimitByTab.delete(tabId); lastTabUrl.delete(tabId); predictedNext.delete(tabId); lastLinkClick.delete(tabId); lastLongPressSrc.delete(tabId); pageNavLoops.delete(tabId); pageNavLastWant.delete(tabId); saveLastTabUrl(); });

// Auto-download on install (2.2.2): start fetching missing models in the
// background right after install, so the first run usually finds them
// already here. Update: only when the update changes the model list
// (new/changed file IDs or sizes — e.g. a Baberu swap), i.e. when a new
// download is actually necessary; a code-only update downloads nothing.
// The fingerprint is stored on install and on every model-changing
// update, so the next update compares against the last installed list.
// No stored fingerprint (updating from before this check existed) counts
// as changed — one download to set the baseline, then only real changes.
// A run that starts before the download finishes waits for it instead
// (see waitForModels); the Settings "Download all models" button stays
// as a manual fallback.
// Silent first-startup core detection (Chrome 2.0.2, no UI).
// Detects navigator.hardwareConcurrency once and saves it to
// storage.local as detectedCores { cores, detectedAt, source }.
// Saved only when missing or when the live number differs (machine
// changed). Never throws, never blocks install or a run, never shows
// UI. Thread calculation itself stays live in offscreen.js (all
// detected cores on Chrome, 1 on Firefox without SAB — cap removed
// in 2.0.3); this record is the first-startup detection, and the
// debug-panel diag line below is how it is verified (debug on,
// first run).
async function saveDetectedCores(cores, source) {
  try {
    if (!cores || typeof cores !== 'number' || cores < 1) return;
    const got = await chrome.storage.local.get(['detectedCores']);
    const prev = got && got.detectedCores;
    if (prev && prev.cores === cores) return;
    await chrome.storage.local.set({ detectedCores: { cores, detectedAt: new Date().toISOString(), source } });
  } catch { /* silent, never fails install or a run */ }
}

// Uninstall feedback page (James, 2026-12-17): browsers give extensions
// no uninstall event, so this page is the only goodbye we get — it asks
// why. Set on every service-worker start (covers existing installs after update, where
// onInstalled may not fire again for a code-only change) and on
// install/update. Firefox loads this same module via background-ff.js.
function setUninstallFeedbackPage() {
  try {
    chrome.runtime.setUninstallURL('https://jameslee0623.github.io/Comic-Translate-4-Free/uninstall.html');
  } catch { /* best-effort, never blocks startup */ }
}
setUninstallFeedbackPage();

chrome.runtime.onInstalled.addListener(details => {
  if (!details || (details.reason !== 'install' && details.reason !== 'update')) return;
  // Round17 C3: want origin is the listener entry, before
  // the fingerprint/verify awaits below.
  const wantGenAtInstall = captureModelWantGens();
  setUninstallFeedbackPage();
  // First-run welcome page (James, 2026-12-22): fresh install ONLY —
  // never on update, never on a service-worker restart (this listener
  // is the only place it opens). Opened before the model check below
  // so the page is up while the ~340 MB download runs; the page only
  // observes progress, it starts no download of its own.
  if (details.reason === 'install') {
    try {
      chrome.tabs.create({ url: chrome.runtime.getURL('src/ui/welcome.html') })
        .catch(() => {});
    } catch { /* a failed tab open must never break install */ }
  }
  // Run before the early return below: a code-only update changes no
  // models, so the handler returns early for it — core detection must
  // still run on that first startup after the update.
  saveDetectedCores((typeof navigator !== 'undefined' && navigator.hardwareConcurrency) || null, 'onInstalled');
  chrome.storage.local.get(['modelFingerprint']).then(async ({ modelFingerprint: stored }) => {
    const current = computeModelFingerprint();
    let modelsChanged = stored !== current;
    // SH-1 (2026-12-14 Tier 2): deep-check stored chunk sizes of done
    // files once per install/update; a wrong-size chunk under a valid
    // stamp is deleted here so download-all below re-downloads it.
    try {
      const v = await verifyDownloadedModelFiles();
      if (v && v.repaired && v.repaired.length) {
        diagPush('Model verify: repaired ' + v.repaired.join(', ') + ' — re-downloading.');
        modelsChanged = true;
      }
    } catch {}
    if (details.reason === 'update' && !modelsChanged) return;
    if (modelsChanged) {
      try { await chrome.storage.local.set({ modelFingerprint: current }); } catch {}
    }
    // Fire-and-forget: a run that starts before they finish waits for
    // them (see waitForModels), so a slow or failed start here is not fatal.
    try { await downloadAllMissingModels('install', undefined, undefined, undefined, undefined, wantGenAtInstall); } catch {}
  }).catch(() => {});
});

// 2.4.48: ask the page for its live URL, injecting the content script
// first when nobody answers. The 2.4.47 log showed the registered
// script absent from navigated pages on Vivaldi (no load-visible, no
// poll, ct/get-url unanswered) — a blind retry of the ask cannot fix
// an absent script, but injecting it can: the run needs it on the page
// anyway, and executeScript only lands where the user granted host
// access. Bounded so a tab switch never stalls on a hung injection;
// failure returns null and the caller falls back to the tab URL.
async function askLiveUrl(tabId, allowInject = true) {
  const ask = () => withTimeout(chrome.tabs.sendMessage(tabId, { type: 'ct/get-url' }, { frameId: 0 }), 400, 'live url');
  try {
    const r = await ask();
    if (r && r.url) return r.url;
  } catch {}
  if (!allowInject) return null;
  try {
    await withTimeout(chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: CONTENT_SCRIPT_FILES }), 1500, 'content script injection');
    const r = await ask();
    if (r && r.url) return r.url;
  } catch {}
  return null;
}

// 2.4.48: navigation trigger. On Vivaldi the two existing fresh-load
// paths both miss: tabs.onUpdated 'complete' can be lost while the
// worker sleeps (2.3.15), and the registered content script is not on
// the navigated page to send load-visible (2.4.47 log: no content
// message for any navigated page; only tab switches started runs).
// The url-change event is a different signal from 'complete': when the
// active tab navigates to an allowed site, ask the page for its live
// URL until it shows the navigation target — the event can land
// before the new document commits, and gates/dedupe must never run on
// the previous page — then fire the same maybeAutoStart. Bounded:
// if the live URL never matches, tab-activated and the alarm watch
// still cover the page, and the give-up names itself in the log.
// Per-tab coalescing: an SPA/hash reader fires url-change on every
// page flip, and each one used to spawn its own 5s ask loop (asking
// every 300ms, injecting when unanswered, logging a line each) — many
// concurrent loops racing for the same tab. One loop per tab now: a
// newer navigation replaces the target (latest URL wins) and the
// superseded loop exits at its next check. pageNavLastWant remembers
// the last target a loop completed for, so a hash-only change to the
// page already showing spawns no loop at all; a real reload clears it
// (tabs.onUpdated 'loading'), so refresh still triggers.
const pageNavLoops = new Map(); // tabId -> { want } (the live loop's target)
const pageNavLastWant = new Map(); // tabId -> last completed want (hash-only guard)
// Mirror of content.js routeHashOf (2026-12-14 Tier 2): a route-like
// fragment IS the page identity on a hash-routed reader; stripping it
// made every hash page flip dedupe as "same page" in firePageNav too.
function routeHashOf(href) {
  const i = String(href || '').indexOf('#');
  if (i < 0) return '';
  const h = String(href).slice(i + 1);
  if (!h) return '';
  if (h.includes('/') || /^\d+$/.test(h) ||
      /^[a-z_-]+=\d+/i.test(h) ||
      /^(page|chapter|ch|episode|ep|p)[-_/=]?\d+/i.test(h)) return '#' + h;
  return '';
}
function navIdentityOf(href) {
  return String(href || '').split('#')[0] + routeHashOf(href);
}
async function firePageNav(tabId, navUrl) {
  const want = navIdentityOf(navUrl);
  if (!want) return;
  // NOTE on the typeof guards: nav-trigger-test.mjs extracts this
  // function into a sandbox without the module maps. In the real
  // worker they are module-level and always defined; the guards only
  // keep the extracted copy runnable (coalescing skipped there).
  const loops = (typeof pageNavLoops !== 'undefined') ? pageNavLoops : null;
  const lastWant = (typeof pageNavLastWant !== 'undefined') ? pageNavLastWant : null;
  if (loops) {
    const existing = loops.get(tabId);
    if (existing) {
      if (existing.want === want) return; // same navigation already being chased
      existing.want = want; // latest URL wins; the running loop picks it up
      existing.deadline = Date.now() + 5000; // the new target gets its own full window
      diagPush('Auto-translate: navigation seen (url-change): ' + want.slice(0, 120));
      return;
    }
    if (lastWant && lastWant.get(tabId) === want) return; // hash-only change on the page already showing
    loops.set(tabId, { want, deadline: Date.now() + 5000 });
  }
  diagPush('Auto-translate: navigation seen (url-change): ' + want.slice(0, 120));
  try {
    const ownDeadline = Date.now() + 5000;
    while (Date.now() < (loops ? ((loops.get(tabId) || {}).deadline || 0) : ownDeadline)) {
      const target = loops ? (loops.get(tabId) || {}).want : want;
      if (!target) return;
      const live = await askLiveUrl(tabId);
      if (live && navIdentityOf(live) === target) {
        if (lastWant) lastWant.set(tabId, target);
        const tab = await chrome.tabs.get(tabId).catch(() => null);
        if (tab && tab.active) maybeAutoStart(tabId, { ...tab, url: live }, 'page-nav', true);
        return;
      }
      await new Promise(r => setTimeout(r, 300));
    }
    const target = loops ? (loops.get(tabId) || {}).want : want;
    diagPush('Auto-translate: navigation trigger gave up — page never showed the new URL: ' + String(target || want).slice(0, 120));
  } finally {
    if (loops) loops.delete(tabId);
  }
}

// 2.4.48: alarm watch backstop, Vivaldi only. Every event-driven
// trigger depends on Vivaldi delivering an event or injecting the
// registered script; the 2.4.47 log shows both failing on navigation.
// An alarm is worker-internal scheduling — it needs no page event —
// so it bounds the worst case: arriving on a new allowed page starts
// auto-translate within one alarm period even if nothing else fires.
// It fires only when the active tab's URL changed since the last
// check (persisted, so a worker restart does not re-fire the page
// being read), which also keeps a skipped page from retro-firing
// while the user sits on it. Chrome/Firefox keep their working
// event triggers and get no periodic wake.
const AUTO_WATCH_ALARM = 'ct-auto-watch';
const AUTO_WATCH_URL_KEY = 'ct-auto-watch-url';
function isVivaldi() {
  // Android only: desktop Vivaldi delivers the normal events and
  // needs no periodic wake.
  try { const ua = navigator.userAgent || ''; return /Vivaldi\//.test(ua) && /Android/.test(ua); } catch { return false; }
}
async function syncAutoWatchAlarm() {
  try {
    if (!chrome.alarms) return;
    const settings = await getSettings().catch(() => null);
    const want = !!(settings && isVivaldi() && settings.autoTranslateOnLoad && settings.extensionEnabled !== false);
    if (want) {
      // Create only when missing: re-creating an existing alarm
      // restarts its schedule, and this sync runs on every worker
      // wake — the backstop would be postponed forever.
      const existing = await chrome.alarms.get(AUTO_WATCH_ALARM).catch(() => null);
      if (!existing) {
        // 0.5 min is the MV3 minimum alarm period — the fastest
        // worker-internal tick the platform allows, not a tuned value.
        await chrome.alarms.create(AUTO_WATCH_ALARM, { periodInMinutes: 0.5 });
      }
    } else {
      await chrome.alarms.clear(AUTO_WATCH_ALARM);
    }
  } catch {}
}
// Per-tab alarm-watch memory (re-audit L6): the single persisted
// URL made several windows' active tabs look like new arrivals to
// each other on alternating ticks. The persisted string stays as
// the restart seed (last page seen); this map remembers each
// tab's page for the worker's lifetime. The limit map bounds the
// limit re-check: a limit skip is deliberately not stored (day
// rollover / Pro purchase must re-fire while sitting on the
// page), but re-running the gate + diag line every 30s tick is
// churn — re-check at most once per 2-min dedupe window instead.
const autoWatchLastByTab = new Map(); // tabId -> nav identity
const autoWatchLimitByTab = new Map(); // tabId -> {url, at}
async function autoWatchCheck() {
  try {
    // All windows (SW-C L4): currentWindow from a worker context is
    // arbitrary with several windows open; per-tab memory + the
    // stored seed + dedupe guard against alternating-window refire.
    const tabs = await chrome.tabs.query({ active: true }).catch(() => []);
    const settings = await getSettings().catch(() => null);
    if (!settings || !settings.autoTranslateOnLoad || settings.extensionEnabled === false) return;
    // typeof guards: nav-trigger-test.mjs extracts this function
    // without the module maps / navIdentityOf; there the stored
    // string alone decides, as before. In the real worker both
    // are always defined.
    const identityOf = (typeof navIdentityOf === 'function') ? navIdentityOf : (u) => String(u || '').split('#')[0];
    const lastByTab = (typeof autoWatchLastByTab !== 'undefined') ? autoWatchLastByTab : null;
    const limitByTab = (typeof autoWatchLimitByTab !== 'undefined') ? autoWatchLimitByTab : null;
    for (const tab of tabs || []) {
      if (!tab || tab.id == null || !/^https?:\/\//.test(tab.url || '')) continue;
      const host = hostOf(tab.url);
      if (!host || (!settings.allowAllSites && !isSiteAllowed(host, settings.siteWhitelist || []))) continue;
      // Route-hash identity (re-audit M2/L6): an anchor fragment is
      // the same page, a route fragment is a different page — the
      // same identity content and firePageNav use. Stripping the
      // whole hash meant hash-routed pages never alarm-fired.
      const cur = identityOf(tab.url);
      if (lastByTab && lastByTab.get(tab.id) === cur) continue;
      const got = await chrome.storage.local.get(AUTO_WATCH_URL_KEY).catch(() => ({}));
      if (got[AUTO_WATCH_URL_KEY] && identityOf(got[AUTO_WATCH_URL_KEY]) === cur) {
        if (lastByTab) lastByTab.set(tab.id, cur);
        continue; // same page as last check: not a new arrival
      }
      // Limit backoff: same page, limit-skipped within the dedupe
      // window — do not re-ask the page or re-run the gate yet.
      const limitSkip = limitByTab ? limitByTab.get(tab.id) : null;
      if (limitSkip && limitSkip.url === cur && Date.now() - limitSkip.at < 120000) continue;
      const live = await askLiveUrl(tab.id);
      // The user may have moved on while we asked; only fire for a
      // tab still active.
      const nowTabs = await chrome.tabs.query({ active: true }).catch(() => []);
      if (!(nowTabs || []).some(t => t && t.id === tab.id)) continue;
      const decision = await maybeAutoStart(tab.id, { ...tab, url: live || cur }, 'alarm-check', true);
      // Remember the page actually fired (live identity), not the
      // possibly stale tab-object identity.
      const firedIdentity = identityOf(live || cur);
      // Store only after the decision (SW-C L3), and not on a limit
      // skip: day rollover / a Pro purchase while sitting on the
      // page can then re-fire (after the backoff above). The
      // support popup has its own daily guard, so no popup spam.
      if (decision && decision.skipped === 'limit') {
        if (limitByTab) limitByTab.set(tab.id, { url: firedIdentity, at: Date.now() });
      } else {
        if (limitByTab) limitByTab.delete(tab.id);
        if (lastByTab) {
          lastByTab.set(tab.id, firedIdentity);
          while (lastByTab.size > 64) lastByTab.delete(lastByTab.keys().next().value);
        }
        await chrome.storage.local.set({ [AUTO_WATCH_URL_KEY]: firedIdentity }).catch(() => {});
      }
    }
  } catch {}
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  // A new document is loading (refresh or navigation): the old auto-fire
  // record is stale. Without this, a refresh within 2 min of a successful
  // run is skipped as a dupe ("auto diag skip: dedupe 2min") and the
  // cached translation is never re-rendered — the page stays untranslated
  // even though the translation is already in the cache. A duplicate
  // 'complete' from a slow iframe never triggers a new 'loading', so the
  // dedupe still blocks double-fires for the same load.
  if (changeInfo && changeInfo.status === 'loading') {
    autoFired.delete(tabId); pageNavLastWant.delete(tabId);
    // Cancel runs on navigation, manual included: the page they were
    // translating is gone; ML must stop now, not render onto the new
    // page or block other tabs until it settles.
    try { cancelRunsWhere(r => r.tabId === tabId, { quietPill: true }).catch(() => {}); } catch {}
  }
  // Learned next-page rules: watch URL changes (URL-only learning). Runs
  // on the 'loading' event, which carries changeInfo.url — the 'complete'
  // event below usually does not.
  // Same-document navigation (reader "next" via history.pushState) does
  // NOT trigger here: the content script's URL watcher already sends
  // AUTO_START for it (a7ffc0eb added both; the background one is the
  // duplicate, removed in 2.4.12). This branch only learns the rule.
  try {
    if (changeInfo && changeInfo.url) {
      const oldUrl = lastTabUrl.get(tabId);
      const newUrl = changeInfo.url;
      if (oldUrl && oldUrl !== newUrl) {
        observeNextPageChange(tabId, oldUrl, newUrl);
      }
      lastTabUrl.set(tabId, newUrl);
      saveLastTabUrl();
      // Navigating the source tab off Drive is a proven switch away:
      // the Drive pre job (tabId null) is not covered by the
      // navigation run-cancel above and would finish + count quota
      // for a picture already left.
      if (!/drive\.google\.com/.test(newUrl)) {
        const job = pretranslateJob;
        // Already-done destination keeps the pre (same rule as
        // cancelPreOnSwitch): serving it needs no new work.
        if (job && job.drive && job.sourceTabId === tabId && !preJobCancelled(job) &&
            !(typeof preTargetDone === 'function' && preTargetDone(newUrl))) {
          diagPush('Pre-translate cancelled — navigated away from Drive.');
          cancelPretranslate();
        }
      }
    }
  } catch {}
  // 2.4.48: navigation trigger (see firePageNav). Only the active tab,
  // only allowed sites — a background pre-load must not start a run,
  // and disallowed sites stay out of the log.
  try {
    if (changeInfo && changeInfo.url && tab && tab.active && /^https?:\/\//.test(changeInfo.url)) {
      const navUrl = changeInfo.url;
      getSettings().then((settings) => {
        const host = hostOf(navUrl);
        if (!host || (!settings.allowAllSites && !isSiteAllowed(host, settings.siteWhitelist || []))) return;
        // firePageNav logs the navigation when it actually starts (or
        // retargets) a loop — logging here too put a line in the diag
        // log for every hash flip the coalescing then discarded.
        firePageNav(tabId, navUrl);
      }).catch(() => {});
    }
  } catch {}
  // 2.4.31 (R2, audit): restore the worker 'complete' -> 'page-load'
  // trigger. It is the ONLY worker-side trigger for a fresh navigation
  // in the already-active tab, and the ONLY path with injectFirst=true
  // that force-injects the content script when registration is broken
  // or missing. 2.4.30 removed it on the claim that a fresh load is
  // covered by the content script's 'load-visible' fire — but that
  // assumes the content script is on the page, which is exactly what
  // page-load exists to avoid. onActivated only fires on tab switches;
  // the AUTO_START handler passes injectFirst=false.
  if (!changeInfo || changeInfo.status !== 'complete') return;
  // Live URL first (SW-C M4), like tab-activated: the tab object can
  // hold the previous page on Vivaldi. Fall back to it when the page
  // does not answer.
  askLiveUrl(tabId).then((live) => {
    maybeAutoStart(tabId, live && live !== (tab && tab.url) ? { ...tab, url: live } : tab, 'page-load', true);
  }).catch(() => { maybeAutoStart(tabId, tab, 'page-load', true); });
});

// 2.4.28: worker-side trigger for a tab switch (James: "what would
// fire when I really switch the page?"). 2.4.30: this is THE page-switch
// trigger for a pre-loading browser, alongside the content script's
// immediate 'load-visible' fire. tabs.onActivated fires in the WORKER
// when the user switches tabs — it does not depend on the content script
// at all, and it fires no matter how long the user waited on the previous
// page. The maybeAutoStart gates (host, setting, active, 2-min dedupe,
// live-run, one-tab, Pro) all still apply, so a switch to an
// already-translated tab is a no-op. The tab's URL may not be set when
// onActivated fires (Chrome docs), so fetch the tab with tabs.get (D1:
// retry for the LIVE url; 2.4.35 removed the last-known-URL fallback —
// see below). injectFirst=true: the content script must be on the page
// for the pill and the anti-right-click override.
chrome.tabs.onActivated.addListener((activeInfo) => {
  try {
    if (!activeInfo || activeInfo.tabId === undefined || activeInfo.tabId === null) return;
    const tabId = activeInfo.tabId;
    // 2.4.46: ask the page for its live URL before firing — the tab
    // object Vivaldi hands over can still hold the previous page's URL
    // right after a navigation (tab-activated saw /32/ while the page
    // was the gallery overview), and the gates and the 2-min dedupe
    // must run on the page that is actually showing. Best-effort with
    // a short timeout: no content script yet (or no reply) falls back
    // to the tab URL, exactly as before.
    const fire = (tab) => {
      if (!tab) return;
      // 2.4.48: askLiveUrl injects the content script when nobody
      // answers, then asks again — the 2.4.47 blind retry could not
      // fix an absent script, and the fallback to a possibly stale
      // tab URL then died silently at the host gate. The fallback
      // still names itself in the log when even injection fails.
      // Inject only when the tab's host is allowed (SW-C L5):
      // switching to any random tab used to inject the content
      // script into it just to ask its URL.
      getSettings().then((settings) => {
        const host = hostOf(tab.url || '');
        const allowed = !!host && (settings.allowAllSites || isSiteAllowed(host, settings.siteWhitelist || []));
        return askLiveUrl(tabId, allowed);
      }).catch(() => askLiveUrl(tabId, false)).then((url) => {
        if (!url) diagPush('Auto-translate: page did not answer the live-URL ask, using the tab URL: tab ' + tabId);
        maybeAutoStart(tab.id, url && url !== tab.url ? { ...tab, url } : tab, 'tab-activated', true);
      });
    };
    chrome.tabs.get(tabId).then((tab) => {
      if (tab && tab.url) { fire(tab); return; }
      // D1 (2.4.30, reworked 2.4.35 T1-16): the tab's URL may not be set
      // yet when onActivated fires (Chrome docs) — maybeAutoStart would
      // then skip it as "no host" with no log line. Retry for the LIVE
      // url (500ms, then 2s). The old code then fell back to the last
      // known URL plus a fabricated {active:true} — but lastTabUrl is
      // only updated on changeInfo.url, so after a pushState navigation
      // it still held the PREVIOUS page: the host/whitelist gate, the
      // dedupe key and autoFired.url were all evaluated against the
      // wrong page, and a run could start for a page the user is no
      // longer on (or one that fails the gate). A run must never start
      // on a guessed URL. If the live URL never appears, give up here:
      // the content script's visibilitychange fire carries the live URL
      // (sender.tab.url), and a reload re-fires page-load — so the
      // trigger is covered by a path that knows the real page.
      diagPush('Auto-translate: tab-activated fired before the tab URL was ready, retrying for the live URL: tab ' + tabId);
      const retryDelays = [500, 2000];
      const retry = (i) => {
        if (i >= retryDelays.length) {
          diagPush('Auto-translate: tab URL never became ready, giving up (not using the last known URL — it may be a previous page): tab ' + tabId);
          return;
        }
        setTimeout(() => {
          chrome.tabs.get(tabId).then((t) => {
            if (t && t.url) { fire(t); return; }
            retry(i + 1);
          }).catch(() => {});
        }, retryDelays[i]);
      };
      retry(0);
    }).catch(() => {});
  } catch {}
});

// 2.3.15/1.7.15: auto-translate trigger, shared by tabs.onUpdated
// 'complete' ('page-load'), tabs.onActivated ('tab-activated'), and
// the registered content script (MSG.AUTO_START). Same gates, same
// diag lines — `source` only tags the log ('page-load' vs
// 'tab-activated' vs 'content:...'), so a pasted log shows which
// trigger fired. Returns a decision ({started:true} or
// {skipped:'reason'}) as soon as the gates decide; the run itself
// continues in the background and is never awaited by the caller.
// `injectFirst` is only for the worker-side paths: the content path
// already runs inside the script.
// 2.4.35 (T1-3): synchronous in-flight claim for the dedupe race. The
// old code suspended at `await getSettings()` BEFORE the dedupe check, so
// two concurrent triggers (page 'complete' + a slow iframe 'complete', or
// page-load + content AUTO_START) both read the same old autoFired record,
// both passed, both set it, both started a run — the second one's
// cancelRunsForTab then killed the first one's just-started run. The
// "one synchronous block" comment below is true only AFTER the check, not
// across the await before it. autoStartPending is claimed SYNCHRONOUSLY
// here, before the first await, so the second trigger sees it in the same
// tick and returns instead of starting. It is released in the finally
// below on every exit (the inner autoFired record takes over deduping
// once set); the claim is keyed by tab+url, so a navigation to a different
// URL on the same tab is never blocked by it.
const autoStartPending = new Map(); // tabId -> {url, at}
// Hosts whose "site not allowed" skip already logged this worker
// lifetime. The line exists to name a silent bail (2.4.48), but every
// tab switch to a disallowed site logged it again — normal browsing
// filled the 2000-line diag log and pushed out the run evidence the
// log exists to preserve. Once per host per lifetime names the bail
// without the flood. Bounded: the set clears when it grows past a
// few hundred hosts (a memory bound, not a tuned value — the worst
// case is one repeated line per host after the clear).
const hostGateSkipLogged = new Set(); // host
// 2.4.37 (L6-LOW-2): the live-run scan for one tab lived in three places
// (pre-gate guard, post-gate re-check, post-cancel re-check) with the
// same predicate — one helper, so a later change cannot drift one site.
// Returns the live run's id, or null. A run with no progress for over
// 5 min is wedged, not live (2.4.31: the cancel before runPipeline
// drops it, so it never blocks); cancelled runs stay in the map until
// their finally deletes them and are not live either. The stale-run
// line is logged here so all three sites report a wedged run the same
// way; `label` is the page + trigger tag for that line.
function findLiveRunOnTab(tabId, label) {
  for (const [rid, r] of runs) {
    if (r.tabId === tabId && !r.cancelled) {
      if (isRunStale(r)) {
        diagPush('Auto-translate: ignoring stale run on this page (no progress for ' + Math.round((Date.now() - r.lastProgressAt) / 60000) + ' min): ' + label);
        continue;
      }
      return rid;
    }
  }
  return null;
}
// Over-cap continuation: refire auto for the tail through the full
// maybeAutoStart queue gates (active tab, one-tab, master/auto/host,
// quota/cache-only, dedupe — the caller deleted the dedupe record for
// the partial result). Progress guard lives in
// overCapContinuationWanted: only a batch that newly settled a
// picture refires; settled head pictures are skipped by the pick.
async function maybeContinueOverCap(tabId, result) {
  if (!lazyContinuationWanted(result)) return;
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) return;
  await maybeAutoStart(tabId, tab, 'overcap-continuation', false);
}
// Manual page continuation: same lazy-tail guard as auto, but the
// next batch is a manual run (auto may be off — the user tapped
// Translate for THIS page). Stops on zero progress, a newer manual
// start, a cancelled/failed batch, or a page flip away from the
// page the user acted on.
async function runManualPageWithContinuation(tabId, manualPageUrl, manualGen) {
  let result = await runPipeline(tabId, { manualPageUrl }).catch(() => null);
  while (lazyContinuationWanted(result) &&
         manualGen === manualStartGeneration) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) break;
    if (manualPageUrl && tab.url &&
        navIdentityOf(tab.url) !== navIdentityOf(manualPageUrl)) {
      diagPush('Manual lazy continuation stopped — page changed.');
      break;
    }
    const liveId = findLiveRunOnTab(tabId, manualPageUrl.slice(0, 120));
    if (liveId) {
      diagPush('Manual lazy continuation stopped — another run owns this tab.');
      break;
    }
    diagPush('Manual lazy continuation: ' + (result.unresolved || 0) +
      ' picture(s) still loading, ' + (result.overCap || 0) +
      ' over cap — continuing this page.');
    result = await runPipeline(tabId, { manualPageUrl }).catch(() => null);
  }
  return result;
}
async function maybeAutoStart(tabId, tab, source, injectFirst, fromDrivePending = false) {
  // 2.4.35 (T1-3): claim BEFORE the first await (see the map comment
  // above). No await may sit between this claim and the function entry:
  // JS runs this whole preamble synchronously, so a second trigger that
  // lands while the first is suspended at getSettings() below sees the
  // claim and returns. A fast-path autoFired check here (same 2-min
  // window the inner check uses) also skips the getSettings round-trip
  // for a trigger that arrives while a run is already starting.
  // One URL identity for every source (re-audit M2): content sends
  // the route-hash identity (anchor stripped, route kept), worker
  // paths pass the full live/tab href. Comparing exact strings
  // let both claims pass dedupe on a #comments page, and the
  // second trigger then cancelled the first run seconds in.
  // Normalize here — claim, autoFired, log and run pageUrl all
  // carry this identity. typeof guard keeps extracted copies
  // runnable without navIdentityOf (identity = raw URL there).
  const claimUrl = String(source || '').includes('drive-viewer')
    ? ((tab && tab.url) || '')
    : ((typeof navIdentityOf === 'function')
      ? navIdentityOf((tab && tab.url) || '')
      : ((tab && tab.url) || ''));
  const srcTag0 = ' (' + source + ')';
  // Flip during a live run to a non-queued Drive picture: the live
  // run is for a DIFFERENT picture, so this claim is not handled by
  // it. Queue it as pending (drained when that run finishes) and
  // answer live-other so the viewer retries instead of latching.
  const liveOtherSkip = (liveId) => {
    try {
      if (!String(source || '').includes('drive-viewer')) return null;
      if (typeof driveSwitchPending === 'undefined' || typeof drivePicId !== 'function') return null;
      const claimPicId = drivePicId(drivePicFromClaimUrl(claimUrl));
      const live = liveId ? runs.get(liveId) : null;
      const livePicId = live ? (live.picId || drivePicId(drivePicFromClaimUrl(live.pageUrl || '')) || drivePicId(live.pageUrl || '')) : '';
      if (!claimPicId || (livePicId && claimPicId === livePicId)) return null; // unknown live id (manual run): queue, drain re-proves
      if (typeof queueDriveSwitchPending === 'function') queueDriveSwitchPending(tabId, source, claimUrl, claimPicId);
      else driveSwitchPending.set(tabId, { source, claimUrl, picId: claimPicId, at: Date.now() });
      diagPush('Auto-translate queued — a run for a different Drive picture is going.');
      return { skipped: 'live-other' };
    } catch { return null; }
  };
  // General flip behind a live run (nhentai page flip): queue the
  // current page instead of losing it to 'live-own'. Only a proven
  // flip queues — the live run names a different page, or this
  // claim differs from the tab's previous claim. A same-page
  // duplicate (late 'complete', content retry) never queues, and
  // an unknown-page manual run with no previous claim is not
  // proof of a flip (queueing would re-auto the manual's page).
  const isDriveClaim = String(source || '').includes('drive-viewer') ||
    (typeof drivePicFromClaimUrl === 'function' && !!drivePicFromClaimUrl(claimUrl));
  const prevClaimUrl0 = ((typeof autoFired !== 'undefined') && autoFired.get(tabId) || {}).url || '';
  const queueIfGeneralBlocked = (liveRunId) => {
    if (isDriveClaim || !liveRunId || typeof queueGeneralSwitchPending !== 'function') return;
    const live = (typeof runs !== 'undefined') ? runs.get(liveRunId) : null;
    const liveRaw = live && (live.pageUrl || live.tabUrl || '');
    const livePage = liveRaw
      ? ((typeof navIdentityOf === 'function') ? navIdentityOf(liveRaw) : liveRaw) : '';
    if (livePage && livePage === claimUrl) return; // same page: true duplicate
    if (!livePage && !(prevClaimUrl0 && prevClaimUrl0 !== claimUrl)) return;
    queueGeneralSwitchPending(tabId, source, claimUrl);
  };
  // Flip behind ANOTHER tab's run: the other-tab skips below used
  // to queue nothing (only Drive claims queued), so a proven flip
  // on this tab was lost once the content poll died. Queue it like
  // a live-own flip; the drain's live-URL/active checks drop it if
  // the user flips away meanwhile. A same-page duplicate from a
  // worker trigger (claim == previous claim) never queues.
  const queueGeneralIfOtherTab = () => {
    if (isDriveClaim || typeof queueGeneralSwitchPending !== 'function') return;
    if (/^(content:|page-nav)/.test(String(source || '')) || prevClaimUrl0 !== claimUrl) {
      queueGeneralSwitchPending(tabId, source, claimUrl);
    }
  };
  const queueGeneralIfLiveFlip = () => {
    if (typeof findLiveRunOnTab !== 'function') return;
    queueIfGeneralBlocked(findLiveRunOnTab(tabId, claimUrl.slice(0, 120) + srcTag0));
  };
  // SPA flip vs full load: a full load cancels the obsolete auto run
  // on 'loading'; an SPA flip used to queue the current page behind
  // it while it kept translating (and counting) a page already left.
  // A proven flip (content live-URL trigger / page-nav live verify /
  // Drive pending drain) cancels the obsolete AUTO run — never a
  // manual run — and the current page starts first. Worker triggers
  // whose claim may be a stale tab URL never cancel this way.
  const provenFlip = /^(content:|page-nav)/.test(String(source || '')) || !!fromDrivePending;
  // NOTE on the typeof guard: one-tab-only-test.mjs extracts this
  // function into a sandbox whose dep object has no
  // autoStartPending. In the real worker it is module-level and
  // always defined, so the claim always runs there; the guard only
  // keeps the extracted copy runnable (claim skipped, inner
  // autoFired dedupe still applies).
  const pendingMap = (typeof autoStartPending !== 'undefined') ? autoStartPending : null;
  let claimStamp = 0;
  // A claim superseded by a newer flip (or preempted by a manual
  // run) must not cancel anything: its page is no longer current,
  // and cancelling the newer page's run loses that page (its
  // trigger was already acknowledged as handled).
  const claimIsLatest = () => {
    if (!pendingMap || !claimStamp) return true;
    const cur = pendingMap.get(tabId);
    return !!(cur && cur.at === claimStamp && cur.url === claimUrl);
  };
  const cancelPreIfLatest = () => { if (claimIsLatest()) cancelPreOnSwitch(tabId, claimUrl, source); };
  const obsoleteAutoLive = (liveId) => {
    try {
      if (!provenFlip || !liveId || typeof runs === 'undefined') return false;
      const live = runs.get(liveId);
      if (!live || !live.auto || live.drivePre || live.cancelled) return false;
      if (isDriveClaim) {
        const claimPicId = (typeof drivePicId === 'function') ? drivePicId(drivePicFromClaimUrl(claimUrl)) : '';
        const livePicId = live.picId || ((typeof drivePicId === 'function') ? drivePicId(drivePicFromClaimUrl(live.pageUrl || '')) : '');
        return !!(claimPicId && livePicId && claimPicId !== livePicId);
      }
      const liveRaw = live.pageUrl || live.tabUrl || '';
      if (!liveRaw) return false;
      const livePage = (typeof navIdentityOf === 'function') ? navIdentityOf(liveRaw) : liveRaw;
      return livePage !== claimUrl;
    } catch { return false; }
  };
  const cancelObsoleteAuto = async (liveId) => {
    if (!claimIsLatest()) return false;
    if (!obsoleteAutoLive(liveId)) return false;
    const entry = runs.get(liveId);
    diagPush('Auto-translate: page flip cancels the obsolete auto run — current page first: ' + claimUrl.slice(0, 120) + srcTag0);
    try {
      if (typeof cancelRunsWhere === 'function') await cancelRunsWhere(r => r === entry, { quietPill: true });
      else if (entry) entry.cancelled = true;
    } catch {}
    return true;
  };
  const liveObsoleteAuto = () => {
    if (typeof findLiveRunOnTab !== 'function') return false;
    return obsoleteAutoLive(findLiveRunOnTab(tabId, claimUrl.slice(0, 120) + srcTag0));
  };
  const pendingClaim = pendingMap ? pendingMap.get(tabId) : undefined;
  // A claim older than the 2-min dedupe window is expired (SW-C L6):
  // a wedged trigger must not block the page forever.
  const driveJob0 = (typeof pretranslateJob !== 'undefined') ? pretranslateJob : null;
  if (!fromDrivePending && driveJob0 && driveJob0.drive && driveJob0.sourceTabId === tabId && drivePicFromClaimUrl(claimUrl) && (!autoFired.get(tabId) || autoFired.get(tabId).url !== claimUrl || driveSwitchPending.has(tabId))) {
    const pic0 = drivePicFromClaimUrl(claimUrl);
    const picId0 = drivePicId(pic0) || drivePicId(String(claimUrl).split('#pic=')[0]);
    const picNorm = picId0 ? ('https://lh3.googleusercontent.com/u/0/d/' + picId0) : pic0;
    if (sameDrivePic(driveJob0.url, picNorm)) {
      // Round11 A4: flipping TO the queued picture leaves the
      // source picture — its still-live AUTO run is obsolete
      // and must cancel now, not finish (and count quota) while
      // the queued picture waits behind it. A manual run, the
      // pre itself, and a run already joining the queued
      // picture are untouched.
      try {
        if (typeof runs !== 'undefined' && typeof cancelRunsWhere === 'function') {
          const claimPicId = picId0 || drivePicId(picNorm);
          const pagePicId = (r) => (typeof drivePicFromClaimUrl === 'function')
            ? drivePicId(drivePicFromClaimUrl(r.pageUrl || '')) : '';
          const isObsoleteSourceAuto = (r) => !!(r && r.tabId === tabId &&
            r.auto && !r.drivePre && !r.cancelled &&
            r.picId !== claimPicId && pagePicId(r) !== claimPicId);
          if ([...runs.values()].some(isObsoleteSourceAuto)) {
            diagPush('Auto-translate: flip to queued Drive picture cancels the obsolete source auto run.');
            await cancelRunsWhere(isObsoleteSourceAuto, { quietPill: true });
          }
        }
      } catch {}
      if (typeof queueDriveSwitchPending === 'function') queueDriveSwitchPending(tabId, source, claimUrl, picId0 || '');
      else driveSwitchPending.set(tabId, { source, claimUrl, picId: picId0 || '', at: Date.now() });
      diagPush('Auto-translate queued — waiting for pre-translate of this Drive picture.');
      return { skipped: 'drive-pending' };
    } else if (String(source).includes('drive-viewer') && picId0) {
      driveSwitchPending.delete(tabId);
      const af0 = autoFired.get(tabId); if (af0 && af0.url === claimUrl) autoFired.delete(tabId); // switch-back: cache-serve current
      // Rerun of the job's SOURCE picture keeps its own next pre;
      // only a switch to a non-queued, non-source picture cancels.
      // (joinOrCancelPretranslate already keeps it — but this gate
      // stage runs first and cancelled before that could apply.)
      const sourcePic0 = drivePicFromClaimUrl(driveJob0.sourceUrl || '');
      if ((sourcePic0 && sameDrivePic(picNorm, sourcePic0)) ||
          (typeof preTargetDone === 'function' && preTargetDone(picNorm))) {
        // Switch back to source / done picture: pre stays, but the
        // joining run for the queued picture the user just left
        // must stop (it would wait, paint it, block current).
        if (typeof cancelJoiningDriveRun === 'function') cancelJoiningDriveRun(tabId, driveJob0);
      } else {
        // Joining run first: cancelling only the pre woke it to
        // paint the picture just left (manual joining included).
        if (typeof cancelJoiningDriveRun === 'function') cancelJoiningDriveRun(tabId, driveJob0);
        cancelPretranslate(); // switch to non-queued, not-done picture: queued pre no longer wanted
      }
    } else if (String(source).includes('drive-viewer')) {
      // Unknown identity is not proof of non-queued: pending with picId
      // unknown (''), never the queued job's id, and never cancel.
      if (typeof queueDriveSwitchPending === 'function') queueDriveSwitchPending(tabId, source, claimUrl, '');
      else driveSwitchPending.set(tabId, { source, claimUrl, picId: '', at: Date.now() });
      return { skipped: 'drive-pending' };
    }
  }
  if (pendingClaim && pendingClaim.url === claimUrl && Date.now() - (pendingClaim.at || 0) < 120000 && !liveObsoleteAuto()) {
    diagPush('Auto-translate skipped — same page within 2 minutes: ' + claimUrl.slice(0, 120) + srcTag0);
    // A proven flip back to source/done (or away) is still a
    // switch: dedupe must not keep the joining run for the page
    // just left (source/done: joining only, pre stays).
    if (provenFlip) cancelPreOnSwitch(tabId, claimUrl, source);
    queueGeneralIfLiveFlip();
    return { skipped: 'dedupe' };
  }
  const prevClaim = autoFired.get(tabId);
  if (prevClaim && prevClaim.url === claimUrl && Date.now() - prevClaim.at < 120000 && !liveObsoleteAuto()) {
    diagPush('Auto-translate skipped — same page within 2 minutes: ' + claimUrl.slice(0, 120) + srcTag0);
    if (provenFlip) cancelPreOnSwitch(tabId, claimUrl, source);
    queueGeneralIfLiveFlip();
    return { skipped: 'dedupe' };
  }
  claimStamp = Date.now();
  if (pendingMap) pendingMap.set(tabId, { url: claimUrl, at: claimStamp });
  try {
    try {
      const srcTag = ' (' + source + ')';
      const settings = await getSettings();
      const host = hostOf(tab.url || '');
      if (!host || (!settings.allowAllSites && !isSiteAllowed(host, settings.siteWhitelist || []))) {
        // 2.4.48: name the skip for real pages. This silent bail hid
        // the 2.4.47 failure: tab switches fell back to a stale tab
        // URL, died here, and the log showed nothing. chrome:// and
        // extension pages stay silent (they would flood the log).
        // Once per host per worker lifetime: every tab switch to a
        // disallowed site used to log it again and flood the diag log.
        // (typeof guard: one-tab-only-test extracts this function
        // without the module set; there the line logs every time.)
        if (/^https?:\/\//.test(tab.url || '')) {
          const logged = (typeof hostGateSkipLogged !== 'undefined') ? hostGateSkipLogged : null;
          if (!logged || !logged.has(host)) {
            if (logged) {
              if (logged.size > 500) logged.clear();
              logged.add(host);
            }
            diagPush('Auto-translate skipped — site not allowed: ' + (tab.url || '').slice(0, 120) + srcTag);
          }
        }
        cancelPreIfLatest();
        if (typeof findLiveRunOnTab === 'function') await cancelObsoleteAuto(findLiveRunOnTab(tabId, claimUrl.slice(0, 120) + srcTag));
        return { skipped: 'host' };
      }
      // Inject the content script on page load for allowed sites, even
      // when auto-translate is off: it carries the anti-right-click
      // override, so it must be on the page BEFORE the user right-clicks
      // a picture. Fire-and-forget (not awaited): the registered script
      // is already on the page at document_end, so this is a redundant
      // no-op — but awaiting it stalled the run start by up to 5s on a
      // busy tab, and a failed inject here never blocks auto-translate.
      if (injectFirst) {
        ensureContent(tabId, { url: tab.url || '', log: false }).catch(() => {});
      }
      // AUTO DIAGNOSTIC (2.3.3): log every auto decision for an allowed
      // site — on Vivaldi a trigger may never arrive (the worker wakes
      // after the page loaded) or a gate may stop it, and the log then
      // shows which. Silent for disallowed sites (chrome:// tabs would
      // flood the log). One line per trigger.
      const url = claimUrl; // normalized identity (M2), not the raw href
      // Master switch: off stops auto-translate before the run starts.
      // (The content-script inject above still ran — it carries the
      // anti-right-click override, which is not translation.)
      if (settings.extensionEnabled === false) { diagPush('Extension off — skipping ' + url.slice(0, 120) + srcTag); cancelPreIfLatest(); if (typeof findLiveRunOnTab === 'function') await cancelObsoleteAuto(findLiveRunOnTab(tabId, url.slice(0, 120) + srcTag)); return { skipped: 'disabled' }; }
      if (!settings.autoTranslateOnLoad) { diagPush('Auto-translate off — skipping ' + url.slice(0, 120) + srcTag); cancelPreIfLatest(); if (typeof findLiveRunOnTab === 'function') await cancelObsoleteAuto(findLiveRunOnTab(tabId, url.slice(0, 120) + srcTag)); return { skipped: 'off' }; }
      if (/drive\.google\.com/.test(url) && !String(source).includes('drive-viewer') && !url.includes('#pic=')) { diagPush('Auto-translate skipped — Drive folder page (preview only): ' + url.slice(0,120) + srcTag); cancelPreIfLatest(); return { skipped: 'drive-folder' }; }
      if (!tab || !tab.active) { diagPush('Auto-translate skipped — tab not active: ' + url.slice(0, 120) + srcTag); cancelPreIfLatest(); if (typeof findLiveRunOnTab === 'function') await cancelObsoleteAuto(findLiveRunOnTab(tabId, url.slice(0, 120) + srcTag)); return { skipped: 'inactive' }; }
      const prev = autoFired.get(tabId);
      const now = Date.now();
      if (prev && prev.url === url && now - prev.at < 120000 && !liveObsoleteAuto()) { diagPush('Auto-translate skipped — same page within 2 minutes: ' + url.slice(0, 120) + srcTag); if (provenFlip) cancelPreIfLatest(); queueGeneralIfLiveFlip(); return { skipped: 'dedupe' }; } // same load, don't double-fire; proven flip still cancels joining (source/done: joining only)
      // Same page and a run for this tab is still working: a late 'complete'
      // (slow iframe, ad slot, …) is not a new page and must not kill the run
      // and restart it from scratch. This matters more now that tiled inpaint
      // can keep a run busy for many minutes. Backstop: if it has been wedged
      // for >15min, let the restart through anyway. (2.4.31: the staleness
      // bound below is tighter — a run with no progress for >5 min is
      // dead, so it never blocks this guard at all.)
      // (Checked against the live runs map — not a recorded run id — so the
      // guard works while the run is in flight, which is when it matters.)
      if (prev && prev.url === url && now - prev.at < 900000) {
        const inFlightId = findLiveRunOnTab(tabId, url.slice(0, 120) + srcTag);
        if (inFlightId && !(await cancelObsoleteAuto(inFlightId))) {
          diagPush('Auto-translate skipped — a run is already going on this page: ' + url.slice(0, 120) + srcTag);
          // The content script just injected (it sent this auto-start)
          // and missed the run's early progress: the first send failed
          // because the script was not there yet, so the pill never
          // showed — on a fast cache-hit run no later progress ever
          // comes, so the pill only appears seconds later, if at all.
          // Re-send the run's current progress now that the script is
          // listening, so the pill appears at once.
          if (currentRun && currentRun.runId === inFlightId) {
            try { setProgress(inFlightId, currentRun.stage, currentRun.progress); } catch {}
          }
          if (pretranslateJob && pretranslateJob.drive && pretranslateJob.sourceTabId === tabId && drivePicFromClaimUrl(claimUrl) && sameDrivePic(pretranslateJob.url, drivePicFromClaimUrl(claimUrl))) { if (typeof queueDriveSwitchPending === 'function') queueDriveSwitchPending(tabId, source, claimUrl, drivePicId(drivePicFromClaimUrl(claimUrl)) || ''); else driveSwitchPending.set(tabId, { source, claimUrl, picId: drivePicId(drivePicFromClaimUrl(claimUrl)) || '', at: Date.now() }); }
          if (provenFlip) cancelPreIfLatest(); // manual joining run for the left page stops too (source/done: joining only, pre stays)
          queueIfGeneralBlocked(inFlightId); return liveOtherSkip(inFlightId) || { skipped: 'live-own' };
        }
      }
      // One tab at a time (2.3.85, James): a foreground run on another tab
      // owns the single shared ML worker — starting a second run here would
      // starve both, and the other tab would get no response (not even
      // Cancel). Skip this auto start; do NOT cancel the other tab's run.
      // The next trigger retries once it clears. Pre-translate never trips
      // this guard — its runs entry has tabId null, so it is not a
      // foreground run on another tab. Placed before autoFired.set so a
      // skip does not consume the 2-min dedupe window (same as a gate
      // failure below).
      if (foregroundRunState(tabId).other) {
        diagPush('Auto-translate skipped — a run is already going on another tab: ' + url.slice(0, 120) + srcTag);
        cancelPreIfLatest(); queueGeneralIfOtherTab();
        return { skipped: 'other-tab' };
      }
      // Record the fire SYNCHRONOUSLY here, BEFORE the gate await below.
      // The dedupe check and this record are one synchronous block (no await
      // between them), so a second 'complete' event (page + a slow iframe)
      // landing in the same tick sees the record at its dedupe check and
      // returns instead of starting a second run. Before this move the record
      // was set after the gate await, so both events passed the dedupe and
      // both started — the second one's cancelRunsForTab then killed the
      // first one's just-started run ('cancelled' in the log).
      // 2.4.37 (L6-HOLE): ownAt is this trigger's own claim time — the
      // post-cancel re-check below compares the live record against it,
      // so a newer same-url claim (orphan recovery, in its claim→start
      // gap) is recognised as someone else's.
      const ownAt = now;
      autoFired.set(tabId, { url, at: now });
      // Freemium gate: auto-translate counts against the 40/day free limit
      // unless Pro is active. Manual translate is always free and never gated.
      // A stale Pro validation re-checks in the background (never blocks the run).
      const gate = await canAutoOrPre(settings);
      let cacheOnlyAuto = false;
      if (!gate.ok) {
        // The gate failed, so no run starts: delete the record we just set,
        // so a gate failure does not consume the 2-min dedupe window. Only
        // clear our own record (same url), so a newer fire's record survives.
        cacheOnlyAuto = true; // already-counted cached picture must still serve free
        diagPush('Auto-translate free limit reached — cache-only serve check.');
        // No error is shown on the page (James, 2026-11-26): the daily
        // support popup below is the only limit notice.
        // First time the free limit is hit today, show the daily support popup
        // (Rate it in store → Discount Code: 5STARS). Fire-and-forget: it must
        // never block or slow this return, and it no-ops once the popup has
        // been shown today. The pre-translate limit skip does not trigger it — the
        // user never sees that one, so a popup there would surprise them.
        try { maybeShowSupportPopupAtLimit(tabId).catch(() => {}); } catch {}
      }
      if (gate.pro && proCheckDue(settings)) validateProLicense(settings).then(r => { if (r && r.ok === false) diagPush('Pro license check failed: ' + (r.error || 'unknown') + ' — keeping Pro state.'); }).catch(() => {});
      // 2.4.22 (SW-B-2/SW-B-6): re-check the live runs map unconditionally
      // AFTER the gate await — a manual run may have started, or a late
      // 'complete' may have arrived with no autoFired record, while we
      // awaited. Never kill an in-flight manual run on this tab, and never
      // start a second foreground run while another tab owns the ML worker.
      // (The earlier guard only ran when an autoFired record existed.)
      {
        const liveOwnId = findLiveRunOnTab(tabId, url.slice(0, 120) + srcTag);
        if (liveOwnId && !(await cancelObsoleteAuto(liveOwnId))) {
          const cur = autoFired.get(tabId);
          if (cur && cur.url === url) autoFired.delete(tabId);
          diagPush('Auto-translate skipped — a run is already going on this page: ' + url.slice(0, 120) + srcTag);
          // 2.4.30 (B3/D3): same re-send as the pre-gate skip above — the
          // content script just injected and missed the run's early
          // progress, so re-send the current progress now that it is
          // listening, or the pill never appears on a fast cache-hit run.
          if (liveOwnId && currentRun && currentRun.runId === liveOwnId) {
            try { setProgress(liveOwnId, currentRun.stage, currentRun.progress); } catch {}
          }
          if (pretranslateJob && pretranslateJob.drive && pretranslateJob.sourceTabId === tabId && drivePicFromClaimUrl(claimUrl) && sameDrivePic(pretranslateJob.url, drivePicFromClaimUrl(claimUrl))) { if (typeof queueDriveSwitchPending === 'function') queueDriveSwitchPending(tabId, source, claimUrl, drivePicId(drivePicFromClaimUrl(claimUrl)) || ''); else driveSwitchPending.set(tabId, { source, claimUrl, picId: drivePicId(drivePicFromClaimUrl(claimUrl)) || '', at: Date.now() }); }
          if (provenFlip) cancelPreIfLatest(); // manual joining run for the left page stops too (source/done: joining only, pre stays)
          queueIfGeneralBlocked(liveOwnId); return liveOtherSkip(liveOwnId) || { skipped: 'live-own' };
        }
        if (foregroundRunState(tabId).other) {
          const cur = autoFired.get(tabId);
          if (cur && cur.url === url) autoFired.delete(tabId);
          diagPush('Auto-translate skipped — a run is already going on another tab: ' + url.slice(0, 120) + srcTag);
          cancelPreIfLatest(); queueGeneralIfOtherTab();
          return { skipped: 'other-tab' };
        }
      }
      diagPush('Auto-translate starting: ' + url.slice(0, 120) + srcTag);
      // New page: drop whatever the tab was doing and start fresh immediately.
      // A stale run must never finish on top of the new page. The fire was
      // already recorded above, before the gate await, so a second 'complete'
      // in the same tick is deduped before it reaches here.
      await cancelRunsForTab(tabId);
      // 2.4.36: re-check AFTER the cancel await — the post-gate check above
      // ran before it, and the cancel suspends. While this trigger waited
      // there, orphan recovery (which passed its own re-check before this
      // trigger claimed the page) can start a resumed run on this tab; the
      // cancel snapshot was taken at call time, so it does not cover that
      // run. Starting a second runPipeline on top of it would interleave
      // the two runs, and if this run then fails instantly its failure
      // handler deletes the autoFired record the resumed run relies on.
      // A live run found here owns the tab: skip instead of starting.
      // Same shape as the post-gate re-check above — a stale run never
      // blocks, and a run on another tab skips too.
      // 2.4.37 (L6-HOLE): a newer autoFired claim skips the same way.
      // Recovery claims the page in autoFired BEFORE its own awaits
      // (clearRunRecord, alarm clears, storage reads), so while this
      // trigger waited in the cancel await, recovery can have claimed
      // the page without any live run existing yet — the runs scan
      // below cannot see a run that has not started. A same-url record
      // newer than our own claim (ownAt) is that claim.
      {
        const curClaim = autoFired.get(tabId);
        if (curClaim && curClaim.url === url && curClaim.at > ownAt) {
          diagPush('Auto-translate skipped — orphan recovery claimed this page after our trigger: ' + url.slice(0, 120) + srcTag);
          if (pretranslateJob && pretranslateJob.drive && pretranslateJob.sourceTabId === tabId && drivePicFromClaimUrl(claimUrl) && sameDrivePic(pretranslateJob.url, drivePicFromClaimUrl(claimUrl))) { if (typeof queueDriveSwitchPending === 'function') queueDriveSwitchPending(tabId, source, claimUrl, drivePicId(drivePicFromClaimUrl(claimUrl)) || ''); else driveSwitchPending.set(tabId, { source, claimUrl, picId: drivePicId(drivePicFromClaimUrl(claimUrl)) || '', at: Date.now() }); }
          return { skipped: 'live-own' }; // orphan claim is for this same page
        }
        const liveOwnId = findLiveRunOnTab(tabId, url.slice(0, 120) + srcTag);
        if (liveOwnId && !(await cancelObsoleteAuto(liveOwnId))) {
          const cur = autoFired.get(tabId);
          if (cur && cur.url === url) autoFired.delete(tabId);
          diagPush('Auto-translate skipped — a run is already going on this page: ' + url.slice(0, 120) + srcTag);
          // 2.4.30 (B3/D3): same re-send as the pre-gate skip above — the
          // content script just injected and missed the run's early
          // progress, so re-send the current progress now that it is
          // listening, or the pill never appears on a fast cache-hit run.
          if (liveOwnId && currentRun && currentRun.runId === liveOwnId) {
            try { setProgress(liveOwnId, currentRun.stage, currentRun.progress); } catch {}
          }
          if (pretranslateJob && pretranslateJob.drive && pretranslateJob.sourceTabId === tabId && drivePicFromClaimUrl(claimUrl) && sameDrivePic(pretranslateJob.url, drivePicFromClaimUrl(claimUrl))) { if (typeof queueDriveSwitchPending === 'function') queueDriveSwitchPending(tabId, source, claimUrl, drivePicId(drivePicFromClaimUrl(claimUrl)) || ''); else driveSwitchPending.set(tabId, { source, claimUrl, picId: drivePicId(drivePicFromClaimUrl(claimUrl)) || '', at: Date.now() }); }
          queueIfGeneralBlocked(liveOwnId); return liveOtherSkip(liveOwnId) || { skipped: 'live-own' };
        }
        if (foregroundRunState(tabId).other) {
          const cur = autoFired.get(tabId);
          if (cur && cur.url === url) autoFired.delete(tabId);
          diagPush('Auto-translate skipped — a run is already going on another tab: ' + url.slice(0, 120) + srcTag);
          cancelPreIfLatest(); queueGeneralIfOtherTab();
          return { skipped: 'other-tab' };
        }
      }
      // Live-URL re-verify (SW-C M3): the gate + cancel awaits above
      // can take seconds; the user may have navigated meanwhile, and
      // starting now would translate (and render on) the wrong page.
      // No answer fails open — the content render guard still
      // refuses to paint a stale run. typeof guards keep the
      // extracted-function harness runnable.
      if (typeof askLiveUrl === 'function' && typeof samePageUrl === 'function') {
        const liveNow = await askLiveUrl(tabId).catch(() => null);
        // Route-aware compare (M2): an anchor change is the same
        // page, a route-hash change is a different one —
        // samePageUrl strips both and missed the route flip.
        const liveChanged = !String(source || '').includes('drive-viewer') && liveNow && ((typeof navIdentityOf === 'function')
          ? navIdentityOf(liveNow) !== url
          : !samePageUrl(liveNow, url));
        if (liveChanged) {
          const cur = autoFired.get(tabId);
          if (cur && cur.url === url && cur.at === ownAt) autoFired.delete(tabId);
          diagPush('Auto-translate skipped — page changed while starting: ' + url.slice(0, 120) + ' -> ' + liveNow.slice(0, 120) + srcTag);
          return { skipped: 'navigated' };
        }
      }
      // Master switch flipped during the gate await: off stops this
      // start too, and our dedupe record goes with it. This await (and
      // the active recheck below) must run BEFORE the manual-preempt
      // check: preempt used to run first, so a manual run landing
      // during the getSettings await deleted our claim unseen and
      // this auto start then proceeded over it.
      {
        const fresh = await getSettings().catch(() => null);
        // Host removal / Allow-all OFF during the gate awaits stops
        // this start too — the entry host check read stale settings.
        const hostBlocked = !!(fresh && typeof siteAllowedForUrl === 'function' && !siteAllowedForUrl(fresh, claimUrl));
        if (fresh && (fresh.extensionEnabled === false || fresh.autoTranslateOnLoad === false || hostBlocked)) {
          const cur = autoFired.get(tabId);
          if (cur && cur.url === url && cur.at === ownAt) autoFired.delete(tabId);
          diagPush((hostBlocked ? 'Site no longer allowed' : 'Extension/auto off') + ' — skipping ' + url.slice(0, 120) + srcTag);
          cancelPreIfLatest();
          return { skipped: hostBlocked ? 'host' : 'disabled' };
        }
      }
      // Fresh active recheck immediately before start. (No URL veto:
      // tabs.get can lag an SPA pushState, and the stale URL vetoed
      // honest starts; the live-URL ask above is the URL check.)
      {
        const freshTab = await chrome.tabs.get(tabId).catch(() => null);
        if (freshTab && !freshTab.active) {
          const cur = autoFired.get(tabId);
          if (cur && cur.url === url && cur.at === ownAt) autoFired.delete(tabId);
          diagPush('Auto-translate skipped — tab no longer active: ' + url.slice(0, 120) + srcTag);
          cancelPreIfLatest();
          return { skipped: 'inactive' };
        }
      }
      // Manual preempt, LAST and synchronous before runPipeline: a
      // manual run deleted our pending claim while we awaited — it
      // owns the tab now, do not start (and do not cancel it via
      // runPipeline's tab claim). No await may sit between this check
      // and the runPipeline call below.
      if (pendingMap) {
        const curClaim = pendingMap.get(tabId);
        if (!curClaim || curClaim.at !== claimStamp || curClaim.url !== claimUrl) {
          const cur = autoFired.get(tabId);
          if (cur && cur.url === url && cur.at === ownAt) autoFired.delete(tabId);
          diagPush('Auto-translate skipped — manual run preempted this start: ' + url.slice(0, 120) + srcTag);
          return { skipped: 'manual-preempt' };
        }
      }
      // Final other-tab recheck, synchronous with the start below:
      // the last foregroundRunState check ran before the live-URL /
      // getSettings / tabs.get awaits, and a foreground run can have
      // started on another tab during any of them (manual tap, that
      // tab's own auto). One tab at a time — skip, never cancel the
      // other tab's run. No await may sit between this check and
      // the runPipeline call below.
      if (foregroundRunState(tabId).other) {
        const cur = autoFired.get(tabId);
        if (cur && cur.url === url && cur.at === ownAt) autoFired.delete(tabId);
        diagPush('Auto-translate skipped — a run started on another tab while starting: ' + url.slice(0, 120) + srcTag);
        cancelPreIfLatest(); queueGeneralIfOtherTab();
        return { skipped: 'other-tab' };
      }
      // 2.4.30 (D3): the run continues in the background — the decision
      // ({started:true}) is returned now, so the AUTO_START handler can
      // ack the content script with the outcome instead of acking blind
      // on receipt. The failure handling below is unchanged, just moved
      // into the run's own continuation. No caller awaits the run.
      runPipeline(tabId, { auto: true, pageUrl: url, drivePending: !!fromDrivePending, cacheOnlyAuto }).then((r) => {
        // Freemium counting lives inside runPipeline (auto finished
        // pictures count, manual never does, cache serves do not
        // recount, a partial run counts what finished), so nothing to
        // add here.
        if (cacheOnlyAuto) {
          const cur = autoFired.get(tabId);
          if (cur && cur.url === url) autoFired.delete(tabId);
        }
        if (r.partial) {
          // Hidden-tab partial force-load: do not consume the dedupe
          // window — the visible trigger must be able to finish it.
          const cur = autoFired.get(tabId);
          if (cur && cur.url === url) autoFired.delete(tabId);
        }
        // Over-cap tail with progress: continue this page now, in
        // the same visit, through the queue gates.
        if (lazyContinuationWanted(r)) {
          maybeContinueOverCap(tabId, r).catch((e) =>
            diagPush('Over-cap continuation failed: ' + String((e && e.message) || e).slice(0, 120)));
        }
        if (!r.ok && !r.cancelled) {
          console.warn('[ct] auto-translate failed:', String(r.error).slice(0, 160));
          // 2.3.5: a failed auto run must not consume the dedupe window.
          // The user may fix the cause (e.g. lower the minimum image size)
          // and reload at once — that reload would otherwise be skipped as
          // a dupe for 2 minutes, and auto looks dead. Only clear our own
          // record (same url), so a newer fire's record survives.
          const cur = autoFired.get(tabId);
          if (cur && cur.url === url) autoFired.delete(tabId);
        }
      }).catch((e) => {
        console.warn('[ct] auto-translate error:', String((e && e.message) || e).slice(0, 120));
        const cur = autoFired.get(tabId);
        if (cur && cur.url === url) autoFired.delete(tabId);
      });
      return { started: true, cacheOnly: cacheOnlyAuto };
    } catch (e) {
      console.warn('[ct] auto-translate error:', String((e && e.message) || e).slice(0, 120));
      diagPush('Auto-translate failed: ' + String((e && e.message) || e).slice(0, 120));
      return { skipped: 'error' };
    }
  } finally {
    // Release only our own claim (same url) — a newer fire's claim for a
    // different URL on this tab must survive.
    if (pendingMap) {
      const curClaim = pendingMap.get(tabId);
      if (curClaim && curClaim.url === claimUrl && curClaim.at === claimStamp) pendingMap.delete(tabId);
    }
  }
}
// ---------------------------------------------------------------- message router
// ------------------------------------------- right-click "send this image"
// The menu item appears on images on sites that pass the site-access gate:
// documentUrlPatterns mirrors the whitelist (omitted entirely when "Allow
// all sites" is on, since the gate passes everywhere then; no item at all
// when nothing is allowed). A click sends that exact image through the
// pipeline — bypassing the minimum image size — and the translated picture
// replaces it in place. The page cache keys on image content, so it works
// for manual sends too.
const CTX_MENU_ID = 'ct-send-image';
// Last long-pressed image's real URL per tab (content -> SW, one-way):
// the browser's context-menu click only carries info.srcUrl, which is
// the placeholder on lazy-loaded pages, so the menu send would translate
// nothing. The content script reports the real (data-src) URL on every
// long-press; the menu handler prefers it when it is recent. Entries
// are keyed by tab and expire by timestamp, so a stale press never
// hijacks a later menu click on a different image.
const driveViewerFrames = new Map();
const lastDriveFileId = new Map();
// driveSwitchPending declared with Drive queue helpers above
const lastLongPressSrc = new Map(); // tabId -> { srcUrl, uid, at }
function menuPatternsFor(settings) {
  if (settings.allowAllSites) return null;
  const hosts = settings.siteWhitelist || [];
  if (!hosts.length) return [];
  // Same validated patterns as registration (hostMatchPatterns): one
  // invalid documentUrlPattern rejects the whole contextMenus.create,
  // so an IP-literal or public-suffix entry used to kill the menu
  // item on every site, not just its own.
  return [...new Set(hosts.flatMap(h => hostMatchPatterns(h)))];
}
let contextMenuChain = Promise.resolve();
let contextMenuKey = undefined; // last created menu: patterns + title + locale
function refreshContextMenu() {
  // Serialized (SW-C L1): overlapping removeAll/create pairs could
  // interleave and leave no menu item, or a stale-pattern one.
  contextMenuChain = contextMenuChain.then(async () => {
    if (!chrome.contextMenus || !chrome.contextMenus.create) return;
    try {
      const settings = await getSettings().catch(() => ({}));
      const patterns = menuPatternsFor(settings);
      const title = chrome.i18n.getMessage('ctx_send_image') || 'Send to Comic Translate 4 Free';
      let locale = '';
      try { locale = (chrome.i18n.getUILanguage && chrome.i18n.getUILanguage()) || ''; } catch {}
      // Unchanged key: skip the removeAll/create churn (and its
      // no-menu window); just refresh the enabled state. Title +
      // locale ride in the key (re-audit L7): a UI-language change
      // alone used to leave the menu title in the old language
      // until patterns changed or the worker restarted.
      const menuKey = JSON.stringify({ patterns, title, locale });
      if (menuKey === contextMenuKey) { refreshContextMenuEnabled(); return; }
      await chrome.contextMenus.removeAll();
      contextMenuKey = menuKey;
      if (patterns && !patterns.length) return; // nothing allowed: no menu item
      const props = {
        id: CTX_MENU_ID,
        title,
        contexts: ['image'],
      };
      if (patterns) props.documentUrlPatterns = patterns;
      await chrome.contextMenus.create(props);
      // A run may already be going (settings changed mid-run): set the
      // menu's enabled state to match the runs map at once.
      refreshContextMenuEnabled();
    } catch (e) {
      contextMenuKey = undefined; // force a rebuild next time
      console.warn('[ct] context menu setup failed:', String((e && e.message) || e).slice(0, 120));
    }
  });
  return contextMenuChain;
}
// One tab at a time (2.3.89, James): gray out the right-click "Send to
// Comic Translate 4 Free" item while a run is going. A Chrome context menu
// item is GLOBAL — chrome.contextMenus.update can only enable/disable it
// everywhere, not per tab. So while ANY foreground run is active (a real
// tab id, not cancelled, pre-translate excluded), the item is disabled on
// every tab; when no foreground run is active it is re-enabled. That also
// blocks a same-tab re-send while its own run is going — the cost of the
// global menu, accepted. Called when a foreground run starts and when one
// ends (runPipeline set/finally), and after the menu is (re)created, so
// the state follows the runs map. A missing menu item (not yet created, or
// removed because no sites are allowed) fails silently.
let contextMenuEnabledChain = Promise.resolve();
function refreshContextMenuEnabled() {
  // Serialized, state computed at execution time (SW-C L2): two
  // overlapping updates could land out of order and leave the item
  // enabled during a run (or grayed after it).
  contextMenuEnabledChain = contextMenuEnabledChain.then(async () => {
    sweepStaleRuns();
    try {
      if (!chrome.contextMenus || !chrome.contextMenus.update) return;
      let anyForeground = false;
      for (const [, r] of runs) {
        // 2.4.31: a stale run must not keep the menu item grayed out.
        if (r.cancelled || r.tabId === null || r.tabId === undefined || isRunStale(r)) continue;
        anyForeground = true;
        break;
      }
      await chrome.contextMenus.update(CTX_MENU_ID, { enabled: !anyForeground });
    } catch { /* menu not created yet: stay silent */ }
  });
  return contextMenuEnabledChain;
}
// Explain a manual tap that starts nothing, on the page, instead of
// silently doing nothing. The pill tap already replied {ok:true}
// ("landed") and the content script hid its pill, so every bail after
// that reply must surface here or the tap vanishes with nothing on
// screen. Send first (the pill tap's content script is already there);
// inject + resend only when nobody answers (menu tap, script absent).
// Best-effort — the diag line at the call site still names the bail.
async function showTapPill(tabId, text) {
  // Never sticky: the content pill-notice path (showPill) has no
  // dismiss link — only showPillError adds one — so a sticky bail
  // pill sat top-right over the page until a later run or navigation
  // replaced it. Auto-hide like the extension-off pill instead; the
  // diag line at the call site is the lasting record.
  const notice = { type: MSG.PILL_NOTICE, text, sticky: false };
  try {
    await withTimeout(chrome.tabs.sendMessage(tabId, notice), MSG_TIMEOUT_MS, 'pill notice');
  } catch {
    try {
      await withTimeout(chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: CONTENT_SCRIPT_FILES }), MSG_TIMEOUT_MS, 'content script injection');
      await withTimeout(chrome.tabs.sendMessage(tabId, notice), MSG_TIMEOUT_MS, 'pill notice');
    } catch { /* no page access: diag line is the record */ }
  }
}
// Master switch off + a manual tap. The tap paths check the switch
// BEFORE cancelling other tabs' runs — the old order killed tab A's
// run for a tap on tab B, then started nothing and showed nothing.
async function showExtensionOffPill(tabId) {
  await showTapPill(tabId, chrome.i18n.getMessage('extension_off') || 'Extension off');
}

// Manual send: the right-clicked image goes through the pipeline like a page
// run — same gate, same stages, same page cache, in-place replace.
async function handleTranslateImage(tabId, srcUrl, uid, tabUrl, frameId) {
  // 2.4.31: log every tap at the top — a menu/pill tap that dies before
  // the pipeline starts must leave a log line, or the failure is
  // invisible (the old code returned silently when the tab URL was
  // missing, so a tap on Vivaldi left no trace at all).
  diagPush('Manual send (v' + BUILD + ' ' + COMMIT + '): ' + String(srcUrl || '').slice(0, 120));
  try {
    // 2.4.31: do not depend on tabs.get for the URL — on Vivaldi it can
    // return a tab with no URL yet, and the old code then returned
    // silently (no log, no pill, no retry). Prefer the URL the caller
    // already has (onClicked tab / sender.tab); only fetch the tab when
    // the caller did not pass one, and retry once after 500ms when it
    // comes back empty. If the URL still cannot be found, log the
    // give-up instead of returning silently.
    let url = (typeof tabUrl === 'string' && tabUrl) ? tabUrl : '';
    if (!url) {
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      url = (tab && tab.url) || '';
      if (!url) {
        await new Promise(r => setTimeout(r, 500));
        const tab2 = await chrome.tabs.get(tabId).catch(() => null);
        url = (tab2 && tab2.url) || '';
      }
    }
    if (/^chrome:\/\//.test(url || '')) {
      // No pill can show on a chrome:// page (no content script runs
      // there, and the pill tap cannot originate there) — the diag
      // line is the record, never a silent return.
      diagPush('Manual send skipped — chrome:// page: ' + url.slice(0, 120));
      return;
    }
    const settings = await getSettings();
    const host = hostOf(url);
    if (!host) {
      diagPush('Manual send failed — tab URL not available, giving up: tab ' + tabId);
      await showTapPill(tabId, 'Comic Translate could not tell which site this tab is on — reload the page and tap again.');
      return;
    }
    if (!settings.allowAllSites && !isSiteAllowed(host, settings.siteWhitelist || [])) {
      // Unreachable in practice (the menu patterns mirror this gate),
      // but the tap already replied {ok:true} — surface it on the
      // pill instead of vanishing.
      diagPush('Manual send skipped — site not allowed: ' + host);
      await showTapPill(tabId, `"${host}" is not in your site access list — allow it from the popup or Settings, or turn on "Allow all sites"`);
      return;
    }
    // Master switch: check BEFORE cancelling anything. Off means this
    // tap starts nothing — it must not kill another tab's run on its
    // way to doing nothing, and the page gets a pill saying why.
    if (settings.extensionEnabled === false) {
      diagPush('Manual send skipped — extension off.');
      await showExtensionOffPill(tabId);
      return;
    }
    // One tab at a time (2.3.89, James): safety net — if a right-click send
    // somehow still gets through while another tab is translating (menu not
    // yet updated), cancel the other tab's job first, then start this one.
    // The new translate wins. Pre-translate is never touched
    // (cancelRunsForOtherTabs skips tabId null).
    const manualGen = ++manualStartGeneration;
    if (foregroundRunState(tabId).other) {
      await cancelRunsForOtherTabs(tabId);
    }
    await cancelRunsForTab(tabId);
    if (manualGen !== manualStartGeneration) return;
    const r = await runPipeline(tabId, { srcUrl, uid, frameId, manualPageUrl: url });
    // 403 fallback: the image server refused our download, but opening the
    // image URL directly makes it same-origin, so the canvas tier can read it
    // with no download at all. Capture the pixels in a background tab, then
    // run the normal pipeline on the original tab — the translated picture
    // replaces the original in place.
    if (!r.ok && r.fallbackUrl) {
      try {
        const preCaptured = await fallbackCaptureViaTab(tabId, r.fallbackUrl, false, url);
        if (manualGen !== manualStartGeneration) return;
        const fg = foregroundRunState(tabId); if (fg.own || fg.other) { diagPush('Manual fallback skipped — a newer run owns the tab.'); return; }
        await runPipeline(tabId, { srcUrl, uid, preCaptured, frameId, manualPageUrl: url });
      } catch (e) {
        // Fallback failed — the 403 error pill from the first attempt is
        // already showing; leave it, but log why the rescue died.
        console.warn('[ct] fallback capture failed:', String((e && e.message) || e).slice(0, 160));
        diagPush('Manual send: background-tab fallback failed: ' + String((e && e.message) || e).slice(0, 120));
      }
    }
  } catch (e) {
    // Any throw before a pill showed (settings read, cancel helpers,
    // ...) used to vanish into console.warn — the tap had already
    // replied {ok:true}, so the screen showed nothing at all.
    console.warn('[ct] manual image send failed:', String((e && e.message) || e).slice(0, 160));
    diagPush('Manual send failed: ' + String((e && e.message) || e).slice(0, 120));
    await showTapPill(tabId, 'Comic Translate could not start: ' + String((e && e.message) || e).slice(0, 120));
  }
}

// 403 fallback for "Send to Comic Translate 4 Free": open the image URL in a
// background tab, read its pixels via the canvas tier (same-origin there —
// no download, no bot-protection fight), close the tab, and hand the pixels
// back so the normal pipeline runs on the original tab.
//
// Hosts whose pictures fail the background-tab read with "Missing host
// permission for the tab" are recorded here: the popup offers a one-click
// grant for them. The content-script host list alone can miss them (an old
// content script in the tab, or a host that only appears on a later
// picture), and a multi-pic run that partly succeeds never sets
// lastStatus.grantHost, so without this the popup never offers the grant
// and those pictures keep failing.
// recordMissingHosts / clearMissingHostsForSite are imported
// from shared/site-access.js (round12 B3): serialized through
// the background grant-store queue with every other context's
// missing-host and provenance mutations.

// Permission gate (James, 2026-11-12): check permission for EVERY picture's
// host BEFORE the run starts — you do not get a second chance. A picture
// whose host has no permission fails the background-tab read and is lost
// for that run, so the run must not start until every host is permitted.
// The hosts come from the inventory's real picture URLs (src), not a guess.
// Same rule as the popup's hasOriginAccess: an exact-host grant OR a
// base-domain grant counts. Fail open: if the hosts cannot be learned or
// the check itself errors, the run proceeds — the per-image fallback still
// One host-permission prompt for the gate below, in its own helper so
// the gate can bound it with withTimeout (2.4.35, Tier 1 #24). Kept as
// a plain await of permissions.request here: the timeout lives at the
// call site, not inside the prompt — the promise stays pending after
// the timeout, so a late grant (inside the 2.4.36 grace window) still
// unblocks the run; only a grant after the gate already failed is too
// late. Never rejects: a prompt failure resolves false and the
// contains check below decides.
async function promptForHostPermissions(allOrigins) {
  let promptGranted = false;
  try {
    promptGranted = await chrome.permissions.request({ origins: [...allOrigins] });
  } catch { /* prompt failure is covered by the contains check below */ }
  return promptGranted;
}
// records failures for the popup grant.
// Hidden host later (James, 2026-12-30): browser forbids an automatic
// grant without a user gesture, so never silent-fail — record it, pill
// naming every host, and open the popup with the highlighted grant row.
async function surfaceMissingHosts(tabId, missingHosts, opts = {}) {
  let hosts = mergeSchemeHostEntries(missingHosts || []); // scheme entries survive (round9 B2)
  if (!hosts.length) return [];
  let ownerHost = hostOf(opts.pageUrl || opts.manualPageUrl || '') || '';
  if (!ownerHost && tabId != null) {
    const t = await chrome.tabs.get(tabId).catch(() => null);
    ownerHost = hostOf((t && t.url) || '') || '';
  }
  // Cross-host private hosts can never be fetched (same-host
  // rule): never record, pill or popup-ask for one.
  hosts = hosts.filter(h => !(typeof isCrossHostPrivateHost === 'function'
    ? isCrossHostPrivateHost(h, ownerHost)
    : (typeof isPrivateHost === 'function' && isPrivateHost(h) && !(typeof isSameHost === 'function' && isSameHost(h, ownerHost)))));
  if (!hosts.length) return [];
  // Run-scoped cumulative dedupe: the fallback-tab redirect host
  // re-surfaced pill + popup on EVERY picture. Within one run a
  // host surfaces once; a NEW host re-surfaces the cumulative
  // list (one ask covers all). The set lives on the run entry,
  // so it dies with the run; no runId = single surface as before.
  const runEntry = (opts.runId && typeof runs !== 'undefined') ? runs.get(opts.runId) : null;
  let cumulative = hosts;
  let fresh = hosts;
  if (runEntry) {
    if (!Array.isArray(runEntry.surfacedMissingHosts)) runEntry.surfacedMissingHosts = [];
    fresh = hosts.filter(h => !runEntry.surfacedMissingHosts.includes(h));
    runEntry.surfacedMissingHosts = mergeSchemeHostEntries([...runEntry.surfacedMissingHosts, ...hosts]);
    cumulative = [...runEntry.surfacedMissingHosts];
  }
  await recordMissingHosts(ownerHost, cumulative);
  if (!fresh.length) return cumulative; // already surfaced this run
  const label = cumulative.map(h => displayHost(h, ownerHost)).join(', ');
  diagPush('Host permission missing for ' + cumulative.join(', ') + ' — popup grant row highlighted; tap Grant access once for all of them.');
  if (opts.drivePre || opts.recordOnly) return cumulative; // background pre / cache-only tail: recorded for popup; switch/auto surfaces it
  try {
    await withTimeout(chrome.tabs.sendMessage(tabId, {
      type: MSG.PILL_NOTICE,
      text: `Pictures on ${label} need permission — tap Grant access in the popup (highlighted), then run translate again.`,
      sticky: true,
    }), MSG_TIMEOUT_MS, 'pill notice');
  } catch { /* pill best-effort; popup below is the ask */ }
  try {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    const open = (chrome.action && chrome.action.openPopup) || (chrome.browserAction && chrome.browserAction.openPopup);
    if (open) await open.call(chrome.action || chrome.browserAction, tab && tab.windowId != null ? { windowId: tab.windowId } : undefined);
  } catch { diagPush('Could not open the popup automatically — open it and tap the highlighted Grant access.'); }
  return cumulative;
}
async function checkImageHostPermissions(images, pageUrl) {
  // Round8 B2 scheme-aware: entries are host+scheme (a wrong-scheme
  // grant does not cover this picture). A scheme-less entry
  // ('//host/' — recorded/tail host, scheme unknown) keeps the
  // legacy any-scheme check.
  const entries = [];
  const seen = new Set();
  for (const im of images || []) {
    try {
      const src = im && im.src;
      if (!src || !/^(https?:)?\/\//i.test(src)) continue;
      const u = new URL(src.startsWith('//') ? 'https:' + src : src);
      const h = u.hostname.toLowerCase();
      const scheme = src.startsWith('//') ? '' : u.protocol.replace(':', '');
      const key = scheme + '|' + h;
      if (h && !seen.has(key)) { seen.add(key); entries.push({ h, scheme }); }
    } catch { /* unparsable src — skip it, the run fails open on it */ }
  }
  const missing = [];
  const sourceHost = hostOf(pageUrl) || '';
  for (const { h, scheme } of entries) {
    // Cross-host private picture: blocked by the same-host rule
    // whatever grant the user gives, so do not prompt for one
    // (the manifest localhost grant would pass contains() anyway).
    // Same-host private/split-DNS pictures go through the normal
    // grant check below.
    if (isPrivateHost(h) && !isSameHost(h, sourceHost)) continue;
    let has = false;
    try {
      for (const p of originAccessPatterns(h, scheme)) {
        if (await chrome.permissions.contains({ origins: [p] }).catch(() => false)) { has = true; break; }
      }
    } catch { has = true; /* check errored — fail open, do not block the run */ }
    // Round9 B2: return the scheme WITH the host. Bare hosts
    // recorded/surfaced downstream read as any-scheme, so a
    // wrong-scheme grant hid the popup grant row.
    if (!has) { const entry = scheme ? scheme + '://' + h : h; if (!missing.includes(entry)) missing.push(entry); }
  }
  return missing;
}

// sourceUrl is the run/job's immutable start page: the same-host
// trust is derived from it, never from the live tab — a tab that
// navigated to a private page mid-run must not lend that host's
// trust to a picture from the page the run started on. No
// sourceUrl = no same-host trust (fail closed).
async function fallbackCaptureViaTab(origTabId, imageUrl, quiet, sourceUrl = '', runId = null) {
  // 2.4.5 fix 1: time the whole background-tab read (open tab, load the
  // picture, read its pixels, close the tab) and carry it on the returned
  // pixels as captureMs. The pipeline's capture timer starts after this
  // returns, so without it a fallback-tab picture showed capture ~0ms
  // even though the read took seconds. The retry's 1s wait is included —
  // it is part of getting the pixels.
  const fbT0 = performance.now();
  // 2.4.35 (Tier 1 #5): the fallback tab must never carry an incognito
  // picture into a normal tab — the image URL can be signed or
  // identifying, and a normal tab would keep it in history. Match the
  // source tab: an incognito source gets an incognito fallback tab.
  // 2.4.36: fail closed when the source tab cannot be inspected. The
  // old code proceeded as non-incognito on a tabs.get failure, on the
  // theory that tabs.get only fails when the tab is gone and the run
  // fails downstream anyway — but the fallback tab opens BEFORE that
  // downstream failure, and tabs.get can fail transiently on a live
  // incognito tab, so a signed or identifying image URL could have
  // landed in a normal tab's history. Treating an uninspectable source
  // as incognito is not a safe alternative either: an incognito tab has
  // no session cookies, so a normal-tab picture behind a signed URL
  // would fail to load there. Refuse instead: the throw below fails
  // the capture with a logged error at every caller (pre-translate
  // skips with a diag line, the auto 403 fallback logs the reason and
  // records the image failed, the manual send keeps its 403 pill) —
  // never a hang, never a silent skip.
  let sourceIncognito = false;
  try {
    const srcTab = await chrome.tabs.get(origTabId);
    sourceIncognito = !!srcTab.incognito;
  } catch (e) {
    diagPush('Background tab read refused: could not inspect the source tab (tabs.get failed) — refusing to open the image in a normal tab in case the source is incognito: ' + String((e && e.message) || e).slice(0, 120));
    throw new Error('could not inspect the source tab — refusing the background-tab read in case the source is incognito');
  }
  // A cross-host private/localhost picture never opens in a tab
  // either (the worker-fetch guard's tab twin). Redirects into a
  // cross-host private host are blocked before the request by
  // the DNR rules openGuardedTab installs (exact source host
  // allowed); the load checks below only classify the failure.
  const sourceHost = hostOf(sourceUrl) || '';
  if (isPrivateHost(hostOf(imageUrl) || '') && !isSameHost(hostOf(imageUrl), sourceHost)) {
    diagPush('Background tab read refused: cross-host private/localhost picture: ' + imageUrl.slice(0, 80));
    throw privateHostBlockedError('background tab read');
  }
  const notice = (text, sticky) =>
    chrome.tabs.sendMessage(origTabId, { type: MSG.PILL_NOTICE, text, sticky }).catch(() => {});
  // Quiet mode (pre-translate): the job runs in the background, so no pill
  // notice on the user's current page — the failure is in the diag log.
  if (!quiet) await notice('Direct download blocked — reading the image in a background tab…', true);
  // Parse the image URL once for the failure log (host + path).
  let imgHost = '', imgPath = '';
  try { const u = new URL(imageUrl); imgHost = u.host; imgPath = u.pathname; } catch {}
  // Log a failed attempt with everything related: the picture's host/path,
  // the tab's real host/path (redirect target or error page), and the error.
  // "Missing host permission" alone says nothing — the tab URL names
  // where the tab actually was when the script could not run.
  const logFailure = (attemptNo, e) => {
    const tabUrl = (e && e.tabUrl) || '';
    let tabHost = '', tabPath = '';
    if (tabUrl) {
      try {
        const u = new URL(tabUrl);
        if (u.host) { tabHost = u.host; tabPath = u.pathname; }
        else tabHost = tabUrl.slice(0, 120); // e.g. about:neterror — no host, keep the whole URL
      } catch { tabHost = tabUrl; }
    } else tabHost = '(unknown)';
    diagPush(`Background tab read failed (attempt ${attemptNo}): image ${imgHost}${imgPath}, tab ${tabHost}${tabPath} — ${String((e && e.message) || e).slice(0, 120)}`);
  };
  const isMissingHost = (e) => /Missing host permission for the tab/i.test(String((e && e.message) || e));
  // Hidden redirect host: the tab landed on a host the grant does
  // not cover, so injection failed there. Record and surface the
  // REAL tab host (e.tabUrl), not the requested image host — the
  // old record named the already-granted image host, so the popup
  // grant row never highlighted the host that was actually
  // missing. Quiet (pre-translate) records only; foreground also
  // pills + opens the popup with the highlighted grant row.
  const surfaceMissingTabHost = async (e) => {
    const realHost = hostOf((e && e.tabUrl) || '') || hostOf(imageUrl) || '';
    if (!realHost) return;
    // Cross-host private redirect: no grant can fix the same-host
    // block, so never ask for one.
    if (isPrivateHost(realHost) && !isSameHost(realHost, sourceHost)) return;
    // Scheme rides the entry (round9 B2): the tab URL is where
    // injection actually failed.
    let realScheme = '';
    try { realScheme = new URL((e && e.tabUrl) || imageUrl).protocol.replace(':', ''); } catch {}
    const realEntry = (realScheme === 'http' || realScheme === 'https') ? realScheme + '://' + realHost : realHost;
    e.grantHost = realEntry;
    // Cumulative per run: repeat pictures on the same redirect
    // host do not re-pill/re-popup; the terminal error names
    // every host surfaced this run in one ask.
    const cumulative = await surfaceMissingHosts(origTabId, [realEntry],
      { pageUrl: sourceUrl, drivePre: quiet, runId });
    e.grantHosts = (Array.isArray(cumulative) && cumulative.length) ? cumulative : [realEntry];
  };
  // Label for an error-page tab URL: host+path when there is one (a
  // server error page), else the whole URL (about:neterror has no host).
  const errorPageLabel = (u) => {
    try { const p = new URL(u); if (p.host) return p.host + p.pathname; } catch {}
    return String(u).slice(0, 120);
  };
  // One attempt: open the image in a background tab, wait for the picture
  // to load, inject the content script and read the pixels.
  const attempt = async () => {
    let newTabId = null;
    let ruleIds = [];
    try {
      // Guarded open: blank tab first, private-host DNR session rules
      // scoped to it installed, THEN navigate. The old direct open
      // requested every redirect hop — including a private one —
      // before any URL check could close the tab. Incognito is
      // verified on the blank tab inside openGuardedTab, before the
      // picture URL is requested anywhere.
      let waiter = null;
      try {
        ({ tabId: newTabId, ruleIds } = await openGuardedTab(imageUrl, {
          incognito: sourceIncognito, sourceHost,
          beforeNavigate: (id) => { waiter = tabLoadWaiter(id, { sourceHost }); },
        }));
      } catch (e) {
        if (waiter) waiter.cancel();
        throw e;
      }
      // Wait for the image document to finish loading (its <img> is
      // the page). tabLoadWaiter only counts a 'complete' after a
      // 'loading' was seen — the blank guard tab is complete before
      // navigation, and resolving on that ran the script before the
      // picture arrived. A private final URL means the DNR block
      // stopped the hop (request never sent); an error page rejects
      // with its real address. 20s cap: CAPTURE_TAB_TIMEOUT_MS.
      await waiter.promise;
      // The tab is 'complete' — read its real URL now. If the server
      // refused the picture the tab is on an error page (about:neterror),
      // not the picture, and no script can run there. A redirect to
      // another http(s) address is fine — the reader matches the single
      // picture on the page — so only a non-http(s) tab URL fails here.
      let tabUrl = '';
      try { const t = await chrome.tabs.get(newTabId); tabUrl = (t && t.url) || ''; } catch {}
      if (tabUrl && isPrivateHost(hostOf(tabUrl) || '') && !isSameHost(hostOf(tabUrl), sourceHost)) {
        throw privateHostBlockedError('background tab read');
      }
      if (tabUrl && !/^https?:\/\//i.test(tabUrl)) {
        const e = new Error('the image tab loaded an error page at ' + errorPageLabel(tabUrl));
        e.tabUrl = tabUrl;
        throw e;
      }
      // Log the final tab URL against the requested URL: a redirect to a
      // different host is diagnosable from the log even when the read
      // itself succeeds (a redirect to an error page fails below, and
      // logFailure names both URLs there too).
      if (tabUrl && tabUrl !== imageUrl) diagPush(`Background tab opened a different page than requested (final tab URL ${tabUrl.slice(0, 120)} vs requested ${imageUrl.slice(0, 120)}).`);
      await withTimeout(chrome.scripting.executeScript({ target: { tabId: newTabId }, files: CONTENT_SCRIPT_FILES }), MSG_TIMEOUT_MS, 'content script injection');
      const p = await withTimeout(chrome.tabs.sendMessage(newTabId, { type: 'ct/get-image-pixels', srcUrl: imageUrl }, { frameId: 0 }), DATA_TIMEOUT_MS, 'get-image-pixels');
      if (!p || !p.ok || typeof p.dataUrl !== 'string') {
        throw new Error(((p && p.error) || 'could not read the image') + (tabUrl ? ` (tab showed ${tabUrl.slice(0, 120)})` : ''));
      }
      return await dataUrlToRGBA(p.dataUrl);
    } catch (e) {
      // Attach the tab's real URL (if we can still read it) so the
      // failure log shows where the tab actually was.
      if (e && !e.tabUrl && newTabId != null) {
        try { const t = await chrome.tabs.get(newTabId); if (t && t.url) e.tabUrl = t.url; } catch {}
      }
      throw e;
    } finally {
      await closeGuardedTab(newTabId, ruleIds);
    }
  };
  try {
    const out = await attempt();
    out.captureMs = Math.round(performance.now() - fbT0);
    return out;
  } catch (e1) {
    logFailure(1, e1);
    if (isMissingHost(e1)) await surfaceMissingTabHost(e1);
    // 2.4.22 (SW-B-9): a missing-host failure is deterministic — a fresh
    // tab fails identically, so skip the retry (and its wasted tab + 1s).
    if (isMissingHost(e1)) throw e1;
    if (e1 && e1.privateBlocked) throw e1;
    // No guarded tab without the allow-all grant (DNR-with-host-access
    // rules cannot cover every private target): fail soft with the
    // clean unverifiable-redirect error, no retry (a fresh tab hits
    // the same gate), no scroll/screenshot hijack, nothing counted
    // or cached — capture failed before any quota/cache write.
    if (e1 && e1.guardUnavailable) throw e1;
    // ... and a run cancelled while the first attempt failed must not
    // retry either. No runId rides along here, so derive it: on the
    // quiet pre-translate path the caller is the singleton job; on the
    // foreground paths the caller is the (single) live run for this tab
    // — if every run for the tab is cancelled, the caller was cancelled.
    // (On the manual-send path no run is live, so nothing is cancelled
    // and the retry proceeds as before.)
    if (quiet) {
      if (pretranslateJob && isCancelled(pretranslateJob.runId)) checkCancelled(pretranslateJob.runId);
    } else {
      let _live = false, _cancelled = false;
      for (const [, _r] of runs) {
        if (_r.tabId !== origTabId) continue;
        if (_r.cancelled) _cancelled = true; else _live = true;
      }
      if (_cancelled && !_live) throw Object.assign(new Error('cancelled'), { cancelled: true });
    }
    // Retry once in a fresh tab: a tab that was not ready (or a transient
    // server refusal) can succeed on a second open. Wait a moment first
    // so a transient CDN hiccup can clear before the retry.
    // 1s is an unmeasured guess — no data in the code on how long a
    // transient CDN refusal lasts. The wait itself is justified (a retry
    // in the same instant would hit the same refusal); only the duration
    // is unproven.
    await new Promise(r => setTimeout(r, 1000));
    try {
      const out = await attempt();
      out.captureMs = Math.round(performance.now() - fbT0);
      return out;
    } catch (e2) {
      logFailure(2, e2);
      if (isMissingHost(e2)) await surfaceMissingTabHost(e2);
      throw e2;
    }
  }
}
if (chrome.contextMenus && chrome.contextMenus.onClicked) {
  chrome.contextMenus.onClicked.addListener((info, tab) => {
    // 2.4.48: log every delivered click and every bail. Vivaldi Android
    // never delivers this tap at all (known since 2.4.3 — that is why
    // the long-press pill exists), and the 2.4.47 log proved it again:
    // zero menu lines while James tapped the item. If a browser ever
    // does deliver the click and it dies here, the log must name the
    // guard that ate it instead of leaving another silent screen.
    diagPush('Menu send: click received (item ' + String(info && info.menuItemId) + ', srcUrl ' + (info && info.srcUrl ? 'yes' : 'no') + ', tab ' + (tab && tab.id != null ? tab.id : 'none') + ')');
    if (!info || info.menuItemId !== CTX_MENU_ID) { diagPush('Menu send: ignored — not our menu item'); return; }
    if (!tab || tab.id == null || !info.srcUrl) { diagPush('Menu send: ignored — no tab or no image URL in the click'); return; }
    // Prefer the long-press real URL when it is recent AND it is the
    // same image the menu was opened on: the browser's info.srcUrl is
    // the placeholder on lazy-loaded pages, so sending that would
    // translate nothing — but a long-press of picture A followed by a
    // right-click on picture B within 60s used to translate A. The
    // page settles identity: find-image-by-src on info.srcUrl matches
    // the placeholder (currentSrc) or the real URL and reports the
    // element's uid + real src; the long-press override applies only
    // when that is the pressed element/picture. Otherwise the menu's
    // own target wins. Unverifiable (no content script answer) also
    // uses the menu target — a placeholder failure is recoverable, a
    // wrong-picture render is not.
    // 2.4.46: take the long-press uid too — it names the exact picture
    // pressed, so the render lands on the picture on screen instead of
    // the first element sharing the URL (see ct/longpress-src).
    return (async () => {
      let srcUrl = info.srcUrl;
      let lpUid;
      let lp = null;
      try { lp = lastLongPressSrc.get(tab.id) || null; } catch {}
      if (lp && lp.srcUrl && Date.now() - lp.at < 60000) {
        if (lp.srcUrl === info.srcUrl || (typeof drivePicId === 'function' && drivePicId(lp.srcUrl) && drivePicId(lp.srcUrl) === drivePicId(info.srcUrl))) {
          srcUrl = info.srcUrl; // browser URL is full-size; long-press copy can be Drive thumbnail
          lpUid = lp.uid;
        } else {
          let found = null;
          try {
            // Drive preview tap: the picture may exist only in the
            // viewer frame (grid thumbnail virtualized out), so
            // frame 0 alone could not verify it. Ask the tap frame
            // and the live viewer, then an identity-only broadcast.
            const driveTap = /google(usercontent)?\.com/i.test(info.srcUrl || '') ||
              /drive\.google\.com/i.test(tab.url || '');
            const vf = (driveTap && typeof driveViewerFrameFor === 'function')
              ? driveViewerFrameFor(tab.id, info.srcUrl) : null;
            const frames = [];
            for (const f of [info.frameId, vf, 0]) {
              if (f != null && !frames.includes(f)) frames.push(f);
            }
            for (const f of frames) {
              found = (await withTimeout(chrome.tabs.sendMessage(tab.id,
                { type: 'ct/find-image-by-src', srcUrl: info.srcUrl, targetedFrame: true, ...(f !== 0 && f === vf ? { viewerOnly: true } : {}) },
                { frameId: f }), MSG_TIMEOUT_MS, 'find-image-by-src').catch(() => null))?.image || null;
              if (found) break;
            }
            if (!found && driveTap) {
              found = (await withTimeout(chrome.tabs.sendMessage(tab.id,
                { type: 'ct/find-image-by-src', srcUrl: info.srcUrl, identityOnly: true }),
                MSG_TIMEOUT_MS, 'find-image-by-src').catch(() => null))?.image || null;
            }
          } catch { found = null; }
          if (found && ((lp.uid && found.uid === lp.uid) || found.src === lp.srcUrl)) {
            // Same picture: menu URL placeholder, or Drive full-size
            // vs long-press thumbnail. Keep fuller menu URL for Drive.
            srcUrl = (typeof drivePicId === 'function' && drivePicId(lp.srcUrl) && drivePicId(lp.srcUrl) === drivePicId(info.srcUrl)) ? info.srcUrl : lp.srcUrl;
            lpUid = found.uid || lp.uid;
          } else if (found && found.src) {
            diagPush('Menu send: fresh long-press was a different picture — using the menu picture, not the long-pressed one');
            srcUrl = found.src;
            lpUid = found.uid || undefined;
          } else {
            diagPush('Menu send: could not verify the long-pressed picture is the menu picture — using the menu URL');
          }
        }
      }
      // 2.4.47: name the fallback in the log. No fresh long-press (never
      // pressed, or pressed over 60s ago) means the menu send has no uid
      // and matches by URL — a pasted log must show that, not leave it
      // to be guessed from a screen that never changed.
      if (!lpUid) diagPush('Menu send: no fresh long-press on this tab, matching by URL (no uid)');
      // 2.4.31: pass the tab URL the menu event already carries —
      // handleTranslateImage must not depend on tabs.get for it.
      return handleTranslateImage(tab.id, srcUrl, lpUid, tab.url, (info && info.frameId != null) ? info.frameId : undefined);
    })();
  });
}
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.settings) {
    refreshContextMenu().catch(() => {});
    try { syncAutoStartRegistrations(); } catch {}
    try { syncAutoWatchAlarm(); } catch {}
    // 2.4.30 (A-D6): the Distil test model downloads lazily the first
    // time the test is enabled — it is not part of install/run
    // downloads, so enabling it must start the fetch.
    try {
      const nv = changes.settings.newValue || {};
      const ov = changes.settings.oldValue || {};
      if (nv.ocrDistilTest && !ov.ocrDistilTest) {
        downloadAllMissingModels('distil-enabled').catch(() => {});
      }
      // Any source change starts download-all for the NEW gate
      // (round-3 HIGH C): ko -> ja/en/zh makes Baberu required
      // again, and under Korean it may never have downloaded (or
      // was deleted) with the watchdog alarm cleared — without
      // this, popup Translate stayed disabled with nothing
      // downloading. Manual Korean/Auto select (re)downloads Hayai
      // and clears a previous delete opt-out; ja/en/zh select
      // ('source-selected') must not clear that opt-out.
      const sourceDl = sourceSelectDownloadSource(ov.sourceLang, nv.sourceLang);
      if (sourceDl) downloadAllMissingModels(sourceDl).catch(() => {});
      // Backend/language fix clears the pre-translate soft-failure
      // backoff so the next trigger retries the next page at once.
      if (nv.extensionEnabled === false && ov.extensionEnabled !== false) { cancelRunsWhere(() => true).then((n) => { if (n) diagPush('Extension off — cancelled ' + n + ' running job(s).'); }).catch(() => {}); }
      maybeClearPretranslateBackoff(nv, ov);
      // Host removal / Allow-all OFF stops work already queued or
      // running for the removed site, not just new starts: cancel
      // the pre job and pending switch claims whose source/claim
      // host is no longer allowed, and live AUTO runs (never
      // manual) on a page whose host is no longer allowed.
      const allowChanged = !!nv.allowAllSites !== !!ov.allowAllSites ||
        JSON.stringify(nv.siteWhitelist || []) !== JSON.stringify(ov.siteWhitelist || []);
      if (allowChanged) {
        const hostOk = (u) => siteAllowedForUrl(nv, u);
        try {
          const job = pretranslateJob;
          if (job && !hostOk(job.sourceUrl || (job.drive ? 'https://drive.google.com/' : job.url))) {
            diagPush('Site no longer allowed — cancelling pre-translate.');
            cancelPretranslate();
          }
        } catch {}
        try {
          for (const [tid, pend] of [...driveSwitchPending]) {
            if (!hostOk(pend.claimUrl)) {
              driveSwitchPending.delete(tid);
              const t = drivePendingTimers.get(tid);
              if (t) { clearTimeout(t); drivePendingTimers.delete(tid); }
            }
          }
          for (const [tid, pend] of [...generalSwitchPending]) {
            if (!hostOk(pend.claimUrl)) {
              generalSwitchPending.delete(tid);
              const t = generalPendingTimers.get(tid);
              if (t) { clearTimeout(t); generalPendingTimers.delete(tid); }
            }
          }
        } catch {}
        cancelRunsWhere(r => !!r.auto && !r.drivePre && r.tabId != null && r.pageUrl && !hostOk(r.pageUrl))
          .then((n) => { if (n) diagPush('Site no longer allowed — cancelled ' + n + ' auto run' + (n === 1 ? '' : 's') + '.'); })
          .catch(() => {});
      }
      if (nv.autoTranslateOnLoad === false && ov.autoTranslateOnLoad !== false) { try { driveSwitchPending.clear(); } catch {} try { autoStartPending.clear(); } catch {} cancelRunsWhere(r => !!r.auto && !r.drivePre).catch(() => {}); }
      if ((nv.extensionEnabled === false && ov.extensionEnabled !== false) || (nv.pretranslateNextPage === false && ov.pretranslateNextPage !== false)) {
        try { cancelPretranslate(); } catch {}
        try { pretranslateDiscoveryPending = null; } catch {}
        try { driveSwitchPending.clear(); } catch {}
      }
    } catch {}
  }
});
refreshContextMenu().catch(() => {});

globalThis.__ctMlDiagLine = (line) => { try { diagPush(String(line).slice(0, 240)); } catch {} };
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // Round12 B3: grant-store ops are answered by the site-access
  // owner listener; this handler's unknown-message reply must
  // not race it.
  if (msg && msg.type === 'ct/grant-store') return false;
  if (msg && msg.type === 'ct/ml-diag-line') { diagPush(String(msg.line || '').slice(0, 240)); return false; }
  // Learned next-page link text: remember the last link click per tab
  // (one-way, no reply). The click must match a navigation that follows
  // within 2s to teach anything — see observeNextPageChange.
  if (msg && msg.type === MSG.LINK_CLICKED) {
    try {
      const tabId = sender && sender.tab && sender.tab.id;
      if (tabId !== undefined && tabId !== null && msg.href) {
        lastLinkClick.set(tabId, { text: String(msg.text || ''), href: String(msg.href), hasImage: !!msg.hasImage, at: Date.now() });
      }
    } catch {}
    return false;
  }
  if (msg && msg.type === 'ct/drive-viewer-here') {
    // Viewer iframe re-registering after a worker restart (frame
    // map died with the old worker): sender.frameId is the proof.
    try {
      const tab = sender && sender.tab;
      if (tab && tab.id != null && sender.frameId != null) {
        const prev = driveViewerFrames.get(tab.id);
        const prevPicId = (prev && typeof prev === 'object' && prev.frameId === sender.frameId) ? (prev.picId || '') : '';
        driveViewerFrames.set(tab.id, { frameId: sender.frameId, picId: msg.picId ? String(msg.picId) : (prevPicId || '') });
        if (msg.picId) lastDriveFileId.set(tab.id, String(msg.picId));
      }
    } catch {}
    return false;
  }
  // 2.3.15: Vivaldi auto-translate trigger. The registered content
  // script sends this on page load; the background runs the same auto
  // gates as tabs.onActivated. sender.tab carries the tab (id,
  // url, active).
  // 2.4.26: the reply ACKS the outcome — not just receipt, and not the
  // run. The content script used to send this once, fire-and-forget;
  // after the worker has been idle (~50s) it is asleep, and that one
  // send can be lost (worker does not wake in time / message dropped).
  // The content script now retries until it gets this ack (bounded),
  // so a lost send is no longer fatal. 2.4.30 (D3): the ack carries the
  // decision — {ok:true} when a run started, {ok:false, skipped:true,
  // reason} when maybeAutoStart skipped — so the content script does
  // not burn its retry loop on a skip and does not treat a skipped
  // trigger as a fired one. The decision resolves at the gates (fast);
  // the run itself continues in the background and is NOT awaited here.
  // Return true to keep the channel open for the ack.
  if (msg && msg.type === 'ct/drive-viewer-here') {
    // Round16 A (branch parity): viewer iframe registering
    // after broadcast discovery / worker restart —
    // sender.frameId is the proof.
    try {
      const tab = sender && sender.tab;
      if (tab && tab.id != null && sender.frameId != null) {
        const prev = driveViewerFrames.get(tab.id);
        const prevPicId = (prev && typeof prev === 'object' &&
          prev.frameId === sender.frameId) ? (prev.picId || '') : '';
        driveViewerFrames.set(tab.id, { frameId: sender.frameId,
          picId: msg.picId ? String(msg.picId) : prevPicId, at: Date.now() });
        if (msg.picId) lastDriveFileId.set(tab.id, String(msg.picId));
      }
    } catch {}
    return false;
  }
  if (msg && msg.type === MSG.AUTO_START) {
    try {
      const tab = sender && sender.tab;
      if (tab && tab.id !== undefined && tab.id !== null) {
        // 2.4.35 (T1-16): keep lastTabUrl on the current page so no
        // later fallback can hand out the previous page.
        // 2.4.46: the message carries the content script's live
        // location.href — sender.tab.url can still hold the previous
        // page's URL right after a navigation on Vivaldi (tab-activated
        // saw /32/ while the page was the gallery overview). The live
        // URL is the truth for the gates, the dedupe key and the log;
        // sender.tab.url is only the fallback for older content scripts.
        const liveUrl = (msg && typeof msg.url === 'string' && msg.url) || tab.url;
        const liveTab = liveUrl === tab.url ? tab : { ...tab, url: liveUrl };
        noteLiveTabUrl(tab.id, liveUrl);
        // 2.4.27: the reason names the trigger event
        // (load-visible / url-change), so the log shows which event
        // fired on Vivaldi. Absent for older content scripts.
        const reason = (msg && typeof msg.reason === 'string' && msg.reason) || '';
        if (reason === 'drive-viewer' && sender.frameId != null) {
          const claimPicId = (typeof drivePicId === 'function' && typeof drivePicFromClaimUrl === 'function')
            ? drivePicId(drivePicFromClaimUrl(liveUrl || '')) : '';
          driveViewerFrames.set(tab.id, { frameId: sender.frameId, picId: claimPicId || '', at: Date.now() });
          if (claimPicId) lastDriveFileId.set(tab.id, claimPicId); else lastDriveFileId.delete(tab.id);
        } else if (!/drive\.google\.com/.test(liveUrl || '')) { driveViewerFrames.delete(tab.id); lastDriveFileId.delete(tab.id); }
        // 2.4.28: log the receipt, so the log proves whether the message
        // arrived (Case A: lost message) or never sent (Case B: no event
        // fired). The storage marker (ct-last-autostart-trigger) shows
        // the content-script side; this shows the worker side.
        try { diagPush('Auto-start message received (' + (reason || 'content') + '): ' + (liveUrl || '').slice(0, 120)); } catch {}
        maybeAutoStart(tab.id, liveTab, reason ? 'content:' + reason : 'content', false).then((d) => {
          if (d && d.started) { try { sendResponse({ ok: true, cacheOnly: !!d.cacheOnly }); } catch {} }
          else { try { sendResponse({ ok: false, skipped: true, reason: (d && d.skipped) || 'unknown' }); } catch {} }
        }).catch(() => { try { sendResponse({ ok: false }); } catch {} });
      } else {
        try { sendResponse({ ok: false }); } catch {}
      }
    } catch {}
    return true;
  }
  // 2.4.3: long-press translate icon (content -> SW one-way). The
  // content script shows a floating icon when the user long-presses an
  // image (the browser's context menu is broken on Vivaldi Android and
  // unsupported on Firefox Android, so the menu item cannot do this).
  // Tap the icon to translate just that image — same pipeline as the
  // context-menu send (handleTranslateImage), same gates.
  if (msg && msg.type === MSG.TRANSLATE_IMAGE) {
    try {
      const tab = sender && sender.tab;
      if (tab && tab.id !== undefined && tab.id !== null && msg.srcUrl) {
        // Reply {ok:true} at once: the tap landed. The old handler
        // returned the run promise and never replied, so the port
        // closed with lastError and the content script misread a
        // successful tap as "never reached the background" — it
        // re-showed the pill, and a second tap cancelled the run the
        // first tap started. The run reports through the status pill.
        // 2.4.30 (A1): the pill also sends the image uid — element
        // identity survives a src change, so the lookup tries it first.
        // 2.4.31: pass the tab URL the message already carries
        // (sender.tab) — handleTranslateImage must not depend on
        // tabs.get for it.
        handleTranslateImage(tab.id, msg.srcUrl, msg.uid, tab.url, sender.frameId).catch(() => {});
        try { sendResponse({ ok: true }); } catch {}
        return false;
      }
      try { sendResponse({ ok: false }); } catch {}
    } catch {
      try { sendResponse({ ok: false }); } catch {}
    }
    return false;
  }
  // Long-press real URL (content -> SW one-way, no reply). The content
  // script reports the real (data-src) URL on every long-press, so the
  // context-menu send can use it instead of the browser's placeholder
  // srcUrl. Stored per tab with a timestamp; the menu handler only
  // trusts it when it is recent.
  // 2.4.46: the long-press uid rides along too — it names the exact
  // picture pressed, so the menu render lands on the picture on screen
  // instead of the first element sharing the URL.
  if (msg && msg.type === MSG.LONGPRESS_SRC) {
    try {
      const tab = sender && sender.tab;
      if (tab && tab.id !== undefined && tab.id !== null && msg.srcUrl) {
        lastLongPressSrc.set(tab.id, { srcUrl: String(msg.srcUrl), uid: (typeof msg.uid === 'string' && msg.uid) || undefined, at: Date.now() });
      }
    } catch {}
    return false;
  }
  // Debug panel Hide button (content -> SW, one-way). Same as turning
  // the debug switch off in Settings: sets debugMode=false in storage,
  // so the Settings Debug section hides too (options.js re-applies on
  // storage change) and emitDebug stops sending panel messages. The
  // panel is already hidden on the content side; this only persists it.
  if (msg && msg.type === MSG.SET_DEBUG_MODE) {
    // Best-effort persist (the panel is already hidden on the content
    // side): updateSettingsField now rejects on failure (2.4.35 Tier 1),
    // and a bare call here would leave an unhandled rejection — the
    // surrounding try/catch only catches synchronous throws. Log it.
    if (!msg.on) { preDebugSaved = null; persistPreDebugSaved(); }
    try { updateSettingsField('debugMode', !!msg.on).catch(e => console.warn('[ct] debug-mode persist failed:', e)); } catch {}
    return false;
  }
  // 2.3.15: re-register the content script after a grant change
  // (popup/Settings ask for this right after allowing a site).
  // Also inject it into the active tab right away, so the right-click
  // unlock works without a refresh — registerContentScripts only
  // covers future page loads, so the already-open page would otherwise
  // need a reload. The content script's double-injection guard makes
  // this a no-op if it's already there. Best-effort: a missing host
  // permission or a chrome:// tab just throws, caught below.
  if (msg && msg.type === MSG.SYNC_AUTO_START) {
    (async () => {
      try { await syncAutoStartRegistrations(); } catch {}
      try {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => [null]);
        if (!tab || tab.id === undefined || tab.id === null) return;
        const settings = await getSettings();
        const host = hostOf(tab.url || '');
        if (!host) return;
        if (!settings.allowAllSites && !isSiteAllowed(host, settings.siteWhitelist || [])) return;
        await withTimeout(chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, files: CONTENT_SCRIPT_FILES }), MSG_TIMEOUT_MS, 'content script injection');
      } catch {}
    })();
    return false;
  }
  // Inpaint progress from the Chrome offscreen document (one-way, no reply).
  // Routes into the run's progress bar, so the pill keeps moving during long
  // inpaints instead of looking stalled. Each message is also a worker event,
  // which resets the idle timer — healthy long inpaints keep the worker alive.
  if (msg && msg.type === MSG.ML_INPAINT_PROGRESS) {
    try {
      const r = runs.get(msg.runId);
      if (r && typeof r.onInpaintProgress === 'function') r.onInpaintProgress(msg.frac);
    } catch { /* progress must never break the pipeline */ }
    // GPU1-Chrome: the same progress re-arms the SW-side GPU watchdog
    // in ml-bridge.js (progress resets the 60s inactivity window).
    try { notifyChromeGpuProgress(msg.runId, msg.frac); } catch {}
    return false;
  }
  // Model-download progress from the ML host (one-way, no reply).
  // The offscreen doc broadcasts ct/model-progress {loaded, total} on
  // every read, plus {error} on failure and {done:true} on completion
  // (offscreen.js ML_DOWNLOAD). The SW never consumed these before — the
  // stall checks only saw 8 MB IndexedDB chunk flushes, so a healthy
  // download slower than ~45 KB/s looked stalled. The live byte counts
  // feed modelByteProgress (stall detection) and the error text feeds
  // modelDownloadErrors (restart/give-up policy). Options/popup have
  // their own listeners; this branch does not interfere with them.
  if (msg && msg.type === MSG.MODEL_PROGRESS && msg.fileId) {
    try {
      // 2.4.40 M3-F2: the branch is the third delivery site for the
      // same value into modelByteProgress (with feedModelDownload-
      // Progress and noteModelDownloadProgress) — a non-finite loaded
      // here would poison modelLiveLoaded via Math.max, so it is
      // rejected at the same bar as the hook path.
      if (Number.isFinite(msg.loaded) &&
          isLatestModelAttempt(msg.fileId, msg.attemptId)) {
        modelByteProgress.set(msg.fileId, { loaded: msg.loaded, at: Date.now() });
        // 2.4.38 M3: heartbeat — keep the persisted in-flight mark alive
        // while bytes advance (see noteModelDownloadProgress).
        noteModelDownloadProgress(msg.fileId, msg.loaded);
      }
      if (typeof msg.error === 'string' && msg.error) recordModelDownloadError(msg.fileId, msg.error, msg.attemptId);
      if (msg.stopped && isLatestModelAttempt(msg.fileId, msg.attemptId)) modelDownloadErrors.delete(msg.fileId);
      // 2.4.41 M3-F1/F2: as feedModelDownloadDone above — remember the
      // completion, and only clear the live maps when no attempt is in
      // flight, so a zombie done message cannot wipe the live attempt.
      if (msg.done && isLatestModelAttempt(msg.fileId, msg.attemptId)) {
        modelDownloadCompleted.add(msg.fileId);
        if (!modelDownloadInflight.has(msg.fileId)) {
          modelByteProgress.delete(msg.fileId);
          modelDownloadErrors.delete(msg.fileId);
        }
      }
    } catch { /* progress must never break the pipeline */ }
    return false;
  }
  if (msg && msg.type === MSG.ML_BENCH_RESULT) {
    // 2.1.20: persist every bench line to the trace (diagPush alone is
    // lost on a worker restart). Bench lines stay in benchTrace storage
    // only — they no longer go to the diagnostic log (James, 2026-11-26).
    try { if (typeof msg.line === 'string' && msg.line) benchTracePush(msg.line); } catch {}
    try { if (typeof msg.line === 'string' && msg.line) chrome.storage.local.set({ benchLastLog: { line: msg.line, at: new Date().toISOString() } }); } catch {}
    return false;
  }
  if (msg && msg.type === MSG.ML_BENCH_GET) {
    // 2.1.22: the doc asks the SW for the saved bench values, because
    // the doc's own storage reads fail like its writes. The SW's reads
    // work. Reply with both records (null when nothing is saved).
    (async () => {
      try {
        const saved = await chrome.storage.local.get(['measuredThreads', 'benchStatus']);
        sendResponse({ ok: true, measuredThreads: (saved && saved.measuredThreads) || null, benchStatus: (saved && saved.benchStatus) || null });
      } catch (e) {
        sendResponse({ ok: false, error: String((e && e.message) || e) });
      }
    })();
    return true;
  }
  if (msg && msg.type === MSG.ML_BENCH_SAVE) {
    // 2.1.19: the offscreen doc saves bench records through the SW
    // because the doc's own storage writes may be failing (the bench
    // never saves a status, yet the SW's trigger record is saved). The
    // SW writes the same key the doc would have written, so the bench's
    // result and the SW's reads see the same storage.
    // 2.1.20: log the save so the trace proves it arrived and was stored.
    try {
      if (msg.key === 'benchStatus' && msg.value && typeof msg.value === 'object') {
        benchTracePush('threads bench save received benchStatus=' + (msg.value.state || '?') + (msg.value.best != null ? ' best ' + msg.value.best : ''));
        Promise.resolve(chrome.storage.local.set({ benchStatus: msg.value })).then(() => {
          benchTracePush('threads bench save stored benchStatus=' + (msg.value.state || '?'));
        }).catch((e) => { benchTracePush('threads bench save FAILED benchStatus: ' + String((e && e.message) || e).slice(0, 80)); });
      } else if (msg.key === 'measuredThreads' && msg.value && typeof msg.value === 'object') {
        benchTracePush('threads bench save received measuredThreads=' + (msg.value.threads != null ? msg.value.threads : '?'));
        Promise.all([
          Promise.resolve(chrome.storage.local.set({ measuredThreads: msg.value })),
          Promise.resolve(chrome.storage.sync.set({ measuredThreads: msg.value })),
        ]).then(() => {
          benchTracePush('threads bench save stored measuredThreads=' + (msg.value.threads != null ? msg.value.threads : '?'));
        }).catch((e) => { benchTracePush('threads bench save FAILED measuredThreads: ' + String((e && e.message) || e).slice(0, 80)); });
      } else {
        benchTracePush('threads bench save received bad key=' + String(msg.key));
      }
    } catch (e) {
      try { benchTracePush('threads bench save error: ' + String((e && e.message) || e)); } catch {}
    }
    return false;
  }
  // Pill "Allow <host>" button (content script). permissions.request() must be
  // called synchronously in the message turn — the click's user gesture only
  // survives one sync hop across sendMessage, so nothing may be awaited first
  // (same constraint as the popup's grant button; see requestSiteAccessNow).
  if (msg && msg.type === MSG.GRANT_IMAGE_HOST && (msg.host || (Array.isArray(msg.hosts) && msg.hosts.length))) {
    // ONE ask for EVERY missing picture host (James, 2026-12-30):
    // same-base hosts wildcard, unrelated CDNs exact, never
    // <all_urls>. Recorded under the page site below, so removing
    // that site revokes it. Page host is read synchronously from
    // the sender — no await before permissions.request.
    const pageHost = sender.tab && sender.tab.url ? hostOf(sender.tab.url) : null;
    const grantHosts = [...new Set([...(Array.isArray(msg.hosts) ? msg.hosts : []), msg.host].filter(Boolean))];
    // Page host in the SAME ask: granting only the picture hosts
    // left the re-run gate to prompt a second time for the page
    // host. siteGrantOrigins is the popup Allow / run-gate set
    // (page + related + picture hosts, never <all_urls>).
    const grantOrigins = pageHost
      ? siteGrantOrigins(pageHost, grantHosts)
      : [...new Set(grantHosts.flatMap(h => pictureHostGrantOrigins(h, '')))];
    // Manual single-picture scope from the pill (validated: the
    // content script is not trusted to name an arbitrary run).
    const scopeSrc = (typeof msg.srcUrl === 'string' && /^https?:\/\//i.test(msg.srcUrl) && msg.srcUrl.length <= 8192) ? msg.srcUrl : '';
    const scopeUid = (typeof msg.uid === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(msg.uid)) ? msg.uid : '';
    const scopeFrameId = (Number.isInteger(msg.frameId) && msg.frameId >= 0) ? msg.frameId : undefined;
    if (!grantOrigins.length) { sendResponse({ ok: false, error: 'no valid host to grant' }); return false; }
    // Round18 B1: mark this prompt like every other
    // grant entry point — remove-while-prompt then
    // revokes the late Allow and starts no run.
    // Round19 B1: marker initiated synchronously and
    // the request fires in THIS message turn (awaiting
    // the marker write burned the pill click's gesture
    // on Firefox); the resolver queue-settles below.
    const markerAt = Date.now();
    const markerToken = pageHost
      ? writePendingSiteGrant(pageHost, grantOrigins, grantHosts, 'grant')
      : '';
    let requestP;
    try {
      requestP = chrome.permissions.request({ origins: grantOrigins });
    } catch (e) { requestP = Promise.reject(e); }
    (async () => {
      let granted = false;
      try {
        granted = await requestP;
      } catch (e) {
        if (markerToken) {
          await clearPendingSiteGrant(pageHost, markerToken).catch(() => {});
        }
        sendResponse({ ok: false, error: String((e && e.message) || e).slice(0, 120) });
        return;
      }
      if (markerToken) stopPendingSiteGrantHeartbeat(markerToken);
      if (markerToken) await awaitPendingSiteGrantWrite(markerToken);
      // Round18 B1: removed while the prompt was open.
      if (pageHost && await siteRemovedAfterIntent(pageHost, markerAt)
          .catch(() => false)) {
        if (granted) {
          await revokeGrantedAfterRemove(pageHost, grantOrigins,
            markerAt, markerToken, { justAnswered: true })
            .catch(() => {});
        }
        if (markerToken) {
          await clearPendingSiteGrant(pageHost, markerToken).catch(() => {});
        }
        sendResponse({ ok: false, error: 'site removed' });
        return;
      }
      if (granted && pageHost) {
        // UI-1 provenance, tombstone-guarded (round18 B1):
        // recorded before the rerun/response so a revoke
        // following this grant sees its owner.
        const recorded = await recordGrantOwners(grantOrigins,
          'site:' + pageHost, { host: pageHost, intentAt: markerAt })
          .catch(() => {});
        if (recorded === false) {
          await revokeGrantedAfterRemove(pageHost, grantOrigins,
            markerAt, markerToken, { justAnswered: true })
            .catch(() => {});
          if (markerToken) {
            await clearPendingSiteGrant(pageHost, markerToken).catch(() => {});
          }
          sendResponse({ ok: false, error: 'site removed' });
          return;
        }
        await clearMissingHostsForSite(pageHost, grantHosts).catch(() => {});
      }
      if (granted && sender.tab && sender.tab.id != null) {
        const tabId = sender.tab.id;
        // Master switch first: a grant re-run while off starts nothing
        // and must not cancel another tab's run on its way there.
        const settings = await getSettings().catch(() => null);
        // Round18 B1: remove landed during record/settings
        // — revoke and start no run.
        if (pageHost && await siteRemovedAfterIntent(pageHost, markerAt)
            .catch(() => false)) {
          await revokeGrantedAfterRemove(pageHost, grantOrigins,
            markerAt, markerToken, { justAnswered: true })
            .catch(() => {});
          if (markerToken) {
            await clearPendingSiteGrant(pageHost, markerToken).catch(() => {});
          }
          sendResponse({ ok: false, error: 'site removed' });
          return;
        }
        if (settings && settings.extensionEnabled === false) {
          diagPush('Grant re-run skipped — extension off.');
          // Not awaited: the reply below must not wait ~15s on a pill
          // injection into a dead content script.
          showExtensionOffPill(tabId).catch(() => {});
        } else {
          // Access granted — re-run the pipeline so the user doesn't
          // have to click Translate again. Same one-tab rule as every
          // other foreground run: cancel the other tab's run and this
          // tab's in-flight run first, or two foreground runs share
          // the ML worker and interleave on the same tab. Failures
          // surface through the normal pill.
          if (scopeSrc) {
            // Manual single picture: re-run THAT picture through
            // the manual-send path (site gate, one-tab cancels,
            // 403 background-tab fallback), never the whole page.
            handleTranslateImage(tabId, scopeSrc, scopeUid || undefined,
              (sender.tab && sender.tab.url) || '', scopeFrameId).catch(() => {});
          } else {
            const manualGen = ++manualStartGeneration;
            if (foregroundRunState(tabId).other) await cancelRunsForOtherTabs(tabId);
            await cancelRunsForTab(tabId);
            if (manualGen === manualStartGeneration) runManualPageWithContinuation(tabId, (sender.tab && sender.tab.url) || '', manualGen).catch(() => {});
          }
        }
      }
      if (markerToken) {
        await clearPendingSiteGrant(pageHost, markerToken).catch(() => {});
      }
      sendResponse({ ok: !!granted });
    })().catch(() => { try { sendResponse({ ok: false }); } catch {} });
    return true;
  }
  // Support popup buttons (content script). Only the popup's own links may
  // be opened this way — anything else is refused, so a compromised page
  // can never use this channel to open an arbitrary URL. The checkout URL
  // is allowlisted so the Get Pro button can open the Pro checkout.
  if (msg && msg.type === MSG.OPEN_LINK && typeof msg.url === 'string') {
    const ok = msg.url === STORE_URLS.chrome || msg.url === STORE_URLS.firefox ||
      msg.url === FEEDBACK_URL || msg.url === DODO_CHECKOUT_URL;
    if (!ok) { sendResponse({ ok: false, error: 'not an allowed link' }); return false; }
    (async () => {
      try { await chrome.tabs.create({ url: msg.url, active: true }); sendResponse({ ok: true }); }
      catch (e) { sendResponse({ ok: false, error: String((e && e.message) || e).slice(0, 120) }); }
    })();
    return true;
  }
  (async () => {
    try {
      switch (msg && msg.type) {
        case MSG.TRANSLATE_PAGE: {
          // From a content script, the sender's tab is the target —
          // not whichever tab is active (SW-C L8). The popup (no
          // sender.tab) keeps the active-tab behavior.
          const [tab] = (sender && sender.tab && sender.tab.id != null)
            ? [sender.tab]
            : await chrome.tabs.query({ active: true, currentWindow: true });
          if (!tab || tab.id == null) throw new Error('no active tab');
          if (/^chrome:\/\//.test(tab.url || '')) throw new Error('cannot run on chrome:// pages');
          const settings = await getSettings();
          const host = hostOf(tab.url);
          if (!host) throw new Error('cannot determine the site of this tab');
          if (!settings.allowAllSites && !isSiteAllowed(host, settings.siteWhitelist || [])) {
            throw new Error(`"${host}" is not in your site access list — allow it from the popup or Settings, or turn on "Allow all sites"`);
          }
          // Master switch: check BEFORE cancelling anything. Off means
          // this tap starts nothing — it must not kill another tab's
          // run on its way to doing nothing, and the page gets a pill
          // saying why (the popup reply names it too).
          if (settings.extensionEnabled === false) {
            diagPush('Manual translate skipped — extension off.');
            // Reply FIRST: the pill send+inject+send can take ~15s on a
            // dead content script, and the popup is likely closed by
            // then — its reply must not wait on the pill.
            sendResponse({ ok: false, error: chrome.i18n.getMessage('extension_off') || 'Extension off' });
            showExtensionOffPill(tab.id).catch(() => {});
          } else {
            // 2.4.30 (D2): fire-and-forget, like the AUTO_START ack pattern.
            // The old code awaited the whole pipeline before replying, so
            // the popup's sendMessage only resolved when the run finished
            // (minutes) — and awaiting does NOT keep the worker alive.
            // Chrome may kill it idle (~30s) or at the 5-minute per-event
            // cap mid-run, and the popup's pending send then rejects with
            // a port-closed error that is lost silently once the popup
            // closed. Now the handler replies {ok:true} at once and the
            // run continues in the background; progress and errors flow
            // through the ct/run-progress broadcasts the pill and the
            // popup already listen to.
            // One tab at a time (2.3.89, James): safety net — if a translate
            // action somehow still gets through (stale popup, menu not yet
            // updated), cancel the other tab's job first, then start the new
            // one. The new translate wins. The popup button gray-out is the
            // first line; this is the last resort behind it. Pre-translate
            // is never touched (cancelRunsForOtherTabs skips tabId null).
            const manualGen = ++manualStartGeneration;
            if (foregroundRunState(tab.id).other) {
              await cancelRunsForOtherTabs(tab.id);
            }
            await cancelRunsForTab(tab.id);
            if (manualGen === manualStartGeneration) runManualPageWithContinuation(tab.id, tab.url || '', manualGen).catch(() => {});
            sendResponse({ ok: true });
          }
          break;
        }
        case MSG.CHECK_LMSTUDIO: {
          const s = await getSettings();
          sendResponse(await checkLmStudio(s));
          break;
        }
        case MSG.CHECK_GEMINI: {
          const s = await getSettings();
          sendResponse(await checkGemini(s));
          break;
        }
        case MSG.PAGE_CACHE_STATS: {
          sendResponse({ ok: true, ...(await pageCacheStats()) });
          break;
        }
        case MSG.CLEAR_PAGE_CACHE: {
          const st = await pageCacheStats();
          await clearPageCache();
          try { pretranslateDoneUrls.clear(); pretranslateSoftFails.clear(); } catch {}
          sendResponse({ ok: true, count: st.count, bytes: st.bytes });
          break;
        }
        case MSG.CANCEL_RUN: {
          // 2.2.12: cancel only the requesting tab's runs. The old code
          // cancelled every tab's run (and the background pre-translate
          // job, whose tabId is null). When no tabId is given (old
          // popup), fall back to cancelling all — the popup always sends
          // one now.
          // 2.3.85 (one tab at a time, James): the popup on a tab with no
          // run of its own sends otherTabs:true to cancel the run on the
          // OTHER tab instead — that is the "Cancel other tab" button.
          // The pre-translate job (tabId null) is never touched by the
          // other-tabs path.
          const targetTab = (msg && typeof msg.tabId === 'number') ? msg.tabId : null;
          // Cancel also drops queued flip claims for the cancelled
          // tabs, BEFORE the cancel await: the run's finally drains
          // pending, so without this the queued auto restarted
          // immediately after Cancel. A flip after this press queues
          // fresh and survives.
          if (typeof clearSwitchPending === 'function') {
            if (msg && msg.otherTabs && targetTab !== null) clearAllSwitchPending(targetTab);
            else if (targetTab !== null) clearSwitchPending(targetTab);
            else if (sender && sender.tab && sender.tab.id != null) clearSwitchPending(sender.tab.id);
            else clearAllSwitchPending();
          }
          if (msg && msg.otherTabs && targetTab !== null) {
            await cancelRunsForOtherTabs(targetTab);
          } else if (targetTab === null && sender && sender.tab && sender.tab.id != null) {
            // A content script cancelling with no tabId means ITS
            // tab, never every tab (SW-C L8). The popup (no
            // sender.tab) keeps the cancel-all fallback.
            await cancelRunsForTab(sender.tab.id);
          } else if (targetTab === null) {
            await cancelRunsWhere(() => true);
          } else {
            await cancelRunsForTab(targetTab);
          }
          sendResponse({ ok: true });
          break;
        }
        case MSG.GET_STATUS: {
          // 2.3.85 (one tab at a time, James): the popup also needs to
          // know whether a foreground run is in flight on THIS tab or on
          // ANOTHER tab, so it can gray out Translate and label Cancel
          // "Cancel other tab" when the run is elsewhere. Pre-translate
          // (tabId null) never counts — it is a background job. When no
          // tabId is given, any foreground run counts as this tab's (the
          // old behaviour).
          const stTab = (msg && typeof msg.tabId === 'number') ? msg.tabId : null;
          const st = foregroundRunState(stTab);
          sendResponse({ ok: true, status: currentRun || { stage: 'idle', progress: 0 },
            ownTabRunning: st.own, otherTabRunning: st.other });
          break;
        }
        case MSG.GET_MODELS: {
          // Round17 C3: want origin at case entry, before
          // the optional/opt-out/state awaits below.
          const wantGenAtGetModels = captureModelWantGens();
          // 2.4.30: include the last hard download error per file, so the
          // popup can name the missing/failed model at click time instead
          // of the generic "downloading" line.
          const errors = {};
          for (const [id, rec] of modelDownloadErrors) errors[id] = rec.error;
          // Korean OCR row is ALWAYS listed (any source language) so
          // it can be downloaded/deleted; requiredForRun says whether
          // it gates Translate/welcome right now, deletedOptOut
          // marks the sticky delete. Hayai gates ONLY under explicit
          // Korean: under auto it is optional (Baberu fallback), so
          // a missing/downloading Hayai must not disable Translate
          // while Baberu is ready — the run's wait falls back.
          const opt = await includeOptionalModels();
          // Korean selected + Hayai deleted/missing is a stuck state
          // (Translate disabled, nothing downloading) — e.g. a delete
          // from before the delete-handler restart existed. Heal it
          // here: required Hayai downloads automatically, no button.
          // Only while the opt-out stands, so the popup's 3s poll
          // cannot re-trigger a give-up; never during a delete.
          if (hayaiDeleteAutoRestart(opt.sourceLang) && !modelDeleteInProgress.has('ocr-hayai') &&
              await hayaiDeletedOptOut()) {
            const hs = await getModelDownloadState({ includeHayai: true, onlyGroups: ['ocr-hayai'] }).catch(() => null);
            if (hs && hs.missing.length) {
              await downloadAllMissingModels('korean-selected', ['ocr-hayai'], undefined, undefined, undefined, wantGenAtGetModels).catch(() => {});
            }
          }
          // Round-3 HIGH C twin: required Baberu stranded missing
          // (ko -> ja/en/zh with Baberu never downloaded/deleted,
          // watchdog alarm cleared under Korean) is the same stuck
          // state — Translate disabled, nothing downloading. Heal
          // it here too, for a source change no storage listener
          // saw. Only a stranded file starts, so the 3s poll
          // cannot hammer a failing download or defeat a give-up;
          // 'models-heal' is not a retry source in
          // downloadAllMissingModels. Round-4 HIGH C: a Baberu
          // delete-tombstone error/give-up counts as stranded —
          // the delete doomed the old attempt, Baberu is required,
          // and the heal clears exactly that tombstone.
          // Round-6 HIGH C1: detector (always required) and
          // inpaint (skip-inpaint off) strand the same way —
          // heal every required group, not only Baberu.
          for (const healGroup of ['detector', 'inpaint', 'ocr-baberu']) {
            const healRequired = healGroup === 'detector' ? true
              : healGroup === 'inpaint' ? opt.includeInpaint !== false
              : opt.includeBaberu !== false;
            if (!healRequired || modelDeleteInProgress.has(healGroup)) continue;
            const bs = await getModelDownloadState({ onlyGroups: [healGroup] }).catch(() => null);
            if (bs && requiredModelHealWanted({
              required: healRequired,
              deleteInProgress: modelDeleteInProgress.has(healGroup),
              files: bs.missing.map(f => {
                const inflight = modelDownloadInflight.get(f.id);
                const gave = modelDownloadGaveUp.get(f.id);
                const err = modelDownloadErrors.get(f.id);
                return {
                  gaveUp: !!gave,
                  tombstoneGaveUp: !!gave &&
                    String(gave.reason || '').includes('deleted during download'),
                  hasError: !!err,
                  tombstoneError: !!err &&
                    String(err.error || '').includes('deleted during download'),
                  downloading: modelDownloadAttemptLive(f.id) ||
                    !!(inflight && Date.now() - modelDownloadLastActive(inflight) <= MODEL_DOWNLOAD_STALL_MS),
                };
              }),
            })) {
              await downloadAllMissingModels('models-heal', [healGroup]).catch(() => {});
            }
          }
          // Listing gate is test-on (any source) so Settings can
          // show/delete Distil under non-ja; requiredForRun=false
          // below keeps it from gating Translate (round-8 C1).
          const models = await getModelStatus({ includeDistil: opt.ocrDistilTest, includeHayai: true });
          const hayaiDeleted = await hayaiDeletedOptOut();
          for (const g of models) {
            g.deletedOptOut = g.id === 'ocr-hayai' && hayaiDeleted;
            g.requiredForRun = g.id === 'ocr-hayai' ? opt.sourceLang === 'ko'
              : g.id === 'ocr-distil' ? false
              : g.id === 'inpaint' ? opt.includeInpaint !== false
              : g.id === 'ocr-baberu' ? opt.includeBaberu !== false
              : true;
          }
          sendResponse({ ok: true, models, errors, stopped: await loadModelDownloadStopped() });
          break;
        }
        case MSG.DOWNLOAD_MODEL: {
          // fire-and-forget; progress arrives via MODEL_PROGRESS broadcasts.
          // Routed through triggerModelDownload so a manual click cannot
          // start a duplicate of an auto-download already in flight.
          // 2.4.30 (A-D8): a per-file retry is the user's deliberate
          // choice for that one file, so it clears the watchdog give-up
          // (permanent or not) and its recorded error before triggering.
          // Round16 C4: capture at case entry, before the
          // stopped-flag await — a delete landing during it
          // wins over this tap.
          const wantDeleteGenAtTap = msg.fileId
            ? modelDeleteGenFor(msg.fileId) : undefined;
          await setModelDownloadStopped(false); // explicit per-file Download = Resume
          const hayaiWasDeleted = String(msg.fileId || '').startsWith('ocr-hayai-')
            ? await hayaiDeletedOptOut() : false;
          if (msg.fileId) {
            modelDownloadGaveUp.delete(msg.fileId);
            modelDownloadErrors.delete(msg.fileId);
            persistModelDownloadGaveUp();
            // Manual per-file download of a Hayai file clears the
            // delete opt-out, like the group Download button.
            if (String(msg.fileId).startsWith('ocr-hayai-') &&
                wantDeleteGenAtTap === modelDeleteGenFor(msg.fileId)) {
              await setHayaiDeletedOptOut(false);
            }
          }
          const fileGroup = modelGroupForFile(msg.fileId);
          // A delete for this group is in flight/queued: starting
          // now races it and dies on its tombstone. Queue the
          // manual want behind the delete instead.
          const deleteBlocked = !!fileGroup && modelDeleteInProgress.has(fileGroup);
          const genChangedAtTap = wantDeleteGenAtTap !== undefined &&
            wantDeleteGenAtTap !== modelDeleteGenFor(msg.fileId);
          const p = (deleteBlocked || genChangedAtTap)
            ? null : triggerModelDownload(msg.fileId, wantDeleteGenAtTap, 'manual-retry');
          // Blocked by a delete-doomed live attempt: queue the
          // restart for its settle, like the group Download tap.
          // Baberu manual queues too (round-4 HIGH C) — its
          // tombstone give-up was just cleared above, and without
          // the queue the doomed attempt's settle re-recorded it
          // as permanent with nothing restarting the download.
          if (!p && !genChangedAtTap && (deleteBlocked || hayaiManualRestartWanted({
            explicitWant: true, wasDeleted: hayaiWasDeleted,
            group: fileGroup, blocked: true,
          }) ||
            // Round-5 HIGH C2 / round-6 C1: only a delete-doomed
            // attempt queues (any required group). Behind a
            // normal live attempt the tap is already downloading;
            // queueing auto-restarted its permanent failure with
            // the give-up wiped.
            modelAttemptDeleteDoomed(msg.fileId))) {
            // Per-file retry cleared the permanent give-up above:
            // queue with manual-retry provenance (round-6 C4).
            queueHayaiManualRestart(msg.fileId, 'manual-retry', wantDeleteGenAtTap);
          }
          // 2.4.41 (round 5, re-audit R4-2): same fresh-attempt reset as
          // the manual branch — the watchdog count and progress stamp go
          // too, or a retried file at 3 restarts gives up at once on its
          // first zero-progress stall. Neither map is persisted. Reset
          // ONLY when the trigger actually started a new attempt (a
          // non-null return): clearing before the trigger also reset the
          // budget of a download already in flight, for which the
          // trigger returns null — the same live attempt then gained a
          // fresh 3-restart budget and a re-armed stall window. The
          // give-up / error clear above stays before the trigger: it is
          // the user's deliberate retry signal for that file (2.4.30
          // A-D8), and the trigger's own in-flight guard still blocks
          // any duplicate start.
          if (p && msg.fileId) {
            modelWatchdogRestarts.delete(msg.fileId);
            modelWatchdogProgress.delete(msg.fileId);
          }
          if (p) p.then(
            (started) => {
              // Round17 C4: a deferred trigger resolving
              // null (delete/inflight/stopped after the
              // restore) is not a done download.
              if (started === null) return;
              return chrome.runtime.sendMessage({
                type: MSG.MODEL_PROGRESS, fileId: msg.fileId, done: true,
                attemptId: p.attemptId,
              }).catch(() => {});
            },
            e => chrome.runtime.sendMessage({
              type: MSG.MODEL_PROGRESS, fileId: msg.fileId,
              attemptId: p.attemptId,
              error: String((e && e.message) || e),
            }).catch(() => {}),
          );
          sendResponse({ ok: true });
          break;
        }
        case MSG.DOWNLOAD_ALL_MODELS: {
          // 2.4.29: the Settings "Download all" button routes through the
          // same download-all as install, the watchdog, and run start — one
          // code path, so a manual click and an auto trigger can never
          // disagree about what "download all" does.
          // 2.4.30 (A-D8): return the files the give-up still blocks, so
          // Settings can clear its in-flight bookkeeping for them and show
          // "download failed — tap to retry" instead of hanging on
          // "Downloading…" forever.
          // 2.4.31 (R5): msg.groups scopes the download — the per-file
          // Download button passes its one group, so only that group's
          // files start. No groups means everything missing, as before.
          const { started, startedAttempts, skippedGaveUp } =
            await downloadAllMissingModels('manual', msg.groups);
          sendResponse({ ok: true, started, startedAttempts, skippedGaveUp });
          break;
        }
        case MSG.STOP_MODEL_DOWNLOAD: {
          // Guide Stop button: persist the stop FIRST (auto paths gate
          // on it), then abort the in-flight fetches in the ML host.
          // Partial chunks stay in IDB for Range resume; no manifest is
          // written for a stopped file, so it never reads as complete.
          await setModelDownloadStopped(true);
          clearModelWatchdog();
          let stopped = 0;
          try {
            const r = await callMl({ type: MSG.ML_DOWNLOAD_STOP });
            stopped = (r && r.stopped) || 0;
          } catch { /* host down: nothing in flight there; flag still gates restarts */ }
          diagPush('Model download stopped by user (' + stopped + ' in flight)');
          sendResponse({ ok: true, stopped });
          break;
        }
        case 'ct/clear-diag-log': { await clearDiagLog(); sendResponse({ ok: true }); break; }
        case MSG.DELETE_MODEL: {
          // Serialized per group with a refcounted guard
          // (enqueueModelDelete): a double delete cannot drop the
          // guard mid-second-delete, and the aftermath
          // re-downloads what is still required (Hayai under
          // Korean, Baberu under every other source) or queued
          // by a manual want after this delete's receipt.
          await enqueueModelDelete(msg.id);
          sendResponse({ ok: true });
          break;
        }
        default:
          sendResponse({ ok: false, error: 'unknown message' });
      }
    } catch (e) {
      sendResponse({ ok: false, error: String((e && e.message) || e) });
    }
  })();
  return true;
});

// FIX1: orphan + alarm recovery. Runs once when this background page /
// service worker loads. If a previous background died mid-run, its
// persisted record is still in storage (the in-memory runs map died with
// it). Failing it cleanly here unfreezes the pill and shows the panel
// log, instead of leaving the pill frozen at the last progress.
// 1.4.0 (m4): Chrome service workers now run this too, with a guard:
// orphans with a pending ct-ml alarm entry are skipped (the alarm backup
// will fail those, single error), while orphans with NO ct-ml entry
// (GPU runs, which bypass callMl and create no alarm entries, and
// runs past ML) are failed here — previously they were lost with a
// stuck pill and no error. Firefox behaviour is unchanged (all orphans
// failed here); m1 idempotence prevents the alarm double-fail there.
// 1.4.0 (m1): runIds already failed by recovery in this background.
// Same-background guard for orphan-then-alarm duplicates; the storage
// check inside failOrphanedRun covers cross-restart duplicates.
const recoveredOrphanRuns = new Set();
// Returns true only if this call actually sent the error. Callers send
// their error diag + panel log ONLY when this returns true, so one
// background death produces one error, not orphan + alarm.
async function failOrphanedRun(orphanRunId, rec, msg) {
  if (recoveredOrphanRuns.has(orphanRunId)) return false;
  recoveredOrphanRuns.add(orphanRunId);
  while (recoveredOrphanRuns.size > 64) recoveredOrphanRuns.delete(recoveredOrphanRuns.values().next().value);
  // FIX2: a recovered orphan's repeating keepalive alarm must not fire
  // forever — clear it here (finally never ran for this run). Best-effort,
  // and idempotent, so it is safe to clear even on the skip path below
  // (a previous recovery may have died after clearing the record but
  // before clearing the alarm).
  try {
    if (typeof chrome !== 'undefined' && chrome.alarms) {
      const p = chrome.alarms.clear('ct-keepalive:' + orphanRunId);
      if (p && p.catch) p.catch(() => {});
    }
  } catch {}
  // Storage check: if no record remains, an earlier recovery already
  // handled this run (or it ended normally) — do not send a second
  // error. A storage read failure falls through to failing the run:
  // a duplicate error is a wart, a frozen pill with no error is worse.
  try {
    const all = (await chrome.storage.local.get(ACTIVE_RUNS_KEY))[ACTIVE_RUNS_KEY] || {};
    if (!all[orphanRunId]) return false;
  } catch {}
  // Remove first: never fail the same orphan twice (e.g., if this
  // background restarts again mid-recovery).
  await clearRunRecord(orphanRunId);
  // 1.4.0 (m5): drop this dead run's staged pixel payloads (the
  // pipeline finally never ran for it). Best-effort; never blocks error.
  try { await pixelPruneRun(orphanRunId); } catch {}
  if (rec.tabId == null) return false;
  // A fresh live run on this tab owns it (SW-C M10): RUN_STARTED for
  // the orphan would steal latestRunId and the error would stomp the
  // fresh run's pill. Record/alarm already cleared above; send
  // nothing.
  if (typeof runs !== 'undefined') {
    for (const [liveId, liveRun] of runs) {
      if (liveId !== orphanRunId && liveRun.tabId === rec.tabId && !liveRun.cancelled &&
          !((typeof isRunStale === 'function') && isRunStale(liveRun))) {
        diagPush('Dead run not failed on the page — a fresh run already owns this tab.');
        return false;
      }
    }
  }
  const tab = await chrome.tabs.get(rec.tabId).catch(() => null);
  if (!tab) return false;
  try { await withTimeout(chrome.scripting.executeScript({ target: { tabId: rec.tabId, allFrames: true }, files: CONTENT_SCRIPT_FILES }), MSG_TIMEOUT_MS, 'content script injection'); } catch {}
  // RUN_STARTED first: it sets the tab's current run to this runId, so the
  // error + panel log below are not rejected as stale. pageUrl carries
  // the dead run's ORIGINAL page — without it the page re-stamps its
  // current location as the run's page, defeating the render guard for
  // exactly the orphaned run it should guard.
  const orphanPageUrl = (typeof navIdentityOf === 'function') ? navIdentityOf(rec.pageUrl || rec.url || '') : (rec.pageUrl || rec.url || '');
  try { await withTimeout(chrome.tabs.sendMessage(rec.tabId, { type: MSG.RUN_STARTED, runId: orphanRunId, ...(orphanPageUrl ? { pageUrl: orphanPageUrl } : {}) }), MSG_TIMEOUT_MS, 'content script ping'); } catch {}
  // 2.4.22 (SW-B-11): return whether the error actually reached the tab
  // — callers treated unconditional true as "error sent" even when the
  // tab was already gone and nothing was delivered.
  let sent = false;
  try { await withTimeout(chrome.tabs.sendMessage(rec.tabId, { type: MSG.RUN_PROGRESS, runId: orphanRunId, stage: 'error', error: msg, direct: true }), MSG_TIMEOUT_MS, 'run progress notice'); sent = true; } catch {}
  return sent;
}
async function recoverOrphanedRuns() {
  try {
    const all = (await chrome.storage.local.get(ACTIVE_RUNS_KEY))[ACTIVE_RUNS_KEY] || {};
    for (const orphanRunId of Object.keys(all)) {
      const rec = all[orphanRunId];
      try {
        // 1.4.0 (m4, Chrome service workers only): skip orphans with a
        // pending ct-ml alarm entry — the alarm backup will fail those
        // (single error). On a storage-list failure, also skip (leave
        // the record for the next load) rather than risk a double-fail.
        // Firefox skips this check entirely (all orphans failed here).
        if (!(typeof window !== 'undefined' && window.document)) {
          let hasMlAlarm = false;
          let checkFailed = false;
          try {
            const store = await chrome.storage.local.get(null);
            hasMlAlarm = Object.keys(store || {}).some(k => k.startsWith('ct-ml-pending:') && k.includes(':' + orphanRunId + ':'));
          } catch { checkFailed = true; }
          if (checkFailed) {
            diagPush('A run died mid-translate — ML alarm check failed, leaving its record for the next load.');
            continue;
          }
          if (hasMlAlarm) {
            diagPush('A run died mid-translate — its pending ML alarm will handle it.');
            continue;
          }
        }
        // 2.2.10: no log clear here — the log is global across tabs/runs,
        // so the auto-resume decision lines are kept.
        // Auto-resume (2.1.56): a run the background killed mid-way restarts
        // by itself on the same tab, skipping the pictures it already
        // finished, instead of only showing an error. Limits: at most 2
        // auto-resumes per run (loop guard), and the tab must still be open
        // on the SAME page. 2.4.13: resume even when 0 pictures finished —
        // a dead run that died at capture has nothing done yet, but
        // restarting it from scratch beats dropping it with an error.
        // ML-death (died inside an ML op/stage): resume at most once and
        // degraded — repeating the exact peak-memory path is how iOS
        // kills the process again.
        const mlDeath = !!(rec && (rec.mlType || /detect|ocr|inpaint|models-wait|lama-preload/i.test(rec.stage || '')));
        // Per-crop OCR checkpoint: each resume finishes a crop or burns
        // one of its 2 attempts, so the cap scales with crop count and
        // still cannot loop. No checkpoint: old cap 1.
        let ocrCpForCap = null;
        try { const gotCp = await chrome.storage.local.get('ctOcrCheckpoint'); ocrCpForCap = gotCp && gotCp.ctOcrCheckpoint; } catch {}
        const MAX_AUTO_RESUMES = mlDeath ? ocrResumeCap(ocrCpForCap) : 2;
        const resumes = (rec && rec.resumes) || 0;
        if (resumes < MAX_AUTO_RESUMES && rec && rec.tabId != null && rec.url) {
          let resumed = false;
          // 2.4.35 (T1-2): superseded — a fresh run already owns this tab
          // (see the re-check below). Set instead of resuming; the exit
          // below then skips the fail path for it, the same as a resume.
          // A flag, not `continue`: auto-resume-test.mjs extracts this
          // decision block into a sandbox (no for-loop), where a second
          // `continue` would be a syntax error.
          let superseded = false;
          try {
            const tab = await chrome.tabs.get(rec.tabId).catch(() => null);
            // Route-hash identity (re-audit M2): rec.url may carry an
            // anchor the auto claim stripped, and a route-hash flip
            // is a different page samePageUrl cannot see. Claims
            // below compare/store this identity, like maybeAutoStart.
            // Drive preview run: rec.url/pageUrl is the claim URL
            // (viewer URL + #pic=<picture>), which never equals the
            // tab URL — identity is the picture id, claim compares
            // the raw claim URL like maybeAutoStart's drive path.
            const drivePicClaim = (typeof drivePicFromClaimUrl === 'function') ? drivePicFromClaimUrl(rec.pageUrl || rec.url || '') : '';
            const driveRecPicId = (typeof drivePicId === 'function') ? drivePicId(drivePicClaim) : '';
            const isDriveRec = !!driveRecPicId && /drive\.google\.com/.test(rec.pageUrl || rec.url || '');
            const recIdentity = isDriveRec ? (rec.pageUrl || rec.url)
              : ((typeof navIdentityOf === 'function') ? navIdentityOf(rec.url) : rec.url);
            let samePage = tab && (isDriveRec
              ? /drive\.google\.com/.test(tab.url || '')
              : ((typeof navIdentityOf === 'function')
                ? navIdentityOf(tab.url || '') === recIdentity
                : ((typeof samePageUrl === 'function') ? samePageUrl(tab.url, rec.url) : tab.url === rec.url)));
            if (samePage && isDriveRec && typeof drivePreviewLive === 'function') {
              // Live proof the preview still shows this picture
              // (frame map is empty after restart; the broadcast
              // also re-registers the viewer frame for inventory).
              await withTimeout(chrome.scripting.executeScript({ target: { tabId: rec.tabId, allFrames: true }, files: CONTENT_SCRIPT_FILES }), MSG_TIMEOUT_MS, 'content script injection').catch(() => {});
              samePage = (await drivePreviewLive(rec.tabId, tab, driveRecPicId)) === true;
              if (!samePage) diagPush('Dead Drive run not resumed — preview closed or picture changed.');
            }
            if (samePage) {
              await withTimeout(chrome.scripting.executeScript({ target: { tabId: rec.tabId }, files: CONTENT_SCRIPT_FILES }), MSG_TIMEOUT_MS, 'content script injection').catch(() => {});
              const r = await withTimeout(chrome.tabs.sendMessage(rec.tabId, { type: 'ct/list-images' }, { frameId: 0 }), DATA_TIMEOUT_MS, 'list-images').catch(() => null);
              const list = (r && r.images) || [];
              const alreadyDone = list.filter(im => im && im.translated).length;
              // 2.4.13: resume even at 0 finished — the count is only for
              // the log line now; a 0-finished resume just does all pictures.
              diagPush(`A run died mid-translate — resuming it (resume ${resumes + 1} of ${MAX_AUTO_RESUMES}, ${alreadyDone} picture${alreadyDone === 1 ? '' : 's'} already done).`);
              // 2.4.35 (T1-2): re-check IMMEDIATELY before resuming. The
              // awaits above (tabs.get, inject, list-images) are the race
              // window: while recovery waited, a fresh trigger may have
              // started a run on this tab (content AUTO_START / page-load
              // re-fire after the restart) or claimed this page in
              // autoFired. Resuming on top of it would start a second
              // runPipeline for the same tab — the new run cancels the
              // just-resumed one (or vice versa). The live runs map is
              // empty at worker load, so this check only bites when a run
              // really did start during the wait — which is exactly the
              // race. A live run owns the tab: drop the dead record
              // quietly (no error pill — the live run is the run the user
              // sees) and move on to the next orphan.
              // NOTE on the typeof guards: auto-resume-test.mjs extracts
              // this decision block into a sandbox that only provides
              // chrome/diagPush/clearRunRecord/runPipeline (plus the
              // timeouts) — the in-memory run state (runs, autoFired,
              // autoStartPending, foregroundRunState, isRunStale) is not
              // there. The guards make the extracted block runnable there
              // (checks skipped, resume proceeds as before); in the real
              // worker these names are module-level and always defined,
              // so the checks always run.
              let liveNow = false;
              if (typeof runs !== 'undefined') {
                for (const [, liveRun] of runs) {
                  const stale = (typeof isRunStale === 'function') ? isRunStale(liveRun) : false;
                  if (liveRun.tabId === rec.tabId && !liveRun.cancelled && !stale) { liveNow = true; break; }
                }
              }
              const firedNow = (typeof autoFired !== 'undefined') ? autoFired.get(rec.tabId) : undefined;
              // Also the Item-3 preamble claim: a fresh trigger that has
              // only reached the synchronous claim (not yet autoFired) is
              // still a run about to start on this page.
              const pendingNow = (typeof autoStartPending !== 'undefined') ? autoStartPending.get(rec.tabId) : undefined;
              const claimedNow = !!((firedNow && firedNow.url === recIdentity && Date.now() - firedNow.at < 120000) ||
                (pendingNow && pendingNow.url === recIdentity));
              // Resume gates maybeAutoStart would apply, re-read fresh:
              // auto turned OFF (or site removed from whitelist) during
              // recovery's awaits must stop an auto resume — the storage
              // handler only cancels live runs, and this run is not in
              // runs yet. Manual resume is not gated by auto-off.
              let resumeBlock = '';
              let cacheOnlyResume = false;
              if (rec.auto === false && rec.scope !== 'page' && !rec.srcUrl) resumeBlock = 'manual-scope';
              else if (rec.auto !== false && typeof getSettings === 'function') {
                const rs = await getSettings().catch(() => null);
                if (rs && rs.autoTranslateOnLoad === false) resumeBlock = 'auto-off';
                else if (rs && !rs.allowAllSites && typeof hostOf === 'function' && typeof isSiteAllowed === 'function') {
                  const rh = hostOf(rec.pageUrl || rec.url || '');
                  if (!rh || !isSiteAllowed(rh, rs.siteWhitelist || [])) resumeBlock = 'host';
                }
              }
              if (liveNow || claimedNow) {
                diagPush('Dead run not resumed — a fresh run already started on this page.');
                await clearRunRecord(orphanRunId);
                superseded = true;
              } else if ((typeof foregroundRunState === 'function') ? foregroundRunState(rec.tabId).other : false) {
                // One tab at a time: if another tab owns the ML worker now,
                // do NOT resume — fall through to the fail path below, which
                // shows the restart message so the user can re-run. Starting
                // a second foreground run would starve both.
                diagPush('Dead run not resumed — a run is already going on another tab.');
              } else if (await extensionOffFresh().catch(() => false)) {
                diagPush('Dead run not resumed — extension off.');
                await clearRunRecord(orphanRunId);
                superseded = true;
              } else if (resumeBlock === 'manual-scope') {
                // Fail path below tells the user to re-run; resuming
                // would translate the whole page for one picture.
                diagPush('Dead manual run not resumed — its picture scope was not recorded.');
              } else if (resumeBlock) {
                diagPush('Dead run not resumed — ' + (resumeBlock === 'auto-off' ? 'auto-translate off.' : 'site no longer allowed.'));
                await clearRunRecord(orphanRunId);
                superseded = true;
              } else {
                // Claim this page in autoFired BEFORE starting the resumed
                // run, so a re-fire arriving during/after the resume is
                // deduped as same-page-within-2-min (or live-own) instead
                // of starting a second run. The resume path bypasses
                // maybeAutoStart entirely, so without this claim nothing
                // would stop the re-fire. (Not persisted: a persisted claim
                // would also suppress a legitimate re-fire when recovery
                // declines to resume — e.g. the page changed — so the
                // claim lives only in this worker lifetime, where the
                // resumed run itself is the thing being protected.)
                // 2.4.37 (L6-HOLE): capture our own claim time — the
                // re-check below must tell our claim from a fresher one
                // a trigger set while we waited.
                const resumeClaimAt = Date.now();
                if (typeof autoFired !== 'undefined') autoFired.set(rec.tabId, { url: recIdentity, at: resumeClaimAt });
                // Clear the dead run's record + keepalive alarm so it is
                // not recovered again, then start the resumed run.
                await clearRunRecord(orphanRunId);
                try {
                  if (typeof chrome !== 'undefined' && chrome.alarms) {
                    const p = chrome.alarms.clear('ct-keepalive:' + orphanRunId);
                    if (p && p.catch) p.catch(() => {});
                  }
                } catch {}
                // 2.1.57: clear the dead run's pending ML alarms too. The
                // ML call it died in never settled, so its alarm entry is
                // still in storage; when it fires later the hook would fail
                // a run that was already resumed (spurious error on the tab).
                try {
                  const store = await chrome.storage.local.get(null);
                  const keys = Object.keys(store || {}).filter(k => k.startsWith('ct-ml-pending:') && k.includes(':' + orphanRunId + ':'));
                  for (const k of keys) {
                    try { await chrome.storage.local.remove(k); } catch {}
                    try {
                      const alarmName = k.slice('ct-ml-pending:'.length);
                      const p = chrome.alarms.clear(alarmName);
                      if (p && p.catch) p.catch(() => {});
                    } catch {}
                  }
                  if (keys.length) diagPush(`Resumed run: cleared ${keys.length} pending ML alarm(s) from the dead run.`);
                } catch {}
                // 2.4.37 (L6-HOLE): re-check IMMEDIATELY before
                // runPipeline — the awaits above (clearRunRecord, alarm
                // clears, storage reads) are the race window: a fresh
                // trigger may have claimed this page or started a run
                // while recovery waited. Starting a second runPipeline
                // on top of it is the exact double-run the first
                // re-check (above) was meant to eliminate. Same three
                // conditions as that check (live run, fresh claim,
                // other-tab run), compared against OUR claim time so
                // our own claim never trips it. A live run or a fresh
                // claim supersedes the resume quietly (the live run is
                // the run the user sees); an other-tab run does too —
                // the fail path below cannot send anyway (the record
                // is already cleared, so failOrphanedRun's storage
                // check returns false), and resuming on top of it
                // would starve both runs. Either way our own claim is
                // dropped when it is still ours, so a later re-fire
                // is not deduped for 2 min by an abandoned claim.
                // Final settings re-read BEFORE the synchronous checks
                // below: auto/master flipped during the clear/alarm
                // awaits above must stop this resume too. No await
                // between this read's result and runPipeline except
                // the synchronous live/claim/other checks.
                let settingsBlock2 = '';
                if (typeof getSettings === 'function') {
                  const fs2 = await getSettings().catch(() => null);
                  if (fs2 && fs2.extensionEnabled === false) settingsBlock2 = 'extension off';
                  else if (fs2 && rec.auto !== false && fs2.autoTranslateOnLoad === false) settingsBlock2 = 'auto-translate off';
                  else if (fs2 && rec.auto !== false && !fs2.allowAllSites && typeof hostOf === 'function' && typeof isSiteAllowed === 'function') {
                    const fh = hostOf(rec.pageUrl || rec.url || '');
                    if (!fh || !isSiteAllowed(fh, fs2.siteWhitelist || [])) settingsBlock2 = 'site no longer allowed';
                  }
                  // Free-limit gate, same as maybeAutoStart: an auto
                  // resume at the limit serves cache only, never new
                  // counted work past the limit.
                  if (!settingsBlock2 && fs2 && rec.auto !== false && typeof canAutoOrPre === 'function') {
                    const gate = await canAutoOrPre(fs2).catch(() => null);
                    if (gate && !gate.ok) cacheOnlyResume = true;
                  }
                }
                // Final tab re-read: the tab may have been hidden or
                // flipped during recovery's awaits. An auto resume
                // on a hidden/flipped tab blocks the active tab and
                // translates a page the user left. Drive claims
                // compare by host here (picture proof is the
                // preview check); general claims by nav identity.
                if (!settingsBlock2) {
                  const tab2 = (typeof chrome !== 'undefined' && chrome.tabs && chrome.tabs.get)
                    ? await chrome.tabs.get(rec.tabId).catch(() => null) : { active: true, url: rec.url };
                  const driveClaim = /drive\.google\.com/.test(rec.pageUrl || rec.url || '') &&
                    (typeof drivePicFromClaimUrl === 'function') && !!drivePicFromClaimUrl(rec.pageUrl || rec.url || '');
                  if (!tab2) settingsBlock2 = 'tab gone';
                  else if (rec.auto !== false && !tab2.active) settingsBlock2 = 'tab no longer active';
                  else if (driveClaim ? !/drive\.google\.com/.test(tab2.url || '')
                    : ((typeof navIdentityOf === 'function') ? navIdentityOf(tab2.url || '') !== recIdentity : tab2.url !== rec.url)) {
                    settingsBlock2 = 'page changed';
                  }
                }
                let liveNow2 = false;
                if (typeof runs !== 'undefined') {
                  for (const [, liveRun] of runs) {
                    const stale = (typeof isRunStale === 'function') ? isRunStale(liveRun) : false;
                    if (liveRun.tabId === rec.tabId && !liveRun.cancelled && !stale) { liveNow2 = true; break; }
                  }
                }
                const firedNow2 = (typeof autoFired !== 'undefined') ? autoFired.get(rec.tabId) : undefined;
                const pendingNow2 = (typeof autoStartPending !== 'undefined') ? autoStartPending.get(rec.tabId) : undefined;
                const claimedNow2 = !!((firedNow2 && firedNow2.url === recIdentity && firedNow2.at > resumeClaimAt) ||
                  (pendingNow2 && pendingNow2.url === recIdentity));
                const otherNow2 = (typeof foregroundRunState === 'function') ? foregroundRunState(rec.tabId).other : false;
                if (settingsBlock2 || liveNow2 || claimedNow2 || otherNow2) {
                  if (settingsBlock2) diagPush('Dead run not resumed — ' + settingsBlock2 + '.');
                  else if (liveNow2 || claimedNow2) diagPush('Dead run not resumed — a fresh run already started on this page.');
                  else diagPush('Dead run not resumed — a run is already going on another tab.');
                  if (typeof autoFired !== 'undefined') {
                    const cur2 = autoFired.get(rec.tabId);
                    if (cur2 && cur2.url === recIdentity && cur2.at === resumeClaimAt) autoFired.delete(rec.tabId);
                  }
                  superseded = true;
                } else {
                  // Resume with the dead run's own auto/manual flag and
                  // original page: a resumed manual run must never count
                  // quota (manual is free), a resumed auto run still
                  // does; pageUrl is the ORIGINAL page, not wherever
                  // the tab sits now, so the render guard is not
                  // re-stamped away. Records written before the flag
                  // existed have no auto field — those resume as auto,
                  // the pre-flag behaviour.
                  runPipeline(rec.tabId, { resume: true, resumeCount: resumes, degraded: mlDeath || !!rec.degraded, auto: rec.auto !== false, cacheOnlyAuto: cacheOnlyResume, srcUrl: rec.srcUrl || undefined, uid: rec.uid || undefined, manualPageUrl: rec.url || '', pageUrl: (typeof navIdentityOf === 'function') ? navIdentityOf(rec.pageUrl || rec.url) : (rec.pageUrl || rec.url) })
                    .then((r) => {
                      if (lazyContinuationWanted(r)) {
                        const cur3 = (typeof autoFired !== 'undefined') ? autoFired.get(rec.tabId) : null;
                        if (cur3 && cur3.url === recIdentity) autoFired.delete(rec.tabId);
                        maybeContinueOverCap(rec.tabId, r).catch(() => {});
                      }
                    }).catch(() => {});
                  resumed = true;
                }
              }
            } else {
              diagPush('A run died mid-translate — not resuming it, the tab is gone or the page changed.');
            }
          } catch (e) {
            diagPush('A run died mid-translate — resume check failed: ' + String((e && e.message) || e).slice(0, 80));
          }
          if (resumed || superseded) {
            if (resumed) diagPush('Dead run resumed.');
            continue;
          }
        } else {
          // 2.1.57: log why the resume was not even attempted, so a
          // skipped second resume is diagnosable instead of silent.
          // 2.4.22 (SW-B-8): name the actual reason — the old message
          // always claimed the resume cap, even for a missing tab/URL.
          if (resumes >= MAX_AUTO_RESUMES) diagPush(`Dead run not resumed — already resumed ${resumes} of ${MAX_AUTO_RESUMES} times.`);
          else if (!rec || rec.tabId == null) diagPush('Dead run not resumed — no tab id recorded for the dead run.');
          else diagPush('Dead run not resumed — no URL recorded for the dead run.');
        }
        // 2.1.55: replay the persisted pre-restart log into the panel log,
        // so the user sees what the background was doing before it died.
        const recoveredCount = await replayDiagTrace();
        const msg = 'Translation stopped because the background restarted while it was at stage ' + (rec.stage || 'unknown') + ' — please run translate again.' + (recoveredCount > 0 ? ' (The log from before the restart is in the diagnostic panel below.)' : ' (The detailed log from before the restart was in memory only and is lost.)');
        diagPush('A run died at stage ' + (rec.stage || 'unknown') + ' — the background restarted.');
        const sent = await failOrphanedRun(orphanRunId, rec, msg);
        if (sent) {
          diagPush('Run died: ' + msg);
          if (rec.tabId != null) {
            const s = await getSettings().catch(() => null);
            if (s && s.debugMode) await sendDiagLog(rec.tabId, orphanRunId);
          }
        }
        diagPush('Dead-run recovery done.');
      } catch {}
    }
  } catch {}
}
// Alarm recovery hook (ml-bridge onAlarm): the alarm fired because the
// background died mid-ML-call. Fail that run the same clean way.
// ML worker startup measurement (item 6): the ready/timeout lines go to
// the diagnostic log, so James can read the real startup time off his phone.
setMlWorkerDiagHook((line) => { try { diagPush(line); } catch {} });
setMlAlarmRecoveryHook(async (entry, msg) => {
  try {
    // Skip live: the run is still going in THIS background (alarm fired
    // late/early) — never fail a live run, never prune its record.
    const live = runs.get(entry.runId);
    if (live && !live.cancelled && !isRunStale(live)) {
      diagPush('Alarm recovery skipped — run is still live (' + entry.type + ').');
      return;
    }
    // 2.1.57: skip a run whose record is already gone — it was auto-resumed
    // (its pending ML alarms were cleared there) or already failed, so
    // failing it here would show a spurious error for a run that no longer
    // exists. The record is the source of truth; the alarm entry is stale.
    try {
      const all = (await chrome.storage.local.get(ACTIVE_RUNS_KEY))[ACTIVE_RUNS_KEY] || {};
      if (!all[entry.runId]) {
        diagPush('Alarm recovery skipped — no active run record (already resumed or failed).');
        return;
      }
    } catch {}
    // 2.1.55: replay the persisted pre-restart log, same as orphan recovery.
    await replayDiagTrace();
    diagPush('Alarm recovery: a run died mid-ML-call (' + entry.type + ').');
    const sent = await failOrphanedRun(entry.runId, { tabId: entry.tabId }, msg);
    if (sent) {
      diagPush('Alarm recovery failed: ' + msg);
      if (entry.tabId != null) {
        const s = await getSettings().catch(() => null);
        if (s && s.debugMode) await sendDiagLog(entry.tabId, entry.runId);
      }
    }
  } catch {}
});
// 1.4.0 (m4): runs on both browsers now (see the FIX1 comment above).
// Fire-and-forget: never block background startup, never throw.
recoverOrphanedRuns().catch(() => {});
// Keepalive/alarm sweep: clear ct-keepalive alarms whose run record is
// gone (dead run, nobody cleared it) — but never a live run's alarm, and
// never prune a ct-ml pending entry for a live run.
(async () => {
  try {
    if (!chrome.alarms || !chrome.alarms.getAll) return;
    const alarms = await chrome.alarms.getAll();
    const all = (await chrome.storage.local.get(ACTIVE_RUNS_KEY))[ACTIVE_RUNS_KEY] || {};
    for (const a of alarms || []) {
      if (!a || !a.name) continue;
      if (a.name.startsWith('ct-keepalive:')) {
        const rid = a.name.slice('ct-keepalive:'.length);
        if (!runs.has(rid) && !all[rid]) {
          try { await chrome.alarms.clear(a.name); diagPush('Keepalive sweep: cleared dead run alarm ' + rid); } catch (e) { diagPush('Keepalive sweep clear failed: ' + String((e && e.message) || e).slice(0, 80)); }
        }
      }
    }
  } catch (e) { diagPush('Keepalive sweep failed: ' + String((e && e.message) || e).slice(0, 80)); }
})();
recoverPretranslateJob().catch(() => {});
