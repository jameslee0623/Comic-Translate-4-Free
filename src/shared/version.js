// Build stamp for the source tree. The source tree follows the Chrome
// manifest (the repo root manifest is Chrome's), so BUILD here is the
// Chrome version. SPLIT (2026-11-03): Chrome and Firefox versions are
// independent now — Chrome 2.x (GPU speed line), Firefox 1.4.x (needed
// patches only). build.sh sets BUILD in each built copy to that browser's
// manifest version, so the popup/options footer matches the manifest for
// that browser. Do not rely on this source value for Firefox; the Firefox
// zip's BUILD is set by build.sh.
// NOTE: BUILD is NOT in the page-cache key anymore (2026-11-12) — it used
// to be, so every update wiped the whole cache and every page re-translated
// on refresh. The cache key now uses the schema prefix (v2t2) instead, which
// is bumped only when the translation pipeline itself changes what it outputs.
// Shown in the popup/options footers only.
// Keep this in sync with the root manifest.json version on every
// bump (2026-12-14 audit L20: it sat at 2.0.18 through 2.4.48, so
// loading unpacked from source — or a manifest-read failure, where
// the footer falls back to BUILD — showed a wrong build identity in
// bug reports). build.sh still rewrites each built copy's BUILD to
// that browser's manifest version and asserts the rewrite landed.
export const BUILD = '2.4.69';
// Git commit this build was made from, injected by build.sh into the
// built copy (source tree stays 'dev'). Shown in the diagnostic log so
// a pasted log says exactly which code was running (James, 2026-12-27:
// same version number across branch fixes made logs unidentifiable).
export const COMMIT = 'dev';
>>>>>>> e104175 (feat: diagnostic log shows version and git commit)
