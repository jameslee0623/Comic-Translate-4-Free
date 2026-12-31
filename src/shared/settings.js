// Shared settings: defaults + storage access. Importable in SW, offscreen, UI pages.
// (Content scripts use chrome.storage directly via messaging to avoid duplication.)

export const DEFAULT_SETTINGS = {
  sourceLang: 'auto', // 'auto' = detect from the OCR'd text; or 'ja' | 'en' | 'zh-CN' | 'zh-TW' | 'ko' (ko = Hayai OCR, auto-downloads with the other models)
  ocrDistilTest: false, // distil OCR test (2026-11-25): when on, Japanese (or auto) pages OCR with the small distil model instead of Baberu; EN/ZH stay on Baberu
  bypassInpaint: false, // skip inpaint test (2026-11-26): when on, LaMa never loads and the translated text renders over the original image; hidden in the Debug section
  targetLang: 'en', // static fallback only — with no stored value, readSettingsRaw()/getSettings() use the browser language instead (browserTargetLang, below)
  translationBackend: 'google', // 'google' | 'gemini' | 'lmstudio' | 'local-llm'
  backendFailover: true, // Debug "Drop untranslated text" switch (2026-11-26): ON (default) drops untranslated output — guard + Gemini second chance, then failover to Google. OFF keeps it and logs the OCR. Failover itself is always on regardless of this setting.
  geminiSetupDismissed: false, // Gemini setup steps: once dismissed, never show them again
  geminiApiKey: '', // Google AI Studio key for the Gemini backend (gemini-3.5-flash-lite, 500 req/day free)
  lmStudioUrl: 'http://127.0.0.1:1234', // LM Studio server (bare host:port; flavour adds its path)
  lmStudioKey: '',
  lmStudioApi: 'lmstudio-v1', // 'openai' | 'lmstudio-v1' (LM Studio REST)
  lmStudioModelId: '', // auto-managed: loaded model id for the v1 flavour (no UI)
  localLlmModel: 'SmolLM2-1.7B-Instruct-q4f16_1-MLC',
  debugMode: false,
  // SC-1 (2026-12-01): new installs default to "already reset", so a
  // fresh install's first deliberate debug enable is never reset away.
  // Old stored objects without the key still trigger the reset once,
  // because getSettings() below reads stored.settings._debugModeReset,
  // not the merged value.
  _debugModeReset: true,
  _minImageSizeMigrated: false, // one-time 500/600 -> 460 default migration marker (2026-12-14 audit L3); once true, a deliberate 500/600 choice is respected
  detectionThreshold: 0.3,
  minImageSize: 460, // skip images smaller than this (max dimension, px)
  siteWhitelist: [], // hostnames with site access, e.g. ['example.com']
  allowAllSites: false, // site access: translate on any site (requests <all_urls> when enabled)
  autoTranslateOnLoad: true, // start the pipeline automatically on allowed page loads
  pretranslateNextPage: true, // after a run finishes, translate the next page's single picture in the background into the page cache
  extensionEnabled: true, // master switch (popup, right of the title): when off, nothing translates — no auto, no manual, no pre-translate
  playDing: true, // play a chime when a translation finishes (toggle in Settings)
  verticalText: null, // vertical render in tall bubbles (Settings switch): null = language default (Korean horizontal, others vertical); true/false = user's explicit choice
  // Pro (freemium, Dodo Payments license keys): free is 40 auto/pre-
  // translate images/day; manual translate is always free and unlimited
  // (2026-12-14 audit H1). Pro is unlimited. Engine failover is free,
  // not a Pro feature.
  proLicenseKey: '', // Dodo license key, entered by the user in Settings
  proInstanceId: '', // Dodo license instance id, from activation
  proActive: false, // last validation said valid (re-checked at most once a day)
  proLastCheck: 0, // timestamp (ms) of the last Dodo validation
  proLastErrorAt: 0, // timestamp (ms) of the last transient validate failure (back-off); declared here so whole-object writers cannot resurrect a stale value (2026-12-14 audit L22)
  _prunedModelIds: [], // model ids already pruned by getSettings(); declared for the same reason (L22)
};

export const LANGS = [
  ['ja', 'Japanese'], ['en', 'English'], ['zh-CN', 'Chinese (Simplified)'],
  ['zh-TW', 'Chinese (Traditional)'], ['ko', 'Korean'],
];

