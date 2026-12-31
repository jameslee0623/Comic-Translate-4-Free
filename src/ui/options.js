// Settings page: read/write settings + model management + connection checks.
import { BUILD } from '../shared/version.js';
import { storeUrlForFirefox } from '../shared/contracts.js';
import { DEFAULT_SETTINGS, NATIVE_LANGS as LANGS, TARGET_LANGS, getSettings, updateSettings, normalizeSettings, browserTargetLang } from '../shared/settings.js';
import { parseManualHostInput, siteGrantOrigins, recordGrantOwners, revokeRemovedOrigins, writePendingSiteGrant, clearPendingSiteGrant, stopPendingSiteGrantHeartbeat, reconcilePendingSiteGrant, readPendingSiteGrants, removeSiteGrant, siteRemovedAfterIntent, revokeGrantedAfterRemove, normalizePendingMarkers, PENDING_SITE_GRANT_KEY, awaitPendingSiteGrantWrite, writeAllowAllIntent, awaitAllowAllIntentWrite, allowAllOffWins } from '../shared/site-access.js';
import { PRO_FREE_DAILY_LIMIT, DODO_CHECKOUT_URL, DODO_PORTAL_URL, getProUsageCount, proIsActive, proCheckDue, canAutoOrPre, activateProLicense, validateProLicense, deactivateProLicense } from '../shared/pro.js';
import { readBenchLog, clearBenchLog, formatBenchTable } from '../shared/bench.js';
const $ = id => document.getElementById(id);
// Reduced-motion: JS smooth scrolls jump instead (CSS covers the rest).
const scrollBehavior = () => matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth';
// Defaults live in shared/settings.js — single source of truth.
const DEFAULTS = DEFAULT_SETTINGS;

function fillLangs(sel, list, val) {
  // Don't rebuild a dropdown the user is interacting with right now — the
  // innerHTML reset would collapse their open list mid-selection.
  if (document.activeElement === sel) return;
  sel.innerHTML = list.map(([c, n]) => `<option value="${escapeHtml(c)}">${escapeHtml(ctLangName(c, n))}</option>`).join('');
  sel.value = list.some(([c]) => c === val) ? val : list[0][0];
}

let allowedSites = [];
// Round13 B3/B4, round14 B3: pending-grant markers (a
// list of intents) for this page. optionsOpenedAt ages the
// startup reconcile like the popup (only markers from
// before this page opened settle here, and only after
// their prompt-alive lease); pendingGrantMarkers is cached
// so the Add click can decide synchronously (typed add
// supersedes a popup-allow marker) without burning the
// permission-request user gesture.
const optionsOpenedAt = Date.now();
let pendingGrantMarkers = [];
try {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes[PENDING_SITE_GRANT_KEY]) return;
    pendingGrantMarkers = normalizePendingMarkers(
      changes[PENDING_SITE_GRANT_KEY].newValue);
  });
} catch {}

// Full settings as last loaded — collect() spreads this first so auto-managed
// fields with no UI (e.g. lmStudioModelId) survive every save.
let lastSettings = {};
// verticalText is tri-state in storage (null = language default). The
// switch shows the resolved default, but collect() must not persist
// that resolved value unless the user actually flips the switch —
// otherwise any unrelated save would lock in today's language default
// and switching target language later would stop following it.
let verticalTextTouched = false;
let verticalTextTouchedValue = null; // user's flip, kept while a non-CJK target forces the display off
const verticalTextDefault = targetLang => targetLang !== 'ko';
// Only CJK targets can render vertical; gray the switch out otherwise.
const CJK_TARGET_LANGS = new Set(['ja', 'ko', 'zh-CN', 'zh-TW', 'yue']);
function refreshVerticalTextEnabled() {
  const cjk = CJK_TARGET_LANGS.has($('targetLang').value);
  $('verticalText').disabled = !cjk;
  $('verticalTextRow').style.opacity = cjk ? '' : '0.45';
  $('verticalTextHint').style.opacity = cjk ? '' : '0.45';
  if (!cjk) {
    // Non-CJK text never renders vertical, so the switch shows off.
    // Display only — collect() keeps the stored value while disabled.
    $('verticalText').checked = false;
  } else if (verticalTextTouched) {
    setChecked('verticalText', verticalTextTouchedValue);
  } else {
    setChecked('verticalText', typeof lastSettings.verticalText === 'boolean'
      ? lastSettings.verticalText : verticalTextDefault($('targetLang').value));
  }
}

// --- auto-save: every change persists within ~0.4s, no Save button ---
let saveTimer = null;
function showSaveError(e) {
  // A settings write failed: say so in the page error line instead of
  // flashing "Saved ✓" or failing silently (2.4.35 Tier 1). The #error
  // line is cleared again by the next successful save (flashSaved).
  const msg = 'Could not save settings: ' + String((e && e.message) || e).slice(0, 120);
  try { console.error('[ct] options save failed:', e); } catch {}
  const el = $('error');
  if (el) el.textContent = msg;
}
function flashSaved() {
  const el = $('saved');
  el.style.opacity = 1;
  const errEl = $('error');
  if (errEl) errEl.textContent = '';
  clearTimeout(flashSaved.t);
  flashSaved.t = setTimeout(() => { el.style.opacity = 0; }, 1200);
}
function onSaveFailed(e) {
  showSaveError(e);
  // Controls must not keep showing values storage does not hold
  // (audit L7): re-apply the last saved state. A text/password/
  // number field being typed in is exempt — its text stays, the
  // error line explains, and the next keystroke retries the save.
  const ae = document.activeElement;
  const typing = ae && (ae.type === 'text' || ae.type === 'password' || ae.type === 'number');
  // A focused dropdown is exempt from applyToForm's setVal/fillLangs
  // (mid-interaction protection), so it kept showing the unsaved
  // pick after a failed save (reaudit LOW). The save already failed;
  // blur it so the revert lands.
  if (ae && ae.tagName === 'SELECT') ae.blur();
  if (!typing && formLoaded) applyToForm(lastSettings);
}
// Saves are serialized (reaudit UI-3): a debounced autoSave in
// flight and a saveNow used to compute patches concurrently, so the
// older snapshot could enqueue after the newer one and win, and
// lastSettings could land out of order. Every save now runs through
// this chain in call order; the snapshot and its base are captured
// at call time, lastSettings updates inside the chain.
let saveChain = Promise.resolve();
function queueSave(s, base) {
  const run = saveChain.then(async () => {
    await persistSettings(s, base);
    lastSettings = s;
    flashSaved();
    return true;
  });
  saveChain = run.catch(() => {});
  return run;
}
function autoSave() {
  if (!formLoaded) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const s = collect();
    if (!s) return; // invalid numerics — field is red, don't save or flash
    queueSave(s, lastSettings).catch(onSaveFailed);
  }, 400);
}
// Resolves true when the write landed, false when it failed (the
// failure is already surfaced via onSaveFailed). Callers that act on
// the saved state — site removal revoking host permission (reaudit
// UI-2) — must check the result; fire-and-forget callers may ignore
// it. Never rejects: an unhandled rejection in an event handler
// would show nothing.
function saveNow() {
  if (!formLoaded) return Promise.resolve(false);
  clearTimeout(saveTimer);
  const s = collect();
  if (!s) return Promise.resolve(false); // invalid — don't save or flash
  return queueSave(s, lastSettings).catch(e => { onSaveFailed(e); return false; });
}

// Flush any pending debounced save if the page is closed before the timer fires.
// Guard: don't save until the form has been populated from storage, otherwise
// closing the page early would overwrite settings with empty defaults.
let formLoaded = false;
function flushPendingSave() {
  if (!formLoaded) return;
  clearTimeout(saveTimer);
  const s = collect();
  if (!s) return;
  const patch = {};
  for (const k of OPTIONS_OWNED_KEYS) {
    if (k in s && !sameSettingValue(s[k], lastSettings[k])) patch[k] = s[k];
  }
  if (Object.keys(patch).length) {
    try { updateSettings(patch).catch(() => {}); } catch { /* page closing */ }
    // Record the flushed state (reaudit LOW): without this a
    // bfcache-restored page compared the next save against the
    // pre-flush snapshot and could drop a revert-save as unchanged.
    lastSettings = s;
  }
}
window.addEventListener('pagehide', flushPendingSave);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') flushPendingSave();
});

// The LM Studio host grant pattern for the configured URL, so site
// removal never revokes it (reaudit UI-1). Same shape the grant
// button requests: scheme://hostname/*, no port.
function lmStudioGrantPatterns() {
  try {
    const u = new URL((lastSettings && lastSettings.lmStudioUrl) || '');
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return [];
    return [`${u.protocol}//${u.hostname}/*`];
  } catch { return []; }
}

function renderSiteList() {
  const ul = $('allowedSites');
  ul.innerHTML = '';
  if (!allowedSites.length) {
    const li = document.createElement('li');
    li.style.color = '#8a8a90';
    li.textContent = ctMsg('whitelist_empty') || 'empty — translation is disabled everywhere until you add a site';
    ul.appendChild(li);
    return;
  }
  for (const h of allowedSites) {
    const li = document.createElement('li');
    const span = document.createElement('span');
    span.textContent = h;
    const b = document.createElement('button');
    b.textContent = ctMsg('remove') || 'Remove';
    b.onclick = async () => {
      allowedSites = allowedSites.filter(x => x !== h);
      renderSiteList();
      // Round15 B3: atomic remove (markers + tombstone +
      // whitelist in one grant-store queue step). Only
      // revoke after the removal actually persisted
      // (reaudit UI-2).
      try { await removeSiteGrant([h]); }
      catch {
        if (!allowedSites.includes(h)) allowedSites.push(h);
        renderSiteList();
        return;
      }
      // Give the site's host permission back (audit M10): revoke the
      // granted patterns provably owned by this entry (recorded
      // provenance — page + picture-CDN grants), keeping any a
      // remaining entry still needs, the manifest's required
      // patterns, and the LM Studio grant (reaudit UI-1). Failure
      // is shown.
      try {
        if (chrome.permissions && chrome.permissions.getAll) {
          // Decision + remove + forget as one serialized
          // background op (round12 B3).
          await revokeRemovedOrigins([h], allowedSites, {
            manifestOrigins: (chrome.runtime.getManifest() || {}).host_permissions || [],
            protectedPatterns: lmStudioGrantPatterns(),
          });
        }
      } catch (e) {
        const el = $('error');
        if (el) el.textContent = ctMsg('site_revoke_failed') ||
          'Site removed, but revoking its browser access failed: ' + String((e && e.message) || e).slice(0, 100);
      }
      syncAutoStart();
    };
    li.appendChild(span); li.appendChild(b);
    ul.appendChild(li);
  }
}

// 2.3.15: tell the background to re-register the content script after
// a grant change (allow / remove / allow-all), so a reload already has
// the script for auto-translate. Fire-and-forget; the settings save
// also reaches the background through storage.onChanged.
function syncAutoStart() {
  try { chrome.runtime.sendMessage({ type: 'ct/sync-auto-start' }).catch(() => {}); } catch {}
}

