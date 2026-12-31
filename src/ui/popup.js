// Popup: trigger runs, show progress, backend + language quick-switch, whitelist.
import { siteGrantOrigins, originAccessPatterns, displayHost, hostOf, isSiteAllowed, sanitizeHost, recordGrantOwners, clearMissingHostsForSite, revokeRemovedOrigins, writePendingSiteGrant, clearPendingSiteGrant, stopPendingSiteGrantHeartbeat, reconcilePendingSiteGrant, readPendingSiteGrants, pendingIntentSupersedesPopup, removeSiteGrant, siteRemovedAfterIntent, revokeGrantedAfterRemove, grantStatusOwnedBySite, MISSING_HOSTS_KEY, missingHostsForSite, isCrossHostPrivateHost, awaitPendingSiteGrantWrite } from '../shared/site-access.js';
import { NATIVE_LANGS as LANGS, TARGET_LANGS, getSettings, updateSettings as writeSettings } from '../shared/settings.js';
import { PRO_FREE_DAILY_LIMIT, DODO_CHECKOUT_URL, getProUsageCount, proIsActive } from '../shared/pro.js';
import { PROMO_CALENDAR, getActivePromo } from '../shared/promo.js';
const $ = id => document.getElementById(id);
// Escape for innerHTML interpolation (hostnames are DNS-safe, but explicit).
const escHtml = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// Stage labels come from i18n (stage_* keys), English fallback if missing.
const STAGE_LABEL = {
  idle: 'idle', capture: 'Capturing page…', detect: 'Detecting bubbles & text…',
  blocks: 'Assembling text blocks…', ocr: 'Reading text (OCR)…', mask: 'Building masks…',
  inpaint: 'Inpainting…', translate: 'Translating…', render: 'Rendering…',
  downloading: 'Downloading models…',
  done: 'Done', cancelled: 'Cancelled', error: 'Error',
};
for (const k of Object.keys(STAGE_LABEL)) {
  const m = ctMsg('stage_' + k);
  if (m) STAGE_LABEL[k] = m;
}

let currentHost = null;
// Round12 B1: markers written by THIS popup session's Allow
// click are never reconciled here (their prompt may still be
// open); only a previous session's marker is settled on open.
const popupOpenedAt = Date.now();
// Whitelist state as last rendered by refreshSite (null = not known
// yet). The Translate handler reads it synchronously: a grant prompt
// must never fire for a site that is not allowed (audit M11).
let currentSiteAllowed = null;

function setStatus(s) {
  $('status').textContent = s || '';
}

function setProgress(p) {
  const pct = Math.round((p || 0) * 100);
  $('progress').style.width = pct + '%';
  $('progressBar').setAttribute('aria-valuenow', String(pct));
}

// Two buttons: "Translate this page" starts a run, "Cancel" stops one.
// Translate is disabled while a run is in flight; Cancel is disabled
// when idle — so a second run can't start and there's nothing to cancel.
// Translate is also disabled while the required models are still
// downloading (2.3.14): auto-download fetches them in the background, so
// the button just waits — no jump to the Models section.
// The master switch (off) disables both buttons too: Translate cannot
// start a run, and Cancel has nothing to stop (flipping off already
// cancelled this tab's run). See computeButtonState's 4th argument.
// One tab at a time (2.3.85, James): the buttons depend on WHERE the run
// is, not just whether one exists. ownRunning = a foreground run on this
// tab; otherRunning = a foreground run on another tab (pre-translate never
// counts — it is a background job). Translate is disabled while either
// runs; Cancel is enabled while either runs, and reads "Cancel other tab"
// when the only run is elsewhere.
let ownRunning = false;
let otherRunning = false;
// A Translate click is between the click and the worker's reply
// (audit M22): the button disables at once, so a double-click cannot
// send two ct/translate-page messages before any progress returns.
let translateStarting = false;
let extensionOn = true; // master switch (popup header): default on, matches DEFAULT_SETTINGS
let modelsReady = null; // unknown until the first check returns: Translate is held disabled while unknown (2.4.30 D6), and fails open only if the check never completes (background unreachable — the run's own model-ready gate is the backstop)
// Pure button state, so the harness can test it without a DOM:
// returns {translateDisabled, cancelDisabled, cancelLabelKey}.
// extensionOn (4th arg, default true) is the master switch: off disables
// both buttons. The default keeps older 3-arg callers working.
function computeButtonState(own, other, modelsOk, extensionOn = true, starting = false) {
  return {
    translateDisabled: !!(own || other || !modelsOk || !extensionOn || starting),
    cancelDisabled: !(own || other) || !extensionOn,
    cancelLabelKey: (!own && other) ? 'cancel_other_tab' : 'cancel',
  };
}
function applyButtons() {
  const s = computeButtonState(ownRunning, otherRunning, modelsReady, extensionOn, translateStarting);
  $('translateBtn').disabled = s.translateDisabled;
  $('cancelBtn').disabled = s.cancelDisabled;
  $('cancelBtn').textContent = ctMsg(s.cancelLabelKey) ||
    (s.cancelLabelKey === 'cancel_other_tab' ? 'Cancel other tab' : 'Cancel');
}
// Master switch state: the header switch, the buttons, and the status line
// all follow it. Called from refreshSettings (init + storage sync) and
// from the switch handler. When off, the status says so at once — the 3s
// tick's refreshStatus would otherwise leave the stage label up.
function applyExtensionState(on) {
  extensionOn = !!on;
  const sw = $('masterSwitch');
  if (sw) { sw.checked = extensionOn; sw.disabled = false; }
  applyButtons();
  if (!extensionOn) setStatus(ctMsg('extension_off') || 'Extension off');
  // Flipped back on (here or in another context): the "Extension off"
  // line must not linger until the next 3s tick (audit L8).
  else if ($('status').textContent === (ctMsg('extension_off') || 'Extension off')) {
    setStatus('');
    refreshStatus().catch(() => {});
  }
}
// One-tab state, from the background (authoritative): which tab, if any,
// has a foreground run.
function setRunState(own, other) {
  ownRunning = !!own;
  otherRunning = !!other;
  applyButtons();
}

// The popup belongs to the tab it opened on: cache its id once, so the run
// state can tell "my tab's run" from "another tab's run" (2.3.85).
let popupTabId = null;
async function refreshPopupTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => [null]);
  popupTabId = tab ? tab.id : null;
}

