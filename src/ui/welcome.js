// First-run welcome page (James, 2026-12-22): opened once, only on a
// fresh install (service-worker onInstalled, reason === 'install').
// Teaches the main functions and shows the one-time model download
// live. It only OBSERVES the install download — the same
// ct/get-models + ct/model-progress mechanism popup/options use — and
// never starts a download itself, so it cannot double-start one.
import { getSettings, updateSettings as writeSettings } from '../shared/settings.js';
import { writeAllowAllIntent, awaitAllowAllIntentWrite, allowAllOffWins } from '../shared/site-access.js';
const $ = id => document.getElementById(id);
const escHtml = s => String(s == null ? '' : s).replace(/[&<>"]/g,
  c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const fmtMB = n => (Number(n) / 1048576).toFixed(0) + ' MB';

// Background round trip with a bounded wait, like the popup's bgMessage:
// a busy worker must not hang the page. Resolves null on timeout/error.
function bgMessage(msg, timeoutMs = 10000) {
  return Promise.race([
    chrome.runtime.sendMessage(msg).catch(() => null),
    new Promise(r => setTimeout(() => r(null), timeoutMs)),
  ]);
}

// ---- model download progress (observe only) ----
// Per-file live bytes from ct/model-progress broadcasts; the group list
// and downloaded state come from ct/get-models (authoritative). The
// Distil OCR group is an optional debug test — never shown or gated on.
const fileProgress = new Map(); // fileId -> {loaded, total, error}
let modelGroups = null;         // last ct/get-models required groups
let modelsReady = false;

function renderModels() {
  const summary = $('modelSummary'), list = $('modelList'), bar = $('modelBar');
  if (!modelGroups) {
    summary.textContent = ctMsg('models_downloading_auto') || 'Models are downloading automatically';
    return;
  }
  let totalBytes = 0, loadedBytes = 0;
  const rows = [];
  for (const g of modelGroups) {
    let gTotal = 0, gLoaded = 0, gError = '';
    for (const f of g.files) {
      const expected = f.expectedBytes || f.bytes || 0;
      gTotal += expected;
      const live = fileProgress.get(f.id);
      if (live && live.error) gError = live.error;
      if (f.downloaded && !g.sizeMismatch) gLoaded += expected;
      else if (live && live.loaded > 0) gLoaded += Math.min(live.loaded, expected || live.loaded);
    }
    totalBytes += gTotal;
    loadedBytes += Math.min(gLoaded, gTotal);
    const label = (g.labelKey && ctMsg(g.labelKey)) || g.label || g.id;
    let status, cls = '';
    if (g.downloaded && !g.sizeMismatch) {
      status = (ctMsg('downloaded_short') || '✓ downloaded') + (gTotal ? ' · ' + fmtMB(gTotal) : '');
      cls = 'ok';
    } else if (gError) {
      status = ctMsg('download_failed', [String(gError).slice(0, 80)]) || ('✗ download failed: ' + gError);
      cls = 'err';
    } else if (gLoaded > 0 && gTotal > 0) {
      const pct = Math.round(100 * gLoaded / gTotal);
      status = (ctMsg('downloading', [String(pct)]) || `downloading… ${pct}%`) +
        ` (${fmtMB(gLoaded)}/${fmtMB(gTotal)})`;
      cls = 'warn';
    } else {
      status = ctMsg('not_downloaded') || 'not downloaded';
      cls = 'warn';
    }
    rows.push(`<div class="modelrow"><span>${escHtml(label)}</span><span class="st ${cls}">${escHtml(status)}</span></div>`);
  }
  list.innerHTML = rows.join('');
  const pct = totalBytes > 0 ? Math.min(100, Math.round(100 * loadedBytes / totalBytes)) : 0;
  bar.style.width = pct + '%';
  $('modelBarWrap').setAttribute('aria-valuenow', String(pct));
  modelsReady = modelGroups.length > 0 &&
    modelGroups.every(g => g.downloaded && !g.sizeMismatch);
  summary.textContent = modelsReady
    ? '✓ ' + (ctMsg('welcome_models_ready') || 'All models ready — you can start reading.')
    : (ctMsg('downloading', [String(pct)]) || `downloading… ${pct}%`) +
      (totalBytes ? ` (${fmtMB(loadedBytes)}/${fmtMB(totalBytes)})` : '');
}

let refreshSeq = 0;
async function refreshModels() {
  const seq = ++refreshSeq;
  const r = await bgMessage({ type: 'ct/get-models' });
  if (seq !== refreshSeq) return; // a newer refresh already answered
  if (r && r.ok && Array.isArray(r.models)) {
    modelGroups = r.models.filter(g => g.id !== 'ocr-distil' && g.requiredForRun !== false);
    // Per-file errors the worker already recorded (a download that
    // failed before this page opened sends no broadcast to us).
    const errs = (r.errors && typeof r.errors === 'object') ? r.errors : {};
    for (const [fileId, err] of Object.entries(errs)) {
      if (!fileProgress.has(fileId)) fileProgress.set(fileId, { loaded: 0, total: 0, error: err });
    }
  }
  renderModels();
}

chrome.runtime.onMessage.addListener(msg => {
  if (!msg || msg.type !== 'ct/model-progress' || !msg.fileId) return;
  if (msg.error) fileProgress.set(msg.fileId, { loaded: 0, total: 0, error: msg.error });
  else if (msg.done) {
    fileProgress.delete(msg.fileId);
    refreshModels().catch(() => {}); // downloaded state is the worker's word
    return;
  } else if (msg.total > 0) {
    fileProgress.set(msg.fileId, { loaded: msg.loaded || 0, total: msg.total, error: '' });
  }
  renderModels();
});

// ---- master switch (same setting + write path as the popup) ----
function applyMaster(on) {
  const sw = $('masterSwitch');
  sw.checked = !!on;
  sw.disabled = false;
}
$('masterSwitch').onchange = async e => {
  const on = e.target.checked;
  try { await writeSettings({ extensionEnabled: on }); }
  catch (err) {
    $('error').textContent = 'Could not save settings: ' + String((err && err.message) || err).slice(0, 100);
    e.target.checked = !on;
    return;
  }
  $('error').textContent = '';
  if (!on) {
    // Same tab-scoped cancel as the popup: flipping off stops this
    // tab's run at once. Other tabs' runs are gated by storage.
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => [null]);
      chrome.runtime.sendMessage({ type: 'ct/cancel-run', tabId: tab ? tab.id : undefined }).catch(() => {});
    } catch { /* best-effort; the storage gate is the backstop */ }
  }
};