// Native names for the source-language dropdowns in popup/options UI.
export const NATIVE_LANGS = [
  ['ja', '日本語'], ['en', 'English'], ['zh-CN', '简体中文'],
  ['zh-TW', '繁體中文'], ['ko', '한국어'],
];

// Target languages offered in the UI. Google-style codes, matching LANGS.
export const TARGET_LANGS = [

  ['en', 'English'],
  ['af', 'Afrikaans'],
  ['sq', 'Albanian'],
  ['am', 'Amharic'],
  ['ar', 'Arabic'],
  ['hy', 'Armenian'],
  ['as', 'Assamese'],
  ['az', 'Azerbaijani'],
  ['ba', 'Bashkir'],
  ['eu', 'Basque'],
  ['bn', 'Bengali'],
  ['bho', 'Bhojpuri'],
  ['bs', 'Bosnian'],
  ['bg', 'Bulgarian'],
  ['yue', 'Cantonese'],
  ['ca', 'Catalan'],
  ['ny', 'Chichewa'],
  ['zh-CN', 'Chinese (Simplified)'],
  ['zh-TW', 'Chinese (Traditional)'],
  ['hr', 'Croatian'],
  ['cs', 'Czech'],
  ['da', 'Danish'],
  ['dv', 'Divehi'],
  ['doi', 'Dogri'],
  ['nl', 'Dutch'],
  ['et', 'Estonian'],
  ['fj', 'Fijian'],
  ['fil', 'Filipino'],
  ['fi', 'Finnish'],
  ['fr', 'French'],
  ['fr-CA', 'French (Canada)'],
  ['gl', 'Galician'],
  ['ka', 'Georgian'],
  ['de', 'German'],
  ['el', 'Greek'],
  ['gu', 'Gujarati'],
  ['ht', 'Haitian Creole'],
  ['ha', 'Hausa'],
  ['he', 'Hebrew'],
  ['hi', 'Hindi'],
  ['hu', 'Hungarian'],
  ['is', 'Icelandic'],
  ['ig', 'Igbo'],
  ['id', 'Indonesian'],
  ['ga', 'Irish'],
  ['it', 'Italian'],
  ['ja', 'Japanese'],
  ['kn', 'Kannada'],
  ['kk', 'Kazakh'],
  ['km', 'Khmer'],
  ['rw', 'Kinyarwanda'],
  ['gom', 'Konkani'],
  ['ko', 'Korean'],
  ['ku', 'Kurdish (Kurmanji)'],
  ['ckb', 'Kurdish (Sorani)'],
  ['ky', 'Kyrgyz'],
  ['lo', 'Lao'],
  ['lv', 'Latvian'],
  ['lt', 'Lithuanian'],
  ['ln', 'Lingala'],
  ['lg', 'Luganda'],
  ['mk', 'Macedonian'],
  ['mai', 'Maithili'],
  ['mg', 'Malagasy'],
  ['ms', 'Malay'],
  ['ml', 'Malayalam'],
  ['mt', 'Maltese'],
  ['mi', 'Maori'],
  ['mr', 'Marathi'],
  ['mn', 'Mongolian'],
  ['my', 'Myanmar (Burmese)'],
  ['ne', 'Nepali'],
  ['nso', 'Northern Sotho'],
  ['nb', 'Norwegian'],
  ['or', 'Odia'],
  ['ps', 'Pashto'],
  ['fa', 'Persian'],
  ['pl', 'Polish'],
  ['pt', 'Portuguese'],
  ['pt-BR', 'Portuguese (Brazil)'],
  ['pt-PT', 'Portuguese (Portugal)'],
  ['pa', 'Punjabi'],
  ['ro', 'Romanian'],
  ['rn', 'Rundi'],
  ['ru', 'Russian'],
  ['sm', 'Samoan'],
  ['sr', 'Serbian'],
  ['st', 'Sesotho'],
  ['sn', 'Shona'],
  ['sd', 'Sindhi'],
  ['si', 'Sinhala'],
  ['sk', 'Slovak'],
  ['sl', 'Slovenian'],
  ['so', 'Somali'],
  ['es', 'Spanish'],
  ['sw', 'Swahili'],
  ['sv', 'Swedish'],
  ['ta', 'Tamil'],
  ['tt', 'Tatar'],
  ['te', 'Telugu'],
  ['th', 'Thai'],
  ['ti', 'Tigrinya'],
  ['tn', 'Tswana'],
  ['tr', 'Turkish'],
  ['tk', 'Turkmen'],
  ['uk', 'Ukrainian'],
  ['ur', 'Urdu'],
  ['ug', 'Uyghur'],
  ['uz', 'Uzbek'],
  ['vi', 'Vietnamese'],
  ['cy', 'Welsh'],
  ['xh', 'Xhosa'],
  ['yo', 'Yoruba'],
  ['zu', 'Zulu'],
];