// Model gate (2.3.14): ask the background which model groups are
// downloaded. Unknown (background unreachable) leaves the button alone —
// the run's own model-ready gate waits for the models instead.
let modelsReadySeq = 0;
async function refreshModelsReady() {
  const seq = ++modelsReadySeq;
  const r = await bgMessage({ type: 'ct/get-models' });
  if (seq !== modelsReadySeq) return; // a newer check already answered
  if (!r || !r.ok || !Array.isArray(r.models)) {
    // Background unreachable (or an old background): the first check never
    // completes, so fail open — the button must not stay disabled forever.
    // The run's own model-ready gate is the backstop. Once a check has
    // returned, an unreachable tick keeps the last known value.
    if (modelsReady === null) { modelsReady = true; applyButtons(); }
    return;
  }
  // The Distil OCR group is an optional debug test with a Baberu
  // fallback (audit M27): its download must never gate Translate.
  // Korean OCR (optional) gates only when requiredForRun (explicit
  // Korean source; under auto Baberu is the fallback, so a missing
  // Hayai never disables Translate); its row is always in Settings.
  const required = r.models.filter(g => g.id !== 'ocr-distil' && g.requiredForRun !== false);
  const ready = required.every(g => g.downloaded && !g.sizeMismatch);
  if (ready === modelsReady) return;
  modelsReady = ready;
  applyButtons();
  if (!ready) {
    // 2.4.30: name the missing/failed model instead of the generic line —
    // a download that failed (e.g. inpaint, network/CORS) otherwise looks
    // identical to a healthy download in progress. The appended file ids
    // and error text are data, not UI strings.
    const missing = [];
    for (const g of required) for (const f of (g.files || [])) if (!f.downloaded) missing.push(f.id);
    const errs = (r.errors && typeof r.errors === 'object') ? r.errors : {};
    const detail = missing.map(id => errs[id] ? id + ': ' + String(errs[id]).slice(0, 100) : id).join('; ');
    setStatus((ctMsg('models_downloading_auto') || 'Models are downloading automatically') + (detail ? ' — ' + detail : ''));
  }
}

function fillLangs() {
  const autoLabel = ctMsg('source_auto') || 'Auto-detect';
  $('sourceLang').innerHTML = [`<option value="auto">${escHtml(autoLabel)}</option>`,
    ...LANGS.map(([c, n]) => `<option value="${escHtml(c)}">${escHtml(ctLangName(c, n))}</option>`)].join('');
  $('targetLang').innerHTML = TARGET_LANGS.map(([c, n]) => `<option value="${escHtml(c)}">${escHtml(ctLangName(c, n))}</option>`).join('');
}

// Last value storage is known to hold, per dropdown — the revert
// target when a save fails (audit L7). Updated by refreshSettings
// and by every successful save.
const lastSavedControl = {};
const saveControlSeq = {};
async function saveControl(key, el) {
  markDirty(key);
  const value = el.value;
  // Sequence per control (reaudit LOW): two quick changes raced —
  // the first save failing after the second pick reverted the
  // dropdown over the newer value. Only the latest save for a
  // control may revert it, and only while it still shows the
  // failed value.
  const seq = (saveControlSeq[key] = (saveControlSeq[key] || 0) + 1);
  // writeSettings rejects on a storage failure (2.4.35 Tier 1):
  // surface it AND revert the dropdown, so it never shows a value
  // the worker is not using.
  const settingsKey = key === 'backend' ? 'translationBackend' : key;
  try {
    await writeSettings({ [settingsKey]: value });
    if (saveControlSeq[key] === seq) lastSavedControl[key] = value;
    return true;
  } catch (e) {
    $('error').textContent = 'Could not save settings: ' + String((e && e.message) || e).slice(0, 100);
    if (saveControlSeq[key] === seq && el.value === value
        && lastSavedControl[key] != null) el.value = lastSavedControl[key];
    return false;
  }
}

// Gemini picked with no API key: jump to Settings, key field
// highlighted + setup steps shown (James, 2026-12-17). Selection is
// saved first and stays Gemini. Reuse an already-open Settings tab
// (set its hash so options.js runs the highlight) instead of
// spawning duplicates; openOptionsPage cannot carry the hash.
async function openGeminiKeySettings() {
  const url = chrome.runtime.getURL('src/ui/options.html#gemini-key');
  try {
    const tabs = await chrome.tabs.query({ url: chrome.runtime.getURL('src/ui/options.html') + '*' });
    if (tabs && tabs.length) {
      const t = tabs[0];
      await chrome.tabs.update(t.id, { active: true, url });
      if (t.windowId != null && chrome.windows) await chrome.windows.update(t.windowId, { focused: true }).catch(() => {});
      return;
    }
  } catch { /* fall through to create */ }
  await chrome.tabs.create({ url }).catch(() => chrome.runtime.openOptionsPage());
}

// All popup settings writes go through this chain. Concurrent
// read-modify-write cycles would otherwise clobber each other: two quick
// dropdown changes → the second get() returns pre-first-set() state → the
// first change is silently lost ("needs multiple tries").

let lastStatus = null;

// ---- init race guards ----
// refreshSettings() is async and can finish AFTER the user has already used a
// control. Two hazards:
//  1. A dropdown the user already changed: re-setting .value from the stale
//     storage read snaps their pick back ("needs 2 tries").
//  2. A control the user is interacting with right now (focused / dropdown
//     open): re-setting its value mid-interaction disrupts the native widget.
// During init the user's value wins; after init, storage wins (cross-page
// sync). A focused control is never stomped.
let initDone = false;
const initDirty = new Set();
function markDirty(id) { if (!initDone) initDirty.add(id); }
function keepUserValue(id) {
  const el = $(id);
  return (!initDone && initDirty.has(id)) || (el && document.activeElement === el);
}
// The background thread can be unresponsive while a pipeline runs — on
// Firefox, WASM inpaint blocks the background page's main thread, so a
// sendMessage may not resolve for tens of seconds. Time out fast so the
// popup stays usable; the 3s interval retries.
function bgMessage(msg, timeoutMs = 2500) {
  return Promise.race([
    chrome.runtime.sendMessage(msg).catch(() => null),
    new Promise(r => setTimeout(() => r(null), timeoutMs)),
  ]);
}
async function refreshStatus() {
  const st = await bgMessage({ type: 'ct/get-status', ...(popupTabId != null ? { tabId: popupTabId } : {}) });
  if (st && st.ok && st.status && typeof st.status === 'object') {
    const s = st.status;
    lastStatus = s;
    // Master switch off: the status says so, not the stage label — the
    // 3s tick would otherwise wipe "Extension off" back to "idle".
    if (!extensionOn) setStatus(ctMsg('extension_off') || 'Extension off');
    else {
      setStatus(STAGE_LABEL[s.stage] || s.stage);
      // While models are still downloading, the status says so — the 3s
      // tick must not wipe it back to the idle stage label. Only when we
      // positively know models are missing (not while the check is still
      // unknown — modelsReady === null).
      if (modelsReady === false) setStatus(ctMsg('models_downloading_auto') || 'Models are downloading automatically');
    }
    setProgress(s.progress);
    // Never wipe an error here: a failed click shows its error via the
    // message response just before this refresh runs. Only ever set.
    if (s.error) $('error').textContent = s.error;
    const isRunning = s.stage && !['done', 'idle', 'error', 'cancelled'].includes(s.stage);
    // Authoritative one-tab state from the background; fall back to the
    // stage-derived flag when the background predates it.
    const own = (st.ownTabRunning !== undefined) ? st.ownTabRunning : isRunning;
    setRunState(own, !!st.otherTabRunning);
  }
}

