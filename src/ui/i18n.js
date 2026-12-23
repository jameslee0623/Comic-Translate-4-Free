// Shared i18n helper for the extension UI pages (popup, options).
// Chrome/Firefox pick the locale automatically from the browser UI language
// via _locales/*/messages.json; default_locale "en" is the fallback.
// Loaded as a classic script before popup.js / options.js; exposes globals.
// Missing keys are logged once each (audit L19): a renamed/forgotten key
// used to ship the static English fallback in every locale with no signal.
const _ctMissingKeys = new Set();
function ctMsg(key, subs) {
  try {
    if (chrome && chrome.i18n) {
      const m = chrome.i18n.getMessage(key, subs);
      if (m) return m;
    }
  } catch { /* chrome.i18n unavailable — fall through */ }
  if (key && !_ctMissingKeys.has(key)) {
    _ctMissingKeys.add(key);
    try { console.warn('[ct] missing i18n key:', key); } catch { /* no console */ }
  }
  return '';
}

// Fill static HTML: elements carry data-i18n="key" (textContent),
// data-i18n-ph="key" (placeholder), data-i18n-title="key" (title),
// data-i18n-aria="key" (aria-label, for controls with no visible
// label), data-i18n-html="key" (innerHTML, for messages with markup).
function ctApplyI18n(root) {
  const doc = root || document;
  // The page language for screen readers (audit L18): the HTML ships
  // lang="en" as the pre-JS default; follow the browser UI language,
  // which is the language chrome.i18n renders in.
  try {
    const ui = chrome && chrome.i18n && chrome.i18n.getUILanguage && chrome.i18n.getUILanguage();
    if (ui && doc.documentElement) {
      doc.documentElement.lang = ui;
      // RTL locales (audit D3): mirror the page; demo stages/mocks pin
      // dir="ltr" in markup — their absolute-positioned scenes assume it.
      doc.documentElement.dir = ['ar', 'fa', 'ur'].includes(ui.split('-')[0].toLowerCase()) ? 'rtl' : 'ltr';
    }
  } catch { /* keep the HTML default */ }
  doc.querySelectorAll('[data-i18n]').forEach(el => {
    const m = ctMsg(el.getAttribute('data-i18n'));
    if (m) el.textContent = m;
  });
  doc.querySelectorAll('[data-i18n-ph]').forEach(el => {
    const m = ctMsg(el.getAttribute('data-i18n-ph'));
    if (m) el.setAttribute('placeholder', m);
  });
  doc.querySelectorAll('[data-i18n-title]').forEach(el => {
    const m = ctMsg(el.getAttribute('data-i18n-title'));
    if (m) el.setAttribute('title', m);
  });
  doc.querySelectorAll('[data-i18n-aria]').forEach(el => {
    const m = ctMsg(el.getAttribute('data-i18n-aria'));
    if (m) el.setAttribute('aria-label', m);
  });
  doc.querySelectorAll('[data-i18n-html]').forEach(el => {
    const m = ctMsg(el.getAttribute('data-i18n-html'));
    if (m) el.innerHTML = m;
  });
}

