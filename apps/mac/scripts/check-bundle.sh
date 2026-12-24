#!/usr/bin/env bash
# Check host/helper LaunchServices metadata, supplied icons and inside-out signatures.
set -euo pipefail
app=${1:?usage: check-bundle.sh <Annotator.app>}
helper=$app/Contents/Helpers/AnnotatorNative.app
for pair in CFBundleIdentifier:com.nckrtl.annotator CFBundleExecutable:Annotator CFBundleName:Annotator CFBundleDisplayName:Annotator CFBundlePackageType:APPL LSUIElement:true CFBundleIconFile:Annotator; do
  key=${pair%%:*}; expected=${pair#*:}
  actual=$(/usr/libexec/PlistBuddy -c "Print :$key" "$app/Contents/Info.plist")
  [[ $actual == "$expected" ]] || { echo "Unexpected app $key: $actual" >&2; exit 1; }
done
for pair in CFBundleIdentifier:com.nckrtl.annotator.native CFBundleExecutable:annotator-native CFBundlePackageType:APPL LSUIElement:true CFBundleIconFile:Annotator; do
  key=${pair%%:*}; expected=${pair#*:}
  actual=$(/usr/libexec/PlistBuddy -c "Print :$key" "$helper/Contents/Info.plist")
  [[ $actual == "$expected" ]] || { echo "Unexpected helper $key: $actual" >&2; exit 1; }
done
[[ $(/usr/libexec/PlistBuddy -c 'Print :CFBundleName' "$helper/Contents/Info.plist") == 'Annotator Capture' ]]
cmp "$(dirname "$0")/../src-tauri/icons/icon.icns" "$app/Contents/Resources/Annotator.icns"
cmp "$app/Contents/Resources/Annotator.icns" "$helper/Contents/Resources/Annotator.icns"
for bundle in "$app" "$helper"; do
  [[ ! -e $bundle/Contents/Resources/icon.icns && ! -e $bundle/Contents/Resources/Assets.car ]]
  if /usr/libexec/PlistBuddy -c 'Print :CFBundleIconName' "$bundle/Contents/Info.plist" >/dev/null 2>&1; then
    echo 'App icons must use the supplied .icns, not an asset catalog.' >&2; exit 1
  fi
done
[[ -x $helper/Contents/MacOS/annotator-native && ! -e $app/Contents/Resources/annotator-native ]]
# The Chrome extension that Settings copies for Chrome. Same list as bundle-unsigned.sh.
extension=$app/Contents/Resources/chrome-extension
for file in manifest.json background.js popup.html popup.js popup.css icons/icon-16.png icons/icon-32.png icons/icon-48.png icons/icon-128.png; do
  [[ -f $extension/$file && ! -L $extension/$file ]] || { echo "Missing Chrome extension file: $file" >&2; exit 1; }
done
[[ $(/usr/bin/python3 -I -c 'import json, sys; print(json.load(open(sys.argv[1]))["name"])' "$extension/manifest.json") == 'Annotator Chrome Bridge' ]]
source_extension="$(dirname "$0")/../../chrome/dist/extension"
if [[ -d $source_extension ]]; then
  diff -r "$source_extension" "$extension" >/dev/null || { echo 'The bundled Chrome extension differs from apps/chrome/dist/extension.' >&2; exit 1; }
fi
for pair in "$app:com.nckrtl.annotator" "$helper:com.nckrtl.annotator.native" "$app/Contents/Resources/annotator-core:com.nckrtl.annotator.core"; do
  signature=$(codesign -dvv "${pair%:*}" 2>&1)
  grep -qx "Identifier=${pair##*:}" <<<"$signature"
  codesign --verify --strict "${pair%:*}"
done
codesign --verify --deep --strict "$app"
echo 'App and helper identities and signatures verified.'