async function refreshSettings() {
  // Round12 B1: settle a previous popup session's pending
  // Allow first (its popup may have died with the permission
  // prompt): decline rolls the optimistic whitelist add back,
  // grant records the provenance the dead popup never did.
  // Age guard = this session's age, so a marker this session
  // just wrote (prompt still open) is left alone. Settings
  // are read after, so the site row shows the settled state.
  try {
    const settled = await reconcilePendingSiteGrant(Date.now() - popupOpenedAt + 1);
    if (settled && settled.action === 'rolled-back') {
      $('error').textContent = 'Access declined — site not allowed. Tap Allow again to grant this site and its picture hosts.';
    }
  } catch { /* background unreachable — next open retries */ }
  let settings;
  try {
    settings = await getSettings();
  } catch (e) {
    // Storage unreadable: say so, and finish init so the controls are
    // not stuck in init-race mode forever (audit L8). The storage
    // listener re-runs this when settings next change.
    $('error').textContent = 'Could not load settings: ' + String((e && e.message) || e).slice(0, 100);
    initDone = true;
    return;
  }
  // Reconcile the allow-all-sites flag with the real <all_urls> permission.
  // The permission prompt steals focus and can close the popup, killing this
  // JS context before permissions.request() resolves — the grant then never
  // reaches storage, so the checkbox looks off on the next open even though
  // the permission was granted (the "needs multiple tries" bug). The
  // permission itself is the source of truth; fix storage to match it.
  // The write below only fires on mismatch, so the storage.onChanged echo
  // re-running refreshSettings() terminates after one extra pass.
  try {
    const has = await chrome.permissions.contains({ origins: ['<all_urls>'] });
    if (settings && settings.allowAllSites && !has) { // grant alone never turns allow-all on
      // 2.4.36 H3: route through the popup's own settings write chain
      // (updateSettings, imported as writeSettings — same path options.js
      // uses) instead of a raw whole-object set. The chain re-reads
      // fresh at write time and serialises with the popup's other
      // writes, so a Pro activation landing between this read and the
      // write is not clobbered. A failed write is surfaced on the
      // popup's error line instead of being swallowed by the catch
      // below (a permissions failure still leaves storage alone).
      try {
        await writeSettings({ allowAllSites: has });
      } catch (e) {
        $('error').textContent = 'Could not save settings: ' + String((e && e.message) || e).slice(0, 100);
      }
    }
  } catch { /* permissions API unavailable — leave storage alone */ }
  if (settings) {
    // Never stomp a control the user already set or is using (see the init
    // race guards above): during init their pick wins, and a focused control
    // keeps its value so an open dropdown isn't disrupted mid-interaction.
    if (!keepUserValue('backend') && settings.translationBackend) $('backend').value =
      settings.translationBackend === 'local-llm' ? 'google' : settings.translationBackend;
    if (!keepUserValue('sourceLang') && settings.sourceLang) $('sourceLang').value = settings.sourceLang;
    if (!keepUserValue('targetLang')) {
      if (settings.targetLang && TARGET_LANGS.some(([c]) => c === settings.targetLang)) $('targetLang').value = settings.targetLang;
      else $('targetLang').value = 'en';
    }
    if (!keepUserValue('backend')) lastSavedControl.backend = $('backend').value;
    if (!keepUserValue('sourceLang')) lastSavedControl.sourceLang = $('sourceLang').value;
    if (!keepUserValue('targetLang')) lastSavedControl.targetLang = $('targetLang').value;
    // Master switch: never stomp a flip the user just made or is making
    // (same init race guards as the dropdowns above). A stored value is
    // always present (getSettings merges defaults); absent means on.
    if (!keepUserValue('masterSwitch')) applyExtensionState(settings.extensionEnabled !== false);
  }
  initDone = true;
  await refreshSite(settings || {});
}

// Pro (freemium) status line: free usage today, or Pro. The link opens
// Settings (Pro section) — or the Dodo checkout once James sets it up.
async function refreshPro() {
  const statusEl = $('proStatus'), linkEl = $('proLink'), rowEl = $('proRow');
  if (!statusEl) return;
  const settings = await getSettings().catch(() => ({}));
  const active = proIsActive(settings);
  if (active) {
    // Subscribed: hide the whole Pro row — no usage line, no Get Pro.
    if (rowEl) rowEl.style.display = 'none';
    return;
  }
  if (rowEl) rowEl.style.display = '';
  const used = await getProUsageCount();
  statusEl.textContent = ctMsg('pro_free_usage', [String(used), String(PRO_FREE_DAILY_LIMIT)]) || 'Free: ' + used + ' / ' + PRO_FREE_DAILY_LIMIT + ' auto images today';
  if (linkEl) {
    linkEl.style.display = '';
    linkEl.onclick = e => {
      e.preventDefault();
      if (DODO_CHECKOUT_URL && !DODO_CHECKOUT_URL.startsWith('REPLACE')) chrome.tabs.create({ url: DODO_CHECKOUT_URL });
      else chrome.runtime.openOptionsPage();
    };
  }
}

// Promo banner (2.4.14, 2.4.15, auto-switch 2.4.22): the promo live
// right now, picked from the calendar in src/shared/promo.js. Shows to
// ALL users (free and Pro) while a promo is live (begin <= now < end,
// local time), so it launches by itself at begin and retires by itself
// at end, with no manual switch. Between promos the banner hides. The
// text comes from the promo_* locale keys, with the code and discount
// from the active promo ($1).
let promoCopyFailedCode = null;
async function refreshPromo() {
  const banner = $('promoBanner'), btn = $('promoBtn');
  if (!banner) return;
  const promo = getActivePromo(PROMO_CALENDAR, new Date());
  if (!promo) { banner.style.display = 'none'; return; }
  const title = $('promoTitle'), body = $('promoBody');
  // 2.4.20: the icon comes from the promo config (promo.icon), not the
  // locale string, so each sale gets its own icon. The locale title key
  // (promo.titleKey) has no icon; the config icon is prepended here.
  if (title) {
    const t = ctMsg(promo.titleKey, [String(promo.discount)]);
    if (t) title.textContent = (promo.icon ? promo.icon + ' ' : '') + t;
  }
  if (body) body.textContent = ctMsg('promo_body', [promo.code]) || body.textContent;
  if (btn) btn.textContent = ctMsg('promo_button', [String(promo.discount)]) || btn.textContent;
  banner.style.display = '';
  if (btn) {
    // A failed copy must not send the user to checkout believing the
    // code is on their clipboard (audit L11): the first click shows
    // the code on the button, the second click opens checkout. The
    // state lives outside refreshPromo — the 3s tick rebinds onclick
    // and would otherwise wipe the message and reset the click.
    if (promoCopyFailedCode === promo.code) {
      btn.textContent = ctMsg('promo_copy_failed', [promo.code]) ||
        `Copy failed — code: ${promo.code}. Click again to open checkout.`;
    }
    btn.onclick = async () => {
      if (promoCopyFailedCode !== promo.code) {
        let copied = false;
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            await navigator.clipboard.writeText(promo.code);
            copied = true;
          } else {
            const ta = document.createElement('textarea');
            ta.value = promo.code;
            ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0;';
            document.body.appendChild(ta);
            ta.select();
            copied = document.execCommand('copy');
            document.body.removeChild(ta);
          }
        } catch { copied = false; }
        if (!copied) {
          promoCopyFailedCode = promo.code;
          btn.textContent = ctMsg('promo_copy_failed', [promo.code]) ||
            `Copy failed — code: ${promo.code}. Click again to open checkout.`;
          return;
        }
      }
      if (DODO_CHECKOUT_URL && !DODO_CHECKOUT_URL.startsWith('REPLACE')) chrome.tabs.create({ url: DODO_CHECKOUT_URL });
      else chrome.runtime.openOptionsPage();
    };
  }
}

