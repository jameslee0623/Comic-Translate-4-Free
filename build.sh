#!/bin/bash
# Build per-browser deliverable zips, split versions.
# Usage: ./build.sh [chrome|firefox|all]  (default: all)
# Chrome version comes from manifest.json, Firefox from manifest.firefox.json.
# The two versions are independent now: Chrome is 2.x (GPU speed line),
# Firefox stays 1.4.x (needed patches only). No combined zip is produced;
# each browser zip is standalone, with its manifest at the zip root.
# Each built copy's src/shared/version.js BUILD is set to that browser's
# manifest version, so the popup/options footer and the page-cache key
# match the manifest for that browser. The source tree's version.js
# follows the Chrome manifest (the repo root manifest is Chrome's).
set -euo pipefail
MODE="${1:-all}"
case "$MODE" in
  chrome|firefox|all) ;;
  *) echo "Usage: ./build.sh [chrome|firefox|all]"; exit 1 ;;
esac
SRC="$(cd "$(dirname "$0")" && pwd)"
CHROME_VERSION="$(python3 -c "import json;print(json.load(open('$SRC/manifest.json'))['version'])")"
FIREFOX_VERSION="$(python3 -c "import json;print(json.load(open('$SRC/manifest.firefox.json'))['version'])")"
DIST="$SRC/dist"
LOCAL_DIR="$HOME/workspace/your_files"

rm -rf "$DIST"
mkdir -p "$DIST"

# Locale parity (source tree, once): all 22 _locales must have identical key sets. Fail on drift.
python3 - <<'EOF'
import json, glob, sys
locales = sorted(glob.glob('_locales/*/messages.json'))
assert len(locales) == 22, f'expected 22 locales, found {len(locales)}'
base = set(json.load(open(locales[0])).keys())
ok = True
for loc in locales[1:]:
    keys = set(json.load(open(loc)).keys())
    missing = base - keys
    extra = keys - base
    if missing or extra:
        ok = False
        print(f'DRIFT {loc}: missing={sorted(missing)[:5]} extra={sorted(extra)[:5]}')
if not ok:
    sys.exit(1)
print(f'locales OK: 22 locales, {len(base)} keys each')
EOF