let wlAddBusy = false;
$('wlAddBtn').onclick = () => {
  if (wlAddBusy) return; // double-click added the entry twice (reaudit LOW)
  // Normalize what people paste (audit M28): full URL, host:port,
  // user@host, host/path, host?query, '*.host', Unicode names
  // (punycoded so they match hostOf()), localhost, IP literals.
  // Anything that is not one site — a public suffix / bare TLD
  // ('co.uk', 'com' would whitelist everything under it, audit H1),
  // another scheme, malformed labels — is rejected with the
  // invalid-host message and the typed text stays for fixing.
  const h = parseManualHostInput($('wlAdd').value);
  if (!h) {
    const el = $('error');
    if (el) el.textContent = ctMsg('whitelist_invalid_host') || 'That is not a site hostname — type the full site, e.g. example.com';
    return;
  }
  // Round13 B4: the entry may be only the popup's optimistic
  // add (its prompt was declined, marker still pending) — the
  // user typing it here is typed intent that must never be
  // pruned by that marker. Fall through to the grant request;
  // the options-add marker written below supersedes the
  // popup-allow one at reconcile. A plain already-added
  // site still refuses.
  const typedOverPopupMarker = pendingGrantMarkers.some(m =>
    m.host === h && m.kind === 'popup-allow' && !m.state);
  if (allowedSites.includes(h) && !typedOverPopupMarker) {
    const el = $('error');
    if (el) el.textContent = ctMsg('whitelist_already_added') || 'That site is already allowed.';
    return;
  }
  // permissions.request() must run synchronously in the click turn: the
  // awaits the old code did first (tabs.query, content-script round trip)
  // burn Firefox's transient activation, so the prompt silently never fires
  // and the site ends up "added" but unusable. Same constraint as the popup
  // grant button.
  // Allow this site = this site + related picture hosts only
  // (James, 2026-12-30), never <all_urls>. No page inventory here,
  // so known related hosts are included (Drive lh3); a picture host
  // discovered later prompts for that host only.
  const origins = siteGrantOrigins(h);
  wlAddBusy = true;
  // Round13 B3: persist the add intent BEFORE the prompt,
  // synchronously in the click — if this tab closes after
  // granting, reconcile (popup/background/options start)
  // adds the site + provenance; a decline adds nothing and
  // prunes nothing typed.
  const intentAt = Date.now();
  const markerToken = writePendingSiteGrant(h, origins, [], 'options-add');
  pendingGrantMarkers = [...pendingGrantMarkers,
    { token: markerToken, host: h, kind: 'options-add' }];
  // Round19 B1: request SYNCHRONOUSLY in the click turn
  // (awaiting the marker write burned Firefox's
  // transient activation). Marker initiated above with
  // a click-time snapshot; resolver queue-settles.
  let requestP;
  try { requestP = chrome.permissions.request({ origins }); }
  catch { requestP = Promise.resolve(false); }
  (async () => {
    let granted = false;
    try { granted = await requestP; }
    catch { granted = false; }
    wlAddBusy = false;
    stopPendingSiteGrantHeartbeat(markerToken);
    await awaitPendingSiteGrantWrite(markerToken);
    // Only add the site if the permission was actually granted — otherwise
    // it shows as "allowed" but translation can never start there. The
    // typed text stays so the user can retry (audit M28).
    // Round15 B3: removed while the prompt was open —
    // the resolver must not re-add the site.
    if (await siteRemovedAfterIntent(h, intentAt).catch(() => false)) {
      // Round17 B: Allow after remove — revoke what it
      // newly granted (orphan permission otherwise).
      if (granted) {
        await revokeGrantedAfterRemove(
          h, origins, intentAt, markerToken,
          { justAnswered: true }).catch(() => {});
      }
      await clearPendingSiteGrant(h, markerToken).catch(() => {});
      return;
    }
    if (!granted) {
      // Decline settles this intent here, leaving a typed-
      // intent proof: no entry was added by this click, and
      // a typed-over optimistic entry is the user's typed
      // intent — it stays (round13 B4). Clearing by token
      // leaves a newer same-host intent untouched (B3).
      await clearPendingSiteGrant(h,
        { token: markerToken, proof: true, outcome: 'declined' }).catch(() => {});
      const el = $('error');
      if (el) el.textContent = 'Access declined — site not added. Allow it again to grant this site and its picture hosts.';
      return;
    }
    // Record provenance so removing this site later can revoke
    // exactly its own patterns (reaudit UI-1). The pending
    // marker keeps this owner site: (not manual:) until the
    // whitelist save below lands (round13 B2).
    const recorded = await recordGrantOwners(
      origins, 'site:' + h, { host: h, intentAt });
    if (recorded === false) {
      // Removed while the record queued (round17 B).
      await revokeGrantedAfterRemove(
        h, origins, intentAt, markerToken,
        { justAnswered: true }).catch(() => {});
      await clearPendingSiteGrant(h, markerToken).catch(() => {});
      return;
    }
    if (!allowedSites.includes(h)) allowedSites.push(h);
    $('wlAdd').value = '';
    renderSiteList();
    const saved = await saveNow();
    // Marker settled only after the add persisted (as an
    // intent proof guarding the typed entry from an older
    // popup marker's decline); a failed save leaves it for
    // reconcile to add from the grant.
    // Round15 B3: remove landed between the check above
    // and this save — the save re-added it; remove again.
    if (saved && await siteRemovedAfterIntent(h, intentAt).catch(() => false)) {
      allowedSites = allowedSites.filter(x => x !== h);
      renderSiteList();
      await removeSiteGrant([h]).catch(() => {});
      // Round17 B: revoke newly granted + pre-held owned.
      await revokeGrantedAfterRemove(
        h, origins, intentAt, markerToken,
        { justAnswered: true }).catch(() => {});
      try {
        await revokeRemovedOrigins([h], allowedSites, {
          manifestOrigins: (chrome.runtime.getManifest() || {})
            .host_permissions || [],
          protectedPatterns: lmStudioGrantPatterns(),
        });
      } catch { /* removal itself already persisted */ }
      await clearPendingSiteGrant(h, markerToken).catch(() => {});
      return;
    }
    if (saved) {
      await clearPendingSiteGrant(h,
        { token: markerToken, proof: true, outcome: 'granted' }).catch(() => {});
    }
    syncAutoStart();
  })();
};
// Enter in the input submits like the Add button. The .click() is dispatched
// synchronously inside the real keydown gesture, so Firefox's transient
// activation survives for permissions.request().
$('wlAdd').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); $('wlAddBtn').click(); }
});

$('allowAllSites').onchange = e => {
  const on = e.target.checked;
  // Round18 B4: generation-stamped intent through the
  // grant-store queue — an OFF in another context while
  // this ON prompt is open wins over the late Allow.
  // Round19 B1: intent initiated synchronously, then
  // the request/remove fires in the SAME click turn
  // (awaiting the intent write burned Firefox's
  // transient activation); allowAllOffWins below
  // queue-settles on the intent write.
  const intentToken = writeAllowAllIntent(on);
  let requestP;
  try {
    requestP = on
      ? chrome.permissions.request({ origins: ['<all_urls>'] })
      : chrome.permissions.remove({ origins: ['<all_urls>'] });
  } catch { requestP = Promise.resolve(false); }
  (async () => {
    let granted = false;
    try { granted = await requestP; }
    catch { granted = false; }
    if (on && granted && await allowAllOffWins(intentToken)) {
      await chrome.permissions.remove({ origins: ['<all_urls>'] })
        .catch(() => false);
      e.target.checked = false;
      saveNow();
      syncAutoStart();
      return;
    }
    if (on && !granted) e.target.checked = false;
    if (!on && !granted) {
      const held = await chrome.permissions.contains({ origins: ['<all_urls>'] }).catch(() => true);
      if (!held) granted = true;
    }
    if (!on && !granted) {
      e.target.checked = true;
      const el = $('error');
      if (el) el.textContent = ctMsg('allow_all_remove_failed') ||
        'Could not turn off \u201cTranslate any site\u201d \u2014 the browser still grants access to all sites.';
    }
    saveNow();
    syncAutoStart();
    // OFF landed during the save: off still wins.
    if (on && granted && await allowAllOffWins(intentToken)) {
      await chrome.permissions.remove({ origins: ['<all_urls>'] })
        .catch(() => false);
      e.target.checked = false;
      saveNow();
      syncAutoStart();
    }
  })().catch(() => {
    e.target.checked = !on;
    if (!on) {
      const el = $('error');
      if (el) el.textContent = ctMsg('allow_all_remove_failed') ||
        'Could not turn off \u201cTranslate any site\u201d \u2014 the browser still grants access to all sites.';
    }
    saveNow();
    syncAutoStart();
  });
};

// Write the settings object into every form control. Used by load() and by
// the storage-change listener below. Text/number inputs the user is actively
// editing are left alone — their in-progress value wins and auto-save will
// persist it.
function setVal(id, v) {
  const el = $(id);
  if (el && document.activeElement !== el) el.value = v;
}
function setChecked(id, v) {
  const el = $(id);
  if (el) el.checked = !!v;
}
function applyToForm(s) {
  fillLangs($('sourceLang'), [['auto', ctMsg('source_auto') || 'Auto-detect'], ...LANGS], s.sourceLang);
  fillLangs($('targetLang'), TARGET_LANGS, s.targetLang);
  setVal('backend', s.translationBackend);
  setChecked('backendFailover', s.backendFailover);
  setVal('geminiKey', s.geminiApiKey || '');
  setVal('lmStudioUrl', s.lmStudioUrl || '');
  setVal('lmStudioApi', s.lmStudioApi || 'lmstudio-v1');
  setVal('lmStudioKey', s.lmStudioKey || '');
  setVal('minImageSize', s.minImageSize);
  setChecked('debugMode', s.debugMode);
  setChecked('ocrDistilTest', !!s.ocrDistilTest);
  setChecked('bypassInpaint', !!s.bypassInpaint);
  setChecked('autoTranslate', s.autoTranslateOnLoad);
  setChecked('pretranslateNext', s.pretranslateNextPage !== false);
  setChecked('playDing', s.playDing !== false);
  verticalTextTouched = false;
  verticalTextTouchedValue = null;
  setChecked('verticalText', typeof s.verticalText === 'boolean' ? s.verticalText : verticalTextDefault(s.targetLang));
  refreshVerticalTextEnabled();
  setChecked('allowAllSites', s.allowAllSites);
  // Corrupt stored types must not brick the form (2026-12-14 audit
  // M8): settings reads are normalized, but stay defensive here too.
  allowedSites = Array.isArray(s.siteWhitelist) ? s.siteWhitelist.filter(x => typeof x === 'string') : [];
  renderSiteList();
  showEngineFields();
  // The Debug section shows only while debug mode is on (the switch is
  // its show/hide control), so refresh it whenever the form is loaded.
  refreshDebugVisibility();
}