// Full refresh: status + settings. Status runs FIRST: refreshSite()
// (called from refreshSettings) reads lastStatus for the grant row, so
// the status must be fetched before the settings load (UI-6). bgMessage
// times out in 2.5s, so a hung background can't stall this long.
// The 3s interval also re-runs the cheap Pro/promo reads (UI-5) —
// rewriting the settings dropdowns on every tick stomps the user's
// in-progress selection (the open language list collapses), so settings
// controls update only here, at init, and on real storage changes.
async function refresh() {
  await refreshStatus().catch(() => {});
  await Promise.all([
    refreshSettings().catch(() => {}),
    refreshPro().catch(() => {}),
    refreshPromo().catch(() => {}),
  ]);
}

// The pictures often live on CDN hosts different from the page host; without
// permission for them the extension can't download the pictures' pixels.
// cachedImageHosts is filled in (best effort) when the popup opens, so the
// click handler below can build the full origin list SYNCHRONOUSLY — Firefox
// expires the click's user gesture across awaits, and permissions.request()
// called after an await silently does nothing. It is a LIST, not one host:
// a page's pictures can span several hosts/CDNs, and the grant must cover
// all of them — the background-tab fallback injects into a tab on the
// picture's host, so a host missing from the grant fails there with
// "Missing host permission for the tab".
// Self-contained: serialized into every frame by scripting.executeScript
// (activeTab from opening the popup, or an existing host grant), so the
// FIRST Allow click already knows every eligible picture host on
// the page — eligible img/picture sources, srcset/data-*, shadow DOM.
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
let cachedImageHosts = [];
let cachedImageHostSchemes = new Map(); // host -> Set of picture schemes on this page (round8 B2)
// A granted `*://host/*` satisfies the query, but be lenient like
// hasHostAccess in the service worker: scheme-specific grants count too.
// Collector entries are scheme://host (round8 B2); older content
// scripts return bare hosts (scheme unknown). Parse + validate:
// content strings are not trusted hostnames (audit M11).
function parseSchemeHostEntry(entry) {
  const m = /^(https?):\/\/(.+)$/i.exec(String(entry || '').trim());
  const h = sanitizeHost(m ? m[2] : entry);
  return h ? { host: h, scheme: m ? m[1].toLowerCase() : '' } : null;
}
async function hasOriginAccess(host, schemes) {
  // Round8 B2 scheme-aware: a wrong-scheme grant does not cover
  // this page/picture. schemes = one scheme or every scheme the
  // host's pictures use (each must be covered); absent = legacy
  // any-scheme (legacy recorded hosts carry no scheme).
  const list = (Array.isArray(schemes) ? schemes : [schemes])
    .map(x => String(x || '').replace(/:$/, '').toLowerCase())
    .filter(x => x === 'http' || x === 'https');
  for (const sch of (list.length ? list : [''])) {
    let has = false;
    for (const p of originAccessPatterns(host, sch)) {
      if (await chrome.permissions.contains({ origins: [p] }).catch(() => false)) { has = true; break; }
    }
    if (!has) return false;
  }
  return true;
}
function requestSiteAccessNow(host, kind) {
  // Allow this site = this site + its related picture hosts only
  // (James, 2026-12-30). cachedImageHosts are the picture hosts
  // discovered on this page; siteGrantOrigins adds related
  // subdomains and known hosts (nhentai i1-i4, Drive lh3). Never
  // <all_urls> for a per-site allow. A new related host found later
  // prompts for that host only via the grant row / pill / gate.
  const requestedHosts = [...cachedImageHosts];
  const unique = siteGrantOrigins(host, requestedHosts);
  if (!unique.length) return Promise.resolve(false);
  // Synchronous, before permissions.request: persist the
  // pending-grant marker for EVERY entry point (round13 B3 —
  // grant row / Translate prompts kill this popup too, and a
  // grant that lands then lost its provenance as an orphan).
  // Kind names the intent reconcile settles if this popup
  // dies: 'popup-allow' (optimistic entry, decline rolls
  // back) vs 'grant' (already allowed, decline changes
  // nothing). The Allow handler clears its marker after its
  // own rollback/keep; a 'grant' marker is cleared here once
  // provenance is recorded (or the decline is known).
  const markerKind = kind === 'popup-allow' ? 'popup-allow' : 'grant';
  // Round14 B3: keep this intent's token — clearing by host
  // alone killed a newer same-host intent of another kind.
  const markerAt = Date.now();
  const markerToken = writePendingSiteGrant(host, unique, requestedHosts, markerKind);
  if (chrome.permissions && chrome.permissions.request) {
    // Round19 B1: request SYNCHRONOUSLY in the click
    // turn — awaiting the marker write first burned
    // Firefox's transient activation and the prompt
    // never fired. The marker write was initiated
    // above (click-time snapshot stamped); the resolver
    // queue-settles below before deciding anything.
    let requestP;
    try {
      requestP = chrome.permissions.request({ origins: unique });
    } catch { requestP = Promise.resolve(false); }
    const req = Promise.resolve(requestP)
      .catch(() => false)
      .then(async granted => {
        stopPendingSiteGrantHeartbeat(markerToken);
        await awaitPendingSiteGrantWrite(markerToken);
        // Round15 B3: removed while the prompt was open —
        // record nothing for a site the user just removed.
        if (granted && await siteRemovedAfterIntent(host, markerAt)) {
          // Round17 B: the Allow landed after the remove —
          // revoke what it newly granted, not just record
          // nothing (orphan permission).
          await revokeGrantedAfterRemove(
            host, unique, markerAt, markerToken,
            { justAnswered: true }).catch(() => {});
          await clearPendingSiteGrant(host, markerToken).catch(() => {});
          return false;
        }
        if (granted) {
          const recorded = await recordGrantOwners(
            unique, 'site:' + host, { host, intentAt: markerAt });
          if (recorded === false) {
            // Removed while the record queued (round17 B).
            await revokeGrantedAfterRemove(
              host, unique, markerAt, markerToken,
              { justAnswered: true }).catch(() => {});
            if (markerKind === 'grant') {
              await clearPendingSiteGrant(host, markerToken)
                .catch(() => {});
            }
            return false;
          }
          // Granted hosts are no longer missing for this site.
          // Serialized through the background grant store
          // (round12 B3), never a direct storage rewrite here.
          await clearMissingHostsForSite(host, requestedHosts).catch(() => {});
        }
        if (markerKind === 'grant') {
          await clearPendingSiteGrant(host, markerToken).catch(() => {});
        }
        return granted;
      });
    req.markerToken = markerToken;
    req.origins = unique;
    req.markerAt = markerAt;
    return req;
  }
  stopPendingSiteGrantHeartbeat(markerToken);
  if (markerKind === 'grant') clearPendingSiteGrant(host, markerToken).catch(() => {});
  const noReq = Promise.resolve(false);
  noReq.markerToken = markerToken;
  return noReq;
}

