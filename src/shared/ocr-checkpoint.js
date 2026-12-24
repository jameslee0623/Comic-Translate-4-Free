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

export function validOcrCheckpoint(cp, key, w, h, total) {
  return !!(cp && cp.key === key && cp.w === w && cp.h === h && cp.total === total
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

// Resume bound: every resume either finishes a crop or burns one of its
// 3 attempts, so 3*(total+1) resumes always suffice and never loop.
export function ocrResumeCap(cp) {
  return cp && cp.total > 0 ? OCR_MAX_ATTEMPTS * (cp.total + 1) : 1;
}
