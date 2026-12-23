# AMO Submission Notes — comic-translate-4-free v1.9.0

## Version notes (v1.9.0)

New in 1.9.0 / Chrome 2.5.0: Master switch, Vertical-text switch, Feedback page, first-run guide page.

A browser extension that translates manga/comic pages in-place. All machine
learning (text detection, OCR, inpainting) runs locally in the browser via
ONNX Runtime Web (WebAssembly); translation uses the user's choice of
Google Translate (free, no key), Gemini, or a local LM Studio server.

Key features:
- Auto-translates every picture on the page (up to 50 per run) on load; right-click any image for
  "Send to Comic Translate 4 Free" to translate it specifically.
- Source-language auto-detect (Japanese/English/Simplified/Traditional Chinese);
  114 target languages.
- Long-strip support (pages split into overlapping segments for detection).
- Page cache (session-scoped, user-clearable); completion chime; debug mode.
- Site access controls: per-site allow/disallow + "allow all sites" option.

## Test accounts

No account is required. The default translation backend (Google Translate)
works without any key. Gemini and LM Studio are optional
user-configured backends; reviewers can test with the default. Manual
translation is always free; auto-translate/pre-translate are free for
40 images a day, unlimited with the optional Pro subscription.

To test: install, open the popup, allow a site (or enable "allow all sites"),
and visit any manga page. The extension auto-translates on page load.

## Validator warnings — explanations

### Unsafe assignment to innerHTML

All innerHTML assignments interpolate only:
1. The extension's own localized strings (from `_locales/*/messages.json`
   via `chrome.i18n.getMessage`) — never user input or web content.
2. Escaped dynamic values via `esc()`/`escapeHtml()`/`escHtml()` helpers
   (defined in `src/content/content.js`, `src/ui/options.js`, `src/ui/popup.js`).
3. Page hostnames from `new URL().hostname` (DNS-restricted, cannot contain
   HTML metacharacters), additionally passed through `escHtml()`.

No web page content, OCR output, or translation results are ever inserted
via innerHTML — those go through `textContent` or are drawn to canvas.

### The Function constructor is eval (new Function)

The single `new Function(...)` is inside Microsoft's ONNX Runtime Web
(`src/offscreen/vendor/ort-wasm-simd-threaded.jsep.mjs`), the standard
Emscripten-generated WASM glue code. It dynamically creates a method-caller
for the WebAssembly module — a well-known Emscripten pattern, not our code,
and not reachable from any web content. Removing it would break ONNX Runtime.
The vendored `ort.min.js` (v1.30.0, MIT) is unmodified from the npm release.

## Privacy

- No analytics, no telemetry, no remote code.
- OCR text is sent to the user-selected translation backend, or to the
  failover backend if it fails (Gemini/LM Studio fail over to Google
  Translate; Google Translate fails over to a configured Gemini/LM Studio).
  API keys are sent only to their own service's endpoint.
- Images are processed locally; the only network requests are model
  downloads (Hugging Face CDN), translation API calls, image fetches
  for translation, and — only for Pro users — license-key checks to
  Dodo Payments.
- `data_collection_permissions` declares the websiteContent usage as required.
- `declarativeNetRequestWithHostAccess` (no install warning) is used only
  for session rules scoped to the extension's own temporary background
  tab, and only when the user has granted `<all_urls>` (the rules need
  host access to the request URL to act): they block requests to
  private/localhost hosts while that tab follows a redirect, so a public
  page cannot make the extension request a local service. Without that
  grant no background tab is opened for an unverified redirect. No static
  or dynamic rules, no request data is read.