// Give a removed site's host permission back (audit M10): revoke the
// granted patterns provably owned by the removed entries (recorded
// provenance — page + picture-CDN grants), keeping any pattern a
// remaining entry still needs (reaudit UI-1). Failure is shown,
// never silent, and never undoes the whitelist removal itself.
async function revokeRemovedSiteOrigins(removed, remaining) {
  if (!removed.length || !chrome.permissions || !chrome.permissions.getAll) return;
  try {
    // Provenance + never-revoke sets (reaudit UI-1): manifest
    // required patterns and the LM Studio grant are not site grants
    // even when their host matches a removed entry.
    let lmPatterns = [];
    try {
      const st = await getSettings();
      const u = new URL((st && st.lmStudioUrl) || '');
      if (u.protocol === 'http:' || u.protocol === 'https:') {
        lmPatterns = [`${u.protocol}//${u.hostname}/*`];
      }
    } catch { /* no LM URL configured */ }
    // Decision + remove + forget as one serialized background
    // op (round12 B3): a concurrent grant's owner record can
    // no longer be lost between the read and the forget.
    await revokeRemovedOrigins(removed, remaining, {
      manifestOrigins: (chrome.runtime.getManifest() || {}).host_permissions || [],
      protectedPatterns: lmPatterns,
    });
  } catch (e) {
    $('error').textContent = ctMsg('site_revoke_failed') ||
      'Site removed, but revoking its browser access failed: ' + String((e && e.message) || e).slice(0, 100);
  }
}