// Map a browser UI locale (e.g. 'zh-TW', 'en-US', 'pt-BR') to the nearest
// supported target language. Exact match first, then the Traditional/Simplified
// Chinese regions, then the base language ('es-MX' -> 'es'); anything unknown
// falls back to English. Pure function, so the harness can test it.
export function targetLangForLocale(locale) {
  if (!locale || typeof locale !== 'string') return 'en';
  const tag = locale.trim();
  if (!tag) return 'en';
  const codes = TARGET_LANGS.map(([c]) => c);
  const exact = codes.find(c => c === tag) || codes.find(c => c.toLowerCase() === tag.toLowerCase());
  if (exact) return exact;
  // Script forms: zh-Hant(-TW/-HK) is Traditional, zh-Hans(-CN/-SG) is
  // Simplified. (Without this, zh-Hant fell through to the base 'zh' and
  // wrongly became Simplified.)
  if (/^zh-Hant/i.test(tag)) return 'zh-TW';
  if (/^zh-Hans/i.test(tag)) return 'zh-CN';
  // Chinese regions: TW/HK/MO read Traditional, CN/SG read Simplified.
  if (/^zh-(TW|HK|MO)$/i.test(tag)) return 'zh-TW';
  if (/^zh-(CN|SG)$/i.test(tag)) return 'zh-CN';
  const base = tag.split('-')[0].toLowerCase();
  // Browsers sometimes use a different code than the target list: 'iw' is
  // old Hebrew (list has 'he'), 'nn' is Norwegian Nynorsk (list has 'nb'
  // Bokmal). Javanese has no alias — neither 'jw' nor 'jv' is a target
  // language, so it stays English.
  const ALIASES = { iw: 'he', nn: 'nb' };
  if (ALIASES[base]) return ALIASES[base];
  const baseHit = codes.find(c => c.toLowerCase() === base);
  if (baseHit) return baseHit;
  if (base === 'zh') return 'zh-CN';
  return 'en';
}

// The browser's UI language as a target language. chrome.i18n is the
// extension API for it; navigator.language is the fallback (and the only
// one in a plain page context). Guarded for node, where neither exists.
export function browserTargetLang() {
  let locale = '';
  try {
    if (typeof chrome !== 'undefined' && chrome.i18n && chrome.i18n.getUILanguage) locale = chrome.i18n.getUILanguage();
  } catch { /* fall through to navigator */ }
  if (!locale) {
    try { if (typeof navigator !== 'undefined' && navigator.language) locale = navigator.language; } catch { /* fall through */ }
  }
  return targetLangForLocale(locale);
}

