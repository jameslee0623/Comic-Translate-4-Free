// First-run welcome page (James, 2026-12-22): opened once, only on a
// fresh install (service-worker onInstalled, reason === 'install').
// Teaches the main functions and shows the one-time model download
// live. Progress uses the same ct/get-models + ct/model-progress
// mechanism popup/options use. The Stop button (James, 2026-12-22)
// aborts the download and persists a user-stopped flag in the worker
// so no auto path restarts it; Resume is the explicit download-all
// (source 'manual'), which clears the flag. Languages below are the
// whole Settings 🗣️ section, same keys and lists (shared/settings.js).
import { getSettings, updateSettings as writeSettings, NATIVE_LANGS, TARGET_LANGS } from '../shared/settings.js';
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
let downloadStopped = false; // worker-persisted user stop (ct/get-models)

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
    : downloadStopped
      ? (ctMsg('welcome_stop_download') || 'Stop download') +
        (totalBytes ? ` (${fmtMB(loadedBytes)}/${fmtMB(totalBytes)})` : '')
      : (ctMsg('downloading', [String(pct)]) || `downloading… ${pct}%`) +
        (totalBytes ? ` (${fmtMB(loadedBytes)}/${fmtMB(totalBytes)})` : '');
  $('stopDownloadBtn').hidden = modelsReady || downloadStopped;
  $('resumeDownloadBtn').hidden = modelsReady || !downloadStopped;
  $('downloadStoppedNote').hidden = modelsReady || !downloadStopped;
}

