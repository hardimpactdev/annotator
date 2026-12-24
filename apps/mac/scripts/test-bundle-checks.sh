#!/usr/bin/env bash
# Proves that the bundle checks refuse a .js file, and that annotator-core embeds the Chrome
# extension only when it is built: a release build without it fails, a debug build compiles.
#
#   scripts/test-bundle-checks.sh <debug Annotator.app> <unsigned release Annotator.app>
#
# Run it after scripts/build-app.sh --debug and scripts/bundle-unsigned.sh. It changes
# neither bundle. It builds the core again, so the release build cache should be warm.
set -euo pipefail
cd "$(dirname "$0")/.."
debug_app=$(cd "${1:?usage: test-bundle-checks.sh <debug app> <unsigned app>}" && pwd)
unsigned_app=$(cd "${2:?usage: test-bundle-checks.sh <debug app> <unsigned app>}" && pwd)
work=$(mktemp -d "${TMPDIR:-/tmp}/annotator-bundle-checks.XXXXXX")
trap 'chmod -R u+w "$work" 2>/dev/null; rm -rf "$work"' EXIT

fail() {
  echo "test-bundle-checks: $*" >&2
  exit 1
}

# Runs a command that must fail with a message that contains $1.
refuses() {
  local want=$1 output
  shift
  if output=$("$@" 2>&1); then
    fail "expected a failure: $*"
  fi
  grep -qF -- "$want" <<<"$output" || fail "expected '$want' from: $*
$output"
  echo "refused as expected: $want"
}

plist() { /usr/libexec/PlistBuddy -c "Print :$1" "$unsigned_app/Contents/Info.plist"; }
unsigned_check() {
  bash scripts/bundle-unsigned.sh --check "$1" --commit "$(plist AnnotatorCommit)" \
    --version "$(plist CFBundleShortVersionString)" --build "$(plist CFBundleVersion)"
}

# The real bundles pass and hold no .js file.
[[ -z $(find "$debug_app" "$unsigned_app" -iname '*.js') ]] || fail 'a bundle holds a .js file'
unsigned_check "$unsigned_app" >/dev/null
echo 'the unsigned release bundle passes its checks'

# A .js file anywhere in either bundle is refused.
ditto "$debug_app" "$work/debug/Annotator.app"
echo '// synthetic' >"$work/debug/Annotator.app/Contents/Resources/background.js"
refuses 'JavaScript files in the bundle' bash scripts/check-bundle.sh "$work/debug/Annotator.app"

ditto "$unsigned_app" "$work/unsigned/Annotator.app"
mkdir -p "$work/unsigned/Annotator.app/Contents/Resources/chrome-extension"
echo '// synthetic' >"$work/unsigned/Annotator.app/Contents/Resources/chrome-extension/popup.JS"
refuses 'JavaScript file in the bundle' unsigned_check "$work/unsigned/Annotator.app"

# A release build fails without a complete extension. A debug build still compiles.
core() {
  CARGO_TARGET_DIR="$PWD/build/rust" ANNOTATOR_CHROME_EXTENSION_DIR="$1" \
    cargo build --manifest-path src-tauri/Cargo.toml "${@:2}"
}
mkdir -p "$work/incomplete"
echo '{}' >"$work/incomplete/manifest.json"
refuses 'The release build embeds the Chrome extension' core "$work/missing" --release
refuses 'is incomplete' core "$work/incomplete" --release
core "$work/missing" 2>&1 | grep -F 'This debug build has no Chrome extension' >/dev/null \
  || fail 'a debug build without the extension did not compile with a warning'
echo 'a debug build without the extension compiles'
# Put the debug core with the extension back for later steps.
CARGO_TARGET_DIR="$PWD/build/rust" cargo build --manifest-path src-tauri/Cargo.toml
echo 'Bundle checks verified.'
