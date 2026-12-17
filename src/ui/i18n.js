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
    if (ui && doc.documentElement) doc.documentElement.lang = ui;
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
      const dn = _ctLangNames.of(code);
      name = (dn && dn !== code) ? dn : fallback;
    } catch {
      if (!_ctLangNames) _ctLangNamesFailed = true;
      name = fallback;
    }
  }
  _ctLangNameCache.set(code, name);
  return name;
}