let refreshSiteSeq = 0;
async function refreshSite(settings) {
  // Sequence guard (reaudit LOW): overlapping refreshes could land
  // out of order, leaving currentSiteAllowed / btn.onclick from a
  // stale pass (grant prompt for a site just disallowed elsewhere).
  // Only the latest refresh may mutate popup state.
  const seq = ++refreshSiteSeq;
  const stale = () => seq !== refreshSiteSeq;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => [null]);
  if (stale()) return;
  const host = tab ? hostOf(tab.url) : null;
  currentHost = host;
  // Learn the page pictures' hosts now (not on click) so the grant click can
  // request them without any awaits first — pictures often live on CDN hosts
  // different from the page host, and the pipeline's download tier (plus the
  // background-tab fallback, which injects into a tab on the picture's host)
  // needs permission for them. Awaited here: this is popup-open time, not a
  // click gesture, so awaits are fine. Prefer the full host list; fall back
  // to the single main picture's host if the list message is unavailable.
  // Also merge in the hosts the worker recorded as failing with "Missing
  // host permission for the tab" (ct-missing-hosts): the content-script
  // list alone can miss them (old content script in the tab, or a host that
  // only appears on a later picture), and a run that partly succeeds never
  // sets lastStatus.grantHost — without this the popup never offers the
  // grant and those pictures keep failing.
  // Collect into a LOCAL list and publish only if still the latest
  // refresh: clearing/overwriting cachedImageHosts here let a slow
  // stale refresh truncate the newer refresh's full grant list
  // (its stale check ran only after the overwrites).
  let foundHosts = [];
  const foundSchemes = new Map(); // host -> Set of picture schemes (round8 B2)
  const addFoundEntries = (entries) => {
    for (const e of entries || []) {
      const parsed = parseSchemeHostEntry(e);
      if (!parsed || parsed.host === host || isCrossHostPrivateHost(parsed.host, host)) continue;
      if (!foundHosts.includes(parsed.host)) foundHosts.push(parsed.host);
      if (parsed.scheme) {
        if (!foundSchemes.has(parsed.host)) foundSchemes.set(parsed.host, new Set());
        foundSchemes.get(parsed.host).add(parsed.scheme);
      }
    }
  };
  if (tab && tab.id != null) {
    try {
      // All frames first (activeTab/host grant): one Allow = every
      // findable host, requested together in one permissions.request.
      const frames = await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, func: collectPageHostsInFrame, args: [settings.minImageSize] }).catch(() => null);
      if (Array.isArray(frames)) {
        const found = frames.flatMap(f => Array.isArray(f && f.result) ? f.result : []);
        addFoundEntries(found);
      }
    } catch { /* no activeTab/grant yet — content message below */ }
    try {
      const r = await chrome.tabs.sendMessage(tab.id, { type: 'ct/list-image-hosts', minImageSize: settings.minImageSize }, { frameId: 0 }).catch(() => null);
      if (r && r.ok && Array.isArray(r.hosts)) {
        addFoundEntries(r.hosts);
      }
    } catch { /* content script not injected yet — page host is enough to try */ }
    if (!foundHosts.length) {
      try {
        const r = await chrome.tabs.sendMessage(tab.id, { type: 'ct/find-image', minImageSize: settings.minImageSize }, { frameId: 0 }).catch(() => null);
        const src = r && r.image && r.image.src;
        if (src && /^https?:\/\//i.test(src)) {
          const ih = new URL(src).hostname.toLowerCase();
          if (ih && ih !== host && !isCrossHostPrivateHost(ih, host)) {
            foundHosts = [ih];
            foundSchemes.set(ih, new Set([new URL(src).protocol.replace(':', '')]));
          }
        }
      } catch { /* content script not injected yet — page host is enough to try */ }
    }
  }
  if (stale()) return; // a newer refresh owns cachedImageHosts now
  cachedImageHosts = foundHosts;
  cachedImageHostSchemes = foundSchemes;
  // Round9 B2: recorded/grant entries carry their scheme
  // ('http://cdn…'). Merge host AND scheme — merging the bare
  // host alone read as any-scheme below, so a wrong-scheme
  // grant hid the grant row for a still-missing host.
  const mergeSchemeEntry = (entry) => {
    const parsed = parseSchemeHostEntry(entry);
    if (!parsed || parsed.host === host || isCrossHostPrivateHost(parsed.host, host)) return;
    if (!cachedImageHosts.includes(parsed.host)) cachedImageHosts.push(parsed.host);
    if (parsed.scheme) {
      if (!cachedImageHostSchemes.has(parsed.host)) cachedImageHostSchemes.set(parsed.host, new Set());
      cachedImageHostSchemes.get(parsed.host).add(parsed.scheme);
    }
  };
  try {
    // Scoped to THIS site: a previous site's missing hosts must never
    // merge into this site's grant ask.
    const got = await chrome.storage.local.get(MISSING_HOSTS_KEY);
    if (stale()) return;
    for (const h of missingHostsForSite(got[MISSING_HOSTS_KEY], host)) mergeSchemeEntry(h);
  } catch { /* no recorded hosts — the content-script list is enough */ }
  if (stale()) return;
  // The last failed run (the permission gate) named EVERY host that needs a
  // grant, not just the first. Merge the full list in so the one grant click
  // covers every picture on the page — ask once, not once per host. Only
  // when that run belongs to this site: another site's grant hosts
  // must not leak into this site's ask. A recorded owner must match
  // (grantStatusOwnedBySite): the same tab navigated elsewhere keeps
  // its tabId, so tabId alone is never proof once an owner exists.
  const lastStatusOwnsGrant = grantStatusOwnedBySite(lastStatus, host, tab && tab.id);
  if (lastStatusOwnsGrant && Array.isArray(lastStatus.grantHosts)) {
    for (const h of lastStatus.grantHosts) mergeSchemeEntry(h);
  }
  // The single grantHost too, for runs that named only one host.
  if (lastStatusOwnsGrant && lastStatus.grantHost) mergeSchemeEntry(lastStatus.grantHost);
  if (stale()) return;
  const list = settings.siteWhitelist || [];
  const btn = $('whitelistBtn');
  if (!host) {
    currentSiteAllowed = null;
    $('site').textContent = ctMsg('no_site') || 'no site detected';
    btn.disabled = true;
    btn.classList.remove('remind');
    return;
  }
  const allowAll = !!settings.allowAllSites;
  const ok = allowAll || isSiteAllowed(host, list);
  currentSiteAllowed = ok;
  const hostHtml = `<b>${escHtml(host)}</b>`;
  const statusHtml = allowAll
    ? `<span class="ok">${escHtml(ctMsg('all_sites_on') || 'all sites allowed ✓')}</span>`
    : ok
      ? `<span class="ok">${escHtml(ctMsg('whitelisted') || 'allowed ✓')}</span>`
      : `<span class="warn">${escHtml(ctMsg('not_whitelisted') || 'not allowed')}</span>`;
  // site_this = "this site: $HOST$ — $STATUS$" (word order localized per locale)
  $('site').innerHTML = ctMsg('site_this', [hostHtml, statusHtml]) || `this site: ${hostHtml} — ${statusHtml}`;
  if (allowAll) {
    // Per-site allow/disallow is meaningless when every site is allowed.
    btn.style.display = 'none';
  } else {
    btn.style.display = '';
    btn.textContent = ctMsg(ok ? 'whitelist_remove' : 'whitelist_add') || (ok ? 'Disallow this site' : 'Allow this site');
    btn.disabled = false;
    // Light the button up until the site is allowed — it's the reminder.
    btn.classList.toggle('remind', !ok);
  }
  // Allowed but missing host access: offer the one-click grant. This covers
  // BOTH the page host (needed for script injection) and the pictures' hosts
  // (needed for the download tier and the background-tab fallback) — the
  // pictures often live on CDNs. After the first grant the content script
  // can inject, so the picture hosts become known and a second click covers
  // them; the row stays visible until all are granted, naming whichever host
  // is still missing. A page's pictures can span several hosts, so check
  // every one; the click grants all of them at once.
  const grantRow = $('grantRow');
  grantRow.style.display = 'none';
  if (ok && host && chrome.permissions && chrome.permissions.contains) {
    const pageScheme = (() => { try { return new URL(tab.url || '').protocol.replace(':', ''); } catch { return ''; } })();
    const pageHas = await hasOriginAccess(host, pageScheme);
    let missingHost = null;
    const missingHosts = [];
    for (const ih of [...cachedImageHosts]) {
      if (!(await hasOriginAccess(ih, [...(cachedImageHostSchemes.get(ih) || [])]))) { if (!missingHost) missingHost = ih; missingHosts.push(ih); }
    }
    if (stale()) return;
    const missing = !pageHas ? host : missingHost;
    if (missing) {
      grantRow.style.display = '';
      $('grantBtn').classList.add('remind'); grantRow.scrollIntoView({ block: 'nearest' });
      // Name the base domain for a picture's host: the exact hostname is
      // random per visit on some sites, and the grant covers the base.
      const missingLabel = missingHosts.length > 1 ? missingHosts.map(h => displayHost(h, host)).join(', ') : ((missing === missingHost) ? displayHost(missing, host) : missing);
      $('grantBtn').textContent = ctMsg('grant_access_to', [missingLabel]) || `Grant access to ${missingLabel}`;
      $('grantBtn').onclick = () => {
        // Request synchronously in the click: no awaits before
        // permissions.request() or Firefox drops the user gesture.
        requestSiteAccessNow(host, 'grant').then(() => {
          refreshSite(settings);
          // Re-register + inject the content script now, so the
          // right-click unlock works without a refresh.
          try { chrome.runtime.sendMessage({ type: 'ct/sync-auto-start' }).catch(() => {}); } catch {}
        });
      };
    }
  }
  // The last failed run named the exact image host that needs a grant (the
  // pill's one-click grant can't work on Firefox — the content-script click
  // gesture doesn't reach the worker — so it points here). Offer it directly;
  // more reliable than the find-image heuristic above. The click grants ALL
  // hosts the run needs (requestSiteAccessNow covers every host in
  // cachedImageHosts, which now includes the run's full grantHosts list) —
  // one ask for every picture, not one ask per host.
  if (grantRow.style.display === 'none' && lastStatusOwnsGrant && lastStatus.stage === 'error' &&
      lastStatus.grantHost && !isCrossHostPrivateHost(lastStatus.grantHost, host) &&
      chrome.permissions && chrome.permissions.request) {
    const ghParsed = parseSchemeHostEntry(lastStatus.grantHost);
    const gh = ghParsed ? ghParsed.host : lastStatus.grantHost;
    const ghSchemes = (ghParsed && ghParsed.scheme) ? [ghParsed.scheme]
      : [...(cachedImageHostSchemes.get(gh) || [])];
    if (!(await hasOriginAccess(gh, ghSchemes).catch(() => true)) && !stale()) {
      const gl = lastStatus.grantLabel || displayHost(gh, host);
      grantRow.style.display = '';
      $('grantBtn').classList.add('remind'); grantRow.scrollIntoView({ block: 'nearest' });
      $('grantBtn').textContent = ctMsg('grant_access_to', [gl]) || `Grant access to ${gl}`;
      $('grantBtn').onclick = () => {
        // Synchronous in the click — no awaits before permissions.request().
        // requestSiteAccessNow grants the page host plus every picture host
        // in cachedImageHosts (including the failed run's full grantHosts).
        requestSiteAccessNow(host, 'grant').then(() => {
          refreshSite(settings);
          // Re-register + inject the content script now, so the
          // right-click unlock works without a refresh.
          try { chrome.runtime.sendMessage({ type: 'ct/sync-auto-start' }).catch(() => {}); } catch {}
        });
      };
    }
  }
  if (stale()) return;
  btn.onclick = () => {
    const wl = new Set(settings.siteWhitelist || []);
    const granting = !isSiteAllowed(host, [...wl]);
    if (granting) {
      // Optimistic list write FIRST, without awaiting: the permission prompt
      // can close the popup and kill this context before the .then() below
      // runs (same hazard as the allow-all-sites checkbox). The intent must
      // already be in storage. Denial rolls it back below.
      // 2.4.37 H3-LEFTOVER: route through the settings write chain
      // (updateSettings, imported as writeSettings) instead of a raw
      // whole-object set built from the popup-open snapshot — the raw
      // write reverted any settings change since that snapshot (Pro
      // activation, language/backend change, allowAllSites reconcile),
      // and the follow-up write below could not repair it (it re-read
      // cur after the optimistic write landed). The chain re-reads
      // fresh at write time and serialises with the popup's other
      // writes. Still un-awaited and issued synchronously in the click
      // turn: the chain entry runs as a microtask, long before the
      // permission prompt (which needs user interaction) resolves.
      wl.add(host);
      writeSettings({ siteWhitelist: [...wl] }).catch(() => {});
    }
    // Granting host access here (a user gesture) lets auto-translate and
    // full-resolution image fetch work on this site without further clicks.
    // The permission request must run synchronously in the click turn — no
    // awaits before permissions.request() or Firefox drops the transient
    // activation and the prompt silently never fires.
    let req = null;
    const intentAt = Date.now();
    // No permissions API = no prompt to decline; the whitelist
    // add stands. A real prompt answered no rolls it back below.
    const canRequest = !!(chrome.permissions && chrome.permissions.request);
    if (granting && canRequest) {
      // Round12 B1: persist the pending-grant marker with the
      // optimistic add, synchronously before the prompt — if
      // the prompt kills this popup, the next open / background
      // start reconciles decline vs grant from the marker.
      try {
        req = requestSiteAccessNow(host, 'popup-allow');
      } catch { /* keep going */ }
    }
    const markerToken = req && req.markerToken;
    Promise.resolve(req).catch(() => false).then(async granted => {
      // Re-read: the optimistic write above (or a Settings-page edit) may
      // have moved the list since this handler ran.
      let cur = null;
      try { (cur = await getSettings()); } catch { /* keep going */ }
      const wl2 = new Set((cur && cur.siteWhitelist) || []);
      const removedEntries = [];
      // Round15 B3: a remove tombstone newer than this
      // intent wins over the prompt answer — never re-add.
      const removedAfterIntent = granting &&
        await siteRemovedAfterIntent(host, intentAt).catch(() => false);
      if (granting && removedAfterIntent) {
        wl2.delete(host);
      } else if (granting) {
        if (canRequest && !granted) {
          // Round11 B1: declining the permission prompt must roll
          // back the optimistic whitelist add — the site stayed
          // allowed (auto-registered) with no host access granted.
          // Round14 B3/B4: unless a typed Settings intent for
          // this host superseded the optimistic entry while
          // the prompt was open — that entry is typed, keep it.
          let typedIntent = false;
          try {
            const markers = await readPendingSiteGrants();
            const own = markers.find(m => m.token === markerToken) ||
              { token: markerToken, host, at: intentAt, kind: 'popup-allow' };
            typedIntent = markers.some(m =>
              pendingIntentSupersedesPopup(m, own));
          } catch {}
          if (!typedIntent) wl2.delete(host);
          $('error').textContent = 'Access declined — site not allowed. Tap Allow again to grant this site and its picture hosts.';
        } else wl2.add(host);
      } else for (const e of [...wl2]) {
        const w = String(e).toLowerCase();
        if (host === w || host.endsWith('.' + w)) { wl2.delete(e); removedEntries.push(e); }
      }
      const next = { ...(cur || {}), siteWhitelist: [...wl2] };
      // writeSettings now rejects on a storage failure (2.4.35 Tier 1):
      // surface it and do not refresh the list to a state that was not
      // saved.
      try {
        // Round15 B3: removal is one atomic grant-store op
        // (markers + tombstone + whitelist), never a save
        // followed by a separate marker clear.
        if (removedEntries.length) await removeSiteGrant(removedEntries);
        else await writeSettings({ siteWhitelist: next.siteWhitelist });
      }
      catch (e) { $('error').textContent = 'Could not save settings: ' + String((e && e.message) || e).slice(0, 100); return; }
      // The prompt answered in this popup: this intent's
      // marker is settled either way (grant kept / decline
      // rolled back above), so no later reconcile may
      // second-guess it. Clear by TOKEN (round14 B3): a
      // newer same-host intent must survive. A granted
      // Allow leaves an intent proof so an older popup
      // marker's decline cannot prune the granted entry.
      if (granting && granted && removedAfterIntent) {
        // Round17 B: Allow after remove — revoke newly
        // granted origins (idempotent with the resolver's
        // own revoke in requestSiteAccessNow).
        await revokeGrantedAfterRemove(host,
          (req && req.origins) || [],
          (req && req.markerAt) || intentAt,
          markerToken, { justAnswered: true }).catch(() => {});
      }
      if (granting && !removedAfterIntent &&
          await siteRemovedAfterIntent(host, intentAt).catch(() => false)) {
        await removeSiteGrant([host]).catch(() => {});
        if (granted) {
          await revokeGrantedAfterRemove(host,
            (req && req.origins) || [],
            (req && req.markerAt) || intentAt,
            markerToken, { justAnswered: true }).catch(() => {});
          await revokeRemovedSiteOrigins([host],
            [...wl2].filter(e =>
              String(e).toLowerCase() !== host.toLowerCase()));
        }
      }
      if (granting && canRequest && markerToken) {
        await clearPendingSiteGrant(host, granted && !removedAfterIntent
          ? { token: markerToken, proof: true, outcome: 'granted' }
          : markerToken).catch(() => {});
      }
      // Disallowed: give the site's host permission back too (M10).
      // A pending marker for a removed entry (or a subdomain
      // of it) must not reconcile later and re-add a site
      // the user just removed.
      if (removedEntries.length) await revokeRemovedSiteOrigins(removedEntries, next.siteWhitelist);
      refreshSite(next);
      try { chrome.runtime.sendMessage({ type: 'ct/sync-auto-start' }).catch(() => {}); } catch {}
    });
  };
}

