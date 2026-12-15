// Firefox entry point (loaded by background.html).
// Firefox MV3 has no chrome.offscreen API, but a background page has full DOM
// access — so the ML sessions live here, in-process. Importing offscreen.js
// constructs the Detector/OCR/Inpainter singletons; we publish their
// message handlers on globalThis so ml-bridge.js calls them directly instead
// of going through the offscreen document. service-worker.js then runs the
// whole pipeline unchanged in this page.
//
// MB-13: dynamic imports (not static) so a failed import is logged
// visibly. With static imports, a failure of offscreen.js (or
// service-worker.js) failed the whole module graph with only a console
// module-load error — no explicit log, and __ctMlHandlers / __ctBgReady
// were never set, so the background page was dead (no runtime listener)
// with no diagnostic line of its own. The two modules still load in
// parallel (Promise.all), so the runtime message listener in
// service-worker.js registers as soon as the graph loads.
Promise.all([
  import('../offscreen/offscreen.js'),
  import('./service-worker.js'),
]).then(([offscreen]) => {
  globalThis.__ctMlHandlers = offscreen.mlHandlers;
  globalThis.__ctBgReady = true;
}).catch((e) => {
  console.error('[ct] Firefox background failed to load:', e);
  // 2026-12-14 Tier 2: console-only left the failure invisible in the
  // diagnostic log. ml-bridge surfaces this once on the first ML call.
  globalThis.__ctBgLoadError = String((e && e.message) || e);
});