async function load() {
  // Bind the log/cache controls BEFORE any await (UI-3): if a storage
  // read/write below fails, load() rejects but these controls still work —
  // the user can copy the diagnostic log exactly when they most need it.
  window.addEventListener('focus', refreshDiagLog);
  $('copyDiagLog').onclick = copyDiagLog;
  $('copyDiagLogFull').onclick = copyDiagLogFull;
  $('copyDiagLogAll').onclick = copyDiagLogAll;
  // The worker owns the clear: it serializes through the trace /
  // run-record chains and preserves a live run's record. A direct
  // storage write here raced those chains (resurrected log/records)
  // and wrote ct-active-runs as an ARRAY where every reader expects
  // an object. Direct write is only the fallback for an unreachable
  // worker, with the object shape.
  $('clearDiagLog').onclick = async () => { try { await chrome.runtime.sendMessage({ type: 'ct/clear-diag-log' }); } catch { try { await chrome.storage.local.set({ diagTrace: [], 'ct-active-runs': {} }); } catch {} } $('clearDiagLog').textContent = 'Cleared'; setTimeout(() => { $('clearDiagLog').textContent = 'Clear log'; }, 1500); try { refreshDiagLog(); } catch {} };
  $('clearCache').onclick = onClearCacheClick;
  // Round13 B3/B4: settle a pending grant from before this
  // page opened (popup Allow decline rollback, grant-row /
  // options-add grant provenance + site add) BEFORE reading
  // settings, so the site list shows the settled state and a
  // typed add here can never be pruned by a stale marker.
  // Age guard = this page's age, like the popup: a marker
  // this page just wrote (prompt still open) is left alone.
  try {
    await reconcilePendingSiteGrant(Date.now() - optionsOpenedAt + 1);
  } catch { /* background unreachable — next start retries */ }
  pendingGrantMarkers = await readPendingSiteGrants().catch(() => []);
  const s = await getSettings();
  lastSettings = s;
  applyToForm(s);
  formLoaded = true;
  // Reconcile the allow-all switch with the real permission, like the
  // popup does: if <all_urls> was revoked outside the extension, the
  // switch must show OFF instead of a stale ON.
  try {
    const has = await chrome.permissions.contains({ origins: ['<all_urls>'] });
    if (s.allowAllSites && !has) { // never infer allow-all from a grant alone
      const fresh = await getSettings();
      const next = { ...(fresh || {}), allowAllSites: has };
      // A failed reconcile write is surfaced, not swallowed by the
      // permissions catch below — the switch would otherwise show a value
      // storage does not hold. Base is the pre-reconcile snapshot, so
      // the allowAllSites change is seen as this page's own edit (H3).
      await persistSettings(next, fresh).catch(showSaveError);
      lastSettings = next;
    }
  } catch { /* permissions API unavailable — leave storage alone */ }
  refreshModels();
  refreshDiagLog();
  // The log refreshes whenever the Settings page is focused, so there is
  // no Refresh button any more — switching to the tab is the refresh.
  // (The focus listener and the copy-log buttons are bound at the top of
  // load(), before any await, so a storage failure can't leave them dead.)
  // Reset rate popup (Debug only): clears the shown date + the Rate flag +
  // the "Do not show again" dismiss flag, so the full flow (popup → Rate →
  // Discount Code, or popup → Do not show again) can be tested from
  // scratch. Clears ONLY those three keys, nothing else. 2.3.83: the
  // ctSupportRedeemed flag is gone (no Redeem button anymore), so it is
  // no longer cleared here.
  const resetRateBtn = $('resetRatePopup');
  if (resetRateBtn) resetRateBtn.onclick = async () => {
    let ok = true;
    try { await chrome.storage.local.remove(['ctSupportPopup', 'ctSupportRated', 'ctSupportPopupDismissed']); } catch { ok = false; }
    const old = resetRateBtn.textContent;
    resetRateBtn.textContent = ok ? 'Reset ✓' : 'Reset failed';
    setTimeout(() => { resetRateBtn.textContent = old; }, 1500);
  };
  // Reset Gemini setup (Debug only): clears the "Don't show again" flag, so
  // the Gemini setup steps show again the next time Gemini is picked with
  // no key. Mirrors the dismiss handler below (collect → flip → persist),
  // so a later save cannot resurrect the flag from lastSettings.
  const resetGeminiBtn = $('resetGeminiSetup');
  if (resetGeminiBtn) resetGeminiBtn.onclick = async () => {
    const base = lastSettings;
    const s = collect();
    let ok = false;
    if (s) {
      s.geminiSetupDismissed = false;
      try { await persistSettings(s, base); lastSettings = s; ok = true; }
      catch (e) { showSaveError(e); }
    }
    const old = resetGeminiBtn.textContent;
    resetGeminiBtn.textContent = ok ? 'Reset ✓' : 'Reset failed';
    setTimeout(() => { resetGeminiBtn.textContent = old; }, 1500);
  };
  // Benchmark table (Debug only): every finished run is recorded with
  // its per-stage times; Copy puts the whole log out as a Markdown
  // table for future benchmarking. Clear wipes the log.
  const benchCountEl = $('benchCount');
  const refreshBenchCount = async () => {
    const log = await readBenchLog().catch(() => []);
    if (benchCountEl) benchCountEl.textContent = log.length ? `(${log.length} run${log.length > 1 ? 's' : ''})` : '';
  };
  const copyBenchBtn = $('copyBenchTable');
  if (copyBenchBtn) copyBenchBtn.onclick = async () => {
    const log = await readBenchLog().catch(() => []);
    const text = log.length ? formatBenchTable(log) : '(no benchmark runs recorded yet)';
    let copied = false;
    try { await navigator.clipboard.writeText(text); copied = true; } catch { /* clipboard may be blocked */ }
    const old = copyBenchBtn.textContent;
    copyBenchBtn.textContent = !log.length ? 'Nothing to copy' : copied ? `Copied ${log.length} ✓` : 'Copy failed';
    setTimeout(() => { copyBenchBtn.textContent = old; }, 1500);
  };
  const clearBenchBtn = $('clearBenchLog');
  if (clearBenchBtn) clearBenchBtn.onclick = async () => {
    let ok = true;
    try { await clearBenchLog(); } catch { ok = false; }
    await refreshBenchCount();
    const old = clearBenchBtn.textContent;
    clearBenchBtn.textContent = ok ? 'Cleared ✓' : 'Clear failed';
    setTimeout(() => { clearBenchBtn.textContent = old; }, 1500);
  };
  refreshBenchCount();
  refreshCacheStats();
  refreshPro();
}

// All settings writes go through here.
// (2.4.35 Tier 1) Serialized through updateSettings()'s write chain,
// so a save can no longer race — and lose to — a concurrent field
// write (e.g. a Pro activation) from this same page context.
// (2026-12-14 audit H3) A save writes ONLY the fields this page
// owns, and among those only the ones the user actually changed
// here: collect() spreads lastSettings, so the old whole-object
// patch carried stale copies of everything — a debounced save
// landing after a popup master-switch flip / language change /
// whitelist removal silently reverted it (the Pro fields were
// stripped, nothing else was). Now: fields Options does not own
// (extensionEnabled, lmStudioModelId, pro*, migration flags) are
// never written from here, and an owned field unchanged since the
// snapshot it was collected from (base) is never written either
// (reaudit UI-3) — a newer popup/worker value wins by construction.
// Saves are serialized through queueSave above.
// The returned promise rejects on a write failure — callers must surface
// it (showSaveError), never swallow it.
const OPTIONS_OWNED_KEYS = [
  'sourceLang', 'targetLang', 'translationBackend', 'geminiApiKey',
  'lmStudioUrl', 'lmStudioApi', 'lmStudioKey', 'minImageSize',
  'debugMode', 'ocrDistilTest', 'bypassInpaint', 'backendFailover',
  'siteWhitelist', 'autoTranslateOnLoad', 'pretranslateNextPage',
  'playDing', 'allowAllSites', 'geminiSetupDismissed', 'verticalText',
];
const sameSettingValue = (a, b) => a === b || JSON.stringify(a) === JSON.stringify(b);
async function persistSettings(s, base = lastSettings) {
  // Changed-only patch (reaudit UI-3): write ONLY owned keys whose
  // form value differs from the snapshot they were collected from.
  // The old patch also carried unchanged owned keys, so a popup
  // change landing between the fresh read and updateSettings' own
  // re-read was overwritten with the stale form value. An unchanged
  // key is never written from here — whoever changed it in storage
  // wins by construction. (flushPendingSave already worked this way.)
  const patch = {};
  for (const k of OPTIONS_OWNED_KEYS) {
    if (!(k in s)) continue;
    if (base && sameSettingValue(s[k], base[k])) continue;
    patch[k] = s[k];
  }
  if (!Object.keys(patch).length) return;
  return updateSettings(patch);
}

