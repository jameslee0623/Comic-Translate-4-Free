// Translation backends. translateBlocks(blocks, settings) -> aligned [string].
// Empty source texts map to empty translations. Throws with a human message.
import { LANGS, TARGET_LANGS, updateSettingsField } from '../shared/settings.js';
import { chineseVariantCounts } from '../shared/lang-detect.js';

// Plain sleep primitive: waits for wall-clock time to pass. No event,
// callback or promise can replace it — elapsed time is the thing being
// waited for. All real waits in this file go through sleep/sleepAbortable.
const sleep = ms => new Promise(r => setTimeout(r, ms));
// Abort-aware sleep: rejects immediately on cancel instead of waiting out
// the full backoff delay.
// Retry logger: the service worker sets this to diagPush so every
// translate retry lands in the Diagnostic log (backend, attempt,
// status, wait). Without it a slow translate looks like one slow call
// when it was really retries + backoff. Set via setTranslateLogger.
let _translateLog = null;
export function setTranslateLogger(fn) { _translateLog = typeof fn === 'function' ? fn : null; }
function tlog(line) { try { if (_translateLog) _translateLog(line); } catch {} }
function backendLabel(backend) {
  return backend === 'gemini' ? 'Gemini' : backend === 'lmstudio' ? 'LM Studio' : backend === 'google' ? 'Google' : backend;
}
// Plain retry line for the diagnostic log (James, 2026-11-26): which
// backend, what happened, which retry, how long the wait is. Status is a
// number (HTTP) or 'network'.
function plainRetryLine(backend, attempt, total, status, waitMs) {
  const label = backend === 'google' ? 'Google' : backend === 'gemini' ? 'Gemini' : backend === 'lmstudio' ? 'LM Studio' : backend;
  const why = status === 'network' ? 'network error' : status === 429 ? 'rate-limited (429)' : status === 408 ? 'timed out (408)' : (typeof status === 'number' && status >= 500) ? `server error (${status})` : `HTTP ${status}`;
  return `  ${label} ${why} — retry ${attempt} of ${total}, waiting ${(waitMs / 1000).toFixed(1)}s.`;
}

// Abort-aware sleep: waits out a backoff delay, but resolves/rejects at
// once when `signal` aborts instead of sleeping the full delay. This is
// the best shape for a timed wait that must stay cancellable: a bare
// setTimeout cannot be cut short by a cancel, and there is no event that
// fires when "enough time has passed for the server to recover".
function sleepAbortable(ms, signal) {
  if (!signal) return sleep(ms);
  if (signal.aborted) throw Object.assign(new Error('cancelled'), { cancelled: true });
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(t);
      reject(Object.assign(new Error('cancelled'), { cancelled: true }));
    };
    const t = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

// Retry-After: when a backend answers 429 it tells us how long to wait,
// as seconds ("5") or an HTTP date. Read that number instead of guessing
// a backoff — it is the server's own signal, so it is the fastest correct
// wait. Returns milliseconds, or null when the header is absent or
// unparseable (then the caller falls back to its fixed delay).
// RETRY_AFTER_MAX_MS: the longest Retry-After worth waiting out. It is the
// max blind delay (4000ms), not a new magic number. A server that says
// "come back in 60s" is down for longer than our translate budget, so the
// caller breaks out of the retry loop at once and fails over to Google
// instead of burning the budget waiting.
const RETRY_AFTER_MAX_MS = 4000;
function retryAfterMs(resp) {
  if (!resp || !resp.headers || typeof resp.headers.get !== 'function') return null;
  const v = resp.headers.get('Retry-After');
  if (v == null) return null;
  const s = String(v).trim();
  if (!s) return null;
  const secs = Number(s);
  if (Number.isFinite(secs) && secs >= 0) return secs * 1000;
  const t = Date.parse(s);
  if (Number.isFinite(t)) return Math.max(0, t - Date.now());
  return null;
}

// Retry-After, plus the millisecond variant (retry-after-ms). Returns ms,
// or null. Whichever header is present wins, and the blind backoff is the
// fallback.
function retryAfterMsAny(resp) {
  const ra = retryAfterMs(resp);
  let ms = null;
  try {
    const v = resp && resp.headers && typeof resp.headers.get === 'function'
      ? resp.headers.get('retry-after-ms') : null;
    if (v != null) { const n = Number(String(v).trim()); if (Number.isFinite(n) && n >= 0) ms = n; }
  } catch {}
  if (ra != null && ms != null) return Math.max(ra, ms);
  return ra != null ? ra : ms;
}

// Log the rate-limit / correlation headers a backend sent, when present.
// Never throws: headers are diagnostic, not load-bearing.
function logRateLimitHeaders(resp, backend) {
  try {
    if (!resp || !resp.headers || typeof resp.headers.get !== 'function') return;
    const parts = [];
    for (const name of ['X-RequestId', 'x-requestid', 'x-ratelimit-remaining-requests', 'x-ratelimit-remaining-tokens', 'retry-after-ms', 'Retry-After']) {
      const v = resp.headers.get(name);
      if (v != null && String(v).trim() !== '') parts.push(`${name}=${v}`);
    }
    if (parts.length) tlog(`  ${backend === 'gemini' ? 'Gemini' : backend === 'google' ? 'Google' : backend} rate-limit info: ${parts.join(' ')}`);
  } catch {}
}

function requestIdOf(resp) {
  try {
    const v = resp && resp.headers && typeof resp.headers.get === 'function'
      ? (resp.headers.get('X-RequestId') || resp.headers.get('x-requestid')) : null;
    return v != null && String(v).trim() !== '' ? String(v).trim() : null;
  } catch { return null; }
}

// Map a 4xx status to a plain-language message (audit 3b). The raw status
// is kept in the prefix so the diag log still shows it.
function mapHttpStatus(status, backend) {
  if (status === 401) return `${backend}: key invalid, check Settings`;
  if (status === 404) return `${backend}: model/endpoint not found`;
  if (status === 400) return `${backend}: bad request (prompt too long / bad language)`;
  if (status === 403) return `${backend}: forbidden / trial quota used up`;
  return null;
}

// Parse an error body once. Returns { code, message, status } (any field
// may be null) — the callers surface code/message, never the raw slice
// alone. Accepts both {error:{code,message,status}} (Gemini) and a
// bare {code,message} shape.
function parseErrorBody(text) {
  const out = { code: null, message: null, status: null };
  if (!text || !String(text).trim()) return out;
  try {
    const data = JSON.parse(String(text));
    const e = data && data.error ? data.error : data;
    if (e && typeof e === 'object') {
      if (e.code != null) out.code = String(e.code);
      if (typeof e.message === 'string' && e.message.trim()) out.message = e.message.trim();
      if (e.status != null) out.status = String(e.status);
    }
  } catch { /* not JSON — callers keep the raw slice as fallback */ }
  return out;
}

// A fetch TypeError with no response. Chrome's message rarely names the
// cause, so classify only what the message actually says — never guess.
function classifyTypeError(e) {
  const m = String((e && e.message) || e || '');
  if (/cors|permission|blocked by|access-control/i.test(m)) return 'CORS';
  if (/dns|ENOTFOUND|getaddrinfo|name not resolved|ERR_NAME_NOT_RESOLVED/i.test(m)) return 'DNS';
  if (/refused|ECONNREFUSED|ERR_CONNECTION_REFUSED/i.test(m)) return 'refused';
  if (/offline|network|Failed to fetch|fetch failed/i.test(m)) return 'network';
  return m ? m.slice(0, 80) : 'network';
}
function isCorsTypeError(e) {
  return e && e.name === 'TypeError' && classifyTypeError(e) === 'CORS';
}