// Type normalization for a merged settings object (2026-12-14 audit
// M8): storage is extension-owned, but one corrupt write or version
// skew (siteWhitelist as a string/object, a non-string API key) used
// to throw inside isSiteAllowed() on every check and brick the
// Settings page with no recovery UI. Every field is coerced back to
// its default's type; a string siteWhitelist is read as the one site
// it plainly meant. Pure, so the harness can test it.
const STRING_SETTING_KEYS = [
  'sourceLang', 'targetLang', 'translationBackend', 'geminiApiKey',
  'lmStudioUrl', 'lmStudioKey', 'lmStudioApi', 'lmStudioModelId',
  'localLlmModel', 'proLicenseKey', 'proInstanceId',
];
const BOOLEAN_SETTING_KEYS = [
  'ocrDistilTest', 'bypassInpaint', 'backendFailover',
  'geminiSetupDismissed', 'debugMode', '_debugModeReset',
  '_minImageSizeMigrated',
  'allowAllSites', 'autoTranslateOnLoad', 'pretranslateNextPage',
  'extensionEnabled', 'playDing', 'proActive',
];
export function normalizeSettings(s) {
  const out = { ...(s && typeof s === 'object' ? s : {}) };
  for (const k of STRING_SETTING_KEYS) {
    if (typeof out[k] !== 'string') out[k] = DEFAULT_SETTINGS[k];
  }
  for (const k of BOOLEAN_SETTING_KEYS) {
    if (typeof out[k] !== 'boolean') out[k] = DEFAULT_SETTINGS[k];
  }
  // Tri-state: only true/false/null are valid; anything else is unset.
  if (typeof out.verticalText !== 'boolean') out.verticalText = null;
  if (typeof out.siteWhitelist === 'string') {
    out.siteWhitelist = out.siteWhitelist ? [out.siteWhitelist] : [];
  } else if (!Array.isArray(out.siteWhitelist)) {
    out.siteWhitelist = [];
  } else {
    out.siteWhitelist = out.siteWhitelist.filter(e => typeof e === 'string' && e);
  }
  for (const k of ['detectionThreshold', 'minImageSize', 'proLastCheck', 'proLastErrorAt']) {
    if (!Number.isFinite(out[k])) out[k] = DEFAULT_SETTINGS[k];
  }
  // Detector threshold floor is 0.3, never below (2026-12-14 audit
  // L3): a corrupt/legacy stored 0.1 used to be honoured by the old
  // [0.05, 0.9] clamp. Clamp here so every reader (not just the
  // getSettings pipeline read) sees a sane value.
  out.detectionThreshold = Math.min(0.9, Math.max(0.3, out.detectionThreshold));
  // Copy, never alias the DEFAULT_SETTINGS array: an in-place push on
  // the merged object would pollute the shared default for every
  // later read in this context (L22).
  out._prunedModelIds = Array.isArray(out._prunedModelIds)
    ? out._prunedModelIds.filter(e => typeof e === 'string' && e)
    : [];
  return out;
}

// Raw settings read: merged with defaults, type-normalized, no
// migrations. Use for UI reads; getSettings() below is the validated
// pipeline read.
export async function readSettingsRaw() {
  const stored = await chrome.storage.local.get('settings');
  const s = normalizeSettings({ ...DEFAULT_SETTINGS, ...(stored.settings || {}) });
  // No stored target language (fresh install): default to the browser
  // language. A stored value — the user's own choice — always wins.
  if (!stored.settings || !stored.settings.targetLang) s.targetLang = browserTargetLang();
  return s;
}

// The stored settings object exactly as persisted ({} when absent or
// corrupt). Writes merge the patch into THIS, never into the
// defaults-merged read view (2026-12-14 audit L1): the old write path
// persisted readSettingsRaw()'s derived values, so any unrelated save
// on a fresh install materialized targetLang (browser language at
// that moment, locked in even if the browser language later changed)
// and _debugModeReset:true (persisted before getSettings() could run
// the one-time debug reset on an old install, so debug-on was never
// reset). Defaults stay defaults until the user actually sets a
// field; every reader merges DEFAULT_SETTINGS on read.
async function readStoredSettingsObject() {
  const stored = await chrome.storage.local.get('settings');
  const s = stored && stored.settings;
  return (s && typeof s === 'object' && !Array.isArray(s)) ? s : {};
}