let proValidateAttempted = false;
// Pro (freemium): status line, today's usage, license activation.
// The license key input is NOT part of collect() and never auto-saves:
// while inactive it holds a new key to activate; while active it shows
// the stored key read-only, so the user can see which key is in use
// (James, 2026-12-17) — deactivate first to change it. Activation and
// deactivation store/clear the key via pro.js.
async function refreshPro() {
  const statusEl = $('proStatus'), keyEl = $('proKey');
  const actBtn = $('proActivate'), deactBtn = $('proDeactivate'), resultEl = $('proResult'), getLink = $('proGet');
  if (!statusEl) return;
  const s = await getSettings().catch(() => ({}));
  const active = proIsActive(s);
  const used = await getProUsageCount();
  statusEl.textContent = active ? (ctMsg('pro_unlimited') || 'Pro — unlimited auto-translate and pre-translate') : (ctMsg('pro_free_usage', [String(used), String(PRO_FREE_DAILY_LIMIT)]) || 'Free: ' + used + ' / ' + PRO_FREE_DAILY_LIMIT + ' auto images today');
  if (actBtn) actBtn.style.display = active ? 'none' : '';
  if (deactBtn) deactBtn.style.display = active ? '' : 'none';
  if (keyEl) {
    if (active) {
      keyEl.value = s.proLicenseKey || '';
      keyEl.readOnly = true;
    } else {
      // Editable again for a new key. Clear only when the field was
      // showing the stored key (read-only): refreshPro also runs on
      // usage/storage ticks, and a key the user is typing or pasting
      // must survive those.
      if (keyEl.readOnly) keyEl.value = '';
      keyEl.readOnly = false;
    }
  }
  // The link sits on the same line as the status (like the popup).
  // Free users see "Get Pro" (opens the Dodo checkout); subscribed users
  // see "Change Plan" (opens the Dodo Customer Portal, where they change
  // plans and enter a discount code). Plan changes need "Allow Subscription
  // Updates" on in the Dodo dashboard (Settings -> Subscriptions).
  if (getLink) {
    if (active) {
      getLink.textContent = ctMsg('pro_change_plan') || 'Change Plan';
      getLink.href = DODO_PORTAL_URL;
      getLink.style.display = '';
    } else {
      getLink.textContent = ctMsg('pro_get_short') || 'Get Pro';
      const showGet = DODO_CHECKOUT_URL && !DODO_CHECKOUT_URL.startsWith('REPLACE');
      if (showGet) getLink.href = DODO_CHECKOUT_URL;
      getLink.style.display = showGet ? '' : 'none';
    }
  }
  // Pro lock: without a subscription, auto-translate and pre-translate
  // turn off and gray out once the daily free limit is hit. The stored
  // preference is kept (collect() reads lastSettings while disabled), so
  // the toggles come back on their own tomorrow or when Pro is activated.
  const gate = await canAutoOrPre(s).catch(() => ({ ok: true }));
  const locked = !gate.ok;
  const at = $('autoTranslate'), pt = $('pretranslateNext');
  if (at) {
    at.disabled = locked;
    at.checked = locked ? false : !!s.autoTranslateOnLoad;
  }
  if (pt) {
    pt.disabled = locked;
    pt.checked = locked ? false : s.pretranslateNextPage !== false;
  }
  // Failover is free, not a Pro feature (2026-11-26): never locked.
  // Its checkbox always follows the stored setting (setChecked above).
  // A stale Pro validation re-checks in the background — at most
  // once per Settings page (audit M23). refreshPro runs on load,
  // storage echoes, and usage ticks; without the guard each one
  // spawned its own validate POST, and when the result write failed
  // (still due) the ok-path refresh re-validated in a loop. One
  // attempt per page is enough: validation is due every 24h, and
  // reopening Settings re-checks.
  if (active && proCheckDue(s) && !proValidateAttempted) {
    proValidateAttempted = true;
    validateProLicense(s).then(r => {
      if (r && r.ok) { refreshPro().catch(() => {}); return; } // covers valid:false — Pro ended, refresh at once
      if (r && r.ok === false) {
        // Unknown, not revoked: Dodo could not be reached or errored, or
        // the check is backed off — Pro stays on, say so without alarming.
        if (resultEl) { resultEl.className = 'check-result'; resultEl.textContent = 'Could not re-check Pro just now — Pro stays on'; }
      }
    }).catch(() => {});
  }
}
$('proActivate').onclick = async () => {
  const btn = $('proActivate'), resultEl = $('proResult');
  const key = ($('proKey') || {}).value || '';
  // Cancel any pending debounced autoSave first (2.4.35 Tier 1): its
  // collect() snapshot predates the activation, so letting it fire
  // afterwards would save stale form state over the fresh activation.
  // (persistSettings also strips Pro fields now, so even a save that
  // does slip through cannot revert proActive — this is the second guard.)
  clearTimeout(saveTimer);
  // Like the Gemini connection check: disable the button while checking,
  // show the checking state, then the result.
  if (btn) btn.disabled = true;
  if (resultEl) { resultEl.className = 'check-result'; resultEl.textContent = ctMsg('pro_activating') || 'activating…'; }
  try {
    const r = await activateProLicense(key);
    if (resultEl) {
      resultEl.className = 'check-result ' + (r.ok ? 'ok' : 'err');
      resultEl.textContent = r.ok ? '✓ ' + (ctMsg('pro_activated') || 'Pro activated') : '✗ ' + (r.error || (ctMsg('pro_activation_failed') || 'activation failed'));
    }
    if (r.ok) {
      // refreshPro() below shows the now-stored key read-only.
      // Refresh lastSettings from storage so the next autoSave's
      // collect() starts from the activated state, not the pre-activation
      // snapshot (the storage onChanged echo does this too; read it
      // explicitly so the order here does not depend on listener timing).
      lastSettings = await getSettings().catch(() => lastSettings);
      refreshPro();
    }
  } catch (e) {
    // activateProLicense returns {ok:false} by contract; this is
    // belt-and-braces so the button never sits on "activating…".
    if (resultEl) { resultEl.className = 'check-result err'; resultEl.textContent = '✗ ' + String((e && e.message) || e).slice(0, 120); }
  } finally { if (btn) btn.disabled = false; }
};
$('proDeactivate').onclick = async () => {
  const resultEl = $('proResult');
  const s = await getSettings().catch(() => ({}));
  const r = await deactivateProLicense(s);
  // deactivateProLicense clears locally, but returns warned when Dodo
  // could not confirm the seat was freed — show that warning instead of
  // a plain success, so the user knows the 5-browser limit may still
  // count the seat. When the local clear itself failed (r.ok false) the
  // license is still stored, so report the failure, not a deactivation.
  if (resultEl) {
    if (r && r.ok === false) { resultEl.className = 'check-result err'; resultEl.textContent = '✗ ' + (r.error || 'deactivation failed'); }
    else if (r && r.warned) { resultEl.className = 'check-result'; resultEl.textContent = r.warned; }
    else { resultEl.className = 'check-result ok'; resultEl.textContent = ctMsg('pro_deactivated') || 'Pro deactivated'; }
  }
  refreshPro();
};

// Sync with the popup (or any other writer): if settings change elsewhere,
// update the form. lastSettings is refreshed too, because collect() spreads
// it — without this, the next auto-save would clobber the remote change
// with stale values.
// No echo guard: our own writes echo back through here, but re-applying our
// own values is harmless (setVal skips the focused text input, so in-progress
// typing is never stomped), and a time-based guard has a real hazard — a
// popup write landing inside the window gets ignored, then the next
// auto-save overwrites it with the stale form.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  // Usage ticks up in the background as auto/pre-translate runs; when it
  // hits the daily limit, the Pro toggles gray out live on this page.
  if (changes['ct-pro-usage'] && formLoaded && !changes.settings) { refreshPro(); return; }
  if (!changes.settings) return;
  const s = normalizeSettings({ ...DEFAULTS, ...((changes.settings && changes.settings.newValue) || {}) });
  // No stored target language: the browser language, not the static
  // 'en' default (audit L1) — settings writes no longer materialize
  // targetLang, so this merge is where 'en' would sneak back in and
  // then be saved by the next collect().
  if (!(changes.settings && changes.settings.newValue && changes.settings.newValue.targetLang)) {
    s.targetLang = browserTargetLang();
  }
  lastSettings = s;
  if (formLoaded) applyToForm(s);
  if (formLoaded) refreshPro();
  // 2.4.30 (A-D6): enabling the Distil test adds its model row to the
  // list (the worker starts the lazy download) — refresh so it shows.
  if (formLoaded && ((s.ocrDistilTest && !(changes.settings.oldValue || {}).ocrDistilTest) || s.sourceLang !== (changes.settings.oldValue || {}).sourceLang)) {
    refreshModels();
  }
});

// Registered before the auto-save loop below so collect() already sees
// the touch when the switch's own save runs.
$('verticalText')?.addEventListener('change', () => {
  verticalTextTouched = true;
  verticalTextTouchedValue = $('verticalText').checked;
});
// Unset switch follows the target language's default live in the form.
$('targetLang')?.addEventListener('change', () => {
  if (!verticalTextTouched && typeof lastSettings.verticalText !== 'boolean') {
    setChecked('verticalText', verticalTextDefault($('targetLang').value));
  }
  refreshVerticalTextEnabled();
});

// Every control auto-saves; no Save button.
for (const id of ['sourceLang', 'targetLang', 'backend', 'backendFailover', 'geminiKey',
    'lmStudioUrl', 'lmStudioApi', 'lmStudioKey',
    'minImageSize',
    'debugMode', 'ocrDistilTest', 'bypassInpaint', 'autoTranslate', 'pretranslateNext', 'playDing', 'verticalText']) {
  const el = $(id);
  if (!el) continue;
  const evt = el.type === 'text' || el.type === 'password' || el.type === 'number' ? 'input' : 'change';
  // Discrete controls (checkboxes, dropdowns) save immediately: a debounced
  // toggle could still read as the old value if a run starts within 400ms
  // (e.g. unchecking failover then translating at once — the run would
  // still fail over). Typing fields keep the debounce so mid-typing values
  // don't persist.
  const save = (el.type === 'checkbox' || el.type === 'select-one') ? saveNow : autoSave;
  el.addEventListener(evt, save);
}

// Numeric validation: returns {ok, value} — clamps to [min,max], marks the
// field red on non-numeric input. Callers skip the save when !ok.
function validNum(id, raw, min, max) {
  const el = $(id);
  const v = parseFloat(raw);
  const ok = Number.isFinite(v);
  el.classList.toggle('invalid', !ok);
  if (!ok) return { ok: false };
  return { ok: true, value: Math.min(max, Math.max(min, v)) };
}

function collect() {
  // Validate numerics first; an invalid field keeps its stored value (the
  // field stays red) instead of vetoing the whole save — previously one bad
  // number silently blocked every other control's save, including toggles
  // like failover, with no "Saved" flash to explain it.
  const minImg = validNum('minImageSize', $('minImageSize').value, 100, 4000);
  return {
    ...lastSettings,
    sourceLang: $('sourceLang').value, targetLang: $('targetLang').value,
    translationBackend: $('backend').value,
    geminiApiKey: $('geminiKey').value.trim(),
    lmStudioUrl: $('lmStudioUrl').value.trim() || DEFAULTS.lmStudioUrl,
    lmStudioApi: $('lmStudioApi').value,
    lmStudioKey: $('lmStudioKey').value.trim(),
    minImageSize: minImg.ok ? Math.round(minImg.value) : (lastSettings.minImageSize ?? DEFAULTS.minImageSize),
    debugMode: $('debugMode').checked,
    ocrDistilTest: $('ocrDistilTest').checked,
    bypassInpaint: $('bypassInpaint').checked,
    backendFailover: $('backendFailover').checked,
    siteWhitelist: [...allowedSites], autoTranslateOnLoad: $('autoTranslate').disabled ? !!lastSettings.autoTranslateOnLoad : $('autoTranslate').checked,
    pretranslateNextPage: $('pretranslateNext').disabled ? lastSettings.pretranslateNextPage !== false : $('pretranslateNext').checked,
    playDing: $('playDing').checked,
    verticalText: (verticalTextTouched && !$('verticalText').disabled) ? $('verticalText').checked : (typeof lastSettings.verticalText === 'boolean' ? lastSettings.verticalText : null),
    allowAllSites: $('allowAllSites').checked,
  };
}

function setCheckResult(el, r) {
  el.className = 'check-result ' + (r.ok ? 'ok' : 'err');
  el.textContent = r.ok ? '✓ ' + (r.detail || 'connected') : '✗ ' + (r.error || 'failed');
}

function checkingText() { return ctMsg('checking') || 'checking…'; }