// Fetch one attempt with its own timer: min(remaining, 15000) ms, mirroring
// lmStudioFetch. The per-attempt controller is linked to the caller's
// signal, so a user cancel / deadline abort still aborts everything.
// On a timer abort the error carries .timedOut = true so the caller can
// retry once and then fail over instead of treating it as a network error.
async function fetchAttempt(url, opts, signal, timeoutMs) {
  const ctrl = new AbortController();
  let timedOut = false;
  const onAbort = () => ctrl.abort();
  if (signal) {
    if (signal.aborted) throw Object.assign(new Error('cancelled'), { cancelled: true });
    signal.addEventListener('abort', onAbort, { once: true });
  }
  const timer = setTimeout(() => { timedOut = true; ctrl.abort(); }, Math.max(1, timeoutMs));
  try {
    return await fetch(url, { ...opts, signal: ctrl.signal });
  } catch (e) {
    if (timedOut && e && e.name === 'AbortError') {
      const err = new Error('attempt timed out');
      err.name = 'AbortError'; err.timedOut = true;
      throw err;
    }
    throw e;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

// Remaining budget (ms) against an absolute deadline (Date.now() clock),
// or Infinity when no deadline was supplied.
function remainingMs(deadlineAt) {
  return deadlineAt == null ? Infinity : deadlineAt - Date.now();
}

// Read a JSON body only after checking Content-Type. When the header is
// present and is not JSON, the body is a block/error page, not a reply.
// When the header is absent, still try to parse and report a parse failure
// as an unreadable reply rather than a bare SyntaxError.
// 2.4.37 (H1-LOW-2): a response body read is unbounded — fetch's own
// timeout only covers the headers, so a trickling/hung body could push
// the total past the 60s backstop. Race the read against the remaining
// budget, so the caller-visible wait stays bounded and a body that
// outlives the budget fails instead of stalling the run. A null
// deadline means no bound (the old behaviour). The timeout error
// carries .bodyTimedOut so callers that treat a body read as
// best-effort (error bodies) can tell it from a read error.
async function readBodyBudgeted(resp, deadlineAt) {
  const rem = remainingMs(deadlineAt);
  if (!Number.isFinite(rem)) return resp.text();
  if (rem <= 0) throw Object.assign(new Error('response body timed out'), { bodyTimedOut: true });
  return await Promise.race([
    resp.text(),
    new Promise((_, rej) => setTimeout(() => rej(Object.assign(new Error('response body timed out'), { bodyTimedOut: true })), rem)),
  ]);
}

async function readJsonChecked(resp, backend, deadlineAt) {
  const ct = (() => { try { return resp.headers && resp.headers.get ? resp.headers.get('Content-Type') : null; } catch { return null; } })();
  if (ct != null && !/json/i.test(String(ct))) {
    throw new Error(`${backend}: unreadable reply (HTTP 200, not JSON — likely a block page)`);
  }
  const text = await readBodyBudgeted(resp, deadlineAt).catch((e) => {
    if (e && e.bodyTimedOut) throw e;
    return '';
  });
  try { return JSON.parse(text); }
  catch { throw new Error(`${backend}: unreadable reply (HTTP 200, not JSON — likely a block page)`); }
}

// Parse a Gemini-style retry delay ("40s", "54.2s", "1m5s") to ms.
function parseRetryDelaySeconds(v) {
  if (v == null) return null;
  const m = String(v).trim().match(/^(?:(\d+(?:\.\d+)?)m)?(?:(\d+(?:\.\d+)?)s)?$/);
  if (!m || (m[1] == null && m[2] == null)) return null;
  return ((Number(m[1] || 0) * 60) + Number(m[2] || 0)) * 1000;
}

// Drop untranslated text (James, 2026-11-26): the source-language guard
// and the Gemini second chance follow the Debug "Drop untranslated text"
// switch (settings.backendFailover). ON (default) drops untranslated
// output — the guard throws and Gemini gets one second chance, then
// failover to Google. OFF keeps the untranslated text and logs the
// source OCR instead, so a real failing case can be captured from the
// diagnostic log. Read at run time: the user can toggle the switch in
// Settings without reloading the background, so no module-level constant
// may cache it. ON unless explicitly false, so callers that pass no
// setting still get the guard. Failover itself is always on regardless
// of this switch (see translateBlocks).
const dropUntranslated = (settings) => settings?.backendFailover !== false;

// Source-language guard, shared by Gemini, LM Studio and Google
// (audit 3b item 14; widened 2026-12-14, whole-extension audit M1/M2).
// Returns { bad, why, badCount, kanjiOnly } or null when the output is clean.
// An empty translation for a non-empty source counts as bad. Wrong-script
// evidence is judged per entry where one entry alone proves it: kana for a
// non-Japanese target, hangul with no target script, and Chinese output
// with positive wrong-variant evidence: at least two distinctive
// characters of the other variant, outnumbering the target variant's
// (Simplified for a Traditional target or the reverse). A single
// distinctive character never condemns — retained names/signage and
// characters valid in both variants （只 in 只有我一個人） are not proof
// (re-audit 2026-12-14 H1). Variant evidence is ALSO summed over the
// batch (re-audit round 3 M1): ten short Simplified bubbles at one
// distinctive character each slip the per-entry margin, but in
// aggregate they are proof — total wrong-variant distinctive >= 2 and
// more than the target variant's total condemns. Correct Traditional
// containing 只 still passes: 只 is counted in neither list.
// Script ABSENCE is judged per batch: a model that ignored the prompt
// answers the page in English, while one Latin name/SFX bubble among
// Chinese translations is legitimate. Latin SENTENCE prose — two or
// more Latin words with at least one all-lowercase word, no target
// script in the entry — is the evidence; all-caps signage (TOKYO
// STATION), Capitalized names (John Smith) and single tokens (OK,
// BANG) are retained labels, not prose (round 3 M2: this no longer
// depends on the source script, so an English source page answered in
// English for a Chinese/Japanese target condemns too). Prose condemns
// when prose entries are at least half of the lettered entries AND
// target-script text is a minority of the lettered characters (round
// 3 M3: one retained CJK name no longer shields a page of English,
// and one prose bubble among Chinese translations still passes). A
// batch with no Latin at all is bad for an English target, except a
// short retained CJK name among symbols (re-audit M8). Identity
// counts as bad only on positive wrong-script/wrong-variant evidence:
// a symbol/number/Latin-token bubble (……, 100, OK) whose correct
// translation is itself must not burn a second chance or a failover,
// Chinese already in the target variant may stay identical, and a
// kanji-only bubble with no distinctive characters （山田） is compatible
// with either Chinese variant (re-audit M9). Tier 2 (audit L1, closing
// the residue): a Latin identity for a Japanese target (OK, a retained
// name) is likewise not per-entry proof — an untranslated English
// SENTENCE is caught by the batch prose check below, exactly as for a
// Chinese target — and a CJK identity for a Latin-script target is bad
// only at prose size (4+ CJK/hangul characters, the same name-vs-
// sentence derivation as the English batch check: 田中 is a retained
// name, a 4+ character identity is an untranslated sentence).
// Kanji-only output that differs from the source and carries no
// distinctive variant characters cannot be told apart from a real
// Chinese translation, so it is accepted but noted (kanjiOnly).
function checkSourceLanguageOutput(out, texts, targetLang) {
  let bad = -1, why = '', badCount = 0, kanjiOnly = false;
  // batchLevel: the failure came from a batch check below (summed
  // variant evidence / prose share / no-Latin), not a per-entry rule.
  // The Gemini second chance retries per-entry failures bad-boxes-only,
  // but a batch-level failure redoes the whole batch — its badIndices
  // are evidence carriers, not necessarily the only wrong entries.
  let batchLevel = false;
  // Indices of the bad entries (Tier 2, audit L2): the guard error
  // carries them so failover can re-translate ONLY those bubbles and
  // keep the good ones, instead of discarding the whole batch.
  const badIndices = [];
  const badReasons = {}; // index -> short reason, for the diagnostic log
  // Kana letters only: U+30FB (・) and U+30FC (ー, prolonged sound) are
  // punctuation-like marks Gemini legitimately keeps in Chinese SFX
  // renderings (喔ー挺隨和的嘛, 643595 p17 2026-12-17) — condemning the
  // whole batch for a lone ー burned a second chance + Google failover
  // on an otherwise perfect translation.
  const kanaRe = /[\u3040-\u309F\u30A0-\u30FA\u30FD-\u30FF]/;
  const hangulRe = /[\uAC00-\uD7A3]/;
  const cjkRe = /[\u4E00-\u9FFF]/;
  const latinRe = /[A-Za-z\u00C0-\u024F]/;
  const latinWords = (s) => s.match(/[A-Za-z\u00C0-\u024F]+(?:'[A-Za-z]+)?/g) || [];
  const isZh = targetLang === 'zh-TW' || targetLang === 'zh-CN';
  const entries = [];
  const markBad = (i, reason) => { badCount++; badIndices.push(i); badReasons[i] = reason; if (bad < 0) { bad = i; why = reason; } };
  (out || []).forEach((t, i) => {
    const s = (t || '').trim();
    const src = (texts[i] || '').trim();
    if (!src) return;
    entries.push({ i, s, src });
    if (!s) { markBad(i, 'empty translation for a non-empty source'); return; }
    if (targetLang !== 'ja' && kanaRe.test(s)) { markBad(i, 'still contains Japanese kana'); return; }
    if (isZh) {
      const { simp, trad } = chineseVariantCounts(s);
      // Positive evidence with margin: >=2 wrong-variant distinctive
      // characters AND more of them than target-variant ones. One
      // character (or a tie) is not proof — see header.
      if (targetLang === 'zh-TW' && simp >= 2 && simp > trad) { markBad(i, 'in Simplified Chinese, not Traditional'); return; }
      if (targetLang === 'zh-CN' && trad >= 2 && trad > simp) { markBad(i, 'in Traditional Chinese, not Simplified'); return; }
    }
    // Hangul with none of the target script: Korean output for a
    // Chinese/Japanese/English target. (Mixed into target-script text it
    // can be a retained Korean name, so presence alone does not fail.)
    if ((isZh || targetLang === 'ja' || targetLang === 'en') && hangulRe.test(s) &&
        !cjkRe.test(s) && !kanaRe.test(s) && !latinRe.test(s)) {
      markBad(i, 'in Korean, not the target language'); return;
    }
    if (s === src) {
      let identityBad;
      // Japanese target: Latin identity alone is not proof (OK / a
      // retained name translate to themselves); an untranslated English
      // sentence is condemned by the batch prose check below (L1).
      if (targetLang === 'ja') identityBad = false;
      else if (targetLang === 'zh-TW' || targetLang === 'zh-CN') {
        // Bad only on positive wrong-variant evidence (same bar as the
        // variant check above). No distinctive characters （山田） or a
        // target-variant majority means the identical text is already
        // compatible with the target — not untranslated (re-audit M9).
        const { simp, trad } = chineseVariantCounts(src);
        identityBad = hangulRe.test(src) ||
          (targetLang === 'zh-TW' ? (simp >= 2 && simp > trad) : (trad >= 2 && trad > simp));
      }
      // Latin-script target: kana/hangul-only output is already
      // condemned per-entry above; a CJK identity is bad only at prose
      // size (4+ CJK/hangul chars — see header, L1).
      else identityBad = (src.match(/[\u4E00-\u9FFF\uAC00-\uD7A3]/g) || []).length >= 4;
      if (identityBad) { markBad(i, 'identical to the source text'); return; }
    }
    if (cjkRe.test(s) && !kanaRe.test(s) && kanaRe.test(src)) {
      const { simp, trad } = chineseVariantCounts(s);
      if (!simp && !trad) kanjiOnly = true;
    }
  });
  // Batch checks (see header): only when no per-entry failure already
  // condemned the batch.
  if (bad < 0 && isZh) {
    // Batch-summed variant evidence (round 3 M1).
    let simpTotal = 0, tradTotal = 0, firstWrong = -1, wrongEntries = 0;
    const wrongIndices = [];
    for (const e of entries) {
      const { simp, trad } = chineseVariantCounts(e.s);
      simpTotal += simp; tradTotal += trad;
      const wrong = targetLang === 'zh-TW' ? simp : trad;
      if (wrong) { wrongEntries++; wrongIndices.push(e.i); if (firstWrong < 0) firstWrong = e.i; }
    }
    const wrongTotal = targetLang === 'zh-TW' ? simpTotal : tradTotal;
    const rightTotal = targetLang === 'zh-TW' ? tradTotal : simpTotal;
    if (wrongTotal >= 2 && wrongTotal > rightTotal) {
      batchLevel = true;
      bad = firstWrong;
      why = targetLang === 'zh-TW'
        ? 'in Simplified Chinese, not Traditional'
        : 'in Traditional Chinese, not Simplified';
      badCount = wrongEntries;
      badIndices.push(...wrongIndices);
      for (const i of wrongIndices) badReasons[i] = why;
    }
  }
  if (bad < 0) {
    const lettered = entries.filter(e => e.s &&
      (latinRe.test(e.s) || cjkRe.test(e.s) || kanaRe.test(e.s) || hangulRe.test(e.s)));
    if (isZh || targetLang === 'ja') {
      // Latin sentence prose (round 3 M2/M3): >= 2 Latin words, at
      // least one all-lowercase word of 2+ letters, and no target
      // script in the entry. All-caps signage and Capitalized names
      // are retained labels, not prose.
      const isProse = (s) => {
        if (cjkRe.test(s) || kanaRe.test(s)) return false;
        const words = latinWords(s);
        return words.length >= 2 &&
          words.some(w => w.length >= 2 && w === w.toLowerCase());
      };
      const proseEntries = lettered.filter(e => isProse(e.s));
      if (proseEntries.length && proseEntries.length * 2 >= lettered.length) {
        // Target-script share of the lettered characters: CJK (plus
        // kana for a Japanese target) against all Latin/CJK/kana/
        // hangul letters in the batch.
        let targetChars = 0, letteredChars = 0;
        for (const e of lettered) {
          targetChars += (e.s.match(targetLang === 'ja'
            ? /[\u4E00-\u9FFF\u3040-\u309F\u30A0-\u30FF]/g
            : /[\u4E00-\u9FFF]/g) || []).length;
          letteredChars += (e.s.match(/[A-Za-z\u00C0-\u024F\u4E00-\u9FFF\u3040-\u309F\u30A0-\u30FF\uAC00-\uD7A3]/g) || []).length;
        }
        if (targetChars * 2 < letteredChars) {
          batchLevel = true;
          bad = proseEntries[0].i;
          why = 'in Latin-script text, not the target language';
          badCount = proseEntries.length;
          badIndices.push(...proseEntries.map(e => e.i));
          for (const e of proseEntries) badReasons[e.i] = why;
        }
      }
    } else if (targetLang === 'en') {
      const hasLatin = lettered.some(e => latinRe.test(e.s));
      // A short retained CJK name among symbols is not wrong-language
      // prose: condemn only when the CJK output is prose-sized (4+
      // CJK/hangul characters across the batch — a name is 2-3, a
      // sentence is not). Whole-page Chinese dialogue still condemns.
      const cjkChars = lettered.reduce((n, e) =>
        n + (e.s.match(/[\u4E00-\u9FFF\uAC00-\uD7A3]/g) || []).length, 0);
      const cjkEntry = lettered.find(e => cjkRe.test(e.s) || hangulRe.test(e.s));
      if (lettered.length && !hasLatin && cjkEntry && cjkChars >= 4) {
        batchLevel = true;
        bad = cjkEntry.i; why = 'not in English (no Latin text)';
        badCount = lettered.length;
        badIndices.push(...lettered.map(e => e.i));
        for (const e of lettered) badReasons[e.i] = why;
      }
    }
  }
  if (bad < 0 && !kanjiOnly) return null;
  return { bad, why, badCount, badIndices, badReasons, kanjiOnly, batchLevel };
}
// Partial salvage (Tier 2, audit L2/L3/L4): a failed batch/page need
// not discard its good bubbles — failover re-translates ONLY the bad
// indices and merges (translateBlocks). Salvage is offered only when
// the KEPT entries pass the guard on their own: per-entry failures
// skip the batch checks, so without this a page of English prose with
// one kana bubble would keep the prose and paint/cache it as the
// translation. The bad slots carry the source text as placeholder;
// they are overwritten by the failover subset, or — only when the
// user turned "Drop untranslated text" OFF — kept as source if every
// backend fails. With the switch ON a failed failover still fails
// the page: painting (and caching) untranslated text is exactly what
// the switch exists to prevent.
function partialSalvage(out, texts, badIndices, targetLang, diag) {
  // diag (optional out-param): diag.rejectReason names why salvage was
  // refused, for the diagnostic log — a silent whole-batch redo was
  // undiagnosable from James's p17 log (2026-12-17).
  if (!Array.isArray(badIndices) || !badIndices.length) {
    if (diag) diag.rejectReason = 'no bad bubbles marked';
    return null;
  }
  // Expand, never reject outright (James baramangaonline 06-04,
  // 2026-12-30): the kept bubbles can fail the guard on their own
  // (batch variant sum: #10 Simplified among otherwise good
  // bubbles) — move those carriers into the bad set and re-check
  // the rest, instead of discarding every good bubble and redoing
  // (then losing) the whole picture. Each pass moves at least one
  // index, so this ends; salvage is refused only when nothing
  // good remains.
  const badSet = new Set(badIndices);
  for (;;) {
    if (badSet.size >= texts.length) {
      if (diag) diag.rejectReason = `all ${texts.length} bubble(s) bad, nothing good to keep`;
      return null;
    }
    const keptOut = [], keptTexts = [], keptIndices = [];
    texts.forEach((t, i) => { if (!badSet.has(i)) { keptOut.push(out[i]); keptTexts.push(t); keptIndices.push(i); } });
    const keptHit = checkSourceLanguageOutput(keptOut, keptTexts, targetLang);
    if (!keptHit || keptHit.bad < 0) {
      return {
        results: texts.map((t, i) => (badSet.has(i) ? t : out[i])),
        badIndices: [...badSet].sort((a, b) => a - b),
      };
    }
    const carriers = (keptHit.badIndices && keptHit.badIndices.length)
      ? keptHit.badIndices : [keptHit.bad];
    let moved = 0;
    for (const k of carriers) {
      const at = keptIndices[k];
      if (at != null && !badSet.has(at)) { badSet.add(at); moved++; }
    }
    if (!moved) {
      if (diag) diag.rejectReason = `kept bubbles fail the guard on their own (#${keptIndices[keptHit.bad] + 1} ${keptHit.why})`;
      return null;
    }
    if (diag) diag.expanded = (diag.expanded || 0) + moved;
  }
}
function applySourceLanguageGuard(out, texts, settings, backend) {
  const hit = checkSourceLanguageOutput(out, texts, settings.targetLang);
  if (!hit) return out;
  if (hit.kanjiOnly && hit.bad < 0) {
    tlog(`  ${backend === 'gemini' ? 'Gemini' : backend === 'lmstudio' ? 'LM Studio' : backend === 'google' ? 'Google' : backend} returned kanji-only text — cannot tell if it is translated, kept as-is.`);
    return out;
  }
  // Switch OFF (James, 2026-11-26): guard off — log the would-be failure
  // WITH the first bad source text (flattened to one line, truncated), so
  // the failing OCR can be copied from the diagnostic log, then return
  // the output as-is instead of throwing. The bad text will be rendered
  // on the page.
  if (!dropUntranslated(settings)) {
    // All-empty is not "untranslated text" to keep: there is no text.
    // Returning it rendered the inpainted (erased) picture and counted
    // quota for producing nothing. Throw so failover runs; if every
    // backend is all-empty the page fails instead of erasing.
    const srcIdx = texts.map((t, i) => i).filter(i => String(texts[i] || '').trim());
    if (srcIdx.length && srcIdx.every(i => !String(out[i] || '').trim())) {
      throw new Error(`${backend}: returned empty translations for every bubble, failing over`);
    }
    const srcText = String(texts[hit.bad] || '').replace(/\s+/g, ' ').slice(0, 200);
    tlog(`  Guard off — kept untranslated text (${hit.why}) (source: ${srcText}).`);
    // A partly-empty reply kept under guard-off: empty bubbles get
    // their source back, so inpaint does not erase text with nothing
    // rendered over it.
    return out.map((t, i) => (String(t || '').trim() ? t : (texts[i] || t)));
  }
  const err = new Error(`${backend}: returned source-language text (${hit.why}), failing over`);
  // Guard-failure marker: lets the Gemini path tell a bad-content reply
  // apart from an HTTP/network failure, so it can retry the request once
  // with a correction instead of failing over at once. Inert for every
  // other caller (LM Studio throws the same error as before).
  err.guardFailure = true;
  err.guardWhy = hit.why;
  err.guardBadCount = hit.badCount;
  // Bad indices + the first output itself (James, 2026-12-17): the
  // Gemini second chance retries ONLY the bad bubbles and merges into
  // this output, instead of resending the whole batch (slow, and a
  // full retry can break finished bubbles — 643595 p21 retry came
  // back Simplified on boxes that were fine). guardBatchLevel marks
  // batch-check failures, which still retry in full.
  err.guardBadIndices = [...new Set(hit.badIndices)].sort((a, b) => a - b);
  err.guardOut = out;
  err.guardBatchLevel = !!hit.batchLevel;
  // First bad source text, so the failover line can name it (James reads
  // the failing OCR off the log). Kept on the error, not logged here —
  // the failover notice below logs the one combined line.
  err.guardSource = String(texts[hit.bad] || '').replace(/\s+/g, ' ').slice(0, 200);
  // Diagnostic detail (James p17, 2026-12-17): which bubbles failed
  // and why, so a guard failover is diagnosable from the log alone.
  // Bubble numbers are 1-based positions in this batch. Reasons only,
  // no source-text dump (guardSource already names the first one).
  const badList = [...new Set(hit.badIndices)].sort((a, b) => a - b);
  const shown = badList.slice(0, 6).map(i => `#${i + 1} ${(hit.badReasons && hit.badReasons[i]) || hit.why}`);
  tlog(`  ${backendLabel(backend)} guard: ${badList.length} of ${texts.length} bubble(s) bad — ${shown.join('; ')}${badList.length > shown.length ? `; +${badList.length - shown.length} more` : ''}.`);
  // Salvageable good entries (L2): failover redoes only the bad ones.
  const salvageDiag = {};
  const partial = partialSalvage(out, texts, hit.badIndices, settings.targetLang, salvageDiag);
  if (partial) {
    err.partial = partial;
    if (salvageDiag.expanded) tlog(`  Salvage kept ${texts.length - partial.badIndices.length} good bubble(s); ${salvageDiag.expanded} more bad bubble(s) joined the redo set.`);
  }
  else tlog(`  Salvage rejected (${salvageDiag.rejectReason || 'unknown'}) — failover redoes the whole batch.`);
  throw err;
}

// Fetch with timeout and retry for LM Studio (the flakiest backend).
// NOTE: the old "10-min timeout per attempt; 2 retries with 2s/6s backoff"
// line was stale and is corrected here — the code caps each attempt at 60s
// (see the Math.min(60000, remaining) timer) and the whole call at
// deadlineAt (default 30s), with up to 3 retries on backoffs [1000, 2000,
// 4000]ms, on network errors and 5xx only (4xx are not retried).

// An LM Studio URL safe to put in an error/log line: userinfo
// (user:pass@) and any query/fragment are stripped — the fetch itself
// still uses the configured URL as-is, only the display copy is
// cleaned. An unparseable URL is never echoed raw (it may still carry
// credentials); a placeholder names it instead.
export function lmSafeUrl(url) {
  try {
    const u = new URL(url);
    return u.origin + u.pathname;
  } catch { return 'the configured LM Studio URL'; }
}

// LM Studio host permission check. Manifest covers localhost/127.0.0.1
// only — NOT [::1] (the manifests grant no IPv6 loopback). A [::1] URL
// therefore needs an explicit grant like a LAN host; treating it as
// covered made the fetch fail with a misleading "is the server running?"
// while the grant button said no grant was needed.
// Returns null when manifest-covered, the grant pattern otherwise.
// An invalid URL (unparseable, non-http(s), or hostless) THROWS with
// invalidUrl set: it used to return null — indistinguishable from
// localhost-covered — so the fetch failed as a misleading
// "cannot reach / is the server running?".
export function lmStudioHostPattern(url) {
  let u;
  try { u = new URL(url); } catch { u = null; }
  if (!u || (u.protocol !== 'http:' && u.protocol !== 'https:') || !u.hostname) {
    const err = new Error('LM Studio: the server URL is not a valid http:// or https:// URL — check it in Settings (for example http://127.0.0.1:1234)');
    err.invalidUrl = true;
    throw err;
  }
  const host = u.hostname.toLowerCase();
  if (host === 'localhost' || host === '127.0.0.1') return null; // covered by manifest
  // Match patterns take no port: u.hostname is the bare host (no
  // port, no userinfo, bracketed for IPv6 like [::1]), matching the
  // pattern the Settings grant button requests. u.host kept ':1234',
  // so permissions.contains never matched the granted pattern and a
  // granted LAN/[::1] server still reported "no permission".
  return `${u.protocol}//${u.hostname}/*`;
}

export async function ensureLmStudioHostAccess(url) {
  const pattern = lmStudioHostPattern(url);
  if (!pattern) return; // localhost — manifest covers it
  let has = false;
  try {
    has = await chrome.permissions.contains({ origins: [pattern] });
  } catch { /* assume not granted */ }
  if (!has) {
    const host = (() => { try { return new URL(url).host; } catch { return lmSafeUrl(url); } })();
    const err = new Error(`LM Studio: no permission to reach ${host}. Click "Grant host access" next to the server URL in Settings, then try again.`);
    err.needsHostGrant = true;
    err.hostPattern = pattern;
    throw err;
  }
}
// deadlineAt caps the TOTAL wall time across attempts + backoffs (an
// absolute Date.now() clock, computed once per lmStudio() call — TR-1 —
// so sequential discover + chat calls share one budget instead of each
// restarting the clock; default 30s when null, matching the Firefox
// worker deadline and Chrome's translate abort, so a hung server can't
// hold the worker past its kill). Callers thread their own deadline:
// the SW passes 30s on both browser paths.
// The 30s value is an app-chosen budget, not a server/API limit: it is
// sized so stall (30s) + rescue failover (20s) still fits under the
// caller's 60s backstop (TRANSLATE_BACKSTOP_MS in service-worker.js).
async function lmStudioFetch(url, opts, signal, label, deadlineAt = null) {
  // One absolute deadline for the whole LM Studio call (TR-1): callers pass
  // the deadline computed once in lmStudio(), so sequential discover + chat
  // calls share one budget instead of each restarting a fresh 15s clock.
  // Null keeps the old 30s default for direct callers.
  const deadline = deadlineAt ?? Date.now() + 30000;
  // Retry backoff between LM Studio attempts: waits for a flaky local
  // server / transient network error to clear. No event exists for "the
  // server recovered", so a timed wait is the only option. This is the
  // one backoff in this file that is budget-safe: the wait is capped at
  // the remaining deadline (Math.min below), so retries can never eat
  // time reserved for failover — copy this pattern, don't copy the
  // Google/Gemini delays. TODO: the 1000/2000/4000 values have no
  // measured basis or API contract in the code — conventional exponential
  // backoff; verify whether a shorter first delay would fail over sooner.
  const backoffs = [1000, 2000, 4000];
  let lastErr = null;
  let retries408 = 0; // 408 like 503: retry once, then fail over.
  let pendingWait = null; // Retry-After (ms) from a 429, used for the next backoff instead of the blind delay.
  const timedOut = () => new Error('LM Studio: translate timed out');
  for (let attempt = 0; attempt <= backoffs.length; attempt++) {
    let remaining = deadline - Date.now();
    if (remaining <= 0) throw timedOut();
    if (attempt > 0) {
      // Backoff wait, capped at the remaining deadline (see the backoffs
      // comment above): retries never consume failover's time.
      const wait = pendingWait != null ? Math.min(pendingWait, remaining) : Math.min(backoffs[attempt - 1], remaining);
      pendingWait = null;
      await sleepAbortable(wait, signal);
      remaining = deadline - Date.now();
      if (remaining <= 0) throw timedOut();
    }
    // Combine the caller's cancel signal with the per-attempt timeout
    // (capped by the remaining deadline).
    const ctrl = new AbortController();
    const onAbort = () => ctrl.abort();
    if (signal) {
      if (signal.aborted) throw Object.assign(new Error('cancelled'), { cancelled: true });
      signal.addEventListener('abort', onAbort, { once: true });
    }
    // Per-attempt abort timer: waits for one LM Studio fetch to answer,
    // then aborts it so a hung local server cannot stall the whole page.
    // fetch() has no built-in timeout, so a timer + AbortController is
    // the only way to bound a single attempt. 60s is the per-attempt
    // ceiling; the remaining deadline caps it further, so inside a 30s
    // budget this timer effectively fires at `remaining`, not 60s.
    // TODO: why 60s? No measured value or server contract found in the
    // code — verify whether it should be the deadline itself.
    const timer = setTimeout(() => ctrl.abort(), Math.min(60000, remaining));
    try {
      const resp = await fetch(url, { ...opts, signal: ctrl.signal });
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      // Retry on 5xx, on 429 (treated like 5xx: no quota exists on a
      // local server, so a 429 is a transient overload, not a limit),
      // and once on 408 (like 503, then fail over).
      // 4xx are client errors (not retried) — except that callers map
      // 404/401 into plain messages once the response is returned.
      if (resp.status === 408 && retries408 >= 1) return resp;
      if (resp.status === 408) retries408++;
      if ((resp.status === 429 || resp.status === 408 || (resp.status >= 500 && resp.status < 600)) && attempt < backoffs.length) {
        const ra = resp.status === 429 ? retryAfterMsAny(resp) : null;
        // TR-3: like Google/Gemini, a Retry-After longer than
        // RETRY_AFTER_MAX_MS means the server is down for a while — break
        // out at once and fail over instead of sleeping out the budget.
        if (ra != null && ra > RETRY_AFTER_MAX_MS) {
          typeof tlog === 'function' && tlog(`  LM Studio asked to wait ${(ra / 1000).toFixed(1)}s — too long, failing over instead.`);
          lastErr = new Error(`LM Studio: HTTP 429 from ${label} (Retry-After ${(ra / 1000).toFixed(1)}s — too long, failing over instead)`);
          break;
        }
        if (ra != null) pendingWait = ra;
        lastErr = new Error(`LM Studio: HTTP ${resp.status} from ${label} (retrying)`);
        typeof tlog === 'function' && tlog(plainRetryLine('lmstudio', attempt + 1, backoffs.length, resp.status, pendingWait != null ? pendingWait : backoffs[attempt]));
        continue;
      }
      return resp;
    } catch (e) {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      if (e && e.cancelled) throw e;
      // Deadline hit while waiting: report the timeout, not "cannot reach"
      // — the server was reachable but too slow.
      if (Date.now() >= deadline) throw timedOut();
      // AbortError from timeout: retry if attempts remain.
      const isTimeout = e && e.name === 'AbortError' && !signal?.aborted;
      const isNetwork = e && (e.name === 'TypeError' || /fetch failed|cannot reach|network/i.test(String(e.message)));
      if ((isTimeout || isNetwork) && attempt < backoffs.length) {
        lastErr = e;
        typeof tlog === 'function' && tlog(plainRetryLine('lmstudio', attempt + 1, backoffs.length, 'network', backoffs[attempt]));
        continue;
      }
      throw e;
    }
  }
  // Attempts exhausted on timeouts: report the deadline, not "cannot reach".
  if (lastErr && lastErr.name === 'AbortError') throw timedOut();
  throw lastErr || new Error('LM Studio: request failed');
}

function langName(code) {
  const hit = LANGS.find(([c]) => c === code) || TARGET_LANGS.find(([c]) => c === code);
  return hit ? hit[1] : code;
}

// Redirect target for an error message, WITHOUT the query string
// (Tier 2, audit L5): the gtx URL carries q=<OCR source text>, and the
// error flows to the diagnostic log — user text must not leak there
// incidentally. Origin + path still name where it redirected.
function redirectTarget(url) {
  try { const u = new URL(url); return u.origin + u.pathname; }
  catch { return 'an unreadable URL'; }
}

async function googleFree(texts, src, dst, signal, deadlineAt, settings) {
  // One request per text, in order. Reverted 2026-11-26 (James): the
  // 2.3.62 multi-q batch does not work live — gtx returns 1 segment for
  // a multi-q request, so the batch always fell back to per-text and the
  // batch request itself was wasted. No batch request is sent on any
  // path now. Sequential, not pooled: each googleOne carries its own
  // retry loop, and a pool would only add abort-sharing complexity.
  if (!texts.length) return [];
  let out;
  try {
    out = await googlePerText(texts, src, dst, signal, deadlineAt);
  } catch (e) {
    // Partial progress (L3/L4): googlePerText attaches the bubbles it
    // finished. They have not been through the guard yet, so offer
    // salvage only if the kept entries pass it standalone (same rule
    // as guard partials); otherwise failover redoes the whole page.
    if (e && e.partial) {
      const salvageDiag = {};
      const checked = partialSalvage(e.partial.results, texts, e.partial.badIndices, dst, salvageDiag);
      if (checked) e.partial = checked;
      else {
        delete e.partial;
        tlog(`  Salvage rejected (${salvageDiag.rejectReason || 'unknown'}) — failover redoes the whole batch.`);
      }
    }
    throw e;
  }
  // Same source-language guard as Gemini/LM Studio (2026-12-14 audit M2):
  // Google is the default backend and the universal failover, yet its
  // results were never checked — an identity echo (source misdetected,
  // text returned unchanged) or wrong-language output rendered and was
  // cached as a translation. The Debug "Drop untranslated text" switch
  // governs this exactly as on the other backends.
  return applySourceLanguageGuard(out, texts, settings || { targetLang: dst }, 'google');
}

// Build the gtx URL for one text. This is exactly the URL googleOne used
// to build before the 2.3.62 batch, so the one-text path behaves
// identically to before.
function googleUrl(t, src, dst) {
  return 'https://translate.googleapis.com/translate_a/single?client=gtx' +
    `&sl=${encodeURIComponent(src)}&tl=${encodeURIComponent(dst)}&dt=t&q=${encodeURIComponent(t)}`;
}

// One gtx segment as its translation text. A segment is normally
// ["translated", "source", ...]; for a multi-sentence q the segment is an
// array of such sub-segments, so join those instead of stringifying the
// array (the old single-text parse would have joined an array with
// commas).
function gtxSegmentText(seg) {
  if (!seg) return '';
  if (typeof seg === 'string') return seg;
  if (Array.isArray(seg[0])) return seg.map(s => (s && typeof s[0] === 'string' ? s[0] : '')).join('');
  return typeof seg[0] === 'string' ? seg[0] : '';
}

// Parse a gtx reply for one text: data[0] holds the sentence segments,
// joined into the one translation. Throws when the reply cannot be
// mapped — never return '' for a non-empty source.
function parseGtxTranslation(data) {
  // 2.2.12: a valid JSON non-array (e.g. an error object) used to yield
  // '' silently — an empty translation with no error and no failover.
  // Throw so the caller fails over to the next backend instead.
  if (!Array.isArray(data)) throw new Error('google translate: unexpected response (not an array) — ' + JSON.stringify(data).slice(0, 120));
  // An empty data[0] is an empty reply, not a translation — never return
  // '' for a non-empty source.
  if (!Array.isArray(data[0]) || data[0].length === 0) throw new Error('google translate: empty reply');
  // A segment whose source text is non-empty but whose translation is
  // null/missing/non-string (2026-12-14 audit M2: [[null,"source",...]])
  // is a broken reply, not an empty bubble: accepting it rendered ''
  // (or a silently truncated partial translation when other segments
  // were present) and the page cache stored it. Throw so the caller
  // fails over. Segments for whitespace-only source carry no text and
  // may legitimately translate to ''.
  for (const seg of data[0]) {
    const subs = Array.isArray(seg) && Array.isArray(seg[0]) ? seg : [seg];
    for (const sub of subs) {
      const subSrc = Array.isArray(sub) && typeof sub[1] === 'string' ? sub[1] : '';
      const subDst = Array.isArray(sub) ? sub[0] : sub;
      if (subSrc.trim() && (typeof subDst !== 'string' || !subDst.trim())) {
        throw new Error('google translate: empty segment in reply');
      }
    }
  }
  const joined = data[0].map(gtxSegmentText).join('');
  if (!joined.trim()) throw new Error('google translate: empty reply');
  return joined;
}

// One gtx GET with the full retry machinery: `parse` turns the JSON body
// into the return value. One request = one retry unit.
// The gtx endpoint is unofficial and rate-limits aggressively (HTTP 500 /
// 429 in bursts). One failure must not kill the whole page: retry with
// exponential backoff + jitter before giving up.
// 3 tries only (James 2026-11-26 — the old 10s third delay is gone):
// waits are 1500+4000 = 5.5s max, plus up to 0.8s jitter per wait
// (~7.1s). Every backoff is capped at the remaining budget, like
// lmStudioFetch (Math.min(wait, remaining)); when nothing remains the
// loop breaks out and fails over instead of sleeping. Retry-After
// is honoured on 429 (see retryAfterMs). TODO: the 1500/4000 values
// have no measured basis — verify against real timings.
async function googleRequest(url, parse, signal, deadlineAt) {
  const delays = [1500, 4000];
  let resp = null, lastErr = null;
  let consecutive429 = 0, timeoutRetries = 0, networkRetries = 0, retries408 = 0;
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    const remaining = remainingMs(deadlineAt);
    if (remaining <= 0) { lastErr = lastErr || new Error('google translate: translate timed out'); break; }
    try {
      // Per-attempt timeout: min(remaining, 15000) ms, mirroring
      // lmStudioFetch — one hung attempt never consumes the failover budget.
      resp = await fetchAttempt(url, {}, signal, Math.min(remaining, 15000));
    } catch (e) {
      // Cancelled: don't burn the retry backoff on an aborted request —
      // surface the quiet 'cancelled' shape the pipeline expects.
      if (signal && signal.aborted) throw Object.assign(new Error('cancelled'), { cancelled: true });
      if (e && e.timedOut) {
        // Per-attempt timeout: retry once, then fail over.
        lastErr = new Error('google translate: attempt timed out after 15s');
        resp = null;
        if (timeoutRetries >= 1) break;
        timeoutRetries++;
        continue;
      }
      if (e && e.name === 'TypeError') {
        // CORS/permission never clears on retry — fail over at once.
        if (isCorsTypeError(e)) {
          throw new Error('google translate: blocked by browser permissions (CORS/host permission)');
        }
        // Other network errors: one retry after 1.5s (transient), then fail over.
        lastErr = new Error(`google translate: network error (${classifyTypeError(e)}) — ${String(e.message || e).slice(0, 120)}`);
        resp = null;
        if (networkRetries >= 1) break;
        networkRetries++;
        const rem = remainingMs(deadlineAt);
        if (rem <= 0) break;
        tlog(plainRetryLine('google', attempt + 1, delays.length, 'network', 1500));
        await sleepAbortable(Math.min(1500, rem), signal);
        continue;
      }
      lastErr = e;
      resp = null;
    }
    // Redirect check BEFORE the ok break (Tier 2, audit L5): fetch
    // follows redirects, so a consent/block page arrives ok+redirected
    // and the old order never reached this throw — it fell through to
    // an "unreadable reply" parse error instead.
    if (resp && resp.redirected) {
      throw new Error(`google translate: redirected to ${redirectTarget(resp.url)}`);
    }
    if (resp && resp.ok) break;
    if (resp) logRateLimitHeaders(resp, 'google');
    const status = resp ? resp.status : null;
    if (status === 429) {
      consecutive429++;
      if (consecutive429 >= 2) {
        tlog('  Google rate-limited twice in a row — failing over at once.');
        break;
      }
      const ra = retryAfterMs(resp);
      if (ra == null) tlog('  Google rate-limited (429), no wait time given.');
    } else {
      consecutive429 = 0;
    }
    if (status === 408) {
      // 408 like 503: retry once after the fixed delay, then fail over.
      tlog('  Google timed out (408).');
      if (retries408 >= 1) break;
      retries408++;
    }
    const retryable = !resp || status === 429 || status === 408 || status >= 500;
    if (!retryable || attempt === delays.length) break;
    // Retry-After first: on a 429 the server tells us how long to wait.
    // Use its number (no jitter — it is the server's own instruction).
    // Longer than RETRY_AFTER_MAX_MS means the backend is down for a
    // while, so break out at once and let the caller fail over to Google
    // instead of burning the budget waiting.
    let wait;
    if (resp && resp.status === 429) {
      const ra = retryAfterMs(resp);
      if (ra != null && ra > RETRY_AFTER_MAX_MS) {
        typeof tlog === 'function' && tlog(`  Google asked to wait ${(ra / 1000).toFixed(1)}s — too long, failing over instead.`);
        break;
      }
      if (ra != null) wait = ra;
    }
    if (wait == null) {
      // Jitter (0–800ms, random) spreads retries out so simultaneous
      // retries don't re-hit the endpoint in lockstep. 800ms is an
      // arbitrary spread, not a measured value — verify.
      wait = delays[attempt] + Math.random() * 800;
    }
    // Cap the backoff at the remaining budget; nothing left means fail
    // over at once instead of sleeping.
    const rem = remainingMs(deadlineAt);
    if (rem <= 0) break;
    wait = Math.min(wait, rem);
    typeof tlog === 'function' && tlog(plainRetryLine('google', attempt + 1, delays.length, resp ? resp.status : 'network', Math.round(wait)));
    await sleepAbortable(wait, signal);
    resp = null;
  }
  if (!resp) throw lastErr || new Error('google translate: network error — no response');
  if (!resp.ok) {
    const body = await readBodyBudgeted(resp, deadlineAt).catch(() => '');
    const slice = body.slice(0, 160);
    if (resp.status === 429) {
      throw new Error(`google translate: HTTP 429 after retries (unofficial endpoint — Google is rate-limiting right now; wait a few minutes)${slice ? ' — ' + slice : ''}`);
    }
    if (resp.status >= 500) {
      throw new Error(`google translate: HTTP ${resp.status} after retries (server error)${slice ? ' — ' + slice : ''}`);
    }
    const mapped = mapHttpStatus(resp.status, 'google translate');
    // 400 / 414: the request itself is the problem, not the server.
    throw new Error(`${mapped || `google translate: HTTP ${resp.status} after retries`}${slice ? ' — ' + slice : ''}`);
  }
  const data = await readJsonChecked(resp, 'google translate', deadlineAt);
  return parse(data);
}

async function googleOne(t, src, dst, signal, deadlineAt) {
  // Never send a GET the URL cannot hold: a very long q= comes back 414,
  // which is not rate-limiting and cannot be fixed by retrying.
  if (encodeURIComponent(t).length > 6000) {
    // Marked so googlePerText can collect it and finish the other
    // bubbles first (Tier 2, audit L4): one over-long narration box
    // must not kill the page before the rest are translated. The
    // bubble itself is never split (one box = one request, settled)
    // and no unverified gtx POST is attempted; failover's POST
    // backend (Gemini/LM Studio) takes just this bubble.
    const err = new Error('google translate: text too long for Google URL — failing over to a POST backend');
    err.tooLongForGoogle = true;
    throw err;
  }
  // Same URL as before the 2.3.62 batch, and parseGtxTranslation joins
  // the sentence segments exactly as the old parse did.
  return googleRequest(googleUrl(t, src, dst), parseGtxTranslation, signal, deadlineAt);
}

// One request per text, in order — the Google path (reverted 2026-11-26,
// James; see googleFree). Sequential, not pooled: each googleOne carries
// its own retry loop, so a pool would only add abort-sharing complexity.
// Per-bubble budget (Tier 1 item 18): each bubble gets its OWN deadline —
// the run deadline, or 15s from now, whichever is sooner. The old code
// passed one absolute deadline (the 15s primary cap) to every bubble, so
// a many-bubble page exhausted the cap partway through and later bubbles
// failed even though Google was healthy. 15s is not a new number: it is
// the per-attempt timeout googleRequest/fetchAttempt already grant a
// single request (min(remaining, 15000)), so one bubble keeps exactly the
// retry behaviour it had — including a dead Google failing the first
// bubble in ~15s and leaving the rest of the budget for failover. The
// run deadline itself is NEVER extended (the min() below), so the run
// stays bounded by the overall 30s budget; a page needing more than
// that still times out and fails over with at least the reserved slice
// (FAILOVER_RESERVE_MS in translateBlocks), not whatever remains.
const GOOGLE_PER_BUBBLE_MS = 15000;
async function googlePerText(texts, src, dst, signal, deadlineAt) {
  const out = new Array(texts.length);
  const tooLong = [];
  // Per-bubble isolation (James baramangaonline 06-04, 2026-12-30):
  // one bubble timing out / failing must not skip the rest of the
  // picture. Collect the failed indices and keep translating the
  // remaining bubbles inside the same overall deadline; the throw
  // at the end carries every finished bubble as partial salvage,
  // so failover (or the partial render) redoes/renders around
  // only the bad ones. Backend-wide failures (rate limit,
  // forbidden, CORS) stop the walk instead: hammering a limited
  // endpoint bubble by bubble only deepens the limit, and the
  // un-tried tail joins the bad set for failover.
  const failed = [];
  let firstErr = null;
  for (let i = 0; i < texts.length; i++) {
    const bubbleDeadlineAt = deadlineAt == null ? null : Math.min(deadlineAt, Date.now() + GOOGLE_PER_BUBBLE_MS);
    try {
      out[i] = await googleOne(texts[i], src, dst, signal, bubbleDeadlineAt);
    } catch (e) {
      if (e && e.tooLongForGoogle) {
        // Skip-and-collect (L4): finish the remaining bubbles, then
        // throw once with every over-long index for subset failover.
        tooLong.push(i);
        out[i] = texts[i]; // placeholder, overwritten by failover
        continue;
      }
      if ((e && e.cancelled) || (signal && signal.aborted)) throw e;
      failed.push(i);
      out[i] = texts[i]; // placeholder, overwritten by failover/partial
      if (!firstErr) firstErr = e;
      const msg = String((e && e.message) || e);
      if (/HTTP 429|rate-limit|HTTP 403|forbidden|CORS|blocked by browser/i.test(msg)) {
        for (let k = i + 1; k < texts.length; k++) { failed.push(k); out[k] = texts[k]; }
        break;
      }
    }
  }
  if (failed.length || tooLong.length) {
    const badIndices = [...new Set([...tooLong, ...failed])].sort((a, b) => a - b);
    const err = firstErr || new Error(`google translate: ${tooLong.length} text(s) too long for Google URL — failing over to a POST backend`);
    err.partial = { results: out, badIndices };
    throw err;
  }
  return out;
}

// Gemini (Google AI Studio, free tier): gemini-3.5-flash-lite, 500 requests
// a day. One batched request for all texts — the same JSON-array contract as
// LM Studio, so entries stay aligned. The prompt is the manga-aware one
// proven in the 2026-11-21 six-line test (3.5-flash-lite: 1 right, 5 half,
// 0 wrong; it reads sound effects as sounds, never as names). 3.6-flash
// scored better (3 right, 3 half) but its free tier is 20 requests a day,
// so it cannot serve the extension.
const GEMINI_MODEL = 'gemini-3.5-flash-lite';
const GEMINI_API_URL = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`;

// The prompt, exported so the harness can check it. `texts` ride as a JSON
// array (OCR text can contain newlines/quotes, so line-based framing would
// shift entries) and the model must answer with a JSON array of the same
// length, in the same order.
export function geminiPrompt(texts, settings) {
  const n = texts.length;
  const from = settings.sourceLang && settings.sourceLang !== 'auto'
    ? ' from ' + langName(settings.sourceLang) : '';
  const to = langName(settings.targetLang);
  const srcName = settings.sourceLang && settings.sourceLang !== 'auto'
    ? langName(settings.sourceLang) : 'source-language';
  return 'Translate the following ' + n + ' manga text(s)' + from + ' to ' + to +
    '. These are dialogue and sound effects from a manga. ' +
    'Translate sound effects as ' + to + ' onomatopoeia that match the sound. ' +
    'Panting and gasping are heavy breathing, not laughing. ' +
    'Reply with ONLY a JSON array of ' + n +
    ' translated strings, in the same order, no explanations, no code fences. ' +
    'Output entirely in ' + to + '. ' +
    'Do not leave any ' + srcName + ' characters, kana, or romanization in the output.' +
    '\n' + JSON.stringify(texts);
}

// Parse a generateContent reply body into the N translations. The model
// answer is a string that may itself be JSON, may be code-fenced, or may
// carry prose — so the array is extracted with the same brace-balance scan
// as the LM Studio path. A length mismatch is an error, never a zip:
// silently pairing the wrong strings paints plausible nonsense into
// speech bubbles.
export function parseGeminiBody(bodyText, expected) {
  const text = bodyText === null || bodyText === undefined ? '' : String(bodyText);
  if (!text.trim()) {
    throw new Error('Gemini reply was empty.');
  }
  let data = null;
  try { data = JSON.parse(text); } catch { data = null; }
  if (data !== null) {
    // An error envelope ({error:{code,message,status,details}}) is
    // surfaced first, before the candidates logic — otherwise its
    // message is lost behind "no text" / "not a JSON array".
    if (data.error && typeof data.error === 'object') {
      const e = data.error;
      const retry = Array.isArray(e.details)
        ? e.details.find(d => d && d['@type'] === 'google.rpc.RetryInfo' && d.retryDelay) : null;
      throw new Error(`gemini: ${e.status || e.code || ''} ${e.message || ''}`.trim() +
        (retry ? ` (retry after ${retry.retryDelay})` : ''));
    }
    // A bare JSON array is the answer itself.
    if (Array.isArray(data)) return geminiNormalizeTranslations(data, expected);
    // A generateContent envelope: pull the model's text out of it.
    const parts = data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts;
    const answer = Array.isArray(parts)
      ? parts.map(p => (p && typeof p.text === 'string' ? p.text : '')).join('')
      : null;
    if (answer === null || answer.trim() === '') {
      const cand = data.candidates && data.candidates[0];
      const why = (cand && cand.finishReason) || (data.promptFeedback && data.promptFeedback.blockReason) || '';
      // Map the reason: SAFETY/RECITATION is a block (fail over at
      // once); MAX_TOKENS is a reply that was cut off (do not retry the
      // same prompt). The raw reason stays in the message for the log.
      if (why === 'SAFETY' || why === 'RECITATION') {
        throw new Error(`Gemini blocked this content (${why}).`);
      }
      if (why === 'MAX_TOKENS') {
        throw new Error(`Gemini reply too long (${why}) — failing over.`);
      }
      throw new Error('Gemini returned no text' + (why ? ` (${why})` : '') + '.');
    }
    try {
      const parsed = JSON.parse(answer);
      if (Array.isArray(parsed)) return geminiNormalizeTranslations(parsed, expected);
    } catch { /* fall through to the scan */ }
    const found = lmExtractJsonArray(answer, expected);
    if (found && Array.isArray(found.parsed)) return geminiNormalizeTranslations(found.parsed, expected);
    throw new Error('Gemini reply was not a JSON array of ' + expected + ' translated strings.');
  }
  // Not JSON at all: a raw completion that wrapped the array in prose or a
  // code fence.
  const found = lmExtractJsonArray(text, expected);
  if (found && Array.isArray(found.parsed)) return geminiNormalizeTranslations(found.parsed, expected);
  throw new Error('Gemini reply was not valid JSON. Expected a JSON array of ' + expected + ' translated strings.');
}

function geminiNormalizeTranslations(list, expected) {
  if (!Array.isArray(list)) {
    throw new Error('Gemini reply has no translations array. Expected a JSON array of ' + expected + ' translated strings.');
  }
  if (typeof expected === 'number' && list.length !== expected) {
    // Count mismatch earns the same one second chance as a guard
    // failure (James baramangaonline 06-04, 2026-12-30: 10 for 11
    // went straight to Google, which timed out, and the picture
    // was skipped). The retry prompt names both counts; pairing
    // is still refused — which bubble is missing is unknowable.
    const err = new Error('Gemini returned ' + list.length + ' translation(s) for ' + expected +
      ' source line(s) — refusing to pair them, because shifted entries would paint the wrong text into the wrong bubble.');
    err.guardFailure = true;
    err.countMismatch = { got: list.length, expected };
    err.guardWhy = `returned ${list.length} translation(s) for ${expected} source line(s)`;
    err.guardBadCount = expected;
    throw err;
  }
  return normalizeTranslationEntries(list, 'Gemini');
}

// Entries must be strings (2026-12-14 audit M3). A model answering with
// an array of objects ([{"text":"…"}, …], a common LLM shape), nested
// arrays, numbers or booleans used to String() into "[object Object]" /
// "123" / "true", pass every check, render into bubbles and cache. A
// non-string entry is a bad reply: reject the batch. The error carries
// the guard-failure marker so Gemini earns its one second chance with a
// correction note and LM Studio fails over, exactly like untranslated
// output. null/undefined stay '' — the source-language guard then treats
// the entry as an empty translation on the same path.
function normalizeTranslationEntries(list, label) {
  return list.map((v) => {
    if (typeof v === 'string') return v;
    if (v === null || v === undefined) return '';
    const err = new Error(label + ' returned a non-string translation entry (' +
      (Array.isArray(v) ? 'array' : typeof v) + ') — refusing to render it.');
    err.guardFailure = true;
    err.guardWhy = 'non-string entry in the reply array';
    err.guardBadCount = list.filter(x => x !== null && x !== undefined && typeof x !== 'string').length;
    throw err;
  });
}

// Minimum remaining budget (ms) worth spending on a Gemini second chance.
// A normal Gemini reply takes ~1–3s (measured 2026-11-26: 955–2701ms),
// so with less than 2s left the retry cannot usefully complete — the
// informative guard error is more useful to failover than a doomed retry
// that would surface a timeout error instead.
const GEMINI_GUARD_RETRY_MIN_MS = 2000;

// Second-chance prompt: the first reply failed the source-language guard
// (it came back in the source language). Reuse the normal prompt — no
// duplicated builder — and add a correction note AFTER the texts, the last
// thing the model reads, naming what went wrong so the retry is not a
// blind repeat.
export function geminiCountRetryPrompt(texts, settings, mismatch) {
  return geminiPrompt(texts, settings) +
    `\nYour previous reply had ${mismatch.got} string(s) for ${mismatch.expected} text(s). ` +
    `Reply with a JSON array of exactly ${mismatch.expected} translated strings, one per input text, in the same order. ` +
    'Do not merge, split, drop, or add any string.';
}

export function geminiRetryPrompt(texts, settings, guardWhy) {
  const to = langName(settings.targetLang);
  return geminiPrompt(texts, settings) +
    '\nYour previous reply was still in the source language' +
    (guardWhy ? ' (' + guardWhy + ')' : '') +
    '. Translate every string into ' + to + ' this time — do not return any source-language text.';
}

async function gemini(texts, settings, signal, deadlineAt, promptOverride = null, guardRetried = false) {
  const key = (settings.geminiApiKey || '').trim();
  if (!key) throw new Error('gemini: API key not set — add it in Settings');
  // promptOverride / guardRetried are the second-chance path (below): a
  // retry after a guard failure re-enters here with the correction prompt
  // and guardRetried=true, so it can only happen once.
  const body = JSON.stringify({
    contents: [{ parts: [{ text: promptOverride || geminiPrompt(texts, settings) }] }],
    generationConfig: { temperature: 0 },
  });
  // Like the Google path: one throttled call (429/5xx) must not kill
  // the whole page. Retry with exponential backoff + jitter. 4xx are client
  // errors (bad key, unknown model) and are not retried.
  // 3 tries only (James 2026-11-26 — the old 10s third delay is gone):
  // waits are 1500+4000 = 5.5s max, plus jitter (~7.1s). Every backoff
  // is capped at the remaining budget, like lmStudioFetch
  // (Math.min(wait, remaining)); when nothing remains the loop breaks
  // out and fails over instead of sleeping. TODO: the 1500/4000 values
  // are copied verbatim from Google with no Gemini-specific basis — verify.
  // Gemini's 429 wait lives in the BODY (details[].RetryInfo.retryDelay
  // and the "Please retry in Ns" tail), not the Retry-After header — the
  // header is read too, and the largest wait wins (capped at 4000ms).
  const delays = [1500, 4000];
  let resp = null, lastErr = null, lastBodyText = '', lastParsed = null;
  let timeoutRetries = 0, networkRetries = 0, retries408 = 0, retries504 = 0, consecutive503NoRA = 0;
  let mixedQuotaRetried = false; // M6 below: one bounded retry for a PerDay+PerMinute 429
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    const remaining = remainingMs(deadlineAt);
    if (remaining <= 0) { lastErr = lastErr || new Error('gemini: translate timed out'); break; }
    try {
      resp = await fetchAttempt(GEMINI_API_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': key,
        },
        body,
      }, signal, Math.min(remaining, 15000));
    } catch (e) {
      if (signal && signal.aborted) throw Object.assign(new Error('cancelled'), { cancelled: true });
      if (e && e.timedOut) {
        lastErr = new Error('gemini: attempt timed out after 15s');
        resp = null;
        if (timeoutRetries >= 1) break;
        timeoutRetries++;
        continue;
      }
      if (e && e.name === 'TypeError') {
        if (isCorsTypeError(e)) {
          throw new Error('gemini: blocked by browser permissions (CORS/host permission)');
        }
        lastErr = new Error(`gemini: network error (${classifyTypeError(e)}) — ${String(e.message || e).slice(0, 120)}`);
        resp = null;
        if (networkRetries >= 1) break;
        networkRetries++;
        const rem = remainingMs(deadlineAt);
        if (rem <= 0) break;
        tlog(plainRetryLine('gemini', attempt + 1, delays.length, 'network', 1500));
        await sleepAbortable(Math.min(1500, rem), signal);
        continue;
      }
      lastErr = e;
      resp = null;
    }
    if (resp && resp.redirected) {
      throw new Error(`gemini: redirected to ${redirectTarget(resp.url)}`);
    }
    if (resp && resp.ok) break;
    if (resp) logRateLimitHeaders(resp, 'gemini');
    const status = resp ? resp.status : null;
    let wait = null;
    if (resp && !resp.ok) {
      // Read the error body once per attempt: it carries the status,
      // the RetryInfo/QuotaFailure details and the message tail.
      // Bounded by the remaining budget (readBodyBudgeted): a trickling
      // error body must not stall the retry loop past the deadline.
      lastBodyText = await readBodyBudgeted(resp, deadlineAt).catch(() => '');
      lastParsed = parseErrorBody(lastBodyText);
      if (status === 429) {
        // Daily quota vs per-minute throttle (Tier 2 L12, re-audit M6).
        // UNPROVEN SHAPE: no live daily-exhausted body has been captured,
        // so quotaValue's meaning is inferred, not verified. The L12
        // rule required a PerDay violation with quotaValue 0 — but
        // quotaValue most plausibly IS the limit (e.g. 500/day), with
        // usage over it; 0 would then mean "no allowance at all" (model
        // outside the free tier), and real daily exhaustion (non-zero
        // limit) was misread as per-minute: retry waits burned on
        // every page, all day, before Google took over. Safe direction:
        // a PerDay violation on a 429 is itself the daily proof,
        // whatever quotaValue says — QuotaFailure lists VIOLATED
        // quotas, so a PerDay entry means that quota was exceeded.
        //   PerDay only          -> daily, fail over at once, no wait.
        //   PerDay + PerMinute   -> ambiguous only if the API ever lists
        //     a non-violated daily quota alongside a minute throttle
        //     (the L12 invented shape). One bounded retry (the normal
        //     wait, capped at RETRY_AFTER_MAX_MS) covers that; if the
        //     retry also 429s with PerDay present, it is daily — no
        //     second wait. Worst case for true daily exhaustion in
        //     this shape is one capped wait per page, not the full
        //     backoff ladder. A retryDelay past the cap, or no retry
        //     left, also classifies daily: failover happens either
        //     way, so the label costs nothing.
        //   PerMinute only / none -> ordinary throttle, retry as before.
        // The classification is logged with the quotaValues seen, so a
        // real exhausted-key body in the diag log settles the shape.
        let perDayValues = [], perMinute = false;
        // Largest of header / body RetryInfo / message tail wins.
        const cands = [retryAfterMs(resp)];
        try {
          const data = JSON.parse(lastBodyText);
          const details = (data && data.error && data.error.details) || [];
          for (const d of details) {
            if (d && d['@type'] === 'google.rpc.QuotaFailure' && Array.isArray(d.violations)) {
              for (const v of d.violations) {
                if (!v) continue;
                const id = `${v.quotaId || ''} ${v.quotaMetric || ''}`;
                if (/PerDay/i.test(id)) perDayValues.push(String(v.quotaValue ?? '?'));
                if (/PerMinute/i.test(id)) perMinute = true;
              }
            }
            if (d && d['@type'] === 'google.rpc.RetryInfo' && d.retryDelay) {
              const ms = parseRetryDelaySeconds(d.retryDelay);
              if (ms != null) cands.push(ms);
            }
          }
        } catch {}
        const tail = lastBodyText.match(/Please retry in\s+(\d+(?:\.\d+)?)\s*s/i);
        if (tail) cands.push(Number(tail[1]) * 1000);
        const found = cands.filter(v => v != null);
        if (found.length) wait = Math.max(...found);
        if (perDayValues.length) {
          const seen = `PerDay quotaValue=${perDayValues.join(',')}${perMinute ? ' + PerMinute' : ' only'}`;
          const daily = !perMinute || mixedQuotaRetried ||
            attempt === delays.length || (wait != null && wait > RETRY_AFTER_MAX_MS);
          if (daily) {
            tlog(`  Gemini 429 quota: ${seen} — daily quota used up, failing over without retry.`);
            throw new Error('gemini: Gemini daily quota used up (resets midnight Pacific)');
          }
          mixedQuotaRetried = true;
          tlog(`  Gemini 429 quota: ${seen} — one bounded retry; daily if PerDay repeats.`);
        } else if (perMinute) {
          tlog('  Gemini 429 quota: PerMinute only — per-minute throttle, retrying.');
        }
        if (wait != null && wait > RETRY_AFTER_MAX_MS) {
          tlog(`  Gemini asked to wait ${(wait / 1000).toFixed(1)}s — too long, failing over instead.`);
          break;
        }
      }
      if (status === 504) {
        tlog('  Gemini timed out (504).');
        if (retries504 >= 1) break;
        retries504++;
      }
      if (status === 503) {
        const ra = retryAfterMs(resp);
        if (ra == null) {
          consecutive503NoRA++;
          if (consecutive503NoRA >= 2) {
            tlog('  Gemini server error twice (503) — failing over at once.');
            break;
          }
        } else consecutive503NoRA = 0;
      }
      if (status === 408) {
        tlog('  Gemini timed out (408).');
        if (retries408 >= 1) break;
        retries408++;
      }
    }
    const retryable = !resp || status === 429 || status === 408 || status >= 500;
    if (!retryable || attempt === delays.length) break;
    if (wait == null) wait = delays[attempt] + Math.random() * 800;
    const rem = remainingMs(deadlineAt);
    if (rem <= 0) break;
    wait = Math.min(wait, rem);
    typeof tlog === 'function' && tlog(plainRetryLine('gemini', attempt + 1, delays.length, resp ? resp.status : 'network', Math.round(wait)));
    await sleepAbortable(wait, signal);
    resp = null;
  }
  if (!resp) throw lastErr || new Error('gemini: network error — no response');
  if (!resp.ok) {
    const msg = (lastParsed && lastParsed.message) || '';
    const statusWord = resp.status === 503 ? 'overloaded' : resp.status === 500 ? 'internal' : resp.status === 504 ? 'deadline exceeded' : '';
    if (resp.status === 400 && /token|too long|too large|INVALID_ARGUMENT/i.test(msg)) {
      throw new Error('gemini: prompt too long — failing over');
    }
    if (resp.status === 401 || /API key not valid/i.test(msg)) {
      throw new Error('gemini: Gemini key invalid — check Settings');
    }
    if (resp.status === 404) {
      throw new Error('gemini: model not found — the model ID may be retired, update the extension');
    }
    if (resp.status === 403 && /leaked/i.test(msg)) {
      throw new Error('gemini: key reported leaked, make a new key');
    }
    const mapped = mapHttpStatus(resp.status, 'gemini');
    const slice = (msg || lastBodyText).slice(0, 160);
    throw new Error(`${mapped || `gemini: HTTP ${resp.status} after retries`}${statusWord ? ` (${statusWord})` : ''}${lastParsed && lastParsed.status ? ` (${lastParsed.status})` : ''}${slice ? ' — ' + slice : ''}`);
  }
  const bodyText = await readBodyBudgeted(resp, deadlineAt);
  // usageMetadata (prompt/output tokens) is diagnostic only — log it
  // when the free tier returns it; never fail on its absence.
  try {
    const meta = JSON.parse(bodyText).usageMetadata;
    if (meta) tlog(`  Gemini used ${meta.promptTokenCount ?? '?'} prompt + ${meta.candidatesTokenCount ?? '?'} output tokens.`);
  } catch {}
  // Parse inside the guard try below: a non-string entry rejection
  // carries the guard-failure marker (normalizeTranslationEntries) and
  // must earn the same second chance as untranslated output.
  // 2.3.28: Gemini sometimes ignores the prompt and echoes the source
  // language (James, 2026-11-23: Japanese out when the target is
  // Traditional Chinese). A "translation" that is still Japanese is a
  // failure, not a result — throw so translateBlocks fails over to the
  // next backend instead of caching and rendering Japanese as if it
  // were translated. Shared guard (see checkSourceLanguageOutput):
  // kana in the output, identity with the source, or an empty entry
  // for a non-empty source all fail the batch.
  // Second chance (James, 2026-11-26): the prompt already says "do not
  // return the source language", but Gemini sometimes does anyway — so
  // one guard failure earns ONE retry with a correction note naming
  // what went wrong, before translateBlocks fails over to Google. Only
  // a guard failure retries here: HTTP 429/5xx/timeout keep their own
  // retry loop above and never reach this catch. A second guard failure
  // throws as before (guardRetried=true blocks a third try).
  try {
    const out = parseGeminiBody(bodyText, texts.length);
    return applySourceLanguageGuard(out, texts, settings, 'gemini');
  } catch (e) {
    // Second chance follows the Debug "Drop untranslated text" switch
    // (James, 2026-11-26): ON, one guard failure earns a retry with a
    // correction note; OFF, no retry — and the guard itself is off then,
    // so a guard failure cannot reach here.
    if (e && e.guardFailure && !guardRetried && (dropUntranslated(settings) || e.countMismatch)) {
      const rem = remainingMs(deadlineAt);
      if (rem <= GEMINI_GUARD_RETRY_MIN_MS) {
        tlog(`  Gemini returned untranslated text (${e.guardWhy}) but only ${Math.max(0, Math.round(rem))}ms remain — failing over instead of retrying.`);
        throw e;
      }
      const retryPromptFor = (useTexts) => e.countMismatch
        ? geminiCountRetryPrompt(useTexts, settings, e.countMismatch)
        : geminiRetryPrompt(useTexts, settings, e.guardWhy);
      // Bad-boxes-only second chance (James, 2026-12-17): a per-entry
      // guard failure with some good bubbles retries ONLY the bad
      // source texts — output tokens (the latency) drop to the bad
      // subset, and finished bubbles cannot be broken by the retry.
      // All-bad, batch-level, and parse failures (no indices) keep
      // the full-batch retry.
      const badIdx = (Array.isArray(e.guardBadIndices) ? e.guardBadIndices : [])
        .filter(i => Number.isInteger(i) && i >= 0 && i < texts.length);
      const badOnly = !e.guardBatchLevel && Array.isArray(e.guardOut) &&
        e.guardOut.length === texts.length &&
        badIdx.length > 0 && badIdx.length < texts.length;
      if (!badOnly) {
        tlog(`  Gemini ${e.countMismatch ? 'count mismatch' : 'returned untranslated text'} (${e.guardWhy}) — second chance: retrying once with a correction.`);
        return gemini(texts, settings, signal, deadlineAt, retryPromptFor(texts), true);
      }
      tlog(`  Gemini returned untranslated text (${e.guardWhy}) — second chance: retrying ${badIdx.length} bad bubble(s) only.`);
      const badTexts = badIdx.map(i => texts[i]);
      let retryOut;
      try {
        retryOut = await gemini(badTexts, settings, signal, deadlineAt,
          retryPromptFor(badTexts), true);
      } catch (e2) {
        // Cancellation is not a retry failure to salvage around.
        if ((signal && signal.aborted) || (e2 && e2.cancelled)) throw e2;
        if (e2 && e2.guardFailure && Array.isArray(e2.guardOut) &&
            e2.guardOut.length === badTexts.length) {
          // Still bad (maybe partly fixed): merge what came back and
          // re-guard the merged batch — the throw carries a partial
          // over the merged output, so salvage keeps every good
          // bubble (including any the retry fixed) and Google redoes
          // only the remaining bad ones.
          const merged = e.guardOut.slice();
          badIdx.forEach((idx, j) => { merged[idx] = e2.guardOut[j]; });
          return applySourceLanguageGuard(merged, texts, settings, 'gemini');
        }
        // Retry transport/parse failure: keep the first reply's good
        // bubbles — rethrow the original guard error, whose partial
        // lets failover redo only the bad subset instead of the page.
        tlog(`  Gemini second chance failed (${String((e2 && e2.message) || e2).slice(0, 80)}) — keeping finished bubbles, Google redoes the bad ones.`);
        throw e;
      }
      const merged = e.guardOut.slice();
      badIdx.forEach((idx, j) => { merged[idx] = retryOut[j]; });
      // Re-guard the merged batch: the subset passed alone, but batch
      // checks (variant totals, prose share) only see the whole page.
      return applySourceLanguageGuard(merged, texts, settings, 'gemini');
    }
    throw e;
  }
}


// Probe helper (Settings connection checks): one 10s-timed request, retried
// once on 429/5xx after ~1.5s. Returns { resp, bodyText } with the body
// already read inside the same 10s bound. An AbortError is a timeout, not
// "server down" — it throws a distinct timed-out error the caller surfaces.
// retry429=false for quota'd backends (Gemini): a 429 there means the
// quota window is exhausted, so an immediate retry just burns another
// request against it and discards the Retry-After the first answer
// carried. 5xx/network still retry once. LM Studio (local, no quota)
// keeps the 429 retry.
async function probeRequest(makeRequest, { retry429 = true } = {}) {
  let lastErr = null;
  for (let attempt = 0; attempt <= 1; attempt++) {
    if (attempt > 0) await sleep(1500);
    const ctrl = new AbortController();
    const deadlineAt = Date.now() + 10000;
    const timer = setTimeout(() => { try { ctrl.abort(); } catch {} }, 10000);
    try {
      const resp = await makeRequest(ctrl.signal);
      if (!resp.ok && attempt === 0 && ((retry429 && resp.status === 429) || resp.status >= 500)) {
        lastErr = new Error('HTTP ' + resp.status);
        continue;
      }
      // Read the body INSIDE the 10s bound (2026-12-14 audit M4): the
      // timer used to clear when the headers arrived and the caller's
      // resp.text() then hung unbounded on a trickling body, leaving
      // Settings stuck on "checking…". A body that outlives the bound
      // is the same probe timeout as a hung request. A plain read error
      // stays best-effort '' as before.
      let bodyText;
      try {
        bodyText = await readBodyBudgeted(resp, deadlineAt);
      } catch (e) {
        if (e && e.bodyTimedOut) {
          try { ctrl.abort(); } catch {}
          const t = new Error('timed out after 10s — server is slow or stuck');
          t.probeTimeout = true;
          throw t;
        }
        bodyText = '';
      }
      return { resp, bodyText };
    } catch (e) {
      // A body-read timeout already carries the probe-timeout shape;
      // surface it at once instead of retrying into a second 10s wait.
      if (e && e.probeTimeout) throw e;
      if (e && e.name === 'AbortError') {
        const t = new Error('timed out after 10s — server is slow or stuck');
        t.probeTimeout = true;
        throw t;
      }
      lastErr = e;
      if (attempt === 1) throw e;
    } finally { clearTimeout(timer); }
  }
  throw lastErr || new Error('probe failed');
}

// "Rate-limited — try again in <N>s" from a probe response, or null.
function probeRateLimitSeconds(resp, bodyText) {
  const cands = [retryAfterMsAny(resp)];
  try {
    const data = JSON.parse(bodyText || '');
    const details = (data && data.error && data.error.details) || [];
    for (const d of details) {
      if (d && d['@type'] === 'google.rpc.RetryInfo' && d.retryDelay) {
        const ms = parseRetryDelaySeconds(d.retryDelay);
        if (ms != null) cands.push(ms);
      }
    }
  } catch {}
  const tail = String(bodyText || '').match(/Please retry in\s+(\d+(?:\.\d+)?)\s*s/i);
  if (tail) cands.push(Number(tail[1]) * 1000);
  const found = cands.filter(v => v != null);
  if (!found.length) return null;
  return Math.max(1, Math.ceil(Math.max(...found) / 1000));
}

export async function checkGemini(settings) {
  const key = (settings.geminiApiKey || '').trim();
  if (!key) return { ok: false, error: 'API key not set' };
  try {
    // Minimal real call: one tiny generation. A 200 proves key+network.
    // 10s timeout (probeRequest): fetch() has no built-in timeout, so a
    // timer + AbortController is the only bound. 10s is an app-chosen UX
    // bound (a one-word probe should answer in ~1s), not a server SLA.
    const { resp, bodyText } = await probeRequest((signal) => fetch(GEMINI_API_URL, {
      method: 'POST',
      signal,
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': key,
      },
      body: JSON.stringify({
        contents: [{ parts: [{ text: 'Say OK.' }] }],
        generationConfig: { temperature: 0 },
      }),
      // No 429 retry: quota exhausted, respect it (see probeRequest).
    }), { retry429: false });
    if (!resp.ok) {
      const parsed = parseErrorBody(bodyText);
      if (resp.status === 429) {
        const secs = probeRateLimitSeconds(resp, bodyText);
        return { ok: false, error: secs != null ? `Rate-limited — try again in ${secs}s` : 'Rate-limited — try again shortly' };
      }
      if (resp.status === 401 || /API key not valid/i.test(parsed.message || '')) return { ok: false, error: 'Gemini key invalid — check Settings' };
      if (resp.status === 404) return { ok: false, error: 'model not found — the model ID may be retired, update the extension' };
      if (resp.status === 403 && /leaked/i.test(parsed.message || '')) return { ok: false, error: 'key reported leaked, make a new key' };
      const mapped = mapHttpStatus(resp.status, 'gemini');
      return { ok: false, error: `${mapped || `HTTP ${resp.status}`}${parsed.message ? ' — ' + parsed.message.slice(0, 120) : bodyText ? ' — ' + bodyText.slice(0, 120) : ''}` };
    }
    // Validate the 200 body: a 200 with no candidates is not "connected".
    let hasText = false;
    try {
      const data = JSON.parse(bodyText);
      if (data && data.error) return { ok: false, error: `gemini: ${data.error.status || ''} ${data.error.message || ''}`.trim() };
      const parts = data && data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts;
      hasText = Array.isArray(parts) && parts.some(p => p && typeof p.text === 'string' && p.text.trim());
    } catch { hasText = false; }
    if (!hasText) return { ok: false, error: 'connected, but the reply had no text (no candidates) — try again' };
    return { ok: true, detail: 'connected — key accepted' };
  } catch (e) {
    if (e && e.probeTimeout) return { ok: false, error: e.message };
    return { ok: false, error: 'network error — ' + String(e).slice(0, 120) };
  }
}

function lmStudioBase(settings) {
  // Trim, and a blank/whitespace-only value falls back to the default
  // (same rule Settings saves with) instead of becoming an invalid
  // relative URL now that invalid URLs error distinctly.
  const raw = (settings.lmStudioUrl || '').trim();
  return (raw || 'http://127.0.0.1:1234').replace(/\/+$/, '');
}

// Has the user ever actually configured LM Studio? (Tier 2, audit L7;
// residual re-audit L8.) The settings defaults always carry a URL/API
// flavour, so "configured" cannot mean "fields present". Real signals:
// a remembered model id (only a successful connection check /
// discovery writes one), a server key, a non-default URL, or the
// non-default API flavour. A user who picked LM Studio as their
// PRIMARY backend is unaffected — this only gates LM Studio as the
// Google-primary failover alternate, where trying a never-configured
// 127.0.0.1:1234 on a phone burned ~7-15s of connection-refused
// retries before the run could fail.
// RESIDUAL (L8, accepted): settings has NO explicit failover-backend
// choice (backendFailover is the drop-untranslated switch; failover
// itself is always on), and localhost host access is manifest-covered
// (no grant signal — see ensureLmStudioHostAccess). So a user who set
// LM Studio up purely as the alternate, kept the default URL/flavour,
// and never ran a connection check is indistinguishable here from a
// never-configured install; trying the default server for them would
// re-impose the L7 phone delay on every Google-primary user. The loss
// is therefore made non-silent instead: the no-alternate log line
// names the one-time connection check that records a model id and
// enables the alternate. A real fix needs a settings field (explicit
// alternate choice or an "LM Studio set up" flag written by Settings),
// which is outside this file.
function lmStudioConfigured(settings) {
  if ((settings.lmStudioModelId || '').trim()) return true;
  if ((settings.lmStudioKey || '').trim()) return true;
  const url = (settings.lmStudioUrl || '').trim().replace(/\/+$/, '');
  if (url && url !== 'http://127.0.0.1:1234' && url !== 'http://localhost:1234') return true;
  if (settings.lmStudioApi && settings.lmStudioApi !== 'lmstudio-v1') return true;
  return false;
}

// Which server API the user points at. The two flavours differ in path,
// request shape and reply envelope:
// 'openai': POST <url>/chat/completions with {messages, temperature, ...},
//   reply {choices:[{message:{content}}]}. LM Studio mounts this under /v1,
//   so a bare host:port URL gets /v1 added; a URL that already carries a path
//   is left alone (a non-LM-Studio server with its own mount point).
// 'lmstudio-v1': POST <server-root>/api/v1/chat with {model, input},
//   reply {output:[{type:"reasoning"|"message", content}]}. `model` is required,
//   so it is auto-detected from /api/v1/models (the /v1 prefix the URL field
//   carries is the OpenAI-compat mount; the native REST API lives at the
//   server root, so it is stripped).
function lmStudioEndpoints(settings) {
  const url = lmStudioBase(settings);
  if ((settings.lmStudioApi || 'lmstudio-v1') === 'lmstudio-v1') {
    const root = url.replace(/\/v1$/, '');
    return { chat: root + '/api/v1/chat', models: root + '/api/v1/models', label: 'LM Studio REST API v1', flavor: 'lmstudio-v1' };
  }
  const afterHost = url.replace(/^https?:\/\/[^/]+/i, '');
  const base = afterHost === '' ? url + '/v1' : url;
  return { chat: base + '/chat/completions', models: base + '/models', label: 'OpenAI-compatible', flavor: 'openai' };
}

// The native v1 API requires a `model` id on every chat request, but the
// translation flow must not interrogate the server first — it just asks the
// running model to translate. So the loaded model is learned once (from the
// connection check, or lazily on the first translation) and remembered in
// settings; later translations send a single POST. If the remembered model
// is gone (unloaded/swapped in LM Studio), the caller rediscovers once and
// retries. Prefers the native v1 shape (key + loaded_instances), falls back
// to older {id, state} shapes.
// Read an LM Studio response body inside the call deadline
// (2026-12-14 audit M4). lmStudioFetch's timer only covers until the
// headers arrive, so a server that then trickles/hangs the body used to
// stall the translate past its deadline until the caller's 60s backstop
// killed the run — no failover. Race the read against the same absolute
// deadline the fetch used (readBodyBudgeted, as Google/Gemini do) and
// surface a body timeout as the LM Studio timeout it is, so failover
// treats it like any other LM Studio stall. emptyOnError keeps the old
// best-effort '' for error/garbled bodies; a timeout always throws.
async function lmReadBody(resp, deadlineAt, emptyOnError = false) {
  try {
    return await readBodyBudgeted(resp, deadlineAt);
  } catch (e) {
    if (e && e.bodyTimedOut) throw new Error('LM Studio: translate timed out');
    if (emptyOnError) return '';
    throw e;
  }
}

async function lmStudioDiscoverModel(ep, headers, signal, deadlineAt, prevModelId = '') {
  await ensureLmStudioHostAccess(ep.models);
  let resp;
  try {
    resp = await lmStudioFetch(ep.models, { headers }, signal, 'model discovery', deadlineAt);
  } catch (e) {
    if (e && e.cancelled) throw e;
    throw new Error('LM Studio: cannot reach ' + lmSafeUrl(ep.models) + ' — is the server running?');
  }
  if (!resp.ok) throw new Error(`LM Studio: HTTP ${resp.status} from ${lmSafeUrl(ep.models)}`);
  // A garbled (non-JSON) models reply is not "no model loaded" — the
  // server answered, but its reply cannot be read.
  const modelsText = await lmReadBody(resp, deadlineAt, true);
  let data;
  try { data = JSON.parse(modelsText); } catch {
    throw new Error('LM Studio: models reply was not JSON (server answered, but garbled)');
  }
  const models = (data && (data.data || data.models)) || [];
  const loaded = models.find(m => m && Array.isArray(m.loaded_instances) && m.loaded_instances.length > 0 && (m.key || m.id))
    || models.find(m => m && m.state === 'loaded' && (m.key || m.id));
  // No loaded model: say so plainly rather than JIT-loading some arbitrary
  // downloaded model the user didn't ask for.
  if (!loaded) throw new Error('LM Studio: no model is loaded — load one in LM Studio first, then translate again');
  const id = loaded.key || loaded.id;
  // Name a model switch in the log (Tier 2, audit L8): rediscovery
  // used to overwrite the remembered model silently, so translations
  // could change model with no trace of when or to what.
  if (prevModelId && prevModelId !== id) {
    tlog(`  LM Studio model changed: ${prevModelId} → ${id} (rediscovered).`);
  }
  try {
    await updateSettingsField('lmStudioModelId', id);
  } catch { /* remembering is best-effort; the id is still returned */ }
  return id;
}

// LM Studio's OpenAI-compatible server (user hosts the model themselves).
// One batched request for all texts. The prompt follows the contract from
// jameslee0623/ComicTranslate (src/background/lensLocalEngine.js): the
// instruction is the first line, outside any JSON, then the source strings as
// a JSON array (OCR text can contain newlines/quotes, so line-based framing
// would shift entries). `texts`/`target`/`source` ride along for chat servers
// that are actually dedicated translators; a general LLM ignores them and
// obeys the prompt. temperature 0: a re-read of the same page must give the
// same translation.
function lmStudioPrompt(texts, settings) {
  const n = texts.length;
  // 'auto' is not a language: with the default source setting the prompt
  // used to say "from auto", which is nonsense to the model. Omit the
  // source clause then; the model detects it from the text.
  const from = settings.sourceLang && settings.sourceLang !== 'auto'
    ? ' from ' + langName(settings.sourceLang) : '';
  const to = langName(settings.targetLang);
  return 'Translate the following ' + n + ' text(s)' + from + ' to ' + to +
    '. Reply with ONLY a JSON array of ' + n +
    ' translated strings, in the same order, no explanations, no code fences.' +
    ' Do not analyse the text and do not think step by step: output the array' +
    ' itself as your very first characters, then stop.' +
    '\n' + JSON.stringify(texts);
}

// Map an LM Studio HTTP status to a plain message. 404/401 are the
// common local-server failures (model not loaded / route wrong / key).
function lmHttpError(status, bodyText) {
  if (status === 404) return `LM Studio: model not loaded / route not found (HTTP 404) — ${bodyText.slice(0, 160) || 'check the server URL'}`;
  if (status === 401) return `LM Studio: key rejected (HTTP 401) — ${bodyText.slice(0, 160) || 'check the server key'}`;
  return `LM Studio: HTTP ${status} — ${bodyText.slice(0, 160) || 'check the server URL'}`;
}

async function lmStudio(texts, settings, signal, deadlineMs) {
  const ep = lmStudioEndpoints(settings);
  await ensureLmStudioHostAccess(ep.chat);
  const headers = { 'Content-Type': 'application/json' };
  if ((settings.lmStudioKey || '').trim()) headers['Authorization'] = 'Bearer ' + settings.lmStudioKey.trim();
  // One absolute deadline for this whole call (TR-1): discover + chat share
  // it, so a slow server cannot stack two fresh 15s budgets into 30–45s.
  const deadlineAt = Date.now() + deadlineMs;
  if (ep.flavor === 'lmstudio-v1') return lmStudioV1(texts, settings, ep, headers, signal, deadlineAt);
  const body = {
    messages: [{ role: 'user', content: lmStudioPrompt(texts, settings) }],
    temperature: 0,
    texts,
    target: settings.targetLang,
  };
  if (settings.sourceLang && settings.sourceLang !== 'auto') body.source = settings.sourceLang;
  let resp;
  try {
    resp = await lmStudioFetch(ep.chat, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    }, signal, 'chat', deadlineAt);
  } catch (e) {
    if (e && e.cancelled) throw e;
    throw new Error('LM Studio: cannot reach ' + lmSafeUrl(ep.chat) + ' (' + ep.label + ') — is the server running? (' + String(e).split(ep.chat).join(lmSafeUrl(ep.chat)).slice(0, 100) + ')');
  }
  // Read as text, not res.json(): the reply is not reliably JSON, an error
  // status carries the real reason in its body, and json() consumes the stream
  // even when the parse then throws.
  let bodyText = await lmReadBody(resp, deadlineAt, true);
  if (!resp.ok && resp.status === 404) {
    // One-shot rediscover, like the v1 flavour: the model may have been
    // swapped/unloaded since the id was remembered. Retry once, then fail.
    try { await lmStudioDiscoverModel(ep, headers, signal, deadlineAt, settings.lmStudioModelId); } catch {}
    try {
      resp = await lmStudioFetch(ep.chat, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      }, signal, 'chat', deadlineAt);
      bodyText = await lmReadBody(resp, deadlineAt, true);
    } catch (e) {
      if (e && e.cancelled) throw e;
      throw new Error('LM Studio: cannot reach ' + lmSafeUrl(ep.chat) + ' (' + ep.label + ') — is the server running? (' + String(e).split(ep.chat).join(lmSafeUrl(ep.chat)).slice(0, 100) + ')');
    }
  }
  if (!resp.ok) {
    throw new Error(lmHttpError(resp.status, bodyText));
  }
  return applySourceLanguageGuard(parseLmStudioBody(bodyText, texts.length), texts, settings, 'LM Studio');
}

// Native REST API v1 translation: one POST per page, {model, input,
// temperature}. The model id is the remembered one when we have it; learned
// once when we don't; re-learned once if the remembered one fails (the user
// may have swapped models in LM Studio since).
async function lmStudioV1(texts, settings, ep, headers, signal, deadlineAt) {
  const input = lmStudioPrompt(texts, settings);
  const post = async (modelId) => {
    try {
      return await lmStudioFetch(ep.chat, {
        method: 'POST',
        headers,
        body: JSON.stringify({ model: modelId, input, temperature: 0 }),
      }, signal, 'v1 chat', deadlineAt);
    } catch (e) {
      if (e && e.cancelled) throw e;
      throw new Error('LM Studio: cannot reach ' + lmSafeUrl(ep.chat) + ' — is the server running? (' + String(e).split(ep.chat).join(lmSafeUrl(ep.chat)).slice(0, 100) + ')');
    }
  };
  const fail = async (resp, bodyText) => {
    const t = bodyText ?? await lmReadBody(resp, deadlineAt, true);
    throw new Error(lmHttpError(resp.status, t));
  };
  const n = texts.length;
  let modelId = settings.lmStudioModelId;
  if (!modelId) {
    const resp = await post(await lmStudioDiscoverModel(ep, headers, signal, deadlineAt));
    if (!resp.ok) await fail(resp);
    return applySourceLanguageGuard(parseLmStudioBody(await lmReadBody(resp, deadlineAt), n), texts, settings, 'LM Studio');
  }
  let resp = await post(modelId);
  if (!resp.ok) {
    // Rediscover ONLY on a model-not-found type error (Tier 2, audit
    // L8): the remembered model is gone (unloaded/swapped) — 404, or
    // a body naming the model as not found / not loaded / unknown.
    // Any other non-OK (a transient 500, a 401) is that error, not a
    // reason to silently switch to whatever model is loaded first
    // and retry the page on it.
    const errText = await lmReadBody(resp, deadlineAt, true);
    const modelGone = resp.status === 404 ||
      /model[^"]{0,80}(not found|not loaded|unknown|does not exist|no longer)/i.test(errText) ||
      /(not found|not loaded|unknown)[^"]{0,80}model/i.test(errText);
    if (!modelGone) await fail(resp, errText);
    resp = await post(await lmStudioDiscoverModel(ep, headers, signal, deadlineAt, modelId));
    if (!resp.ok) await fail(resp);
  }
  return applySourceLanguageGuard(parseLmStudioBody(await lmReadBody(resp, deadlineAt), n), texts, settings, 'LM Studio');
}

// --- LM Studio reply parsing (ported from lensLocalEngine.js in the author's own
// project jameslee0623/ComicTranslate — no third-party license obligation)
// Index alignment is the whole contract: entry i translates region i. A length
// mismatch is an error, never a zip — silently pairing the wrong strings
// paints plausible nonsense into speech bubbles.

// Brace-balance scan for a [...] window that JSON.parses. A regex cannot do
// this: quoted strings are skipped (brackets inside text must not throw the
// depth count) and escapes are honoured. Of several parseable windows the LAST
// one with exactly `expected` entries wins — a reasoning model repeats its
// draft and then restates the final version (Tier 2, audit L10: kept —
// first-exact would pick the draft / quoted-back source, which is worse;
// a trailing romaji/recap array is the residual risk, narrowed by the
// source-language guard). One refinement: an exact-count array whose
// entries are not all strings cannot be the translation (normalize
// rejects it), so it never displaces an earlier all-string exact
// array. Without a count the longest parseable window wins.
function lmExtractJsonArray(raw, expected) {
  let best = null, exact = null, exactStrings = null;
  const counted = typeof expected === 'number' && expected >= 0;
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] !== '[') continue;
    let depth = 0, inString = false, escaped = false;
    for (let j = i; j < raw.length; j++) {
      const c = raw[j];
      if (inString) {
        if (escaped) { escaped = false; continue; }
        if (c === '\\') { escaped = true; continue; }
        if (c === '"') inString = false;
        continue;
      }
      if (c === '"') { inString = true; continue; }
      if (c === '[') depth++;
      else if (c === ']') {
        depth--;
        if (depth === 0) {
          const candidate = raw.slice(i, j + 1);
          try {
            const parsed = JSON.parse(candidate);
            if (counted && Array.isArray(parsed) && parsed.length === expected) {
              exact = { candidate, parsed };
              if (parsed.every(v => typeof v === 'string')) exactStrings = exact;
            } else if (!best || candidate.length > best.candidate.length) {
              best = { candidate, parsed };
            }
          } catch { /* this window is prose, keep scanning */ }
          break;
        }
      }
    }
  }
  return exactStrings || exact || best;
}

// Pull the assistant's ANSWER out of a chat envelope, or null when this is
// not one. Reasoning models (Qwen3, Gemma, DeepSeek-R1, ...) carry two pieces
// of text: the reasoning half quotes the input back — including the ORIGINAL
// JSON array of source strings — so scanning the whole body for an array would
// find the untranslated original first. Only the answer half is a candidate.
function lmUnwrapAssistantText(data) {
  if (!data || typeof data !== 'object') return null;
  // LM Studio native: keep only the answer items, never the reasoning ones.
  if (Array.isArray(data.output)) {
    const parts = data.output
      .filter(o => o && (o.type === 'message' || o.type === 'text'))
      .map(o => String(o.content === undefined ? '' : o.content));
    return parts.length ? parts.join('\n') : null;
  }
  // OpenAI-compatible.
  if (Array.isArray(data.choices) && data.choices.length) {
    const msg = data.choices[0] && data.choices[0].message;
    if (msg && typeof msg.content === 'string' && msg.content.trim()) return msg.content;
    return null;
  }
  // Ollama.
  if (data.message && typeof data.message.content === 'string' && data.message.content.trim()) {
    return data.message.content;
  }
  return null;
}

// The model's SCRATCH text when the server split it out of the answer, or
// null. LM Studio can return HTTP 200 with an empty message.content and the
// whole reply in reasoning_content (LM Studio bug #1602) — the work is done,
// so it is recovered, but ONLY via an array of exactly `expected` entries:
// reading this field without a count could paint the quoted-back source text
// over every bubble.
function lmReasoningText(data) {
  if (!data || typeof data !== 'object') return null;
  const boxes = [];
  if (Array.isArray(data.choices) && data.choices.length) boxes.push(data.choices[0] && data.choices[0].message);
  boxes.push(data.message, data);
  for (const box of boxes) {
    if (!box || typeof box !== 'object') continue;
    for (const key of ['reasoning_content', 'reasoning', 'thinking']) {
      if (typeof box[key] === 'string' && box[key].trim()) return box[key];
    }
  }
  if (Array.isArray(data.output)) {
    const parts = data.output
      .filter(o => o && o.type === 'reasoning')
      .map(o => String(o.content === undefined ? '' : o.content));
    if (parts.length && parts.join('').trim()) return parts.join('\n');
  }
  return null;
}

// The server's own error text, when it reported one in a body. LM Studio
// answers an unknown route with HTTP 200 and {"error":"Unexpected endpoint or
// method. ..."} — surfacing it verbatim beats reporting a parsing bug.
function lmServerErrorMessage(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  if (data.translations || data.result) return null; // a real payload
  for (const key of ['error', 'detail', 'message', 'msg']) {
    const v = data[key];
    if (typeof v === 'string' && v.trim()) return v.trim();
    if (v && typeof v === 'object' && typeof v.message === 'string' && v.message.trim()) return v.message.trim();
  }
  return null;
}

function lmNormalizeTranslations(data, expected) {
  let list = null;
  if (Array.isArray(data)) list = data;
  else if (data && Array.isArray(data.translations)) list = data.translations;
  else if (data && Array.isArray(data.result)) list = data.result;
  if (list === null) {
    throw new Error('LM Studio reply has no translations array. Expected a JSON array of ' + expected + ' translated strings.');
  }
  if (typeof expected === 'number' && list.length !== expected) {
    const err = new Error('LM Studio returned ' + list.length + ' translation(s) for ' + expected +
      ' source line(s) — refusing to pair them, because shifted entries would paint the wrong text into the wrong bubble.');
    err.countMismatch = { got: list.length, expected };
    throw err;
  }
  return normalizeTranslationEntries(list, 'LM Studio');
}

function parseLmStudioBody(bodyText, expected) {
  const text = bodyText === null || bodyText === undefined ? '' : String(bodyText);
  if (!text.trim()) {
    throw new Error('LM Studio reply was empty. Is a model loaded in LM Studio?');
  }
  let parsedBody;
  try { parsedBody = JSON.parse(text); } catch { parsedBody = undefined; }

  // finish_reason is the server's own verdict on the reply: a truncated
  // reply (length) or a filtered one (content_filter) must not be
  // reported later as a JSON/length error with no hint it was cut off.
  if (parsedBody && Array.isArray(parsedBody.choices) && parsedBody.choices.length) {
    const fr = parsedBody.choices[0] && parsedBody.choices[0].finish_reason;
    if (fr === 'length') throw new Error('LM Studio: reply cut off (too long), try fewer texts');
    if (fr === 'content_filter') throw new Error('LM Studio: blocked by model filter');
  }

  let data = null;
  if (parsedBody !== undefined) {
    const answer = lmUnwrapAssistantText(parsedBody);
    if (answer !== null) {
      // A chat envelope. The answer is a STRING that may itself be JSON, may
      // be code-fenced, may carry prose — so parse that string, with `expected`
      // so a reply that also quotes the source back resolves to the array with
      // the right number of entries.
      try {
        data = JSON.parse(answer);
      } catch {
        const found = lmExtractJsonArray(answer, expected);
        data = found ? found.parsed : null;
      }
    } else {
      // Not an envelope: a dedicated translation server answering
      // {"translations":[...]} or a bare array — but surface its own error
      // text first.
      const reported = lmServerErrorMessage(parsedBody);
      if (reported) throw new Error('LM Studio reported: ' + reported);
      // An envelope whose ANSWER is empty: a reasoning model that put the whole
      // reply in its thinking half. Recoverable only with the exact count.
      const think = lmReasoningText(parsedBody);
      if (think !== null) {
        const found = typeof expected === 'number' ? lmExtractJsonArray(think, expected) : null;
        if (found && Array.isArray(found.parsed) && found.parsed.length === expected) {
          return lmNormalizeTranslations(found.parsed, expected);
        }
        throw new Error('LM Studio spent its whole reply thinking and left the answer empty — nothing was translated. ' +
          'Try switching off "Separate reasoning_content and content in API responses" in LM Studio Developer settings, or pick a non-reasoning model.');
      }
      data = parsedBody;
    }
  } else {
    // Not JSON at all: a raw completion that wrapped the array in prose or a
    // code fence.
    const found = lmExtractJsonArray(text, expected);
    data = found ? found.parsed : null;
  }
  if (data === null || data === undefined) {
    throw new Error('LM Studio reply was not valid JSON. Expected a JSON array of ' + expected + ' translated strings.');
  }
  return lmNormalizeTranslations(data, expected);
}

export async function checkLmStudio(settings) {
  const ep = lmStudioEndpoints(settings);
  // Host grant first: without it a LAN/[::1] probe fails as a generic
  // "cannot reach" with no grant hint. The grant error is returned, not
  // thrown, so the Settings button shows the action to take.
  try { await ensureLmStudioHostAccess(ep.models); }
  catch (e) {
    return { ok: false, error: e && e.message ? e.message : String(e), needsHostGrant: !!(e && e.needsHostGrant), hostPattern: e && e.hostPattern };
  }
  let resp, bodyText;
  try {
    // 10s timeout (probeRequest): the old plain fetch hung forever if
    // the server accepted the connection but never responded, leaving
    // the Settings button stuck on "checking…". 10s is an app-chosen
    // UX bound (a local-server probe should answer in well under a
    // second), not a server SLA.
    // Same Authorization header the translate path sends (lmStudio()):
    // a key-protected server used to pass/fail this check differently
    // from real translation, which always sends the key.
    const headers = {};
    if ((settings.lmStudioKey || '').trim()) headers['Authorization'] = 'Bearer ' + settings.lmStudioKey.trim();
    ({ resp, bodyText } = await probeRequest((signal) => fetch(ep.models, { signal, headers })));
  } catch (e) {
    if (e && e.probeTimeout) return { ok: false, error: e.message };
    return { ok: false, error: 'cannot reach ' + lmSafeUrl(ep.models) + ' (' + ep.label + ') — start the LM Studio server first' };
  }
  if (!resp.ok) {
    if (resp.status === 429) {
      const secs = probeRateLimitSeconds(resp, bodyText);
      return { ok: false, error: secs != null ? `Rate-limited — try again in ${secs}s` : 'Rate-limited — try again shortly' };
    }
    const mapped = mapHttpStatus(resp.status, 'LM Studio');
    return { ok: false, error: `${mapped || `HTTP ${resp.status} from ${lmSafeUrl(ep.models)}`}${bodyText ? ' — ' + bodyText.slice(0, 120) : ''}` };
  }
  // A garbled (non-JSON) models reply is not "no model loaded".
  let data;
  try { data = JSON.parse(bodyText); } catch {
    return { ok: false, error: 'LM Studio: models reply was not JSON (server answered, but garbled)' };
  }
  const rawModels = data && (data.data || data.models);
  const models = Array.isArray(rawModels) ? rawModels : [];
  let names = models.map(m => m && (m.key || m.id)).filter(Boolean);
  if (ep.flavor === 'lmstudio-v1') {
    // The v1 models list includes DOWNLOADED models, not just loaded
    // ones: ok only when loaded_instances is non-empty, matching what
    // translation can actually use (lmStudioDiscoverModel). Counting
    // every listed model reported "N models loaded" for a server with
    // nothing loaded, and translation then failed.
    const loadedModels = models.filter(m => m && Array.isArray(m.loaded_instances) && m.loaded_instances.length > 0 && (m.key || m.id));
    if (!loadedModels.length) {
      return {
        ok: false,
        error: names.length
          ? `connected (${ep.label}) — but no model is loaded in LM Studio (${names.length} downloaded model${names.length > 1 ? 's' : ''} found; downloaded is not loaded) — load one in LM Studio, then check again`
          : `connected (${ep.label}) — but no model is loaded in LM Studio — load one in LM Studio, then check again`,
      };
    }
    names = loadedModels.map(m => m.key || m.id);
    // Remember the loaded model now, so translations just send one POST.
    try {
      await updateSettingsField('lmStudioModelId', names[0]);
    } catch { /* best-effort */ }
  }
  if (!names.length) {
    return { ok: false, error: `connected (${ep.label}) — but no model is loaded in LM Studio` };
  }
  return {
    ok: true,
    detail: `connected (${ep.label}) — ${names.length} model${names.length > 1 ? 's' : ''} loaded: ${names.slice(0, 4).join(', ')}${names.length > 4 ? '…' : ''}`,
  };
}

async function localLlm(texts, settings, signal, deadlineAt) {
  // WebLLM runtime removed from the bundle (was 6.6 MB). A stale stored
  // 'local-llm' pref falls back to Google instead of hard-failing.
  return googleFree(texts, settings.sourceLang, settings.targetLang, signal, deadlineAt, settings);
}

export async function translateBlocks(blocks, settings, onProgress, signal, deadlineMs = 30000, isUserCancelled) {
  const idx = [], texts = [];
  blocks.forEach((b, i) => {
    if (b.text && b.text.trim()) { idx.push(i); texts.push(b.text); }
  });
  const translated = new Array(blocks.length).fill('');
  if (!texts.length) return translated;
  const backend = settings.translationBackend || 'google';
  const translateStart = performance.now();
  // PRIMARY CAP (James, 2026-11-26): the primary gets at most 15s of the
  // 30s budget, so a dead primary cannot eat the whole budget and leave
  // nothing for Google failover. 15s is half the 30s budget, leaving 15s
  // for failover; measured healthy replies are 1-4s (Gemini 1-3s, Google
  // ~4s a page), so 15s is generous for a working backend. The cap is
  // enforced by the backend retry loops themselves: they stop when the
  // deadline passes and throw a timeout error, which the catch below
  // fails over to Google. The caller's signal is NOT aborted by this
  // cap, so failover runs in normal (non-rescue) mode with the remaining
  // 15s of the budget. (The old dead timer — it only fired when
  // primaryCapMs < deadlineMs, which was always false — is gone;
  // this deadline IS the cap.)
  // PRIMARY_CAP_MS: total wall time for the primary only, not per
  // attempt (the per-attempt 15s timeout in the backend loops is
  // separate). Capped by deadlineMs so a caller with a smaller budget
  // keeps it.
  const PRIMARY_CAP_MS = 15000;
  // translateBlocks state: the primary result, the last error (primary
  // or fallback, for the combined throw), and which backend actually
  // produced the result. These MUST be declared: this file is an ES
  // module (strict mode), so assigning to an undeclared variable throws
  // ReferenceError on every call. (Restored 2026-11-26 — commit a1783a5
  // dropped them and broke every translation.)
  let results;
  let lastErr = null;
  let backendUsed = backend;
  // Absolute deadline (Date.now() clock) for the Google/Gemini
  // retry loops, so their per-attempt timers and backoff caps can be
  // computed against the same budget LM Studio gets as deadlineMs.
  const startDateMs = Date.now();
  const primaryDeadlineAt = startDateMs + Math.min(PRIMARY_CAP_MS, deadlineMs);
  // useTexts is the full page normally, or just the bad/remaining
  // subset on a partial-salvage failover (L2/L3/L4).
  const runBackend = async (b, attemptDeadlineMs, sig = signal, deadlineAt = primaryDeadlineAt, useTexts = texts) => {
    let r;
    if (b === 'gemini') r = await gemini(useTexts, settings, sig, deadlineAt);
    else if (b === 'lmstudio') r = await lmStudio(useTexts, settings, sig, attemptDeadlineMs ?? deadlineMs);
    else if (b === 'local-llm') r = await localLlm(useTexts, settings, sig, deadlineAt);
    else r = await googleFree(useTexts, settings.sourceLang, settings.targetLang, sig, deadlineAt, settings);
    // Length assert before pairing (Tier 2, audit L9): every current
    // backend guarantees alignment (Google per-text; Gemini/LM
    // normalize throws), but a short/long array must fail over, never
    // silently leave trailing bubbles empty or shift entries.
    if (!Array.isArray(r) || r.length !== useTexts.length) {
      throw new Error(`${b}: returned ${Array.isArray(r) ? r.length : 'no'} translation(s) for ${useTexts.length} source line(s) — refusing to pair them`);
    }
    return r;
  };
  const primaryLmCap = backend === 'lmstudio' ? Math.min(deadlineMs, 15000) : undefined;
  // Google primary deadline (Tier 1 item 18, 2.4.36): the OVERALL run
  // deadline (start + deadlineMs, normally 30s), not the 15s primary
  // cap — a healthy Google page past 15s must still finish (see
  // tier1-translators test 1). The 2.4.35 claim that the per-bubble 15s
  // budget leaves failover ~15s holds only for a DEAD Google (its first
  // bubble fails in ~15s); a slow Google whose bubbles succeed slowly
  // burns the full 30s and then fails, leaving failover ~0. Failover's
  // slice is reserved in the failover block below instead
  // (FAILOVER_RESERVE_MS), so the primary keeps the full deadline and
  // failover still gets a usable slice. Gemini/LM Studio are single
  // batched requests and keep the 15s cap (primaryDeadlineAt).
  const primaryGoogleDeadlineAt = startDateMs + deadlineMs;
  const primaryDeadline = (backend === 'google' || backend === 'local-llm') ? primaryGoogleDeadlineAt : primaryDeadlineAt;
  // Best partial salvage seen across primary + failover (fewest
  // bad bubbles, kept entries guard-checked standalone). When
  // every backend fails but some bubbles finished, the picture
  // renders those bubbles and stays partial for a later retry
  // instead of being skipped whole (James baramangaonline 06-04,
  // 2026-12-30). Bad slots render blank with drop-untranslated
  // ON (source text only when the user turned it OFF).
  let partialCandidate = null;
  const considerPartial = (partial, backendName) => {
    if (!partial || !Array.isArray(partial.results) || !Array.isArray(partial.badIndices)) return;
    if (partial.results.length !== texts.length || !partial.badIndices.length) return;
    const checked = partialSalvage(partial.results, texts, partial.badIndices, settings.targetLang, {});
    if (!checked) return;
    if (!partialCandidate || checked.badIndices.length < partialCandidate.badIndices.length) {
      partialCandidate = { ...checked, backend: backendName };
    }
  };
  let partialBadTexts = null;
  try {
    results = await runBackend(backend, primaryLmCap, signal, primaryDeadline);
  } catch (e) {
    // Only a real user cancel skips failover. A timeout-abort is also
    // marked 'cancelled' by the backend helpers, but it must still fail
    // over — otherwise a stalled backend never fails over to Google.
    // A cancelled run throws a quiet 'cancelled', not the backend's
    // error: otherwise a run the user left (fast page-flip) surfaces
    // the backend's error (e.g. Gemini source-language) as a visible
    // failure instead of stopping quietly.
    if (isUserCancelled?.()) throw Object.assign(new Error('cancelled'), { cancelled: true });
    lastErr = e;
    considerPartial(e && e.partial, backend);
    // Keep the primary error: the combined throw at the end reports both
    // the primary and the fallback failure instead of overwriting it.
    const primaryErr = e;
    let lastFallbackBackend = null;
    // Failover is always on (James, 2026-11-26): free for everyone, never
    // gated by any setting. The Debug "Drop untranslated text" switch
    // controls only the source-language guard (see dropUntranslated),
    // not failover — a real backend error (429/5xx, network, timeout)
    // fails over to Google in both switch positions.
    {
      // James's rule (2026-11-26): every backend fails over to Google
      // only, not to each other. Google is the free fallback for all of
      // them. Chaining through LM Studio burned the budget on a backend
      // that was never the right next try (no LM Studio on a phone).
      const candidates = [];
      if (backend !== 'google') candidates.push('google');
      // Google-as-primary failover (audit 3b item 18): the ONLY case in
      // which a non-Google backend is tried as a fallback. Triggers only
      // when Google itself is the primary and fails with anything but a
      // 4xx client error (TR-2: timeouts, network errors, CORS,
      // redirects, empty replies and too-long text all fail over now).
      // One alternate, once, inside the remaining budget: Gemini if a
      // key is present, else LM Studio IF the user ever configured it
      // (Tier 2, audit L7 — see lmStudioConfigured; a never-configured
      // default 127.0.0.1:1234 on a phone only delays the error).
      if (backend === 'google') {
        // TR-2: fail over on anything that is NOT a 4xx client error —
        // timeouts, network errors, CORS, redirects, unparseable/empty
        // replies and too-long text all fail over now (the old gate only
        // matched HTTP 429/500/502/503/504, so those failed outright even
        // with a Gemini key configured). 429 and 408 are the exceptions
        // among 4xx: rate-limit / timeout, not a bad request. The mapped
        // 4xx wordings (mapHttpStatus) carry no status code, so they are
        // matched by phrase too — otherwise a 400 would slip through.
        const googleMsg = String(primaryErr && primaryErr.message ? primaryErr.message : '');
        const googleClientError =
          (/HTTP (4\d\d)/.test(googleMsg) && !/HTTP (429|408)/.test(googleMsg)) ||
          /google translate: (bad request|key invalid|forbidden \/ trial quota used up|model\/endpoint not found)/.test(googleMsg);
        const googleRetryable = !googleClientError;
        if (googleRetryable) {
          if ((settings.geminiApiKey || '').trim()) candidates.push('gemini');
          else if (lmStudioConfigured(settings)) candidates.push('lmstudio');
          // L8: name the remedy — a default-URL/flavour LM Studio with
          // no remembered model looks never-configured (see
          // lmStudioConfigured), so tell the user the one check that
          // enables it instead of silently dropping the alternate.
          else tlog('  Google failed and no alternate is configured (no Gemini key; LM Studio has no remembered model, key, or non-default URL/flavour) — not trying a default local server. If LM Studio is your intended alternate, run its Settings connection check once so a model is remembered.');
        }
      }
      // If the primary died by timeout-abort, the caller's signal is dead:
      // failover attempts on it would die instantly. Rescue on a fresh
      // signal with its own 20s budget, so stall (30s) + rescue fits
      // under the caller's 60s backstop. A user cancel during rescue
      // still stops it via the loop-top check below.
      const rescueMode = signal?.aborted && !isUserCancelled?.();
      // Failover budget (2.4.36 item 18): the remaining wall-time
      // budget, but never less than FAILOVER_RESERVE_MS. The old code
      // used the full deadline minus elapsed time, so a slow primary
      // that failed late — Google at ~30s after several slow bubbles,
      // or retries burning the budget — left remaining ≈ 0, the loop
      // below broke at once, and the run threw "translate timed out
      // after 30s" instead of failing over. The reserve is measured
      // from the primary failure, so the worst case is deadlineMs +
      // reserve (30s + 15s = 45s), still under the caller's 60s
      // backstop. 15s is the slice the failover LM Studio cap
      // (FAILOVER_LM_DEADLINE_MS) and the per-attempt timeouts already
      // assume one failover attempt needs; it is halved for a caller
      // with a smaller budget so the reserve never exceeds half the
      // budget. A fast-failing primary is unaffected: its remaining
      // budget is larger than the reserve, so failover keeps the full
      // remainder as before. budgetStart is the failover start in all
      // modes now (it used to be the translate start outside rescue
      // mode, which is the same thing once the budget is expressed as
      // remaining wall time).
      const FAILOVER_RESERVE_MS = 15000;
      const failoverReserveMs = Math.min(FAILOVER_RESERVE_MS, Math.floor(deadlineMs / 2));
      const remainingWallMs = deadlineMs - (performance.now() - translateStart);
      const failoverBudgetMs = rescueMode ? 20000 : Math.max(remainingWallMs, failoverReserveMs);
      const budgetStart = performance.now();
      let attemptSignal = signal;
      let failoverTimer = null;
      let failoverCancelPoll = null;
      let failoverAttempted = false;
      // Both timers die together on every exit below (loop-top throw,
      // post-attempt throw, catch throw, loop end) — a leaked interval
      // would keep polling (and the worker alive) after failover ends.
      const clearFailoverTimers = () => {
        if (failoverTimer) { clearTimeout(failoverTimer); failoverTimer = null; }
        if (failoverCancelPoll) { clearInterval(failoverCancelPoll); failoverCancelPoll = null; }
      };
      // A failover that runs past the run deadline needs a fresh signal
      // too: the caller's signal dies at the deadline (the service
      // worker aborts its translate controller at 30s), so an attempt
      // on it would die the moment the deadline passes. Same fresh
      // controller + timer shape as rescue mode, sized by the failover
      // budget. A user cancel during the extended failover still stops
      // it via the loop-top check below (between attempts, as in rescue
      // mode — the in-flight attempt runs to its own deadline).
      const needsFreshSignal = rescueMode || failoverBudgetMs > Math.max(0, remainingWallMs);
      if (needsFreshSignal) {
        // Failover timer: waits failoverBudgetMs, then aborts the fresh
        // failover signal. Needed because the caller's signal is either
        // already dead (rescue mode) or dies at the run deadline, so
        // without a fresh controller + timer, an extended failover
        // would have no bound at all.
        const fc = new AbortController();
        attemptSignal = fc.signal;
        failoverTimer = setTimeout(() => { try { fc.abort(); } catch {} }, failoverBudgetMs);
        // 2.4.37 (H1-LOW-1): the fresh controller was deaf to a user
        // cancel — only the budget timer aborted it, so a cancel
        // mid-attempt left the in-flight attempt running to its own
        // deadline (up to 15s of wasted work after the user left; the
        // loop-top check below only fires between attempts). Poll the
        // run's cancel flag and abort the fresh controller when it
        // flips; cleared alongside the budget timer on every exit.
        failoverCancelPoll = setInterval(() => {
          try { if (isUserCancelled?.()) fc.abort(); } catch {}
        }, 250);
      }
      // Failover must fit inside its own budget (the remaining wall
      // time, floored at the reserve — see above): a slow middle
      // backend (a running LM Studio server generating slowly) used to burn
      // the whole deadline, so later backends never got a turn and the
      // overall abort then poisoned their attempts too. Cap each LM Studio
      // failover attempt at 15s and stop when the budget is gone, so no
      // single failover attempt can burn the whole budget.
      // TODO: why 15s? No measured value or model contract found in the
      // code — half the 30s budget is a round split, not a derivation;
      // verify whether 15s fits a real slow-model generation.
      const FAILOVER_LM_DEADLINE_MS = 15000;
      for (const fb of candidates) {
        const remaining = failoverBudgetMs - (performance.now() - budgetStart);
        if (remaining <= 0) break;
        if (isUserCancelled?.()) {
          clearFailoverTimers();
          throw Object.assign(new Error('cancelled'), { cancelled: true });
        }
        failoverAttempted = true;
        let attemptPartial = null;
        try {
          // Skip LM Studio failover if it was the failing backend (avoid loop).
          // Skip backends that need config we don't have.
          if (fb === 'lmstudio' && backend === 'lmstudio') continue;
          // LM Studio takes the failover cap as its attempt deadline;
          // Google/Gemini take the failover deadline (fbDeadlineAt) —
          // their retry loops stop when it passes. (TR-4: the
          // per-attempt abort timer this comment used to describe never
          // existed; the dead attemptTimer is gone.)
          const attemptSig = attemptSignal;
          // LM Studio failover cap: the smaller of the remaining budget
          // and the 15s per-attempt ceiling (see FAILOVER_LM_DEADLINE_MS).
          let lmCap = fb === 'lmstudio' ? Math.min(remaining, FAILOVER_LM_DEADLINE_MS) : undefined;
          // Failover deadline for the Google/Gemini loops: the
          // remaining failover budget, not the original 30s deadline.
          const fbDeadlineAt = Date.now() + remaining;
          // User-visible notice: failover must not happen silently. Carry
          // the primary's reason (and the failing source text, when the
          // guard caught untranslated output) so the log shows ONE line
          // for the failover instead of a guard line plus a failover line.
          onProgress && onProgress({
            failoverFrom: backend, failoverTo: fb,
            failoverWhy: primaryErr && primaryErr.guardFailure ? 'untranslated text' : (primaryErr ? String(primaryErr.message).slice(0, 80) : 'failed'),
            failoverSource: primaryErr && primaryErr.guardFailure ? (primaryErr.guardSource || '') : '',
          });
          lastFallbackBackend = fb;
          // Partial salvage (L2/L3/L4): when the primary finished
          // some bubbles, the alternate re-translates only the
          // bad/remaining subset and the results merge. The subset
          // passes its own backend guard; the merged page is guarded
          // once more so no combination of kept + subset entries can
          // paint wrong-language text the parts checks missed.
          const partial = primaryErr && primaryErr.partial;
          attemptPartial = partial || null;
          if (partial) {
            const subsetTexts = partial.badIndices.map(i => texts[i]);
            tlog(`  Keeping ${texts.length - subsetTexts.length} finished bubble(s); ${fb === 'google' ? 'Google' : fb === 'gemini' ? 'Gemini' : 'LM Studio'} redoes only the other ${subsetTexts.length}.`);
            const subset = await runBackend(fb, lmCap, attemptSig, fbDeadlineAt, subsetTexts);
            results = partial.results.slice();
            partial.badIndices.forEach((idxAt, k) => { results[idxAt] = subset[k]; });
            applySourceLanguageGuard(results, texts, settings, fb);
          } else {
            results = await runBackend(fb, lmCap, attemptSig, fbDeadlineAt);
          }
          if (isUserCancelled?.()) {
            clearFailoverTimers();
            throw Object.assign(new Error('cancelled'), { cancelled: true });
          }
          lastErr = null;
          backendUsed = fb;
          console.warn(`[ct] backend failover: ${backend} failed, ${fb} succeeded`);
          break;
        } catch (fe) {
          if (isUserCancelled?.()) { clearFailoverTimers(); throw Object.assign(new Error('cancelled'), { cancelled: true }); }
          lastErr = fe;
          // A subset failover's partial is in subset space: merge
          // its finished bubbles into the primary partial and map
          // its bad indices back to full-picture space, so the
          // partial render keeps every bubble any backend finished.
          if (fe && fe.partial && Array.isArray(fe.partial.results) &&
              fe.partial.results.length === texts.length) {
            // Full-space partial (merged-batch guard throw): use as-is.
            considerPartial(fe.partial, fb);
          } else if (attemptPartial && fe && fe.partial && Array.isArray(fe.partial.results)) {
            const subsetBad = new Set(fe.partial.badIndices || []);
            const merged = attemptPartial.results.slice();
            fe.partial.results.forEach((v, k) => {
              const at = attemptPartial.badIndices[k];
              if (at != null && !subsetBad.has(k)) merged[at] = v;
            });
            considerPartial({
              results: merged,
              badIndices: [...subsetBad].map(k => attemptPartial.badIndices[k]).filter(v => v != null),
            }, fb);
          } else {
            considerPartial(fe && fe.partial, fb);
          }
        }
      }
      clearFailoverTimers();
      // Keep BOTH errors: the primary's cause and the fallback's cause.
      // The generic "all backends failed or timed out" is only a prefix,
      // never the whole message — the primary error (e.g. a Gemini 401
      // bad key) used to be lost here.
      if (lastErr && primaryErr && lastErr !== primaryErr && lastFallbackBackend) {
        const fbLabel = lastFallbackBackend === 'google' ? 'Google' : lastFallbackBackend === 'gemini' ? 'Gemini' : 'LM Studio';
        const primaryLabel = backend === 'google' ? 'Google' : backend === 'gemini' ? 'Gemini' : 'LM Studio';
        const fallbackMsg = lastErr.message;
        // TR-7: keep the fallback's .cancelled on the combined error, so
        // the timeout rewrite below can still match it.
        const fallbackCancelled = lastErr.cancelled === true;
        lastErr = new Error(`translation failed: ${primaryLabel} failed (${primaryErr.message}); ${fbLabel} fallback also failed (${fallbackMsg})`);
        if (fallbackCancelled) lastErr.cancelled = true;
        try { tlog(`  ${primaryLabel} failed (${String(primaryErr.message).slice(0, 120)}).`); } catch {}
        try { tlog(`  ${fbLabel} fallback also failed (${String(fallbackMsg).slice(0, 120)}).`); } catch {}
      }
      // A timeout-abort that failover couldn't rescue must not surface as
      // a bare 'cancelled'. No failover attempted keeps the old
      // 'timed out after Xs' wording; a rescued-then-failed run says so.
      // (When both errors were combined above, the combined message is
      // kept — the generic line is only a prefix there.)
      if (lastErr && lastErr.cancelled && !isUserCancelled?.()) {
        lastErr = failoverAttempted
          ? new Error('translation failed: all backends failed or timed out')
          : new Error(`translate timed out after ${deadlineMs / 1000}s — the translation backend may be stuck`);
      }
      // Failover goes to Google only (James 2026-11-26) — except the
      // Google-primary case above, where one alternate is tried.
      if (lastErr && failoverAttempted && backend !== 'google') {
        lastErr.message = `${lastErr.message} — failover goes to Google only`;
      }
    }
    // Partial picture, every backend failed: render the finished
    // bubbles instead of skipping the whole picture (James
    // baramangaonline 06-04, 2026-12-30 — Gemini count mismatch,
    // Google timeout, picture 5 never rendered). Bad bubbles stay
    // blank with drop-untranslated ON (source text only when the
    // user turned it OFF, their explicit choice). The caller
    // marks the picture partial: no Tier-2 cache, no quota, and a
    // bounded refire retries it — so blank/source bubbles are
    // never cached or counted as a finished translation.
    if (lastErr && partialCandidate && !isUserCancelled?.()) {
      const badSet = new Set(partialCandidate.badIndices);
      results = partialCandidate.results.map((t, i) =>
        badSet.has(i) ? (dropUntranslated(settings) ? '' : texts[i]) : t);
      partialBadTexts = partialCandidate.badIndices;
      backendUsed = partialCandidate.backend || backend;
      tlog(`  Partial translation: ${texts.length - partialBadTexts.length} of ${texts.length} bubble(s) done, ${partialBadTexts.length} failed — rendering finished bubbles, picture stays partial and will retry.`);
      lastErr = null;
    }
    if (lastErr) throw lastErr;
  }
  // Final pairing assert (L9, defense in depth behind runBackend's).
  if (!Array.isArray(results) || results.length !== texts.length) {
    throw new Error(`translation returned ${Array.isArray(results) ? results.length : 'no'} result(s) for ${texts.length} source line(s) — refusing to pair them`);
  }
  results.forEach((t, k) => { translated[idx[k]] = t; });
  // Record which backend produced the translation (surfaced in debug rows),
  // and mark partial bubbles so callers never cache/count the picture
  // as finished (cleared on a full success over the same blocks).
  const partialBlockIdx = new Set((partialBadTexts || []).map(k => idx[k]));
  blocks.forEach((b, i) => {
    b.backendUsed = backendUsed;
    if (partialBlockIdx.has(i)) b.partialTranslation = true;
    else delete b.partialTranslation;
  });
  translated.partialBadIndices = [...partialBlockIdx].sort((a, b) => a - b);
  onProgress && onProgress();
  return translated;
}

export const BACKEND_LABEL = { google: 'Google (free)', gemini: 'Gemini (3.5 Flash-Lite)', lmstudio: 'LM Studio (local)', 'local-llm': 'Local LLM (experimental)' };
// Short labels for the status pill (it has room for one word, not a sentence).
export const BACKEND_SHORT_LABEL = { google: 'Google', gemini: 'Gemini', lmstudio: 'LM Studio', 'local-llm': 'Local LLM' };
