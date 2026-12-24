// Per-crop OCR checkpoint (Orion/iOS make-it-work): a background kill
// during OCR must not lose finished crops. Each crop attempt is marked
// BEFORE the ML call and each result persisted right after it, so a
// restart resumes at the next unfinished crop. A crop that kills the
// process retries smaller (half-size), then split in two; if it still
// kills, it is failed and the run reports failure — never skipped as
// success. Bounded by 3 attempts per crop.
export const OCR_MAX_ATTEMPTS = 3;
export const OCR_STRATEGIES = ['normal', 'half', 'split'];
export function ocrStrategyForAttempt(attempt) {
  return OCR_STRATEGIES[Math.min(attempt, OCR_MAX_ATTEMPTS) - 1] || 'normal';
}

export function newOcrCheckpoint(key, w, h, total) {
  return { key, w, h, total, at: Date.now(), attempts: {}, results: {} };
}

// Checkpoint identity must NOT include the bypass-inpaint segment of
// the Tier-1 key: a degraded resume forces bypassInpaint on, so its
// Tier-1 key differs from the run that saved the checkpoint and the
// resume never matched (HIGH1). Normalize that last segment away;
// legacy keys saved with a true/false segment still match.
export function checkpointKeyFor(tier1Key) {
  return String(tier1Key || '').replace(/~(true|false)$/, '~cp');
}
export function checkpointKeyMatches(cpKey, tier1Key) {
  return !!cpKey && !!tier1Key && checkpointKeyFor(cpKey) === checkpointKeyFor(tier1Key);
}
// A checkpoint is a same-session kill recovery, not a permanent record:
// stale attempts from an old visit must not poison a fresh run.
export const OCR_CHECKPOINT_TTL_MS = 2 * 60 * 60 * 1000;
export function ocrCheckpointFresh(cp, now = Date.now()) {
  return !!(cp && typeof cp.at === 'number' && now - cp.at >= 0 && now - cp.at <= OCR_CHECKPOINT_TTL_MS);
}

export function validOcrCheckpoint(cp, key, w, h, total, now = Date.now()) {
  return !!(cp && checkpointKeyMatches(cp.key, key) && cp.w === w && cp.h === h && cp.total === total
    && ocrCheckpointFresh(cp, now)
    && cp.attempts && typeof cp.attempts === 'object'
    && cp.results && typeof cp.results === 'object');
}

export function ocrCropState(cp, id) {
  if (cp.results[id]) return 'done';
  if ((cp.attempts[id] || 0) >= OCR_MAX_ATTEMPTS) return 'failed';
  return 'pending';
}

export function markOcrAttempt(cp, id) {
  cp.attempts[id] = (cp.attempts[id] || 0) + 1;
  cp.at = Date.now();
  return cp.attempts[id];
}

export function recordOcrResult(cp, res) {
  cp.results[res.id] = {
    id: res.id, text: res.text || '', chars: res.chars || 0,
    chunks: res.chunks || 0, hitCeiling: !!res.hitCeiling,
    stopped: res.stopped || '', skipped: !!res.skipped, ms: res.ms || 0,
  };
  cp.at = Date.now();
  return cp.results[res.id];
}

export function ocrCheckpointProgress(cp) {
  let done = 0, failed = 0;
  for (let i = 0; i < cp.total; i++) {
    const s = ocrCropState(cp, i);
    if (s === 'done') done++;
    else if (s === 'failed') failed++;
  }
  return { done, failed, remaining: cp.total - done - failed };
}

// Resume bound: capped hard at 12 — 3*(total+1) allowed 303 auto
// resumes on a 100-crop page (HIGH2). Progress is checkpointed, so a
// manual retry after the cap still resumes where it stopped. A stale
// checkpoint earns no extra resumes at all.
export const OCR_RESUME_CAP_MAX = 12;
export function ocrResumeCap(cp, now = Date.now()) {
  if (!cp || !(cp.total > 0) || !ocrCheckpointFresh(cp, now)) return 1;
  return Math.min(OCR_RESUME_CAP_MAX, OCR_MAX_ATTEMPTS * (cp.total + 1));
}
// Roll back an attempt that ended in an ordinary (survived) error:
// only a process kill may burn an attempt, otherwise transient errors
// poison the crop into permanent 'failed' after 3 visits.
export function unmarkOcrAttempt(cp, id) {
  if (cp && cp.attempts && cp.attempts[id] > 0) {
    cp.attempts[id]--;
    if (!cp.attempts[id]) delete cp.attempts[id];
    cp.at = Date.now();
  }
}
