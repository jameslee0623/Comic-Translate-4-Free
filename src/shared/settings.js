// Shared settings: defaults + storage access. Importable in SW, offscreen, UI pages.
// (Content scripts use chrome.storage directly via messaging to avoid duplication.)

export const DEFAULT_SETTINGS = {
  sourceLang: 'auto', // 'auto' = detect from the OCR'd text; or 'ja' | 'en' | 'zh-CN' | 'zh-TW'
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
  detectionThreshold: 0.3,
  minImageSize: 460, // skip images smaller than this (max dimension, px)
  siteWhitelist: [], // hostnames with site access, e.g. ['example.com']
  allowAllSites: false, // site access: translate on any site (requests <all_urls> when enabled)
  autoTranslateOnLoad: true, // start the pipeline automatically on allowed page loads
  pretranslateNextPage: true, // after a run finishes, translate the next page's single picture in the background into the page cache
  extensionEnabled: true, // master switch (popup, right of the title): when off, nothing translates — no auto, no manual, no pre-translate
  playDing: true, // play a chime when a translation finishes (toggle in Settings)
  // Pro (freemium, Dodo Payments license keys): free is 40 auto/pre-
  // translate images/day; manual translate is always free and unlimited
  // (2026-12-14 audit H1). Pro is unlimited. Engine failover is free,
  // not a Pro feature.
  proLicenseKey: '', // Dodo license key, entered by the user in Settings
  proInstanceId: '', // Dodo license instance id, from activation
  proActive: false, // last validation said valid (re-checked at most once a day)
  proLastCheck: 0, // timestamp (ms) of the last Dodo validation
};

export const LANGS = [
  ['ja', 'Japanese'], ['en', 'English'], ['zh-CN', 'Chinese (Simplified)'],
  ['zh-TW', 'Chinese (Traditional)'],
];