// Serialized settings write: read-modify-write chained so concurrent
// callers don't clobber each other (the translators.js lmStudioModelId
// write-back raced the popup's writes before this).
// The chain is per-JS-context, so cross-context writes (SW validate
// vs an options-page activation, reaudit UI-4) additionally take a
// Web Lock: navigator.locks is shared by every extension context
// (SW, popup, options, offscreen), which makes the read-modify-write
// atomic across contexts — a whole-object set can no longer revert
// a write that landed between our read and our set, and
// updateSettingsIf's predicate is checked against state no other
// context can change mid-write. Where Web Locks are unavailable the
// per-context chain is the fallback (the old behaviour).
// Deadlock rule: the locked callback must never call updateSettings*
// itself (the lock is not re-entrant); no caller does — predicates
// are synchronous and patches are plain objects.
let settingsWriteChain = Promise.resolve();
async function withSettingsLock(fn) {
  const locks = (typeof navigator !== 'undefined' && navigator.locks
    && typeof navigator.locks.request === 'function') ? navigator.locks : null;
  if (!locks) return fn();
  let entered = false;
  try {
    return await locks.request('ct-settings-write', async () => {
      entered = true;
      return fn();
    });
  } catch (e) {
    // The lock request itself failed (e.g. popup context tearing
    // down): fall back to the unlocked write rather than failing a
    // save that used to succeed. A throw from inside fn (entered)
    // propagates — re-running it could double-apply.
    if (entered) throw e;
    return fn();
  }
}
function queueSettingsWrite(fn) {
  const w = settingsWriteChain.then(() => withSettingsLock(fn));
  settingsWriteChain = w.catch(() => {});
  return w;
}
// One model prune at a time per context (2026-12-14 audit L4); the prune
// itself is fire-and-forget off the settings read path.
let pruneInFlight = null;
// The returned promise REJECTS when the write fails — callers that report
// success must see the failure (2.4.35 Tier 1: the old `.catch(()=>{})`
// here made every settings write look successful while nothing was saved,
// so a Pro activation could report success with no license stored).
// The chain itself is kept alive with a caught copy, so one failed write
// does not poison every later write in this context.
export function updateSettings(patch) {
  return queueSettingsWrite(async () => {
    const s = await readStoredSettingsObject();
    await chrome.storage.local.set({ settings: { ...s, ...patch } });
  });
}

// Single-field write-back for cross-context hot paths (e.g. translators.js
// persisting the discovered lmStudioModelId while the popup may be saving).
// Reads fresh at write time and changes ONLY that field, so at worst we
// overwrite with near-current data instead of a stale snapshot.
// SC-2 (2026-12-01): chained through settingsWriteChain like
// updateSettings(), so concurrent field writes in this context serialise
// instead of racing each other (a migration write-back used to be able to
// clobber a Pro activation written between the read and the set).
// Cross-context atomicity comes from the Web Lock in
// queueSettingsWrite (above); each write also carries a fresh read,
// never a stale getSettings() snapshot.
export function updateSettingsField(key, value) {
  return queueSettingsWrite(async () => {
    const s = await readStoredSettingsObject();
    await chrome.storage.local.set({ settings: { ...s, [key]: value } });
  });
}

// Conditional settings write (2026-12-14 audit M4): read fresh, check
// the predicate against the FRESH object, and write the patch only if
// it still holds — all inside one write-chain step under the
// cross-context Web Lock (reaudit UI-4), so no other context's write
// can land between the check and the set. Pro validate /
// deactivate use it so a result for license A can never overwrite a
// newer activation B that landed while the Dodo call was in flight.
// Resolves true when written, false when the predicate rejected the
// write (nothing stored). Rejects only on storage failure.
export function updateSettingsIf(predicate, patch) {
  return queueSettingsWrite(async () => {
    // One read, two views: the predicate sees the normalized,
    // defaults-merged view (what callers compare against); the write
    // merges into the raw stored object so defaults are not
    // materialized (L1, above).
    const raw = await readStoredSettingsObject();
    const s = normalizeSettings({ ...DEFAULT_SETTINGS, ...raw });
    if (!raw.targetLang) s.targetLang = browserTargetLang();
    if (!predicate(s)) return false;
    await chrome.storage.local.set({ settings: { ...raw, ...patch } });
    return true;
  });
}

// Transform settings write (round12 B1): the patch is computed
// from the FRESH stored object inside the same write-chain step
// and cross-context Web Lock, for read-modify-write of one field
// (pending-grant reconcile removing one whitelist entry) where a
// patch computed outside the lock could clobber a concurrent
// edit of that field. fn(freshNormalized) returns a patch object
// or null (no write). Resolves true when written.
export function updateSettingsTransform(fn) {
  return queueSettingsWrite(async () => {
    const raw = await readStoredSettingsObject();
    const s = normalizeSettings({ ...DEFAULT_SETTINGS, ...raw });
    if (!raw.targetLang) s.targetLang = browserTargetLang();
    const patch = fn(s);
    if (!patch || typeof patch !== 'object') return false;
    await chrome.storage.local.set({ settings: { ...raw, ...patch } });
    return true;
  });
}