// Language names in the browser's UI language, for the source/target
// dropdowns (popup + options). chrome.i18n.getUILanguage() is the browser
// setting; Intl.DisplayNames renders each language code in that language.
// Falls back to the given name when DisplayNames is unavailable or does
// not know a code. Cached: the UI language does not change mid-session.
// A constructor failure is cached too (audit L19): retrying a throwing
// constructor for every one of the 114 target options helps nobody.
// Chrome ICU has no DisplayNames data for ba/fj/rn in ANY UI language
// (checked all 22 locales x 114 targets in headless Chrome 2026-12-16:
// only these three fall back). Localized names from full ICU data so
// non-English UIs do not show English for just these three.
const _ctLangNameFallbacks = {
  "ar": { ba: "الباشكيرية", fj: "الفيجية", rn: "الرندي" },
  "bn": { ba: "বাশকির", fj: "ফিজিয়ান", rn: "রুন্দি" },
  "de": { ba: "Baschkirisch", fj: "Fidschi", rn: "Rundi" },
  "en": { ba: "Bashkir", fj: "Fijian", rn: "Rundi" },
  "es": { ba: "baskir", fj: "fiyiano", rn: "kirundi" },
  "fa": { ba: "باشقیری", fj: "فیجیایی", rn: "روندیایی" },
  "fr": { ba: "bachkir", fj: "fidjien", rn: "roundi" },
  "hi": { ba: "बशख़िर", fj: "फिजियन", rn: "रुन्दी" },
  "id": { ba: "Bashkir", fj: "Fiji", rn: "Rundi" },
  "it": { ba: "baschiro", fj: "figiano", rn: "rundi" },
  "ja": { ba: "バシキール語", fj: "フィジー語", rn: "ルンディ語" },
  "ko": { ba: "바슈키르어", fj: "피지어", rn: "룬디어" },
  "nl": { ba: "Basjkiers", fj: "Fijisch", rn: "Kirundi" },
  "pl": { ba: "baszkirski", fj: "fidżijski", rn: "rundi" },
  "pt-BR": { ba: "bashkir", fj: "fijiano", rn: "rundi" },
  "ro": { ba: "bașkiră", fj: "fijiană", rn: "kirundi" },
  "ru": { ba: "башкирский", fj: "фиджи", rn: "рунди" },
  "tr": { ba: "Başkırtça", fj: "Fiji dili", rn: "Kirundi" },
  "ur": { ba: "باشکیر", fj: "فجی", rn: "رونڈی" },
  "vi": { ba: "Tiếng Bashkir", fj: "Tiếng Fiji", rn: "Tiếng Rundi" },
  "zh-CN": { ba: "巴什基尔语", fj: "斐济语", rn: "隆迪语" },
  "zh-TW": { ba: "巴什喀爾文", fj: "斐濟文", rn: "隆迪文" },
};
let _ctLangNames = null;
let _ctLangNamesFailed = false;
const _ctLangNameCache = new Map();
function ctLangName(code, fallback) {
  if (_ctLangNameCache.has(code)) return _ctLangNameCache.get(code);
  let name = fallback;
  if (!_ctLangNamesFailed) {
    try {
      if (!_ctLangNames) {
        let ui = 'en';
        try {
          if (chrome && chrome.i18n && chrome.i18n.getUILanguage) ui = chrome.i18n.getUILanguage() || ui;
        } catch { /* navigator default below */ }
        _ctLangNames = new Intl.DisplayNames([ui], { type: 'language' });
      }
      // Chrome's ICU lacks names for some codes (ba/fj/rn seen
      // 2026-12-16) and DisplayNames.of() returns the code itself
      // instead of throwing — treat that as missing, use fallback.
      // zh-TW/zh-CN are script choices, not region choices:
      // DisplayNames renders them "Chinese (Taiwan)/(China)"; the
      // script codes render "Traditional/Simplified Chinese" in
      // every UI language (James, 2026-12-16).
      const displayCode = code === 'zh-TW' ? 'zh-Hant' : code === 'zh-CN' ? 'zh-Hans' : code;
      const dn = _ctLangNames.of(displayCode);
      if (dn && dn !== displayCode) name = dn;
      else {
        let ui = 'en';
        try { ui = (chrome && chrome.i18n && chrome.i18n.getUILanguage && chrome.i18n.getUILanguage()) || ui; } catch { /* keep en */ }
        const row = _ctLangNameFallbacks[ui] || _ctLangNameFallbacks[ui.split('-')[0]];
        name = (row && row[code]) || fallback;
      }
    } catch {
      if (!_ctLangNames) _ctLangNamesFailed = true;
      name = fallback;
    }
  }
  _ctLangNameCache.set(code, name);
  return name;
}