build_one() {
  local browser="$1" version="$2"
  local outdir="$DIST/$browser"
  mkdir -p "$outdir"
  # Allowlist packaging: only what the extension ships. Anything else in
  # the repo (README, store texts, .github, docs, build scripts, PRICING)
  # must never reach the zip. The zip-content assert below enforces this.
  # rsync (not cp -Rp): vendor files are root-owned on the build VM and
  # preserving ownership fails; node_modules (untracked dev deps under
  # src/offscreen/vendor) never ships — the ort runtime files beside it do.
  rsync -a --no-owner --no-group --exclude 'node_modules' \
    "$SRC/src" "$SRC/_locales" "$SRC/icons" "$outdir/"
  cp "$SRC/LICENSE" "$SRC/THIRD-PARTY-NOTICES.md" \
     "$SRC/PRIVACY.md" "$SRC/TERMS.md" "$outdir/"
  if [ "$browser" = "chrome" ]; then
    cp "$SRC/manifest.json" "$outdir/manifest.json"
  else
    cp "$SRC/manifest.firefox.json" "$outdir/manifest.json"
  fi
  # Prune junk that can hide inside the allowlisted dirs.
  find "$outdir" \( -name '.DS_Store' -o -name '__pycache__' -o -name 'node_modules' \
      -o -name 'package.json' -o -name 'package-lock.json' \) \
    -exec rm -rf {} + 2>/dev/null || true
  # BUILD in this copy = this browser's manifest version (footer + cache key).
  # Portable in-place edit: BSD sed (macOS) requires an argument to -i,
  # GNU sed does not; -i.bak works on both.
  commit=$(git -C "$SRC" rev-parse --short HEAD 2>/dev/null || echo dev)
  if [ -n "$(git -C "$SRC" status --porcelain 2>/dev/null)" ]; then commit="$commit-dirty"; fi
  sed -i.bak "s/const BUILD = '[^']*'/const BUILD = '$version'/; s/const COMMIT = '[^']*'/const COMMIT = '$commit'/" "$outdir/src/shared/version.js"
  rm -f "$outdir/src/shared/version.js.bak"
  python3 - <<EOF
import json
m = json.load(open('$outdir/manifest.json'))
assert m['version'] == '$version', (m['version'], '$version')
build = open('$outdir/src/shared/version.js').read()
assert "const BUILD = '$version'" in build, 'BUILD mismatch in $browser copy'
if '$browser' == 'chrome':
    assert m['background']['service_worker'] == 'src/background/service-worker.js'
    assert 'offscreen' in m['permissions'] and 'alarms' in m['permissions']
else:
    assert m['background']['page'] == 'src/background/background.html'
    assert 'offscreen' not in m['permissions']
    assert m['browser_specific_settings']['gecko']['id']
    assert m['browser_specific_settings']['gecko_android']['strict_min_version'] == '142.0', 'gecko_android floor must stay 142.0 (data_collection_permissions needs Android 142)'
print('manifest OK ($browser):', m['version'])
EOF
  for f in src/background/ml-bridge.js src/background/background.html src/background/background-ff.js src/shared/pixel-bus.js; do
    test -f "$outdir/$f" || { echo "MISSING $browser/$f"; exit 1; }
  done
  for f in src/background/service-worker.js src/background/translators.js src/background/ml-bridge.js src/background/ml-worker.js src/content/content.js src/ui/options.js src/ui/popup.js src/ui/welcome.js src/offscreen/offscreen.js src/offscreen/ml/hayai.js src/offscreen/offscreen-progress.js src/shared/page-cache.js; do
    node --check "$outdir/$f" >/dev/null || { echo "SYNTAX FAIL $browser/$f"; exit 1; }
  done
  echo "files OK ($browser)"
  local zipname="comic-translate-4-free-v${version}-${browser}.zip"
  (cd "$outdir" && zip -qr "$DIST/$zipname" .)
  # Zip-content assert: top level is exactly the allowlist, required files
  # are present, and no repo junk slipped in under any path.
  python3 - "$DIST/$zipname" <<'PYEOF'
import sys, zipfile
names = zipfile.ZipFile(sys.argv[1]).namelist()
allowed_top = {'src', '_locales', 'icons', 'manifest.json', 'LICENSE',
               'THIRD-PARTY-NOTICES.md', 'PRIVACY.md', 'TERMS.md'}
top = {n.split('/')[0] for n in names if n.strip('/')}
assert top <= allowed_top, f'zip junk at top level: {sorted(top - allowed_top)}'
required = {'manifest.json', 'LICENSE', 'THIRD-PARTY-NOTICES.md',
            'PRIVACY.md', 'TERMS.md', '_locales/en/messages.json',
            'icons/icon128.png', 'src/background/service-worker.js',
            'src/background/translators.js', 'src/content/content.js',
            'src/ui/popup.html', 'src/ui/options.html', 'src/ui/welcome.html',
            'src/ui/welcome.js', 'src/ui/gemini-demo.js',
            'src/ui/gemini-demo.css', 'src/offscreen/offscreen.html',
            'src/offscreen/vendor/ort.min.js',
            'src/offscreen/vendor/ort.webgpu.min.js',
            'src/offscreen/vendor/ort-wasm-simd-threaded.jsep.mjs',
            'src/offscreen/vendor/ort-wasm-simd-threaded.jsep.wasm',
            'src/offscreen/vendor/ort-wasm-simd-threaded.asyncify.mjs',
            'src/offscreen/vendor/ort-wasm-simd-threaded.asyncify.wasm'}
missing = required - set(names)
assert not missing, f'zip missing required files: {sorted(missing)}'
forbidden = ('.github/', 'README', 'store-', 'PRICING', 'build.sh',
             'build-docs-site.py', 'manifest.firefox.json', 'hidden-audit',
             'docs/', '.gitignore', '.DS_Store', '__pycache__', 'node_modules',
             'package.json', 'package-lock.json')
bad = [n for n in names if any(f in n for f in forbidden)]
assert not bad, f'zip contains forbidden paths: {bad[:10]}'
print(f'zip contents OK: {len(names)} entries, top level {sorted(top)}')
PYEOF
  echo "wrote $DIST/$zipname ($(du -h "$DIST/$zipname" | cut -f1))"
  mkdir -p "$LOCAL_DIR"
  cp "$DIST/$zipname" "$LOCAL_DIR/"
  echo "copied to $LOCAL_DIR/$zipname"
}

if [ "$MODE" = "chrome" ] || [ "$MODE" = "all" ]; then
  build_one chrome "$CHROME_VERSION"
fi
if [ "$MODE" = "firefox" ] || [ "$MODE" = "all" ]; then
  build_one firefox "$FIREFOX_VERSION"
fi
echo "done: chrome $CHROME_VERSION, firefox $FIREFOX_VERSION (built: $MODE)"