$('cancelBtn').onclick = async () => {
  // 2.2.12: send the active tab's id so the worker cancels only that tab's
  // run — the old message had no tab, so the worker cancelled every tab's
  // run (and the background pre-translate job too).
  // 2.3.85 (one tab at a time, James): when the only run is on ANOTHER tab
  // (Cancel reads "Cancel other tab"), send otherTabs:true so the worker
  // cancels that run instead of this tab's (which has none).
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => [null]);
  const other = !ownRunning && otherRunning;
  chrome.runtime.sendMessage({ type: 'ct/cancel-run', tabId: tab ? tab.id : undefined, ...(other ? { otherTabs: true } : {}) })
    .catch(e => { $('error').textContent = 'Could not cancel: ' + String((e && e.message) || e).slice(0, 100); });
  // Re-read the state at once: the 3s tick would leave Translate grayed
  // out until then, even though the other run is already cancelled.
  refreshStatus().catch(() => {});
};

$('translateBtn').onclick = async () => {
  if (translateStarting) return; // double-click guard (audit M22)
  translateStarting = true;
  applyButtons();
  $('error').textContent = '';
  // 2.4.30 (D1): show "Starting…" at once, and never let the permission
  // prompt hang the click — chrome.permissions.request() can sit
  // unsettled (prompt never fires, user ignores it), so race it against
  // a 3s timeout and proceed regardless; the pipeline reports what it
  // can't read. The status set is synchronous (no await), so Firefox's
  // transient activation still survives for the prompt.
  setStatus(ctMsg('starting') || 'Starting…');
  try {
    // Best-effort one-time permission so the worker can download the page's
    // picture at full resolution (covers the picture's host too).
    // Uses the host cached at popup-open: no awaits before
    // permissions.request(), so Firefox's transient activation survives and
    // the prompt actually fires.
    // Only an allowed site gets the grant prompt (audit M11): on a
    // never-allowed site the old code prompted for the page wildcard
    // plus every CDN base, then the run was refused anyway. Unknown
    // state (refreshSite has not run) also skips the prompt — the
    // worker's gate and the grant row cover that path.
    if (currentHost && currentSiteAllowed) {
      await Promise.race([
        requestSiteAccessNow(currentHost, 'grant'),
        new Promise(res => setTimeout(res, 3000)),
      ]);
    }
  } catch { /* optional; the pipeline reports what it can't read */ }
  try {
    const r = await chrome.runtime.sendMessage({ type: 'ct/translate-page' }).catch(e => ({ ok: false, error: String(e) }));
    if (!r || !r.ok) $('error').textContent = (r && r.error) || 'Translation failed';
  } finally {
    translateStarting = false;
    applyButtons();
  }
  refresh();
};