// Gemini setup modal: shown when the user picks Gemini (or clicks Check
// Gemini connection) with no API key set yet. Same section as the guide
// (James, 2026-12-23): shared markup/CSS in gemini-demo.js/.css, all
// labels localized via the welcome_gemini_* keys.
function geminiKeySet() {
  const field = ($('geminiKey') && $('geminiKey').value) || '';
  if (field.trim()) return true;
  return !!String((lastSettings && lastSettings.geminiApiKey) || '').trim();
}
let geminiModalReturnFocus = null;
function showGeminiSetupModal(force = false) {
  // Dismiss rule (James, 2026-12-17): once "Don't show again" is
  // clicked, simply selecting Gemini (popup or Settings) never shows
  // the steps again. force is only for "Check Gemini connection"
  // with an empty key, which always shows the steps.
  if (!force && lastSettings && lastSettings.geminiSetupDismissed) return;
  const m = $('geminiSetupModal');
  if (!m || m.style.display === 'flex') return;
  geminiModalReturnFocus = document.activeElement;
  m.style.display = 'flex';
  // Background inert while the modal is open (audit D6): screen readers
  // and Tab stay in the dialog; the keydown trap below is the backstop
  // for engines without inert.
  const layout = document.querySelector('.layout');
  if (layout) layout.inert = true;
  // Start at the top (title + step 1), not scrolled to the Close button.
  if (m.firstElementChild) m.firstElementChild.scrollTop = 0;
  const close = $('geminiSetupClose');
  if (close) close.focus({ preventScroll: true });
}
function hideGeminiSetupModal() {
  const m = $('geminiSetupModal');
  if (!m || m.style.display === 'none') return;
  m.style.display = 'none';
  const layout = document.querySelector('.layout');
  if (layout) layout.inert = false; // before focus returns into it
  if (geminiModalReturnFocus && geminiModalReturnFocus.focus) geminiModalReturnFocus.focus();
  geminiModalReturnFocus = null;
}
document.addEventListener('keydown', e => {
  const m = $('geminiSetupModal');
  if (!m || m.style.display !== 'flex') return;
  if (e.key === 'Escape') { e.preventDefault(); hideGeminiSetupModal(); return; }
  if (e.key !== 'Tab') return;
  // Keep Tab inside the dialog while it is open.
  const focusables = [...m.querySelectorAll('a[href], button:not(:disabled)')];
  if (!focusables.length) return;
  const first = focusables[0], last = focusables[focusables.length - 1];
  if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
});
$('geminiSetupClose').onclick = hideGeminiSetupModal;
$('geminiSetupModal').onclick = e => { if (e.target === $('geminiSetupModal')) hideGeminiSetupModal(); };
$('geminiSetupDismiss').onclick = async () => {
  const base = lastSettings;
  const s = collect();
  if (s) { s.geminiSetupDismissed = true; await persistSettings(s, base).catch(showSaveError); lastSettings = s; }
  hideGeminiSetupModal();
};
// Picking Gemini with no key shows the setup steps (programmatic .value
// sets from applyToForm do not fire 'change', so loading the page with
// Gemini already selected does not pop it up).
// Gemini picked with empty key (popup deep link or Settings backend
// select): scroll to + highlight + focus the key field, and show the
// setup steps unless previously dismissed (James, 2026-12-17:
// "Don't show again" silences select-triggered steps forever, both
// places; highlight/jump still happen).
function highlightGeminiKeyAndShowSteps() {
  const field = $('geminiKey');
  if (!field) return;
  showEngineFields();
  field.scrollIntoView({ behavior: scrollBehavior(), block: 'center' });
  field.classList.add('highlight');
  field.focus();
  const stop = () => field.classList.remove('highlight');
  field.addEventListener('input', stop, { once: true });
  setTimeout(stop, 15000);
  showGeminiSetupModal();
}
// Deep link #gemini-key (popup picked Gemini with empty key).
// Runs after load (form filled, engine fields shown) and on
// hashchange (already-open Settings tab reused by the popup).
function focusGeminiKeyFromHash() {
  if (location.hash !== '#gemini-key') return;
  // Consume the deep link at once: a stale #gemini-key left in the
  // URL re-applied on every reload/hashchange and re-saved Gemini
  // over a later engine choice.
  try { history.replaceState(null, '', location.pathname + location.search); } catch {}
  if (!$('geminiKey')) return;
  // Only the empty-key case the popup deep-links for. With a key
  // already set, never force the backend back to Gemini.
  if (geminiKeySet()) return;
  // Popup already saved Gemini as backend; reflect it here too so
  // the key row is visible even if storage sync has not landed yet.
  if ($('backend')) $('backend').value = 'gemini';
  highlightGeminiKeyAndShowSteps();
}
window.addEventListener('hashchange', focusGeminiKeyFromHash);
$('backend').addEventListener('change', e => {
  showEngineFields();
  if (e.target.value === 'gemini' && !geminiKeySet()) highlightGeminiKeyAndShowSteps();
});

// Show only the selected engine's fields (the failover row is
// engine-independent and always stays). Google shows a short note instead
// of key fields. Called from applyToForm (load + storage sync) and from
// the backend change above.
function showEngineFields() {
  const backend = ($('backend') && $('backend').value) || 'google';
  document.querySelectorAll('[data-engine]').forEach(el => {
    el.style.display = el.getAttribute('data-engine') === backend ? '' : 'none';
  });
  const note = $('googleNote');
  if (note) note.style.display = backend === 'google' ? '' : 'none';
}

// Save first so the check uses the latest values, then check.
// 2.2.12: race the background reply against a 15s timeout — the old plain
// await hung forever (button stuck on "checking…") when the background was
// blocked, the exact hazard the popup's bgMessage guards against with its
// own 2.5s timeout. The button is re-enabled in a finally so it never
// sticks disabled.
$('checkLmStudio').onclick = async () => {
  const btn = $('checkLmStudio'), out = $('lmStudioResult');
  btn.disabled = true; out.className = 'check-result'; out.textContent = checkingText();
  try {
    // A failed save must not run the check against stale values, and must
    // not fall through to the finally with no result shown (2.4.35 Tier 1).
    try { await persistSettings(collect()); }
    catch (e) { setCheckResult(out, { ok: false, error: 'could not save settings: ' + String((e && e.message) || e).slice(0, 100) }); return; }
    const r = await Promise.race([
      chrome.runtime.sendMessage({ type: 'ct/check-lmstudio' }),
      new Promise((_, rej) => setTimeout(() => rej(new Error('check timed out after 15s — the background may be busy; try again')), 15000)),
    ]).catch(e => ({ ok: false, error: String((e && e.message) || e) }));
    setCheckResult(out, r);
  } finally { btn.disabled = false; }
};

$('checkGemini').onclick = async () => {
  // No key yet: show the setup steps instead of running a check that
  // can only fail. Always shown, even if previously dismissed
  // (James, 2026-12-17).
  if (!geminiKeySet()) { showGeminiSetupModal(true); return; }
  const btn = $('checkGemini'), out = $('geminiResult');
  btn.disabled = true; out.className = 'check-result'; out.textContent = checkingText();
  try {
    try { await persistSettings(collect()); }
    catch (e) { setCheckResult(out, { ok: false, error: 'could not save settings: ' + String((e && e.message) || e).slice(0, 100) }); return; }
    const r = await Promise.race([
      chrome.runtime.sendMessage({ type: 'ct/check-gemini' }),
      new Promise((_, rej) => setTimeout(() => rej(new Error('check timed out after 15s — the background may be busy; try again')), 15000)),
    ]).catch(e => ({ ok: false, error: String((e && e.message) || e) }));
    setCheckResult(out, r);
  } finally { btn.disabled = false; }
};

// Grant host access for a non-localhost LM Studio URL (e.g. 192.168.x.x).
// Must run in a user gesture for Firefox (permissions.request requirement).
$('grantLmStudioHost').onclick = async () => {
  const btn = $('grantLmStudioHost'), out = $('lmStudioResult');
  const url = ($('lmStudioUrl').value || '').trim() || 'http://127.0.0.1:1234';
  let pattern = null;
  try {
    const u = new URL(url);
    const host = u.hostname.toLowerCase();
    // Match patterns take no port and only http/https here (audit
    // L17): u.host included ':1234', and any scheme (file:, ftp:)
    // was interpolated into the pattern. u.hostname is the bare
    // host, bracketed for IPv6, userinfo stripped.
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      out.className = 'check-result err';
      out.textContent = 'Invalid URL — use http:// or https://.';
      return;
    }
    if (!host) throw new Error('no host');
    // Manifest covers localhost/127.0.0.1 only — NOT [::1]. A [::1] URL
    // needs a grant like a LAN host; the pattern below handles it.
    if (host === 'localhost' || host === '127.0.0.1') {
      out.className = 'check-result ok';
      out.textContent = 'localhost needs no grant — already covered.';
      return;
    }
    pattern = `${u.protocol}//${u.hostname}/*`;
  } catch {
    out.className = 'check-result err';
    out.textContent = 'Invalid URL.';
    return;
  }
  btn.disabled = true;
  try {
    const granted = await chrome.permissions.request({ origins: [pattern] });
    // Provenance: site removal must never revoke this grant (UI-1).
    if (granted) await recordGrantOwners([pattern], 'lmstudio');
    out.className = 'check-result ' + (granted ? 'ok' : 'err');
    out.textContent = granted ? `Granted access to ${pattern}` : 'Grant denied.';
  } catch (e) {
    out.className = 'check-result err';
    out.textContent = 'Grant failed: ' + String((e && e.message) || e);
  }
  btn.disabled = false;
};