// Best-effort migration write-back inside getSettings(): a failed persist
// must not reject getSettings() (every pipeline read goes through it).
// The in-memory read is already corrected, so a failed persist only
// means the migration runs again on a later read. Two rules from the
// 2026-12-14 audit (L2):
//  - Multi-field migrations write as ONE patch (one storage.set), so
//    e.g. _debugModeReset can never land without debugMode:false —
//    the old two writes could leave debug on permanently.
//  - A patch that failed once in this context is not re-queued on
//    every read (persistent storage failure used to re-fire migration
//    writes + storage events on every pipeline read). It retries in
//    the next context (SW restart, Settings open), which is soon and
//    bounded. The failure is logged with the field names — never
//    silent. (settings.js has no access to the SW diagnostic log, so
//    console.warn is the visible channel here.)
const failedMigrationPatches = new Set();
function bestEffortPatch(patch) {
  const sig = JSON.stringify(patch);
  if (failedMigrationPatches.has(sig)) return;
  updateSettings(patch).catch(e => {
    failedMigrationPatches.add(sig);
    try {
      console.warn('[ct] settings migration write failed (' + Object.keys(patch).join(', ') + '): '
        + String((e && e.message) || e).slice(0, 120));
    } catch {}
  });
}
function bestEffortField(key, value) {
  bestEffortPatch({ [key]: value });
}