$('masterSwitch').onchange = async e => {
  markDirty('masterSwitch');
  const on = e.target.checked;
  // Save first: the worker gates read storage, so the flip must land
  // before the cancel below — and a run starting in between is still
  // caught by the runPipeline gate.
  try { await writeSettings({ extensionEnabled: on }); }
  catch (err) { $('error').textContent = 'Could not save settings: ' + String((err && err.message) || err).slice(0, 100); e.target.checked = !on; return; }
  applyExtensionState(on);
  if (!on) {
    // Same cancel as the Cancel button: stop any in-flight run for this
    // tab. Pre-translate (a background job) is not touched by the
    // tab-scoped cancel — its entry gates stop anything new.
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => [null]);
    chrome.runtime.sendMessage({ type: 'ct/cancel-run', tabId: tab ? tab.id : undefined })
      .catch(e => { $('error').textContent = 'Could not cancel: ' + String((e && e.message) || e).slice(0, 100); });
  }
  // On: start nothing — the next page load auto-translates as usual.
  // Either way, re-read the run state at once so the buttons update
  // without waiting for the 3s tick.
  refreshStatus().catch(() => {});
};

$('backend').onchange = async e => {
  const saved = await saveControl('backend', e.target);
  if (!saved || e.target.value !== 'gemini') return;
  const s = await getSettings().catch(() => null);
  if (s && !String(s.geminiApiKey || '').trim()) openGeminiKeySettings();
};

// ---- translated page cache (same stats as the Settings page) ----
function fmtBytes(n) {
  n = Number(n) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1048576).toFixed(1)} MB`;
}

async function refreshCacheStats() {
  // A timeout/unreachable worker is "unavailable", never 0 images
  // (audit L9): the old zeros claimed an empty cache for a full one.
  const r = await bgMessage({ type: 'ct/page-cache-stats' }).catch(() => null);
  if (!r || !r.ok) {
    $('cacheInfo').textContent = ctMsg('pagecache_stats_unavailable') || 'Cache size unavailable';
    return;
  }
  $('cacheInfo').textContent =
    ctMsg('pagecache_stats', [String(r.count), fmtBytes(r.bytes)]) ||
    `${r.count} images · ${fmtBytes(r.bytes)}`;
}

$('clearCacheBtn').onclick = async () => {
  const btn = $('clearCacheBtn');
  btn.disabled = true;
  const old = btn.textContent;
  btn.textContent = ctMsg('pagecache_clearing') || 'Clearing…';
  try {
    // Bounded wait (audit L9): a busy worker must not leave the
    // button on "Clearing…" forever. 15s matches the Settings
    // connection-check timeout for background round trips; if the
    // clear lands after the timeout, the stats refresh shows it.
    const r = await bgMessage({ type: 'ct/clear-page-cache' }, 15000);
    if (!r) {
      $('cacheInfo').textContent = ctMsg('pagecache_stats_unavailable') || 'Cache size unavailable';
      setTimeout(refreshCacheStats, 4000);
      btn.textContent = old;
      btn.disabled = false;
      return;
    }
    if (r && r.ok) {
      $('cacheInfo').textContent =
        ctMsg('pagecache_cleared', [String(r.count), fmtBytes(r.bytes)]) ||
        `Cache cleared (${r.count} images, ${fmtBytes(r.bytes)} freed)`;
      setTimeout(refreshCacheStats, 4000);
    } else {
      throw new Error((r && r.error) || 'unknown error');
    }
  } catch (e) {
    $('cacheInfo').textContent = `✗ ${String((e && e.message) || e).slice(0, 100)}`;
  }
  btn.textContent = old;
  btn.disabled = false;
};

$('sourceLang').onchange = e => { saveControl('sourceLang', e.target); setTimeout(() => refreshModelsReady().catch(() => {}), 300); };
$('targetLang').onchange = e => saveControl('targetLang', e.target);

// Sync with the Settings page (and any other settings writer): re-render when
// settings change elsewhere. Our own writes echo back through here too, but
// refreshSettings() only writes when the stored flag mismatches the real
// permission — and that write converges after one extra pass — so re-running
// it is harmless.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.settings) refreshSettings().catch(() => {});
  // A late pipelined picture on a new host records its missing host
  // while this popup is already open (the first late host opened
  // it): re-read the grant list so the one Grant click covers the
  // late host too, not only the hosts known at popup-open time.
  if (changes[MISSING_HOSTS_KEY]) {
    getSettings().then(s => refreshSite(s || {})).catch(() => {});
  }
});

$('options').onclick = e => {
  e.preventDefault();
  chrome.runtime.openOptionsPage();
};

chrome.runtime.onMessage.addListener(msg => {
  // A model download finishing (or failing) can flip the Translate gate.
  if (msg && msg.type === 'ct/model-progress') { refreshModelsReady().catch(() => {}); return; }
  if (msg && msg.type === 'ct/run-progress') {
    // Only this tab's run drives the status/progress/error lines
    // (audit M22): another tab finishing used to clear this popup's
    // error and show Done while this tab still ran. Unknown tab
    // (old background) keeps the old behaviour.
    const ownTab = msg.tabId == null || popupTabId == null || msg.tabId === popupTabId;
    if (ownTab) {
    setStatus(STAGE_LABEL[msg.stage] || msg.stage);
    setProgress(msg.progress);
    if (msg.stage === 'error') {
      $('error').textContent = msg.error || 'unknown error';
      // A failed run may carry hosts that need a grant (the permission
      // gate). Re-check the grant row now so the button appears without
      // reopening the popup — refreshSite merges the run's grantHosts
      // into the grant list, so one click covers every picture.
      refreshStatus().then(async () => {
        const settings = await getSettings().catch(() => null);
        refreshSite(settings || {});
      }).catch(() => {});
    }
    else if (msg.stage === 'done') $('error').textContent = '';
    }
    // Tab-aware fast path (2.3.85): the progress message carries the run's
    // tab, so the buttons update at once instead of waiting for the 3s
    // tick. The tick (refreshStatus) is the authority and reconciles.
    const progRunning = msg.stage && !['done', 'idle', 'error', 'cancelled'].includes(msg.stage);
    if (msg.tabId != null && popupTabId != null) {
      if (msg.tabId === popupTabId) setRunState(progRunning, otherRunning);
      else setRunState(ownRunning, progRunning);
    } else {
      // No tab info (old background): a running stage counts as this tab's.
      setRunState(progRunning, otherRunning);
    }
  }
});

ctApplyI18n();
fillLangs();
// 2.4.30 (D6): apply the button state at once — modelsReady is null
// (unknown) until the first check returns, so Translate starts disabled
// instead of enabled while the check is still in flight.
applyButtons();
// Models auto-download (2.2.2): no first-run redirect to Settings any
// more — the install trigger fetches them, and a run that starts before
// they finish waits for them instead.
// Cache this tab's id first: refreshStatus needs it to split own/other runs.
refreshPopupTab().then(() => Promise.all([refresh(), refreshModelsReady()])).catch(() => {});
refreshCacheStats().catch(() => {});
// Pro status and the promo banner also refresh on the 3s tick (UI-5):
// both are cheap storage/local reads, and the quota line / Get Pro row /
// banner would otherwise go stale while the popup stays open.
// 2.4.30 (D5): the models gate re-checks on the same tick — a download
// that finishes while the popup is open must enable Translate without
// reopening the popup.
setInterval(() => {
  refreshStatus().catch(() => {});
  refreshModelsReady().catch(() => {});
  refreshPro().catch(() => {});
  refreshPromo().catch(() => {});
}, 3000);