// --- model download progress ---------------------------------------------
// Downloads run fire-and-forget in the ML host; it broadcasts ct/model-progress
// (progress {fileId, loaded, total}, completion {fileId, done:true},
//  failure {fileId, error}). Without this listener a failed download left the
// button stuck on "Downloading…" forever with no error shown.
const dlInFlight = new Set(); // fileIds currently downloading
const dlAttemptByFile = {};   // fileId -> bound attemptId/wantId (round17 C4, round19 C2)
// Round19 C2: files this page's click added, awaiting
// the started-attempt identity from the download-all
// reply. Until bound, progress/terminal messages are
// recorded by attemptId, never trusted first-seen — a
// zombie attempt's late done used to settle the row
// (or bind it, so the real done was ignored).
const dlBindPending = {};     // fileId -> { terminals: Map }
const dlErrors = {};          // fileId -> last download error text (raw — the diagnostic log keeps the raw text)
// Plain-language model errors for display. The download code (model-specs.js)
// throws technical texts ("download failed (404)…", "rate-limited, retry
// later…"); Settings shows the mapped line instead. Match on distinctive
// substrings so future wording tweaks do not silently break the mapping.
// dlErrors keeps the raw text; only the displayed line is mapped.
function plainModelError(raw) {
  const text = String(raw || '');
  if (text.includes('model file not found on Hugging Face')) return 'This model file moved on Hugging Face — the extension may need an update';
  if (text.includes('rate-limited, retry later')) return 'Hugging Face is rate-limiting downloads — try again in a few minutes';
  if (text.includes('download link expired')) return 'Download link expired — retrying';
  if (text.includes('failed integrity check')) return 'Downloaded file failed its integrity check — retrying';
  if (text.includes('server says this file is')) return 'Hugging Face has a different size for this model — it may have been updated';
  return text;
}
const fileToGroup = {};       // fileId -> model group id (rebuilt on refresh)
const escapeHtml = s => String(s).replace(/[&<>"']/g,
  c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function dlDoneCheck() {
  if (dlInFlight.size) return;
  $('downloadAll').dataset.busy = '';
  refreshModels();
}
// Settle one terminal message on its row (round19 C2:
// shared by the live handler and the bind reply, which
// may find the real attempt's terminal already recorded).
function dlSettleTerminal(msg) {
  delete dlAttemptByFile[msg.fileId];
  delete dlBindPending[msg.fileId];
  const el = fileToGroup[msg.fileId] &&
    $('model-status-' + fileToGroup[msg.fileId]);
  if (msg.notStarted) {
    dlInFlight.delete(msg.fileId);
    dlDoneCheck();
    refreshModels();
  } else if (msg.stopped) {
    delete dlErrors[msg.fileId];
    dlInFlight.delete(msg.fileId);
    dlDoneCheck();
  } else if (msg.error) {
    dlErrors[msg.fileId] = msg.error;
    dlInFlight.delete(msg.fileId);
    if (el) el.innerHTML = `<span style="color:#f85149">${escapeHtml(ctMsg('download_failed', [plainModelError(msg.error)])) || escapeHtml('✗ download failed: ' + plainModelError(msg.error))}</span>`;
    dlDoneCheck();
  } else if (msg.done) {
    delete dlErrors[msg.fileId];
    dlInFlight.delete(msg.fileId);
    if (el) el.innerHTML = `<span style="color:#7ee787">${escapeHtml(ctMsg('downloaded_short') || '✓ downloaded')}</span>`;
    dlDoneCheck();
  }
}
// Bind a row to its real attempt identity; a terminal
// recorded while binding settles it now if it names
// this attempt (a zombie's recorded terminal does not).
function dlBindAttempt(fileId, attemptId) {
  if (!attemptId) return;
  dlAttemptByFile[fileId] = attemptId;
  const pend = dlBindPending[fileId];
  if (pend && pend.terminals.has(attemptId)) {
    dlSettleTerminal(pend.terminals.get(attemptId));
    return;
  }
  // Started announce recorded before the reply bound
  // this want: bind the real attempt it named.
  if (pend && pend.started && pend.started.has(attemptId)) {
    dlBindAttempt(fileId, pend.started.get(attemptId));
    return;
  }
  if (!String(attemptId).includes('-want-')) {
    delete dlBindPending[fileId];
  }
}
chrome.runtime.onMessage.addListener(msg => {
  if (!msg || msg.type !== 'ct/model-progress' || !msg.fileId) return;
  // Round17 C4: a done/error with no attemptId, or one
  // from a superseded attempt, must not settle the live
  // download's row (deferred-trigger false done). Progress
  // names the live attempt; a terminal naming that same
  // attempt (or the first attempt seen) settles it.
  // Round19 C2: deferred inner attempt announces itself
  // against the want this row bound to.
  if (msg.started && msg.attemptId) {
    const known0 = dlAttemptByFile[msg.fileId];
    const pend0 = dlBindPending[msg.fileId];
    if (pend0 && known0 && known0 === msg.wantId) {
      dlBindAttempt(msg.fileId, msg.attemptId);
    } else if (pend0 && !known0 && msg.wantId) {
      // Reply has not bound the want yet: record the
      // candidate; only the reply's want may claim it.
      if (!pend0.started) pend0.started = new Map();
      pend0.started.set(msg.wantId, msg.attemptId);
    }
    return;
  }
  // Round18 C4: deferred trigger settled not-started —
  // clear the in-flight row or the button sticks.
  // Round19 C2: notStarted names its want — only that
  // want's row settles; another trigger's notStarted
  // must not clear a live bound row.
  if (msg.notStarted) {
    const identity = msg.attemptId || msg.wantId || '';
    const pend = dlBindPending[msg.fileId];
    if (pend && !dlAttemptByFile[msg.fileId]) {
      pend.terminals.set(identity, msg);
      return;
    }
    const known = dlAttemptByFile[msg.fileId];
    if (known && known !== identity) return;
    dlSettleTerminal(msg);
    return;
  }
  if (msg.done || msg.error || msg.stopped) {
    if (!msg.attemptId) return;
    const known = dlAttemptByFile[msg.fileId];
    const pend = dlBindPending[msg.fileId];
    if (pend && (!known ||
        String(known).includes('-want-'))) {
      // Unbound (or want-bound, real attempt not yet
      // announced): record by identity, settle on bind.
      pend.terminals.set(msg.attemptId, msg);
      return;
    }
    if (known && known !== msg.attemptId) return;
    dlSettleTerminal(msg);
    return;
  } else if (msg.attemptId) {
    // Round19 C2: unbound row — progress must not bind
    // first-seen (zombie) identity.
    if (dlBindPending[msg.fileId] &&
        (!dlAttemptByFile[msg.fileId] ||
         String(dlAttemptByFile[msg.fileId]).includes('-want-'))) {
      return;
    }
    // A zombie attempt's late progress must not overwrite
    // the live attempt: same-lifetime ids end in a seq.
    const known = dlAttemptByFile[msg.fileId];
    const seq = (id) => {
      const m = /-(\d+)$/.exec(String(id || ''));
      return m ? Number(m[1]) : null;
    };
    const knownSeq = seq(known), msgSeq = seq(msg.attemptId);
    const sameLifetime = known && msg.attemptId &&
      String(known).replace(/-\d+$/, '') ===
        String(msg.attemptId).replace(/-\d+$/, '');
    // Round18 C3: a zombie progress from an OLDER SW
    // lifetime (attempt id starts with its lifetime
    // timestamp) must not overwrite the live attempt —
    // it replaced dlAttemptByFile, so the live done was
    // then ignored as superseded. Same-lifetime older
    // seq is a zombie too. Ignore both entirely.
    const lifeAt = (id) => {
      const t = parseInt(String(id || '').split('-')[0], 36);
      return Number.isFinite(t) ? t : null;
    };
    if (known && !sameLifetime) {
      const knownLife = lifeAt(known), msgLife = lifeAt(msg.attemptId);
      if (knownLife !== null && msgLife !== null &&
          msgLife < knownLife) return;
    }
    if (known && sameLifetime && knownSeq !== null &&
        msgSeq !== null && msgSeq < knownSeq) return;
    if (!known || !sameLifetime || knownSeq === null ||
        msgSeq === null || msgSeq >= knownSeq) {
      dlAttemptByFile[msg.fileId] = msg.attemptId;
    }
  }
  const el = fileToGroup[msg.fileId] && $('model-status-' + fileToGroup[msg.fileId]);
  if (el && msg.total > 0) {
    const pct = Math.round(100 * msg.loaded / msg.total);
    el.innerHTML = `<span style="color:#58a6ff">${escapeHtml(ctMsg('downloading', [String(pct)]) || `downloading… ${pct}%`)} ` +
      `(${(msg.loaded / 1048576).toFixed(0)}/${(msg.total / 1048576).toFixed(0)} MB)</span>`;
  }
});

// ---- translated page cache ----
function fmtBytes(n) {
  n = Number(n) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1048576).toFixed(1)} MB`;
}

// Background round trip with a bounded wait, like the popup's
// bgMessage: a busy worker (Firefox WASM) must not hang the page or
// make stats lie as zero (audit L9). Resolves null on timeout/error.
function bgMessageTimeout(msg, timeoutMs = 15000) {
  // 15s = the connection-check timeout already used on this page.
  return Promise.race([
    chrome.runtime.sendMessage(msg).catch(() => null),
    new Promise(r => setTimeout(() => r(null), timeoutMs)),
  ]);
}

async function refreshCacheStats() {
  const r = await bgMessageTimeout({ type: 'ct/page-cache-stats' });
  if (!r || !r.ok) {
    $('cacheStats').textContent = ctMsg('pagecache_stats_unavailable') || 'Cache size unavailable';
    return;
  }
  $('cacheStats').textContent =
    ctMsg('pagecache_stats', [String(r.count), fmtBytes(r.bytes)]) ||
    `${r.count} images · ${fmtBytes(r.bytes)}`;
}

async function onClearCacheClick() {
  const btn = $('clearCache');
  btn.disabled = true;
  const old = btn.textContent;
  btn.textContent = ctMsg('pagecache_clearing') || 'Clearing…';
  try {
    const r = await bgMessageTimeout({ type: 'ct/clear-page-cache' });
    if (!r) {
      // Timed out, not necessarily failed: say unavailable and let
      // the stats refresh show the truth when the worker answers.
      $('cacheStats').textContent = ctMsg('pagecache_stats_unavailable') || 'Cache size unavailable';
      setTimeout(refreshCacheStats, 4000);
    } else if (r.ok) {
      $('cacheStats').textContent =
        ctMsg('pagecache_cleared', [String(r.count), fmtBytes(r.bytes)]) ||
        `Cache cleared (${r.count} images, ${fmtBytes(r.bytes)} freed)`;
      setTimeout(refreshCacheStats, 4000);
    } else {
      throw new Error((r && r.error) || 'unknown error');
    }
  } catch (e) {
    $('cacheStats').textContent = `✗ ${String((e && e.message) || e).slice(0, 100)}`;
  }
  btn.textContent = old;
  btn.disabled = false;
}

// 2.3.13/1.7.13: the diagnostic log, read straight from storage — NO
// background needed. After a Translate crash the background is dead, so
// the on-page panel can never appear and the log was unreachable. This
// reads the persisted diagTrace (last 2000 lines, survives a process kill)
// and the active-run records (which hold the fine stage each run died
// at) directly from chrome.storage.local, so the log is here even when
// the background is dead. No sendMessage anywhere in this path.
// totalLines: the full trace length, when trace is a slice (the latest-100
// copy). Omitted when trace is the whole log, as the display path calls it.
function formatDiagLog(trace, runs, totalLines, imageCount) {
  const lines = [];
  const runIds = runs ? Object.keys(runs) : [];
  if (runIds.length) {
    lines.push('--- runs in storage (stage = where each run died or stopped) ---');
    for (const id of runIds) {
      const r = runs[id] || {};
      const started = r.startedAt ? new Date(r.startedAt).toISOString() : 'unknown';
      const updated = r.updatedAt ? new Date(r.updatedAt).toISOString() : 'unknown';
      lines.push(id + ' stage ' + (r.stage || 'unknown') +
        (r.mlType ? ' ml=' + r.mlType : '') +
        ' resumes=' + (r.resumes || 0) + (r.degraded ? ' degraded' : '') +
        (r.auto != null ? ' auto=' + !!r.auto : '') +
        ' started ' + started + ' updated ' + updated + (r.url ? ' ' + r.url : ''));
    }
  } else {
    lines.push('--- no runs in storage ---');
  }
  const traceLines = Array.isArray(trace) ? trace : [];
  // Human-friendly (James, 2026-11-26): collapse consecutive identical
  // lines — a repeated line is shown once with a count. Display/copy
  // time only; the stored trace keeps every line, so nothing is lost.
  const collapsed = [];
  for (const l of traceLines) {
    const s = String(l);
    const last = collapsed[collapsed.length - 1];
    if (last && last.text === s) last.count++;
    else collapsed.push({ text: s, count: 1 });
  }
  let header = '--- diagnostic log (' +
    (imageCount != null ? 'latest ' + imageCount + ' image' + (imageCount === 1 ? '' : 's') + ', ' : '') +
    traceLines.length + ' lines';
  if (totalLines != null && totalLines > traceLines.length) header += ', latest ' + traceLines.length + ' of ' + totalLines;
  if (collapsed.length !== traceLines.length) header += ', ' + collapsed.length + ' shown (repeats collapsed)';
  header += ') ---';
  lines.push(header);
  for (const c of collapsed) lines.push(c.count > 1 ? c.text + ' (x' + c.count + ')' : c.text);
  return lines.join('\n');
}
async function refreshDiagLog() {
  const box = $('diagLog');
  if (!box) return;
  let text;
  try {
    const saved = await chrome.storage.local.get(['diagTrace', 'ct-active-runs']);
    text = formatDiagLog(saved['diagTrace'], saved['ct-active-runs']);
  } catch (e) {
    text = 'Could not read the log: ' + String((e && e.message) || e);
  }
  box.textContent = text;
}
// Shared clipboard write + button feedback for both diag-log copy buttons.
async function writeDiagLogToClipboard(text, btn, idleLabel) {
  const done = (t) => { if (btn) { btn.textContent = t; setTimeout(() => { btn.textContent = idleLabel; }, 1500); } };
  try {
    await navigator.clipboard.writeText(text);
    done('Copied');
  } catch {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      const copied = document.execCommand('copy');
      ta.remove();
      done(copied ? 'Copied' : 'Copy failed');
    } catch { done('Copy failed'); }
  }
}
// Log copy by picture (James, 2026-12-16): 1 image / 10 images instead
// of 100 / 2000 lines. A picture segment starts at its "Picture N:"
// line (main run) or "Pre-translate: picture" line, extended back over
// contiguous run-context lines (auto-start, run header, manual send).
// No markers in the log (old version): fall back to the whole log.
function diagLogLastImages(trace, count) {
  const lines = Array.isArray(trace) ? trace : [];
  const starts = [];
  lines.forEach((l, i) => {
    const s = String(l);
    // One attempt = one picture/page try. A failed manual send never
    // reaches a Picture line (Drive find miss, James 2026-12-27), so
    // anchoring only on Picture copied everything since the last
    // successful picture — hundreds of lines. Manual/Menu send and
    // auto starts are attempt anchors too.
    if (/Picture \d+:/.test(s) || /Pre-translate: picture /.test(s) ||
        /Manual send/.test(s) || /Auto-translate starting/.test(s)) {
      let j = i;
      while (j > 0 && /(Auto-translate|Manual send|Menu send|Run:|Run \(|Force-load|Pre-translate: (starting|next|target)|Auto-start)/.test(String(lines[j - 1]))) j--;
      if (!starts.length || starts[starts.length - 1] !== j) starts.push(j);
    }
  });
  if (!starts.length) return lines;
  return lines.slice(starts[Math.max(0, starts.length - count)]);
}
async function copyDiagLogImages(count, btn, idleLabel) {
  let text;
  try {
    const saved = await chrome.storage.local.get(['diagTrace', 'ct-active-runs']);
    const trace = Array.isArray(saved['diagTrace']) ? saved['diagTrace'] : [];
    text = formatDiagLog(diagLogLastImages(trace, count), saved['ct-active-runs'], trace.length, count);
  } catch {
    const shown = ($('diagLog') && $('diagLog').textContent) || '';
    text = diagLogLastImages(shown.split('\n'), count).join('\n');
  }
  return writeDiagLogToClipboard(text, btn, idleLabel);
}
// Settings page only — these buttons live inside #debugWrap and nowhere
// else. Debug section is English only (James is the only user), so the
// labels are hardcoded on purpose — no locale keys for debug text.
async function copyDiagLog() {
  return copyDiagLogImages(1, $('copyDiagLog'), 'Copy 1 image');
}
async function copyDiagLogFull() {
  return copyDiagLogImages(10, $('copyDiagLogFull'), 'Copy 10 images');
}
// Full copy (James, 2026-12-17): entire stored log (up to 2000 lines)
// + runs section, for sequence issues spanning more than 10 images.
async function copyDiagLogAll() {
  let text;
  try {
    const saved = await chrome.storage.local.get(['diagTrace', 'ct-active-runs']);
    text = formatDiagLog(saved['diagTrace'], saved['ct-active-runs']);
  } catch {
    text = ($('diagLog') && $('diagLog').textContent) || '';
  }
  return writeDiagLogToClipboard(text, $('copyDiagLogAll'), 'Copy all 2000 lines');
}

let refreshModelsSeq = 0;
let modelsBusyRetries = 0;
let modelsBusyTimer = null; // single pending busy-retry; focus/visibility refreshes must not stack timers
const isIosDevice = /iPhone|iPad|iPod/.test(navigator.userAgent || '') ||
  (/Macintosh/.test(navigator.userAgent || '') && navigator.maxTouchPoints > 1);
async function refreshModels() {
  if (modelsBusyTimer) { clearTimeout(modelsBusyTimer); modelsBusyTimer = null; }
  const seq = ++refreshModelsSeq;
  const r = await bgMessageTimeout({ type: 'ct/get-models' })
    .then(v => v || { ok: false });
  if (seq !== refreshModelsSeq) return; // a newer refresh already rendered
  const box = $('models');
  box.innerHTML = '';
  const dlAll = $('downloadAll');
  if (!r || !r.ok || !Array.isArray(r.models)) {
    // Busy (no answer / timeout) vs error (background answered with a
    // failure): busy auto-retries a few times; a real error shows at once.
    const isError = !!(r && r.error);
    if (!isError && modelsBusyRetries < 5) {
      modelsBusyRetries++;
      box.innerHTML = `<span style="color:#9a9aa0">${escapeHtml(ctMsg('models_busy_retrying') || 'Background is busy — retrying…')}</span>`;
      const retrySeq = seq;
      modelsBusyTimer = setTimeout(() => {
        modelsBusyTimer = null;
        if (retrySeq === refreshModelsSeq) refreshModels(); // stale timer never re-renders
      }, 2000 * modelsBusyRetries);
      return;
    }
    modelsBusyRetries = 0;
    const detail = (r && r.error) ? ` — ${r.error}` : '';
    const bgMsg = ctMsg('bg_unreachable') || 'could not reach background service';
    const bgHint = isIosDevice
      ? (ctMsg('models_ios_hint') || 'Keep this page open and tap Retry.')
      : (ctMsg('bg_unreachable_hint') || 'Try reloading the extension at about:debugging, then reopen this page.');
    box.innerHTML = `<span style="color:#f85149">${escapeHtml(bgMsg)}${escapeHtml(detail)}<br><span style="color:#9a9aa0;font-size:12px">${escapeHtml(bgHint)}</span></span>`;
    // Dead-button guard (UI-2): the button's handler is only assigned
    // below, after this early return — disable it and clear any stuck
    // "Downloading…" state so it can't sit enabled and do nothing.
    dlAll.dataset.busy = '';
    dlAll.disabled = true;
    return;
  }
  modelsBusyRetries = 0;
  // Download-all scope: a user-deleted optional group (Korean OCR)
  // stays deleted — only its own Download button (or selecting
  // Korean source) brings it back, not a Download-all for others.
  // Distil is debug-optional (round-8 C1): Download-all must not
  // resurrect a deleted Distil under non-ja — only its own group
  // Download button (or ja+test) fetches it.
  const missing = r.models.filter(g => !g.downloaded && !g.deletedOptOut && g.id !== 'ocr-distil');
  for (const g of r.models) for (const f of g.files) fileToGroup[f.id] = g.id;
  // Download one or more groups; progress arrives via ct/model-progress.
  // 2.4.29: one message starts every missing file through the same
  // download-all the install/watchdog/run triggers use — the button and
  // the auto triggers can no longer disagree. The per-file in-flight
  // bookkeeping stays here so the button busy state and dlDoneCheck
  // still work off the progress broadcasts.
  // 2.4.31 (R5): the groups ARE the scope — the message carries them,
  // so the per-file button starts only its own group. Before, the send
  // ignored its argument and always started every missing model.
  const downloadGroups = groups => {
    dlAll.dataset.busy = '1'; dlAll.disabled = true;
    dlAll.textContent = ctMsg('downloading_generic') || 'Downloading…';
    // 2.4.35 (Tier 1 item 23): only the files THIS click adds to
    // dlInFlight are this click's to prune. A file already in the set
    // (added by an earlier click, or a download started elsewhere) is
    // owned by that trigger — its done/error broadcast clears it.
    // Pruning it here would clear the button while it is still running.
    const added = [];
    for (const g of groups) for (const f of g.files) {
      if (!dlInFlight.has(f.id)) {
        added.push(f.id);
        // Round19 C2: this click owns the row — drop any
        // first-seen zombie identity and bind to the
        // attempt the reply names as started.
        delete dlAttemptByFile[f.id];
        dlBindPending[f.id] = { terminals: new Map() };
      }
      dlInFlight.add(f.id);
      delete dlErrors[f.id];
    }
    chrome.runtime.sendMessage({ type: 'ct/download-all-models', groups: groups.map(g => g.id) }).then(r => {
      // 2.4.35 (Tier 1 item 23): the worker returns the files it actually
      // started. Files already downloaded never start (they are not in
      // the worker's missing set) and emit no ct/model-progress broadcast,
      // so keeping them in dlInFlight left the button stuck on
      // "Downloading…" forever for a partially-downloaded group — prune
      // this click's additions down to the started list. Files the worker
      // skipped because they are already downloading elsewhere are in
      // neither started nor skippedGaveUp: they are pruned too, and their
      // own trigger's broadcast still updates the per-group status line.
      // 2.4.36 (L3): a missing started array is no evidence any of this
      // click's files started — treat it as an empty started list so this
      // click's additions are pruned instead of sticking the button
      // forever. The old code skipped pruning entirely when started was
      // absent (r null, or a reply without the array).
      const started = (r && Array.isArray(r.started)) ? new Set(r.started) : new Set();
      const startedAttempts =
        (r && r.startedAttempts && typeof r.startedAttempts === 'object')
          ? r.startedAttempts : {};
      for (const id of added) {
        if (!started.has(id)) {
          dlInFlight.delete(id);
          delete dlBindPending[id];
          delete dlAttemptByFile[id];
        } else if (startedAttempts[id]) {
          dlBindAttempt(id, startedAttempts[id]);
        } else {
          // No identity named (older worker): fall back
          // to first-seen progress binding.
          delete dlBindPending[id];
        }
      }
      // Never re-add a started id this click did not add. Such an id was
      // already in dlInFlight when this click ran, so if it is still there
      // it needs no re-add — and if it is gone, its done/error broadcast
      // already fired between the click and this reply (two Options pages,
      // or a scope this page did not list). Re-adding it resurrects a
      // finished download with no future broadcast to clear it, and the
      // button sticks on "Downloading…" again. The other page/trigger
      // that owns it tracks it in its own dlInFlight; this page must not
      // hold its button hostage to another page's download. (The old loop
      // re-added exactly the gone ids: it only added when
      // !dlInFlight.has(id) — i.e. precisely after the broadcast fired.)
      // 2.4.30 (A-D8): the worker reports the files the give-up still
      // blocks (a permanent 404 — the file is gone). Those never start,
      // so no progress event will ever arrive for them: clear them from
      // the in-flight set now or the button hangs on "Downloading…"
      // forever, and show the failure so the per-file Download button
      // below is the retry ("download failed — tap to retry").
      const skipped = (r && Array.isArray(r.skippedGaveUp)) ? r.skippedGaveUp : [];
      for (const s of skipped) {
        dlErrors[s.id] = s.reason || 'download failed — tap to retry';
        dlInFlight.delete(s.id);
        delete dlBindPending[s.id];
        delete dlAttemptByFile[s.id];
      }
      // Empty scope: nothing started and nothing skipped (zero files, or
      // every file already downloading elsewhere) — no broadcast will ever
      // arrive for this click, so check now. dlDoneCheck is a no-op while
      // anything is still in flight, so this cannot clear the button
      // early when real downloads are running.
      dlDoneCheck();
    }).catch(e => {
      // A send failure is surfaced like a download error so the UI never hangs.
      // Only this click's additions are cleared — a file already in flight
      // from an earlier click keeps its owner (see above).
      for (const id of added) {
        dlErrors[id] = 'sendMessage failed: ' + String((e && e.message) || e);
        dlInFlight.delete(id);
        delete dlBindPending[id];
        delete dlAttemptByFile[id];
      }
      dlDoneCheck();
    });
    // done/error broadcasts drive dlDoneCheck -> refreshModels per file.
  };
  // One button downloads everything that's missing.
  dlAll.disabled = !missing.length || dlAll.dataset.busy === '1';
  dlAll.textContent = dlAll.dataset.busy === '1' ? dlAll.textContent
    : missing.length ? (ctMsg('download_all_n', [String(missing.length)]) || `Download all models (${missing.length} remaining)`)
    : (ctMsg('all_downloaded') || 'All models downloaded ✓');
  dlAll.onclick = () => downloadGroups(missing);
  for (const g of r.models) {
    const div = document.createElement('div');
    div.className = 'model';
    const bytes = g.files.reduce((a, f) => a + (f.bytes || 0), 0);
    const bad = g.files.filter(f => f.downloaded && !f.bytesOk);
    const sizeStr = bytes ? (bytes / 1048576).toFixed(0) + ' MB' : '';
    let status = g.sizeMismatch
      ? `<span style="color:#f0b429">${escapeHtml(ctMsg('wrong_file', [bad.map(f => f.file).join(', ')]) || `⚠ wrong file cached (${bad.map(f => f.file).join(', ')}) — press Download below to fetch the correct one`)}</span>`
      : g.downloaded
        ? `<span style="color:#7ee787">${escapeHtml(sizeStr ? (ctMsg('downloaded', [sizeStr]) || `✓ downloaded (${sizeStr})`) : (ctMsg('downloaded_short') || '✓ downloaded'))}</span>`
        : `<span style="color:#f0b429">${escapeHtml(ctMsg('not_downloaded') || 'not downloaded')}</span>`;
    const dlErr = g.files.map(f => dlErrors[f.id]).filter(Boolean)[0];
    if (dlErr) status += `<br><span style="color:#f85149">✗ ${escapeHtml(plainModelError(dlErr))}</span>`;
    if (isIosDevice && (!g.downloaded || dlErr)) {
      status += `<br><span style="color:#9a9aa0">${escapeHtml(ctMsg('models_ios_hint') || '')}</span>`;
    }
    const label = (g.labelKey && ctMsg(g.labelKey)) || g.label;
    // No "required" badge: all three model groups are required.
    div.innerHTML = `<div><b>${escapeHtml(label)}</b><div id="model-status-${g.id}" style="color:#9a9aa0;font-size:12px">${status}</div></div>`;
    const btnBox = document.createElement('div');
    // A group with a download in flight gets no live Download/Delete
    // button on re-render (audit L9): the recreated enabled button
    // could start a second download, or delete files the running
    // download then resurrects.
    const groupBusy = g.files.some(f => dlInFlight.has(f.id));
    if (!g.downloaded || g.sizeMismatch) {
      const dl = document.createElement('button');
      dl.textContent = groupBusy
        ? (ctMsg('downloading_generic') || 'Downloading…')
        : dlErr
          ? (ctMsg('models_retry') || 'Retry')
          : ctMsg(g.sizeMismatch ? 'redownload' : 'download') || (g.sizeMismatch ? 'Re-download' : 'Download');
      dl.disabled = groupBusy;
      dl.onclick = () => { downloadGroups([g]); refreshModels(); };
      btnBox.appendChild(dl);
    }
    if (g.downloaded || g.present) {
      const b = document.createElement('button');
      b.textContent = ctMsg('delete') || 'Delete';
      b.disabled = groupBusy;
      b.onclick = async () => {
        await chrome.runtime.sendMessage({ type: 'ct/delete-model', id: g.id });
        refreshModels();
      };
      btnBox.appendChild(b);
    }
    div.appendChild(btnBox);
    box.appendChild(div);
  }
}

// 2.2.12: surface a load failure instead of leaving a blank form — the
// old bare call rejected silently when storage was unavailable, so the
// form never populated, formLoaded stayed false, and the Clear-cache
// button (bound inside load()) did nothing.
// Returning to Settings (focus/visible) refreshes model state — on iOS
// the background may have died and revived while this page was hidden.
try {
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshModels(); });
  window.addEventListener('focus', () => { refreshModels(); });
} catch {}
load().then(() => focusGeminiKeyFromHash()).catch(e => {
  const err = document.getElementById('error');
  if (err) err.textContent = 'Could not load settings: ' + String((e && e.message) || e).slice(0, 120);
  console.error('[ct] options load failed:', e);
});
ctApplyI18n();
// Section titles get an emoji in front (James, 2.4.21, approved from a
// preview). The emoji lives here in code, not in the locale strings:
// ctApplyI18n sets each h2's textContent from its locale, so an emoji put
// in the HTML would be wiped. Prepending after i18n keeps it in all
// languages, and a future icon change is one line here. Gear is NOT used:
// it already means Settings. The modal h2 (Gemini setup) has no
// id and is left alone.
const SECTION_EMOJIS = {
  siteSection: '🌐', langSection: '🗣️', engineSection: '🔄',
  automationSection: '🤖', proSection: '⭐', modelsSection: '🧠',
  cacheSection: '💾', aboutSection: 'ℹ️', debugSection: '🐛',
  diagSection: '📋',
};
for (const [id, emoji] of Object.entries(SECTION_EMOJIS)) {
  const h = document.getElementById(id);
  if (h && !h.textContent.startsWith(emoji)) h.textContent = emoji + ' ' + h.textContent;
}
// About this project: the "5 stars" button goes to this browser's store
// (Chrome Web Store on Chrome, AMO on Firefox). The HTML default is the
// Chrome URL, so a missed detection still lands somewhere useful.
try {
  const rate = document.getElementById('rateStore');
  if (rate) rate.href = storeUrlForFirefox(navigator.userAgent.includes('Firefox'));
} catch { /* link keeps its HTML default */ }
// Phone "Jump to" dropdown: scroll to the picked section, then reset.
const jumpTo = $('jumpTo');
if (jumpTo) jumpTo.addEventListener('change', e => {
  const t = e.target.value && document.getElementById(e.target.value);
  if (t) t.scrollIntoView({ behavior: scrollBehavior(), block: 'start' });
  e.target.value = '';
});
// Deep link: #models or #models-download scrolls to the models section.
// The download variant (first run) also pulses the "Download all" button.
if (location.hash === '#models' || location.hash === '#models-download') {
  document.getElementById('modelsSection')?.scrollIntoView();
  if (location.hash === '#models-download') {
    const dl = document.getElementById('downloadAll');
    if (dl) {
      dl.classList.add('pulse');
      const stop = () => dl.classList.remove('pulse');
      dl.addEventListener('click', stop, { once: true });
      setTimeout(stop, 15000);
    }
  }
}
document.title = `${ctMsg('appName') || 'Comic Translate 4 Free'} — ${ctMsg('options_title') || 'Settings'}`;
try {
  const v = chrome.runtime.getManifest().version;
  $('version').textContent = `v${v}`;
} catch { $('version').textContent = 'v' + BUILD; }
// Debug section: shown only while debug mode is on. The switch itself
// is the show/hide control — turn it off and the whole Debug section
// (and the on-page debug panel, which the background gates on the same
// setting) hides at once. Only clicking the version number 5 times
// turns it back on, so normal users never see it. The diagnostic log
// keeps recording either way (diagPush is not gated on debug mode).
function refreshDebugVisibility() {
  const on = !!($('debugMode') && $('debugMode').checked);
  const wrap = $('debugWrap'), nav = $('debugNavLink'), jump = $('debugJumpOpt');
  if (wrap) wrap.style.display = on ? '' : 'none';
  if (nav) nav.style.display = on ? '' : 'none';
  if (jump) jump.style.display = on ? '' : 'none';
  return on;
}
let versionClicks = [];
const versionEl = $('version');
if (versionEl) versionEl.addEventListener('click', async () => {
  const now = Date.now();
  versionClicks = [...versionClicks.filter(t => now - t < 2000), now];
  if (versionClicks.length >= 5) {
    versionClicks = [];
    // Turn debug mode on, so the Debug section shows at once.
    const dbg = $('debugMode');
    if (dbg && !dbg.checked) { dbg.checked = true; saveNow(); }
    refreshDebugVisibility();
  }
});
// Turning the switch off hides the section at once (the auto-save in
// the change list above persists the new value first).
const dbgEl = $('debugMode');
if (dbgEl) dbgEl.addEventListener('change', () => refreshDebugVisibility());
refreshDebugVisibility();
