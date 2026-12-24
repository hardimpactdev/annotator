#!/usr/bin/env bash
# Proves that the bundle checks refuse a .js file, and that annotator-core embeds the Chrome
# extension only when it is complete: a release build without it fails, a debug build
# compiles, and the debug app check accepts that build.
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

# A release build fails without a complete extension. A debug build still compiles. The
# builder writes the manifest before the popup assets, so test that half-built state too.
core() {
  CARGO_TARGET_DIR="$PWD/build/rust" ANNOTATOR_CHROME_EXTENSION_DIR="$1" \
    cargo build --manifest-path src-tauri/Cargo.toml "${@:2}"
}
built_extension=$(cd ../chrome/dist/extension && pwd)
ditto "$built_extension" "$work/incomplete"
rm "$work/incomplete/popup.css"
refuses 'The release build embeds the Chrome extension' core "$work/missing" --release
refuses 'is incomplete' core "$work/incomplete" --release
core "$work/missing" 2>&1 | grep -F 'This debug build has no Chrome extension' >/dev/null \
  || fail 'a debug build without the extension did not compile with a warning'
core "$work/incomplete" 2>&1 | grep -F 'is incomplete' >/dev/null \
  || fail 'a debug build with an incomplete extension did not compile with a warning'
echo 'a debug build without a complete extension compiles'

# The debug app check accepts that core with the same incomplete extension, and still
# refuses it against the complete one.
ditto "$debug_app" "$work/no-extension/Annotator.app"
bare="$work/no-extension/Annotator.app"
cp build/rust/debug/annotator "$bare/Contents/Resources/annotator-core"
codesign --force --sign - --identifier com.nckrtl.annotator.core "$bare/Contents/Resources/annotator-core"
codesign --force --sign - "$bare"
ANNOTATOR_CHROME_EXTENSION_DIR="$work/incomplete" bash scripts/check-bundle.sh "$bare" >/dev/null \
  || fail 'check-bundle.sh refused a debug app built from an incomplete extension'
echo 'the debug app check accepts a build from an incomplete extension'
refuses 'annotator-core does not embed' \
  env ANNOTATOR_CHROME_EXTENSION_DIR="$built_extension" bash scripts/check-bundle.sh "$bare"

# Put the debug core with the extension back for later steps.
CARGO_TARGET_DIR="$PWD/build/rust" cargo build --manifest-path src-tauri/Cargo.toml
bash scripts/check-bundle.sh "$debug_app" >/dev/null
echo 'Bundle checks verified.'