// ---- allow all sites (same flow as the Settings checkbox) ----
function applyAllowAll(on) {
  const btn = $('allowAllBtn'), st = $('siteStatus');
  btn.disabled = !!on;
  if (on) {
    btn.textContent = ctMsg('all_sites_on') || 'all sites allowed ✓';
    st.textContent = '';
    st.className = '';
  } else {
    btn.textContent = ctMsg('welcome_allow_all_btn') || 'Allow all sites';
  }
}
$('allowAllBtn').onclick = () => {
  const btn = $('allowAllBtn'), st = $('siteStatus');
  btn.disabled = true;
  // Round18 B4: intent marker through the grant-store
  // queue — an OFF in Settings while this prompt is
  // open wins over the late Allow. Round19 B1: intent
  // initiated synchronously, request fires in the same
  // click turn; allowAllOffWins queue-settles.
  const intentToken = writeAllowAllIntent(true);
  let requestP;
  try {
    requestP = chrome.permissions.request({ origins: ['<all_urls>'] });
  } catch { requestP = Promise.resolve(false); }
  (async () => {
    let granted = false;
    try { granted = await requestP; }
    catch { granted = false; }
    if (!granted) {
      btn.disabled = false;
      st.textContent = ctMsg('whitelist_grant_denied') || 'Permission denied — site was not added.';
      st.className = 'err';
      return;
    }
    if (await allowAllOffWins(intentToken)) {
      await chrome.permissions.remove({ origins: ['<all_urls>'] })
        .catch(() => false);
      applyAllowAll(false);
      return;
    }
    try { await writeSettings({ allowAllSites: true }); }
    catch (err) {
      $('error').textContent = 'Could not save settings: ' + String((err && err.message) || err).slice(0, 100);
    }
    if (await allowAllOffWins(intentToken)) {
      await chrome.permissions.remove({ origins: ['<all_urls>'] })
        .catch(() => false);
      await writeSettings({ allowAllSites: false }).catch(() => {});
      applyAllowAll(false);
      return;
    }
    try { chrome.runtime.sendMessage({ type: 'ct/sync-auto-start' }).catch(() => {}); } catch {}
    applyAllowAll(true);
  })().catch(() => { btn.disabled = false; });
};

$('settingsBtn').onclick = () => { chrome.runtime.openOptionsPage(); };

// Cross-page sync: a flip in the popup/Settings shows here too. Never
// stomp the switch while the user is flipping it on this page.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes.settings) return;
  getSettings().then(s => {
    if (document.activeElement !== $('masterSwitch')) applyMaster(s.extensionEnabled !== false);
    if (s.allowAllSites) applyAllowAll(true);
  }).catch(() => {});
});

async function init() {
  ctApplyI18n();
  document.title = (ctMsg('appName') || 'Comic Translate 4 Free') + ' — ' +
    (ctMsg('welcome_title') || 'Welcome!');
  let settings = {};
  try { settings = await getSettings(); }
  catch (e) {
    $('error').textContent = 'Could not load settings: ' + String((e && e.message) || e).slice(0, 100);
  }
  applyMaster(settings.extensionEnabled !== false);
  // Reconcile allow-all with the real <all_urls> permission, like the
  // popup: the permission is the source of truth, storage follows it.
  let allowAll = !!settings.allowAllSites;
  try {
    const has = await chrome.permissions.contains({ origins: ['<all_urls>'] });
    if (allowAll && !has) {
      allowAll = false;
      writeSettings({ allowAllSites: false }).catch(() => {});
    }
  } catch { /* permissions API unavailable — trust storage */ }
  applyAllowAll(allowAll);
  if (!allowAll) $('allowAllBtn').disabled = false;
  renderModels();
  refreshModels().catch(() => {});
  // Poll while downloading (popup ticks the same way): a missed
  // broadcast must not leave the bar stuck below the truth.
  const tick = setInterval(() => {
    if (modelsReady) { clearInterval(tick); return; }
    refreshModels().catch(() => {});
  }, 3000);
}
init().catch(e => {
  $('error').textContent = 'Could not load: ' + String((e && e.message) || e).slice(0, 100);
});