let refreshSeq = 0;
async function refreshModels() {
  const seq = ++refreshSeq;
  const r = await bgMessage({ type: 'ct/get-models' });
  if (seq !== refreshSeq) return; // a newer refresh already answered
  if (r && r.ok && Array.isArray(r.models)) {
    downloadStopped = !!r.stopped;
    // Korean OCR (optional) is listed here: it auto-downloads at the
    // beginning with the other models. Only a user-deleted copy
    // (deletedOptOut, delete sticks under Auto) drops off the list,
    // so "all models ready" can still be true without it.
    modelGroups = r.models.filter(g => g.id !== 'ocr-distil' && !g.deletedOptOut);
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
  if (msg.stopped) {
    downloadStopped = true;
    fileProgress.delete(msg.fileId);
    refreshModels().catch(() => {});
    return;
  }
  if (msg.error && !String(msg.error).includes('download stopped by user')) {
    fileProgress.set(msg.fileId, { loaded: 0, total: 0, error: msg.error });
  } else if (msg.error) {
    downloadStopped = true;
    fileProgress.delete(msg.fileId);
  }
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

// Close guide page (James, 2026-12-23): remove own tab (tabs permission
// is already granted); window.close() alone fails for tabs the browser
// did not open by script. Fallback note if neither works.
$('closeGuideBtn').onclick = async () => {
  try {
    const tab = await chrome.tabs.getCurrent();
    if (tab && tab.id != null) { await chrome.tabs.remove(tab.id); return; }
  } catch { /* fall through */ }
  window.close();
  setTimeout(() => { $('closeGuideFallback').hidden = false; }, 300);
};

// ---- stop / resume the model download ----
$('stopDownloadBtn').onclick = async () => {
  const btn = $('stopDownloadBtn');
  btn.disabled = true;
  const r = await bgMessage({ type: 'ct/stop-model-download' });
  btn.disabled = false;
  if (r && r.ok) {
    downloadStopped = true;
    for (const [id, v] of fileProgress) if (v.error) fileProgress.delete(id);
    renderModels();
  }
  refreshModels().catch(() => {}); // worker state is the truth either way
};
$('resumeDownloadBtn').onclick = async () => {
  const btn = $('resumeDownloadBtn');
  btn.disabled = true;
  // Explicit download-all = Resume: the worker clears the stopped flag
  // for source 'manual' and continues from the stored chunks.
  const r = await bgMessage({ type: 'ct/download-all-models' });
  btn.disabled = false;
  if (r && r.ok) {
    downloadStopped = false;
    for (const [id, v] of fileProgress) if (v.error) fileProgress.delete(id);
    renderModels();
  }
  refreshModels().catch(() => {});
  startModelPoll(); // poll was stopped while stopped/error — resume needs the backstop again
};

// Poll while downloading (popup ticks the same way): a missed broadcast
// must not leave the bar stuck below the truth. Stops when ready, when
// the user stopped the download, or on a download error — nothing is
// moving then, so a 3s wake-up forever helps nobody (audit D5).
let modelPoll = null;
function startModelPoll() {
  if (modelPoll) return;
  modelPoll = setInterval(() => {
    const failed = [...fileProgress.values()].some(f => f.error);
    if (modelsReady || downloadStopped || failed) {
      clearInterval(modelPoll); modelPoll = null; return;
    }
    refreshModels().catch(() => {});
  }, 3000);
}

// ---- 🗣️ Languages: the whole Settings section, same keys/lists ----
// fillLangs + vertical-text tri-state mirror options.js exactly: the
// switch shows the language default, but only a user flip persists
// verticalText — an untouched switch must not lock in today's default.
let lastSettings = {};
let verticalTextTouched = false;
let verticalTextTouchedValue = null;
const verticalTextDefault = targetLang => targetLang !== 'ko';
const CJK_TARGET_LANGS = new Set(['ja', 'ko', 'zh-CN', 'zh-TW', 'yue']);
// Vertical-vs-horizontal tall-bubble demo (James, 2026-12-23): shown
// ONLY for CJK targets — the same set that can render vertical — with
// a sample sentence in the selected target language.
const VERTICAL_SAMPLES = {
  ja: '今日はいい天気ですね。散歩に行きましょう！',
  ko: '오늘은 날씨가 좋네요. 산책하러 가요!',
  'zh-CN': '今天天气真好，我们去散步吧！',
  'zh-TW': '今天天氣真好，我們去散步吧！',
  yue: '今日天氣真好，我哋去散步啦！',
};
function refreshVerticalDemo() {
  const target = $('targetLang').value;
  const demo = $('verticalDemo');
  if (!demo) return;
  const cjk = CJK_TARGET_LANGS.has(target);
  demo.hidden = !cjk;
  if (cjk) {
    const sample = VERTICAL_SAMPLES[target] || VERTICAL_SAMPLES.ja;
    $('verticalSampleV').textContent = sample;
    $('verticalSampleH').textContent = sample;
  }
}
function fillLangs(sel, list, val) {
  if (document.activeElement === sel) return; // don't collapse an open list
  sel.innerHTML = list.map(([c, n]) =>
    `<option value="${escHtml(c)}">${escHtml(ctLangName(c, n))}</option>`).join('');
  sel.value = list.some(([c]) => c === val) ? val : list[0][0];
  sel.disabled = false;
}
function refreshVerticalTextEnabled() {
  const cjk = CJK_TARGET_LANGS.has($('targetLang').value);
  $('verticalText').disabled = !cjk;
  $('verticalTextRow').style.opacity = cjk ? '' : '0.45';
  $('verticalTextHint').style.opacity = cjk ? '' : '0.45';
  if (!cjk) $('verticalText').checked = false;
  else if (verticalTextTouched) $('verticalText').checked = verticalTextTouchedValue;
  else $('verticalText').checked = typeof lastSettings.verticalText === 'boolean'
    ? lastSettings.verticalText : verticalTextDefault($('targetLang').value);
  refreshVerticalDemo(); // CJK target only; follows dropdown + storage sync
}
function applyLanguages(settings) {
  lastSettings = settings || {};
  fillLangs($('sourceLang'), [['auto', ctMsg('source_auto') || 'Auto-detect'], ...NATIVE_LANGS], lastSettings.sourceLang);
  fillLangs($('targetLang'), TARGET_LANGS, lastSettings.targetLang);
  verticalTextTouched = false;
  verticalTextTouchedValue = null;
  $('verticalText').checked = typeof lastSettings.verticalText === 'boolean'
    ? lastSettings.verticalText : verticalTextDefault(lastSettings.targetLang);
  refreshVerticalTextEnabled();
}
function flashLangSaved() {
  const el = $('langSaved');
  el.style.opacity = 1;
  clearTimeout(flashLangSaved.t);
  flashLangSaved.t = setTimeout(() => { el.style.opacity = 0; }, 1200);
}
async function saveLanguage(patch) {
  try {
    await writeSettings(patch);
    Object.assign(lastSettings, patch);
    $('error').textContent = '';
    flashLangSaved();
  } catch (err) {
    $('error').textContent = 'Could not save settings: ' + String((err && err.message) || err).slice(0, 100);
    applyLanguages(lastSettings); // show what storage actually holds
  }
}
$('sourceLang').onchange = e => saveLanguage({ sourceLang: e.target.value });
$('targetLang').onchange = e => {
  if (!verticalTextTouched && typeof lastSettings.verticalText !== 'boolean') {
    $('verticalText').checked = verticalTextDefault(e.target.value);
  }
  refreshVerticalTextEnabled();
  saveLanguage({ targetLang: e.target.value });
};
$('verticalText').onchange = e => {
  verticalTextTouched = true;
  verticalTextTouchedValue = e.target.checked;
  saveLanguage({ verticalText: e.target.checked });
};

// Cross-page sync: a flip in the popup/Settings shows here too. Never
// stomp the switch while the user is flipping it on this page.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes.settings) return;
  getSettings().then(s => {
    if (document.activeElement !== $('masterSwitch')) applyMaster(s.extensionEnabled !== false);
    applyAllowAll(!!s.allowAllSites); // both ways: revoking elsewhere re-enables the button here
    // Languages changed in popup/Settings show here (fillLangs itself
    // never stomps a dropdown the user is interacting with).
    if (document.activeElement !== $('sourceLang') &&
        document.activeElement !== $('targetLang') &&
        document.activeElement !== $('verticalText')) applyLanguages(s);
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
  applyLanguages(settings);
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
  startModelPoll();
}
init().catch(e => {
  $('error').textContent = 'Could not load: ' + String((e && e.message) || e).slice(0, 100);
});