export async function getSettings() {
  const stored = await chrome.storage.local.get('settings');
  const s = normalizeSettings({ ...DEFAULT_SETTINGS, ...(stored.settings || {}) });
  // No stored target language (fresh install): default to the browser
  // language, same as readSettingsRaw. Not persisted — a stored value,
  // once the user picks one, always wins.
  if (!stored.settings || !stored.settings.targetLang) s.targetLang = browserTargetLang();
  // One-time migration: the default minimum image size dropped 600 -> 500
  // -> 460 (460 fits a 360px-wide phone page, whose picture displays at
  // 465px). Installs still sitting on an old default follow it — ONCE
  // (2026-12-14 audit L3): the old code rewrote a stored 500/600 on
  // every read forever, so a deliberate 500/600 choice could never be
  // kept. A stored 500/600 is indistinguishable from the old default,
  // so the migration runs a single time and records
  // _minImageSizeMigrated in the same write; after that, whatever the
  // user picks — including 500/600 — is respected. The marker is also
  // recorded (once) for installs already on another value, so their
  // first deliberate 500/600 is not eaten either. Fresh installs have
  // no stored object and skip this; their first stored object comes
  // from a real user write, and the marker lands on the next read.
  if (stored.settings && !stored.settings._minImageSizeMigrated) {
    if (stored.settings.minImageSize === 600 || stored.settings.minImageSize === 500) {
      s.minImageSize = 460;
      // SC-2 (2026-12-01): persist via a fresh re-read at write time
      // (updateSettings), never the whole getSettings() snapshot — a
      // concurrent write (e.g. a Pro activation) between the read and
      // the set must not be reverted by a stale snapshot. Same for
      // every migration write-back below.
      bestEffortPatch({ minImageSize: 460, _minImageSizeMigrated: true });
    } else {
      bestEffortPatch({ _minImageSizeMigrated: true });
    }
    s._minImageSizeMigrated = true;
  }
  // One-time migration (2026-11-27, 2.4.16): debug mode default is off,
  // but a stored "on" wins over the default, so users who had it on from
  // early versions kept it on. Reset it to off once. The flag stops the
  // reset from running again, so after this the user can turn debug back
  // on (the switch / 5-click) and it stays on.
  if (stored.settings && !stored.settings._debugModeReset) {
    // ONE write for both fields (2026-12-14 audit L2): the old two
    // separate writes could land _debugModeReset without
    // debugMode:false, leaving debug on permanently.
    if (stored.settings.debugMode === true) {
      s.debugMode = false;
      bestEffortPatch({ debugMode: false, _debugModeReset: true });
    } else {
      bestEffortPatch({ _debugModeReset: true });
    }
    s._debugModeReset = true;
  }
  // One-time migration (2026-09-28): Latin/Russian source languages were
  // removed. A stored sourceLang that's no longer offered falls back to
  // the default; the orphaned OCR models are deleted.
  // 'auto' must be in the offered set (source auto-detect, 2026-10-05):
  // without it the default itself fails validation and every getSettings()
  // writes storage, which re-fires onChanged -> infinite write loop.
  const offered = new Set(['auto', ...LANGS.map(([code]) => code)]);
  if (s.sourceLang && !offered.has(s.sourceLang)) {
    s.sourceLang = DEFAULT_SETTINGS.sourceLang;
    bestEffortField('sourceLang', DEFAULT_SETTINGS.sourceLang);
  }
  // A stored targetLang that's not in the list falls back to the browser language.
  if (s.targetLang && !TARGET_LANGS.some(([code]) => code === s.targetLang)) {
    s.targetLang = browserTargetLang();
    bestEffortField('targetLang', s.targetLang);
  }
  // Prune removed models. Tracks which IDs were pruned so newly added
  // removals are picked up on installs where an earlier prune already ran.
  // Fire-and-forget (2026-12-14 audit L4): a slow/blocked IDB delete must
  // not stall every pipeline settings read. Only ids pruneModelIds proves
  // deleted are recorded (audit M16) — failed ids stay pending and retry
  // on a later read; the in-flight guard keeps concurrent reads from
  // stacking duplicate prunes in this context.
  if (!pruneInFlight) {
    pruneInFlight = (async () => {
      try {
        const { PRUNED_MODEL_IDS, pruneModelIds } = await import('./model-specs.js');
        const doneIds = Array.isArray(s._prunedModelIds) ? s._prunedModelIds : [];
        const pending = PRUNED_MODEL_IDS.filter(id => !doneIds.includes(id));
        if (pending.length) {
          const result = await pruneModelIds(pending);
          const pruned = (result && Array.isArray(result.pruned)) ? result.pruned : [];
          if (pruned.length) {
            bestEffortField('_prunedModelIds', [...new Set([...doneIds, ...pruned])]);
          }
          const failed = (result && Array.isArray(result.failed)) ? result.failed : [];
          if (failed.length) {
            try { console.warn('[ct] model prune incomplete, will retry: ' + failed.map(f => f.id).join(',')); } catch {}
          }
        }
      } catch (e) {
        // Best effort, but never silent (2026-12-14 audit L2): a prune
        // that keeps failing must leave a trace.
        try { console.warn('[ct] model prune failed: ' + String((e && e.message) || e).slice(0, 120)); } catch {}
      } finally {
        pruneInFlight = null;
      }
    })();
  }
  // Safety-net clamps (mirrors options.js validNum): stored values are
  // trusted, but a corrupt write must never produce NaN thresholds or
  // absurd sizes downstream. No storage write here — just sanitize the read.
  const clamp = (v, lo, hi, fb) => Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : fb;
  // Floor 0.3, never below (2026-12-14 audit L3; normalizeSettings
  // already clamps, this is the pipeline-read safety net).
  s.detectionThreshold = clamp(+s.detectionThreshold, 0.3, 0.9, DEFAULT_SETTINGS.detectionThreshold);
  s.minImageSize = Math.round(clamp(+s.minImageSize, 100, 4000, DEFAULT_SETTINGS.minImageSize));
  // One-time migration (2026-09-30, fixed 2026-11-23): the Local LLM
  // (WebLLM) backend does not work and is hidden from the UI. A stored
  // 'local-llm' backend migrates to Google once, with a write-back, so
  // opening Settings no longer silently converts it on every save.
  if (s.translationBackend === 'local-llm') {
    s.translationBackend = 'google';
    bestEffortField('translationBackend', 'google');
  }
  // One-time migration (2026-12-01): the Azure Translator backend is
  // retired and removed. A stored 'azure' backend migrates to Google
  // once, with a write-back, so existing Azure users keep translating
  // instead of landing on an unknown backend string.
  if (s.translationBackend === 'azure') {
    s.translationBackend = 'google';
    bestEffortField('translationBackend', 'google');
  }
  // 2.2.12: validate the backend too — a corrupt/retired stored value used
  // to pass through, leaving the popup's backend dropdown blank and the
  // pipeline with an unknown backend string.
  const VALID_BACKENDS = ['google', 'gemini', 'lmstudio', 'local-llm'];
  if (!VALID_BACKENDS.includes(s.translationBackend)) s.translationBackend = DEFAULT_SETTINGS.translationBackend;
  return s;
}
