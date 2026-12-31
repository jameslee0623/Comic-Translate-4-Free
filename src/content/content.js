// Content script: final render overlay + debug inspector panel.
// Injected on demand by the service worker when a run finishes a stage.
// Classic script (no modules) — everything lives in this file.
(function () {
  if (window.__ctContentLoaded) return;
  // Early listener + loading flag: answer ct/ping from the first tick, so
  // the worker can tell "script present, still loading" from "no script"
  // and never injects blindly (Orion injection can hang forever).
  window.__ctContentLoading = true;
  try {
    if (!window.__ctEarlyPingListener && typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
      window.__ctEarlyPingListener = true;
      chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
        if (msg && msg.type === 'ct/ping') {
          // Top frame only: an iframe reply winning the broadcast race
          // told the worker the page script was ready when the top
          // frame (the one inventory/render use) had none.
          if (window.top !== window.self) return false;
          sendResponse({ ok: true, loading: !window.__ctContentLoaded });
          return false;
        }
        return false;
      });
    }
  } catch {}
  // The loaded flag is set at the END of this IIFE, not here: setting
  // it before any setup succeeds meant a synchronous throw during
  // listener registration (e.g. chrome.runtime gone after an update)
  // left the page flagged loaded with partial/no handlers, and
  // re-injection was a no-op until reload. A retry after a partial
  // setup can duplicate the cheap listeners (contextmenu, click);
  // those handlers are idempotent (hide-then-show, fire-and-forget),
  // and the worker dedupes a duplicate auto-start — a recoverable
  // page beats a permanently dead one.
  // Set when a send proves the extension context is invalidated
  // (extension updated/reloaded under this page): this orphaned
  // script can never reach the worker again, so auto-start stops
  // retrying and the long-press pill becomes a reload prompt
  // instead of a dead-tap loop.
  let ctContextDead = false;
  // Outcome of the latest run the worker reported to this tab
  // ('done' / 'error' / 'cancelled' / null = none or still running).
  // The bfcache-restore trigger reads it: a restored page whose run
  // failed (or never reported) re-fires auto-start; a successful
  // run's translated DOM is preserved by bfcache and needs nothing.
  let ctLastRunOutcome = null; let ctLastRunOutcomeAt = 0;
  // Hidden-tab partial force-load: the acked run only translated
  // what loaded without a scroll-through. Set by forceLoadAllImages
  // from its own result; the visibilitychange trigger re-fires auto
  // on return to visible so the rest loads. Cleared by the next
  // non-partial force-load.
  let ctPartialForceLoadPending = false;
  // Bridge to the auto-start latch (top-frame block scope): set
  // there, called from the run-progress handler when a run ends
  // while the tab is visible and a partial is still pending.
  let ctPartialRefire = null;
  let ctPartialRefireCount = 0; // bounded per partial episode
  // Round12 D1: partial force-load progress mark. The refire
  // cap is progress-aware: a partial that advanced the resume
  // offset or loaded/found new pictures resets the cap (a long
  // JS-observer page needs more than 3 refires to reach its
  // tail — each force-load is step/budget capped), while a
  // partial making NO progress (never-loading placeholder)
  // keeps counting toward the cap, so the loop guard stands.
  // Round13 D1: the mark is a per-episode HIGH-WATER mark, not
  // the previous partial. A completed scroll clears the resume
  // offset to 0 while a placeholder keeps the result partial;
  // the next refire re-covers the same ground and its offset
  // "advanced" past the regressed mark, resetting the cap
  // forever (full auto+scroll loop on a never-loading long
  // page). Only exceeding the best-ever loaded/total/offset
  // for this href is progress; re-covering old ground is not.
  let ctPartialProgressMark = null;
  // Round14 D2: episode/resume/window key is not the raw
  // href (anchor/scrollspy/tracking churn is the same page).
  // Round15 D2: pageIdentity is too coarse for an EPISODE —
  // it drops every query but numeric page/chapter keys, so
  // ?id=chapter-a -> ?id=chapter-b (same path) kept the old
  // partial cap/resume/window and the new episode never got
  // its own refires. The episode key is separate and finer:
  // origin + path + sorted query minus tracking params +
  // route hash. pageIdentity itself is NOT widened — render
  // and marker comparisons keep their coarser identity.
  function ctEpisodeKey(url) {
    try {
      const u = new URL(String(url || ''), location.href);
      const tracking = /^(utm_.*|fbclid|gclid|dclid|gbraid|wbraid|msclkid|yclid|twclid|igshid|mc_cid|mc_eid|_ga|_gl|spm|scm)$/i;
      // Round16 D7: volatile cache/session params churn on
      // every reload/appendState (jQuery _, ts/timestamp,
      // cb/cachebuster, rand/random, nocache, session ids)
      // and reset the partial episode each time. Strip those
      // shapes; identity params (id, chapter, page, ep...)
      // are untouched — the shape needs a separator or the
      // whole key, so 'id'/'chapter' never match.
      const volatile = /^(_|_t|ts|timestamp|time|cb|cache|cachebuster|cache_buster|rand|random|rnd|nocache|no_cache|no-cache|session|sessionid|session_id|session-id|sid|sess|phpsessid|jsessionid|nonce|salt)$/i;
      const volatileShape = /(^|[_-])(ts|timestamp|cb|rand|random|rnd|nocache|session|sessionid|sess|nonce)([_-]|$)/i;
      const pairs = [];
      for (const [k, v] of u.searchParams) {
        if (!tracking.test(k) && !volatile.test(k) &&
            !volatileShape.test(k)) pairs.push(k + '=' + v);
      }
      pairs.sort();
      const h = u.hash.slice(1);
      const route = h && (h.includes('/') || /^\d+$/.test(h) ||
        /^[a-z_-]+=\d+/i.test(h) ||
        /^(page|chapter|ch|episode|ep|p)[-_/=]?\d+/i.test(h)) ? '#' + h : '';
      return u.origin + u.pathname +
        (pairs.length ? '?' + pairs.join('&') : '') + route;
    } catch { return String(url || '').split('#')[0]; }
  }
  function ctPageKey() {
    return ctEpisodeKey(location.href);
  }
  // Round15 D2: an episode change retires the old episode's
  // partial state at once (pending flag, refire count,
  // progress mark, scroll resume, inventory window) instead
  // of letting it leak into the new episode until the next
  // force-load happens to re-key it.
  function ctResetEpisodeState() {
    ctPartialForceLoadPending = false;
    ctPartialRefireCount = 0;
    ctPartialProgressMark = null;
    try { forceLoadResume = null; } catch {}
    try { inventoryPageWindow = { href: '', offset: 0 }; } catch {}
  }
  function notePartialProgress(r) {
    ctPartialForceLoadPending = !!(r && r.partial);
    if (!ctPartialForceLoadPending) {
      ctPartialRefireCount = 0;
      ctPartialProgressMark = null;
      return;
    }
    const pageKey = ctPageKey();
    const resume = (typeof forceLoadResume !== 'undefined' && forceLoadResume &&
      forceLoadResume.href === pageKey) ? forceLoadResume : null;
    const mark = {
      href: pageKey,
      loaded: (r && r.loaded) || 0,
      total: (r && r.total) || 0,
      offset: resume
        ? (resume.windowY || 0) + (resume.windowDone ? 1 : 0) +
          (Array.isArray(resume.containers)
            ? resume.containers.reduce((a, e) => a + ((e && e.y) || 0) + ((e && e.done) ? 1 : 0), 0)
            : 0)
        : 0,
    };
    const prev = ctPartialProgressMark;
    if (!prev || prev.href !== mark.href) {
      ctPartialRefireCount = 0;
      ctPartialProgressMark = mark;
      return;
    }
    if (mark.loaded > prev.loaded || mark.total > prev.total ||
        mark.offset > prev.offset) {
      ctPartialRefireCount = 0;
    }
    ctPartialProgressMark = {
      href: mark.href,
      loaded: Math.max(prev.loaded, mark.loaded),
      total: Math.max(prev.total, mark.total),
      offset: Math.max(prev.offset, mark.offset),
    };
  }
  let ctLatestRunActive = false;
  // Latest run was auto (true) or manual (false); unknown = true.
  // A manual partial must not content-refire an AUTO run (quota +
  // double-run race) — the worker manual continuation owns its tail.
  let ctLatestRunAuto = true;
  // User minimum picture size, cached for the Drive viewer claim /
  // main proof floors (round11 A1/A3): a filmstrip thumbnail below
  // the main-sized floor must never claim or prove the preview.
  // Default 460 = settings default; a deliberate 0 means no
  // minimum, so the floor falls back to the 120px inventory floor.
  let ctMinImageSize = 460;
  const ctMainFloor = () => (ctMinImageSize > 0
    ? Math.min(4000, Math.max(100, ctMinImageSize)) : 120);
  try {
    chrome.storage.local.get('settings').then((got) => {
      const v = got && got.settings && got.settings.minImageSize;
      if (typeof v === 'number') ctMinImageSize = v;
    }).catch(() => {});
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local' || !changes.settings) return;
      const v = changes.settings.newValue && changes.settings.newValue.minImageSize;
      if (typeof v === 'number') ctMinImageSize = v;
    });
  } catch {}

  // 2.3.15/1.7.15: Vivaldi auto-translate trigger. This script is
  // registered for allowed sites (see syncAutoStartRegistrations in the
  // background), so the browser injects it on page load by itself — even
  // when the background worker wakes after the page loaded. On load, wake
  // the background and ask for an auto run; the background applies the
  // same gates (auto off / tab not active / dedupe / run in flight) and
  // logs the same auto diag lines, so this and the worker's onActivated
  // can only fire once per page. Top frame only: iframes must not
  // start runs.
  // Drive preview auto-translate (James, 2026-12-28): viewer iframe
  // shows one picture; opening/changing preview fires auto-start.
  // Worker gates auto/pre/master/allow/quota as usual.
  if (window.top !== window.self && /(^|\.)drive\.google\.com$/i.test(location.hostname) && /^\/viewer\//.test(location.pathname)) {
    let lastPic = ''; let viewerRetryAt = 0; let viewerFiredAt = 0;
    let viewerServed = false; let viewerAttemptSrc = ''; let viewerAttempts = 0;
    // Claim answered live-other/drive-pending/off: this picture is NOT
    // handled yet, however long the other run / pending queue / toggle
    // lasts. lastPic must not latch it (flip during a live run, or
    // auto toggled off/on while pending, left it untranslated forever).
    let viewerPendingRetry = false;
    let viewerDedupeRetryAt = 0;
    // Round12 A1: when the current main-sized preview src was
    // first seen still loading (hung-load escape bound below).
    let viewerMainWaitSrc = ''; let viewerMainWaitSince = 0;
    try {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== 'local' || !changes.settings) return;
        const nv = changes.settings.newValue || {}, ov = changes.settings.oldValue || {};
        const turnedOn = (nv.autoTranslateOnLoad && !ov.autoTranslateOnLoad) ||
          (nv.extensionEnabled !== false && ov.extensionEnabled === false);
        if (turnedOn && viewerPendingRetry) { viewerRetryAt = 0; viewerDedupeRetryAt = 0; lastPic = ''; }
      });
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible' && viewerPendingRetry && !viewerDedupeRetryAt) viewerRetryAt = 0;
      });
    } catch {}
    const fireViewer = () => {
      // Visibility filter (branch parity): a closed/hidden preview
      // keeps its viewer document and picture in the DOM — firing
      // on it translated (and counted quota for) a picture nobody
      // was looking at. Only a picture with layout size and
      // display/visibility shown counts as the preview picture.
      const imgs = [...document.images].filter(im => {
        if (!im.isConnected) return false;
        try {
          const r = im.getBoundingClientRect();
          if (!(r.width > 0 && r.height > 0)) return false;
          // In-viewport only: an offscreen preload / clone is not
          // the preview picture, however large.
          const vw = window.innerWidth || 0, vh = window.innerHeight || 0;
          if (vw && vh && (r.bottom <= 0 || r.right <= 0 || r.top >= vh || r.left >= vw)) return false;
          const cs = getComputedStyle(im);
          return cs.display !== 'none' && cs.visibility !== 'hidden' && cs.visibility !== 'collapse' &&
            parseFloat(cs.opacity) !== 0;
        } catch { return false; }
      });
      imgs.sort((a,b)=>(b.getBoundingClientRect().width*b.getBoundingClientRect().height)-(a.getBoundingClientRect().width*a.getBoundingClientRect().height));
      const mainEl = imgs[0] || null;
      // Round11 A1: the largest in-viewport element INCLUDING a
      // still-loading preview is the main candidate. The loaded
      // filmstrip thumbnail used to claim first (token viewer: the
      // claim named the thumbnail, not the preview). Below the
      // main-sized floor (thumbnail only, main not laid out yet,
      // or a preview below the user's auto minimum) waits — the
      // 1s interval rechecks; no claim, no unlatch.
      // Round12 A1: a main-sized preview that FAILED
      // (complete, no natural size) or is still loading past the
      // bound must not wait forever — the by-id claim below
      // (file id from the viewer URL, else this element's own
      // src, never a thumbnail src) is exactly the fallback
      // that can fetch it. Loading waits first (15s, the viewer
      // retry cadence) so a normal preview load still claims
      // loaded; only a hung load escapes.
      const src = mainEl ? (mainEl.currentSrc || mainEl.src || '') : '';
      if (mainEl && src) {
        const mr = mainEl.getBoundingClientRect();
        if (Math.max(mr.width, mr.height) < ctMainFloor()) {
          viewerMainWaitSrc = ''; return;
        }
        if (!(mainEl.naturalWidth > 0) && !mainEl.complete) {
          if (viewerMainWaitSrc !== src) {
            viewerMainWaitSrc = src; viewerMainWaitSince = Date.now(); return;
          }
          if (Date.now() - viewerMainWaitSince < 15000) return;
          // Hung load: fall through and claim by id / own src.
        } else viewerMainWaitSrc = '';
        // Failed main (complete, no natural size) also falls
        // through to the claim.
      } else viewerMainWaitSrc = '';
      // Preview closed/hidden: unlatch. Reopening the same picture
      // in this same viewer document must fire again — a latched
      // lastPic left it untranslated forever.
      if (!src) {
        lastPic = ''; viewerRetryAt = 0; viewerFiredAt = 0;
        viewerServed = false; viewerAttemptSrc = ''; viewerAttempts = 0;
        viewerPendingRetry = false; viewerDedupeRetryAt = 0;
        return;
      }
      // Round11 A2: a src change resets the previous picture's
      // retry wait / dedupe wait / attempt burn — viewerRetryAt
      // from a failed picture blocked the flipped-to picture
      // until the old wait expired.
      if (viewerAttemptSrc && src !== viewerAttemptSrc) {
        viewerRetryAt = 0; viewerDedupeRetryAt = 0; viewerAttempts = 0;
      }
      if (/^data:/i.test(src)) { if (lastPic) viewerServed = true; return; }
      if (src && src === lastPic) {
        // Transient failure / stale dedupe / dead pending must not latch
        // this picture forever: refire (bounded) after a failed outcome,
        // after the worker dedupe window with no done outcome, or when a
        // served picture reappears as the original (reopen/reload).
        const hardFailed = viewerFiredAt && ctLastRunOutcomeAt > viewerFiredAt &&
          ['error','cancelled'].includes(ctLastRunOutcome);
        const idle = viewerFiredAt && ctLastRunOutcomeAt > viewerFiredAt && ctLastRunOutcome === 'idle';
        const stale = viewerFiredAt && Date.now() - viewerFiredAt > 125000 &&
          !(ctLastRunOutcome === 'done' && ctLastRunOutcomeAt > viewerFiredAt);
        if (viewerServed) { lastPic = ''; viewerServed = false; viewerAttempts = 0; viewerAttemptSrc = ''; viewerDedupeRetryAt = 0; }
        else if (hardFailed && viewerAttempts < 3) {
          viewerAttempts++; lastPic = ''; viewerDedupeRetryAt = 0; viewerRetryAt = Date.now() + 15000;
        } else if (viewerDedupeRetryAt && Date.now() >= viewerDedupeRetryAt &&
            !(ctLastRunOutcome === 'done' && ctLastRunOutcomeAt > viewerFiredAt)) {
          // Dedupe only proved a claim existed within 2 min — that claim
          // may have skipped/failed without serving this picture. Retry
          // once the worker dedupe window has passed, no attempt burn.
          lastPic = ''; viewerDedupeRetryAt = 0; viewerRetryAt = 0;
        } else if (idle || stale) {
          // Cache-only miss / dead dedupe: refire at dedupe-window rate,
          // not hard-capped (limit may clear while preview stays open).
          lastPic = ''; viewerDedupeRetryAt = 0; viewerRetryAt = Date.now() + (idle ? 125000 : 0);
        } else return;
      }
      if (!src || Date.now() < viewerRetryAt) return;
      if (viewerAttemptSrc !== src) { viewerAttemptSrc = src; viewerAttempts = 0; }
      if (viewerAttempts >= 3) return;
      lastPic = src; viewerFiredAt = Date.now(); viewerServed = false; viewerDedupeRetryAt = 0;
      const idm = /\/(?:d|drive-usercontent)\/([A-Za-z0-9_-]{10,})/.exec(decodeURIComponent(location.href)) || /[?&]id=([A-Za-z0-9_-]{10,})/.exec(location.href);
      const picUrl = idm ? ('https://lh3.googleusercontent.com/u/0/d/' + idm[1]) : src;
      const fail = (soft) => { if (lastPic === src) { lastPic = ''; viewerPendingRetry = !!soft; if (!soft) viewerAttempts++; viewerRetryAt = Date.now() + (soft ? 60000 : 15000); } };
      try { chrome.runtime.sendMessage({ type: 'ct/auto-start', reason: 'drive-viewer', url: location.href + '#pic=' + encodeURIComponent(picUrl) }, (resp) => { void chrome.runtime.lastError;
        if (resp && resp.ok) { viewerPendingRetry = false; return; }
        // Transient skips are not handled yet and must not burn the
        // 3-attempt cap: live-other/drive-pending (queued), other-tab
        // (another tab's run), inactive (visibilitychange wakes the
        // retry), manual-preempt (manual run owns the tab), navigated
        // (claim raced a flip). Retry at a bounded rate instead of
        // latching lastPic, so a cleared queue (toggle off/on) or a
        // finished other run still refires this picture.
        if (resp && ['live-other','drive-pending','other-tab','manual-preempt','navigated'].includes(resp.reason)) {
          if (lastPic === src) { lastPic = ''; viewerPendingRetry = true; viewerRetryAt = Date.now() + 15000; }
          return;
        }
        if (resp && resp.reason === 'inactive') {
          if (lastPic === src) { lastPic = ''; viewerPendingRetry = true; viewerRetryAt = Date.now() + 60000; }
          return;
        }
        // Dedupe: a claim for this picture exists inside the worker's
        // 2-min window, but it may yet skip/fail without serving it.
        // Keep the latch (served detection needs it) and retry after
        // the window if no done outcome landed — no attempt burn.
        if (resp && resp.reason === 'dedupe') {
          if (lastPic === src) { viewerPendingRetry = true; viewerDedupeRetryAt = Date.now() + 125000; }
          return;
        }
        if (resp && resp.reason === 'live-own') { viewerPendingRetry = false; return; }
        // off/disabled/host/drive-folder/error/no-reply: soft retry,
        // never an attempt burn (error included — a worker error
        // before any run started says nothing about this picture).
        fail(!resp || !resp.reason || ['off','disabled','host','drive-folder','error','limit','unknown'].includes(resp.reason));
      }); } catch { fail(true); }
    };
    fireViewer();
    setInterval(fireViewer, 1000);
  }
  if (window.top === window.self) {
    // 2.4.26: reliable auto-start. The content script used to send
    // ct/auto-start once, fire-and-forget, no reply, no retry. After
    // the worker has been idle (~50s) it is asleep, and that one send
    // can be lost (worker does not wake in time / message dropped);
    // the worker's onActivated is the backup for a tab switch. No
    // retry meant the trigger was gone forever. Now the worker acks
    // receipt immediately, and this helper retries (bounded) until acked.
    // Duplicates are safe: the worker dedupes via autoFired (2-min
    // same-URL window), so a retried auto-start never starts two runs.
    let autoStartAcked = false;
    let autoStartInFlight = false;
    let autoStartGen = 0;
    // 2.4.27: which trigger fired this page (load-visible /
    // visibilitychange / prerenderingchange / poll / pageshow /
    // url-change:<source> / state-change / slow-recheck). One fire
    // per URL generation — the first event to fire wins, the rest
    // are ignored. The reason travels in the AUTO_START message so
    // the worker log shows which event fired: the receipt line and
    // every gate line carry it as content:<reason>, so a same-
    // document flip that only the Navigation API can see logs
    // content:url-change:navigation-api — that line is the proof
    // currententrychange fires in this isolated world (re-audit
    // L9). No extra diag line: it rides the existing ones, once
    // per generation, so it cannot spam.
    let autoStartFiredReason = null;
    // Last worker skip (time + reason): the poll spaces its re-fires
    // after a skip instead of re-asking every 2s (each re-ask logs a
    // worker dedupe/skip line — seen flooding James's 2.4.47 log).
    // Only a host skip is terminal for this page generation (the
    // host cannot change inside one document). Limit / disabled /
    // off are SOFT skips (re-audit M5): all three change while the
    // user sits on the page — midnight rollover or a Pro purchase,
    // the master switch or auto toggle flipped in the popup — with
    // no navigation and no visibilitychange, so something must
    // re-trigger: a storage-change listener (exact, immediate) plus
    // a bounded slow re-check timer (backstop). A URL change resets
    // both.
    let autoStartLastSkipAt = 0;
    let autoStartPollTerminal = false;
    let autoStartSoftSkip = null; // 'limit' | 'disabled' | 'off' | null
    let autoStartSlowTimer = null;
    // Slow re-check spacing. The exact triggers are primary: the
    // storage listener fires the moment the popup flips a switch or
    // Pro activates, and a limit skip also arms the timer for just
    // after local midnight (the usage date rolls over then). This
    // interval is only the backstop for a missed storage event, so
    // it trades worst-case extra delay (5 min sitting on the page)
    // against diag spam: each re-ask logs one worker skip line, so
    // 5 min bounds that to 12 lines/hour where the poll's 30s skip
    // spacing would log 120/hour. It is also longer than the
    // worker's 120s same-page dedupe window, so a backstop re-ask
    // never lands inside the dedupe window of the ask before it.
    const AUTO_START_SLOW_RECHECK_MS = 5 * 60 * 1000;
    function clearAutoStartSlowTimer() {
      if (autoStartSlowTimer) { clearTimeout(autoStartSlowTimer); autoStartSlowTimer = null; }
    }
    // One timer at a time (re-arming replaces it), generation-
    // guarded so a navigation retires it instead of resurrecting
    // the old page's trigger on the new one.
    function scheduleAutoStartSlowRecheck() {
      clearAutoStartSlowTimer();
      if (!autoStartSoftSkip || autoStartAcked || ctContextDead || autoStartPollTerminal) return;
      const gen = autoStartGen;
      let delay = AUTO_START_SLOW_RECHECK_MS;
      if (autoStartSoftSkip === 'limit') {
        // The free quota is per local calendar day (pro.js dateStr),
        // so the exact moment a limit skip can clear by itself is
        // local midnight; +1s puts the re-ask on the new date even
        // with timer/clock rounding. The backstop cap still applies
        // when midnight is far away (it also covers a fail-closed
        // usage read recovering, which has no midnight moment).
        const now = new Date();
        const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
        delay = Math.min(delay, (midnight - now) + 1000);
      }
      autoStartSlowTimer = setTimeout(() => {
        autoStartSlowTimer = null;
        if (gen !== autoStartGen || autoStartAcked || ctContextDead ||
            autoStartPollTerminal || !autoStartSoftSkip) return;
        // Hidden: do not burn the re-ask on an 'inactive' skip —
        // visibilitychange fires on return. In flight: the answer
        // to that send re-arms or clears this timer. Either way
        // stay armed instead of firing a duplicate.
        if (document.visibilityState !== 'visible' || autoStartInFlight || autoStartFiredReason) {
          scheduleAutoStartSlowRecheck();
          return;
        }
        fireAutoStart('slow-recheck');
      }, delay);
    }
    let autoStartMarkedGen = -1;
    // Route-like fragment: hash-routed readers put the page/chapter
    // in the fragment (#page=3, #/chapter/5, #12). An anchor jump
    // (#comments, #fn3) is the same page and must not re-trigger —
    // that is why the hash was stripped wholesale before, at the
    // cost of hash-routed readers never triggering at all. Only a
    // fragment that carries a route (a slash path, a key=value with
    // a number, a page/chapter word with a number, or a bare
    // number) counts as a different page.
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
    // The URL identity auto-start gates/dedupes on: hash-stripped,
    // except a route-like fragment stays — it IS the page identity
    // on a hash-routed reader, and stripping it made every page
    // flip dedupe as "same page" in the worker.
    function autoStartUrl() {
      return location.href.split('#')[0] + routeHashOf(location.href);
    }
    // Diagnostic marker (2.4.27): the content script records its
    // trigger attempt in storage, so even if the message never
    // reaches the worker, the attempt is visible. Written once per
    // URL generation, on the first trigger event — re-fires after a
    // skip used to rewrite it every time (storage churn, and with
    // several tabs racing the marker attributed the trigger to
    // whichever tab wrote last; once-per-generation bounds that,
    // the cross-tab race itself is inherent to a single marker).
    function markAutoStartAttempt(reason) {
      if (autoStartMarkedGen === autoStartGen) return;
      autoStartMarkedGen = autoStartGen;
      try {
        chrome.storage.local.set({ 'ct-last-autostart-trigger': { url: autoStartUrl(), at: Date.now(), reason } }).catch(() => {});
      } catch {}
    }
    function sendAutoStart(reason) {
      if (autoStartAcked || autoStartInFlight) return;
      autoStartInFlight = true;
      const gen = autoStartGen;
      let attempt = 0;
      // Bounded: 5 attempts, 2s to ack each, 1s between attempts.
      // Worst case ~14s of trying, then it gives up quietly.
      const MAX_ATTEMPTS = 5;
      const ACK_TIMEOUT_MS = 2000;
      const RETRY_DELAY_MS = 1000;
      function tryOnce() {
        if (gen !== autoStartGen) return; // superseded by a URL change
        attempt++;
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          if (gen !== autoStartGen) return;
          if (attempt < MAX_ATTEMPTS) setTimeout(tryOnce, RETRY_DELAY_MS);
          // 2.4.33 (C1): give-up must re-arm the trigger, not latch it.
          // The worker never answered (message lost / worker never woke),
          // so no skip ever arrives to clear the reason. Leaving it set
          // made every later poll tick and visibilitychange a no-op — the
          // poll survived (2.4.32 T1-3) but could never fire again. Clear
          // it so the next poll tick fires a fresh send. Safe if the run
          // actually started and only the reply was lost: the worker
          // dedupes the re-fire ('dedupe' within 2 min, then 'live-own'
          // while the run is live), and that skip re-arms again.
          else { autoStartInFlight = false; autoStartFiredReason = null; scheduleAutoStartSlowRecheck(); }
        }, ACK_TIMEOUT_MS);
        try {
          // 2.4.46: carry the live page URL — sender.tab.url can still
          // hold the previous page's URL right after a navigation on
          // Vivaldi (tab-activated saw /32/ while the page was the
          // gallery overview), and the worker must gate and dedupe on
          // the page that is actually showing.
          chrome.runtime.sendMessage({ type: 'ct/auto-start', reason, url: autoStartUrl() }, (resp) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            const sendErr = chrome.runtime.lastError;
            if (gen !== autoStartGen) return;
            if (sendErr && /extension context invalidated/i.test(sendErr.message || '')) {
              // Orphaned by an extension update: no retry can ever
              // land. Stop the poll and the re-arm cycle for good;
              // the long-press pill offers a page reload instead.
              ctContextDead = true;
              autoStartInFlight = false;
              autoStartPollTerminal = true;
              autoStartSoftSkip = null;
              clearAutoStartSlowTimer();
            } else if (resp && resp.ok && resp.cacheOnly) {
              // Cache-only at free limit: keep limit soft-skip armed
              // for midnight/Pro refire, never ack forever.
              autoStartAcked = false;
              autoStartInFlight = false;
              autoStartFiredReason = null;
              autoStartSoftSkip = 'limit';
              scheduleAutoStartSlowRecheck();
            } else if (resp && resp.ok) {
              autoStartAcked = true;
              autoStartInFlight = false;
              autoStartSoftSkip = null;
              clearAutoStartSlowTimer();
            } else if (resp && resp.skipped) {
              autoStartLastSkipAt = Date.now();
              // Host is the only terminal skip: the host cannot
              // change inside one document, so re-asking only logs
              // the same line again. Limit/disabled/off are soft
              // (M5): arm the slow re-check and let the storage
              // listener fire sooner if the state flips. Dedupe /
              // live-own mean this page is already handled — clear
              // the soft state so the slow timer cannot resurrect
              // a finished page after the worker's 2-min dedupe
              // window expires. Any other skip (other-tab,
              // inactive) keeps a pending soft state armed: this
              // page still has not started.
              if (resp.reason === 'host') {
                autoStartPollTerminal = true;
                autoStartSoftSkip = null;
                clearAutoStartSlowTimer();
              } else if (['disabled', 'off', 'limit'].includes(resp.reason)) {
                autoStartSoftSkip = resp.reason;
                scheduleAutoStartSlowRecheck();
              } else if (resp.reason === 'dedupe' || resp.reason === 'live-own') {
                if (autoStartSoftSkip === 'limit') scheduleAutoStartSlowRecheck();
                else { autoStartSoftSkip = null; clearAutoStartSlowTimer(); }
              } else if (autoStartSoftSkip) {
                scheduleAutoStartSlowRecheck();
              }
              // 2.4.30 (D3): the worker received the trigger but skipped
              // the run (dedupe, live run, other tab, limit). That is a
              // terminal answer for this trigger — do not burn the retry
              // loop on it — but it must not consume the trigger forever:
              // re-arm so a later trigger event can fire again.
              autoStartInFlight = false;
              autoStartFiredReason = null;
            } else if (attempt < MAX_ATTEMPTS) {
              setTimeout(tryOnce, RETRY_DELAY_MS);
            } else {
              // 2.4.33 (C1): same re-arm as the timeout give-up — a
              // {ok:false} reply with no skip (worker catch, sender tab
              // missing) is a lost message, not a terminal answer.
              autoStartInFlight = false;
              autoStartFiredReason = null;
              scheduleAutoStartSlowRecheck();
            }
          });
        } catch (e) {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (/extension context invalidated/i.test(String((e && e.message) || ''))) {
            ctContextDead = true;
            autoStartPollTerminal = true;
            autoStartSoftSkip = null;
            clearAutoStartSlowTimer();
            autoStartInFlight = false;
          } else if (attempt < MAX_ATTEMPTS) setTimeout(tryOnce, RETRY_DELAY_MS);
          // 2.4.33 (C1): sendMessage threw — re-arm, same as the other
          // give-up paths, so the poll can fire a fresh send.
          else { autoStartInFlight = false; autoStartFiredReason = null; scheduleAutoStartSlowRecheck(); }
        }
      }
      tryOnce();
    }
    // Fire once per URL generation, from whichever trigger event
    // fires first. Records the reason in storage (diagnostic) and
    // sends with the ack+retry loop.
    function fireAutoStart(reason) {
      if (ctContextDead) return;
      if (autoStartFiredReason) return;
      autoStartFiredReason = reason;
      markAutoStartAttempt(reason);
      sendAutoStart(reason);
    }
    // M5: exact re-trigger for soft skips. The popup writes
    // 'settings' when the master switch / auto toggle flips and
    // when Pro activates; the usage record's date changes when a
    // new day's first count lands. Only an ENABLING transition
    // while a soft skip is pending fires — unrelated settings
    // writes (proLastCheck, language, this script's own trigger
    // marker) are filtered by key + old/new value, so this cannot
    // spam. Hidden page: stay armed, visibilitychange fires on
    // return instead of burning an 'inactive' skip. If a send is
    // already in flight the latch absorbs this fire and the slow
    // timer (still armed) picks the change up within its spacing.
    try {
      if (chrome.storage && chrome.storage.onChanged &&
          typeof chrome.storage.onChanged.addListener === 'function') {
        chrome.storage.onChanged.addListener((changes, area) => {
          if (area !== 'local' || !changes || ctContextDead || autoStartAcked ||
              autoStartPollTerminal || !autoStartSoftSkip) return;
          let enabling = false;
          const st = changes.settings;
          if (st) {
            const o = st.oldValue || {}, n = st.newValue || {};
            enabling = (o.extensionEnabled === false && n.extensionEnabled !== false) ||
              (o.autoTranslateOnLoad === false && n.autoTranslateOnLoad === true) ||
              (!o.proActive && !!n.proActive);
          }
          const usage = changes['ct-pro-usage'];
          if (!enabling && usage) {
            const o = usage.oldValue || {}, n = usage.newValue || {};
            enabling = !!n.date && o.date !== n.date;
          }
          if (!enabling) return;
          if (document.visibilityState !== 'visible') return;
          fireAutoStart('state-change');
        });
      }
    } catch {}
    // 2.4.31 regression fix: 2.4.30 removed the activation backstops
    // (visibilitychange / poll) because the .28 log never showed them
    // firing — but they never fired because the primary triggers won
    // the first-event-wins dedupe, not because they were useless. They
    // are the safety net for a pre-loaded page: when the worker's
    // onActivated fails (tab URL not ready), nothing else fires and
    // auto-translate dies for that switch. Restored: the visibilitychange
    // listener and the bounded poll. NOT restored: window 'focus'
    // (proven dead — window focus does not change on a tab switch).
    // 2.4.31 (R3, audit): pageshow is restored too — the poll does NOT
    // cover bfcache restore (the poll clears itself once any trigger
    // fires, so on a back/forward restore it is already gone, the
    // script does not re-run because of the __ctContentLoaded guard,
    // and no reload / tab change fires any other trigger). pageshow is
    // the bfcache trigger; visibilitychange (also restored) covers the
    // app-switch return.
    // Pre-loaded page (2.4.12, 2.4.27): Vivaldi (and Chrome) pre-load
    // the next page in the background — either as a prerender
    // (document.prerendering true) or in a background tab
    // (prerendering false, but the document is hidden). Either way the
    // script runs while the page is hidden, so a load-time AUTO_START
    // is skipped as "tab not active", and no trigger ever fires when
    // the user opens it (no reload, no 'complete', no fresh injection,
    // no URL change — the URL was already the new one at pre-load).
    // Armed unconditionally, not only when hidden at load: a page
    // visible at load that gets a skip (other-tab, limit) re-arms
    // the latch, and after the poll dies switching away and back
    // must still produce a trigger. The prerender branch had the
    // same hole after its one-shot was consumed by a skip. The
    // first-event-wins latch already prevents duplicate sends.
    // 2.4.32 (T1-4): NO {once:true} here. A one-shot listener is
    // consumed by a wasted fire: switch -> worker skips (e.g.
    // other-tab) -> content re-arms, but the listener is gone and
    // nothing ever fires again for this page. The first-event-wins
    // dedupe (autoStartFiredReason) already prevents duplicate
    // sends, so a persistent listener is safe: after an ack it
    // early-returns, after a skip it re-fires on the next switch.
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible') return;
      // Partial (hidden force-load) run acked earlier: the latch
      // would make this return a no-op (minimize/occlude/screen-lock
      // return has no tab switch to save it). Reset the latch like
      // the bfcache path and re-fire; the worker deleted its dedupe
      // record for the partial result. The flag stays until a
      // non-partial force-load clears it, so a live-own/dedupe skip
      // (partial run still finishing) retries on the next return.
      // Round16 D1 (branch parity): partial pending but
      // unacked (refire answered dedupe/live-own, latch
      // re-armed) — restart the poll so the re-fire
      // outlives the live run; the poll extension below
      // keeps it alive while the partial is pending.
      if (ctPartialForceLoadPending && !autoStartAcked && !ctContextDead) {
        startAutoStartPoll();
      }
      if (ctPartialForceLoadPending && autoStartAcked && !ctContextDead) {
        autoStartAcked = false;
        autoStartInFlight = false;
        autoStartFiredReason = null;
        autoStartLastSkipAt = 0;
        autoStartPollTerminal = false;
        autoStartSoftSkip = null;
        clearAutoStartSlowTimer();
        autoStartGen++;
        startAutoStartPoll();
      }
      fireAutoStart('visibilitychange');
    });
    if (document.prerendering) {
      // prerenderingchange keeps {once:true}: it fires once per
      // document by nature, and the poll covers its re-fire.
      document.addEventListener('prerenderingchange', () => { fireAutoStart('prerenderingchange'); }, { once: true });
    } else if (document.visibilityState === 'hidden') {
      // Pre-loaded in a background tab: wait for the switch
      // (visibilitychange above / poll below).
    } else {
      fireAutoStart('load-visible');
    }
    // pageshow backstop (2.4.27, restored 2.4.31 R3): fires on initial
    // load and on bfcache / prerender activation. If none of the above
    // fired yet and the page is visible, fire here. No {once:true}:
    // pageshow can fire while the page is still hidden (prerender
    // load), which would consume a once-listener without firing — the
    // fireAutoStart dedupe already prevents double-firing, so keep it
    // armed. This is the ONLY trigger for a bfcache restore: the
    // script does not re-run (__ctContentLoaded guard), there is no
    // reload, and the tab does not change, so no onUpdated 'complete'
    // and no onActivated ever fire.
    window.addEventListener('pageshow', (e) => {
      if (document.visibilityState !== 'visible') return;
      // bfcache restore (persisted): the ack latch survived in the
      // frozen page. If the run this page acked actually finished,
      // bfcache preserved the translated DOM — nothing to do. If
      // it failed / was cancelled / never reported (worker died),
      // the restored page shows the untranslated original and no
      // other trigger will ever fire for it: reset the latch and
      // re-trigger. The worker dedupes if it turns out a run for
      // this page is already live.
      if (e && e.persisted && autoStartAcked && ctLastRunOutcome !== 'done') {
        autoStartAcked = false;
        autoStartInFlight = false;
        autoStartFiredReason = null;
        autoStartLastSkipAt = 0;
        autoStartPollTerminal = false;
        autoStartSoftSkip = null;
        clearAutoStartSlowTimer();
        autoStartGen++;
        startAutoStartPoll();
      }
      fireAutoStart('pageshow');
    });
    // Visibility poll backstop (2.4.27, extended 2.4.28, restored
    // 2.4.31): if NO event fires at all on Vivaldi — no
    // prerenderingchange, no visibilitychange — the trigger would
    // still be dead. Poll for at most 120s (60 checks, 2s apart),
    // stop on ack. James waits ~50s on the previous page for
    // pre-translate to finish — a poll that starts at pre-load would
    // already be dead when he switches if capped at 30s. The cap must
    // outlive his wait. Bounded, and it only fires when the page is
    // actually visible.
    // 2.4.32 (T1-3): stop on ack ONLY — never on autoStartFiredReason.
    // The reason is set the instant any trigger fires, long before the
    // worker answers, so stopping on it killed the poll on its first
    // fire — exactly when a transient skip needs it to keep trying
    // (the skip re-arm clears the reason, but the poll was already
    // gone). Keeping the poll alive cannot double-send: fireAutoStart
    // early-returns while a reason is set, so a tick during an
    // in-flight send is a no-op.
    // Restartable: a same-document navigation (or bfcache restore)
    // hours into a long-lived SPA document gets a fresh 120s poll —
    // the old one-shot poll died 2 minutes after load, so a skipped
    // url-change trigger had no retry path for the document's life.
    // One interval at a time; restarting replaces it.
    let autoStartPollIv = null;
    function startAutoStartPoll() {
      if (autoStartPollIv) { clearInterval(autoStartPollIv); autoStartPollIv = null; }
      let checks = 0;
      const POLL_MAX = 60;
      const POLL_MS = 2000;
      // After a worker skip, wait before re-asking: the worker's
      // same-page dedupe window is 120s, so re-asking every 2s only
      // logs the same skip line ~60 times (the 2.4.47 log flood).
      // 30s = a quarter of that window: at most 4 re-asks per poll
      // life, and a dedupe that clears early (failed run releases
      // it) is still picked up within half a minute. Event
      // triggers (visibilitychange, url-change) bypass this spacing
      // — they mean something actually changed.
      const SKIP_RETRY_MS = 30000;
      const iv = setInterval(() => {
        if (autoStartAcked) { clearInterval(iv); return; }
        if (ctContextDead || autoStartPollTerminal) { clearInterval(iv); return; }
        checks++;
        // Round16 D1 (branch parity): while a partial
        // force-load is pending, keep the 30s-spaced
        // re-asks past POLL_MAX — a 120s poll died before
        // a long live run finished and the partial tail
        // was lost. Hard cap bounds it.
        if (checks > POLL_MAX && !ctPartialForceLoadPending) { clearInterval(iv); return; }
        // Round17 D3: no hard cap while a partial is
        // pending, unacked, and visible — the 60min cap
        // stranded the tail when a long run outlived it
        // and no terminal/visibility event followed.
        // Hidden still caps; visibility return restarts.
        if (checks > POLL_MAX * 30 &&
            !(ctPartialForceLoadPending && !autoStartAcked &&
              document.visibilityState === 'visible')) {
          clearInterval(iv); return;
        }
        // Soft skip pending: the storage listener + slow timer own
        // the re-trigger. Poll re-asks at 30s spacing would only
        // log the same skip line; the poll still spends its bounded
        // life here and dies on schedule, the slow timer outlives it.
        if (autoStartSoftSkip) return;
        if (document.visibilityState !== 'visible') return;
        if (autoStartLastSkipAt && Date.now() - autoStartLastSkipAt < SKIP_RETRY_MS) return;
        fireAutoStart('poll');
      }, POLL_MS);
      autoStartPollIv = iv;
    }
    startAutoStartPoll();
    // Partial re-fire on run finish: tab shown mid-run, worker
    // answered dedupe/live-own, poll died before the long run
    // ended — nothing re-fired and the unloaded pictures stayed
    // untranslated until a tab switch. The terminal progress
    // handler calls this; bounded per partial episode, visible
    // only, acked runs only (unacked triggers keep their own
    // poll/visibility paths). Worker dedupe was deleted for the
    // partial result; if this fire lands before that delete, the
    // dedupe skip re-arms and the restarted poll re-asks.
    ctPartialRefire = () => {
      // Round17 D3: terminal refire also when unacked
      // (dedupe/live-own skip re-armed the latch and the
      // poll may have capped out) — restart poll + fire.
      if (!ctPartialForceLoadPending || ctContextDead) return;
      if (ctLatestRunAuto === false) return; // manual tail: worker continuation owns it
      if (document.visibilityState !== 'visible') return;
      if (ctPartialRefireCount >= 3) return;
      ctPartialRefireCount++;
      autoStartAcked = false;
      autoStartInFlight = false;
      autoStartFiredReason = null;
      autoStartLastSkipAt = 0;
      autoStartPollTerminal = false;
      autoStartSoftSkip = null;
      clearAutoStartSlowTimer();
      autoStartGen++;
      startAutoStartPoll();
      fireAutoStart('partial-refire');
    };
    // Same-document URL change (reader "next" via history.pushState):
    // the URL changes but the document never reloads, so there is no
    // tabs.onUpdated 'complete' and no fresh content-script injection.
    // On Vivaldi Android that means auto-translate never starts for
    // the new page. Watch for URL changes and re-send AUTO_START.
    // The path/query matter; a fragment matters only when it is
    // route-like (routeHashOf — hash-routed readers), an anchor
    // jump is the same page.
    // NOTE: wrapping history.pushState/replaceState here was dead
    // code — content scripts run in an isolated world with their
    // own history binding, so the page's calls never hit the wrap.
    // The Navigation API's currententrychange is a document event
    // and fires in the isolated world for the page's same-document
    // navigations (pushState, replaceState, hash, traversal) where
    // the browser supports it (Chromium; Firefox support is newer
    // and unproven here). popstate + hashchange stay as the
    // everywhere-available subset; the worker's onUpdated/alarm
    // paths remain the backstop where none of these fire.
    // L9: the trigger source rides the reason (url-change:
    // navigation-api / popstate / hashchange) into the worker's
    // existing auto diag lines — a pushState-only flip can only be
    // seen by currententrychange, so that reason in James's log
    // proves it fires in the isolated world. Only the first event
    // per identity change fires (lastUrl below), so the log names
    // one source per flip and never spams.
    // L5: bare-number / p2-style fragments are ambiguous — a hash
    // reader's page route (#12, #p2) or a comment/footnote anchor
    // on an article page. routeHashOf keeps them as routes (the
    // identity the worker mirrors must not diverge), but a jump
    // whose fragment names an element that exists in the document
    // is an in-page anchor jump, not a new page: suppress the
    // trigger, keep the ack/generation. Tradeoff: a single-page
    // reader that both routes by #12 and carries an element with
    // id="12" would have its flip suppressed until the next real
    // navigation/reload/manual translate. Bare-numeric and pN ids
    // are comment/paragraph-anchor shapes; reader page containers
    // are page-12 style, so the anchor reading wins. Slash,
    // key=value and page/chapter-word fragments are unambiguous
    // routes and always fire.
    function isAnchorOnlyJump(prevUrl, newUrl) {
      if (String(prevUrl).split('#')[0] !== String(newUrl).split('#')[0]) return false;
      const hashAt = String(newUrl).indexOf('#');
      if (hashAt < 0) return false;
      const frag = String(newUrl).slice(hashAt + 1);
      if (!/^(\d+|(?:p|ch|ep)\d+)$/i.test(frag)) return false;
      try {
        let id = frag;
        try { id = decodeURIComponent(frag); } catch {}
        return !!(document.getElementById && document.getElementById(id));
      } catch { return false; }
    }
    let lastUrl = autoStartUrl();
    const onUrlChange = (source) => {
      let u;
      try { u = autoStartUrl(); } catch { return; }
      if (u === lastUrl) return;
      const prevUrl = lastUrl;
      lastUrl = u;
      if (isAnchorOnlyJump(prevUrl, u)) return;
      // Round15 D2: episode change (finer than pageIdentity)
      // resets partial/resume/window state for the new page.
      try {
        if (ctEpisodeKey(prevUrl) !== ctEpisodeKey(u)) ctResetEpisodeState();
      } catch {}
      // New page: the old ack no longer applies — reset so the new
      // page gets its own acknowledged trigger. Bumping the generation
      // also retires any retry loop still running for the old URL,
      // and the soft-skip state/timer belong to the old page.
      autoStartAcked = false;
      autoStartInFlight = false;
      autoStartFiredReason = null;
      autoStartLastSkipAt = 0;
      autoStartPollTerminal = false;
      autoStartSoftSkip = null;
      clearAutoStartSlowTimer();
      autoStartGen++;
      startAutoStartPoll();
      fireAutoStart('url-change:' + source);
    };
    try {
      if (window.navigation && typeof window.navigation.addEventListener === 'function') {
        window.navigation.addEventListener('currententrychange', () => onUrlChange('navigation-api'));
      }
    } catch {}
    window.addEventListener('popstate', () => onUrlChange('popstate'));
    window.addEventListener('hashchange', () => onUrlChange('hashchange'));
  }

  const FONT_STACK = '"Noto Sans CJK JP","Hiragino Kaku Gothic ProN","Hiragino Sans","Yu Gothic","Noto Sans",sans-serif';

  // Anti-right-click override: some sites block the context menu
  // (document.addEventListener('contextmenu', e => e.preventDefault())),
  // which also blocks the extension's "Send to Comic Translate 4 Free"
  // item. When the user right-clicks a picture, stop the event in the
  // capture phase — before the page's bubble-phase blocker runs — so
  // the browser still shows its menu. stopPropagation() does NOT call
  // preventDefault(), so the browser's default action (show the menu)
  // still happens, and the browser builds the menu from the clicked
  // element, so the image item still appears. Scoped to pictures only
  // so other custom menus (text, background) keep working. Registered
  // here, at content-script load, so it is in place before the user
  // right-clicks — the worker injects this script on page load for
  // allowed sites for exactly this reason.
  // The <img> an event actually landed on. e.target is retargeted
  // to the shadow host for images inside a shadow root, so
  // target.closest('img') misses exactly the shadow-DOM readers
  // allImages() was extended to support; composedPath() crosses
  // the shadow boundary and names the real element.
  function eventImage(e) {
    try {
      if (e && typeof e.composedPath === 'function') {
        for (const n of e.composedPath()) {
          if (n && n.tagName === 'IMG') return n;
        }
      }
    } catch {}
    const t = e && e.target;
    if (!t) return null;
    return t.tagName === 'IMG' ? t : (t.closest ? t.closest('img') : null);
  }
  function unblockImageContextMenu(e) {
    if (eventImage(e)) e.stopPropagation();
  }
  window.addEventListener('contextmenu', unblockImageContextMenu, true);

  // Long-press translate icon (2.4.3): the browser's context menu item
  // ("Send to Comic Translate 4 Free") is broken on Vivaldi Android (tap
  // does nothing) and unsupported on Firefox Android (the menus API does
  // not exist there, Bug 1595822), so the menu cannot start a single-image
  // translation on phones. Instead, when the user long-presses an image,
  // show a small floating icon; tap it to translate just that image, and
  // the icon goes away. A long-press fires `contextmenu`; a mouse
  // right-click fires it too, so tell them apart by the last touch: only
  // a touch within the last 1.5s counts as a long-press (desktop
  // right-click keeps using the working menu item, no icon). The browser
  // menu is NOT suppressed (2.4.9): it stays fully working. The pill
  // docks to the left or right edge of the screen at the press height
  // (2.4.25): left half of the screen -> left edge, right half ->
  // right edge, so it sits next to the finger and clear of the menu.
  // It stays put when the user taps to dismiss the menu — it disappears
  // only on tap, on scroll, or after 8s.
  let lpIcon = null, lpIconTimer = null, lpLastTouch = null;
  function hideLpIcon() {
    try {
      if (lpIconTimer) { clearTimeout(lpIconTimer); lpIconTimer = null; }
      if (lpIcon) { lpIcon.remove(); lpIcon = null; }
    } catch {}
  }
  try {
    window.addEventListener('touchstart', e => {
      try {
        const t = (e.touches && e.touches[0]) || null;
        lpLastTouch = t ? { at: Date.now(), x: t.clientX, y: t.clientY } : null;
      } catch {}
    }, { capture: true, passive: true });
    window.addEventListener('touchend', () => { lpLastTouch = null; }, { capture: true, passive: true });
    window.addEventListener('touchcancel', () => { lpLastTouch = null; }, { capture: true, passive: true });
  } catch {}
  window.addEventListener('contextmenu', e => {
    try {
      hideLpIcon();
      const img = eventImage(e);
      if (!img) return;
      // Long-press only: a touch must have started recently. A mouse
      // right-click has no preceding touchstart.
      if (!lpLastTouch || Date.now() - lpLastTouch.at > 1500) return;
      // realSrc, not the live src: a lazy image still shows its shared
      // placeholder, and the worker matches by the real (data-src) URL.
      const src = realSrc(img) || '';
      if (!src) return;
      // Tell the background the real URL now, while the long-press is
      // fresh: the browser's context-menu click only carries info.srcUrl,
      // which is the placeholder on lazy pages, so the menu send would
      // translate nothing. The background keeps this per tab and the menu
      // handler prefers it when it is recent (see LONGPRESS_SRC).
      // 2.4.46: also send the element's uid — the menu send matched by
      // URL alone and took the FIRST element with that URL, so on a page
      // holding a second copy of the same picture (hidden preload) the
      // translation landed on the hidden copy: the run said "done" while
      // the picture on screen stayed original (James, Vivaldi). The uid
      // names the exact picture he pressed, like the pill tap already does.
      try {
        chrome.runtime.sendMessage({ type: 'ct/longpress-src', srcUrl: src, uid: ensureImgUid(img) }, () => {
          // An invalidated context (extension updated under this
          // page) proves this script is orphaned: the pill below
          // becomes a reload prompt instead of a dead translate tap.
          try {
            const err = chrome.runtime.lastError;
            if (err && /extension context invalidated/i.test(err.message || '')) ctContextDead = true;
          } catch {}
        });
      } catch (e) {
        if (/extension context invalidated/i.test(String((e && e.message) || ''))) ctContextDead = true;
      }
      // The browser menu is NOT suppressed: it opens as normal next to
      // the pill. A mouse right-click has no recent touchstart, so it
      // returned above and the menu still shows with the extension item.
      const btn = document.createElement('button');
      btn.id = 'ct-lp-icon';
      // Orphaned by an extension update: translating is impossible
      // from this script, a page reload is the only fix — say so
      // on the pill instead of looping dead taps.
      let title = ctContextDead ? 'Extension updated — tap to reload the page' : 'Translate this image';
      if (!ctContextDead) {
        try {
          const m = (typeof chrome !== 'undefined' && chrome.i18n) ? chrome.i18n.getMessage('translate_this_image') : '';
          if (m) title = m;
        } catch {}
      }
      btn.title = title;
      btn.setAttribute('aria-label', title);
      // The extension's own icon + the words "Translate this image":
      // the icon alone is not clear enough on a manga page. The
      // label is added outside the icon try: getURL throws in an
      // invalidated context, and the reload prompt must not lose
      // its text with the icon.
      let lpLabel = null;
      try {
        const im = document.createElement('img');
        im.src = chrome.runtime.getURL('icons/icon48.png');
        im.alt = '';
        im.style.cssText = 'width:24px;height:24px;border:0;display:block;pointer-events:none;flex:0 0 auto;';
        btn.appendChild(im);
      } catch {}
      try {
        const sp = document.createElement('span');
        sp.textContent = title;
        sp.style.cssText = 'white-space:nowrap;pointer-events:none;';
        btn.appendChild(sp);
        lpLabel = sp;
      } catch {}
      // Dock to the left or right edge at the press height (James,
      // 2026-12-03): left half of the screen -> left edge, right half
      // -> right edge. The pill's vertical position matches the
      // long-press Y so it sits next to the finger, clamped so the
      // 44px pill stays fully on screen. The browser menu opens near
      // the finger, so the pill is at the edge, clear of it.
      const vw = window.innerWidth || 0;
      const vh = window.innerHeight || 0;
      const leftHalf = lpLastTouch && lpLastTouch.x < vw / 2;
      let py = lpLastTouch ? lpLastTouch.y : 8;
      py = Math.max(8, Math.min(vh - 44 - 8, py));
      const edge = leftHalf ? 'left:8px;' : 'right:8px;';
      // 44px tall (phone touch target) and 20% transparent.
      btn.style.cssText = 'position:fixed;' + edge + 'top:' + py + 'px;z-index:2147483647;max-width:calc(100vw - 16px);' +
        'display:flex;align-items:center;gap:8px;box-sizing:border-box;height:44px;' +
        'background:#1c1c22;color:#fff;font:700 15px/1 sans-serif;' +
        'border:2px solid #4a90d9;border-radius:28px;padding:8px 14px;opacity:0.8;' +
        'box-shadow:0 4px 16px rgba(0,0,0,.6);cursor:pointer;';
      // Put the pill back if the tap never reached the background, so a
      // dead tap is visible and retryable instead of silently doing nothing.
      const reshowLpIcon = () => {
        try {
          document.documentElement.appendChild(btn);
          lpIcon = btn;
          lpIconTimer = setTimeout(hideLpIcon, 8000);
          window.addEventListener('scroll', hideLpIcon, { capture: true, passive: true, once: true });
        } catch {}
      };
      btn.addEventListener('click', ev => {
        try { ev.stopPropagation(); ev.preventDefault(); } catch {}
        hideLpIcon();
        if (ctContextDead) {
          try { location.reload(); } catch {}
          return;
        }
        try {
          // A1 (2.4.30): re-resolve the URL at tap time — the src
          // captured at long-press can be stale by the time the user
          // taps (lazy-load swap, CDN host rotation, page re-render).
          // The img element is in scope here. Also send its uid:
          // element identity survives a src change, so the worker
          // tries find-by-uid first.
          const freshSrc = realSrc(img) || src;
          const uid = ensureImgUid(img);
          chrome.runtime.sendMessage({ type: 'ct/translate-image', srcUrl: freshSrc, uid }, (r) => {
            // The worker replies {ok:true} as soon as the tap lands
            // (the run itself reports through the status pill). Re-show
            // the pill only on an explicit failure reply, or when the
            // message never reached a listener at all (no receiving end /
            // invalidated context — a dead tap the user must see and be
            // able to retry). A closed port with no reply is NOT a dead
            // tap: older workers returned the run promise without
            // replying, and treating that lastError as "never reached
            // the background" re-showed the pill after a successful tap,
            // so a second tap cancelled the run it just started.
            try {
              if (r && r.ok === false) { reshowLpIcon(); return; }
              const err = chrome.runtime.lastError;
              if (err && /receiving end does not exist|could not establish connection|extension context invalidated/i.test(err.message || '')) {
                if (/extension context invalidated/i.test(err.message || '')) {
                  // Orphaned script: re-showing the same translate
                  // pill loops dead taps forever. Turn it into the
                  // reload prompt (the click handler reloads when
                  // ctContextDead is set).
                  ctContextDead = true;
                  if (lpLabel) lpLabel.textContent = 'Extension updated — tap to reload the page';
                  btn.title = 'Extension updated — tap to reload the page';
                }
                reshowLpIcon();
              }
            } catch { reshowLpIcon(); }
          });
        } catch (e) {
          if (/extension context invalidated/i.test(String((e && e.message) || ''))) {
            ctContextDead = true;
            if (lpLabel) lpLabel.textContent = 'Extension updated — tap to reload the page';
            btn.title = 'Extension updated — tap to reload the page';
          }
          reshowLpIcon();
        }
      });
      // A previous (orphaned) copy's pill can still be in the DOM
      // with the same id — remove stale ones so only this pill shows.
      try { document.querySelectorAll('#ct-lp-icon').forEach(el => el.remove()); } catch {}
      document.documentElement.appendChild(btn);
      lpIcon = btn;
      // Gone on tap, on scroll, or after 8s. NOT on a tap elsewhere:
      // the tap that dismisses the browser menu must leave the pill
      // there, so the user can still tap it after the menu is gone.
      lpIconTimer = setTimeout(hideLpIcon, 8000);
      try {
        window.addEventListener('scroll', hideLpIcon, { capture: true, passive: true, once: true });
      } catch {}
    } catch {}
  }, true);

  // Browser canvas size guards (mirrors src/shared/image-ops.js renderScale —
  // this is a classic script, no modules, so the constants are duplicated).
  // Chrome ~16384px side, Firefox ~11180, Safari ~4096-8192.
  const MAX_RENDER_MP = 16;
  const MAX_RENDER_SIDE = 8192;
  function renderScale(w, h) {
    if (!(w > 0 && h > 0)) return 1;
    return Math.min(1,
      Math.sqrt(MAX_RENDER_MP * 1e6 / (w * h)),
      MAX_RENDER_SIDE / Math.max(w, h));
  }

  // ------------------------------------------------------------ text utils
  // Port of ogkalu2/comic-translate's shrink_bbox (Apache License 2.0,
  // https://github.com/ogkalu2/comic-translate): `pct` is the TOTAL shrink, applied
  // centered, i.e. pct/2 inset per side. shrink_bbox(b, 0.3) leaves 70% of
  // the bubble's width/height (15% per side), NOT 40% (30% per side).
  function shrinkBbox(xyxy, pct) {
    const [x1, y1, x2, y2] = xyxy;
    const cx = (x1 + x2) / 2, cy = (y1 + y2) / 2;
    const w = (x2 - x1) * (1 - pct), h = (y2 - y1) * (1 - pct);
    if (w <= 0 || h <= 0) return [x1, y1, x2, y2];
    return [cx - w / 2, cy - h / 2, cx + w / 2, cy + h / 2];
  }

  // Port of get_best_render_area + adjust_blks_size: bubble interior (ogkalu2's
  // shrink_bbox with 0.3 = 30% total shrink, i.e. 15% inset per side), else
  // the text box; -5px each side except zh source.
  function renderAreaFor(block, srcLang) {
    let area = (block.text_class === 'text_bubble' && block.bubble_xyxy)
      ? shrinkBbox(block.bubble_xyxy, 0.3)
      : block.xyxy.slice();
    // 5px inset was for Latin source text (to avoid bubble outlines).
    // Don't apply it to CJK sources — vertical CJK in small bubbles
    // gets over-shrunk (e.g. 44px bubble -> 20px render width).
    const isCjkSrc = ['ja', 'zh-CN', 'zh-TW', 'ko'].includes(srcLang);
    if (!isCjkSrc) {
      area = [area[0] + 5, area[1] + 5, area[2] - 5, area[3] - 5];
    }
    return area;
  }

  const isCJK = s => /[\u3040-\u30ff\u4e00-\u9faf\uac00-\ud7af]/.test(s);

  function wrapGreedy(ctx, text, maxW) {
    // word wrap for spaced text, char wrap for CJK / long words
    const words = text.split(/(\s+)/).filter(t => t.length);
    const lines = [];
    let cur = '';
    const push = () => { if (cur) lines.push(cur); cur = ''; };
    for (const w of words) {
      if (/^\s+$/.test(w)) { cur += w; continue; }
      const trial = cur + w;
      if (ctx.measureText(trial).width <= maxW || !cur.trim()) {
        if (ctx.measureText(trial).width <= maxW) { cur = trial; continue; }
        // single word too long: char-break it
        push();
        let cw = '';
        for (const ch of w) {
          if (ctx.measureText(cw + ch).width > maxW && cw) { lines.push(cw); cw = ''; }
          cw += ch;
        }
        cur = cw;
      } else {
        push();
        cur = w;
      }
    }
    push();
    // CJK: also break lines that are still too wide, char by char
    const out = [];
    for (const line of lines) {
      if (ctx.measureText(line).width <= maxW || !isCJK(line)) { out.push(line); continue; }
      let cw = '';
      for (const ch of line) {
        if (ctx.measureText(cw + ch).width > maxW && cw) { out.push(cw); cw = ''; }
        cw += ch;
      }
      if (cw) out.push(cw);
    }
    return out.filter(l => l.length);
  }

  // Largest font size in [minSize, initSize] whose wrapped text fits.
  // Binary search (~7 iterations) replaces the old 0.75px linear scan (~40
  // iterations, each doing a full wrap + measure pass). "Fits" is monotonic
  // in size, so the search converges to the largest fitting size.
  function fitFont(ctx, text, rw, rh, initSize, minSize, vertical) {
    // Early exit: degenerate box — skip the binary search entirely.
    if (!(rw > 0 && rh > 0)) {
      const size = minSize;
      ctx.font = `${size}px ${FONT_STACK}`;
      return vertical
        ? { size, lines: wrapVertical(text, 1), lh: size * 1.18 }
        : { size, lines: [text], lh: size * 1.18 };
    }
    const fits = (size) => {
      // Cache the font string per size probe — wrapGreedy/wrapVertical call
      // measureText many times but the font only changes here.
      ctx.font = `${size}px ${FONT_STACK}`;
      const lh = size * 1.18;
      if (vertical) {
        // charsPerCol must be >= 1: rh < lh (tiny box) would give 0 and hang
        // wrapVertical forever on `i += 0`.
        const cols = wrapVertical(text, Math.max(1, Math.floor(rh / lh)));
        return { ok: cols.length * (size * 1.05) <= rw, lines: cols, lh };
      }
      const lines = wrapGreedy(ctx, text, rw);
      const maxW = lines.reduce((m, l) => Math.max(m, ctx.measureText(l).width), 0);
      return { ok: lines.length * lh <= rh && maxW <= rw, lines, lh };
    };
    let best = null;
    let lo = minSize, hi = initSize;
    // 10 iterations: 0.5px precision is enough (16 was overkill — each
    // iteration re-wraps and re-measures every line).
    for (let i = 0; i < 10 && hi - lo > 0.5; i++) {
      const mid = (lo + hi) / 2;
      const r = fits(mid);
      if (r.ok) { best = { size: mid, lines: r.lines, lh: r.lh }; lo = mid; }
      else hi = mid;
    }
    if (!best) {
      const size = minSize;
      ctx.font = `${size}px ${FONT_STACK}`;
      best = vertical
        ? { size, lines: wrapVertical(text, Math.max(1, Math.floor(rh / (size * 1.18)))), lh: size * 1.18 }
        : { size, lines: wrapGreedy(ctx, text, rw), lh: size * 1.18 };
    }
    return best;
  }

  function wrapVertical(text, charsPerCol) {
    const clean = text.replace(/\s+/g, '');
    const cols = [];
    for (let i = 0; i < clean.length; i += charsPerCol) cols.push(clean.slice(i, i + charsPerCol));
    return cols.length ? cols : [''];
  }

  function luminance(css) {
    const s = String(css || '').trim();
    // Hex: font_color is hex ('#000000' default) — the old rgb-only match
    // never parsed it and always returned 0 (white outline even for
    // light text). Accept #rgb and #rrggbb.
    let m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(s);
    if (m) {
      let h = m[1];
      if (h.length === 3) h = h.split('').map(c => c + c).join('');
      const r = parseInt(h.slice(0, 2), 16), g = parseInt(h.slice(2, 4), 16), b = parseInt(h.slice(4, 6), 16);
      return (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    }
    m = /rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)/.exec(s);
    if (!m) return 0;
    return (0.299 * +m[1] + 0.587 * +m[2] + 0.114 * +m[3]) / 255;
  }

  // Auto font size from the ORIGINAL text: estimate the glyph size the source
  // text was set in from its detector text box and character count (area
  // model: each glyph occupies ~size^2 * lineHeight). The render starts
  // from 1.2x this size (capped by the maximum, floored by the minimum)
  // and only shrinks until the translation fits the area.
  function estimateFontSize(block, maxSize, minSize) {
    const text = (block.text || '').replace(/\s+/g, '');
    const n = Math.max(1, [...text].length);
    const xy = block.xyxy || [0, 0, 0, 0];
    const w = Math.max(1, xy[2] - xy[0]), h = Math.max(1, xy[3] - xy[1]);
    let est = Math.sqrt((w * h) / (n * 1.18));
    if (!isFinite(est) || est <= 0) est = maxSize;
    return Math.min(maxSize, Math.max(minSize, est));
  }

  function drawBlock(ctx, block, srcLang, maxSize, minSize, verticalPref) {
    const text = (block.translation || block.text || '').trim();
    if (!text) return null;
    const area = renderAreaFor(block, srcLang);
    const [x1, y1, x2, y2] = area;
    const rw = Math.max(8, x2 - x1), rh = Math.max(8, y2 - y1);
    // Vertical switch (Settings, 2026-12-16): explicit true/false wins.
    // Unset = language default — Korean horizontal (modern usage; user
    // report 2026-12-16), other CJK vertical in tall boxes. The unset
    // check is per-block on the text itself, so it holds even before
    // any settings were ever saved.
    const hasHangul = /[\uac00-\ud7af]/.test(text);
    const verticalAllowed = typeof verticalPref === 'boolean' ? verticalPref : !hasHangul;
    const vertical = verticalAllowed && isCJK(text) && rh > rw * 1.5;
    const autoSize = estimateFontSize(block, maxSize, minSize);
    // Start from 1.2x the estimated original size (not maxSize): the estimate
    // is approximate (box area + char count), so 1.2x gives headroom to reach
    // the original size. fitFont then shrinks until it fits the box.
    // Capped by maxSize, floored by minSize — "not too big nor too small".
    const startSize = Math.min(maxSize, Math.max(minSize, autoSize * 1.2));
    const { size, lines, lh } = fitFont(ctx, text, rw, rh, startSize, minSize, vertical);
    ctx.font = `${size}px ${FONT_STACK}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const fg = block.font_color || '#000000';
    const outline = luminance(fg) > 0.5 ? 'rgba(0,0,0,0.9)' : 'rgba(255,255,255,0.9)';
    ctx.lineWidth = Math.max(2, size / 7);
    ctx.lineJoin = 'round';
    ctx.strokeStyle = outline;
    ctx.fillStyle = fg;
    // Hard guarantee: wrapped text stays inside the render area even when the
    // translation cannot fit at the minimum font size. The fit loop above
    // shrinks until it fits; this clip only bites in the fallback case.
    ctx.save();
    ctx.beginPath();
    ctx.rect(x1, y1, rw, rh);
    ctx.clip();
    if (vertical) {
      const colW = size * 1.05;
      const totalW = lines.length * colW;
      const startX = (x1 + x2) / 2 + totalW / 2 - colW / 2;
      lines.forEach((col, ci) => {
        const x = startX - ci * colW;
        const chars = [...col];
        const totalH = chars.length * lh;
        let y = y1 + (rh - totalH) / 2 + lh / 2;
        for (const ch of chars) {
          ctx.strokeText(ch, x, y);
          ctx.fillText(ch, x, y);
          y += lh;
        }
      });
    } else {
      const cx = (x1 + x2) / 2;
      const totalH = lines.length * lh;
      let y = y1 + (rh - totalH) / 2 + lh / 2;
      for (const line of lines) {
        ctx.strokeText(line, cx, y);
        ctx.fillText(line, cx, y);
        y += lh;
      }
    }
    ctx.restore();
    return { render_xyxy: area.map(v => Math.round(v)), render_font_size: Math.round(size * 10) / 10, auto_font_size: Math.round(autoSize * 10) / 10, vertical };
  }

  // ------------------------------------------------------------ main image
  // The page's own picture: largest fully-loaded <img> on the page.
  let mainImgEl = null;

  // Collect <img> elements from light DOM and shadow DOMs (some readers
  // render pages inside shadow roots; document.images misses those).
  // The shadow-root scan is cached per "image run" (see _imgScanCache) —
  // querySelectorAll('*') on every find is slow on large pages.
  let _imgScanCache = null;
  function invalidateImageCache() { _imgScanCache = null; }

  function collectShadowImages(root, depth, out) {
    if (depth > 3) return;
    let els;
    try { els = root.querySelectorAll('*'); } catch { return; }
    for (const el of els) {
      let sr = null;
      try { sr = el.shadowRoot; } catch { continue; }
      if (sr) {
        try { out.push(...sr.querySelectorAll('img')); } catch { /* best-effort */ }
        collectShadowImages(sr, depth + 1, out);
      }
    }
  }

  // Keep in sync with popup.js collectPageHostsInFrame.
  function collectPageHostsInFrame(minSize) {
    // Eligible page pictures only (James, 2026-12-30): an Allow asks
    // once for the site + hosts of pictures that could actually be
    // translated. Backgrounds, avatars/thumbnails below the size gate,
    // video posters, inputs, links/scripts/iframes never contribute a
    // host. Keep in sync between popup.js and content.js.
    const min = Math.min(4000, Math.max(100, Number(minSize) || 460));
    const hosts = new Set();
    // Placeholder-name test, same token rules as content
    // isPlaceholderUrl (sprite/empty/pixel included — the old
    // substring regex missed them, and addImg asked for the
    // placeholder/sprite host that is never fetched when a real
    // lazy URL exists). Ask for the real host only: placeholder
    // URLs contribute no host; if the placeholder-named file is
    // the picture after all, the run gate asks for its host then.
    const isPlaceholderHostUrl = (raw) => {
      const s = String(raw || '');
      if (/^(data|blob):/i.test(s)) return true;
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
    };
  // Cross-host private/localhost picture hosts never join the
    // grant ask: the same-host rule blocks fetching them whatever
    // grant the user gives. Same-host private (this frame's host)
    // stays. Self-contained twin in popup.js/content.js collectors;
    // keep in sync with isPrivateHost in site-access.js.
    const isPrivateCollectorHost = (h) => {
      h = String(h || '').toLowerCase().replace(/\.$/, '');
      if (!h) return false;
      if (h === 'localhost' || h.endsWith('.localhost') || h === 'local' ||
          h.endsWith('.local') || h.endsWith('.internal') || h.endsWith('.home.arpa')) return true;
      const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
      if (m) {
        const a = Number(m[1]), b = Number(m[2]);
        return a === 0 || a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) ||
          (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
      }
      if (h.includes(':')) {
        let t = h.replace(/^\[|\]$/g, '').split('%')[0];
        const v4 = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(t);
        if (v4) {
          const o = v4.slice(1).map(Number);
          t = t.slice(0, v4.index) + ((o[0] << 8) | o[1]).toString(16) + ':' + ((o[2] << 8) | o[3]).toString(16);
        }
        const halves = t.split('::');
        if (halves.length > 2) return true;
        const part = x => (x === '' ? [] : x.split(':'));
        let groups;
        if (halves.length === 2) {
          const l = part(halves[0]), r = part(halves[1]);
          if (l.length + r.length > 7) return true;
          groups = [...l, ...Array(8 - l.length - r.length).fill('0'), ...r];
        } else {
          groups = part(t);
          if (groups.length !== 8) return true;
        }
        const g = groups.map(x => (/^[0-9a-f]{1,4}$/.test(x) ? parseInt(x, 16) : NaN));
        if (g.some(Number.isNaN)) return true;
        const priv4 = (a, b) => a === 127 || a === 10 || a === 0 ||
          (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
          (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
        if (g.slice(0, 5).every(n => n === 0) && (g[5] === 0xffff || g[5] === 0)) return priv4(g[6] >> 8, g[6] & 0xff);
        if (g[0] === 0x2002) return priv4(g[1] >> 8, g[1] & 0xff);
        if (g[0] === 0x2001 && g[1] === 0) return priv4(g[2] >> 8, g[2] & 0xff);
        return (g[0] & 0xe000) !== 0x2000;
      }
      return false;
    };
    const addUrl = (raw) => {
      try {
        const s = String(raw || '').trim();
        if (!s || /^(data|blob|javascript|about):/i.test(s)) return;
        if (isPlaceholderHostUrl(s)) return; // real host only
        const u = new URL(s, location.href);
        const hn = u.hostname.toLowerCase();
        if (/^https?:$/.test(u.protocol) && hn &&
            !(isPrivateCollectorHost(hn) && hn !== String(location.hostname || '').toLowerCase())) hosts.add(u.protocol.replace(':', '') + '://' + hn); // scheme://host (round8 B2)
      } catch {}
    };
    const srcsetUrls = (raw) => {
      // Spec-shaped scan: a candidate URL runs to the next whitespace
      // (commas inside it stay part of the URL); descriptors then run
      // to the next comma. data: candidates are skipped whole.
      const urls = [];
      const s = String(raw || '');
      let i = 0;
      while (i < s.length) {
        while (i < s.length && /[\s,]/.test(s[i])) i++;
        if (i >= s.length) break;
        let j = i;
        while (j < s.length && !/\s/.test(s[j])) j++;
        let url = s.slice(i, j);
        if (url.endsWith(',')) { url = url.replace(/,+$/, ''); i = j; }
        else {
          let k = j;
          while (k < s.length && s[k] !== ',') k++;
          i = k + 1;
        }
        if (url && !/^(data|blob):/i.test(url)) urls.push(url);
      }
      return urls;
    };
    const addSrcset = (raw) => { for (const u of srcsetUrls(raw)) addUrl(u); };
    // Picture identity for the translated-marker check below:
    // the STABLE identity (round12 D2), same normalization as
    // content imageIdentity / SW picIdentityKey / pro
    // proUsageKey — size/signature query params stripped,
    // nhentai/hath/Drive file-id shapes merged. Full-query
    // identity read a translated picture's size variant / rotated
    // signed URL / i1->i2 host / Drive thumbnail shape as a NEW
    // picture, so its host joined the grant ask for work already
    // done. A placeholder lazy value names no picture (identity
    // ''), but the marker itself may be a placeholder-NAMED real
    // picture (stored only when big), so it is judged with
    // allowPlaceholder. Self-contained: this collector is
    // serialized into frames, so the sets live inside it.
    const picIdentity = (raw, allowPlaceholder) => {
      const s = String(raw || '').trim();
      if (!s || /^(data|blob|javascript|about):/i.test(s)) return '';
      if (!allowPlaceholder && isPlaceholderHostUrl(s)) return '';
      try {
        const u = new URL(s, location.href);
        if (!/^https?:$/.test(u.protocol)) return '';
        const VOLATILE_Q = new Set(['w','h','width','height','size','quality','expires','signature','sig','policy','key-pair-id','auditcontext','utm_source','utm_medium','utm_campaign','awsaccesskeyid','googleaccessid','hdnea','hdntl','hdnts','__gda__','__token__','imwidth','imheight','imdensity','imformat','impolicy','ixlib','keystamp']);
        const AZURE_SAS_Q = new Set(['sv','ss','srt','sp','se','st','spr','sr','si','sip','ses','sdd','skoid','sktid','skt','ske','sks','skv']);
        const IMGIX_Q = new Set(['fit','auto','fm','format','dpr','ar','q','sat','bri','con','exp','gam','sharp','blur','px','palette','colors','cs','chromasub','dl','dpi','fill','fill-color','invert','nr','nrs','bg','s','usm','usmrad','vib','high','shad','lossless','min-w','min-h','max-w','max-h']);
        const host = u.hostname.toLowerCase();
        const azure = /(^|\.)(blob\.core\.windows\.net|azureedge\.net|azurefd\.net)$/.test(host) ||
          (u.searchParams.has('sig') && u.searchParams.has('sv'));
        const imgix = host.endsWith('.imgix.net') || u.searchParams.has('ixlib');
        const signed = azure || imgix || [...u.searchParams.keys()].some(k => { const lk = k.toLowerCase(); return ['expires','signature','sig','policy','key-pair-id','hdnea','hdntl','hdnts','__token__','__gda__','awsaccesskeyid','googleaccessid'].includes(lk) || lk.startsWith('x-amz-') || lk.startsWith('x-goog-'); });
        const kept = [...u.searchParams].filter(([k]) => { const lk = k.toLowerCase();
          return !((lk === 'auth' || lk === 'token') && signed) && !VOLATILE_Q.has(lk) && !lk.startsWith('utm_') &&
            !lk.startsWith('x-amz-') && !lk.startsWith('x-goog-') &&
            !(azure && AZURE_SAS_Q.has(lk)) && !(imgix && IMGIX_Q.has(lk)); }).sort();
        const stableQ = kept.length ? '?' + new URLSearchParams(kept).toString() : '';
        let path = u.pathname;
        let origin = u.origin;
        if (/^i\d+\.nhentai\.net$/i.test(host)) return 'nhentai-cdn:' + path;
        if (/(^|\.)hath\.network$/i.test(host)) return 'hath:/' + path.split('/').map(seg => seg.split(';').filter(part => !/^keystamp=/i.test(part)).join(';')).filter(Boolean).join('/') + stableQ;
        if (/(^|\.)google(usercontent)?\.com$/i.test(host)) {
          path = path.replace(/=[^/]*$/, '');
          origin = origin.replace('lh3.google.com', 'lh3.googleusercontent.com');
          const fid = /\/(?:d|drive-usercontent)\/([A-Za-z0-9_-]{10,})/.exec(path);
          if (fid) return 'google-file:' + fid[1];
        }
        return origin + path + stableQ;
      } catch { return ''; }
    };
    const attr = (el, n) => {
      try { return el.getAttribute ? el.getAttribute(n) : null; } catch { return null; }
    };
    const eligible = (im) => {
      let w = 0, h = 0;
      try { const r = im.getBoundingClientRect(); w = r.width || 0; h = r.height || 0; } catch {}
      const nat = Math.max(im.naturalWidth || 0, im.naturalHeight || 0);
      const known = Math.max(nat,
        parseInt(attr(im, 'width') || '0', 10) || 0,
        parseInt(attr(im, 'height') || '0', 10) || 0);
      // Long dimension at/above the worker minimum: this picture can
      // be translated — including a long-strip slice displayed
      // 800x100 (one dimension under the old 120px floor). Thumbnails
      // and icons stay out: both dimensions under the limit means the
      // long dimension is too. Keep in sync with
      // displayedPictureEligible in site-access.js.
      if (w > 0 && h > 0 && Math.max(w, h) >= min) return true;
      const live = im.currentSrc || im.src || '';
      const lazyReal = ['data-src', 'data-original', 'data-lazy-src', 'data-lazy', 'data-url']
        .map((n) => attr(im, n)).find((v) => v && !isPlaceholderHostUrl(v)) ||
        (((attr(im, 'data-srcset') || '') + ' ' + (attr(im, 'data-lazy-srcset') || '')).split(/[\s,]+/)
          .find((v) => v && !/^(data|blob):/i.test(v) && !isPlaceholderHostUrl(v) && /[/.]/.test(v)) || '');
      const placeholder = !live || isPlaceholderHostUrl(live);
      if (w > 0 && h > 0) {
        // Final displayed box below the gate (avatar, thumbnail): not
        // eligible, however big the file is. (A slice above the limit
        // already returned true above, placeholder or not — its host
        // must be in the one grant ask.)
        return false;
      }
      // A dimension is unknown (not laid out / height auto before
      // load): a known-big picture, or a page-width picture still
      // loading, can become eligible. Unknown-size hidden pictures
      // are not proven eligible — if one appears later, its host is
      // asked for then (popup/pill), never silently.
      if (known >= min) return true;
      return Math.max(w, h) >= min && !!((live && !placeholder) || lazyReal);
    };
    const addImg = (im) => {
      if (!eligible(im)) return;
      // Already translated (our data: render over a known original):
      // no fetch will run for this picture, so its host must not join
      // the grant ask — a translated-only host surfaced a grant row
      // for work already done. A host with an untranslated picture
      // still joins via that picture. A live http src is a new
      // picture on a reused element, never skipped. The skip needs a
      // VALID marker whose identity still matches every real lazy /
      // srcset identity on the element (round-4 HIGH D1): a reused
      // element keeps our data: render + stale marker while the site
      // points data-src/srcset at the NEXT picture on a new host —
      // skipping then kept that host out of the one grant ask and
      // the new picture could never fetch. A stale marker also must
      // not add its old host below.
      const liveSrc = im.currentSrc || im.src || '';
      const markerId = picIdentity(attr(im, 'data-ct-original'), true);
      let staleMarker = false;
      if (markerId) {
        const lazyIds = ['src', 'data-src', 'data-original', 'data-lazy-src',
          'data-lazy', 'data-url'].map((n) => picIdentity(attr(im, n))).filter(Boolean);
        const setIds = [...srcsetUrls(attr(im, 'srcset')),
          ...srcsetUrls(attr(im, 'data-srcset')),
          ...srcsetUrls(attr(im, 'data-lazy-srcset'))]
          .map((u) => picIdentity(u)).filter(Boolean);
        try {
          const pic = im.parentElement;
          if (pic && (pic.tagName || '').toLowerCase() === 'picture' && pic.querySelectorAll) {
            for (const src of pic.querySelectorAll('source')) {
              for (const n of ['src', 'data-src', 'data-lazy-src']) {
                const id = picIdentity(attr(src, n));
                if (id) lazyIds.push(id);
              }
              for (const u of [...srcsetUrls(attr(src, 'srcset')),
                ...srcsetUrls(attr(src, 'data-srcset')),
                ...srcsetUrls(attr(src, 'data-lazy-srcset'))]) {
                const id = picIdentity(u);
                if (id) setIds.push(id);
              }
            }
          }
        } catch {}
        const liveId = picIdentity(liveSrc);
        staleMarker = (!!liveId && liveId !== markerId) ||
          lazyIds.some((id) => id !== markerId) ||
          (setIds.length > 0 && !setIds.includes(markerId));
        if (/^data:/i.test(liveSrc) && !staleMarker) return;
      }
      addUrl(im.currentSrc);
      for (const n of ['src', 'data-src', 'data-original', 'data-lazy-src',
        'data-lazy', 'data-url', 'data-ct-original']) {
        if (staleMarker && n === 'data-ct-original') continue;
        addUrl(attr(im, n));
      }
      addSrcset(attr(im, 'srcset'));
      addSrcset(attr(im, 'data-srcset'));
      addSrcset(attr(im, 'data-lazy-srcset'));
      // <picture><source> candidates for this same eligible picture.
      try {
        const pic = im.parentElement;
        if (pic && (pic.tagName || '').toLowerCase() === 'picture' && pic.querySelectorAll) {
          for (const src of pic.querySelectorAll('source')) {
            addUrl(attr(src, 'src')); addUrl(attr(src, 'data-src')); addUrl(attr(src, 'data-lazy-src'));
            addSrcset(attr(src, 'srcset')); addSrcset(attr(src, 'data-srcset')); addSrcset(attr(src, 'data-lazy-srcset'));
          }
        }
      } catch {}
    };
    const scan = (root, depth) => {
      if (!root || depth > 4) return;
      // Pictures first, with no element cap: thousands of filler
      // elements before the comic pictures cannot starve the scan,
      // and no computed-style read over every element is needed.
      let imgs = [];
      try { imgs = root.querySelectorAll('img'); } catch { return; }
      for (const im of imgs) { try { addImg(im); } catch {} }
      // Shadow roots (reader pages render inside them): checking the
      // shadowRoot property only is cheap even on a huge page.
      let els = [];
      try { els = root.querySelectorAll('*'); } catch { return; }
      for (const el of els) {
        try { if (el.shadowRoot) scan(el.shadowRoot, depth + 1); } catch {}
      }
    };
    try { scan(document, 0); } catch {}
    return [...hosts];
  }

  function allImages() {
    if (_imgScanCache) return _imgScanCache;
    const out = [...document.images];
    try {
      collectShadowImages(document, 0, out);
    } catch { /* shadow scan is best-effort */ }
    _imgScanCache = out;
    return out;
  }

  // Placeholder test matches only the path/filename — never the query
  // string (a legit URL like /img.png?placeholder=0 is not a placeholder).
  // 2.2.12: a data: URI as an <img> src is a placeholder (the standard
  // 1x1 transparent GIF, the most common lazy placeholder) — the real URL
  // is in data-src. `pixel.gif` is another common blank name.
  function isPlaceholderUrl(url) {
    const s = String(url || '');
    if (/^data:/i.test(s)) return true;
    const path = s.split(/[?#]/)[0];
    const segs = path.split('/').filter(Boolean);
    const file = (segs[segs.length - 1] || '').toLowerCase();
    const stem = file.replace(/\.[a-z0-9]+$/, '');
    const tokens = stem.split(/[-_.]+/).filter(Boolean);
    // A 1x1 token anywhere in the filename is the classic spacer.
    if (tokens.includes('1x1')) return true;
    // A placeholder-named directory (/placeholder/..., /spacer/...)
    // serves placeholders whatever the filename is.
    for (const seg of segs.slice(0, -1)) {
      if (/^(placeholder|blank|spacer)$/i.test(seg)) return true;
    }
    if (!tokens.length) return false;
    // Filename starts with a placeholder word AND everything after
    // it is generic (image/img/photo, a size, a number): that is a
    // placeholder asset. A real word after it (blank-page.jpg,
    // pixel-art.png, spacer-quest.jpg) is a picture title, not a
    // placeholder — the old substring match demoted those pictures'
    // capture tier and inventory identity.
    const GENERIC = /^(image|img|photo|pic|picture|thumb|thumbnail|small|medium|large|full|original|gif|png|jpe?g|webp|svg|\d+|\d+x\d+)$/;
    const restGeneric = tokens.slice(1).every(t => GENERIC.test(t));
    if (['placeholder', 'blank', 'spacer', 'transparent', 'empty', 'sprite'].includes(tokens[0])) return restGeneric;
    // pixel.gif / pixel-1.png are spacers; pixel-art is a genre.
    if (tokens[0] === 'pixel') return tokens.slice(1).every(t => /^(\d+|\d+x\d+)$/.test(t));
    return false;
  }
  // Best (largest) candidate URL from a srcset value, or ''.
  // Width descriptors rank by width; density descriptors (1x/2x/
  // 3x, re-audit L4) rank by density — the old scan read only `w`,
  // so a density srcset resolved to its first (smallest) candidate.
  // A candidate with no descriptor is 1x by spec. Mixed w/x sets
  // (not valid srcset — a set is one kind or the other) cannot be
  // compared without the layout slot width, which this helper does
  // not have: a w candidate is a known absolute resolution while
  // an x candidate is relative to an unknown slot, so w wins when
  // both kinds appear and x ranks only within an x-only set.
  // data: candidates are skipped — after a render, stickReplacedImage
  // points data-srcset at the translation data URL, and that must
  // never be read back as the original. (A data: URL in srcset also
  // contains commas, which is why candidates are scanned token-wise
  // instead of split on commas blindly: a data: candidate's base64
  // tail has no descriptor shape and is skipped by the same rule.)
  function srcsetBestUrl(ss) {
    const s = String(ss || '');
    if (!s) return '';
    let bestW = -1, bestWUrl = '', bestX = -1, bestXUrl = '';
    // Spec-shaped scan: a candidate URL runs to the next whitespace
    // (commas inside it — Cloudinary transforms, data: payloads —
    // stay part of the URL); descriptors then run to the next comma.
    let i = 0;
    while (i < s.length) {
      while (i < s.length && /[\s,]/.test(s[i])) i++;
      if (i >= s.length) break;
      let j = i;
      while (j < s.length && !/\s/.test(s[j])) j++;
      let url = s.slice(i, j);
      let desc = '';
      if (url.endsWith(',')) {
        url = url.replace(/,+$/, '');
        i = j;
      } else {
        let k = j;
        while (k < s.length && s[k] !== ',') k++;
        desc = s.slice(j, k);
        i = k + 1;
      }
      if (/^data:/i.test(url) || url.length < 2) continue;
      let w = 0, x = 0;
      for (const tok of desc.split(/\s+/)) {
        const wm = /^(\d+)w$/i.exec(tok);
        if (wm) { w = parseInt(wm[1], 10); continue; }
        const xm = /^(\d+(?:\.\d+)?)x$/i.exec(tok);
        if (xm) x = parseFloat(xm[1]);
      }
      if (w > 0) {
        if (w > bestW) { bestW = w; bestWUrl = url; }
      } else {
        if (!x) x = 1; // no descriptor = 1x (spec default)
        if (x > bestX) { bestX = x; bestXUrl = url; }
      }
    }
    return bestWUrl || bestXUrl;
  }

  // Round-5 HIGH D: <picture><source> values for this <img>, like
  // the grant collector scans them (src / data-src lazy values,
  // srcset / data-srcset best candidates). A site reusing a
  // translated element by swapping ONLY the <source> left every
  // <img> attribute poisoned/same, so inventory reported the old
  // translated picture and the new one never ran.
  function pictureSourceVals(im) {
    const lazy = [], setBest = [];
    try {
      const pic = im && im.parentElement;
      if (pic && (pic.tagName || '').toLowerCase() === 'picture' && pic.querySelectorAll) {
        for (const src of pic.querySelectorAll('source')) {
          for (const n of ['src', 'data-src', 'data-lazy-src']) {
            try { const v = src.getAttribute && src.getAttribute(n); if (v) lazy.push(v); } catch {}
          }
          for (const n of ['srcset', 'data-srcset', 'data-lazy-srcset']) {
            try {
              const b = (typeof srcsetBestUrl === 'function' && src.getAttribute)
                ? srcsetBestUrl(src.getAttribute(n)) : '';
              if (b) setBest.push(b);
            } catch {}
          }
        }
      }
    } catch {}
    return { lazy, setBest };
  }

  // Lazy-load fallback: if the <img> src is a placeholder, try data-src /
  // data-original / data-lazy-src for the real URL. Falls back to `cur`
  // (even a placeholder) when no data-src is present — better than ''.
  // 2.4.34 (data-src ownership): a translated image keeps its real
  // original URL in dataset.ctOriginal. stickReplacedImage points the
  // lazy attributes at the translation (a data: URL) so the render
  // sticks — a data: lazy value is the translation, not the original,
  // so it must never be read as the original. A real (http) lazy value
  // wins over the marker: the element may have been reused for a new
  // picture while the marker is stale, and then the lazy value is the
  // new picture's real URL. When no lazy attribute holds a real URL,
  // prefer the marker over a data: (poisoned) lazy value or the live
  // placeholder. getAttribute is only consulted when the dataset holds
  // no real URL, matching the old short-circuit (some callers pass
  // objects without getAttribute).
  // A ctOriginal marker is only valid on the page it was stored on.
  // SPA reuse across a page/route change left a stamped element
  // vouching for the previous page's picture: inventory reported the
  // old original, identity matched the old picture, and the new
  // page's picture never ran. No stored page (older version) keeps
  // the old trust.
  function validOriginal(im) {
    try {
      const orig = im && im.dataset && im.dataset.ctOriginal;
      if (!orig) return '';
      const page = im.dataset.ctPage;
      if (page && pageIdentity(page) !== pageIdentity(location.href)) return '';
      return orig;
    } catch { return ''; }
  }
  function realSrc(im) {
    const cur = im.currentSrc || im.src || '';
    // Lazy attribute values can be relative; the live src property
    // is always absolute. Returning the relative form gave the
    // worker a different identity than the content identity (which
    // resolves against the page) and than the same picture after
    // lazy swap-in — settled markers re-picked, hosts missed.
    const abs = (v) => {
      if (!v || /^(data|blob):/i.test(v)) return v;
      try { return new URL(v, location.href).href; } catch { return v; }
    };
    // Site canvas picture reusing a translated element: a large data:
    // live src that is not our stamped render IS the new picture.
    // Falling through to the poisoned lazy attrs / ctOriginal marker
    // named the OLD picture, so the new one inventoried as already
    // translated and never ran until reload.
    if (/^data:/i.test(cur) && cur.length > 4096 && im.dataset.ctRendered !== dataStamp(cur)) return cur;
    if (cur && !isPlaceholderUrl(cur)) return cur;
    // Round19 D1: <picture> with a data:/placeholder
    // <source> chosen as currentSrc hides the real
    // <img src> — cur never consulted im.src, so the
    // picture inventoried as its placeholder.
    // Round20 D1: im.src is only the FALLBACK, after
    // lazy/source/marker resolution below. Returning it
    // first bypassed lazy reuse: an element reused for a
    // new picture (real lazy/source value, stale img src
    // leftover) inventoried as the old picture. Guard:
    // our own stamped render in currentSrc is not a
    // placeholder hiding anything — the marker path
    // below owns it.
    const imgSrc = im.src || '';
    const imgSrcFallback = () => (imgSrc && imgSrc !== cur &&
        !isPlaceholderUrl(imgSrc) &&
        !(/^data:/i.test(cur) &&
          im.dataset.ctRendered === dataStamp(cur)))
      ? abs(imgSrc) : '';
    // Every lazy attribute the collector/force-load read —
    // data-lazy / data-url included (missing them resolved to the
    // shared sprite placeholder for every picture).
    const picVals = pictureSourceVals(im);
    const dsVals = [im.dataset.src, im.dataset.original, im.dataset.lazySrc,
      im.dataset.lazy, im.dataset.url, ...picVals.lazy];
    // A placeholder-valued lazy attribute never beats a real one
    // in another attribute (data-src=sprite, data-url=page): the
    // shared placeholder is not this picture. It remains the
    // fallback below when nothing real exists.
    const realLazyVals = (vals) => vals.filter(v => v && !/^data:/i.test(v) && !isPlaceholderUrl(v));
    let lazyVals = realLazyVals(dsVals);
    if (!lazyVals.length) {
      lazyVals = realLazyVals(['data-src', 'data-original', 'data-lazy-src', 'data-lazy', 'data-url']
        .map((n) => { try { return im.getAttribute(n); } catch { return null; } }));
    }
    let lazy = lazyVals[0];
    if (lazyVals.length > 1 && im.dataset.ctOriginal) {
      // Round-4 HIGH D1: stickReplacedImage poisoned every lazy
      // attribute that existed at render time, so a real lazy value
      // whose identity DIFFERS from the marker was set after the
      // render — the site reused this element for a new picture.
      // It wins over a same-identity leftover in an earlier
      // attribute, which otherwise shadowed the new picture and
      // inventory re-reported the old original.
      const origId = imageIdentity(im.dataset.ctOriginal);
      lazy = lazyVals.find(v => imageIdentity(abs(v)) !== origId) || lazy;
    }
    if (lazy === undefined) {
      // data-srcset-only lazy images: the real URL lives only in
      // the srcset candidates. Force-load repairs this for the
      // auto path, but manual/popup paths run without force-load
      // and used to resolve to the placeholder. The live srcset
      // counts too (placeholder src + real srcset not yet swapped
      // in). data: candidates are skipped inside srcsetBestUrl, so
      // a translated element's poisoned data-srcset never wins
      // over the marker below.
      const bestOf = (typeof srcsetBestUrl === 'function') ? srcsetBestUrl : () => '';
      // data-lazy-srcset counts like data-srcset (round9 D2):
      // it was poisoned at render but never read, so a lazy
      // picture carrying only it resolved to the placeholder.
      const setVals = [bestOf(im.dataset.srcset),
        bestOf(im.getAttribute('data-srcset')),
        bestOf(im.dataset.lazySrcset),
        bestOf(im.getAttribute('data-lazy-srcset')),
        bestOf(im.srcset), ...picVals.setBest]
        .filter(v => v && !isPlaceholderUrl(v));
      let fromSrcset = setVals[0];
      if (im.dataset.ctOriginal) {
        const origId = imageIdentity(im.dataset.ctOriginal);
        const picSet = picVals.setBest.filter(v => v && !isPlaceholderUrl(v));
        const picMatch = picSet.find(v => imageIdentity(abs(v)) === origId);
        if (picSet.length && !picMatch) {
          // Picture-source-only swap: no source candidate is the
          // marker picture, so the source names the new picture
          // and wins over a same-identity img leftover.
          fromSrcset = picSet[0];
        } else if (picMatch) {
          // Multi-format <picture>: variants legitimately differ;
          // the marker-matching candidate is this picture.
          fromSrcset = picMatch;
        } else if (setVals.length > 1) {
          // Same reuse rule as lazy values above: a candidate
          // whose identity differs from the marker was set after
          // render and wins over a same-identity leftover.
          fromSrcset = setVals.find(v => imageIdentity(abs(v)) !== origId) || fromSrcset;
        }
      }
      if (fromSrcset) lazy = fromSrcset;
    }
    if (lazy === undefined) {
      if (im.dataset.ctOriginal) return abs(im.dataset.ctOriginal);
      // Round20 D1: no lazy/source/marker picture — the
      // real <img src> hidden by a placeholder currentSrc
      // is the picture (round19), before placeholder
      // lazy values below.
      const fromImgSrc = imgSrcFallback();
      if (fromImgSrc) return fromImgSrc;
      lazy = dsVals.find(v => v) ||
        ['data-src', 'data-original', 'data-lazy-src', 'data-lazy', 'data-url']
          .map((n) => { try { return im.getAttribute(n); } catch { return null; } })
          .find(v => v) || '';
    }
    return abs(lazy) || cur;
  }

  // Which picture does this element show RIGHT NOW, as a URL identity?
  // A live real URL is the truth (the element was recycled to a new
  // picture — a stale ctOriginal marker must not vouch for it). Only
  // when the live src is our rendered data URL or a placeholder does
  // identity fall back to realSrc's lazy/marker resolution (re-render
  // of an already-translated picture, lazy picture not yet swapped in).
  function dataStamp(s){let h=5381;for(let i=0;i<s.length;i++)h=((h<<5)+h+s.charCodeAt(i))|0;return s.length+':'+(h>>>0).toString(36);}
  // Showing OUR render right now: live data: AND stamp matches. A
  // ctOriginal marker alone is not proof — the site may have reused
  // the element for a new canvas picture (unstamped data:).
  function showingOurRender(im) {
    const live = im.currentSrc || im.src || '';
    return /^data:/i.test(live) && im.dataset.ctRendered === dataStamp(live);
  }
  // Stale translated marker (round-4 HIGH D1): stickReplacedImage
  // poisoned src/lazy/srcset at render time, so any REAL identity
  // left on the element that differs from the marker was put there
  // after the render — the site reused the element for a new
  // picture (data-src/srcset swapped, live src still our data:
  // render or a small placeholder). The marker must not vouch for
  // that picture. No marker at all is likewise not proof when a
  // real lazy identity names a picture to run. Same-identity
  // values (swap-back to the original, token/size variants via
  // imageIdentity) are not stale.
  function translatedMarkerStale(im, orig) {
    try {
      const origId = orig ? imageIdentity(orig) : '';
      const ds = im.dataset || {};
      const picVals = pictureSourceVals(im);
      const vals = [ds.src, ds.original, ds.lazySrc, ds.lazy, ds.url,
        ...picVals.lazy];
      if (im.getAttribute) {
        for (const n of ['src', 'data-src', 'data-original', 'data-lazy-src', 'data-lazy', 'data-url']) {
          try { vals.push(im.getAttribute(n)); } catch {}
        }
      }
      for (const v of vals) {
        if (v && !/^(data|blob):/i.test(v) && !isPlaceholderUrl(v) &&
            (!origId || imageIdentity(v) !== origId)) return true;
      }
      // Every srcset attr's best, data-lazy-srcset included
      // (round9 D2): a same-identity leftover in data-srcset
      // must not shadow a different-identity data-lazy-srcset
      // reuse signal (the old || chain read only the first).
      const bests = (typeof srcsetBestUrl === 'function')
        ? [srcsetBestUrl(ds.srcset),
           srcsetBestUrl(im.getAttribute ? im.getAttribute('data-srcset') : ''),
           srcsetBestUrl(ds.lazySrcset),
           srcsetBestUrl(im.getAttribute ? im.getAttribute('data-lazy-srcset') : ''),
           srcsetBestUrl(im.srcset)].filter(Boolean)
        : [];
      if (bests.some(best => !isPlaceholderUrl(best) &&
          (!origId || imageIdentity(best) !== origId))) return true;
      // Picture-source candidates (round-5 HIGH D): stale when
      // none of them is the marker picture — a multi-format
      // <picture> legitimately lists variants, one of which is
      // the marker; a source-only swap to a new picture lists
      // only the new identity.
      const picSet = picVals.setBest.filter(b => b && !isPlaceholderUrl(b));
      if (picSet.length &&
          (!origId || !picSet.some(b => imageIdentity(b) === origId))) return true;
      return false;
    } catch { return false; }
  }
  // Already-translated test for inventory/manual: our stamped render
  // (original known, or no real URL to run instead), or a small data:
  // placeholder over a known original (the element is between swaps;
  // a real canvas picture is large and unstamped, handled above).
  // Only a valid marker with the SAME identity as every real lazy
  // identity counts (translatedMarkerStale above).
  function wasTranslatedEl(im, cur, orig) {
    if (translatedMarkerStale(im, orig)) return false;
    if (cur && /^https?:\/\//i.test(cur) && orig &&
        imageIdentity(cur) !== imageIdentity(orig)) return false;
    if (showingOurRender(im)) return !!orig || /^data:/i.test(cur || '');
    const live = im.currentSrc || im.src || '';
    return !!orig && /^data:/i.test(live) && live.length <= 4096;
  }
  function elementIdentitySrc(im) {
    // Live real URL wins; otherwise realSrc resolves lazy /
    // picture-source / marker identity (round-5 HIGH D: a
    // source-only swap names the new picture here too).
    const live = im.currentSrc || im.src || '';
    if (live && !/^data:/i.test(live) && !isPlaceholderUrl(live)) return live;
    if (/^data:/i.test(live) && live.length>4096 && im.dataset.ctRendered!==dataStamp(live)) return live; // site canvas picture, not our render
    return realSrc(im) || live;
  }
  // Picture identity for URL comparison: origin + path, query and
  // hash ignored, relative/protocol-relative resolved against the
  // page. Honest same-picture URL changes during a run — srcset size
  // params (?w=800 -> ?w=1600 on resize/DPR change), a CDN token
  // query appearing at lazy swap, a relative data-src swapped in as
  // an absolute live src — must not refuse capture/render (re-audit
  // round 3 M4). A size marker in the PATH (-800x600, _w1600,
  // -thumb) is NOT stripped: on an arbitrary host those are just
  // filename characters, and pic-thumb.jpg / pic-full.jpg (or
  // page-800x600.jpg / page-1024x768.jpg) can be distinct pictures
  // — stripping merged them into one identity, so inventory dedupe
  // dropped one, render could paint the wrong copy, and quota
  // counted two pictures as one. A different origin or a different
  // path is a different picture and still refuses. data: URLs
  // compare exactly (the payload IS the identity). Unparseable
  // URLs fall back to query/hash-stripped string comparison.
  // Same normalization as SW picIdentityKey / pro proUsageKey:
  // hath host+keystamp, Akamai hdnea/hdnts, Azure SAS and imgix
  // signature params rotate per signing. Content identity missing
  // them refused renders / left the visible copy unpainted while
  // SW/pro treated the copies as one picture (quota counted).
  // 'token' is not volatile by itself (?token=page1/page2 are
  // distinct pictures); stripped only in a signed context, like
  // 'auth'. Same sets as SW picIdentityKey / pro proUsageKey.
  const VOLATILE_Q=new Set(['w','h','width','height','size','quality','expires','signature','sig','policy','key-pair-id','auditcontext','utm_source','utm_medium','utm_campaign','awsaccesskeyid','googleaccessid','hdnea','hdntl','hdnts','__gda__','__token__','imwidth','imheight','imdensity','imformat','impolicy','ixlib','keystamp']);
  const AZURE_SAS_Q=new Set(['sv','ss','srt','sp','se','st','spr','sr','si','sip','ses','sdd','skoid','sktid','skt','ske','sks','skv']);
  // Imgix delivery params only; content-defining crop/fp-*/blend/
  // txt/mask/rot/flip/orient/trim stay in identity (distinct
  // showings must not share one settled identity).
  const IMGIX_Q=new Set(['fit','auto','fm','format','dpr','ar','q','sat','bri','con','exp','gam','sharp','blur','px','palette','colors','cs','chromasub','dl','dpi','fill','fill-color','invert','nr','nrs','bg','s','usm','usmrad','vib','high','shad','lossless','min-w','min-h','max-w','max-h']);
  function stableQuery(u){
    const host=u.hostname.toLowerCase();
    const azure=/(^|\.)(blob\.core\.windows\.net|azureedge\.net|azurefd\.net)$/.test(host)||
      (u.searchParams.has('sig')&&u.searchParams.has('sv'));
    const imgix=host.endsWith('.imgix.net')||u.searchParams.has('ixlib');
    const signed=azure||imgix||[...u.searchParams.keys()].some(k=>{const lk=k.toLowerCase();return ['expires','signature','sig','policy','key-pair-id','hdnea','hdntl','hdnts','__token__','__gda__','awsaccesskeyid','googleaccessid'].includes(lk)||lk.startsWith('x-amz-')||lk.startsWith('x-goog-');});
    const p=[...u.searchParams].filter(([k])=>{const lk=k.toLowerCase();
      return !((lk==='auth'||lk==='token')&&signed)&&!VOLATILE_Q.has(lk)&&!lk.startsWith('utm_')&&
        !lk.startsWith('x-amz-')&&!lk.startsWith('x-goog-')&&
        !(azure&&AZURE_SAS_Q.has(lk))&&!(imgix&&IMGIX_Q.has(lk));}).sort();
    return p.length?'?'+new URLSearchParams(p).toString():'';}
  function imageIdentity(url) {
    const s = String(url || '');
    if (!s) return '';
    if (/^data:/i.test(s)) return s;
    try {
      const u = new URL(s, location.href);
      let path = u.pathname;
      // Google Drive / googleusercontent: the file id is in the path
      // and the size is a =w1920-h963-iv1 suffix that changes between
      // the page <img> and the context-menu URL (James, 2026-12-27).
      let origin = u.origin;
      if (/^i\d+\.nhentai\.net$/i.test(u.hostname)) return 'nhentai-cdn:' + path; // CDN host rotates i1-i4, same gallery path = same picture
      // Example@Home (hath.network): random per-visit host + port
      // and an expiring keystamp path segment — identity is the
      // remaining path, like the nhentai CDN rotation.
      if (/(^|\.)hath\.network$/i.test(u.hostname)) return 'hath:/' + path.split('/').map(seg => seg.split(';').filter(part => !/^keystamp=/i.test(part)).join(';')).filter(Boolean).join('/') + stableQuery(u);
      if (/(^|\.)google(usercontent)?\.com$/i.test(u.hostname)) {
        path = path.replace(/=[^/]*$/, '');
        origin = origin.replace('lh3.google.com', 'lh3.googleusercontent.com');
        // Drive serves one file under two shapes: menu URL
        // lh3.google.com/u/0/d/<file-id>=w1920... and page thumbnail
        // drive.google.com/u/0/drive-usercontent/<file-id>=w200...
        // (James, 2026-12-28 miss diag). Identity is the file id.
        const fid = /\/(?:d|drive-usercontent)\/([A-Za-z0-9_-]{10,})/.exec(path);
        if (fid) return 'google-file:' + fid[1];
      }
      return origin + path + stableQuery(u);
    } catch { return s.split('#')[0].split('?')[0]; }
  }
  // Uid identity check (re-audit 2026-12-14 H2): the worker sends the
  // srcUrl it inventoried/captured for; the uid element must still show
  // THAT picture before capture reads its pixels or render paints over
  // it. Same-URL element recycling (carousel slide reuse, virtualized
  // row reuse) keeps the uid and the page URL — only this check sees
  // the swap. Comparison is normalized (imageIdentity, round 3 M4) so
  // an honest srcset/token/relative URL change of the same picture
  // passes while a different picture still refuses. No srcUrl (old
  // worker / auto path) = no check, old behavior.
  function dedupeKey(url) { return imageIdentity(url); } // signed/size variants same picture; path size suffix is identity
  function identityMatch(cur, srcUrl) {
    if (!cur || !srcUrl) return false;
    if (sameSrcUrl(cur, srcUrl)) return true;
    // Token/query variants collapse to one identity BY CONSTRUCTION
    // (stable query keeps picture-distinguishing params, the full
    // path incl. any size suffix is identity): copies of the same
    // picture, not an ambiguity. The old ambiguous guard refused
    // the visible variant whenever a hidden exact copy also
    // existed — render painted the hidden copy, confirm passed on
    // it, run done, screen unchanged. Identity equality plus
    // pickVisibleCopy / identity-copy painting puts the
    // translation on the copy the user sees.
    const id = imageIdentity(srcUrl);
    return !!id && imageIdentity(cur) === id;
  }
  function uidIdentityMatches(im, srcUrl) {
    if (!srcUrl) return true;
    const cur = elementIdentitySrc(im);
    if (!cur) return false;
    return cur === srcUrl || identityMatch(cur, srcUrl);
  }
  // Proven holding frame (round6 A1, branch parity): uid element
  // still showing the picture, or a visible identity copy. Only
  // such a frame answers identity probes / identity-only renders;
  // every other frame stays silent so it cannot win the reply race.
  function frameHasPicture(srcUrl, uid, visibleOnly) {
    try {
      if (uid) {
        const im = imgElByUid(uid);
        if (im && uidIdentityMatches(im, srcUrl)) return true;
      }
      if (!srcUrl) return false;
      return allImages().some(im => im.isConnected &&
        identityMatch(elementIdentitySrc(im), srcUrl) &&
        (!visibleOnly || !copyHidden(im)));
    } catch { return false; }
  }
  // Last uid-identity miss, for the render reply diag: a fallback
  // re-find by src can still succeed, and that success must not be
  // silent about the recycled element it avoided.
  let lastRenderIdentityDiag = '';

  // Page identity for render/marker comparisons: origin + path only.
  // Query strings carry tracking params and reader state that change
  // without the page (or its pictures) changing — full-URL equality
  // refused honest renders after a tracking-param appendState
  // (re-audit 2026-12-14 M6). A path change is a different page; a
  // hash change always was the same page. Falls back to hash-stripped
  // string for unparseable URLs.
  function pageIdentity(url) {
    try {
      const u = new URL(String(url || ''), location.href);
      let q = '';
      for (const k of ['page','chapter','ch','episode','ep','p']) {
        const v = u.searchParams.get(k);
        if (v && /^\d+$/.test(v)) q += '&' + k + '=' + v;
      }
      const h = u.hash.slice(1);
      const route = h && (h.includes('/') || /^\d+$/.test(h) || /^[a-z_-]+=\d+/i.test(h) || /^(page|chapter|ch|episode|ep|p)[-_/=]?\d+/i.test(h)) ? '#' + h : '';
      return u.origin + u.pathname + (q ? '?' + q.slice(1) : '') + route;
    } catch { return String(url || '').split('#')[0].split('?')[0]; }
  }

  // Stale original marker: stored on a different page (SPA reuse of
  // the <img>). The marker must go even when the element still shows
  // our stamped translation — gating the clear on !stamped kept the
  // old picture's original, so inventory reported the NEW picture as
  // already translated (old src) and it never translated. Keep
  // ctRendered while the live src is that stamped data URL: inventory
  // then excludes the old translation itself, while a real lazy URL
  // for the new picture (data-src) still inventories as untranslated.
  function clearStaleOriginalMarker(im) {
    try {
      if (!im.dataset.ctPage) return false;
      if (pageIdentity(im.dataset.ctPage) === pageIdentity(location.href)) return false;
      const cur = im.currentSrc || im.src || '';
      const stamped = /^data:/i.test(cur) && im.dataset.ctRendered === dataStamp(cur);
      delete im.dataset.ctOriginal;
      delete im.dataset.ctPage;
      if (!stamped) delete im.dataset.ctRendered;
      return true;
    } catch { return false; }
  }

  // Largest displayed <img> INCLUDING still-loading and failed
  // ones (round10 A1). findMainImage only sees complete pictures,
  // so in a Drive viewer whose preview was still loading, the
  // loaded filmstrip thumbnail became "main", was proven by the
  // viewer file id, painted and confirmed — run done, preview
  // unchanged. Viewer-main proof must name the largest element
  // on screen whatever its load state; a larger loading main is
  // a wait/miss, never a thumbnail confirm. Same size floor as
  // findMainImage; style-hidden copies are not on screen.
  function largestDisplayedImageEl(minSize) {
    const min = (typeof ctMainFloor === 'function' && !minSize)
      ? ctMainFloor()
      : Math.min(4000, Math.max(100, Number(minSize) || 460));
    let best = null, bestArea = 0;
    const vw = (typeof window !== 'undefined' && window.innerWidth) || 0;
    const vh = (typeof window !== 'undefined' && window.innerHeight) || 0;
    for (const im of allImages()) {
      // Round11 A3: copyHidden (style-hidden, opacity:0 self or
      // ancestor, zero area) and offscreen copies are not the
      // main picture on screen — an opacity:0 / offscreen large
      // copy used to win and fail (or fake) the proof. The floor
      // is main-sized (max dimension >= minimum): a 120px-plus
      // filmstrip thumbnail alone must never prove as main while
      // the preview is not laid out yet.
      if (!im.isConnected) continue;
      let r;
      try { r = im.getBoundingClientRect(); } catch { continue; }
      if (!(r.width > 0 && r.height > 0 && Math.max(r.width, r.height) >= min)) continue;
      if (vw && vh && (r.bottom <= 0 || r.right <= 0 || r.top >= vh || r.left >= vw)) continue;
      if (copyHidden(im)) continue;
      const area = r.width * r.height;
      if (area > bestArea) { best = im; bestArea = area; }
    }
    return best;
  }

  // Round12 A2: largest visible element with NO size floor, plus
  // the runner-up area. The viewer-main proof uses it only when
  // no element meets the main-sized floor: a below-floor largest
  // element may still be the preview (manual run on a 400x300
  // preview — manual bypasses the user minimum), but only exact
  // identity + dominance over the filmstrip proves it; a
  // thumbnail among similar thumbnails is not dominant.
  function largestVisibleImageEl() {
    let best = null, bestArea = 0, secondArea = 0, bestW = 0, bestH = 0;
    const vw = (typeof window !== 'undefined' && window.innerWidth) || 0;
    const vh = (typeof window !== 'undefined' && window.innerHeight) || 0;
    for (const im of allImages()) {
      if (!im.isConnected) continue;
      let r;
      try { r = im.getBoundingClientRect(); } catch { continue; }
      if (!(r.width > 0 && r.height > 0)) continue;
      if (vw && vh && (r.bottom <= 0 || r.right <= 0 || r.top >= vh || r.left >= vw)) continue;
      if (copyHidden(im)) continue;
      const area = r.width * r.height;
      if (area > bestArea) {
        secondArea = bestArea; bestArea = area; best = im;
        bestW = r.width; bestH = r.height;
      }
      else if (area > secondArea) secondArea = area;
    }
    return { el: best, area: bestArea, secondArea, w: bestW, h: bestH };
  }

  // Round13 A2: below the main-sized floor, dominance alone is
  // vacuous for a sole thumbnail (runner-up 0 or tiny icons:
  // area >= 2*second always) — a filmstrip thumbnail painted
  // and confirmed while the preview (canvas/blob/not laid out)
  // never changed. A small manual preview is still a preview:
  // hundreds of px on its long side (400x300 desktop, ~340px
  // wide on a phone), where a filmstrip thumbnail is ~120-200px.
  // Below-floor proof therefore also needs preview scale: long
  // side >= 300, area >= 60000 (300x200), and a real share of
  // the viewport unless the long side alone is >= 400 (a small
  // preview zoomed out on a huge screen). A sole 200x150
  // thumbnail fails every leg; the intended 400x300 passes.
  function belowFloorMainLike(cand) {
    if (!cand || !cand.el) return false;
    const w = cand.w || 0, h = cand.h || 0, area = cand.area || (w * h);
    const maxDim = Math.max(w, h);
    if (maxDim < 300 || area < 60000) return false;
    const vw = (typeof window !== 'undefined' && window.innerWidth) || 0;
    const vh = (typeof window !== 'undefined' && window.innerHeight) || 0;
    if (!vw || !vh || maxDim >= 400) return true;
    return w >= 0.2 * vw || h >= 0.2 * vh;
  }

  function findMainImage(minSize) {
    const min = Math.min(4000, Math.max(100, Number(minSize) || 460));
    const imgs = allImages().filter(im => {
      if (!im.isConnected || !im.complete || !im.naturalWidth) return false;
      const r = im.getBoundingClientRect();
      // Inventory listing floor: 120x120, or a slice whose long
      // dimension reaches the limit (800x100) — a page of slices
      // has a main picture too.
      return (r.width >= 120 && r.height >= 120) ||
        (r.width > 0 && r.height > 0 && Math.max(r.width, r.height) >= min);
    });
    if (!imgs.length) { mainImgEl = null; return null; }
    // Displayed size is what the user sees — the minimum-size gate uses it,
    // so a big file shown small (e.g. a 700x979 file at 350x490) does not run.
    // Biggest on screen first (displayed area, not file area).
    imgs.sort((a, b) => {
      const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
      return (rb.width * rb.height) - (ra.width * ra.height);
    });
    const im = imgs[0];
    mainImgEl = im;
    clearStaleOriginalMarker(im);
    const cur = realSrc(im);
    // Already translated in place: the <img> now shows our rendered data URL
    // (the real url was kept in dataset.ctOriginal). Report the ORIGINAL url:
    // a multi-MB data URL in this message can break tabs.sendMessage (the
    // worker then reports "no picture found"), and the worker must download
    // the original — page-canvas pixels would be the already-translated
    // image, which would translate the translation and poison the page-cache
    // key so revisits never hit the cache.
    // Test the LIVE src for data:, not realSrc(): after a replace, realSrc
    // returns the retained data-src (http) instead of the shown data URL,
    // so a lazy translated image was reported as untranslated and re-run.
    const live = im.currentSrc || im.src || '';
    const wasTranslated = wasTranslatedEl(im, cur, im.dataset.ctOriginal);
    const r = im.getBoundingClientRect();
    return {
      src: wasTranslated ? (im.dataset.ctOriginal || '') : cur,
      w: Math.round(r.width), h: Math.round(r.height),
      translated: wasTranslated,
    };
  }

  // Multi-pic: every qualifying <img> gets a stable uid (data-ct-uid). The
  // worker translates each picture and replaces it by uid, so any layout works
  // (long strips, galleries, grids). The uid prefix is random per content
  // script load, so a re-injection never collides with uids already in the DOM.
  const IMG_UID_PREFIX = 'ct' + Math.random().toString(36).slice(2, 8) + '_';
  let imgUidSeq = 0;
  // Truly hidden by style: display:none or visibility:hidden/collapse.
  // (An ancestor's display:none also zeroes the rect, which the size
  // floors already exclude; visibility is inherited, so the computed
  // value on the element itself is the truth.) Opacity is NOT here:
  // lazy fade-in galleries hold below-fold pictures at opacity:0 until
  // reveal, and those pictures must still qualify — opacity only
  // demotes a copy in pickVisibleCopy's ranking below.
  function imgStyleHidden(im) {
    try {
      if (typeof getComputedStyle !== 'function') return false;
      const cs = getComputedStyle(im);
      return cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse';
    } catch { return false; }
  }
  // Round15 D1/D3: an ancestor's display:none zeroes the
  // rect but the element's own computed display stays
  // visible — imgStyleHidden misses it, so a declared-size
  // picture inside a hidden subtree counted as eligible
  // work / progress. Walk ancestors (bounded, shadow hosts
  // included) — only called when the rect is 0, where a
  // display:none ancestor is the usual cause.
  function imgAncestorDisplayNone(im) {
    try {
      if (typeof getComputedStyle !== 'function') return false;
      // Round16 D6: walk to the root, crossing shadow
      // hosts — the depth-20 cap missed a display:none
      // wrapper deeper than 20 levels (nested reader
      // markup), counting hidden declared-size pictures
      // as eligible work. Seen-set guards a shadow cycle.
      let el = im && im.parentElement;
      const seen = new Set();
      while (el && !seen.has(el)) {
        seen.add(el);
        if (getComputedStyle(el).display === 'none') return true;
        el = el.parentElement ||
          (el.getRootNode && el.getRootNode().host) || null;
      }
      return false;
    } catch { return false; }
  }
  function imgOpacityZero(im) {
    try {
      if (typeof getComputedStyle !== 'function') return false;
      // Opacity is NOT inherited in computed style: fade carousels put
      // opacity:0 on the slide WRAPPER, so the element itself reads
      // opaque while the copy is invisible. Walk ancestors (bounded —
      // slide wrappers are near the img; 10 levels covers nested
      // carousel markup without a full-tree style read per copy).
      let el = im;
      for (let depth = 0; el && depth < 10; depth++) {
        if (parseFloat(getComputedStyle(el).opacity) === 0) return true;
        el = el.parentElement || (el.getRootNode && el.getRootNode().host);
      }
      return false;
    } catch { return false; }
  }
  // Copy ranking score, lexicographic (first differing slot decides):
  // [style-visible, opaque, displayed area, visible fraction].
  // Style-visible first: a display:none/visibility:hidden copy must
  // never take the render. Opaque second (re-audit round 3 M5): an
  // opacity:0 copy is invisible however large — the inactive
  // carousel slide / preload hero displayed bigger than the visible
  // copy used to win on area and confirm passed on it, screen
  // unchanged. Area third: the main picture below the fold beats an
  // in-viewport sidebar thumbnail of the same picture (re-audit
  // 2026-12-14 M1). Visible fraction last (round 3 M6): the share of
  // the copy's own area inside the viewport, not a boolean — equal-
  // area carousel clones tie on area, and a 1px sliver of the edge
  // clone must not count as in-viewport like the fully shown slide.
  function copyScore(im) {
    let area = 0, fraction = 0;
    try {
      const r = im.getBoundingClientRect();
      area = Math.max(0, r.width) * Math.max(0, r.height);
      const vw = window.innerWidth || 0, vh = window.innerHeight || 0;
      if (area > 0 && vw && vh) {
        const iw = Math.max(0, Math.min(r.right, vw) - Math.max(r.left, 0));
        const ih = Math.max(0, Math.min(r.bottom, vh) - Math.max(r.top, 0));
        fraction = (iw * ih) / area;
      }
    } catch {}
    return [
      imgStyleHidden(im) ? 0 : 1,
      imgOpacityZero(im) ? 0 : 1,
      area,
      fraction,
    ];
  }
  function scoreBeats(a, b) {
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) return a[i] > b[i];
    }
    return false;
  }
  // Among copies of the same picture, the one the user actually sees
  // (copyScore). Shared by every path that must choose between
  // duplicates (find, capture, render, uid lookup, inventory dedupe).
  function pickVisibleCopy(cands) {
    let best = null, bestScore = null;
    for (const im of cands) {
      const score = copyScore(im);
      if (!bestScore || scoreBeats(score, bestScore)) { best = im; bestScore = score; }
    }
    return best;
  }
  // A copy the user cannot see at all: style-hidden, opacity:0
  // (self or ancestor), or zero layout area. Inventory dedupe may
  // drop such a copy of a picture that is also listed visibly; a
  // visible copy is a genuine showing and is never deduped away
  // (re-audit round 3 M7).
  function copyHidden(im) {
    if (imgStyleHidden(im) || imgOpacityZero(im)) return true;
    try {
      const r = im.getBoundingClientRect();
      return !(r.width > 0 && r.height > 0);
    } catch { return true; }
  }
  // A copy whose pixels are the real picture right now: loaded, live
  // src is a real URL — not a lazy placeholder (capture would read
  // placeholder pixels) and not our rendered data URL (already
  // translated; keeping it hides the untranslated copy). Inventory
  // dedupe prefers a usable copy over a placeholder/translated one
  // whatever their sizes (re-audit round 3 M8).
  function copyUsable(im) {
    if (!im.complete || !im.naturalWidth) return false;
    const live = im.currentSrc || im.src || '';
    return !!live && !/^data:/i.test(live) && !isPlaceholderUrl(live);
  }
  function ensureImgUid(im) {
    const cur = im.dataset.ctUid;
    if (!cur) {
      im.dataset.ctUid = IMG_UID_PREFIX + (++imgUidSeq);
      return im.dataset.ctUid;
    }
    // Clone collision: carousel/loop readers clone <img> nodes with
    // their attributes, so a clone carries the original's uid and uid
    // lookup/render can land on the off-screen clone while confirm
    // passes. Guarantee uniqueness among live images: the visible
    // copy keeps the uid (a worker already holding it renders onto
    // the copy on screen), every other duplicate is re-stamped now.
    try {
      const dupes = allImages().filter(other => other.isConnected && other.dataset.ctUid === cur);
      if (dupes.length > 1) {
        const keep = (typeof pickVisibleCopy === 'function' && pickVisibleCopy(dupes)) || dupes[0];
        for (const d of dupes) {
          if (d !== keep) {
            d.dataset.ctUid = IMG_UID_PREFIX + (++imgUidSeq);
            // The clone also copied our original marker: left in place,
            // src matching (replaceImageBySrc / findImageBySrc) can
            // land on the clone via ctOriginal, and inventory reads
            // the clone as an already-translated copy of the picture.
            // A re-stamped duplicate is a fresh element — clear both
            // marker fields (re-audit 2026-12-14 M5).
            if (!(/^data:/i.test(d.currentSrc || d.src || '') && d.dataset.ctRendered === dataStamp(d.currentSrc || d.src || ''))) {
              delete d.dataset.ctOriginal; delete d.dataset.ctPage; delete d.dataset.ctRendered;
            }
          }
        }
      }
    } catch { /* uniqueness is best-effort; imgElByUid still prefers the visible copy */ }
    return im.dataset.ctUid;
  }
  function imgElByUid(uid) {
    if (!uid) return null;
    // allImages() descends into shadow roots — querySelector does not.
    // Duplicates (clones that appeared after the last ensureImgUid):
    // prefer the visible copy, never the first in DOM order.
    const dupes = allImages().filter(im => im.isConnected && im.dataset.ctUid === uid);
    if (!dupes.length) return null;
    if (dupes.length === 1) return dupes[0];
    return (typeof pickVisibleCopy === 'function' && pickVisibleCopy(dupes)) || dupes[0];
  }
  // One <img> as the worker sees it. Displayed size is what the gate uses
  // (2.1.28), so w/h are on-screen, not file size. Already translated in
  // place? Report the ORIGINAL url (same reason as findMainImage).
  function describeImage(im) {
    clearStaleOriginalMarker(im);
    const cur = realSrc(im);
    // Live src, not realSrc(), for the data: test — see findMainImage.
    const live = im.currentSrc || im.src || '';
    const wasTranslated = wasTranslatedEl(im, cur, im.dataset.ctOriginal);
    const r = im.getBoundingClientRect();
    const outSrc = wasTranslated ? (im.dataset.ctOriginal || '') : cur;
    return {
      uid: ensureImgUid(im),
      src: outSrc,
      w: Math.round(r.width), h: Math.round(r.height),
      // Natural size describes the LIVE loaded copy only. When src
      // is a different URL (translated original, Drive full-size
      // vs thumbnail copy) it is unknown — reporting the copy's
      // size makes decoded-size sanity reject the real file
      // (Drive manual re-send, James 2026-12-30).
      nw: outSrc !== live ? 0 : (im.naturalWidth || 0), nh: outSrc !== live ? 0 : (im.naturalHeight || 0),
      translated: wasTranslated,
    };
  }
  // Every qualifying picture on the page, top to bottom in the layout
  // (not biggest first — James's order). The worker applies the minimum
  // image size and the per-run cap; this only skips tiny/hidden images.
  // Force every picture on the page to load (auto-translate only). Lazy
  // pictures below the fold have complete=false / naturalWidth=0 until
  // they load, so the inventory would skip them. This tries, in order:
  // Phase 0 (no scroll): tell each picture to load directly — native
  // loading=lazy becomes eager, a placeholder src is replaced by the
  // real URL from data-src/data-original/data-lazy-src, data-srcset
  // becomes srcset. This covers most lazy-load patterns with no scroll
  // at all. Phase 1 (scroll fallback, only for pictures still not
  // loaded — e.g. a JS observer that holds the URL in code, not in the
  // DOM): scroll through the page in viewport steps so each picture
  // enters the viewport, then jump back to where the user was BEFORE
  // waiting for the downloads — the fetches keep running in the
  // background once triggered, so the user is only displaced for the
  // brief scroll-through, not the whole download wait. The budgets below
  // are time limits so a huge / infinite-scroll page can never hang the
  // run — after the budget, translate whatever loaded. Returns
  // { loaded, total, ms, steps, directTriggered, scrolled, filterSkipped }
  // — filterSkipped counts pictures the qualify-or-skip filter left
  // untriggered (provably too small, see skipForceLoad).
  let forceLoadInflight = null;
  // Round11 D1: scroll-cap resume offsets (window + containers),
  // kept across partial refires on the same page.
  let forceLoadResume = null;
  function forceLoadAllImages() {
    // Single-flight: overlapping force-loads share one scroll-through.
    if (forceLoadInflight) return forceLoadInflight;
    forceLoadInflight = forceLoadAllImagesInner()
      .then((r) => {
        notePartialProgress(r);
        // Force-load settling AFTER the run's terminal progress
        // (worker 20s race settled first, content still scrolling):
        // the terminal handler already ran with no partial pending,
        // so nothing ever re-fired and the lazy tail stayed
        // untranslated. Re-fire here; the refire cap/progress
        // guard and the worker gates bound it.
        if (r && r.partial && ctPartialRefire && !ctLatestRunActive &&
            (ctLastRunOutcome === 'done' || ctLastRunOutcome === 'idle')) {
          try { ctPartialRefire(); } catch {}
        }
        return r;
      })
      .finally(() => { forceLoadInflight = null; });
    return forceLoadInflight;
  }
  async function forceLoadAllImagesInner() {
    const t0 = Date.now();
    const BUDGET_MS = 15000; // whole force-load must fit in this
    const DIRECT_WAIT_MS = 5000; // longest to wait for direct triggers
    const DIRECT_STALL_MS = 1000; // no picture finished in this long: rest need scroll
    // TODO: why 60ms here? No event exists: after scrollTo the site's own
    // lazy-load observer fires asynchronously, and our own
    // IntersectionObserver firing would not prove the site's did — so a
    // fixed wait is the only option, but 60ms is an unverified guess, not
    // a measured value. Verify against slow lazy-load sites, or drive it
    // off observed events (own observer entry + a frame) instead.
    const STEP_WAIT_MS = 60; // let the lazy-load observer fire after each scroll step
    // Round16 D4: bottom proof needs height stable across
    // 10 step waits (600ms), not one 60ms check — a lazy
    // append landing after 60ms grew the page past a
    // 'done' scroll and its tail was never scanned.
    const BOTTOM_STABLE_CHECKS = 10;
    const MAX_STEPS = 200; // taller than this is effectively infinite scroll
    const vh = Math.max(1, window.innerHeight || 800);
    // Round11 D1: a scroll truncated by the step/budget cap used
    // to restart at the top on every partial refire and hit the
    // same cap — the tail past the cap never scrolled into view.
    // Resume from the saved offset (window and each container);
    // a different page discards the offsets.
    const resume = (forceLoadResume && forceLoadResume.href === ctPageKey())
      ? forceLoadResume : null;
    if (!resume) forceLoadResume = null;
    let resumeWindowY = resume ? (resume.windowY || 0) : 0;
    let resumeWindowDone = !!(resume && resume.windowDone);
    // Round16 D3/D4: a saved resume with unscanned tail
    // (window/container not done, or height grown past the
    // done height) must scroll even when the current DOM
    // needs no scroll — tail pictures may not be in the
    // DOM yet, so needsScroll alone abandoned them and
    // cleared the resume.
    const hadResume = !!resume;
    let windowDoneHeight = (resume && resume.windowDoneHeight) || 0;
    const resumeContainers = resume && Array.isArray(resume.containers)
      ? resume.containers : [];
    // Polling helper: the loops below wait on a SET of pictures settling
    // (all loaded, or stalled) — no single event fires for that, and the
    // stall check needs a timer anyway, so a sleep-based poll is the only
    // option. Per-picture load/error listeners could replace the "all
    // loaded" exit, but not the stall exit.
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const pageHeight = () => document.documentElement.scrollHeight || document.body.scrollHeight || 0;
    // Qualify-or-skip filter (pipelined auto): only trigger pictures that
    // COULD be translated. A picture is skipped from force-load only when
    // it is provably too small to ever reach the inventory floor (120x120
    // — the inventory's own list floor in collectPageImages; the worker's
    // 460px gate still applies after load): (a) both width and height
    // attributes are present and both are < 120, or (b) its real URL is
    // still a placeholder/data-URI and it has no data-src/data-srcset to
    // load a real picture from (a spacer/tracking pixel, not a lazy manga
    // image). Everything else is triggered — a lazy manga image with no
    // attributes and a small placeholder box must NOT be excluded; the
    // inventory after load is the final filter. Limit of (a): attributes
    // are the page's declared size, and CSS could in principle display
    // the picture larger, so both-attributes-< 120 is the strongest
    // signal the DOM offers before load, not a mathematical proof.
    // The filter applies to the direct phase and to the pending counts
    // below (a skipped spacer must not hold the load wait open), but NOT
    // to the scroll check: a placeholder with no data-src could still be
    // a JS-observer lazy image whose real URL only appears on scroll, and
    // scrolling is brief and restores the position, while skipping it
    // there could lose a real manga picture.
    const skipForceLoad = (im) => {
      let attrW = 0, attrH = 0, hasW = false, hasH = false;
      try {
        const w = im.getAttribute('width'), h = im.getAttribute('height');
        hasW = w != null && w !== ''; hasH = h != null && h !== '';
        attrW = parseInt(w || '0', 10) || 0; attrH = parseInt(h || '0', 10) || 0;
      } catch { /* attributes unreadable — do not skip */ }
      if (hasW && hasH && Math.max(attrW, attrH) < 120) {
        // Round15 D1: tiny declared attrs do not veto a
        // picture CSS displays big — the displayed box is
        // what lists/translates, and skipping it left a
        // displayed-big hung picture untriggered/unscrolled.
        let boxMax = 0;
        try { const r = im.getBoundingClientRect(); boxMax = Math.max(r.width || 0, r.height || 0); } catch {}
        if (boxMax < 120) return 'tiny-attrs';
      }
      const real = realSrc(im);
      const hasDataSrc = !!(im.dataset.src || im.dataset.original || im.dataset.lazySrc ||
        im.dataset.lazy || im.dataset.url ||
        im.getAttribute('data-src') || im.getAttribute('data-original') ||
        im.getAttribute('data-lazy-src') || im.getAttribute('data-lazy') ||
        im.getAttribute('data-url') ||
        im.dataset.srcset || im.getAttribute('data-srcset') ||
        im.dataset.lazySrcset || im.getAttribute('data-lazy-srcset'));
      if (isPlaceholderUrl(real) && !hasDataSrc) return 'placeholder';
      return null;
    };
    let filterSkipped = 0;
    // Round15 D1: shared eligibility for scroll/pending
    // work — a picture only holds a force-load open if it
    // could become LISTED work: displayed or declared max
    // dimension at/above min(120, user floor), or size
    // unknown (no box, incomplete attrs — cannot prove
    // tiny). A hung 200px thumbnail under a 460 minimum
    // lists but never translates; below the listed floor
    // it can do neither, and scrolling for it kept every
    // run partial. Ancestor display:none (rect 0) is
    // proven not-work however big the declared size.
    const couldBecomeListedWork = (im) => {
      let boxW = 0, boxH = 0, attrW = 0, attrH = 0, hasW = false, hasH = false;
      try { const r = im.getBoundingClientRect(); boxW = r.width || 0; boxH = r.height || 0; } catch {}
      try {
        const w = im.getAttribute('width'), h = im.getAttribute('height');
        hasW = w != null && w !== ''; hasH = h != null && h !== '';
        attrW = parseInt(w || '0', 10) || 0; attrH = parseInt(h || '0', 10) || 0;
      } catch {}
      if (!(boxW > 0 && boxH > 0) && imgAncestorDisplayNone(im)) return false;
      const threshold = Math.min(120, ctMainFloor());
      if (Math.max(boxW, boxH, attrW, attrH) >= threshold) return true;
      if (boxW > 0 && boxH > 0) return false; // displayed size is proven
      return !(hasW && hasH); // unknown dimension could still list
    };
    const countPending = () => {
      // Fresh scan every check: pictures appended during the waits
      // (infinite scroll) are not in the cached list — reading it
      // made appended lazy pictures invisible to the wait/scroll.
      invalidateImageCache();
      let n = 0;
      for (const im of allImages()) {
        // Complete placeholder/failed pictures that still have a
        // real URL to trigger count pending until triggered
        // (round7 D2); once triggered and complete again (loaded
        // or failed again) they are settled for this force-load.
        // Round14 D3: a style-hidden hung picture is not
        // pending work — counting it kept every force-load
        // partial and re-fired auto on every visibility
        // return. (Tiny-attrs is already skipForceLoad;
        // translated is already no forceLoadTarget.)
        if (im.isConnected && forceLoadTarget(im) && !skipForceLoad(im) &&
            !imgStyleHidden(im) && couldBecomeListedWork(im) &&
            (!im.complete || !triggered.has(im))) n++;
      }
      return n;
    };
    let steps = 0, directTriggered = 0, scrolled = false, scrollAborted = false, scrollTruncated = false;
    // Which pictures the direct phase actually triggered. A picture
    // still loading after the direct wait that WAS triggered is just
    // slow (or broken) — the scroll cannot help it. Only a picture
    // the direct phase could not trigger at all needs the scroll.
    const triggered = new Set();
    // Complete is not loaded (round7 D2): a placeholder that
    // finished loading (data-URI spacer, real URL in a lazy
    // attribute) and a failed picture (complete, naturalWidth 0)
    // were skipped by the old !complete gate, never triggered,
    // and never listed. forceLoadTarget names every picture with
    // a load still to trigger/fetch; a translated picture (valid
    // original marker, not stale) is never a target.
    const forceLoadTarget = (im) => {
      if (!im.isConnected) return null;
      if ((im.dataset.ctOriginal && !translatedMarkerStale(im, im.dataset.ctOriginal))) return null;
      const cur = im.src || '';
      const real = realSrc(im);
      const ds = im.dataset.srcset || im.getAttribute('data-srcset') ||
        im.dataset.lazySrcset || im.getAttribute('data-lazy-srcset');
      if (!im.complete) return { cur, real, ds, retry: false };
      if ((!cur || isPlaceholderUrl(cur)) &&
          ((real && real !== cur && !isPlaceholderUrl(real)) ||
           (ds && ds !== (im.srcset || '') && cur.length <= 4096))) {
        return { cur, real, ds, retry: false };
      }
      if (!im.naturalWidth && real && !isPlaceholderUrl(real) && !/^data:/i.test(real)) {
        // Failed load: refetch only a picture that could list
        // (displayed or declared at/above the 120px inventory
        // floor) — a broken icon must not be refetched every run.
        let box = 0, attr = 0;
        try { const r = im.getBoundingClientRect(); box = Math.max(r.width || 0, r.height || 0); } catch {}
        try { attr = Math.max(parseInt(im.getAttribute('width') || '0', 10) || 0, parseInt(im.getAttribute('height') || '0', 10) || 0); } catch {}
        if (Math.max(box, attr) >= 120) return { cur, real, ds, retry: true };
      }
      return null;
    };
    const filterCounted = new Set();
    // Phase 0: trigger every picture to load directly, without moving
    // the viewport. Called again after the scroll-through so
    // pictures appended during the waits get the same direct
    // trigger; the triggered set keeps a failed picture to one
    // refetch per force-load.
    const triggerDirect = () => {
      invalidateImageCache();
      for (const im of allImages()) {
        if (triggered.has(im)) continue;
        const target = forceLoadTarget(im);
        if (!target) continue;
        if (skipForceLoad(im)) {
          if (!filterCounted.has(im)) { filterCounted.add(im); filterSkipped++; }
          continue;
        }
        const { cur, real, ds } = target;
        if (target.retry) {
          // Failed picture: reassigning the same src does not
          // refetch, so clear src/srcset first, then point both
          // at the real URL/set.
          const liveSet = im.srcset || '';
          try { im.removeAttribute('src'); } catch {}
          if (ds || liveSet) { try { im.srcset = ''; im.srcset = ds || liveSet; } catch {} }
          try { im.src = real; } catch {}
          directTriggered++; triggered.add(im);
          continue;
        }
        if (im.loading === 'lazy') {
          try { im.loading = 'eager'; } catch {}
          directTriggered++;
          // Round16 D2: eager-only on a placeholder/empty
          // src triggers nothing the scroll observer would
          // not still need to do — marking it triggered
          // excluded it from needsScroll and the picture
          // never loaded (partial stayed false). Only a
          // real live src counts as triggered here; a
          // src/srcset swap below marks its own trigger.
          const liveNow = im.currentSrc || im.src || '';
          if (liveNow && !isPlaceholderUrl(liveNow)) triggered.add(im);
        }
        // A placeholder src with a real URL in a data attribute: point src
        // at the real URL so the browser fetches it now.
        if (real && real !== cur && (isPlaceholderUrl(cur) || !cur)) {
          try { im.src = real; } catch {}
          directTriggered++; triggered.add(im);
        }
        // Responsive lazy-load: point srcset at the real set.
        if (ds && ds !== (im.srcset || '')) {
          try { im.srcset = ds; } catch {}
          directTriggered++; triggered.add(im);
        }
      }
    };
    triggerDirect();
    // Wait for the direct triggers to finish: stop when all are loaded,
    // when nothing finished for DIRECT_STALL_MS (the rest were never
    // triggered and need the scroll), or at DIRECT_WAIT_MS.
    // Fresh scan: the page may have appended pictures during Phase 0.
    invalidateImageCache();
    {
      let lastPending = Infinity, stallSince = Date.now();
      for (;;) {
        const pending = countPending();
        if (!pending) break;
        if (pending < lastPending) { lastPending = pending; stallSince = Date.now(); }
        else if (Date.now() - stallSince >= DIRECT_STALL_MS) break;
        if (Date.now() - t0 >= DIRECT_WAIT_MS) break;
        // Poll cadence for the direct-trigger wait: re-checks img.complete
        // for the whole set. 200ms is a chosen cadence, not a measured
        // value — fast enough that the wait ends promptly once the last
        // picture lands, slow enough not to spin. No event replaces it:
        // see the sleep helper above.
        await sleep(200);
      }
    }
    // Phase 1: scroll fallback, only for pictures the direct phase
    // could not trigger (a JS observer holding the URL in code). A
    // picture that was triggered but is still loading is just slow or
    // broken — the scroll cannot help it, so it does not scroll.
    // Restore the scroll position as soon as the scroll-through is
    // done, even if the scroll loop itself throws.
    // Round10 D1: a JS-observer lazy picture whose URL lives in
    // page code shows a placeholder / empty src with NO data-*
    // URL: complete, forceLoadTarget null, skipForceLoad
    // 'placeholder' — needsScroll said no, the scroll-through
    // never ran, the observer never fired, and the picture never
    // loaded (partial stayed false too). An eligible placeholder
    // / empty-src picture needs the scroll: displayed or declared
    // at/above the 120px inventory floor, or size unknown
    // (collapsed box, no attributes — cannot prove tiny, the
    // same principle as skipForceLoad). Provably tiny, style-
    // hidden, already-translated, and real-src pictures do not.
    // Still placeholder after the scroll = needsScroll stays
    // true = partial result (bounded refire), never silent done.
    // Round17 D2: a large unstamped data: picture is the
    // real picture (site canvas toDataURL), not a
    // placeholder awaiting a scroll swap. Natural size
    // covering the displayed box proves full resolution
    // is already here; a blur-up LQIP (natural << box)
    // and a 1x1 spacer still need the scroll. Our stamped
    // render is excluded by the caller checks.
    const largeDataReal = (im) => {
      const live = im.currentSrc || im.src || '';
      // Round18 D1: a small data payload is a placeholder
      // however large it is stretched — a tiny spacer /
      // blur-up stretched over the box counted as real
      // and never force-loaded. Real data pictures are
      // never this small.
      if (!/^data:/i.test(live) || live.length <= 4096 ||
          !im.complete) return false;
      if (im.dataset.ctRendered === dataStamp(live)) return false;
      const nw = im.naturalWidth || 0, nh = im.naturalHeight || 0;
      if (!(nw > 0 && nh > 0)) return false;
      let boxW = 0, boxH = 0;
      try {
        const r = im.getBoundingClientRect();
        boxW = r.width || 0; boxH = r.height || 0;
      } catch {}
      if (boxW > 0 && boxH > 0) return nw * nh >= boxW * boxH;
      return Math.max(nw, nh) >= ctMainFloor();
    };
    const placeholderNeedsScroll = (im) => {
      if (im.dataset.ctOriginal && !translatedMarkerStale(im, im.dataset.ctOriginal)) return false;
      const live = im.currentSrc || im.src || '';
      if (live && !isPlaceholderUrl(live)) return false;
      if (/^data:/i.test(live) && im.dataset.ctRendered === dataStamp(live)) return false;
      if (/^data:/i.test(live) && largeDataReal(im)) return false;
      if (skipForceLoad(im) === 'tiny-attrs') return false;
      if (imgStyleHidden(im)) return false;
      return couldBecomeListedWork(im);
    };
    // Round14 D3: an incomplete picture needs the scroll
    // only if it could become eligible work. The old
    // eligibility-blind !complete leg made one hung tiny /
    // style-hidden / translated picture keep every run
    // partial + scrolling (visibility re-fire uncapped).
    // Gates mirror countPending: tiny-attrs (skipForceLoad),
    // style-hidden, and translated never scroll; a
    // displayed-big (or size-unknown) incomplete placeholder
    // still does — its real URL may only swap in on scroll.
    const incompleteNeedsScroll = (im) => {
      if (im.complete) return false;
      if (im.dataset.ctOriginal && !translatedMarkerStale(im, im.dataset.ctOriginal)) return false;
      if (imgStyleHidden(im)) return false;
      const skip = skipForceLoad(im);
      if (skip === 'tiny-attrs') return false;
      if (skip === 'placeholder') return placeholderNeedsScroll(im);
      return couldBecomeListedWork(im);
    };
    const scrollWorkPic = (im) => incompleteNeedsScroll(im) ||
      placeholderNeedsScroll(im) ||
      !!(forceLoadTarget(im) && !skipForceLoad(im) && !imgStyleHidden(im) &&
        couldBecomeListedWork(im) &&
        !(im.dataset.ctOriginal &&
          !translatedMarkerStale(im, im.dataset.ctOriginal)));
    const needsScroll = () => {
      invalidateImageCache(); // fresh scan, same reason as countPending
      for (const im of allImages()) {
        if (!im.isConnected) continue;
        // A triggered picture still incomplete after the direct
        // wait keeps needsScroll (and partial): eager/data-src
        // alone did not load it (JS-observer lazy page —
        // myreadingmanga, 27 pictures never loaded), so the
        // scroll-through is still a path that can load it.
        // scrollWorkPic gates tiny/hidden/translated out.
        if (scrollWorkPic(im)) return true;
      }
      return false;
    };
    const resumeHasTail = () => hadResume && (!resumeWindowDone ||
      resumeContainers.some(e => e && e.el && e.el.isConnected && !e.done));
    let containersScrolled = 0;
    // Hidden tab: no scroll-through (it would fight the user on return
    // and observers may not fire) — direct triggers only, partial result.
    const hiddenPartial = typeof document !== 'undefined' && document.hidden && (needsScroll() || resumeHasTail());
    if ((needsScroll() || resumeHasTail()) && !hiddenPartial) {
      scrolled = true;
      // The user may scroll during the scroll-through (it is visible
      // motion on their page). Their position wins: if scrollY is
      // no longer where the last step put it, stop scrolling and do
      // NOT restore over them — the old finally-restore yanked the
      // page back to the entry position under the user's hands.
      // 2px tolerance covers sub-pixel rounding/clamping; a real
      // user scroll moves far more.
      let userScrolled = false;
      let lastSetY = null;
      // Restore target is where the user is NOW, at scroll-phase
      // start — they may have scrolled during the direct-trigger
      // wait above, and restoring to the function-entry position
      // would yank them back just the same.
      const restoreY = window.scrollY || 0, restoreX = window.scrollX || 0;
      try {
        let lastH = 0, bottomStable = 0;
        // Round17 D1: scroll POSITION is its own counter.
        // Bottom-stable waits incremented the step count
        // the position was derived from, so height growth
        // during the waits jumped the next position
        // several viewports past the new tail — those
        // pictures never entered the viewport.
        let curY = resumeWindowY;
        for (;;) {
          if (resumeWindowDone) break;
          if (lastSetY !== null && Math.abs((window.scrollY || 0) - lastSetY) > 2) {
            userScrolled = true; scrollAborted = true;
            resumeWindowY = lastSetY;
            break;
          }
          // Fresh scan each step: the scroll-through appends new <img>
          // nodes (infinite-scroll readers), and the cached list would
          // never see them — needsScroll/countPending would read stale.
          invalidateImageCache();
          const h = pageHeight();
          const maxY = Math.max(0, h - vh);
          const y = Math.min(maxY, curY);
          window.scrollTo({ top: y, left: 0, behavior: 'instant' });
          lastSetY = y;
          steps++;
          await sleep(STEP_WAIT_MS);
          const h2 = pageHeight();
          // Round16 D4: at the bottom, done only after the
          // height stays stable across BOTTOM_STABLE_CHECKS
          // step waits; growth resets the count and the
          // scroll continues into the new tail.
          if (y >= maxY) {
            curY = y;
            if (h2 > lastH) { bottomStable = 0; lastH = h2; }
            else if (++bottomStable >= BOTTOM_STABLE_CHECKS) {
              resumeWindowDone = true; windowDoneHeight = h2; break;
            }
          } else {
            bottomStable = 0; lastH = Math.max(lastH, h2);
            curY = y + vh;
          }
          if (steps >= MAX_STEPS || Date.now() - t0 >= BUDGET_MS) {
            scrollTruncated = true; resumeWindowY = y + vh; break;
          }
        }
      } finally {
        if (!userScrolled && Math.abs((window.scrollY || 0) - (lastSetY == null ? restoreY : lastSetY)) <= 2) {
          try { window.scrollTo({ top: restoreY, left: restoreX, behavior: 'instant' }); } catch {}
        }
      }
      // Nested scroll containers: lazy pictures inside a scrolling
      // pane never enter the window viewport, so the window
      // scroll-through cannot trigger their observer. Scroll each
      // scrollable ancestor of a still-untriggered picture through
      // its own height (same step budget, same user-wins rule per
      // container), then restore it.
      if (!userScrolled && (needsScroll() || resumeHasTail()) &&
          (steps >= MAX_STEPS || Date.now() - t0 >= BUDGET_MS)) {
        // Cap spent on the window: containers resume next refire.
        scrollTruncated = true;
      }
      if (!userScrolled && (needsScroll() || resumeHasTail()) && steps < MAX_STEPS && Date.now() - t0 < BUDGET_MS) {
        const containers = new Set();
        // Round16 D3: resume containers with unscanned tail
        // scroll even when no current picture needs it.
        for (const e of resumeContainers) {
          if (e && e.el && e.el.isConnected && !e.done) containers.add(e.el);
        }
        try {
          for (const im of allImages()) {
            if (!im.isConnected || !scrollWorkPic(im)) continue;
            let el = im.parentElement;
            while (el) {
              try {
                if (el.scrollHeight > (el.clientHeight || 0) + 2 && typeof getComputedStyle === 'function') {
                  const oy = getComputedStyle(el).overflowY;
                  if (oy === 'auto' || oy === 'scroll') containers.add(el);
                }
              } catch {}
              el = el.parentElement;
            }
          }
        } catch {}
        for (const box of containers) {
          if (steps >= MAX_STEPS || Date.now() - t0 >= BUDGET_MS) { scrollTruncated = true; break; }
          if (!needsScroll() && !resumeHasTail()) break;
          let boxResume = resumeContainers.find(e => e && e.el === box);
          if (boxResume && boxResume.done) continue;
          if (!boxResume) { boxResume = { el: box, y: 0, done: false }; resumeContainers.push(boxResume); }
          const boxResumeY = boxResume.y || 0;
          const boxStartY = box.scrollTop || 0, boxStartX = box.scrollLeft || 0;
          const boxVh = Math.max(1, box.clientHeight || vh);
          let boxLastSet = null, boxUserMoved = false;
          containersScrolled++;
          try {
            let boxSteps = 0, lastBoxH = 0, boxBottomStable = 0;
            let boxCurY = boxResumeY; // round17 D1 position
            for (;;) {
              if (boxLastSet !== null && Math.abs((box.scrollTop || 0) - boxLastSet) > 2) {
                // User wins, but the container scan is incomplete:
                // pictures further down may not even be in the DOM
                // yet, so this is a partial force-load, never a
                // proven-complete one.
                boxUserMoved = true;
                scrollAborted = true;
                boxResume.y = boxLastSet;
                break;
              }
              const maxY = Math.max(0, (box.scrollHeight || 0) - boxVh);
              const y = Math.min(maxY, boxCurY);
              box.scrollTop = y;
              boxLastSet = y;
              boxSteps++;
              steps++;
              await sleep(STEP_WAIT_MS);
              const h2 = box.scrollHeight || 0;
              // Round16 D4: same stable-bottom proof as window.
              if (y >= maxY) {
                boxCurY = y;
                if (h2 > lastBoxH) { boxBottomStable = 0; lastBoxH = h2; }
                else if (++boxBottomStable >= BOTTOM_STABLE_CHECKS) {
                  boxResume.done = true; boxResume.y = y;
                  boxResume.doneHeight = h2; break;
                }
              } else {
                boxBottomStable = 0; lastBoxH = Math.max(lastBoxH, h2);
                boxCurY = y + boxVh;
              }
              if (steps >= MAX_STEPS || Date.now() - t0 >= BUDGET_MS) {
                scrollTruncated = true; boxResume.y = y + boxVh; break;
              }
            }
          } finally {
            if (!boxUserMoved) {
              try { box.scrollTop = boxStartY; box.scrollLeft = boxStartX; } catch {}
            }
          }
        }
      }
    }
    // Phase 2: wait for the triggered loads to finish. The user is
    // already back at the top (or never moved), so this wait is
    // invisible — the pictures download in the background. Poll until
    // all are complete (or errored — complete is true then too), or the
    // budget runs out; then translate whatever loaded.
    // Pictures appended during the waits/scroll (complete
    // placeholder/failed included) get their direct trigger now,
    // before the final wait (round7 D2).
    triggerDirect();
    // Fresh scan: the scroll-through may have appended new pictures.
    invalidateImageCache();
    for (;;) {
      if (!countPending()) break;
      if (Date.now() - t0 >= BUDGET_MS) break;
      // Poll cadence for the post-scroll wait: same reasoning as the
      // direct-trigger poll above (no set-level event; 200ms is a chosen
      // cadence, not measured). The user is already back at the original
      // scroll position, so this wait is invisible.
      await sleep(200);
    }
    // Fresh scan for the final count: new pictures appended during the
    // scroll-through are not in the entry-time cache.
    invalidateImageCache();
    // Round14 D1: loaded/total feed the partial-progress
    // high-water mark, so count only ELIGIBLE pictures
    // (displayed at/above the user's minimum, listedSize
    // shape; declared-size when the box is not laid out yet,
    // style-visible). Counting every <img> let ad/thumbnail
    // DOM churn — an appended thumb, a tiny icon finishing —
    // exceed the mark and reset the refire cap forever.
    // Genuine tail progress still counts: a new eligible
    // picture found (total) or loaded (loaded) past the
    // best-ever mark resets, as does resume offset.
    let loaded = 0, total = 0;
    {
      const min = ctMainFloor();
      // Round15 D3: count DISTINCT picture identities.
      // Duplicated elements of one picture (carousel clones,
      // responsive copies) counted once — DOM churn adding
      // copies exceeded the high-water mark and reset the
      // refire cap. A translated picture is finished work:
      // it counts in total AND loaded (excluding it made
      // total DROP as pictures finished, masking tail
      // progress). Our stamped render with no original
      // marker is not a picture at all — excluded. A
      // declared-size picture inside a display:none
      // ancestor is not work; a visibility:hidden DISPLAYED
      // picture keeps its box and stays counted (it is
      // laid out work the run can reach).
      const seen = new Map(); // identity -> loaded?
      for (const im of allImages()) {
        if (!im.isConnected) continue;
        const live = im.currentSrc || im.src || '';
        const stamped = /^data:/i.test(live) &&
          im.dataset.ctRendered === dataStamp(live);
        const translated = !!(im.dataset.ctOriginal &&
          !translatedMarkerStale(im, im.dataset.ctOriginal));
        if (stamped && !translated) continue;
        let boxW = 0, boxH = 0, attrW = 0, attrH = 0;
        try { const r = im.getBoundingClientRect(); boxW = r.width || 0; boxH = r.height || 0; } catch {}
        try {
          attrW = parseInt(im.getAttribute('width') || '0', 10) || 0;
          attrH = parseInt(im.getAttribute('height') || '0', 10) || 0;
        } catch {}
        const displayedEligible = boxW > 0 && boxH > 0 &&
          Math.max(boxW, boxH) >= min;
        const declaredEligible = !(boxW > 0 && boxH > 0) &&
          Math.max(attrW, attrH) >= min && !imgStyleHidden(im) &&
          !imgAncestorDisplayNone(im);
        if (!displayedEligible && !declaredEligible) continue;
        const identity = translated ? im.dataset.ctOriginal
          : (realSrc(im) || live || '');
        // Round16 D5: key by dedupeKey(identity) — signed /
        // size variants of one picture are one identity,
        // raw-URL keying counted each variant and churn
        // reset the refire cap. A shared placeholder URL is
        // not an identity: placeholder elements count per
        // element uid, or N placeholders read as one.
        const key = identity && !isPlaceholderUrl(identity)
          ? 'src:' + dedupeKey(identity)
          : 'el:' + ensureImgUid(im);
        const isLoaded = translated || !!(im.complete && im.naturalWidth &&
          live && !isPlaceholderUrl(live) && !stamped) ||
          (/^data:/i.test(live) && largeDataReal(im));
        seen.set(key, !!(seen.get(key) || isLoaded));
      }
      total = seen.size;
      for (const v of seen.values()) if (v) loaded++;
    }
    // Round16 D3/D4: height grown past the done height by
    // more than a viewport since the bottom proof = new
    // unscanned tail (append landed during the waits or
    // between refires): keep a resume into it and stay
    // partial instead of declaring the page exhausted.
    let heightGrewTail = false;
    if (windowDoneHeight && pageHeight() > windowDoneHeight + vh) {
      heightGrewTail = true;
      resumeWindowDone = false;
      resumeWindowY = Math.max(0, windowDoneHeight - vh);
      windowDoneHeight = 0;
    }
    for (const e of resumeContainers) {
      if (e && e.done && e.doneHeight && e.el && e.el.isConnected &&
          (e.el.scrollHeight || 0) > e.doneHeight + Math.max(1, e.el.clientHeight || vh)) {
        heightGrewTail = true;
        e.done = false;
        e.y = Math.max(0, e.doneHeight - Math.max(1, e.el.clientHeight || vh));
        e.doneHeight = 0;
      }
    }
    const tailLeft = heightGrewTail || resumeHasTail();
    // Round11 D1: keep offsets only while a truncated/aborted
    // scroll still has tail to reach; a completed scroll (or no
    // scroll needed) clears them. Hidden partial keeps them.
    if (scrollTruncated || scrollAborted || tailLeft) {
      forceLoadResume = { href: ctPageKey(), windowY: resumeWindowY,
        windowDone: resumeWindowDone, windowDoneHeight,
        containers: resumeContainers.filter(e => e && e.el && e.el.isConnected) };
    } else if (!hiddenPartial) forceLoadResume = null;
    return { loaded, total, ms: Date.now() - t0, steps, directTriggered, scrolled, containersScrolled, filterSkipped, partial: !!(hiddenPartial || scrollAborted || scrollTruncated || tailLeft || countPending() > 0 || needsScroll()) };
  }

  // Diagnostic for the last inventory, read by the ct/list-images handler.
  // Human-readable log (James, 2026-11-26): only big pictures LEFT OUT of
  // the inventory are worth a line — the ones in the list appear as
  // Picture blocks in the run. Empty when nothing was left out, so a
  // normal run logs nothing here.
  let lastInventoryDiag = '';
  // Full src URLs of every big picture (in the list and excluded), so the
  // worker can check host permission for ALL of them — not just the ones
  // that made the inventory.
  let lastBigSrcs = [];
  let lastBigHosts = []; // deduped hosts of ALL big pictures (bigSrcs caps at 200 URLs)
  let lastBigHostSchemes = []; // scheme://host of ALL big pictures (round8 B2: wrong-scheme grant must not pass)
  let inventoryPageWindow = { href: '', offset: 0 }; // capped-inventory paging (round8 D1)
  // Round9 D1: eligible-untranslated pictures past the cap in
  // THIS listing + the window that produced it. The worker pages
  // windows when a listing holds no work but a known tail exists
  // — a settled batch settles nothing new, so the over-cap
  // continuation (progress-gated) never reached the tail.
  let lastInventoryTailEligible = 0;
  let lastInventoryWindowOffset = 0;
  let lastInventoryWindowHead = 0;
  let lastInventoryUnresolved = 0; // pictures still loading that could become usable (see collectPageImages)
  let lastInventoryBlockedBig = 0; // big but complete-unusable: failed load / display:none (blocks done record, not quiet)
  // Pictures the inventory cannot see at all: inside iframes (the
  // script is top-frame only), drawn on <canvas>, or shown as CSS
  // background-image. All three used to produce the same silent
  // "no pictures" as a page with no big pictures. Name them in the
  // inventory diag when the inventory is empty (or a diag line is
  // already being logged) so the log distinguishes "site renders
  // pages invisibly to us" from "nothing here". Big = max
  // dimension >= 500, the same big-picture threshold as the
  // inventory diag, so ad iframes and icon canvases do not count.
  // Background-image is checked on inline styles only — a computed-
  // style scan of every element is too expensive for a diagnostic,
  // so class-based backgrounds are named only by the generic
  // empty-inventory note in collectPageImages. Closed shadow roots
  // cannot be detected from outside at all; same generic note.
  function invisibleRenderDiag() {
    const parts = [];
    try {
      if (!document.querySelectorAll) return '';
      const bigCount = (sel) => {
        let n = 0;
        for (const el of document.querySelectorAll(sel)) {
          try {
            const r = el.getBoundingClientRect();
            if (Math.max(r.width || 0, r.height || 0) >= 500) n++;
          } catch {}
        }
        return n;
      };
      const iframes = bigCount('iframe');
      if (iframes) parts.push(iframes + ' large iframe' + (iframes === 1 ? '' : 's') +
        ' on the page (pictures inside iframes are not visible to the extension)');
      const canvases = bigCount('canvas');
      if (canvases) parts.push(canvases + ' large canvas element' + (canvases === 1 ? '' : 's') +
        ' (canvas-rendered pages have no pictures to translate)');
      let bg = 0;
      for (const el of document.querySelectorAll('[style*="background"]')) {
        try {
          const st = el.getAttribute('style') || '';
          if (!/background(-image)?\s*:[^;]*url\(/i.test(st)) continue;
          const r = el.getBoundingClientRect();
          if (Math.max(r.width || 0, r.height || 0) >= 500) bg++;
        } catch {}
      }
      if (bg) parts.push(bg + ' large background-image element' + (bg === 1 ? '' : 's') +
        ' (background-image pages have no pictures to translate)');
    } catch {}
    return parts.join('; ');
  }
  function collectPageImages(minSize) {
    const min = Math.min(4000, Math.max(100, Number(minSize) || 460));
    // Listing floor (inventoryListedSize twin in site-access.js):
    // 120x120 as before, plus any slice whose long dimension
    // reaches the limit — every picture above the size limit lists,
    // however thin the other dimension is.
    const listedSize = (w, h) => (w >= 120 && h >= 120) ||
      (w > 0 && h > 0 && Math.max(w, h) >= min);
    const all = allImages();
    for (const im of all) clearStaleOriginalMarker(im);
    let diagLeftOut = 0, diagWhy = [], bigSrcsCapped = false;
    // Diagnostic — best-effort only. It must NEVER break the inventory:
    // if any read throws, the diag is replaced by an error note and the
    // filter below still runs.
    try {
      const reasons = { notConn: 0, notComplete: 0, noNat: 0, dispSmall: 0 };
      lastBigSrcs = [];
      lastBigHosts = [];
      lastBigHostSchemes = [];
      let nBig = 0, nBigIn = 0, nUnresolved = 0, nBlockedBig = 0;
      for (const im of all) {
        // Big is decided FIRST, from natural size OR width/height attributes.
        // On a 403 site a picture that failed to load has natural size 0, but
        // its width="1410" height="1000" attributes still say it is big — and
        // its src/host must reach the permission check, or the 403 pictures
        // stay invisible. (An earlier version checked natural size first and
        // skipped failed pictures before ever calling them big.)
        let attrW = 0, attrH = 0;
        try {
          attrW = parseInt(im.getAttribute('width') || '0', 10) || 0;
          attrH = parseInt(im.getAttribute('height') || '0', 10) || 0;
        } catch { /* attributes unreadable — treat as 0 */ }
        const isBig = Math.max(im.naturalWidth || 0, im.naturalHeight || 0) >= 500 || Math.max(attrW, attrH) >= 500;
        const r = im.getBoundingClientRect();
        // Host-ask eligibility (pictureHostAskEligible twin in
        // site-access.js; collector twins above): bigSrcs/bigHosts
        // feed the one grant ask, so they follow displayed size +
        // the user's minimum, NOT natural>=500. A big file shown
        // small / under a raised minimum is ineligible (over-ask);
        // an eligible slice with natural size under 500 (470x80 at
        // minimum 460) is eligible (its tail host was under-asked).
        // Unknown dimension: known-big, or page-width with a real
        // URL still loading, can become eligible.
        let hostEligible = false;
        if (im.isConnected) {
          if (r.width > 0 && r.height > 0) {
            hostEligible = Math.max(r.width, r.height) >= min;
          } else if (Math.max(im.naturalWidth || 0, im.naturalHeight || 0, attrW, attrH) >= min) {
            hostEligible = true;
          } else if (Math.max(r.width, r.height) >= min) {
            const live = im.currentSrc || im.src || '';
            let lazyReal = '';
            try {
              lazyReal = ['data-src', 'data-original', 'data-lazy-src', 'data-lazy', 'data-url']
                .map((n) => im.getAttribute(n))
                .find((v) => v && !isPlaceholderUrl(v)) ||
                (((im.getAttribute('data-srcset') || '') + ' ' + (im.getAttribute('data-lazy-srcset') || '')).split(/[\s,]+/)
                  .find((v) => v && !/^(data|blob):/i.test(v) && !isPlaceholderUrl(v) && /[/.]/.test(v)) || '');
            } catch { /* attributes unreadable */ }
            hostEligible = !!((live && !isPlaceholderUrl(live)) || lazyReal);
          }
        }
        // No blanket visibility:hidden exclusion (re-audit 2026-12-14
        // M4): lazy-reveal galleries hold loaded pictures at
        // visibility:hidden until intersection, and excluding them
        // emptied the inventory on those pages. Inactive carousel
        // slides are the same picture as the active slide, so the
        // same-src dedupe below removes the duplicate copies (and
        // their quota burn) without dropping unique hidden pictures.
        const inList = !!(im.isConnected && im.complete && im.naturalWidth && listedSize(r.width, r.height));
        // Count reasons only for big pictures LEFT OUT of the list: the
        // diag reports why big pictures were left out, so tiny pictures
        // (e.g. a 16px icon) must not inflate the counts attached to it.
        // Unresolved = still loading AND could become usable once
        // loaded: big, or displayed at inventory size (a loading
        // 800x100 slice counts — it lists once loaded). A loaded
        // display:none picture will never become usable by waiting, and a
        // failed load (complete, no natural size) will not load
        // either — counting those forever made a below-minimum
        // page error instead of staying quiet. Failed/hidden big
        // pictures count as blockedBig instead: quiet, but they
        // block the worker's page-done record. Loaded icons are
        // resolved — an icons-only page is proven picture-less.
        // Round11 D2: mirror host eligibility for unknown
        // dimensions — an eligible picture with one dimension
        // still unknown (800x0 loading, 0x0 known-big) is neither
        // isBig nor listedSize, so it counted neither unresolved
        // nor blocked and the page read proven-empty/done.
        const eligibleUnknownDim = hostEligible && !(r.width > 0 && r.height > 0) &&
          !wasTranslatedEl(im, realSrc(im), im.dataset.ctOriginal);
        if (im.isConnected && !inList && !im.complete &&
            (((r.width > 0 || r.height > 0) && (isBig || listedSize(r.width, r.height))) ||
             (eligibleUnknownDim && Math.max(r.width, r.height) > 0))) nUnresolved++;
        // Blocked-big also covers an eligible slice that failed to
        // load with no width/height attributes to call it big
        // (displayed 800x100, natural 0): it is above the limit and
        // untranslated, so it must block the done record.
        if (im.isConnected && !inList && (isBig || listedSize(r.width, r.height) || eligibleUnknownDim) &&
            ((r.width === 0 && r.height === 0) ||
             (im.complete && (!im.naturalWidth || eligibleUnknownDim)))) nBlockedBig++;
        if (isBig && !inList) {
          if (!im.isConnected) reasons.notConn++;
          else if (!im.complete) reasons.notComplete++;
          else if (!im.naturalWidth) reasons.noNat++;
          else reasons.dispSmall++;
        }
        if (isBig) {
          nBig++;
          if (inList) nBigIn++;
        }
        if (hostEligible) {
          // 2.2.12: use realSrc, not currentSrc — for an already-translated
          // picture currentSrc is the rendered data URL (multi-MB), and
          // pushing it into bigSrcs can break tabs.sendMessage. realSrc
          // returns the ORIGINAL url (via dataset.ctOriginal). Skip data:
          // URLs entirely — they are not a host to check permission for.
          const src = realSrc(im);
          // Bounded: a gallery with thousands of big pictures used
          // to ride every full URL in the inventory reply. The
          // worker translates at most 50 pictures per run
          // (MAX_IMAGES_PER_PAGE) and uses bigSrcs for host
          // permission; 200 = 4 runs' worth of identities, far
          // past any real chapter, and the cap is named in the
          // diag when it bites.
          // Real host only: a placeholder/sprite src with no real
          // lazy URL is never the fetch target the grant must cover
          // (the run gate asks for its host if it runs after all).
          // Already-translated pictures are excluded too: no fetch
          // will run for them, so a translated-only tail host must
          // not enter inventoryMissing — it surfaced a grant ask
          // for work already done and blocked the page-done record.
          // A host with an untranslated picture still joins via
          // that picture.
          if (src && !/^data:/i.test(src) && !isPlaceholderUrl(src) &&
              !wasTranslatedEl(im, src, im.dataset.ctOriginal)) {
            if (lastBigSrcs.length < 200) lastBigSrcs.push(src); else bigSrcsCapped = true;
            // Host proof must cover pictures past the URL cap:
            // hosts dedupe naturally, so carry every host.
            try { const u = new URL(src); const h = u.hostname.toLowerCase(); if (h && !lastBigHosts.includes(h) && lastBigHosts.length < 1000) lastBigHosts.push(h); const se = u.protocol.replace(':', '') + '://' + h; if (h && /^https?:$/.test(u.protocol) && !lastBigHostSchemes.includes(se) && lastBigHostSchemes.length < 1000) lastBigHostSchemes.push(se); } catch {}
          }
        }
      }
      // Only the left-out big pictures matter: a picture in the list shows
      // up as a Picture block in the run. Nothing left out -> empty string,
      // so a normal run logs nothing here. Finalized after the dedupe
      // below so duplicate copies are named in the same line.
      diagLeftOut = nBig - nBigIn;
      lastInventoryUnresolved = nUnresolved;
      lastInventoryBlockedBig = nBlockedBig;
      lastInventoryTailEligible = 0;
      lastInventoryWindowOffset = 0;
      lastInventoryWindowHead = 0;
      if (reasons.notConn) diagWhy.push(reasons.notConn + ' not connected');
      if (reasons.notComplete) diagWhy.push(reasons.notComplete + ' not loaded yet');
      if (reasons.noNat) diagWhy.push(reasons.noNat + ' no image data');
      if (reasons.dispSmall) diagWhy.push(reasons.dispSmall + ' too small on screen');
    } catch (e) {
      lastInventoryUnresolved = all.length; // unknown: never proven empty
      lastInventoryBlockedBig = all.length; // unknown: never proven done
      lastInventoryTailEligible = 0;
      lastInventoryWindowOffset = 0;
      lastInventoryWindowHead = 0;
      lastInventoryDiag = 'Inventory check failed: ' + String((e && e.message) || e).slice(0, 120);
      diagLeftOut = -1; // diag already set; do not overwrite below
    }
    const imgs = all.filter(im => {
      if (!im.isConnected || !im.complete || !im.naturalWidth) return false;
      { const lv = im.currentSrc || im.src || '';
        // Our stamped translation with no original marker is not a
        // picture to translate — unless a real lazy URL names a NEW
        // picture on this reused element (stale marker just cleared):
        // then it inventories untranslated and capture fetches by URL
        // (page-canvas refuses the data: live src).
        if (/^data:/i.test(lv) && !im.dataset.ctOriginal && im.dataset.ctRendered === dataStamp(lv) &&
            !/^https?:\/\//i.test(realSrc(im) || '')) return false; }
      const r = im.getBoundingClientRect();
      return listedSize(r.width, r.height);
    });
    imgs.sort((a, b) => {
      const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
      return (ra.top - rb.top) || (ra.left - rb.left);
    });
    // Same-src dedupe (re-audit 2026-12-14 M4/M5, round 3 M7/M8):
    // copies of one picture (inactive carousel slides, loop clones,
    // preload copies) qualify individually and would each burn quota
    // translating the same picture. But a picture genuinely SHOWN
    // twice (flashback/recap panel in a long strip, CSS-cropped
    // views of one URL) is two showings — deduping it leaves the
    // second occurrence original next to its translated twin. So a
    // same-src copy is dropped only when it duplicates a kept copy:
    // either copy is hidden (style/opacity/zero-rect — an inactive
    // slide next to the active one), both sit at the same position
    // (stacked preload copy), or one is a placeholder/already-
    // translated copy of the other's loaded picture (not a showing
    // of its own). Two visible copies at different positions both
    // list. The kept copy is ranked usable-first (loaded, non-
    // placeholder, untranslated — round 3 M8: a full-size placeholder
    // box must not beat the loaded copy and feed capture placeholder
    // pixels), then by copyScore, at the earliest copy's position.
    // Placeholder/data: keys never dedupe: a shared placeholder is
    // many different pictures.
    const deduped = [];
    const keptAt = new Map(); // key -> [indices into deduped]
    let dupSkipped = 0;
    const dedupeScore = (im) => [copyUsable(im) ? 1 : 0, ...copyScore(im)];
    for (const im of imgs) {
      const live = im.currentSrc || im.src || '';
      const rs = realSrc(im);
      const key = dedupeKey(wasTranslatedEl(im, rs, im.dataset.ctOriginal) ? im.dataset.ctOriginal : rs);
      // Exact large data: = same canvas picture (payload is identity):
      // dedupe it like a URL, or the second copy lists again and its
      // render refuses after identity copies already painted both.
      // Small data: stays a shared placeholder, never deduped.
      const bigDataKey = /^data:/i.test(key) && key.length > 4096;
      if (!key || (!bigDataKey && (/^data:/i.test(key) || isPlaceholderUrl(key)))) {
        deduped.push(im);
        continue;
      }
      const slots = keptAt.get(key) || [];
      let dupSlot = -1;
      for (const at of slots) {
        const kept = deduped[at];
        let samePos = false;
        try {
          const ra = kept.getBoundingClientRect(), rb = im.getBoundingClientRect();
          samePos = Math.abs(ra.top - rb.top) <= 1 && Math.abs(ra.left - rb.left) <= 1;
        } catch {}
        if (bigDataKey || samePos || copyHidden(im) || copyHidden(kept) ||
            copyUsable(im) !== copyUsable(kept)) { dupSlot = at; break; }
      }
      if (dupSlot < 0) {
        slots.push(deduped.length);
        keptAt.set(key, slots);
        deduped.push(im);
        continue;
      }
      dupSkipped++;
      if (scoreBeats(dedupeScore(im), dedupeScore(deduped[dupSlot]))) {
        deduped[dupSlot] = im;
      }
    }
    // Bounded inventory reply: the worker caps a run at 50
    // pictures (MAX_IMAGES_PER_PAGE); listing thousands only
    // inflates the message. 1000 = 20 runs' worth — a long-strip
    // chapter is tens of pictures — and truncation is named in
    // the diag instead of silently dropping the tail.
    const INVENTORY_CAP = 1000;
    const inventoryCapped = deduped.length > INVENTORY_CAP;
    // Round8 D1 capped listing priority + paging: eligible
    // untranslated first, then eligible translated, then
    // below-minimum. A below-min/translated head filling the cap
    // starved the eligible tail forever. Eligible-untranslated
    // past the cap ROTATES by window across inventories (paging):
    // a settled (failed/no-text) head the worker skips still
    // filled every listing, so the unsettled tail was never even
    // seen. Each capped inventory lists the next window; the
    // worker's marker pick + continuation then reach every
    // picture. Only eligible-untranslated left unlisted blocks
    // the done record — below-minimum is a resolved skip.
    let listed = deduped;
    if (inventoryCapped) {
      const tiers = [[], [], [], []];
      for (const im of deduped) {
        const r = im.getBoundingClientRect();
        const eligible = r.width > 0 && r.height > 0 && Math.max(r.width, r.height) >= min;
        const translated = wasTranslatedEl(im, realSrc(im), im.dataset.ctOriginal);
        tiers[eligible ? (translated ? 1 : 0) : (translated ? 3 : 2)].push(im);
      }
      let head = tiers[0];
      lastInventoryWindowHead = tiers[0].length;
      if (head.length > INVENTORY_CAP) {
        const href = ctPageKey();
        const offset = inventoryPageWindow.href === href
          ? inventoryPageWindow.offset % head.length : 0;
        lastInventoryWindowOffset = offset;
        head = [...head.slice(offset), ...head.slice(0, offset)];
        inventoryPageWindow = { href, offset: (offset + INVENTORY_CAP) % tiers[0].length };
      } else {
        inventoryPageWindow = { href: ctPageKey(), offset: 0 };
      }
      listed = [...head, ...tiers[1], ...tiers[2], ...tiers[3]].slice(0, INVENTORY_CAP);
      const listedSet = new Set(listed);
      const tailEligible = tiers[0].filter(im => !listedSet.has(im)).length;
      lastInventoryTailEligible = tailEligible;
      if (tailEligible > 0) lastInventoryBlockedBig += tailEligible;
    }
    if (diagLeftOut >= 0) {
      const why = diagWhy.slice();
      if (dupSkipped) why.push(dupSkipped + ' duplicate cop' + (dupSkipped === 1 ? 'y' : 'ies') + ' skipped');
      if (bigSrcsCapped) why.push('big-picture URL list capped at 200');
      if (inventoryCapped) why.push('inventory capped at ' + INVENTORY_CAP + ' pictures');
      const leftOut = diagLeftOut + dupSkipped;
      lastInventoryDiag = !leftOut && !why.length ? '' :
        (leftOut ? leftOut + ' big picture' + (leftOut === 1 ? '' : 's') + ' not listed' : 'Inventory note') +
        (why.length ? ' (' + why.join(', ') + ')' : '');
      // Invisible-render diagnostic: only when the inventory is
      // empty (the silent-failure case) or a diag line is already
      // being logged — a normal run on a page with an ad iframe
      // must not gain a log line.
      if (!listed.length || lastInventoryDiag) {
        const invisible = (typeof invisibleRenderDiag === 'function') ? invisibleRenderDiag() : '';
        if (invisible) {
          lastInventoryDiag = lastInventoryDiag ? lastInventoryDiag + '; ' + invisible : invisible;
        } else if (!listed.length && !lastInventoryDiag) {
          lastInventoryDiag = 'No big pictures in the page DOM — if the reader shows pages, ' +
            'it may render them in a closed shadow root, canvas, background-image or iframe, ' +
            'which the extension cannot see';
        }
      }
    }
    return listed.map(describeImage);
  }

  // The image the user right-clicked ("Send to Comic Translate 4 Free"): match
  // by live src, by the translated data URL now shown, or by the stashed
  // original (re-send of an already-translated image). No size filter — the
  // manual send bypasses the minimum image size on purpose.
  // No loaded check: a lazy picture still shows its placeholder (its live src
  // is the placeholder, the real URL is in data-src), and a picture the page
  // itself failed to load (403) has naturalWidth 0. Both must still match —
  // the real URL is what the fetch tiers download, and the page-canvas tier
  // refuses unloaded/placeholder elements (see captureElementPixels), so the
  // run falls through to the network tiers instead of translating a blank.
  // 2.2.12: match by realSrc (data-src) first — the real URL is unique per
  // image. A live-src match is only trusted when it is unique: lazy
  // libraries share one placeholder live src across many images, so the
  // first match by live src could be the wrong picture (right-clicking
  // image 5 would translate image 1). If several images share the live
  // src there is no way to tell which was clicked from the URL alone —
  // return null instead of guessing.
  // 2.4.30 (A1): when a uid is given, try it first — element identity
  // survives a src change (lazy-load swap, CDN host rotation), which is
  // exactly when the URL lookup fails.
  // 2.4.47: a manual send must never land on a hidden copy. When the
  // uid is missing or its element is gone, URL matching used to take
  // the FIRST element with that URL — on a page holding a hidden copy
  // of the same picture (preload / off-screen) the translation landed
  // there and the screen never changed, while the run said "done"
  // (James, Vivaldi). Among URL matches, pickVisibleCopy takes the
  // copy on screen (style-visible, opaque, largest displayed area,
  // then visible fraction). The reply says how it matched, so the worker logs
  // it and a pasted log shows which path ran.
  // Same picture URL, ignoring Google Drive's auditContext parameter:
  // Drive serves one picture as ...?auditContext=forDisplay in the page
  // and the context menu reports ...?auditContext=prefetch, so exact
  // matching found nothing and manual send failed (James, 2026-12-27).
  // Only that parameter is ignored — every other query difference
  // still means a different picture.
  function sameSrcUrl(a, b) {
    if (!a || !b) return false;
    if (a === b) return true;
    try {
      const ua = new URL(a, location.href), ub = new URL(b, location.href);
      ua.searchParams.delete('auditContext');
      ub.searchParams.delete('auditContext');
      return ua.href === ub.href;
    } catch { return false; }
  }
  function driveFullSrc(src) {
    const m = /(?:^|\.)google(?:usercontent)?\.com$/i.test((() => { try { return new URL(src, location.href).hostname; } catch { return ''; } })()) &&
      /\/(?:d|drive-usercontent)\/([A-Za-z0-9_-]{10,})/.exec(String(src || ''));
    return m ? 'https://lh3.googleusercontent.com/u/0/d/' + m[1] : '';
  }
  function findImageBySrc(srcUrl, uid) {
    if (uid) {
      const byUid = imgElByUid(uid);
      if (byUid) clearStaleOriginalMarker(byUid);
      if (byUid && (!srcUrl || uidIdentityMatches(byUid, srcUrl))) {
        const cur = realSrc(byUid);
        const live = byUid.currentSrc || byUid.src || '';
        const wasTranslated = wasTranslatedEl(byUid, cur, byUid.dataset.ctOriginal);
        const outSrc0 = wasTranslated ? (byUid.dataset.ctOriginal || '') : cur;
        const outSrc = driveFullSrc(outSrc0) || driveFullSrc(srcUrl) || outSrc0;
        return {
          uid: ensureImgUid(byUid),
          src: outSrc,
          w: Math.round(byUid.getBoundingClientRect().width), h: Math.round(byUid.getBoundingClientRect().height),
          nw: outSrc !== live ? 0 : (byUid.naturalWidth || 0), nh: outSrc !== live ? 0 : (byUid.naturalHeight || 0),
          liveSrc: live,
          translated: wasTranslated,
          match: 'uid',
        };
      }
    }
    if (!srcUrl) return null;
    const imgs = allImages().filter(im => im.isConnected);
    for (const cand of imgs) clearStaleOriginalMarker(cand);
    // Exact and identity (token/size variant) matches in ONE pool,
    // visible copy wins: exact-only first let a hidden preload with
    // the exact URL beat the visible variant on screen.
    const wantKey = dedupeKey(srcUrl);
    let im = pickVisibleCopy(imgs.filter(im => sameSrcUrl(realSrc(im), srcUrl) || sameSrcUrl(elementIdentitySrc(im), srcUrl) ||
      (wantKey && (dedupeKey(elementIdentitySrc(im)) === wantKey || dedupeKey(realSrc(im)) === wantKey))));
    if (!im) im = pickVisibleCopy(imgs.filter(im => sameSrcUrl(im.currentSrc || im.src || '', srcUrl)));
    // Identity fallback: same origin+path, query/size suffix ignored
    // (Drive manual send, James 2026-12-27 — exact URL never matched).
    if (!im) {
      const wantId = imageIdentity(srcUrl);
      const idMatches = !wantId ? [] : imgs.filter(im =>
        (imageIdentity(realSrc(im)) && imageIdentity(realSrc(im)) === wantId) ||
        (imageIdentity(im.currentSrc || im.src || '') && imageIdentity(im.currentSrc || im.src || '') === wantId) ||
        (im.dataset.ctOriginal && !translatedMarkerStale(im, im.dataset.ctOriginal) && imageIdentity(im.dataset.ctOriginal) === wantId));
      // Identity ignores the query, so two different pictures whose
      // ids live in the query share an identity — only trust it when
      // every match is the same URL modulo auditContext/size suffix.
      const distinct = new Set(idMatches.map(im => {
        const u = String(realSrc(im) || im.currentSrc || im.src || '').replace(/([?&])auditContext=[^&]*/, '$1');
        // Size-suffix strip only for Google URLs — on other sites an
        // =... path tail can be the picture id itself.
        return /google(usercontent)?\.com/i.test(u) ? u.replace(/=[^/?#]*(?=[?#]|$)/, '') : u;
      }));
      if (distinct.size <= 1) im = pickVisibleCopy(idMatches);
    }
    if (!im) return null;
    const cur = realSrc(im);
    // Live src, not realSrc(), for the data: test — see findMainImage.
    const live = im.currentSrc || im.src || '';
    const wasTranslated = wasTranslatedEl(im, cur, im.dataset.ctOriginal);
    return {
      uid: ensureImgUid(im),
      // Capture the clicked URL, not the page element's copy: Drive's
      // element is a w200 thumbnail while the menu URL is w1920 —
      // capturing the thumbnail would OCR a tiny picture. Identity
      // already proved they are the same picture; uid renders back
      // onto the element.
      src: driveFullSrc(wasTranslated ? im.dataset.ctOriginal : (imageIdentity(srcUrl) === imageIdentity(cur) ? srcUrl : cur)) || (wasTranslated ? im.dataset.ctOriginal : (imageIdentity(srcUrl) === imageIdentity(cur) ? srcUrl : cur)),
      liveSrc: live,
      w: Math.round(im.getBoundingClientRect().width), h: Math.round(im.getBoundingClientRect().height),
      // Element natural size describes the live copy, not the
      // reported src when they differ — clicked full picture OR
      // already-translated original (Drive 200x190 thumbnail crop
      // vs 612x962 file, James 2026-12-30): reporting it makes
      // decoded-size sanity reject the real file. Unknown then.
      nw: (driveFullSrc(srcUrl) || driveFullSrc(cur) || ((wasTranslated ? im.dataset.ctOriginal : (imageIdentity(srcUrl) === imageIdentity(cur) ? srcUrl : cur)) !== live)) ? 0 : (im.naturalWidth || 0),
      nh: (driveFullSrc(srcUrl) || driveFullSrc(cur) || ((wasTranslated ? im.dataset.ctOriginal : (imageIdentity(srcUrl) === imageIdentity(cur) ? srcUrl : cur)) !== live)) ? 0 : (im.naturalHeight || 0),
      translated: wasTranslated,
      match: 'url',
    };
  }

  // Name a page-fetch HTTP failure distinctly, so the worker can tell a
  // dead link (404), a rate limit (429) and a permanent rejection
  // (400/413/414/418) apart from a generic failure — and never prompts
  // for a grant for any of them.
  function pageFetchHttpMessage(status) {
    if (status === 404) return 'this image link no longer exists on the server (HTTP 404) — reload the page for a fresh link';
    if (status === 429) return 'image host is rate-limiting (HTTP 429), retry later';
    if (status === 400 || status === 405 || status === 413 || status === 414 || status === 418) return `server rejected this image URL (HTTP ${status})`;
    return 'HTTP ' + status;
  }

  // Page-side image download for ct/fetch-image-bytes, bounded:
  // - Size cap: the bytes travel back as a base64 data URL in an
  //   extension message. 32MB is above any page this pipeline can
  //   use (it downscales to ~6.5MP; even uncompressed RGBA at that
  //   size is ~26MB, and a whole 18-picture long-strip chapter
  //   measured 11.9MB total) — a bigger body is a hostile/broken
  //   host or a wrong URL, and refusing here only demotes to the
  //   worker-fetch tier, which has no message-size constraint.
  //   The body is streamed and aborted at the cap, so an endless
  //   stream cannot balloon tab memory first.
  // - Deadline: the worker races this round trip at 11s
  //   (CAPTURE_FETCH_TIMEOUT_MS); the page-side fetch aborts at
  //   the same 11s so it does not keep running after the worker
  //   gave up. Both attempts (initial + truncated retry) share
  //   the one deadline.
  // - The truncated-body retry gets the same status/content-type/
  //   size checks as the first response (it used to skip the
  //   content-type check).
  // Private/localhost host test (content-script twin of the worker's
  // isPrivateHost, named + IPv4 ranges; exotic IPv6 is refused by the
  // worker tiers before this tier is reached with such a URL).
  function isPrivateHostName(h) {
    h = String(h || '').toLowerCase().replace(/\.$/, '');
    if (!h) return false;
    if (h === 'localhost' || h.endsWith('.localhost') || h === 'local' ||
        h.endsWith('.local') || h.endsWith('.internal') || h.endsWith('.home.arpa')) return true;
    const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
    if (m) {
      const a = Number(m[1]), b = Number(m[2]);
      return a === 0 || a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
    }
    if (h.includes(':')) {
      // IPv6: mapped/compatible and 6to4/Teredo embed an IPv4 to
      // judge; everything outside global unicast 2000::/3 is
      // private (worker isPrivateHost twin, compact form).
      let t = h.replace(/^\[|\]$/g, '').split('%')[0];
      const v4 = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(t);
      if (v4) {
        const o = v4.slice(1).map(Number);
        t = t.slice(0, v4.index) + ((o[0] << 8) | o[1]).toString(16) +
          ':' + ((o[2] << 8) | o[3]).toString(16);
      }
      const halves = t.split('::');
      if (halves.length > 2) return true;
      const part = x => (x === '' ? [] : x.split(':'));
      let groups;
      if (halves.length === 2) {
        const l = part(halves[0]), r = part(halves[1]);
        if (l.length + r.length > 7) return true;
        groups = [...l, ...Array(8 - l.length - r.length).fill('0'), ...r];
      } else {
        groups = part(t);
        if (groups.length !== 8) return true;
      }
      const g = groups.map(x => (/^[0-9a-f]{1,4}$/.test(x) ? parseInt(x, 16) : NaN));
      if (g.some(Number.isNaN)) return true;
      const priv4 = (a, b) => a === 127 || a === 10 || a === 0 ||
        (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
        (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
      if (g.slice(0, 5).every(n => n === 0) && (g[5] === 0xffff || g[5] === 0)) {
        return priv4(g[6] >> 8, g[6] & 0xff);
      }
      if (g[0] === 0x2002) return priv4(g[1] >> 8, g[1] & 0xff);
      if (g[0] === 0x2001 && g[1] === 0) return priv4(g[2] >> 8, g[2] & 0xff);
      return (g[0] & 0xe000) !== 0x2000;
    }
    return false;
  }
  // Same-host rule for page-context fetches (re-audit round 6),
  // twin of the worker's fetchWithRedirectGuard: a hop to the
  // exact source-page host (this page, origin-asserted by the
  // caller) is allowed even when private by name or resolving
  // private by split DNS — the user navigated to and granted
  // that host, so no address-space pin. Every cross-host hop is
  // pinned targetAddressSpace:'public' (browser verifies the
  // RESOLVED address, refusing DNS rebinding pre-send) and a
  // cross-host private hostname is refused before requesting.
  // A private page gets no blanket pass to other LAN devices.
  // Same-host hops go manual one at a time so a redirect off
  // the host is re-judged; Chrome answers manual opaque, which
  // fails closed to the worker/tab tiers (direct same-host
  // fetches, the split-DNS case, need no hop check). Cross-host
  // hops follow in Chromium (pin covers every hop) and go
  // manual in Firefox, where an opaque redirect fails closed.
  function isSamePageHost(hostname) {
    const norm = h => String(h || '').toLowerCase().replace(/\.$/, '');
    const a = norm(hostname), b = norm(location.hostname);
    return !!a && !!b && a === b;
  }
  async function pageFetchGuarded(url, init, what) {
    let current = new URL(url, location.href).href;
    for (let hop = 0; ; hop++) {
      const u = new URL(current);
      if (!/^https?:$/.test(u.protocol)) {
        throw new Error(what + ' blocked: not an http(s) URL (HTTP 403)');
      }
      const sameHost = isSamePageHost(u.hostname);
      if (!sameHost && isPrivateHostName(u.hostname)) {
        throw new Error(what + ' blocked: private/localhost host from a public page (HTTP 403)');
      }
      const ua = (typeof navigator !== 'undefined' && navigator.userAgent) || '';
      const manual = sameHost || /Firefox\//.test(ua);
      const res = await fetch(current, {
        ...init,
        redirect: manual ? 'manual' : 'follow',
        ...(sameHost ? {} : { targetAddressSpace: 'public' }),
      });
      if (res.type === 'opaqueredirect') {
        throw new Error(what + ' blocked: redirect target could not be verified (HTTP 403)');
      }
      if (!manual) {
        // Followed chain: final URL must not be cross-host
        // private (defense where the pin is ignored, old browser).
        try {
          const f = new URL(res.url || current);
          if (!isSamePageHost(f.hostname) && isPrivateHostName(f.hostname)) {
            throw new Error(what + ' blocked: private/localhost host from a public page (HTTP 403)');
          }
        } catch (e) {
          if (e && /private\/localhost/.test(String(e.message || ''))) throw e;
        }
        return res;
      }
      const location_ = res.headers && typeof res.headers.get === 'function'
        ? res.headers.get('location') : null;
      if (![301, 302, 303, 307, 308].includes(res.status) || !location_) return res;
      if (hop >= 20) throw new Error('too many redirects (HTTP ' + res.status + ')');
      current = new URL(location_, current).href;
    }
  }

  // The run/job's immutable source page must still be this page's
  // origin: a tab that navigated (e.g. to a private page) mid-run
  // must not lend its new location's private status to a fetch for
  // the public page the run started on. Mismatch = refuse, tiers
  // fail soft. No source given = old caller, location stands.
  function assertSourceOrigin(sourceUrl) {
    if (!sourceUrl) return;
    let origin = '';
    try { origin = new URL(sourceUrl).origin; } catch { return; }
    if (origin && origin !== location.origin) {
      throw new Error('page changed since the run started — refusing page-context fetch (HTTP 403)');
    }
  }
  async function pageFetchImageDataUrl(srcUrl, sourceUrl) {
    assertSourceOrigin(sourceUrl);
    // A cross-host private/localhost picture is never fetched
    // here either (worker twin); same-host is the page's own
    // host the user navigated to and granted.
    try {
      const u = new URL(srcUrl, location.href);
      if (isPrivateHostName(u.hostname) && !isSamePageHost(u.hostname)) {
        throw new Error('image download blocked: private/localhost host from a public page (HTTP 403)');
      }
    } catch (e) {
      if (e && /private\/localhost/.test(String(e.message || ''))) throw e;
    }
    const MAX_BYTES = 32 * 1024 * 1024;
    const DEADLINE_MS = 11000;
    const deadline = Date.now() + DEADLINE_MS;
    const fetchOnce = async () => {
      const ctrl = new AbortController();
      const remain = deadline - Date.now();
      if (remain <= 0) throw new Error('page download timed out');
      const timer = setTimeout(() => { try { ctrl.abort(); } catch {} }, remain);
      try {
        // credentials:'include' — send the page's cookies like its
        // own <img> does. Cookie-gated image hosts 403 without them.
        const res = await pageFetchGuarded(srcUrl,
          { credentials: 'include', signal: ctrl.signal }, 'image download');
        if (!res.ok) throw new Error(pageFetchHttpMessage(res.status));
        // Content-Type before decode: an HTML/JSON error page served
        // as 200 fails here, not at decode, with its real type named.
        const ctype = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
        if (ctype && !ctype.startsWith('image/') && ctype !== 'application/octet-stream') {
          throw new Error(`server returned ${ctype}, not an image`);
        }
        const expectedLen = Number(res.headers.get('content-length') || 0) || null;
        if (expectedLen && expectedLen > MAX_BYTES) {
          throw new Error('image too large for page download (' +
            Math.round(expectedLen / 1048576) + ' MB, cap 32 MB)');
        }
        let blob;
        if (res.body && typeof res.body.getReader === 'function') {
          const reader = res.body.getReader();
          const chunks = [];
          let total = 0;
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value.byteLength;
            if (total > MAX_BYTES) {
              try { await reader.cancel(); } catch {}
              throw new Error('image too large for page download (over 32 MB)');
            }
            chunks.push(value);
          }
          blob = new Blob(chunks, { type: ctype || 'application/octet-stream' });
        } else {
          blob = await res.blob();
          if (blob.size > MAX_BYTES) {
            throw new Error('image too large for page download (over 32 MB)');
          }
        }
        if (!blob.size) throw new Error('empty response body');
        return { blob, expectedLen };
      } catch (e) {
        if (e && (e.name === 'AbortError' || /aborted/i.test(String(e.message || ''))) &&
            Date.now() >= deadline) {
          throw new Error('page download timed out');
        }
        throw e;
      } finally {
        clearTimeout(timer);
      }
    };
    let { blob, expectedLen } = await fetchOnce();
    if (expectedLen && blob.size < expectedLen) {
      // Truncated body: retry the same tier once, then report the
      // shortfall instead of decoding a partial image.
      const retry = await fetchOnce();
      blob = retry.blob;
      if (blob.size < expectedLen) {
        throw new Error(`truncated response body (expected ${expectedLen} got ${blob.size})`);
      }
    }
    return await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error || new Error('read failed'));
      reader.readAsDataURL(blob);
    });
  }

  // Canvas capture for one <img> element. Throws (tainted canvas) when the
  // image host sends no CORS headers — the worker then tries a direct fetch.
  // NOTE: raw pixel buffers CANNOT travel via extension messaging — Chrome
  // silently turns ArrayBuffers into {} in both directions (verified). So
  // the pixels go as a WebP data URL string, the same trick the render path
  // uses for the translated image.
  // Async blob encode (not toDataURL): toDataURL is fully synchronous and
  // freezes the page for 1-3s on multi-MP images. Note: HTMLCanvasElement
  // has toBlob (callback), not convertToBlob (that's OffscreenCanvas only).
  async function captureElementPixels(im) {
    // The element must actually be showing the real picture. A lazy picture
    // still shows its placeholder, and a picture the page failed to load
    // (403) draws a 1x1 blank — translating either would be wrong. Throw so
    // the worker's fetch tiers take over with the real URL (findImageBySrc
    // already resolved it via realSrc).
    const live = im.currentSrc || im.src || '';
    if (!im.complete || !im.naturalWidth) throw new Error('image has not loaded yet');
    if (isPlaceholderUrl(live)) throw new Error('image is still showing its placeholder');
    // Canvas guard: natural size can exceed browser limits (e.g. 2000x15000).
    // Downscale to fit — the pipeline downscales to 6.5MP anyway.
    const s = renderScale(im.naturalWidth, im.naturalHeight);
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(im.naturalWidth * s));
    c.height = Math.max(1, Math.round(im.naturalHeight * s));
    const cx = c.getContext('2d');
    if (!cx) throw new Error('canvas 2d context unavailable (context lost or canvas limit reached)');
    cx.drawImage(im, 0, 0, c.width, c.height);
    const blob = await new Promise((resolve, reject) =>
      c.toBlob(b => b ? resolve(b) : reject(new Error('toBlob failed')), 'image/webp', 0.95));
    const dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error || new Error('read failed'));
      reader.readAsDataURL(blob);
    });
    return { dataUrl, w: c.width, h: c.height };
  }

  // Direct pixels via page canvas. With srcUrl, captures that specific image
  // (the manual-send path); otherwise the main image. Throws (tainted
  // canvas) when the image host sends no CORS headers — the worker then
  // tries a direct fetch.
  async function mainImagePixels(srcUrl) {
    let im = null;
    if (srcUrl) {
      // Visible copy among URL matches, never the first: copies can be
      // CSS-cropped differently, so capturing a hidden copy can feed
      // the pipeline different pixels than the picture on screen.
      im = pickVisibleCopy(allImages().filter(im => {
        if (!im.isConnected || !im.complete || !im.naturalWidth) return false;
        // 2.2.12: match by realSrc too — for a lazy image the manual-send
        // path resolves the real URL (data-src), and the old live-src-only
        // match failed to find it, so the page-canvas tier was silently
        // unavailable for lazy images.
        const cur = im.currentSrc || im.src || '';
        return sameSrcUrl(realSrc(im), srcUrl) || sameSrcUrl(cur, srcUrl) || sameSrcUrl(elementIdentitySrc(im), srcUrl) || (imageIdentity(srcUrl) && (imageIdentity(realSrc(im)) === imageIdentity(srcUrl) || imageIdentity(cur) === imageIdentity(srcUrl)));
      }));
      // Background-tab fallback: the tab IS the image (a single <img>).
      // If the image URL redirected, the exact match above fails even
      // though the picture is right there — use the only picture on the
      // page. Only when there is exactly one, so a normal multi-picture
      // page never picks the wrong one.
      // 2.2.12: verify the single image relates to srcUrl (same origin) —
      // the old code captured any lone loaded image, even an unrelated one,
      // when right-clicking a failed-to-load image.
      if (!im) {
        const all = allImages().filter(x => x.isConnected && x.complete && x.naturalWidth);
        if (all.length === 1) {
          let sameOrigin = false;
          let driveRedirect = false;
          try {
            const lone = new URL(realSrc(all[0]) || all[0].src || '', location.href);
            const want = new URL(srcUrl, location.href);
            sameOrigin = lone.origin === want.origin;
            // Drive auto/pre (James 2.6.1): lh3.google.com/u/0/d/<id>
            // redirects the background tab to
            // lh3.googleusercontent.com/rd-d/<token>=w1920-h962.
            // Different origin, same picture: the tab navigated the
            // requested Drive URL and landed on Google's rd-d image
            // document holding exactly one loaded picture. Accept
            // only that shape — a lone unrelated image still fails.
            driveRedirect = /(?:^|\.)google(?:usercontent)?\.com$/i.test(want.hostname) &&
              /\/(?:d|drive-usercontent)\/[A-Za-z0-9_-]{10,}/.test(want.pathname) &&
              location.hostname.toLowerCase() === 'lh3.googleusercontent.com' &&
              /^\/rd-d\//.test(location.pathname) &&
              lone.hostname.toLowerCase() === 'lh3.googleusercontent.com';
          } catch { sameOrigin = false; driveRedirect = false; }
          if (sameOrigin || driveRedirect) im = all[0];
        }
      }
    } else {
      im = mainImgEl && mainImgEl.isConnected ? mainImgEl : null;
    }
    if (!im) throw new Error(srcUrl ? 'image not found on page' : 'no main image');
    return captureElementPixels(im);
  }

  // Multi-pic: pixels for the <img> a run named by uid. When the
  // worker names the expected srcUrl, verify the element still shows
  // that picture before AND after the async encode (re-audit
  // 2026-12-14 H2): a recycled element's pixels under the old
  // picture's name would translate the wrong picture and cache it.
  // Mismatch throws — the worker's download tiers fetch by URL and
  // cannot read the wrong element. The reply carries src/original so
  // the worker's own identity check on the reply is real, not a
  // always-pass on empty fields.
  async function imagePixelsByUid(uid, srcUrl) {
    const im = imgElByUid(uid);
    if (!im) throw new Error('image left the page before translation finished — reload the page to retry');
    if (!uidIdentityMatches(im, srcUrl)) {
      throw new Error('picture element was reused for a different picture (identity check)');
    }
    const r = await captureElementPixels(im);
    if (!uidIdentityMatches(im, srcUrl)) {
      throw new Error('picture element was reused for a different picture during capture (identity check)');
    }
    return { ...r, src: elementIdentitySrc(im), original: validOriginal(im) };
  }

  // 2.4.30 (render confirm): returns the replaced element (null when
  // it could not be found), so the caller can confirm the picture
  // actually shows the translation instead of trusting the assignment.
  // 2.4.30 (E-E10): the original marker must be the REAL url, not the
  // live src — an element still showing a placeholder when rendered
  // would stash the placeholder, and on revisit the worker would fetch
  // the placeholder and fail or mistranslate. Store it with the page
  // URL (without the fragment — a hash change is the same page, a
  // path/query change is a different page) so a stale marker from a
  // previous page is cleared at run start instead of being fetched.
  // Never store a data: URL — on a re-render the element shows the old
  // translation, and the existing marker is the true original.
  function storeOriginal(im, url) {
    // Canvas picture render: url is the picture itself (large data:,
    // live and unstamped). There is no http original to stash, and a
    // marker left from the element's previous picture would vouch
    // for the wrong picture — manual re-run then downloads and
    // paints the OLD picture over this translation. Clear it.
    // (A re-render shows our stamped data:, not this url, and keeps
    // its true marker below.)
    if (url && /^data:/i.test(url) && url.length > 4096 &&
        (im.currentSrc || im.src || '') === url && !showingOurRender(im)) {
      delete im.dataset.ctOriginal; delete im.dataset.ctPage; return;
    }
    if (!url || /^data:/i.test(url)) return;
    // Never stash a placeholder as the "original": when the element
    // still shows its placeholder and no data attribute holds a
    // real URL, realSrc falls back to the placeholder itself, and
    // the marker then sends revisits to fetch a 1x1/blank. Keep any
    // existing (real) marker instead of overwriting it. Exception:
    // a placeholder-NAMED file that is plainly the real picture
    // (natural size at the 500px big-picture threshold — a spacer
    // is 1x1) is a legitimate original and must be stored, or the
    // translated element loses its identity entirely.
    if (isPlaceholderUrl(url) &&
        Math.max(im.naturalWidth || 0, im.naturalHeight || 0) < 500) return;
    im.dataset.ctOriginal = url;
    im.dataset.ctPage = pageIdentity(location.href);
  }

  // 2.4.30 (E-E8): a replaced src alone does not stick — the page's
  // lazy observer, SPA re-render, or a <picture> <source> can swap the
  // original back over the translation. Point every lazy/alias attribute
  // at the data URL, make the image eager, point sibling <source>
  // elements at the data URL too, and watch the src for a few seconds
  // so a swap-back is re-applied.
  // Live stick guards, one per element: a re-render replaces the
  // previous guard instead of stacking observers that fight over
  // different translations.
  const stickGuards = new WeakMap();
  // <picture><source> variant attrs (round6 D): src/data-src were
  // left pointing at the original variant while srcset/data-srcset
  // were poisoned — realSrc then read the variant as a different
  // picture, inventory re-ran it and quota counted it again.
  const PICTURE_SOURCE_ATTRS = ['src', 'data-src', 'data-lazy-src', 'srcset', 'data-srcset', 'data-lazy-srcset'];
  function poisonPictureSources(im, dataUrl) {
    const pic = im && im.parentElement;
    if (!pic || pic.tagName !== 'PICTURE') return;
    for (const src of pic.querySelectorAll('source')) {
      for (const attr of PICTURE_SOURCE_ATTRS) {
        if (src.hasAttribute(attr)) src.setAttribute(attr, dataUrl);
      }
    }
  }
  // Parsed srcset candidate URLs (round8 D2): the stick guard
  // compares candidates by identity, never the raw srcset string
  // — a site reformatting the same srcset (spacing, descriptor
  // order, relative->absolute) read as reuse for a new picture,
  // the guard disconnected, and the original swapped back.
  function srcsetCandidateUrls(ss) {
    const s = String(ss || '');
    const urls = [];
    let i = 0;
    while (i < s.length) {
      while (i < s.length && /[\s,]/.test(s[i])) i++;
      if (i >= s.length) break;
      let j = i;
      while (j < s.length && !/\s/.test(s[j])) j++;
      let url = s.slice(i, j);
      if (url.endsWith(',')) { url = url.replace(/,+$/, ''); i = j; }
      else {
        let k = j;
        while (k < s.length && s[k] !== ',') k++;
        i = k + 1;
      }
      if (url && !/^data:/i.test(url) && url.length >= 2) urls.push(url);
    }
    return urls;
  }
  function pictureSourceValues(im, dataUrl) {
    const pic = im && im.parentElement;
    if (!pic || pic.tagName !== 'PICTURE') return [];
    const vals = [];
    for (const src of pic.querySelectorAll('source')) {
      for (const attr of PICTURE_SOURCE_ATTRS) {
        const v = src.getAttribute && src.getAttribute(attr);
        if (!v || v === dataUrl) continue;
        if (attr === 'srcset' || attr === 'data-srcset' || attr === 'data-lazy-srcset') {
          // Candidates, not the raw string (round8 D2 above).
          for (const u of srcsetCandidateUrls(v)) if (u !== dataUrl) vals.push(u);
        } else vals.push(v);
      }
    }
    return vals;
  }
  function stickReplacedImage(im, dataUrl) {
        const ownSrcsetOriginals = [
      ...srcsetCandidateUrls(im.getAttribute && im.getAttribute('srcset')),
      ...srcsetCandidateUrls(im.getAttribute && im.getAttribute('data-srcset')),
      ...srcsetCandidateUrls(im.getAttribute && im.getAttribute('data-lazy-srcset')),
    ];
    im.removeAttribute('srcset');
    // Lazy attributes the page's observer reads — if left pointing at
    // the original, the next re-evaluation restores it.
    for (const attr of ['data-src', 'data-srcset', 'data-original']) {
      if (im.hasAttribute(attr)) im.setAttribute(attr, dataUrl);
    }
    // data-lazy-src is a lazy source realSrc itself reads — a lazy
    // lib keyed on it restored the original on its next evaluation
    // because it was not neutralized with the others.
    for (const attr of ['data-lazy-src', 'data-lazy-srcset', 'data-lazy', 'data-url']) {
      if (im.hasAttribute(attr)) im.setAttribute(attr, dataUrl);
    }
    im.setAttribute('loading', 'eager');
    // A <picture> <source> with the original srcset wins over the <img>
    // src for matching viewports — point it at the translation too,
    // src/data-src variants included (round6 D). Record the values
    // being poisoned: the guard tells a swap-back to one of them
    // from a post-render change to a new picture (reuse, stale).
    const sourceOriginals = new Set([...pictureSourceValues(im, dataUrl), ...ownSrcsetOriginals]);
    const sourceOriginalIds = new Set([...sourceOriginals]
      .map(v => (typeof imageIdentity === 'function' ? imageIdentity(v) : '')).filter(Boolean));
    poisonPictureSources(im, dataUrl);
    im.dataset.ctRendered = dataStamp(dataUrl);
    im.src = dataUrl;
    // Swap-back guard. The old guard disconnected after 5s — a lazy
    // observer that fires when the picture scrolls into view minutes
    // later restored the original silently, run already reported
    // done — and within those 5s it re-applied the translation over
    // ANY src change, including the site legitimately reusing the
    // element for the next page (previous translation stuck over
    // the new page). The guard now tells the two apart by identity
    // against the stored original:
    // - swap back to the original picture, or to a known
    //   placeholder shape: re-apply the translation;
    // - swap to a DIFFERENT picture: the element was reused —
    //   disconnect and leave the new picture alone. A data: swap
    //   that is not a known placeholder shape is a different
    //   picture (canvas-generated next page): storeOriginal never
    //   stores a data: original, so a data: swap can never be a
    //   swap-back to the stored original (re-audit M4 — the old
    //   guard fought every data: swap as a blur-up).
    // With a stored original there is no fixed expiry: the lazy
    // swap can come at any scroll depth, and identity decides.
    // WITHOUT a stored original (placeholder original refused by
    // storeOriginal, or no marker) identity cannot decide, so the
    // guard is time-bounded (M4): an unknown-picture swap is only
    // fought inside UNKNOWN_GUARD_MS of the render — the settling
    // window in which the site's lazy observer / SPA re-render
    // reacts to our src change — and after it the swap is treated
    // as legit reuse. Derivation: confirmReplaced already watches
    // 3s load + 500ms re-check for exactly this settling, and
    // force-load waits up to 5s for direct lazy triggers; twice
    // that direct-trigger wait covers observer debounce + a slow
    // re-render, while legit reuse needs the user to finish the
    // page and navigate, normally well past it. Tradeoff, stated:
    // a reuse inside the window is fought (bounded by the re-apply
    // cap), and a lazy swap-back after the window stands — with no
    // identity there is no reading that avoids both. Placeholder
    // swaps stay re-applied past the window (cap-bounded): a
    // placeholder is never the legit next picture, and the real
    // picture that follows it is then judged by the rules above.
    // The watch is one attribute observer per translated element,
    // replaced on re-render (stickGuards), and it ends on reuse,
    // on disconnect, or after MAX_REAPPLIES re-applies — a site
    // that keeps swapping back after that is insisting, and
    // fighting it forever would break the page. 3 covers the
    // observer re-evaluating on intersection + resize + re-render;
    // beyond that the swap is deliberate.
    try {
      const guards = (typeof stickGuards !== 'undefined') ? stickGuards : null;
      if (guards) {
        const prev = guards.get(im);
        if (prev) { try { prev.disconnect(); } catch {} }
      }
      const original = validOriginal(im);
      const samePicture = (url) => {
        if (!original || !url) return false;
        if (url === original) return true;
        return typeof imageIdentity === 'function' &&
          imageIdentity(url) === imageIdentity(original);
      };
      const MAX_REAPPLIES = 3;
      const UNKNOWN_GUARD_MS = 10000; // derivation in the comment above
      const stuckAt = Date.now();
      let reapplies = 0;
      // Known placeholder shape for a data: swap. isPlaceholderUrl
      // calls EVERY data: URL a placeholder (right for inventory,
      // wrong here), so shape is judged directly: a tiny payload
      // (1x1 gif/png data URLs run ~60-150 chars; 512 chars is
      // ~384 decoded bytes, under any real page picture this guard
      // protects — those are big pictures, 460px+) or an empty /
      // rect-only SVG canvas (the sized-placeholder shape). A
      // larger raster data: swap is a real picture (next page, or
      // a blur-up LQIP — fighting a blur-up would also fight the
      // canvas next page, and the two cannot be told apart by
      // shape; the reuse reading wins, see M4).
      const isKnownPlaceholderSwap = (cur) => {
        if (!cur) return true; // src cleared: settling, not a picture
        if (!/^data:/i.test(cur)) {
          return typeof isPlaceholderUrl === 'function' && isPlaceholderUrl(cur);
        }
        if (cur.length <= 512) return true;
        if (/^data:image\/svg\+xml/i.test(cur)) {
          let text = cur.slice(cur.indexOf(',') + 1);
          try {
            text = /;base64,/i.test(cur) ? atob(text) : decodeURIComponent(text);
          } catch {}
          return !/<(path|image|text|use|circle|ellipse|polygon|polyline|line)\b/i.test(text);
        }
        return false;
      };
      const obs = new MutationObserver(() => {
        if (!im.isConnected) { obs.disconnect(); return; }
        const cur = im.currentSrc || im.src || '';
        const sourceVals = pictureSourceValues(im, dataUrl);
        if (cur === dataUrl && !sourceVals.length) return;
        if (cur === dataUrl && sourceVals.length) {
          // Source-only post-render change (round6 D): back to a
          // poisoned original value / same picture / placeholder
          // is a swap-back — re-poison. A value never seen is the
          // site reusing <picture> for a new picture: disconnect
          // and leave it; the marker reads stale and inventory
          // runs the new picture, never fought as the old render.
          const swapBack = sourceVals.every(v =>
            sourceOriginals.has(v) || samePicture(v) ||
            sourceOriginalIds.has(typeof imageIdentity === 'function' ? imageIdentity(v) : '') ||
            isKnownPlaceholderSwap(v));
          if (!swapBack) {
            obs.disconnect();
            if (guards && guards.get(im) === obs) guards.delete(im);
            return;
          }
          if (reapplies >= MAX_REAPPLIES) { obs.disconnect(); return; }
          reapplies++;
          poisonPictureSources(im, dataUrl);
          return;
        }
        const reuse = () => {
          obs.disconnect();
          if (guards && guards.get(im) === obs) guards.delete(im);
        };
        if (!isKnownPlaceholderSwap(cur)) {
          if (/^data:/i.test(cur)) { reuse(); return; }
          if (samePicture(cur) ||
              sourceOriginalIds.has(typeof imageIdentity === 'function' ? imageIdentity(cur) : '')) {
            // Swap back to the original / a known srcset candidate
            // (reformatted srcset included, round8 D2): re-apply.
          } else if (original) {
            reuse(); return;
          } else if (Date.now() - stuckAt > UNKNOWN_GUARD_MS) {
            // No identity and past the settling window: legit reuse.
            reuse();
            return;
          }
          // No identity, inside the window: settling swap-back,
          // fall through to re-apply (cap-bounded).
        }
        if (reapplies >= MAX_REAPPLIES) { obs.disconnect(); return; }
        reapplies++;
        im.removeAttribute('srcset');
        for (const attr of ['data-src','data-srcset','data-original','data-lazy-src','data-lazy-srcset','data-lazy','data-url']) if (im.hasAttribute(attr)) im.setAttribute(attr, dataUrl);
        poisonPictureSources(im, dataUrl);
        im.src = dataUrl;
      });
      obs.observe(im, { attributes: true, attributeFilter: ['src', 'srcset'] });
      { const pic3 = im.parentElement; if (pic3 && pic3.tagName === 'PICTURE') { obs.observe(pic3, { childList: true }); for (const src3 of pic3.querySelectorAll('source')) obs.observe(src3, { attributes: true, attributeFilter: PICTURE_SOURCE_ATTRS }); } }
      if (guards) guards.set(im, obs);
    } catch { /* MutationObserver unavailable — the attribute fixes above still hold */ }
  }

  function replaceMainImage(dataUrl, srcHint) {
    let im = mainImgEl && mainImgEl.isConnected ? mainImgEl : null;
    // The stored element can go stale over a long pipeline (page re-rendered
    // the <img>); re-find it before giving up.
    if (!im) { findMainImage(); im = mainImgEl && mainImgEl.isConnected ? mainImgEl : null; }
    if (!im) return null;
    // Always refresh the marker: on SPA-reused elements the old marker
    // points at a previous picture. Store the REAL url (realSrc resolves
    // a placeholder to data-src), not the live src.
    // srcHint (run-start main src / render srcUrl) is the original
    // when the element already shows a data URL and realSrc can only
    // return poisoned lazy data; identity must agree before trusting it.
    const hint = (srcHint && identityMatch(elementIdentitySrc(im), srcHint)) ? srcHint : '';
    storeOriginal(im, hint || realSrc(im));
    stickReplacedImage(im, dataUrl);
    return im;
  }

  // Multi-pic: swap the exact <img> a run named by uid. The stored element
  // can go stale over a long pipeline (page re-rendered the <img>); uid
  // lookup re-queries, so that case is covered too.
  // Identity (re-audit 2026-12-14 H2): when the render names srcUrl,
  // the uid element must still show that picture. A recycled element
  // (same uid, same page URL, different picture) is a MISS — return
  // null so the caller re-finds by src or reports the miss, and never
  // paint the previous picture's translation over the new picture or
  // overwrite its original marker.
  function replaceImageByUid(uid, dataUrl, srcUrl) {
    const im = imgElByUid(uid);
    if (!im) return null;
    if (!uidIdentityMatches(im, srcUrl)) {
      lastRenderIdentityDiag = 'Render by uid refused: the picture element was reused for a ' +
        'different picture (uid ' + uid + ', expected ' + srcUrl + ', now shows ' +
        elementIdentitySrc(im) + '); re-finding by src instead.';
      try { console.warn('[ct] ' + lastRenderIdentityDiag); } catch {}
      return null;
    }
    // Always refresh the marker: on SPA-reused elements the old marker
    // points at a previous picture. Prefer the render message's srcUrl
    // (the real url the worker ran on); fall back to the real src.
    storeOriginal(im, srcUrl || realSrc(im));
    stickReplacedImage(im, dataUrl);
    replaceIdentityCopies(srcUrl, dataUrl, im);
    return im;
  }

  // Same picture can show twice (Drive grid thumbnail + preview):
  // replacing only the matched element leaves the copy user is
  // looking at unchanged (James, 2026-12-28). Replace every
  // identity-matching copy too.
  let lastIdentityCopies = [];
  function replaceIdentityCopies(srcUrl, dataUrl, except) {
    lastIdentityCopies = [];
    if (!srcUrl || !imageIdentity(srcUrl)) return lastIdentityCopies;
    for (const im of allImages()) {
      if (!im.isConnected || im === except) continue;
      const cur = im.currentSrc || im.src || '';
      if (identityMatch(elementIdentitySrc(im), srcUrl)) {
        storeOriginal(im, srcUrl);
        stickReplacedImage(im, dataUrl);
        lastIdentityCopies.push(im);
      }
    }
    return lastIdentityCopies;
  }

  // In-place replace for the manual-send path: swap the <img> matching
  // srcUrl (live src, shown data URL, or stashed original). Among
  // matches take the VISIBLE copy (pickVisibleCopy), never the first
  // in DOM order: this fallback runs exactly when the site swapped
  // the <img> between inventory and render, and a hidden/preload/
  // clone copy earlier in the DOM used to take the render while
  // confirmReplaced confirmed that hidden element — run "done",
  // screen unchanged. Same silent failure as the 2.4.47 menu bug,
  // one layer down; the find side was fixed then, this is the
  // render side.
  function replaceImageBySrc(srcUrl, dataUrl) {
    const im = pickVisibleCopy(allImages().filter(im => {
      if (!im.isConnected) return false;
      const cur = im.currentSrc || im.src || '';
      // Match by realSrc too: for a lazy image the live src is the
      // placeholder while srcUrl is the real data-src URL.
      return identityMatch(elementIdentitySrc(im), srcUrl);
    }));
    if (!im) return null;
    // Always refresh the marker to this render's original (srcUrl): on
    // SPA-reused elements the old marker points at a previous picture.
    storeOriginal(im, srcUrl);
    stickReplacedImage(im, dataUrl);
    replaceIdentityCopies(srcUrl, dataUrl, im);
    return im;
  }

  // 2.4.30 (render confirm, Fix 6 + E-E9): an assigned src is not a
  // shown picture — the load can fail, or the page can swap the src back
  // (lazy observer, SPA re-render) right after the assignment. Wait for
  // the element's load event (short timeout), confirm currentSrc is the
  // data URL and the image decoded (naturalWidth > 0), then re-check once
  // after ~500ms. Returns true only when the element is still showing
  // the translation after the re-check.
  async function confirmReplaced(el, dataUrl, srcUrl) {
    if (!el || !el.isConnected) return false;
    const shows = () => {
      if (!el.isConnected) return false;
      const cur = el.currentSrc || el.src || '';
      // Exact equality with THIS render's data URL: any data: URL
      // used to pass, so a page swapping in its own data image
      // (placeholder/blur-up) between replace and confirm read as
      // success while the translation was not on screen.
      if (cur !== dataUrl || !(el.naturalWidth > 0)) return false;
      // No layout-area requirement (re-audit 2026-12-14 M3, round 3
      // M9): the target slide can go visibility:hidden OR
      // display:none (zero rect) mid-run when the user swipes the
      // carousel, and the paint is honestly in place for when it
      // returns — failing it reported a false render error and redid
      // the work. Picking the wrong (hidden) copy is prevented
      // upstream: pickVisibleCopy ranks style-hidden and opacity:0
      // copies below visible ones, and the uid identity check
      // refuses a recycled element, so confirm only has to prove
      // THIS element holds the decoded translation.
      return true;
    };
    if (!el.complete || el.naturalWidth === 0) {
      const loaded = await new Promise((res) => {
        let done = false;
        // Named handlers, removed on EVERY exit: the {once:true}
        // listeners used to leak on the timeout path until the
        // element eventually loaded/errored, accumulating across
        // renders on a never-loading element.
        const onLoad = () => finish(true);
        const onError = () => finish(false);
        const finish = (ok) => {
          if (done) return;
          done = true;
          clearTimeout(to);
          try { el.removeEventListener('load', onLoad); } catch {}
          try { el.removeEventListener('error', onError); } catch {}
          res(ok);
        };
        const to = setTimeout(() => finish(false), 3000);
        try {
          el.addEventListener('load', onLoad);
          el.addEventListener('error', onError);
        } catch { finish(false); }
        // The load may already have finished between the assignment and
        // this listener attach — re-check so we never wait the full 3s.
        if (el.complete) finish(el.naturalWidth > 0);
      });
      if (!loaded && !shows()) return false;
    }
    if (!shows()) {
      // One re-assign: the page may have swapped the src back between
      // the replace and this check. If it still does not stick, report
      // the miss.
      { const lv2 = el.currentSrc || el.src || '';
        if (/^data:/i.test(lv2) && lv2.length > 512 && lv2 !== dataUrl && el.dataset.ctRendered !== dataStamp(lv2)) return false;
        if (srcUrl && !uidIdentityMatches(el, srcUrl) && !/^data:/i.test(lv2)) return false; }
      try { el.removeAttribute('srcset');
        poisonPictureSources(el, dataUrl);
        el.src = dataUrl; } catch {}
      await new Promise(r => setTimeout(r, 500));
      return shows();
    }
    // Re-check once after ~500ms: catches a swap-back that happens just
    // after the assignment.
    await new Promise(r => setTimeout(r, 500));
    return shows();
  }

  // Render-miss diagnostic (2.2.18): when the put-back cannot find the
  // picture, say why — the uid asked for, the page URL, how many pictures
  // are on the page now, which uids they carry, and the big pictures' URLs.
  // Travels back on the RENDER reply; the worker logs it before throwing.
  function buildRenderMissDiag(msg) {
    let line = 'Could not put the translated picture back on the page (uid ' + (msg.uid || '-') +
      ', src ' + (msg.srcUrl || '-') +
      ', page ' + String(document.URL || '').slice(0, 160) + ').';
    try {
      const all = allImages();
      const withUid = all.filter(im => im.dataset && im.dataset.ctUid);
      line += ' ' + all.length + ' pictures on the page now, ' + withUid.length + ' carry uids [' +
        withUid.slice(0, 8).map(im => im.dataset.ctUid).join(',') + '].';
      const big = [];
      for (const im of all) {
        let w = 0, h = 0;
        try { const r = im.getBoundingClientRect(); w = r.width; h = r.height; } catch {}
        if (Math.max(w, h) >= 500) big.push(String(im.currentSrc || im.src || '').slice(0, 120));
        if (big.length >= 5) break;
      }
      if (big.length) line += ' Big pictures: [' + big.join(' | ') + '].';
    } catch {}
    return line;
  }

  // ------------------------------------------------------------ status pill
  let pill = null, pillTimer = null;
  let lastPillHtml = '', lastPillSticky = false, lastPillGrant = null; // latest pill content, so it can be re-shown when the debug panel closes
  // The debug panel and the pill are a toggle: when the panel is showing
  // the pill stays hidden (its text is mirrored into the panel instead);
  // when the panel is hidden the pill shows. Tap the pill to reopen the
  // panel (only while debug mode is still on).
  function isDebugPanelVisible() {
    // A detached panel (SPA DOM wipe) is not visible — counting it as
    // showing would suppress the pill forever with nothing on screen.
    try { return !!(debugPanel && debugPanel.isConnected && debugPanel.style.display && debugPanel.style.display !== 'none'); } catch { return false; }
  }
  function showPillFromLast() {
    if (!lastPillHtml) return;
    try {
      const p = ensurePill();
      p.innerHTML = lastPillHtml;
      // innerHTML creates brand-new button/link elements with no handlers
      // — re-bind them, or the re-shown error pill's Allow button is dead
      // and its Dismiss link navigates to '#' (jumping the page to top).
      bindPillButtons(p, lastPillGrant);
      p.style.display = 'block';
      p.style.borderColor = '#444';
      clearTimeout(pillTimer);
      // Auto-hide after 4s: a display duration, not a wait for anything —
      // no event can replace "show the status long enough to read, then
      // get out of the way". 4s is a UX choice for a short status line,
      // not a measured value. Sticky pills (errors needing action) skip it.
      if (!lastPillSticky) pillTimer = setTimeout(() => { p.style.display = 'none'; }, 4000);
    } catch { /* never break the page */ }
  }
  function ensurePill() {
    if (pill) {
      // SPA DOM wipe: the latched pill node can be detached while the
      // variable still points at it — every later show would set
      // display:block on a node not in the page, silently. Re-append
      // the same node (handlers survive) before showing.
      // The debug overlay shares the pill's max z-index but is appended
      // later, so it paints on top and hides the pill in debug mode.
      // Re-appending the pill moves it after the overlay, so it stays
      // visible even with the panel open.
      if (!pill.isConnected || overlay) document.documentElement.appendChild(pill);
      return pill;
    }
    // A stale pill from an orphaned previous copy (or a page
    // element squatting the id) must not duplicate ours.
    try { document.querySelectorAll('#ct-pill').forEach(el => el.remove()); } catch {}
    pill = document.createElement('div');
    pill.id = 'ct-pill';
    pill.style.cssText = 'position:fixed;right:16px;top:16px;z-index:2147483647;background:#1c1c22;color:#eee;' +
      'font:13px/1.4 sans-serif;padding:10px 14px;border-radius:10px;border:1px solid #444;' +
      'box-shadow:0 4px 16px rgba(0,0,0,.5);display:none;max-width:340px;white-space:pre-wrap;cursor:pointer;';
    // Tap the pill to reopen the debug panel (only while debug mode is on).
    // Clicks on buttons/links inside the pill (Allow, dismiss) keep their
    // own handlers and do not reopen the panel.
    pill.addEventListener('click', e => {
      try {
        if (e.target !== pill) return;
        if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local) return;
        chrome.storage.local.get('settings', res => {
          try {
            const s = (res && res.settings) || {};
            if (!s.debugMode) return;
            if (!overlay || !debugPanel) return;
            ensureOverlay(); // re-append/recreate if an SPA wipe detached it
            overlay.style.display = 'flex';
            debugPanel.style.display = 'flex';
            debugPanelSuppressed = false;
            if (dbgBtn) dbgBtn.textContent = 'Hide';
            pill.style.display = 'none';
          } catch {}
        });
      } catch {}
    });
    document.documentElement.appendChild(pill);
    return pill;
  }
  // Mirror of the pill's latest text inside the debug panel, so everything
  // the pill shows is also visible in the panel (plain text only — the
  // pill's buttons must not be duplicated with the same ids).
  function mirrorPillStatus(text) {
    try { if (debugStatus) debugStatus.textContent = text; } catch { /* never break the pill */ }
  }
  function showPill(html, sticky) {
    const p = ensurePill();
    lastPillHtml = html;
    lastPillSticky = !!sticky;
    lastPillGrant = null; // plain pills carry no grant button
    p.innerHTML = html;
    bindPillButtons(p, null); // live progress pill's Cancel button, if present
    mirrorPillStatus(p.textContent);
    // Panel/pill toggle: when the debug panel is showing, the pill stays
    // hidden (its text is mirrored into the panel above). Only show the
    // pill when the panel is hidden.
    if (isDebugPanelVisible()) {
      p.style.display = 'none';
      return;
    }
    p.style.display = 'block';
    p.style.borderColor = '#444';
    clearTimeout(pillTimer);
    // Auto-hide after 4s: a UX display duration, not a synchronisation
    // wait — see showPillFromLast above. Sticky pills skip it.
    if (!sticky) pillTimer = setTimeout(() => { p.style.display = 'none'; }, 4000);
  }
  function pillAllowLabel(host) {
    try {
      const m = chrome.i18n.getMessage('pill_allow_host', host);
      if (m) return m;
    } catch { /* fall through */ }
    return 'Allow ' + host;
  }
  function pillDeniedLabel() {
    try {
      const m = chrome.i18n.getMessage('pill_grant_denied');
      if (m) return m;
    } catch { /* fall through */ }
    return 'access denied — allow it from the popup';
  }
  function showPillError(text, grant) {
    const p = ensurePill();
    const errLabel = stageLabel('error');
    let html = 'Comic Translate 4 Free — ' + esc(errLabel) + ': ' + esc(text);
    if (grant && grant.host) {
      html += ' <button id="ct-pill-grant" style="margin-left:8px;padding:4px 10px;border:1px solid #1a73e8;border-radius:6px;' +
        'background:#1a73e8;color:#fff;font:600 12px sans-serif;cursor:pointer">' +
        esc(pillAllowLabel(grant.label || grant.host)) + '</button>';
    }
    html += ' <a href="#" id="ct-pill-x" style="color:#8ab4f8;margin-left:8px">' +
      esc(dismissLabel()) + '</a>';
    lastPillHtml = html;
    lastPillSticky = true;
    lastPillGrant = grant || null;
    p.innerHTML = html;
    mirrorPillStatus(p.textContent);
    // Panel/pill toggle: when the debug panel is showing, the pill stays
    // hidden (its text is mirrored into the panel above).
    if (isDebugPanelVisible()) {
      p.style.display = 'none';
    } else {
      p.style.display = 'block';
    }
    p.style.borderColor = '#a33';
    bindPillButtons(p, grant);
  }
  // Bind the error pill's Dismiss link and Grant button. Shared by
  // showPillError and showPillFromLast: innerHTML rebuilds the elements,
  // so the handlers must be (re-)bound every time the HTML is set.
  function bindPillButtons(p, grant) {
    // Scoped to the pill node: a page element (or a second injected
    // copy) carrying the same id earlier in the DOM must not steal
    // the handlers and leave the pill's buttons dead.
    const x = p.querySelector('#ct-pill-x');
    if (x) x.onclick = e => { e.preventDefault(); p.style.display = 'none'; };
    const c = p.querySelector('#ct-pill-cancel');
    if (c) c.onclick = e => {
      e.preventDefault();
      c.disabled = true;
      c.style.opacity = '.6';
      // Same tab-scoped cancel as the popup Cancel button: no tabId,
      // the worker infers this content script's tab from the sender,
      // so only this tab's current run/pre stops.
      try {
        chrome.runtime.sendMessage({ type: 'ct/cancel-run' }, r => {
          if (r && r.ok) return; // cancelled progress pill replaces this one
          void chrome.runtime.lastError;
          c.disabled = false;
          c.style.opacity = '';
        });
      } catch {
        c.disabled = false;
        c.style.opacity = '';
      }
    };
    const g = p.querySelector('#ct-pill-grant');
    if (g && grant && grant.host) g.onclick = e => {
      e.preventDefault();
      g.disabled = true;
      g.style.opacity = '.6';
      // Classic script (no modules): use the literal message type.
      // Guarded: if the send throws (extension context invalidated) the
      // button re-enables instead of staying disabled with no recovery.
      try {
        chrome.runtime.sendMessage({ type: 'ct/grant-image-host', host: grant.host,
          hosts: (Array.isArray(grant.hosts) && grant.hosts.length) ? grant.hosts : [grant.host],
          // Manual single-picture scope: the worker re-runs that
          // picture after the grant, not the whole page.
          ...(grant.srcUrl ? { srcUrl: grant.srcUrl } : {}),
          ...(grant.uid ? { uid: grant.uid } : {}),
          ...(grant.frameId != null ? { frameId: grant.frameId } : {}) }, r => {
          if (r && r.ok) {
            // Granted — the worker re-runs the pipeline; hide the error.
            p.style.display = 'none';
          } else if (r && r.ok === false) {
            // Explicit denial only. A missing reply (channel closed,
            // worker restarted mid-grant) is NOT a denial — the
            // grant may have succeeded and the re-run may already
            // be starting; relabeling it "denied" was a lie. Keep
            // the Allow label and just re-enable for a retry.
            g.disabled = false;
            g.style.opacity = '';
            g.textContent = pillDeniedLabel();
          } else {
            void chrome.runtime.lastError;
            g.disabled = false;
            g.style.opacity = '';
          }
        });
      } catch {
        g.disabled = false;
        g.style.opacity = '';
      }
    };
  }
  // Stage labels come from the shared stage_* i18n keys (also used by the
  // popup), English fallback if a locale is missing one.
  const PILL_STAGE_FALLBACK = {
    capture: 'Capturing', detect: 'Detecting bubbles', blocks: 'Building blocks',
    ocr: 'Reading text', mask: 'Masking', translate: 'Translating',
    inpaint: 'Inpainting', render: 'Rendering',
    downloading: 'Downloading models',
  };
  function stageLabel(stage) {
    try {
      const m = chrome.i18n.getMessage('stage_' + stage);
      if (m) return m;
    } catch { /* extension contexts without i18n */ }
    return PILL_STAGE_FALLBACK[stage] || stage;
  }
  function dismissLabel() {
    try {
      const m = chrome.i18n.getMessage('pill_dismiss');
      if (m) return m;
    } catch { /* fall through */ }
    return 'dismiss';
  }
  // Generic pill message lookup with English fallback map for new keys.
  const PILL_MSG_FALLBACK = {
    pill_err_page_changed: 'the page image changed before translation finished — reload the page to retry',
    pill_err_render_mode: 'unexpected render mode — reload the page to retry',
  };
  function pillMsg(key) {
    try {
      const m = chrome.i18n.getMessage(key);
      if (m) return m;
    } catch { /* fall through */ }
    return PILL_MSG_FALLBACK[key] || key;
  }
  // ------------------------------------------------------------ one-time support popup
  // Shown once, the first time the user hits the 40/day free limit
  // (the SW sends 'ct/show-support'). Centered over a dimmed
  // page, X top right, three buttons. Only X closes it (2.2.20): the
  // buttons open their link and leave the modal open, backdrop click
  // and Escape do nothing. It never shows again: the SW marks it shown
  // only when the content script confirms the modal actually rendered.
  // The Rate button turns into "Discount Code: 5STARS" after it is clicked
  // (and renders as the discount code from the start if the user rated before).
  let supportModal = null;
  function supportStoreUrl() {
    // Same two URLs as STORE_URLS in shared/contracts.js (classic script,
    // no imports) — that file is the source of truth.
    try {
      return navigator.userAgent.includes('Firefox')
        ? 'https://addons.mozilla.org/firefox/addon/comic-translate-4-free/'
        : 'https://chromewebstore.google.com/detail/comic-translate-4-free/pndooikgcenncdohfggodonniihplppj';
    } catch {
      return 'https://chromewebstore.google.com/detail/comic-translate-4-free/pndooikgcenncdohfggodonniihplppj';
    }
  }
  function supportMsg(key, fallback) {
    try {
      const m = chrome.i18n.getMessage(key);
      if (m) return m;
    } catch { /* fall through */ }
    return fallback;
  }
  function closeSupportModal() {
    try { if (supportModal) supportModal.remove(); } catch { /* already gone */ }
    supportModal = null;
  }
  // "Rated" flag for the support popup: once the user clicks "Rate it in
  // store", the Get Pro button becomes "Copy Discount Code: 5STARS" — in
  // this render and in any later render of the modal. Stored in
  // chrome.storage.local (the content script's own key; the SW never needs it).
  function supportRated() {
    return new Promise((resolve) => {
      try {
        if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local) return resolve(false);
        chrome.storage.local.get('ctSupportRated', (res) => {
          try { resolve(!!(res && res.ctSupportRated)); } catch { resolve(false); }
        });
      } catch { resolve(false); }
    });
  }
  function markSupportRated() {
    try {
      if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local) return;
      chrome.storage.local.set({ ctSupportRated: true }, () => {});
    } catch { /* best-effort — the button still transforms in this render */ }
  }
  // 2.3.83: the "Redeem free trial" state is gone — the Rate button now
  // shows "Discount Code: 5STARS" after the click and is never hidden.
  // The old supportRedeemed / markSupportRedeemed helpers and the
  // ctSupportRedeemed flag were removed with it; the free trial is
  // reached through the "Get Pro" button instead.
  // "Do not show again" flag for the support popup: once the user clicks
  // "Do not show again", the popup never shows again — the SW's daily gate
  // checks this flag first. Stored under its own key
  // (ctSupportPopupDismissed), separate from the ctSupportPopup record, so
  // the SW's whole-record shownDate write can never clobber it (and this
  // write can never clobber shownDate). Mirrors markSupportRated. The
  // content script never needs to read it — the SW gates on it before sending.
  function markSupportPopupDismissed() {
    try {
      if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local) return;
      chrome.storage.local.set({ ctSupportPopupDismissed: true }, () => {});
    } catch { /* best-effort — the modal still closes in this render */ }
  }
  function showSupportModal(rated, checkoutUrl) {
    // A detached latch (SPA DOM wipe removed the modal node) is not
    // "already showing" — it would make every later ct/show-support
    // return shown:false for the session. Drop it and rebuild.
    if (supportModal && !supportModal.isConnected) supportModal = null;
    if (supportModal) return false; // already showing
    try { document.querySelectorAll('#ct-support-modal').forEach(el => el.remove()); } catch {}
    const wrap = document.createElement('div');
    wrap.id = 'ct-support-modal';
    wrap.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;';
    // 2.2.20: only X closes the modal — no backdrop-click or Escape
    // listener (the 2.2.12 ones are gone), and the buttons below do not
    // close it either.
    const card = document.createElement('div');
    card.style.cssText = 'position:relative;width:340px;max-width:calc(100vw - 32px);background:#1c1c22;color:#eee;' +
      'font:14px/1.4 sans-serif;padding:24px 20px 20px;border-radius:12px;border:1px solid #3a3a40;' +
      'box-shadow:0 12px 40px rgba(0,0,0,.6);text-align:center;';
    const x = document.createElement('span');
    x.textContent = '✕';
    x.style.cssText = 'position:absolute;top:10px;right:14px;color:#9a9aa0;font-size:18px;cursor:pointer;';
    x.onclick = () => closeSupportModal();
    const title = document.createElement('div');
    title.textContent = supportMsg('support_modal_title', 'Free Auto-translate Limit Reached');
    title.style.cssText = 'font-size:16px;color:#fff;margin-bottom:8px;';
    const text = document.createElement('p');
    text.textContent = supportMsg('support_modal_text', "You've used 40 free images today. Get Pro for unlimited auto-translate and pre-translate.\nManual translate is still FREE.");
    text.style.cssText = 'color:#fff;font-size:14px;margin:0 0 16px;white-space:pre-line;';
    const btns = document.createElement('div');
    btns.style.cssText = 'display:flex;flex-direction:column;gap:8px;';
    const mkBtn = (labelKey, fallback, url) => {
      const b = document.createElement('button');
      b.textContent = supportMsg(labelKey, fallback);
      b.style.cssText = 'padding:9px 14px;border:1px solid #3a3a40;border-radius:6px;background:#232327;color:#e8e8ea;font-size:13px;cursor:pointer;';
      // 2.2.20: the button opens its link but leaves the modal open —
      // only X closes it.
      b.onclick = () => {
        try { chrome.runtime.sendMessage({ type: 'ct/open-link', url }); } catch { /* link open failed — modal stays */ }
      };
      return b;
    };
    // Copy the discount code to the clipboard. Clipboard API first (the
    // click is a user gesture, so it should work); a hidden textarea +
    // execCommand fallback when it is unavailable or rejects. Resolves
    // true on success, false on failure; never throws.
    const copyDiscountCode = () => {
      const code = '5STARS';
      try {
        if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          return navigator.clipboard.writeText(code).then(() => true, () => copyDiscountCodeFallback(code));
        }
      } catch { /* fall through to the fallback */ }
      return Promise.resolve(copyDiscountCodeFallback(code));
    };
    const copyDiscountCodeFallback = (code) => {
      try {
        const ta = document.createElement('textarea');
        ta.value = code;
        ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0;';
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        document.body.removeChild(ta);
        return !!ok;
      } catch { return false; }
    };
    const hasCheckout = typeof checkoutUrl === 'string' && !!checkoutUrl;
    // Get Pro button (top button): opens the Pro checkout (Dodo collection).
    // After the user rates (ctSupportRated), its label becomes
    // "Copy Discount Code: 5STARS" and a click copies "5STARS" to the
    // clipboard (for pasting at the Dodo checkout) before opening the
    // checkout, briefly showing a checkmark. Copy never blocks the
    // checkout link. Before rating it is plain "Get Pro" and just opens
    // the checkout. Only rendered when a checkout URL is present; a
    // missing URL must never produce a dead button. It does not close
    // the modal. Reuses the pro_get_short locale key ("Get Pro"), the
    // same label the popup Pro row uses, and the copy_discount_code_5stars
    // key ("Copy Discount Code: 5STARS").
    let proBtn = null;
    let proIsDiscount = !!rated;
    const setProLabel = () => {
      if (!proBtn) return;
      proBtn.textContent = supportMsg(proIsDiscount ? 'copy_discount_code_5stars' : 'pro_get_short', proIsDiscount ? 'Copy Discount Code: 5STARS' : 'Get Pro');
    };
    if (hasCheckout) {
      proBtn = document.createElement('button');
      proBtn.style.cssText = 'padding:9px 14px;border:1px solid #3a3a40;border-radius:6px;background:#232327;color:#e8e8ea;font-size:13px;cursor:pointer;';
      setProLabel();
      proBtn.onclick = () => {
        if (proIsDiscount) {
          // Discount mode: copy the code first, then open the checkout.
          // A successful copy briefly shows a checkmark on the button.
          copyDiscountCode().then(ok => {
            if (!ok) return;
            proBtn.textContent = '✓ ' + supportMsg('copy_discount_code_5stars', 'Copy Discount Code: 5STARS');
            setTimeout(() => { try { setProLabel(); } catch {} }, 1500);
          }).catch(() => { /* copy failed — checkout still opens */ });
        }
        try { chrome.runtime.sendMessage({ type: 'ct/open-link', url: checkoutUrl }); } catch { /* link open failed — modal stays */ }
      };
      btns.appendChild(proBtn);
    }
    // Rate button: every click opens the store. It always reads
    // "⭐ 5 stars at store" — it never becomes the discount code. The
    // first click marks the user as rated (stored flag); the Get Pro
    // button's label then changes in place to "Copy Discount Code:
    // 5STARS". The Rate button is never hidden and never links to the
    // checkout — the free trial is reached through the "Get Pro" button
    // instead. It needs no checkout URL at all. It does not copy.
    const rateBtn = document.createElement('button');
    rateBtn.textContent = supportMsg('rate_store', '⭐ 5 stars at store');
    rateBtn.style.cssText = 'padding:9px 14px;border:1px solid #3a3a40;border-radius:6px;background:#232327;color:#e8e8ea;font-size:13px;cursor:pointer;';
    rateBtn.onclick = () => {
      try { chrome.runtime.sendMessage({ type: 'ct/open-link', url: supportStoreUrl() }); } catch { /* link open failed — modal stays */ }
      if (!proIsDiscount) {
        try { markSupportRated(); } catch {}
        proIsDiscount = true;
        setProLabel();
      }
    };
    btns.appendChild(rateBtn);
    btns.appendChild(mkBtn('feedback_link', '💬 Send feedback', 'https://jameslee0623.github.io/Comic-Translate-4-Free/feedback.html'));
    // "Do not show again": closes the popup and stops it permanently — the
    // SW's daily gate checks the dismiss flag first and never sends again.
    // Bigger than a footnote (14px, same size as the body text).
    const dismiss = document.createElement('div');
    dismiss.textContent = supportMsg('do_not_show_again', 'Do not show again');
    dismiss.style.cssText = 'margin-top:14px;color:#e8e8ea;font-size:14px;cursor:pointer;text-decoration:underline;';
    dismiss.onclick = () => {
      try { markSupportPopupDismissed(); } catch {}
      closeSupportModal();
    };
    card.appendChild(x);
    card.appendChild(title);
    card.appendChild(text);
    card.appendChild(btns);
    card.appendChild(dismiss);
    wrap.appendChild(card);
    document.documentElement.appendChild(wrap);
    supportModal = wrap;
    return true;
  }
  // ------------------------------------------------------------ next-page discovery (pre-translation)
  // The site's Next link first, then +1 on the page number in the URL.
  // Pure helpers (tested by pretranslate-test.mjs); findNextPageUrl() is
  // the thin DOM wrapper. Same site only — pre-translation fetches the
  // page itself, and the extension only has host permission for sites
  // the user allowed.
  const NEXT_LINK_TEXT = /^\s*[»›→>]*\s*(next(\s+page|\s+chapter)?|下一页|次へ|다음)\s*[»›→>]*\s*$/i;
  const NEXT_LINK_ARROW = /^\s*[»›→>]+\s*$/;
  // Same-site gate for every next-page candidate: pre-translation
  // fetches the URL with credentials from the worker, and the
  // extension only has host permission for sites the user allowed.
  // A rel=next / "Next" link pointing cross-origin (or at a
  // javascript:/data: URL) must never be handed over — the old
  // code returned the first match unchecked despite the same-site
  // comment above, and the worker does not re-check origin/scheme
  // before fetching. A candidate equal to the current page (hash
  // aside) is not a next page either.
  function sameSiteNextUrl(href, currentUrl) {
    let u;
    try { u = new URL(href, currentUrl || undefined); } catch { return false; }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    if (currentUrl) {
      let cur;
      try { cur = new URL(currentUrl); } catch { return false; }
      if (u.origin !== cur.origin) return false;
      // Route-aware identity: #/chapter/6 from #/chapter/5 is a real
      // next page; an anchor jump (#top) on the same route is not.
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
      if (identity(u.href) === identity(cur.href)) return false;
    }
    return true;
  }
  function nextUrlFromAnchors(anchors, currentUrl) {
    // anchors: [{href, texts:[...], rel}] in document order.
    const okNext = (typeof sameSiteNextUrl === 'function')
      ? sameSiteNextUrl : (h) => /^https?:\/\//i.test(h || '');
    for (const a of anchors) {
      if (a.rel && String(a.rel).toLowerCase().split(/\s+/).includes('next') &&
          okNext(a.href, currentUrl)) return a.href;
    }
    for (const a of anchors) {
      for (const t of (a.texts || [])) {
        const s = String(t || '').trim();
        if (s && (NEXT_LINK_TEXT.test(s) || NEXT_LINK_ARROW.test(s)) &&
            okNext(a.href, currentUrl)) return a.href;
      }
    }
    return null;
  }
  function incrementPageUrl(url) {
    let u;
    try { u = new URL(url); } catch { return null; }
    // +1 the last all-digit path segment (/g/681857/2/ -> /3/).
    const segs = u.pathname.split('/');
    for (let i = segs.length - 1; i >= 0; i--) {
      if (/^\d+$/.test(segs[i])) {
        segs[i] = String(parseInt(segs[i], 10) + 1);
        u.pathname = segs.join('/');
        return u.href;
      }
    }
    // +1 the page number after a dash (example-site image pages:
    // /s/<hash>/1234567-2 -> /s/<hash>/1234567-3). Exactly one dash,
    // so a date like 2026-11-17 never matches.
    // 2.2.12: a year-month (2026-11) has exactly one dash too and used to
    // match, turning /2026-11/ into /2026-12/. Skip a 4-digit year +
    // month (01-12) — that is a date, not a page number.
    for (let i = segs.length - 1; i >= 0; i--) {
      const dm = /^(\d+)-(\d+)$/.exec(segs[i]);
      if (dm) {
        const y = parseInt(dm[1], 10), m = parseInt(dm[2], 10);
        if (dm[1].length === 4 && y >= 1900 && y <= 2100 && m >= 1 && m <= 12) continue;
        segs[i] = dm[1] + '-' + String(parseInt(dm[2], 10) + 1);
        u.pathname = segs.join('/');
        return u.href;
      }
    }
    // Else +1 ?page= / ?p=.
    for (const key of ['page', 'p']) {
      if (u.searchParams.has(key) && /^\d+$/.test(u.searchParams.get(key))) {
        u.searchParams.set(key, String(parseInt(u.searchParams.get(key), 10) + 1));
        return u.href;
      }
    }
    return null;
  }
  function findLearnedNextLink(learnedTexts) {
    // Learned "next" wording for this site (e.g. Romanian "următorul"):
    // a link whose normalized text matches a learned text, in document order.
    if (!learnedTexts || !learnedTexts.length) return null;
    try {
      const want = learnedTexts.map(t => String(t || '').trim().toLowerCase()).filter(Boolean);
      if (!want.length) return null;
      const anchors = document.querySelectorAll('a[href]');
      for (const a of anchors) {
        const texts = [a.textContent || '', a.getAttribute('aria-label') || '', a.getAttribute('title') || ''];
        for (const t of texts) {
          const s = String(t || '').replace(/\s+/g, ' ').trim().toLowerCase();
          if (s && want.includes(s) && sameSiteNextUrl(a.href, location.href)) return { url: a.href, text: s };
        }
      }
    } catch {}
    return null;
  }
  function nextUrlFromLinkHrefs(anchors, currentUrl) {
    // A link to the same series, next page number — the page itself, read
    // from its href. This is the only way for token URLs (example-site image
    // pages: /s/<token>/<gid>-<page> — the token changes per image, so the
    // URL alone can never predict the next page; the link carries it).
    // Dash form: the last segment keeps its first number (the series id)
    // and the page number goes up by 1; earlier segments may differ (the
    // token). Plain form: the last segment is the page number, so the
    // parent path must be identical (it is the series id).
    let cur;
    try { cur = new URL(currentUrl); } catch { return null; }
    // Last non-empty segment (URLs may end with '/').
    const splitPath = (p) => { const s = p.split('/'); while (s.length && s[s.length - 1] === '') s.pop(); return s; };
    const curSegs = splitPath(cur.pathname);
    const curLast = curSegs[curSegs.length - 1] || '';
    const curDash = /^(\d+)-(\d+)$/.exec(curLast);
    const curPlain = /^\d+$/.test(curLast);
    for (const a of anchors) {
      let u;
      try { u = new URL(a.href); } catch { continue; }
      if (u.origin !== cur.origin) continue;
      if (!curDash && !curPlain) {
        if (u.pathname !== cur.pathname) continue;
        for (const key of ['page', 'p']) {
          if (cur.searchParams.has(key) && /^\d+$/.test(cur.searchParams.get(key)) &&
              u.searchParams.get(key) === String(parseInt(cur.searchParams.get(key), 10) + 1)) return a.href;
        }
        continue;
      }
      const segs = splitPath(u.pathname);
      const last = segs[segs.length - 1] || '';
      if (curDash) {
        const m = /^(\d+)-(\d+)$/.exec(last);
        if (m && m[1] === curDash[1] && parseInt(m[2], 10) === parseInt(curDash[2], 10) + 1) return a.href;
      } else {
        if (!/^\d+$/.test(last) || parseInt(last, 10) !== parseInt(curLast, 10) + 1) continue;
        if (segs.slice(0, -1).join('/') !== curSegs.slice(0, -1).join('/')) continue;
        return a.href;
      }
    }
    return null;
  }
  function findPictureLink() {
    // The link around the biggest picture on the page. On many readers
    // the picture IS the next-page link (no text, no page number in the
    // URL) — the learned picture-link rule uses this. Biggest by
    // displayed size; a link around a tiny thumbnail never counts.
    let best = null, bestArea = 0;
    try {
      document.querySelectorAll('a[href]').forEach(a => {
        const img = a.querySelector ? a.querySelector('img') : null;
        if (!img || !img.complete || !img.naturalWidth) return;
        const r = img.getBoundingClientRect();
        if (Math.max(r.width || 0, r.height || 0) < 120) return;
        if (!sameSiteNextUrl(a.href, location.href)) return;
        const area = (r.width || 0) * (r.height || 0);
        if (area > bestArea) { bestArea = area; best = a.href; }
      });
    } catch {}
    return best;
  }
  function findNextPageUrl(picLinkActive) {
    let fromLink = null;
    let anchors = [];
    try {
      document.querySelectorAll('a[href]').forEach(a => {
        anchors.push({
          href: a.href,
          texts: [a.textContent || '', a.getAttribute('aria-label') || '', a.getAttribute('title') || ''],
          rel: a.getAttribute('rel') || '',
        });
      });
      fromLink = nextUrlFromAnchors(anchors, location.href);
    } catch { /* fall through to the URL increment */ }
    // Same series, next page number, read from a link's href (see above).
    if (!fromLink) {
      try { fromLink = nextUrlFromLinkHrefs(anchors, location.href); } catch {}
    }
    if (fromLink && sameSiteNextUrl(fromLink, location.href)) return { url: fromLink, picLink: false };
    // Learned picture-link rule (active for this site): the link around
    // the biggest picture. A real link beats a guessed +1 URL, so it
    // comes before the increment.
    if (picLinkActive) {
      try {
        const pic = findPictureLink();
        if (pic) return { url: pic, picLink: true };
      } catch {}
    }
    const cand = incrementPageUrl(location.href);
    if (!cand || cand === location.href) return null;
    try {
      if (new URL(cand).origin !== location.origin) return null;
    } catch { return null; }
    return { url: cand, picLink: false };
  }
  function pillProgress(stage, progress) {
    // Sticky for the whole run: the old non-sticky call armed a 4s auto-hide
    // on every update, so long stages (inpaint, translate) left the page with
    // no visible progress between updates. done/cancelled still auto-hide;
    // errors stay until dismissed.
    let cancelLabel = 'Cancel';
    try {
      const m = chrome.i18n.getMessage('cancel');
      if (m) cancelLabel = m;
    } catch { /* English fallback */ }
    // Approved layout: fixed-width row, message wraps in the left
    // column, Cancel stays pinned to the pill's top-right corner no
    // matter how long the message gets. Width = pill max-width 340
    // minus its 14px side padding and 1px borders; the vw cap keeps
    // the whole pill on narrow phone screens.
    showPill('<span style="display:flex;align-items:flex-start;gap:8px;' +
      'width:min(312px,calc(100vw - 60px))">' +
      '<span style="flex:1;min-width:0;overflow-wrap:anywhere">Comic Translate 4 Free — ' +
      esc(stageLabel(stage)) + ' ' + Math.round((progress || 0) * 100) + '%</span>' +
      '<button id="ct-pill-cancel" style="flex:none;margin-left:auto;padding:4px 10px;' +
      'border:1px solid #8c2f2f;border-radius:6px;' +
      'background:#8c2f2f;color:#fff;font:600 12px sans-serif;cursor:pointer">' +
      esc(cancelLabel) + '</button></span>', true);
  }

  // ------------------------------------------------------------ completion chime
  // Short synthesized "ding" when a translation finishes. WebAudio only —
  // no audio file to ship. Best-effort: if the browser's autoplay policy
  // keeps the context suspended (no user interaction with the page yet),
  // we stay silent rather than show an error.
  let dingCtx = null;
  async function maybeDing() {
    if (window.top !== window.self) return; // one ding, not per-frame overlap
    try {
      const { settings } = await chrome.storage.local.get('settings');
      if (settings && settings.playDing === false) return; // default on
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      dingCtx = dingCtx || new AC();
      if (dingCtx.state === 'suspended') {
        try { await dingCtx.resume(); } catch { /* stay silent */ }
      }
      if (dingCtx.state !== 'running') return;
      const t0 = dingCtx.currentTime;
      for (const [freq, dt] of [[1046.5, 0], [1568.0, 0.14]]) { // C6 -> G6
        const o = dingCtx.createOscillator(), g = dingCtx.createGain();
        o.type = 'sine';
        o.frequency.value = freq;
        g.gain.setValueAtTime(0.0001, t0 + dt);
        g.gain.exponentialRampToValueAtTime(0.22, t0 + dt + 0.02);
        g.gain.exponentialRampToValueAtTime(0.0001, t0 + dt + 0.6);
        o.connect(g);
        g.connect(dingCtx.destination);
        o.start(t0 + dt);
        o.stop(t0 + dt + 0.65);
      }
    } catch { /* sound must never break the page */ }
  }

  // ------------------------------------------------------------ overlay DOM
  let overlay = null, debugPanel = null, debugBody = null, dbgBtn = null, debugStatus = null;  const stageTabs = {};   // stage -> payload (current page run)
  let lastRunTimes = null; // {totalMs, seqMs, breakdown} from the latest render — shown in the diaglog tab
  let currentDebugTab = null; // stage currently shown in the debug panel
  const stageOrder = ['capture', 'detect', 'blocks', 'ocr', 'mask', 'inpaint', 'translate', 'render', 'cached', 'diaglog'];
  let currentRunId = null;
  let latestRunId = null;   // run the service worker last started for this tab
  let latestRunPageUrl = null; // page identity (origin+path) the current run started on — renders for it must not paint after an SPA navigation
  let latestRunMainSrc = ''; // Drive viewer: main picture src at run start, render fallback proof
  let debugPanelSuppressed = false; // user hid the panel with X; auto-show stays off until a new run or a pill tap

  // FIX3: content-script-held keep-alive Port. FIX2's self-connect Port
  // (both ends in the background) did not prevent the background dying
  // mid-run — a third run died at inpaint the same way. A Port whose
  // opener lives in a DIFFERENT context (this tab's content script) is
  // the documented keep-alive: an event page / worker stays alive while
  // it has an open channel to another context, and messages across it
  // count as activity resetting the idle timer (mere open, with no
  // messages, does not reliably reset timers on modern Chromium, and
  // Firefox likewise stays alive while the background "is doing
  // something periodically"). So this port also sends a heartbeat every
  // 20s while a run is active. Held in module scope so it is not GC'd.
  // Page unload disconnects it automatically, which is fine: the run
  // ends on navigation anyway. Best-effort everywhere; never throws.
  let tabKeepAlivePort = null;
  let tabKeepAliveRunId = null;
  let tabKeepAliveTimer = null;
  let tabKeepAliveLastProgressAt = 0;
  // A run that reports progress is alive however long it takes
  // (50-picture strips, model downloads). The leak was the run
  // that ends WITHOUT terminal progress (worker restarted and
  // forgot it): the heartbeat then kept a worker alive for the
  // document's life, self-perpetuating. Watchdog: no progress for
  // 15 minutes closes the port — the worker itself treats a run
  // wedged >15min as dead (its live-own backstop) and a run with
  // no progress for >5min as not blocking, so 15min of silence
  // cannot be an honest stage the worker still believes in.
  const KEEPALIVE_SILENCE_MS = 15 * 60 * 1000;
  function noteKeepAliveProgress(runId) {
    if (tabKeepAlivePort && runId && tabKeepAliveRunId === runId) {
      tabKeepAliveLastProgressAt = Date.now();
    }
  }
  function openTabKeepAlive(runId) {
    try {
      if (tabKeepAlivePort && tabKeepAliveRunId === runId) return;
      closeTabKeepAlive();
      if (typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.connect) return;
      const port = chrome.runtime.connect({ name: 'ct-keepalive-tab' });
      port.onDisconnect.addListener(() => {
        if (tabKeepAlivePort === port) {
          tabKeepAlivePort = null;
          tabKeepAliveRunId = null;
          if (tabKeepAliveTimer) { clearInterval(tabKeepAliveTimer); tabKeepAliveTimer = null; }
        }
      });
      tabKeepAlivePort = port;
      tabKeepAliveRunId = runId;
      tabKeepAliveLastProgressAt = Date.now();
      // Heartbeat: a silent open port alone does not reliably reset idle
      // timers. One small message every 20s (under the ~30s idle clock)
      // is the activity that keeps the background alive during long runs.
      tabKeepAliveTimer = setInterval(() => {
        try {
          if (!tabKeepAlivePort) {
            if (tabKeepAliveTimer) { clearInterval(tabKeepAliveTimer); tabKeepAliveTimer = null; }
            return;
          }
          if (Date.now() - tabKeepAliveLastProgressAt > KEEPALIVE_SILENCE_MS) {
            closeTabKeepAlive();
            return;
          }
          tabKeepAlivePort.postMessage({ type: 'ct-keepalive-tab', runId: tabKeepAliveRunId });
        } catch { closeTabKeepAlive(); }
      }, 20000);
    } catch { closeTabKeepAlive(); }
  }
  function closeTabKeepAlive(runId) {
    try {
      // An explicit falsy runId (terminal progress with no runId) must NOT
      // close the live run's keep-alive: the mismatch guard below skips
      // when runId is falsy. Only a no-argument call (replacing the port
      // in openTabKeepAlive, or the heartbeat failure path) closes
      // unconditionally.
      if (arguments.length > 0 && !runId) return;
      if (runId && tabKeepAliveRunId && tabKeepAliveRunId !== runId) return;
      if (tabKeepAliveTimer) { clearInterval(tabKeepAliveTimer); tabKeepAliveTimer = null; }
      if (tabKeepAlivePort) { try { tabKeepAlivePort.disconnect(); } catch {} }
    } catch {}
    tabKeepAlivePort = null;
    tabKeepAliveRunId = null;
  }

  function ensureOverlay() {
    if (overlay) {
      // SPA DOM wipe: re-append the latched overlay (panel, tabs and
      // stage payloads survive) instead of styling a detached node.
      // If the panel itself was removed from inside a still-connected
      // overlay, the latch is half-dead — drop it and rebuild below.
      if (debugPanel && !debugPanel.isConnected && overlay.isConnected) {
        try { overlay.remove(); } catch {}
        overlay = null; debugPanel = null; debugBody = null; debugStatus = null; dbgBtn = null;
      } else {
        if (!overlay.isConnected) document.documentElement.appendChild(overlay);
        return;
      }
    }
    try { document.querySelectorAll('#ct-overlay').forEach(el => el.remove()); } catch {}
    overlay = document.createElement('div');
    overlay.id = 'ct-overlay';
    // Debug UI floats over the page WITHOUT dimming it: the backdrop is
    // transparent and click-through, so the original picture stays fully
    // visible (and the page stays usable) while stages are inspected.
    // pointer-events are re-enabled on the bar and the debug panel only.
    overlay.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:transparent;pointer-events:none;display:none;flex-direction:column;align-items:flex-end;justify-content:flex-start;';
    const bar = document.createElement('div');
    bar.style.cssText = 'display:flex;gap:8px;padding:8px;align-items:center;color:#eee;font:13px sans-serif;pointer-events:auto;background:rgba(10,10,12,0.85);border-radius:0 0 0 8px;';
    const mkBtn = (label, fn) => {
      const b = document.createElement('button');
      b.textContent = label;
      b.style.cssText = 'padding:6px 12px;border:1px solid #555;border-radius:6px;background:#222;color:#eee;cursor:pointer;font:13px sans-serif;';
      b.onclick = fn;
      return b;
    };
    const title = document.createElement('span');
    title.textContent = 'Comic Translate 4 Free';
    title.style.cssText = 'font-weight:600;margin-right:8px;';
    bar.appendChild(title);
    // Two buttons on top of the debug panel (James's spec):
    // Hide — same as the debug switch in Settings (turns debug mode off).
    // Hides the panel AND the Settings Debug section until the version
    // number is clicked 5 times. Persists via the service worker.
    const hideBtnEl = mkBtn('Hide', () => {
      try {
        if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.sendMessage) {
          chrome.runtime.sendMessage({ type: 'ct/set-debug-mode', on: false });
        }
      } catch {}
      hideOverlayTemp();
    });
    dbgBtn = hideBtnEl;
    bar.appendChild(dbgBtn);
    // X — close the panel temporarily, debug mode stays on (so the user
    // can click the page). Tap the pill to reopen it, or it auto-shows
    // on the next run. Does NOT remove the overlay, only hides it.
    bar.appendChild(mkBtn('✕', () => { hideOverlayTemp(); }));
    overlay.appendChild(bar);
    const wrap = document.createElement('div');
    wrap.style.cssText = 'flex:1;display:flex;min-height:0;width:100%;justify-content:flex-end;';
    debugPanel = document.createElement('div');
    debugPanel.style.cssText = 'display:none;pointer-events:auto;width:340px;max-height:calc(100vh - 60px);overflow:auto;background:rgba(18,18,24,0.96);color:#ddd;font:12px sans-serif;border-left:1px solid #333;flex-direction:column;';
    // Status line mirroring the pill (first child, so it is visible when
    // the panel opens). Initialized from the pill's current text, then kept
    // in sync by showPill/showPillError.
    debugStatus = document.createElement('div');
    debugStatus.style.cssText = 'padding:8px;border-bottom:1px solid #333;color:#eee;white-space:pre-wrap;';
    debugStatus.textContent = pill ? pill.textContent : '';
    debugPanel.appendChild(debugStatus);
    const tabBar = document.createElement('div');
    tabBar.style.cssText = 'display:flex;flex-wrap:wrap;gap:4px;padding:8px;position:sticky;top:0;background:#16161a;';
    debugPanel.appendChild(tabBar);
    debugBody = document.createElement('div');
    debugBody.style.cssText = 'padding:8px;';
    debugPanel.appendChild(debugBody);
    stageOrder.forEach(st => {
      const b = document.createElement('button');
      b.textContent = st;
      b.style.cssText = 'padding:4px 8px;background:#222;border:1px solid #444;color:#ccc;border-radius:4px;cursor:pointer;font:11px sans-serif;';
      b.onclick = () => renderDebugTab(st);
      tabBar.appendChild(b);
    });
    wrap.appendChild(debugPanel);
    overlay.appendChild(wrap);
    document.documentElement.appendChild(overlay);
  }

  // X button (temporary close): hide the overlay but keep debug mode on
  // and keep the overlay in the DOM, so the pill can reopen it. The pill
  // shows when the panel is hidden (they are a toggle). Does not remove
  // the overlay — closeOverlay() below is the full teardown.
  function hideOverlayTemp() {
    try {
      debugPanelSuppressed = true;
      if (overlay) overlay.style.display = 'none';
      if (debugPanel) debugPanel.style.display = 'none';
      showPillFromLast();
    } catch {}
  }

  function closeOverlay() {
    if (overlay) overlay.remove();
    overlay = null; debugPanel = null; debugBody = null; debugStatus = null;
    for (const k of Object.keys(stageTabs)) delete stageTabs[k];
    lastRunTimes = null; currentDebugTab = null;
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  }

  // Log segmentation by picture (James 2026-12-16): a picture segment
  // starts at its "Picture N:" line (main run) or "Pre-translate:
  // picture" line, extended back over contiguous run-context lines.
  // No markers (old log): fall back to everything.
  function diagLogLastImages(lines, count) {
    const starts = [];
    lines.forEach((l, i) => {
      if (/Picture \d+:/.test(l) || /Pre-translate: picture /.test(l) ||
          /Manual send/.test(l) || /Auto-translate starting/.test(l)) {
        let j = i;
        while (j > 0 && /(Auto-translate|Manual send|Menu send|Run:|Run \(|Force-load|Pre-translate: (starting|next|target)|Auto-start)/.test(lines[j - 1])) j--;
        if (!starts.length || starts[starts.length - 1] !== j) starts.push(j);
      }
    });
    if (!starts.length) return lines;
    return lines.slice(starts[Math.max(0, starts.length - count)]);
  }

  function renderDebugTab(stage) {
    const p = stageTabs[stage];
    currentDebugTab = stage;
    if (!p) { debugBody.innerHTML = `<p style="color:#888">no data for "${esc(stage)}" yet</p>`; return; }
    // The total + per-stage times live in the diaglog tab (moved from the
    // render tab): they come from the render message, not the log payload,
    // so the diaglog tab reads them from lastRunTimes.
    const times = stage === 'diaglog' ? lastRunTimes : p;
    let html = `<h3 style="margin:0 0 8px">${esc(p.title || stage)}`;
    if (stage === 'diaglog' && p.log) html += ` <button id="ct-copy-log" data-count="1" style="margin-left:8px;padding:4px 8px;background:#222;border:1px solid #444;color:#ccc;border-radius:4px;cursor:pointer;font:11px sans-serif;vertical-align:middle">Copy 1 image</button> <button id="ct-copy-log-10" data-count="10" style="margin-left:4px;padding:4px 8px;background:#222;border:1px solid #444;color:#ccc;border-radius:4px;cursor:pointer;font:11px sans-serif;vertical-align:middle">Copy 10 images</button>`;
    html += `</h3>`;
    // Capture tab (2.1.28): show the captured picture's size — dimensions
    // (after renderScale) and the download bytes when known. This is the
    // number the minImageSize gate uses, so a run on a small picture
    // explains itself here instead of in the log.
    if (stage === 'capture' && p.w != null && p.h != null) {
      html += `<p style="color:#eee;margin:0 0 8px">size: <b>${esc(p.w)}×${esc(p.h)}</b>${p.bytes != null ? ` · ${Number(p.bytes).toLocaleString('en-US')} bytes` : ''}</p>`;
    }
    if (times && times.totalMs != null) {
      html += `<p style="color:#eee;font-size:14px;margin:0 0 4px">total: <b>${esc(times.totalMs)}ms</b>`;
      if (times.parallelMs != null && times.parallelMs > 0) {
        html += ` <span style="color:#8f8;font-size:12px">(parallelism saved ${esc(times.parallelMs)}ms vs sequential ${esc(times.seqMs)}ms)</span>`;
      }
      html += `</p>`;
      if (times.breakdown) html += `<p style="color:#888;margin:0 0 8px">${esc(times.breakdown)}</p>`;
    }
    if (p.note) html += `<p style="color:#8ab4f8;margin:0 0 8px">${esc(p.note)}</p>`;
    if (p.log) html += `<pre style="white-space:pre-wrap;word-break:break-all;text-align:left;color:#ddd;font:11px monospace;max-height:60vh;overflow:auto;border:1px solid #444;padding:8px">${esc(p.log)}</pre>`;
    if (p.ms != null) html += `<p style="color:#888">${esc(p.ms)} ms</p>`;
    if (p.error) html += `<p style="color:#f66">${esc(p.error)}</p>`;
    // Payload URLs are escaped like every other payload field: a
    // quote in a future payload must not break out of the src
    // attribute into page DOM (debug mode or not).
    if (p.image) html += `<img src="${esc(p.image)}" style="max-width:100%;border:1px solid #444">`;
    if (p.mask) html += `<img src="${esc(p.mask)}" style="max-width:100%;border:1px solid #444">`;
    if (Array.isArray(p.boxes)) {
      html += `<p>${p.boxes.length} boxes (threshold ${esc(p.threshold)})</p>`;
      html += '<table style="width:100%;border-collapse:collapse">' +
        p.boxes.slice(0, 60).map(b => {
          // Malformed box payloads must not throw here: the debug-stage
          // handler replies after this render, so a throw would leave the
          // worker hanging to its timeout and the tab blank.
          const score = (b && typeof b.score === 'number') ? b.score.toFixed(2) : '';
          const xy = (b && Array.isArray(b.xyxy)) ? b.xyxy.map(v => Math.round(v)).join(',') : '';
          return `<tr><td style="border:1px solid #333;padding:2px">${b && b.label === 0 ? 'bubble' : 'text'}</td>` +
          `<td style="border:1px solid #333;padding:2px">${score}</td>` +
          `<td style="border:1px solid #333;padding:2px">${xy}</td></tr>`;
        }).join('') + '</table>';
      if (p.boxes.length > 60) html += `<p style="color:#888">…and ${p.boxes.length - 60} more</p>`;
    }
    if (Array.isArray(p.blocks)) {
      html += '<table style="width:100%;border-collapse:collapse">' +
        p.blocks.map(b =>
          `<tr><td style="border:1px solid #333;padding:2px">${b ? esc(b.i) : ''}</td>` +
          `<td style="border:1px solid #333;padding:2px">${esc(b && b.text_class)}</td>` +
          `<td style="border:1px solid #333;padding:2px">${(b && Array.isArray(b.xyxy)) ? esc(b.xyxy.join(',')) : ''}</td></tr>`
        ).join('') + '</table>';
    }
    if (p.crops) {
      html += p.crops.map(c => {
        const n = c.chars != null ? c.chars : (c.text || '').length;
        // Baberu v1.1 reads up to ~256 chars; a crop hitting that ceiling gets
        // re-OCR'd in overlapping chunks (rare).
        const cap = c.hitCeiling
          ? ` <span style="color:#fc6">⚠ 256-char model cap` +
            (c.chunks > 1 ? ` — re-OCR'd in ${c.chunks} chunks` : ' — could not split further') + `</span>`
          : '';
        const looped = c.stopped === 'limit'
          ? ` <span style="color:#f88">⚠ hit the 128-token safety cap (output degenerate)</span>` : '';
        return `<div style="margin-bottom:8px;border-bottom:1px solid #333;padding-bottom:6px">` +
          `<img src="${esc(c.thumb)}" style="max-width:100%;background:#fff">` +
          `<div>#${esc(c.id)}: ${esc(c.text) || '<i style="color:#888">empty</i>'}</div>` +
          `<div style="color:#888">${esc(n)} chars${cap}${looped}</div></div>`;
      }).join('');
    }
    if (p.rows) {
      html += '<table style="width:100%;border-collapse:collapse">' +
        p.rows.map(r =>
          `<tr><td style="border:1px solid #333;padding:3px">${esc(r.text)}</td>` +
          `<td style="border:1px solid #333;padding:3px;color:#8f8">${esc(r.translation)}</td></tr>`
        ).join('') + '</table>';
    }
    debugBody.innerHTML = html;
    // Copy button (diaglog tab only): copies the times (total + per-stage)
    // above the log text.
    for (const copyBtn of debugBody.querySelectorAll('#ct-copy-log, #ct-copy-log-10')) {
      const idleLabel = copyBtn.textContent;
      copyBtn.onclick = async () => {
        // Revert the button label 1.5s after showing "Copied" / "Copy
        // failed": a UX feedback duration, not a wait for anything — no
        // event can replace "let the user see the result, then restore
        // the label". 1.5s is a UX choice, not a measured value.
        const done = (t) => { copyBtn.textContent = t; setTimeout(() => { copyBtn.textContent = idleLabel; }, 1500); };
        // Single latest image's log (James, 2026-12-16) — same
        // segmentation as Settings "Copy log (1 image)": from the last
        // picture marker (plus its run-context lines) to the end.
        let text = diagLogLastImages((p.log || '').split('\n'), Number(copyBtn.dataset.count) || 1).join('\n');
        if (lastRunTimes) {
          const saved = lastRunTimes.parallelMs != null && lastRunTimes.parallelMs > 0
            ? ` (parallelism saved ${lastRunTimes.parallelMs}ms vs sequential ${lastRunTimes.seqMs}ms)` : '';
          text = `total: ${lastRunTimes.totalMs}ms${saved}\n${lastRunTimes.breakdown}\n\n${text}`;
        }
        try { await navigator.clipboard.writeText(text); done('Copied'); }
        catch {
          try {
            const ta = document.createElement('textarea');
            ta.value = text; document.body.appendChild(ta); ta.select();
            document.execCommand('copy'); ta.remove();
            done('Copied');
          } catch { done('Copy failed'); }
        }
      };
    }
  }

  // ------------------------------------------------------------ messages
  // Learned next-page link text: report link clicks to the background, so
  // it can learn the site's own "next" wording (e.g. Romanian "următorul")
  // — and picture links (hasImage), so it can learn "the picture goes
  // next" on sites where the next link has no text at all.
  // Capture phase, fire-and-forget — never blocks the click.
  document.addEventListener('click', (ev) => {
    try {
      // composedPath first: a link inside a shadow root retargets
      // ev.target to the host, hiding the anchor (same retargeting
      // as the long-press image lookup).
      let a = null;
      try {
        if (typeof ev.composedPath === 'function') {
          a = ev.composedPath().find(n => n && n.tagName === 'A' && n.href) || null;
        }
      } catch {}
      if (!a) a = ev.target && ev.target.closest ? ev.target.closest('a[href]') : null;
      if (!a || !a.href) return;
      const text = (a.textContent || '').replace(/\s+/g, ' ').trim();
      const hasImage = !!(a.querySelector && a.querySelector('img'));
      if ((!text || text.length > 40) && !hasImage) return;
      chrome.runtime.sendMessage({ type: 'ct/link-clicked', text, href: a.href, hasImage });
    } catch {}
  }, true);
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || typeof msg.type !== 'string' || !msg.type.startsWith('ct/')) return false;
    // Reply-race guard: broadcast messages reach every frame with the
    // script; only the frame the worker means may answer. viewerOnly
    // means the Drive viewer frame specifically (not any iframe — an
    // ad frame's fast error/success used to win over the real frame);
    // everything else that replies is top-frame only. Exception:
    // targetedFrame — the worker addressed this exact frame by
    // frameId (the tap frame of a right-click/long-press picture,
    // Drive viewer or a plain iframe), so only this frame received
    // it and it must answer/paint. Broadcasts never carry it.
    const isViewerFrame = window.top !== window.self &&
      /(^|\.)drive\.google\.com$/i.test(location.hostname) && /^\/viewer\//.test(location.pathname);
    const frameAllowed = msg.viewerOnly
      ? (isViewerFrame || !!msg.targetedFrame)
      : (window.top === window.self || !!msg.targetedFrame);
    // Fresh image scan per image-reading message ("run"): the DOM
    // may have changed since the last scan (lazy-load, SPA
    // navigation). Broadcast/progress/pill messages do not read
    // images — invalidating for them kept the cache cold, so the
    // next real scan re-ran the full shadow-DOM walk on large pages.
    if (msg.type === 'ct/find-image' || msg.type === 'ct/find-image-by-src' ||
        msg.type === 'ct/get-image-pixels' || msg.type === 'ct/force-load-images' ||
        msg.type === 'ct/list-images' || msg.type === 'ct/list-image-hosts' ||
        msg.type === 'ct/get-image-pixels-by-uid' || msg.type === 'ct/run-started' || msg.type === 'ct/frame-has-picture' || msg.type === 'ct/drive-current-picture' ||
        msg.type === 'ct/render') {
      invalidateImageCache();
    }
    if (msg.type === 'ct/find-image') {
      if (!frameAllowed) return false;
      try { const image = findMainImage(msg.minImageSize); sendResponse({ ok: true, image }); }
      catch (e) { sendResponse({ ok: false, error: String((e && e.message) || e) }); }
      return false;
    }
    if (msg.type === 'ct/find-image-by-src') {
      // Identity/tap-frame find (branch parity): a non-top frame
      // answers only on proven identity below, so the worker can
      // ask the Drive viewer / tap frame and broadcast identity-
      // only when the grid thumbnail is virtualized out. Other
      // messages keep the frameAllowed race guard.
      if (!frameAllowed && !msg.identityOnly && !msg.uid && !msg.targetedFrame && !isViewerFrame) return false;
      try {
        const image = findImageBySrc(msg.srcUrl, msg.uid);
        // Miss diag (Drive manual send, James 2026-12-27): name what
        // pictures the page actually holds, so the log shows why the
        // menu URL matched none of them instead of guessing.
        let diag = '';
        if (!image) {
          const imgs = allImages().filter(im => im.isConnected);
          const big = imgs
            .map(im => ({ im, area: (im.getBoundingClientRect().width || 0) * (im.getBoundingClientRect().height || 0) }))
            .sort((a, b) => b.area - a.area).slice(0, 5)
            .map(({ im }) => String(realSrc(im) || im.currentSrc || im.src || '').slice(0, 110));
          diag = 'find-image miss: ' + imgs.length + ' img(s) on page, biggest: ' + (big.join(' | ') || 'none');
        }
        // All-frames: empty iframe must not win response race over
        // top frame thumbnail (Drive, James 2026-12-28: 0 imgs miss).
        // Proven-identity answers only outside the top frame: uid
        // match, viewerOnly viewer, Drive viewer showing this file,
        // or a visible copy on an identity-only broadcast. Top
        // answers a targeted ask always; on identity-only its miss
        // stays silent so the holding frame can win.
        const viewerPicId = (() => {
          if (!isViewerFrame) return '';
          const vm = /\/(?:d|drive-usercontent)\/([A-Za-z0-9_-]{10,})/.exec(decodeURIComponent(location.href)) || /[?&]id=([A-Za-z0-9_-]{10,})/.exec(location.href);
          return vm ? vm[1] : '';
        })();
        let mayAnswer = false;
        // A targeted ask reaches only the frame the worker named:
        // it always answers (hit or miss), so the worker never
        // waits out a timeout on a silent frame.
        if (msg.targetedFrame && !msg.identityOnly) mayAnswer = true;
        else if (window.top === window.self) mayAnswer = !msg.identityOnly || !!image;
        else if (image && msg.uid && image.match === 'uid') mayAnswer = true;
        else if (image && msg.viewerOnly && isViewerFrame) mayAnswer = true;
        else if (image && isViewerFrame && viewerPicId &&
                 imageIdentity(msg.srcUrl) === 'google-file:' + viewerPicId) mayAnswer = true;
        else if (image && msg.identityOnly && image.w > 0 && image.h > 0) mayAnswer = true;
        if (mayAnswer) sendResponse({ ok: true, image, diag, viewerVisible: window.top === window.self || (window.innerWidth > 0 && window.innerHeight > 0 && document.visibilityState === 'visible') });
      } catch (e) { if (window.top === window.self && !msg.identityOnly) sendResponse({ ok: false, error: String((e && e.message) || e) }); }
      return false;
    }
    if (msg.type === 'ct/get-image-pixels') {
      if (!frameAllowed) return false;
      mainImagePixels(msg.srcUrl).then(
        r => sendResponse({ ok: true, ...r }),
        e => { if (window.top === window.self || msg.targetedFrame) sendResponse({ ok: false, error: String((e && e.message) || e) }); }
      );
      return true; // async response
    }
    if (msg.type === 'ct/force-load-images') {
      if (window.top !== window.self) return false;
      // Auto-translate only: scroll the page to load every lazy picture
      // before the inventory is taken, then jump back. Async — the reply
      // carries how many pictures loaded.
      forceLoadAllImages().then(
        r => sendResponse({ ok: true, ...r }),
        e => sendResponse({ ok: false, error: String((e && e.message) || e) })
      );
      return true; // async response
    }
    // 2.4.46: the page's own live URL, for the tab-activated trigger —
    // chrome.tabs.get can still hold the previous page's URL right after
    // a navigation on Vivaldi, and the worker must not gate or dedupe
    // the switch on a stale address. Full href, hash included: on a
    // hash-routed reader the fragment IS the page identity, and
    // stripping it here made firePageNav's live-URL check never match
    // a route target (auto never fired) and collapsed every chapter
    // into one dedupe identity. Every worker caller normalizes with
    // navIdentityOf (route hash kept, anchor hash stripped) —
    // firePageNav, autoWatchCheck, maybeAutoStart's claim and its
    // live re-verify; the page-load/tab-activated callers pass the
    // URL into maybeAutoStart, which normalizes it there.
    if (msg.type === 'ct/get-url') { if (window.top === window.self) sendResponse({ url: location.href }); return false; }
    if (msg.type === 'ct/drive-current-picture') {
      let id = '';
      if (isViewerFrame) {
        const m = /\/(?:d|drive-usercontent)\/([A-Za-z0-9_-]{10,})/.exec(decodeURIComponent(location.href)) || /[?&]id=([A-Za-z0-9_-]{10,})/.exec(location.href);
        id = m ? m[1] : '';
        // open = preview has layout size (closed preview iframe is
        // removed or zero-size), independent of tab visibility: a
        // background tab's preview is still open. Answer even when
        // the token viewer URL carries no file id: silence made a
        // proven-open preview look dead, so pre-translate skipped
        // the next picture auto had just served by claim file id.
        sendResponse({ ok: true, id, viewer: true, open: window.innerWidth > 0 && window.innerHeight > 0, visible: window.innerWidth > 0 && window.innerHeight > 0 && document.visibilityState === 'visible' });
      } else if (window.top === window.self && /drive\.google\.com$/i.test(location.hostname)) {
        const frame = document.querySelector('iframe[src*="/viewer/"]');
        if (frame) {
          const r = frame.getBoundingClientRect();
          const m = /\/(?:d|drive-usercontent)\/([A-Za-z0-9_-]{10,})/.exec(decodeURIComponent(frame.src || '')) || /[?&]id=([A-Za-z0-9_-]{10,})/.exec(frame.src || '');
          sendResponse({ ok: true, id: m ? m[1] : '', viewer: true, open: r.width > 0 && r.height > 0, visible: r.width > 0 && r.height > 0 && document.visibilityState === 'visible' });
        } else {
          const sel = allImages().find(im => im.closest && im.closest('[aria-selected="true"]'));
          const m = sel && /drive-usercontent\/([A-Za-z0-9_-]{10,})/.exec(realSrc(sel) || '');
          // Always answer from the top Drive frame: no viewer
          // iframe in a live folder document PROVES the preview
          // is closed. Silence used to mean both "closed" and
          // "script dead", so the worker could not tell a proven
          // close from ambiguity (folder-claim pre cancel).
          sendResponse({ ok: true, id: m ? m[1] : '', viewer: false, open: false, visible: document.visibilityState === 'visible' });
        }
      }
      return false;
    }
    if (msg.type === 'ct/drive-viewer-live') {
      // Round16 A (branch parity): broadcast discovery —
      // only the viewer iframe answers, and it re-registers
      // its frame (sender.frameId) with the worker. A small
      // token preview never claims (claim floor), so its
      // frame was never registered and a manual Translate
      // could not inventory it.
      if (!isViewerFrame) return false;
      // Round19 A1: a hidden retained viewer must not
      // answer discovery or re-register itself — its
      // reply raced the visible viewer's and won, so
      // rediscovery kept targeting the stale frame.
      if (window.innerWidth <= 0 || window.innerHeight <= 0) return false;
      const idm = /\/(?:d|drive-usercontent)\/([A-Za-z0-9_-]{10,})/.exec(decodeURIComponent(location.href)) || /[?&]id=([A-Za-z0-9_-]{10,})/.exec(location.href);
      const picId = idm ? idm[1] : '';
      try { chrome.runtime.sendMessage({ type: 'ct/drive-viewer-here', picId }, () => { void chrome.runtime.lastError; }); } catch {}
      sendResponse({ ok: true, picId, open: window.innerWidth > 0 && window.innerHeight > 0 });
      return false;
    }
    if (msg.type === 'ct/drive-next-picture') {
      invalidateImageCache();
      if (window.top !== window.self) return false;
      // Next file in grid order = right-arrow next preview.
      // A thumbnail already painted translated reports its original
      // as the full lh3 .../d/<id> URL (ctOriginal), not a
      // drive-usercontent thumbnail URL. Parsing only the latter
      // dropped that thumb from the grid list: the current picture
      // was not found (idx=-1, no pre) or the successor skipped to
      // the file after next. /d/<id> counts only on a Google host,
      // same discipline as drivePicId in the worker.
      const thumbId = (im) => {
        const s = realSrc(im) || '';
        const m = /drive-usercontent\/([A-Za-z0-9_-]{10,})/.exec(s);
        if (m) return m[1];
        try {
          const u = new URL(s);
          if (!/(?:^|\.)google(?:usercontent)?\.com$/i.test(u.hostname)) return '';
          const d = /\/d\/([A-Za-z0-9_-]{10,})/.exec(u.pathname);
          return d ? d[1] : '';
        } catch { return ''; }
      };
      const seenThumbIds = new Set();
      const thumbs = allImages().filter(im => {
        const id = thumbId(im);
        if (!id || seenThumbIds.has(id)) return false;
        seenThumbIds.add(id); return true;
      });
      let idx = msg.currentId ? thumbs.findIndex(im => thumbId(im) === msg.currentId) : -1;
      // aria-selected is the grid SELECTION, not proof of the preview's
      // current file: when the current id is known but its thumbnail
      // is not in the grid (virtualized out), falling back to the
      // selection pre-translated the successor of a different file.
      // Only an unknown current id may use the selection.
      if (idx < 0 && !msg.currentId) idx = thumbs.findIndex(im => im.closest('[aria-selected="true"]'));
      if (idx < 0) { sendResponse({ ok: true, url: '', diag: 'thumbs=' + thumbs.length + ' idx=-1 current=' + (msg.currentId || 'none') + ' first=' + ((thumbs[0] && realSrc(thumbs[0])) || '').slice(0, 120) }); return false; }
      const next = thumbs[idx + 1];
      // A non-image file (PDF/video/doc) also has a drive-usercontent
      // thumbnail; pre-translating it burns quota on a preview that
      // will never serve as a picture. The item's own label/name
      // carries the filename/type — proven non-image means no pre.
      // Unknown type stays eligible (names without extensions are
      // normal comic pages; refusing them would kill pre entirely).
      const nextIsNonImage = (im) => {
        if (!im) return false;
        const texts = [];
        let el = im;
        for (let i = 0; el && i < 7; i++, el = el.parentElement) {
          for (const a of ['aria-label', 'title', 'alt']) {
            const v = el.getAttribute && el.getAttribute(a);
            if (v) texts.push(v);
          }
          const t = (el.textContent || '').trim();
          if (t && t.length <= 200) texts.push(t);
          if (el.getAttribute && (el.getAttribute('aria-selected') != null ||
              ['gridcell', 'row', 'listitem', 'option'].includes(el.getAttribute('role') || '') ||
              el.getAttribute('data-id'))) break;
        }
        const IMG_EXT = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'avif', 'heic', 'heif', 'tif', 'tiff', 'svg']);
        const NON_EXT = new Set(['pdf', 'mp4', 'mov', 'mkv', 'avi', 'webm', 'mp3', 'wav', 'flac', 'ogg', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt', 'rtf', 'zip', 'rar', '7z', 'epub', 'csv', 'odt', 'ods', 'odp']);
        for (const t of texts) {
          const exts = [...String(t).matchAll(/\.([a-z0-9]{2,5})(?=$|[\s"')\]])/gi)].map(m => m[1].toLowerCase());
          const ext = exts[exts.length - 1];
          if (ext && IMG_EXT.has(ext)) return false;
          if (ext && NON_EXT.has(ext)) return true;
        }
        const joined = texts.join(' ');
        if (/\b(pdf|video|audio|folder|google docs|google sheets|google slides|spreadsheet|presentation)\b/i.test(joined)) return true;
        return false;
      };
      let url = '';
      let nextDiag = '';
      if (next && nextIsNonImage(next)) nextDiag = ' next-non-image';
      else if (next) {
        const id = thumbId(next);
        if (id) url = 'https://lh3.google.com/u/0/d/' + id + '=h963-iv1?auditContext=forDisplay';
      }
      sendResponse({ ok: true, url, diag: 'thumbs=' + thumbs.length + ' idx=' + idx + ' current=' + (msg.currentId || 'none') + nextDiag });
      return false;
    }
    if (msg.type === 'ct/list-images') {
      if (!frameAllowed) return false;
      if (window.top !== window.self && !(/drive\.google\.com$/i.test(location.hostname) && /^\/viewer\//.test(location.pathname))) return false;
      // Multi-pic inventory: every qualifying picture, top to bottom.
      try { const images = collectPageImages(msg.minImageSize); const vm = /\/(?:d|drive-usercontent)\/([A-Za-z0-9_-]{10,})/.exec(decodeURIComponent(location.href)) || /[?&]id=([A-Za-z0-9_-]{10,})/.exec(location.href);
        // Round13 A1: name the viewer frame's largest displayed
        // element (including a failed/hung preview the inventory
        // excludes) so the worker can prove a token claim still
        // names the CURRENT preview before fetching it synthetic
        // — a flipped/stale claim's src must not run. Only a
        // main-sized element is named (largestDisplayedImageEl
        // floor), never a filmstrip thumbnail.
        let viewerMainSrc = '', viewerMainW = 0, viewerMainH = 0;
        let viewerMainSmall = false, viewerMainUid = '';
        if (window.top !== window.self) {
          try {
            const main0 = largestDisplayedImageEl(msg.minImageSize);
            if (main0) {
              const r0 = main0.getBoundingClientRect();
              viewerMainSrc = elementIdentitySrc(main0) || '';
              viewerMainW = Math.round(r0.width); viewerMainH = Math.round(r0.height);
              viewerMainUid = ensureImgUid(main0) || '';
            } else {
              // Round15 A1: a small preview (400x300 under a
              // 460 minimum) was never named, so a manual
              // token preview with no file id threw "not
              // ready" forever. Name a below-floor candidate
              // only under the capture proof: largest visible
              // + preview scale (belowFloorMainLike) +
              // dominant (area >= 2x runner-up). A sole
              // filmstrip thumbnail fails the scale leg and
              // stays unnamed. viewerMainSmall flags it so
              // the worker can refuse it for auto runs while
              // serving a manual Translate.
              const cand = largestVisibleImageEl();
              if (cand.el && belowFloorMainLike(cand) &&
                  cand.area >= 2 * cand.secondArea) {
                viewerMainSrc = elementIdentitySrc(cand.el) || '';
                viewerMainW = Math.round(cand.w); viewerMainH = Math.round(cand.h);
                viewerMainSmall = true;
                viewerMainUid = ensureImgUid(cand.el) || '';
              }
            }
          } catch {}
        }
        sendResponse({ ok: true, images, total: allImages().length, unresolved: lastInventoryUnresolved, blockedBig: lastInventoryBlockedBig, tailEligible: lastInventoryTailEligible, windowOffset: lastInventoryWindowOffset, windowHead: lastInventoryWindowHead, diag: lastInventoryDiag, bigSrcs: lastBigSrcs, bigHosts: lastBigHosts, bigHostSchemes: lastBigHostSchemes, viewerPicId: (window.top !== window.self && vm) ? vm[1] : '', viewerMainSrc, viewerMainW, viewerMainH, viewerMainSmall, viewerMainUid, viewerVisible: window.top === window.self || (window.innerWidth > 0 && window.innerHeight > 0 && document.visibilityState === 'visible') }); }
      catch (e) { sendResponse({ ok: false, error: String((e && e.message) || e) }); }
      return false;
    }
    if (msg.type === 'ct/list-image-hosts') {
      if (!frameAllowed) return false;
      // Distinct hosts of every ELIGIBLE picture (loaded or not) —
      // the access grant must cover ALL of them in one ask, and no
      // unrelated host (avatar/background/ad) may ride along.
      try {
        const hosts = new Set(collectPageHostsInFrame(msg.minImageSize));
        sendResponse({ ok: true, hosts: [...hosts] });
      } catch (e) { sendResponse({ ok: false, error: String((e && e.message) || e) }); }
      return false;
    }
    if (msg.type === 'ct/get-image-pixels-by-uid') {
      if (!frameAllowed) return false;
      imagePixelsByUid(msg.uid, msg.srcUrl).then(
        r => sendResponse({ ok: true, ...r }),
        e => sendResponse({ ok: false, error: String((e && e.message) || e) })
      );
      return true; // async response
    }
    if (msg.type === 'ct/run-summary') {
      // End-of-run report from the worker: the popup is usually closed by
      // the time the last picture finishes, so the page pill carries the
      // outcome (translated / failed / tiny images skipped). A resumed run
      // says so and counts the pictures the dead run already finished.
      const n = (msg && msg.images) || 0;
      const failed = (msg && msg.failed) || [];
      const ignored = (msg && msg.ignored) || 0;
      const resumed = !!(msg && msg.resumed);
      const alreadyDone = (msg && msg.alreadyDone) || 0;
      if (failed.length) {
        showPillError(`run finished${resumed ? ' (resumed)' : ''} — ${n} translated, ${failed.length} not: ` +
          failed.slice(0, 2).join('; ') + (failed.length > 2 ? ' …' : '') +
          ' — full list in the popup');
      } else if (resumed) {
        showPill(`Comic Translate 4 Free — resumed ✓ (${n} more translated, ${alreadyDone} already done)`);
      } else if (n > 1 || ignored) {
        showPill(`Comic Translate 4 Free — done ✓ (${n} translated` +
          (ignored ? `, ${ignored} tiny/hidden images skipped` : '') + ')');
      }
      return false;
    }
    if (msg.type === 'ct/fetch-image-bytes') {
      if (!frameAllowed) return false;
      // Download the image inside the PAGE (not the service worker): the
      // browser applies the page's real referrer policy and cookies, exactly
      // like the page's own <img> load. Some image hosts / WAFs 403 the
      // service worker's fetch because its Referer and Sec-Fetch-* headers
      // don't match what the page itself sends. The extension's host
      // permissions let the content script read the cross-origin response.
      // The bytes travel back as a data URL string: raw ArrayBuffers are
      // silently emptied by extension messaging (verified), so binary goes
      // the same string route the render path uses for the translated PNG.
      (async () => {
        try {
          // Bounded download (size cap, deadline, checked retry):
          // see pageFetchImageDataUrl.
          const dataUrl = await pageFetchImageDataUrl(msg.srcUrl, msg.pageUrl);
          sendResponse({ ok: true, dataUrl });
        } catch (e) {
          // A fetch TypeError with no status is the expected CORS
          // signature in the page: the host blocks cross-origin reads.
          // Name it so the worker does not mistake it for a missing
          // grant; offline is named too. Guard on the message so a
          // TypeError from elsewhere is not misread as a network failure.
          if (e instanceof TypeError && /failed to fetch|networkerror|network error|load failed/i.test(String((e && e.message) || ''))) {
            const offline = (typeof navigator !== 'undefined' && navigator.onLine === false);
            sendResponse({ ok: false, error: offline ? 'could not reach the image host — check the connection' : 'network/CORS failure (no HTTP status): ' + String(e.message).slice(0, 60) });
            return;
          }
          sendResponse({ ok: false, error: String((e && e.message) || e).slice(0, 120) });
        }
      })();
      return true;
    }

    if (msg.type === 'ct/fetch-next-page-html') {
      if (window.top !== window.self) return false;
      // Pre-translate next-page HTML from the source page context, used
      // when the guarded background tab is unavailable (no allow-all
      // grant / no Chromium LNA). Same-origin only: the next link
      // stays on site, cookies ride along, and pageFetchGuarded
      // applies the same-host rule per redirect hop.
      (async () => {
        try {
          assertSourceOrigin(msg.sourceUrl);
          const u = new URL(msg.url, location.href);
          if (u.origin !== location.origin) throw new Error('next page is cross-origin (HTTP 403)');
          const ctrl = new AbortController();
          const timer = setTimeout(() => { try { ctrl.abort(); } catch {} }, 15000);
          try {
            const res = await pageFetchGuarded(u.href,
              { credentials: 'include', signal: ctrl.signal,
                headers: { Accept: 'text/html,*/*' } }, 'next page fetch');
            if (!res.ok) throw new Error('next page fetch failed: HTTP ' + res.status);
            const ctype = (res.headers.get('content-type') || '').toLowerCase();
            if (ctype && !ctype.includes('text/html')) throw new Error('next page returned ' + ctype.split(';')[0].trim() + ', not HTML');
            const text = await res.text();
            if (text.length > 5 * 1024 * 1024) throw new Error('next page too big');
            sendResponse({ ok: true, html: text, finalUrl: res.url || u.href });
          } finally { clearTimeout(timer); }
        } catch (e) {
          sendResponse({ ok: false, error: String((e && e.message) || e).slice(0, 160) });
        }
      })();
      return true;
    }
    if (msg.type === 'ct/pill-notice') {
      // Custom pill message from the SW (e.g. 403-fallback status). Sticky
      // keeps it visible while the background work runs.
      showPill('Comic Translate 4 Free — ' + esc(msg.text || ''), !!msg.sticky);
      return false;
    }
    if (msg.type === 'ct/show-support') {
      if (window.top !== window.self) return false;
      // Daily support popup (SW sends it the first time the free daily
      // limit is hit each day). 2.2.12: report whether the modal actually rendered
      // — the old code sent ok:true even when showSupportModal threw, so
      // the SW marked it shown on delivery and a render failure lost the
      // popup for that day. The render is async (it reads the stored "rated"
      // flag first), so return true to keep the channel open.
      (async () => {
        let shown = false;
        try {
          const rated = await supportRated();
          const checkoutUrl = typeof msg.checkoutUrl === 'string' ? msg.checkoutUrl : '';
          shown = showSupportModal(rated, checkoutUrl) === true;
        } catch { shown = false; }
        try { sendResponse({ ok: shown }); } catch {}
      })();
      return true;
    }
    if (msg.type === 'ct/next-page-url') {
      if (window.top !== window.self) return false;
      // Pre-translation: what is the next page from here? Learned link
      // text first, then built-in rules, then the learned picture link
      // (the link around the biggest picture), then the +1 increment.
      try {
        const learned = findLearnedNextLink(msg.learnedTexts || null);
        if (learned) { sendResponse({ url: learned.url, learnedText: learned.text }); return false; }
        const found = findNextPageUrl(msg.picLinkActive === true);
        if (found) {
          if (found.picLink) sendResponse({ url: found.url, picLink: true });
          else sendResponse({ url: found.url });
          return false;
        }
        sendResponse({ url: null });
      } catch { sendResponse({ url: null }); }
      return false;
    }
    if (msg.type === 'ct/run-progress') {
      if (!msg.direct) return false; // broadcasts are for the popup; the pill takes targeted copies
      const st = msg.stage;
      noteKeepAliveProgress(msg.runId);
      // Track the latest run's outcome/activity for the bfcache
      // re-trigger and the stale-error rule below.
      if (msg.runId && msg.runId === latestRunId) {
        if (st === 'error' || st === 'done' || st === 'cancelled' || st === 'idle') {
          ctLastRunOutcome = st; ctLastRunOutcomeAt = Date.now(); // idle = quiet terminal (no-pictures / cache-only miss)
          ctLatestRunActive = false;
          // Hidden partial still pending and tab now visible:
          // finish the rest. Error/cancelled do not re-fire
          // (no retry loop); visibility return still can.
          if ((st === 'done' || st === 'idle') && ctPartialForceLoadPending && ctPartialRefire) {
            try { ctPartialRefire(); } catch {}
          }
        } else if (st && st !== 'idle') {
          ctLatestRunActive = true;
        }
      }
      // FIX3: terminal progress ends the run — release the tab-held keep-alive.
      if (st === 'error' || st === 'done' || st === 'cancelled' || st === 'idle') closeTabKeepAlive(msg.runId);
      // 2.2.12: ignore progress from a stale run — a stale run's
      // done/error/cancelled used to overwrite the pill (and fire the
      // ding) after a newer run started. The keep-alive close above still
      // runs so a stale run's port is not leaked.
      // 2.4.30 (B2): an error must surface when nothing newer is
      // running — a run that dies before its RUN_STARTED arrives
      // (model wait, host check, join) would otherwise fail with no
      // pill and no explanation at all. But a dead run's late error
      // must not overwrite a NEWER run's live progress pill (its
      // grant button would belong to a run that no longer exists):
      // suppress it only while the latest run is actively
      // reporting, and name it in the console instead.
      if (msg.runId && latestRunId && msg.runId !== latestRunId) {
        if (st !== 'error') return false;
        if (ctLatestRunActive) {
          try { console.warn('[ct] stale run error suppressed while a newer run is active: ' + (msg.error || st)); } catch {}
          return false;
        }
      }
      if (st === 'error') showPillError(msg.error || stageLabel('error'),
        msg.grantHost ? { host: msg.grantHost, label: msg.grantLabel,
          hosts: (Array.isArray(msg.grantHosts) && msg.grantHosts.length) ? msg.grantHosts : [msg.grantHost],
          srcUrl: msg.grantSrcUrl || '', uid: msg.grantUid || '',
          frameId: msg.grantFrameId != null ? msg.grantFrameId : null } : null);
      else if (st === 'done') { showPill('Comic Translate 4 Free — ' + esc(stageLabel('done')) + ' ✓' + (msg.cached ? ' (from cache)' : msg.backendLabel ? ' (' + esc(msg.backendLabel) + ')' : '')); maybeDing(); }
      else if (st === 'cancelled') showPill('Comic Translate 4 Free — ' + esc(stageLabel('cancelled')));
      else if (st === 'idle') { try { clearTimeout(pillTimer); if (pill) pill.style.display = 'none'; lastPillHtml = ''; lastPillSticky = false; } catch {} }
      else if (st && st !== 'idle') pillProgress(st, msg.progress);
      return false;
    }
    if (msg.type === 'ct/run-started') {
      // The service worker's current run for this tab. Renders/debug output
      // from any older run (a page the user already left) are ignored — they
      // must never touch this page's DOM.
      latestRunId = msg.runId;
      ctLastRunOutcome = null;
      ctLastRunOutcomeAt = 0;
      ctLatestRunActive = true;
      ctLatestRunAuto = msg.auto !== false;
      // Remember which page this run belongs to, as origin+path
      // (pageIdentity — query/hash changes are the same page, same
      // convention as the ctPage marker). Prefer the worker's pageUrl
      // (the page the run actually started on) over the location when
      // this message arrived. An SPA navigation inside the same run
      // reuses elements/uids for the next page; the render handler
      // compares against this and refuses to plaster the previous
      // page's translation onto it.
      latestRunPageUrl = (typeof msg.pageUrl === 'string' && msg.pageUrl)
        ? pageIdentity(msg.pageUrl)
        : pageIdentity(location.href);
      // Round12 A1/A2: capture the largest displayed element's
      // src first (a loading/failed preview findMainImage skips,
      // crowning the thumbnail as the token-viewer proof).
      // Round13 A2: the below-floor fallback must not crown a
      // sole filmstrip thumbnail as run-start main proof (the
      // preview main canvas/blob/not laid out, findMainImage
      // named the thumbnail, and render then "proved" it exact
      // + vacuously dominant). Capture a below-floor element
      // only when it is preview-scale and dominant at run start
      // (small manual preview); otherwise no capture, and the
      // render proof must stand on the render's own identity.
      try {
        const big0 = largestDisplayedImageEl();
        if (big0) latestRunMainSrc = elementIdentitySrc(big0) || '';
        else {
          const cand0 = largestVisibleImageEl();
          latestRunMainSrc = (cand0.el && belowFloorMainLike(cand0) &&
            cand0.area >= 2 * cand0.secondArea)
            ? (elementIdentitySrc(cand0.el) || '') : '';
        }
      } catch { latestRunMainSrc = ''; }
      openTabKeepAlive(msg.runId); // FIX3: tab-held keep-alive for this run.
      // Clear stale original-image markers from a previous run (SPA
      // navigation can leave them behind; a new run must not resolve
      // against the old page's stashed URLs). allImages() also descends
      // into shadow roots — querySelectorAll does not, so a stale marker
      // inside a shadow box survived the clear.
      // 2.1.60: only clear a marker when the picture is NOT showing a
      // data URL. A data-URL src means the picture is still showing a
      // translation from this page, and its marker is the true original.
      // Deleting it made a fresh re-run capture the translated render
      // instead of the original, so the cache key changed and the whole
      // page re-translated (James, Asura, cache NOT cleared). A stale
      // marker on an http-src picture is harmless — describeImage only
      // uses the marker when the src is a data URL — so SPA navigation
      // still clears correctly: the new page's pictures have http srcs.
      // (This replaces the 2.1.58 resume flag: the data-URL check keeps
      // the markers for resumed runs AND fresh re-runs alike.)
      try {
        allImages().forEach(im => {
          const cur = im.currentSrc || im.src || '';
          // 2.4.30 (E-E10): a marker is only valid for the page it was
          // stored on — clear it when the page URL differs, even when
          // the element still shows our stamped translation (SPA
          // navigation reused the element, so its original belongs to
          // the old page; the !stamped gate here defeated E-E10 and
          // the new picture inventoried as the old one, already done).
          if (clearStaleOriginalMarker(im)) return;
          const stamped = /^data:/i.test(cur) && im.dataset.ctRendered === dataStamp(cur);
          if (!stamped && !/^data:/i.test(cur)) {
            delete im.dataset.ctOriginal;
            delete im.dataset.ctPage;
            delete im.dataset.ctRendered;
          }
        });
      } catch { /* best-effort */ }
      if (window.top === window.self) sendResponse({ ok: true });
      return false;
    }
    if (msg.type === 'ct/debug-stage') {
      if (window.top !== window.self) return false;
      if (msg.runId !== latestRunId) { sendResponse({ ok: false, error: 'stale run' }); return false; }
      noteKeepAliveProgress(msg.runId);
      ensureOverlay();
      // New run: drop the previous run's stage payloads (each holds a data
      // URL image). Keeps memory bounded across runs.
      if (currentRunId !== msg.runId) {
        for (const k of Object.keys(stageTabs)) delete stageTabs[k];
        lastRunTimes = null;
        debugPanelSuppressed = false;
      }
      currentRunId = msg.runId;
      stageTabs[msg.stage] = msg.payload;
      if (msg.debug && !debugPanelSuppressed) {
        overlay.style.display = 'flex';
        debugPanel.style.display = 'flex';
        // Panel/pill toggle: the panel just showed, so hide the pill.
        if (pill) pill.style.display = 'none';
      }
      renderDebugTab(msg.stage);
      sendResponse({ ok: true });
      return false;
    }
    if (msg.type === 'ct/frame-has-picture') {
      // Identity probe (round6 A1): only a proven holding frame
      // answers, so the worker knows a broadcast render will land.
      const wantPicId = (() => {
        if (msg.picId) return String(msg.picId);
        const fromSrc = imageIdentity(msg.srcUrl || '');
        return fromSrc.startsWith('google-file:') ? fromSrc.slice('google-file:'.length) : '';
      })();
      const viewerPicId = (() => {
        if (!isViewerFrame) return '';
        const vm = /\/(?:d|drive-usercontent)\/([A-Za-z0-9_-]{10,})/.exec(decodeURIComponent(location.href)) || /[?&]id=([A-Za-z0-9_-]{10,})/.exec(location.href);
        return vm ? vm[1] : '';
      })();
      if (msg.viewerOnly) {
        // Round8 A1 viewer-holder probe: ONLY the viewer frame
        // showing this picture answers — a top-frame thumbnail
        // holder must not green-light a viewerOnly broadcast that
        // then hangs silent after a flip. A token viewer (no file
        // id in its URL) answers only on picture identity the
        // render itself could paint by (src/uid, or the run's
        // main picture), mirroring the render paint proof.
        const viewerVisible = window.innerWidth > 0 && window.innerHeight > 0 &&
          document.visibilityState === 'visible';
        if (isViewerFrame && viewerVisible &&
            ((wantPicId && viewerPicId === wantPicId) ||
             (!viewerPicId && (frameHasPicture(msg.srcUrl, msg.uid, true) ||
               (!!latestRunMainSrc && frameHasPicture(latestRunMainSrc, null, true)))) ||
             (!wantPicId && frameHasPicture(msg.srcUrl, msg.uid, true)))) {
          sendResponse({ ok: true });
        }
      } else if (frameHasPicture(msg.srcUrl, msg.uid, true) ||
          (isViewerFrame && wantPicId && viewerPicId === wantPicId)) {
        sendResponse({ ok: true });
      }
      return false;
    }
    if (msg.type === 'ct/render') {
      // Identity-only broadcast (round6 A1): a non-top frame paints
      // only for a picture it provably holds; unproven frames stay
      // silent. Top frame likewise answers only on proof, so a
      // grid miss cannot beat the holding frame.
      const isDriveViewerFrame = isViewerFrame;
      // Drive identity is recomputed at paint time, never cached from
      // entry: the compose awaits are long enough for the user to flip
      // the viewer to another picture, and the entry-time proof then
      // painted this translation over that picture (round5 A1).
      let driveWantId = '';
      const driveFrameIdNow = () => {
        try {
          const vm = /\/(?:d|drive-usercontent)\/([A-Za-z0-9_-]{10,})/.exec(decodeURIComponent(location.href)) || /[?&]id=([A-Za-z0-9_-]{10,})/.exec(location.href);
          return vm ? vm[1] : '';
        } catch { return ''; }
      };
      if (isDriveViewerFrame) {
        const want = /#pic=([^&]+)/.exec(String(msg.pageUrl || ''));
        try { const wm = want && /\/(?:d|drive-usercontent)\/([A-Za-z0-9_-]{10,})/.exec(decodeURIComponent(want[1])); driveWantId = wm ? wm[1] : ''; } catch {}
        if (!driveWantId && msg.srcUrl) { const sm = /\/(?:d|drive-usercontent)\/([A-Za-z0-9_-]{10,})/.exec(String(msg.srcUrl)); driveWantId = sm ? sm[1] : ''; }
      }
      const driveViewerProvenNow = () => !!(isDriveViewerFrame && driveWantId && driveFrameIdNow() === driveWantId);
      // Reply proof (round7 A): a proven holding frame, the Drive
      // viewer showing this file (or, with no file id to check, the
      // open viewer), the targeted frame, and the top frame ALWAYS
      // reply — hit, miss, stale, or error. Their silence hung the
      // worker for the full 30s render timeout. An unproven frame
      // (different-picture retained viewer, identity miss) stays
      // silent so its fast refusal cannot beat the holding frame.
      const holdingProven = (window.top !== window.self || !!msg.identityOnly) &&
        (frameHasPicture(msg.srcUrl, msg.uid, true) || driveViewerProvenNow());
      const identityProven = !!msg.identityOnly && holdingProven;
      const viewerProven = isDriveViewerFrame && (driveWantId
        ? driveViewerProvenNow()
        : (window.innerWidth > 0 && window.innerHeight > 0 && document.visibilityState === 'visible'));
      const canRefuse = window.top === window.self
        ? (!msg.identityOnly || holdingProven)
        : (!!msg.targetedFrame || holdingProven || viewerProven);
      if (msg.identityOnly && !msg.targetedFrame && !identityProven) return false;
      if (!frameAllowed && !identityProven) return false;
      if (msg.runId !== latestRunId) { if (canRefuse) sendResponse({ ok: false, error: 'stale run' }); return false; } // broadcast stale reply: worker non-terminal, top frame still tried (round6 A2)
      if (isDriveViewerFrame) {
        const vmId = driveFrameIdNow();
        if ((driveWantId && vmId && driveWantId !== vmId) || window.innerWidth <= 0 || window.innerHeight <= 0 || document.visibilityState !== 'visible') {
          // frameClosed is proof for the worker's top-frame
          // fallback: zero layout size = closed retained viewer.
          // A different picture / hidden tab is NOT closed. Only a
          // proven/targeted viewer replies (round7 A, above); on a
          // viewerOnly broadcast a different-picture viewer stays
          // silent even if it holds a thumbnail copy, so its fast
          // refusal cannot beat the proven viewer's paint.
          const frameClosed = window.innerWidth <= 0 || window.innerHeight <= 0;
          if (canRefuse && (!msg.viewerOnly || viewerProven || msg.targetedFrame)) sendResponse({ ok: false, error: 'stale Drive viewer frame', ...(frameClosed ? { frameClosed: true } : {}) }); // broadcast: worker non-terminal (round6 A2)
          return false;
        }
      }
      noteKeepAliveProgress(msg.runId);
      // Same run, different page: the user SPA-navigated while this run
      // was in flight and the reader reused the <img>/uid for the next
      // page. runId alone cannot tell — compare the page the run
      // started on (msg.pageUrl when the worker sends it, else the
      // run-started record) with the page now. Mismatch: log + skip,
      // never paint the previous page's translation onto this one.
      const runPageUrl = (typeof msg.pageUrl === 'string' && msg.pageUrl)
        ? pageIdentity(msg.pageUrl) : latestRunPageUrl;
      // Origin+path compare: a query-only change (tracking params,
      // reader state) during the run is the same page and must not
      // refuse the render (re-audit 2026-12-14 M6).
      const queueModelRender = () => !!(msg.srcUrl && allImages().some(im => { try { return im.isConnected && !copyHidden(im) && identityMatch(elementIdentitySrc(im), msg.srcUrl); } catch { return false; } }));
      const renderPageChanged = () => !queueModelRender() && !!(runPageUrl && pageIdentity(location.href) !== runPageUrl);
      if (renderPageChanged()) {
        const diag = 'Render skipped: page changed since the run started (' + runPageUrl +
          ' -> ' + location.href.split('#')[0] + '), translation not painted onto the new page.';
        try { console.warn('[ct] ' + diag); } catch {}
        if (canRefuse) sendResponse({ ok: false, error: 'page changed since run started', diag });
        return false;
      }
      (async () => {
        try {
          if (currentRunId !== msg.runId) debugPanelSuppressed = false;
          currentRunId = msg.runId;
          const { imageDataUrl, width, height, blocks, timings, debug, mode } = msg;
          // Compose the final translated page on a scratch canvas.
          // Canvas guard: downscale if over browser limits; draw blocks in
          // original coordinates via ctx.scale so text layout is unchanged.
          const renderT0 = performance.now();
          const rs = renderScale(width, height);
          const work = document.createElement('canvas');
          work.width = Math.max(1, Math.round(width * rs));
          work.height = Math.max(1, Math.round(height * rs));
          const wctx = work.getContext('2d');
          if (!wctx) throw new Error('canvas 2d context unavailable (context lost or canvas limit reached)');
          // The inpainted page arrives as a WebP data URL (raw pixel buffers do
          // not survive extension messaging from the service worker).
          const baseImg = new Image();
          await new Promise((res, rej) => {
            baseImg.onload = res;
            baseImg.onerror = () => rej(new Error('could not decode the translated page image'));
            baseImg.src = imageDataUrl;
          });
          wctx.drawImage(baseImg, 0, 0, work.width, work.height);
          if (rs < 1) wctx.scale(rs, rs);
          // Storage failure must not kill an otherwise complete render:
          // settings are only needed for the sourceLang fallback (usually
          // already on blocks[0]).
          let settings = {};
          try { settings = await chrome.storage.local.get('settings').then(r => r.settings || {}); } catch { settings = {}; }
          // Font size bounds are fixed now (the Maximum/Minimum settings
          // were removed in 1.2.6): 120px cap, 10px floor. Sizing starts
          // from the estimated original size (see drawBlock), so the
          // bounds rarely bind.
          const maxSize = 120, minSize = 10;
          const srcLang = (blocks[0] && blocks[0].source_lang) || settings.sourceLang || 'ja';
          const renderInfo = [];
          for (const b of blocks) {
            // One malformed block must not kill the whole render: skip it
            // (and log it) and draw the rest.
            let info = null;
            try { info = drawBlock(wctx, b, srcLang, maxSize, minSize, settings.verticalText); }
            catch (e) { try { console.warn('[ct] skipping malformed block', e); } catch {} continue; }
            if (info) {
              // render_xyxy is debug info in original coordinates; scale to
              // match the downscaled output when the guard kicked in.
              b.render_xyxy = rs < 1 ? info.render_xyxy.map(v => Math.round(v * rs)) : info.render_xyxy;
              b.render_font_size = info.render_font_size;
              renderInfo.push({ text: b.text, size: info.render_font_size, auto: info.auto_font_size, vertical: info.vertical });
            }
          }
          let replaced = false;
          let renderMissDiag = null;
          if (mode === 'replace') {
            // In-place: swap the page's original <img> for the translated one.
            // No overlay mask — the translation lives in the page itself.
            // The multi-pic path names the exact <img> (msg.uid, with
            // msg.srcUrl as a fallback if the site swapped the element);
            // the manual-send path names it by src (msg.srcUrl); the auto
            // path replaces the detected main image.
            // Async blob encode (not toDataURL): toDataURL is fully synchronous
            // and freezes the page for 1-3s on multi-MP images.
            // Note: HTMLCanvasElement has toBlob (callback), not convertToBlob
            // (that's OffscreenCanvas only).
            const blob = await new Promise((resolve, reject) =>
              work.toBlob(b => b ? resolve(b) : reject(new Error('toBlob failed')), 'image/webp', 0.95));
            const dataUrl = await new Promise((resolve, reject) => {
              const reader = new FileReader();
              reader.onload = () => resolve(reader.result);
              reader.onerror = () => reject(reader.error || new Error('read failed'));
              reader.readAsDataURL(blob);
            });
            // Try the uid first (exact picture), then the src — the uid is a
            // DOM attribute lost if the site swaps the <img> between inventory
            // and render, but the src survives the swap. Only the no-uid /
            // no-src auto path replaces the detected main image, so a
            // multi-pic run never replaces the wrong picture.
            // Fresh scan before each replace attempt: the awaits above
            // (decode, storage, toBlob, FileReader) are long enough for
            // the site to swap the <img>, and the entry-time cache would
            // then miss an element that is right there in the DOM.
            invalidateImageCache();
            lastIdentityCopies = [];
            replaced = false;
            lastRenderIdentityDiag = '';
            let replacedEl = null;
            let driveMainMiss = false;
            let driveMainRequired = false;
            // Re-check the page right before painting: the compose
            // awaits above are long enough for an SPA navigation, and
            // the entry check cannot see it. On mismatch replacedEl
            // stays null and the miss path below reports it.
            // Drive flip during compose: the viewer now shows a
            // different file than this render wants — painting
            // anywhere in this frame paints the wrong picture.
            const driveFlippedMidRender = !!(isDriveViewerFrame && driveWantId &&
              driveFrameIdNow() && driveFrameIdNow() !== driveWantId);
            const pageChangedMidRender = renderPageChanged() || msg.runId !== latestRunId || driveFlippedMidRender;
            if (pageChangedMidRender) {
              try { console.warn('[ct] Render skipped: page changed during compose (' + runPageUrl + ' -> ' + location.href.split('#')[0] + ').'); } catch {}
            } else {
              // Drive viewer iframe: preview img src is a redirected
              // rd-d token URL, identity never matches menu file id.
              // This frame exists to show one picture; replace its
              // main picture (James, 2026-12-28).
              // Round9 A: a viewer render (viewerOnly/targeted) must
              // paint AND confirm that main picture. The src/uid
              // replace can land on the filmstrip thumbnail (its
              // identity matches the file id; the token preview
              // does not) — thumbnail painted, preview unchanged,
              // run done. Round10 A1: the proven main element is
              // the LARGEST displayed element including incomplete
              // ones (largestDisplayedImageEl) — findMainImage
              // skipped the still-loading preview and crowned the
              // thumbnail. A larger loading main waits (bounded)
              // for its identity to settle, then paints or misses;
              // it never confirms on the thumbnail. Proof: viewer
              // file id, main identity = srcUrl/uid, or the main
              // picture captured at run start (token viewer; a flip
              // since then changes it and proof fails). Proof is
              // settled BEFORE any paint, so a miss paints nothing.
              const probeViewerMain = () => {
                let mainElNow = largestDisplayedImageEl();
                // Round12 A2: no main-sized element — the largest
                // visible element may still be a small preview
                // (manual bypasses the user minimum; the floor
                // vetoed its paint). Below the floor, file-id /
                // identityMatch proof is NOT enough (the filmstrip
                // thumbnail satisfies it too): require exact
                // identity (the uid element itself, or the exact
                // src named at run start / by the render) AND
                // dominance over the runner-up (preview >> thumbs;
                // a thumbnail among thumbnails is not dominant, so
                // thumbnail-alone still misses, round11 A3).
                let belowFloor = false, dominant = true;
                if (!mainElNow) {
                  const cand = largestVisibleImageEl();
                  if (cand.el) {
                    mainElNow = cand.el; belowFloor = true;
                    // Round13 A2: dominance over a zero/tiny
                    // runner-up proves nothing for a sole
                    // thumbnail — preview scale is required too
                    // (belowFloorMainLike), so a sole thumbnail
                    // misses while a small manual main proves.
                    dominant = cand.area >= 2 * cand.secondArea &&
                      belowFloorMainLike(cand);
                  }
                }
                if (!mainElNow) return { mainElNow: null, mainSrcNow: '', mainProven: false };
                const mainSrcNow = (mainElNow.dataset.ctOriginal &&
                    wasTranslatedEl(mainElNow, realSrc(mainElNow), mainElNow.dataset.ctOriginal))
                  ? mainElNow.dataset.ctOriginal : elementIdentitySrc(mainElNow);
                // Round13 A2: below the floor, a uid whose
                // identity matches only by Drive file id is NOT
                // exact — the filmstrip thumbnail satisfies it
                // (same file id as the by-id synthetic render).
                // Uid proof below the floor needs the exact src
                // the render named (the inventoried small main).
                // Round14 A3: latestRunMainSrc exactness proves
                // the MAIN did not change, not that this render
                // IS the main — a substituted wrong picture's
                // translation painted onto the unchanged main.
                // The latest/viewer-file proof must also bind
                // msg.srcUrl to that main: identity match with
                // the latest/main src, or srcUrl naming the
                // very file id the viewer frame proves (the
                // by-id synthetic render of a token main).
                const srcFileId = (() => {
                  const m = /\/(?:d|drive-usercontent)\/([A-Za-z0-9_-]{10,})/.exec(String(msg.srcUrl || ''));
                  return m ? m[1] : '';
                })();
                const srcBoundToMain = !msg.srcUrl ||
                  identityMatch(msg.srcUrl, mainSrcNow) ||
                  !!(latestRunMainSrc &&
                    (sameSrcUrl(mainSrcNow, latestRunMainSrc) ||
                      identityMatch(mainSrcNow, latestRunMainSrc)) &&
                    identityMatch(msg.srcUrl, latestRunMainSrc)) ||
                  !!(srcFileId && driveWantId && srcFileId === driveWantId &&
                    driveViewerProvenNow());
                const exactProven = !!(
                  (msg.uid && mainElNow.dataset.ctUid === msg.uid &&
                    (belowFloor ? (msg.srcUrl && mainSrcNow === msg.srcUrl)
                      : uidIdentityMatches(mainElNow, msg.srcUrl))) ||
                  (msg.srcUrl && mainSrcNow === msg.srcUrl) ||
                  (latestRunMainSrc && mainSrcNow === latestRunMainSrc &&
                    srcBoundToMain));
                const mainProven = belowFloor
                  ? (exactProven && dominant)
                  : !!((driveViewerProvenNow() && srcBoundToMain) ||
                    (msg.uid && mainElNow.dataset.ctUid === msg.uid && uidIdentityMatches(mainElNow, msg.srcUrl)) ||
                    (latestRunMainSrc && srcBoundToMain &&
                      (sameSrcUrl(mainSrcNow, latestRunMainSrc) || identityMatch(mainSrcNow, latestRunMainSrc))) ||
                    (msg.srcUrl && identityMatch(mainSrcNow, msg.srcUrl)));
                return { mainElNow, mainSrcNow, mainProven };
              };
              driveMainRequired = isDriveViewerFrame &&
                (!!msg.viewerOnly || !!msg.targetedFrame);
              let viewerMain = null;
              if (driveMainRequired) {
                // Wait only while the largest element is still
                // loading AND unproven: a proven largest element
                // paints now (the data URL needs no original
                // load), a complete unproven one misses now.
                // 10s bound: inside the worker's 30s render
                // timeout, long enough for a preview fetch that
                // already had the whole pipeline to load.
                const waitT0 = Date.now();
                for (;;) {
                  invalidateImageCache();
                  viewerMain = probeViewerMain();
                  if (!viewerMain.mainElNow || viewerMain.mainProven || viewerMain.mainElNow.complete) break;
                  if (Date.now() - waitT0 >= 10000) break;
                  await new Promise(r => setTimeout(r, 200));
                  if (renderPageChanged() || msg.runId !== latestRunId ||
                      (driveWantId && driveFrameIdNow() && driveFrameIdNow() !== driveWantId)) {
                    viewerMain = { mainElNow: null, mainSrcNow: '', mainProven: false };
                    break;
                  }
                }
                if (!viewerMain.mainProven) driveMainMiss = true;
              }
              if (!driveMainMiss) {
                if (msg.uid) replacedEl = replaceImageByUid(msg.uid, dataUrl, msg.srcUrl);
                if (!replacedEl && msg.srcUrl) replacedEl = replaceImageBySrc(msg.srcUrl, dataUrl);
                if (!replacedEl && !msg.uid && !msg.srcUrl && !driveMainRequired) replacedEl = replaceMainImage(dataUrl);
                if (driveMainRequired || (!replacedEl && window.top !== window.self &&
                    /(^|\.)drive\.google\.com$/i.test(location.hostname) &&
                    /^\/viewer\//.test(location.pathname))) {
                  if (!viewerMain) { invalidateImageCache(); viewerMain = probeViewerMain(); }
                  const { mainElNow, mainSrcNow, mainProven } = viewerMain;
                  if (mainProven && mainElNow && mainElNow.isConnected) {
                    if ((mainElNow.currentSrc || mainElNow.src || '') !== dataUrl) {
                      storeOriginal(mainElNow, msg.srcUrl || mainSrcNow);
                      stickReplacedImage(mainElNow, dataUrl);
                    }
                    replacedEl = mainElNow;
                  } else if (driveMainRequired) {
                    driveMainMiss = true;
                  }
                }
              }
            }
            replaced = !!replacedEl && !driveMainMiss;
            // 2.4.10: verify the visible main picture actually shows the
            // translation. On a page change the put-back above can succeed
            // on an element that is not the picture on screen, so the run
            // reports "Run done" while the visible picture is unchanged
            // (page 13: full Google translate, "Run done", still Japanese
            // on screen; a refresh fixes it). Only when this render is for
            // the main picture (auto path: no uid/srcUrl, or the uid names
            // the main picture); a multi-pic render for another picture
            // must not touch it.
            // Skipped entirely when the page changed mid-render: the
            // uid match below would otherwise paint the old page's
            // translation onto the reused element. Also skipped for
            // a viewer render (round10 A1): the proven largest main
            // element above is the confirm target — this step's
            // findMainImage can crown the filmstrip thumbnail while
            // the preview loads, paint it, and resurrect a main
            // miss as a thumbnail confirm.
            if (mode === 'replace' && !pageChangedMidRender && !driveMainRequired && !driveMainMiss) {
              try {
                // Fresh scan before the verify step, same reason as above.
                invalidateImageCache();
                findMainImage();
                const mainEl = mainImgEl && mainImgEl.isConnected ? mainImgEl : null;
                if (mainEl) {
                  const mainUid = mainEl.dataset.ctUid || '';
                  const forMain = (!msg.uid && !msg.srcUrl) || (msg.uid && mainUid && msg.uid === mainUid);
                  const mainCur = mainEl.currentSrc || mainEl.src || '';
                  // 2.4.35 (Tier 1-13): forMain alone does not prove mainEl
                  // is this render's picture. In the auto path forMain is
                  // true for whatever is largest now — if the put-back
                  // failed (target left the page) or replaced a stale
                  // element that is no longer the main picture, the
                  // assignment below plastered the translation onto a
                  // different picture. Only touch mainEl when it IS the
                  // render's element: the same node the put-back replaced
                  // (covers the swap-back / currentSrc-lag case 2.4.10 was
                  // written for), the same picture by real URL (the site
                  // re-created the img for the same picture — the 2.4.10
                  // page-13 case), or the uid the render named. The render
                  // origin prefers msg.srcUrl (the url the worker ran on)
                  // over the marker, which can be stale on a reused
                  // element. A put-back failure in the auto path leaves no
                  // render element to match, so a newly-largest picture is
                  // left alone and the run reports the miss instead.
                  const renderOrig = msg.srcUrl ||
                    (replacedEl && (validOriginal(replacedEl) || realSrc(replacedEl))) || '';
                  const isRenderEl = mainEl === replacedEl ||
                    (!!renderOrig && realSrc(mainEl) === renderOrig) ||
                    (!!msg.uid && !!mainUid && msg.uid === mainUid && uidIdentityMatches(mainEl, msg.srcUrl));
                  if (forMain && isRenderEl && !/^data:/i.test(mainCur)) {
                    // 2.4.30 (E-E10): prefer the render message's srcUrl,
                    // else the real src — never the live src, which can
                    // still be a placeholder.
                    storeOriginal(mainEl, msg.srcUrl || realSrc(mainEl));
                    // Stick, don't bare-assign: the put-back path uses
                    // stickReplacedImage so the lazy attributes and the
                    // picture sources point at the translation too.
                    stickReplacedImage(mainEl, dataUrl);
                    replaced = true;
                    replacedEl = mainEl;
                  }
                }
              } catch {}
            }
            // 2.4.30 (render confirm, Fix 6 + E-E9): the assignment above
            // is not proof the picture shows the translation. Confirm the
            // TARGETED element (uid / srcUrl / main), not just the main
            // picture — the old verify only fixed the main picture, so a
            // non-main render reported replaced:true on assignment alone.
            // If the element no longer shows the translation, the run
            // reports the miss instead of "Run done".
            if (replaced && replacedEl) {
              replaced = await confirmReplaced(replacedEl, dataUrl, msg.srcUrl);
              // Hidden copy painted while a visible copy of the same
              // picture still shows the original is NOT done (screen
              // unchanged, run said done). Identity copies above paint
              // every identityMatch copy, so a visible identity copy
              // left unpainted here is one identity could not prove
              // (ambiguous query) — report the miss, never done.
              if (replaced && msg.srcUrl && copyHidden(replacedEl)) {
                const wantId = imageIdentity(msg.srcUrl);
                const visibleCopy = wantId && allImages().find(c => c !== replacedEl && c.isConnected &&
                  !copyHidden(c) && imageIdentity(elementIdentitySrc(c)) === wantId &&
                  (c.currentSrc || c.src || '') !== dataUrl);
                if (visibleCopy) { replaced = false; renderMissDiag += ' Visible copy of the picture did not confirm.'; }
              }
              if (replaced && typeof lastIdentityCopies !== 'undefined' && lastIdentityCopies.length) {
                const copies = lastIdentityCopies.filter(c => c !== replacedEl && c.isConnected && !copyHidden(c));
                if (copies.length) {
                  copies.sort((a,b) => { const ra=a.getBoundingClientRect(), rb=b.getBoundingClientRect(); return (rb.width*rb.height)-(ra.width*ra.height); });
                  // A secondary copy must not veto a confirmed main
                  // render: the translation IS on screen, and failing
                  // the run here reported an error + redid finished
                  // work over a duplicate element. Repair the copy
                  // once (site may have swapped it back), re-confirm,
                  // and let any remaining failure ride as diag only.
                  if (!(await confirmReplaced(copies[0], dataUrl, msg.srcUrl))) {
                    try { stickReplacedImage(copies[0], dataUrl); } catch {}
                    if (!(await confirmReplaced(copies[0], dataUrl, msg.srcUrl))) {
                      renderMissDiag += ' Identity copy did not confirm (main render confirmed).';
                    }
                  }
                }
              }
            }
            if (replaced) {
              if (overlay) overlay.style.display = 'none';
              // Landed via the src fallback after a uid identity miss:
              // success, but the diag still rides the reply so the
              // recycled element is named in the worker log.
              if (lastRenderIdentityDiag) renderMissDiag = lastRenderIdentityDiag;
            } else {
              showPillError(pillMsg('pill_err_page_changed'));
              renderMissDiag = buildRenderMissDiag(msg);
              if (lastRenderIdentityDiag) renderMissDiag += ' ' + lastRenderIdentityDiag;
              if (pageChangedMidRender) {
                renderMissDiag += ' Page changed during render (' + runPageUrl + ' -> ' +
                  location.href.split('#')[0] + '); translation deliberately not painted.';
              }
              if (driveMainMiss) {
                renderMissDiag += ' Drive viewer main picture was not proven/painted (thumbnail paint alone is not done).';
              }
            }
          } else {
            showPillError(pillMsg('pill_err_render_mode'));
          }
          const allTimings = { ...(timings || {}) };
          allTimings.render = Math.round(performance.now() - renderT0);
          // Stage times only — tier, ocrEngine and blockCount are NOT times
          // (tier/ocrEngine are strings, blockCount is a count of blocks),
          // so they stay out of the time breakdown and out of the sums:
          // adding a string to a number concatenates, which turned seqMs
          // into garbage and hid the "parallelism saved" line.
          const TIME_KEYS = new Set(['capture', 'detect', 'blocks', 'ocr', 'translate', 'mask', 'inpaint', 'render']);
          // 2.4.5 fix 2: the SW's total ends when it sends the render, so
          // it leaves render out while the breakdown includes it. Add the
          // content-side render time so the total and the breakdown agree.
          // (A cache hit has no SW total, so it still falls back to the sum
          // of the stage times, which already includes render.)
          const totalMs = allTimings.total != null
            ? allTimings.total + (allTimings.render || 0)
            : Object.entries(allTimings).filter(([k]) => TIME_KEYS.has(k)).reduce((a, [, v]) => a + (v || 0), 0);
          const seqMs = Object.entries(allTimings).filter(([k]) => TIME_KEYS.has(k)).reduce((a, [, v]) => a + (v || 0), 0);
          // 2.4.5 fix 5: "parallelism saved" was seqMs - totalMs, which is
          // the real overlap MINUS the uncounted gaps between stages, so it
          // understated the parallelism. The only parallel stages are
          // translate (worker) vs mask+inpaint (main thread), which start
          // together — the true overlap is the shorter of the two branches.
          const parallelMs = Math.min(
            allTimings.translate || 0,
            (allTimings.mask || 0) + (allTimings.inpaint || 0));
          stageTabs['render'] = {
            title: 'Render',
            ms: allTimings.render,
            rows: renderInfo.map(r => ({ text: r.text, translation: `${r.size}px (auto ${r.auto}px)${r.vertical ? ' vertical' : ''}` })),
          };
          // Total + per-stage times live in the diaglog tab now, not here.
          lastRunTimes = {
            totalMs,
            seqMs,
            parallelMs,
            breakdown: Object.entries(allTimings).filter(([k]) => TIME_KEYS.has(k)).map(([k, v]) => `${k} ${v}ms`).join(' · '),
          };
          if (debug && !debugPanelSuppressed) {
            ensureOverlay();
            overlay.style.display = 'flex';
            debugPanel.style.display = 'flex';
            // Panel/pill toggle: the panel just showed, so hide the pill.
            if (pill) pill.style.display = 'none';
            renderDebugTab('render');
          }
          if (replaced || canRefuse) sendResponse({ ok: true, replaced, renderMs: allTimings.render, ...(renderMissDiag ? { diag: renderMissDiag } : {}) });
          // The keep-alive stays open: a multi-pic run renders once per
          // picture, and closing here killed the tab-held port after the
          // first render, leaving the rest of the run on the worker-side
          // keep-alive alone. The ct/run-progress handler closes it on the
          // terminal stage (done/error/cancelled) instead.
        } catch (e) {
          if (canRefuse) sendResponse({ ok: false, error: String((e && e.message) || e) });
        }
      })();
      return true;
    }
    return false;
  });
  // Setup completed: only now flag the page loaded (see the guard
  // at the top — a throw above leaves re-injection possible).
  window.__ctContentLoaded = true;
  window.__ctContentLoading = false;
})();