// Native names for the source-language dropdowns in popup/options UI.
export const NATIVE_LANGS = [
  ['ja', '日本語'], ['en', 'English'], ['zh-CN', '简体中文'],
  ['zh-TW', '繁體中文'],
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
  if (typeof out.siteWhitelist === 'string') {
    out.siteWhitelist = out.siteWhitelist ? [out.siteWhitelist] : [];
  } else if (!Array.isArray(out.siteWhitelist)) {
    out.siteWhitelist = [];
  } else {
    out.siteWhitelist = out.siteWhitelist.filter(e => typeof e === 'string' && e);
  }
  for (const k of ['detectionThreshold', 'minImageSize', 'proLastCheck']) {
    if (!Number.isFinite(out[k])) out[k] = DEFAULT_SETTINGS[k];
  }
  if (out.proLastErrorAt !== undefined && !Number.isFinite(out.proLastErrorAt)) out.proLastErrorAt = 0;
  if (out._prunedModelIds !== undefined && !Array.isArray(out._prunedModelIds)) out._prunedModelIds = [];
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

// Serialized settings write: read-modify-write chained so concurrent
// callers don't clobber each other (the translators.js lmStudioModelId
// write-back raced the popup's writes before this).
// NOTE: the chain is per-JS-context — the SW, popup, and options page each
// have their own. Concurrent writes from DIFFERENT contexts can still race.
// Keep full-patch writes rare (user-initiated saves); hot single-field
// write-backs should use updateSettingsField() below.
let settingsWriteChain = Promise.resolve();
// The returned promise REJECTS when the write fails — callers that report
// success must see the failure (2.4.35 Tier 1: the old `.catch(()=>{})`
// here made every settings write look successful while nothing was saved,
// so a Pro activation could report success with no license stored).
// The chain itself is kept alive with a caught copy, so one failed write
// does not poison every later write in this context.
export function updateSettings(patch) {
  const w = settingsWriteChain.then(async () => {
    const s = await readSettingsRaw();
    await chrome.storage.local.set({ settings: { ...s, ...patch } });
  });
  settingsWriteChain = w.catch(() => {});
  return w;
}

// Single-field write-back for cross-context hot paths (e.g. translators.js
// persisting the discovered lmStudioModelId while the popup may be saving).
// Reads fresh at write time and changes ONLY that field, so at worst we
// overwrite with near-current data instead of a stale snapshot.
// SC-2 (2026-12-01): chained through settingsWriteChain like
// updateSettings(), so concurrent field writes in this context serialise
// instead of racing each other (a migration write-back used to be able to
// clobber a Pro activation written between the read and the set).
// NOTE: the chain is per-JS-context — the SW, popup, and options page each
// have their own. Concurrent writes from DIFFERENT contexts can still race,
// but each write now carries a fresh read, never a stale getSettings()
// snapshot.
export function updateSettingsField(key, value) {
  const w = settingsWriteChain.then(async () => {
    const s = await readSettingsRaw();
    await chrome.storage.local.set({ settings: { ...s, [key]: value } });
  });
  settingsWriteChain = w.catch(() => {});
  return w;
}

// Conditional settings write (2026-12-14 audit M4): read fresh, check
// the predicate against the FRESH object, and write the patch only if
// it still holds — all inside one write-chain step. Pro validate /
// deactivate use it so a result for license A can never overwrite a
// newer activation B that landed while the Dodo call was in flight.
// Resolves true when written, false when the predicate rejected the
// write (nothing stored). Rejects only on storage failure.
export function updateSettingsIf(predicate, patch) {
  const w = settingsWriteChain.then(async () => {
    const s = await readSettingsRaw();
    if (!predicate(s)) return false;
    await chrome.storage.local.set({ settings: { ...s, ...patch } });
    return true;
  });
  settingsWriteChain = w.catch(() => {});
  return w;
}

// Best-effort migration write-back inside getSettings(): a failed persist
// must not reject getSettings() (every pipeline read goes through it) and
// must not loop — the stored value is unchanged, so the migration simply
// retries on the next read. The failure is logged, not silent, so a
// broken write still shows up in the diagnostic log.
function bestEffortField(key, value) {
  updateSettingsField(key, value).catch(e => {
    try { console.warn('[ct] settings migration write failed (' + key + '): ' + String((e && e.message) || e)); } catch {}
  });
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
  // 465px). Installs still sitting on an old default follow it; a value
  // the user deliberately chose is left alone.
  if (stored.settings && (stored.settings.minImageSize === 600 || stored.settings.minImageSize === 500)) {
    s.minImageSize = 460;
    // SC-2 (2026-12-01): persist via updateSettingsField (fresh re-read
    // at write time), never the whole getSettings() snapshot — a
    // concurrent write (e.g. a Pro activation) between the read and the
    // set must not be reverted by a stale snapshot. Same for every
    // migration write-back below.
    bestEffortField('minImageSize', 460);
  }
  // One-time migration (2026-11-27, 2.4.16): debug mode default is off,
  // but a stored "on" wins over the default, so users who had it on from
  // early versions kept it on. Reset it to off once. The flag stops the
  // reset from running again, so after this the user can turn debug back
  // on (the switch / 5-click) and it stays on.
  if (stored.settings && !stored.settings._debugModeReset) {
    if (stored.settings.debugMode === true) { s.debugMode = false; bestEffortField('debugMode', false); }
    s._debugModeReset = true;
    bestEffortField('_debugModeReset', true);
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
  try {
    const { PRUNED_MODEL_IDS, pruneModelIds } = await import('./model-specs.js');
    const doneIds = Array.isArray(s._prunedModelIds) ? s._prunedModelIds : [];
    const pending = PRUNED_MODEL_IDS.filter(id => !doneIds.includes(id));
    if (pending.length) {
      await pruneModelIds(pending);
      s._prunedModelIds = [...new Set([...doneIds, ...pending])];
      bestEffortField('_prunedModelIds', s._prunedModelIds);
    }
  } catch { /* best effort */ }
  // Safety-net clamps (mirrors options.js validNum): stored values are
  // trusted, but a corrupt write must never produce NaN thresholds or
  // absurd sizes downstream. No storage write here — just sanitize the read.
  const clamp = (v, lo, hi, fb) => Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : fb;
  s.detectionThreshold = clamp(+s.detectionThreshold, 0.05, 0.9, DEFAULT_SETTINGS.detectionThreshold);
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
