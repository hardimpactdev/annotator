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
# Orbit's signer refuses .js files outside a Safari extension. annotator-core embeds the
# Chrome extension instead.
javascript=$(find "$app" -iname '*.js' ! -type d)
if [[ -n $javascript ]]; then
  echo "JavaScript files in the bundle; the signer refuses them:" >&2
  echo "$javascript" >&2
  exit 1
fi
[[ ! -e $app/Contents/Resources/chrome-extension ]] || { echo 'Contents/Resources/chrome-extension must not exist.' >&2; exit 1; }
# annotator-core embeds a complete built extension. The rule matches
# src-tauri/src/chrome_setup/extension_files.rs: every required file is present, and no
# entry is a symlink or special file. A debug core embeds nothing from an incomplete one.
source_extension=${ANNOTATOR_CHROME_EXTENSION_DIR:-"$(dirname "$0")/../../chrome/dist/extension"}
/usr/bin/python3 -I - "$source_extension" "$app/Contents/Resources/annotator-core" <<'PY'
import os, stat, sys
source, core_path = sys.argv[1:3]
REQUIRED = (
    "manifest.json", "background.js", "popup.html", "popup.js", "popup.css",
    "icons/icon-16.png", "icons/icon-32.png", "icons/icon-48.png", "icons/icon-128.png",
)

def built_files():
    if not os.path.isdir(source):
        return None
    found = []
    for folder, dirs, names in os.walk(source):
        for name in dirs + names:
            path = os.path.join(folder, name)
            mode = os.lstat(path).st_mode
            if stat.S_ISREG(mode):
                found.append(os.path.relpath(path, source))
            elif not stat.S_ISDIR(mode):
                return None
    return found if all(name in found for name in REQUIRED) else None

found = built_files()
if found is None:
    print(f"No complete Chrome extension at {source}; this build has none.")
    sys.exit(0)
with open(core_path, "rb") as f:
    core = f.read()
for name in found:
    with open(os.path.join(source, name), "rb") as f:
        if f.read() not in core:
            sys.exit(f"annotator-core does not embed {name} from {source}.")
PY
for pair in "$app:com.nckrtl.annotator" "$helper:com.nckrtl.annotator.native" "$app/Contents/Resources/annotator-core:com.nckrtl.annotator.core"; do
  signature=$(codesign -dvv "${pair%:*}" 2>&1)
  grep -qx "Identifier=${pair##*:}" <<<"$signature"
  codesign --verify --strict "${pair%:*}"
done
codesign --verify --deep --strict "$app"
echo 'App and helper identities and signatures verified.'
