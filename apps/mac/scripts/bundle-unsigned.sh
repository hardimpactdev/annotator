#!/usr/bin/env bash
# Builds and assembles a clean, unsigned release `Annotator.app` bundle for secretless CI
# (`apple-signing-inputs.yml`) and Orbit's `macos.app_sign` signer.
#
#   Annotator.app/Contents/
#   ├── Info.plist                                  com.nckrtl.annotator, AnnotatorCommit, LSUIElement
#   ├── MacOS/Annotator                             thin arm64 Swift release executable (0755)
#   ├── Helpers/AnnotatorNative.app/
#   │   └── Contents/
#   │       ├── Info.plist                          com.nckrtl.annotator.native, LSUIElement
#   │       ├── MacOS/annotator-native              thin arm64 Swift release executable (0755)
#   │       └── Resources/Annotator.icns            macOS app icon (0644)
#   └── Resources/
#       ├── annotator-core                          thin arm64 Rust release executable (0755);
#       │                                           embeds the built Chrome extension
#       ├── Annotator.icns                          macOS app icon (0644)
#       └── *.bundle                                SwiftPM resource bundles (e.g. DesignKit)
#
# Usage:
#   apps/mac/scripts/bundle-unsigned.sh \
#     [--version <semver>] \
#     --commit <40-hex-sha> \
#     [--build <n[.n[.n]]>] \
#     [--out <dir>] \
#     [--zip <archive.zip>]
#
#   apps/mac/scripts/bundle-unsigned.sh --check <Annotator.app> --commit <40-hex-sha> [--version ..] [--build ..]
#     Runs the bundle checks on an existing bundle without building or changing it.
#
# The bundle holds no .js file: Orbit's signer refuses JavaScript outside a Safari extension.
# Never runs `codesign` or `security`, guarantees zero `_CodeSignature` directories in both
# `Annotator.app` and nested `AnnotatorNative.app`, normalizes Unix permissions (`0755` dirs +
# 3 arm64 MH_EXECUTE binaries, `0644` all other files), and packages deterministically with
# `/usr/bin/ditto -c -k --keepParent --norsrc --noextattr --noacl` plus a `<zip>.sha256` sidecar.
set -euo pipefail

CALLER_PWD="$PWD"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MAC_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$MAC_DIR"

source scripts/vm-build-cleanup.sh

SWIFT_BIN="${ANNOTATOR_SWIFT_BIN:-swift}"
CARGO_BIN="${ANNOTATOR_CARGO_BIN:-cargo}"

BUNDLE_NAME="Annotator.app"
BUNDLE_ID="com.nckrtl.annotator"
HELPER_BUNDLE_NAME="AnnotatorNative.app"
HELPER_BUNDLE_ID="com.nckrtl.annotator.native"
ICON_SOURCE="$MAC_DIR/src-tauri/icons/icon.icns"

die() {
    echo "bundle-unsigned: $*" >&2
    exit 1
}

usage() {
    cat >&2 <<'USAGE'
usage:
  apps/mac/scripts/bundle-unsigned.sh \
    [--version <semver>] \
    --commit <40-hex-sha> \
    [--build <n[.n[.n]]>] \
    [--out <dir>] \
    [--zip <archive.zip>]
  apps/mac/scripts/bundle-unsigned.sh --check <Annotator.app> --commit <40-hex-sha> \
    [--version <semver>] [--build <n[.n[.n]]>]
USAGE
}

RELEASE_VERSION=""
RELEASE_COMMIT=""
RELEASE_BUILD=""
OUT_DIR=""
ZIP_OUT=""
CHECK_APP=""

while (($#)); do
    case "$1" in
        --version)
            [[ $# -ge 2 && -n "${2:-}" ]] || die "--version requires a semantic version"
            RELEASE_VERSION="$2"
            shift 2
            ;;
        --commit)
            [[ $# -ge 2 && -n "${2:-}" ]] || die "--commit requires a 40-character lowercase hex commit SHA"
            RELEASE_COMMIT="$2"
            shift 2
            ;;
        --build)
            [[ $# -ge 2 && -n "${2:-}" ]] || die "--build requires a numeric CFBundleVersion"
            RELEASE_BUILD="$2"
            shift 2
            ;;
        --out)
            [[ $# -ge 2 && -n "${2:-}" ]] || die "--out requires a directory path"
            OUT_DIR="$2"
            shift 2
            ;;
        --zip)
            [[ $# -ge 2 && -n "${2:-}" ]] || die "--zip requires a .zip file path"
            ZIP_OUT="$2"
            shift 2
            ;;
        --check)
            [[ $# -ge 2 && -n "${2:-}" ]] || die "--check requires an Annotator.app path"
            CHECK_APP="$2"
            shift 2
            ;;
        -h | --help)
            usage
            exit 0
            ;;
        *)
            usage
            die "unknown argument '$1'"
            ;;
    esac
done

[[ "$(uname -s)" == Darwin ]] || die "builds on macOS only"
[[ ! -L "$ICON_SOURCE" && -f "$ICON_SOURCE" && -s "$ICON_SOURCE" ]] || die "missing app icon at $ICON_SOURCE"

if [[ -z "$RELEASE_VERSION" ]]; then
    RELEASE_VERSION="$(/usr/bin/python3 -I -c 'import json, sys; print(json.load(open(sys.argv[1]))["version"])' "$MAC_DIR/package.json")" \
        || die "could not read version from $MAC_DIR/package.json"
fi

SEMVER_PATTERN='^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$'
COMMIT_PATTERN='^[0-9a-f]{40}$'
BUILD_PATTERN='^[0-9]+(\.[0-9]+){0,2}$'

(( ${#RELEASE_VERSION} <= 64 )) && [[ "$RELEASE_VERSION" =~ $SEMVER_PATTERN ]] \
    || die "--version '$RELEASE_VERSION' must be a valid semantic version (1..64 chars, no +build metadata)"

[[ -n "$RELEASE_COMMIT" ]] || die "--commit <40-hex-sha> is required"
[[ "$RELEASE_COMMIT" =~ $COMMIT_PATTERN ]] \
    || die "--commit '$RELEASE_COMMIT' must be a full 40-character lowercase hexadecimal Git SHA"

RELEASE_BUILD="${RELEASE_BUILD:-${RELEASE_VERSION%%[-+]*}}"
[[ "$RELEASE_BUILD" =~ $BUILD_PATTERN ]] \
    || die "--build '$RELEASE_BUILD' must be one to three dot-separated integers"

if [[ -n "$OUT_DIR" ]]; then
    if [[ "$OUT_DIR" != /* ]]; then
        OUT_DIR="$CALLER_PWD/$OUT_DIR"
    fi
    OUT_DIR="${OUT_DIR%/}"
    [[ -n "$OUT_DIR" ]] || die "--out cannot be '/'"
    [[ ! -f "$OUT_DIR" && ! -L "$OUT_DIR" ]] || die "--out '$OUT_DIR' must be a directory path"
fi
if [[ -n "$ZIP_OUT" ]]; then
    if [[ "$ZIP_OUT" != /* ]]; then
        ZIP_OUT="$CALLER_PWD/$ZIP_OUT"
    fi
    [[ "$ZIP_OUT" == *.zip ]] || die "--zip '$ZIP_OUT' must end with .zip"
    [[ ! -d "$ZIP_OUT" && ! -L "$ZIP_OUT" ]] || die "--zip '$ZIP_OUT' must be a regular file path"
fi
if [[ -n "$CHECK_APP" ]]; then
    [[ -z "$OUT_DIR" && -z "$ZIP_OUT" ]] || die "--check takes no --out or --zip"
    [[ "$CHECK_APP" == /* ]] || CHECK_APP="$CALLER_PWD/$CHECK_APP"
elif [[ -z "$OUT_DIR" && -z "$ZIP_OUT" ]]; then
    OUT_DIR="$MAC_DIR/dist/unsigned"
fi

# The Chrome extension must be built first (packages/annotator, then apps/chrome).
# annotator-core embeds it; the release build fails without it.
EXTENSION_SOURCE="$MAC_DIR/../chrome/dist/extension"
[[ -f "$EXTENSION_SOURCE/manifest.json" ]] \
    || die "missing built Chrome extension at $EXTENSION_SOURCE; run bun run --cwd packages/annotator build && bun run --cwd apps/chrome build"

# Checks a bundle. With 1 as the second argument, it also normalizes the permissions.
stage_check_unsigned() {
    /usr/bin/python3 -I - "$1" "$BUNDLE_ID" "$HELPER_BUNDLE_ID" "$RELEASE_VERSION" "$RELEASE_BUILD" "$RELEASE_COMMIT" "$ICON_SOURCE" "$EXTENSION_SOURCE" "$2" <<'PY'
import os, plistlib, stat, struct, sys

app_root = sys.argv[1]
want_bundle_id, want_helper_id, want_version, want_build, want_commit, icon_source, extension_source = sys.argv[2:9]
normalize = sys.argv[9] == "1"

ALLOWED_EXECUTABLES = {
    "Contents/MacOS/Annotator",
    "Contents/Helpers/AnnotatorNative.app/Contents/MacOS/annotator-native",
    "Contents/Resources/annotator-core",
}
# annotator-core embeds these files of the built Chrome extension.
EXTENSION_FILES = (
    "manifest.json", "background.js", "popup.html", "popup.js", "popup.css",
    "icons/icon-16.png", "icons/icon-32.png", "icons/icon-48.png", "icons/icon-128.png",
)
REQUIRED_FILES = ALLOWED_EXECUTABLES | {
    "Contents/Info.plist",
    "Contents/Resources/Annotator.icns",
    "Contents/Helpers/AnnotatorNative.app/Contents/Info.plist",
    "Contents/Helpers/AnnotatorNative.app/Contents/Resources/Annotator.icns",
}
FORBIDDEN_BUNDLE_SUFFIXES = (
    ".app", ".xpc", ".framework", ".appex", ".plugin", ".kext", ".qlgenerator", ".mdimporter",
)
FORBIDDEN_NATIVE_SUFFIXES = (".dylib", ".so", ".node", ".exe", ".dll")
FORBIDDEN_EXEC_SCRIPT_SUFFIXES = (
    ".sh", ".bash", ".zsh", ".csh", ".ksh", ".command", ".tool", ".py", ".rb", ".pl", ".bat", ".cmd",
)
ALLOWED_NESTED_APP = "Contents/Helpers/AnnotatorNative.app"

def fail(msg):
    sys.stderr.write(f"bundle-unsigned: {msg}\n")
    sys.exit(1)

def is_arm64_mh_execute(hdr):
    if len(hdr) < 16:
        return False
    magic, cputype, _cpusubtype, filetype = struct.unpack_from("<IIII", hdr, 0)
    return magic == 0xFEEDFACF and cputype == 0x0100000C and filetype == 2

def is_macho_header(hdr):
    if len(hdr) < 4:
        return False
    magic = struct.unpack_from(">I", hdr, 0)[0]
    if magic in (0xFEEDFACE, 0xCEFAEDFE, 0xFEEDFACF, 0xCFFAEDFE, 0xCAFEBABF, 0xBFBAFECA):
        return True
    if magic == 0xCAFEBABE and len(hdr) >= 8:
        return 1 <= struct.unpack_from(">I", hdr, 4)[0] <= 32
    if magic == 0xBEBAFECA and len(hdr) >= 8:
        return 1 <= struct.unpack_from("<I", hdr, 4)[0] <= 32
    return False

def is_disallowed_nested_bundle(rel):
    if rel == ALLOWED_NESTED_APP:
        return False
    last = rel.rsplit("/", 1)[-1].lower()
    if any(last.endswith(ext) for ext in FORBIDDEN_BUNDLE_SUFFIXES):
        return True
    if last.endswith(".bundle"):
        return not rel.startswith("Contents/Resources/") or "/" in rel[len("Contents/Resources/"):]
    return False

root_st = os.lstat(app_root)
if not stat.S_ISDIR(root_st.st_mode):
    fail("staged bundle root is not a real directory")

seen_lower = set()
dirs = [os.fsencode(app_root)]
exec_files = []
non_exec_files = []
files_seen = set()
app_macos_children = []
helper_macos_children = []

def walk(dir_bytes, rel_prefix):
    for name_bytes in sorted(os.listdir(dir_bytes)):
        try:
            name = name_bytes.decode("utf-8", "strict")
        except UnicodeDecodeError:
            fail(f"non-UTF-8 filename in unsigned bundle under {rel_prefix or '.'}")
        if name in ("__MACOSX", ".DS_Store", "embedded.provisionprofile") or name.startswith("._"):
            fail(f"disallowed metadata/provisioning entry in unsigned bundle: {rel_prefix + '/' if rel_prefix else ''}{name}")
        if name == "_CodeSignature":
            fail(f"signature metadata present in unsigned bundle: {rel_prefix + '/' if rel_prefix else ''}{name}")
        if any(ord(ch) <= 0x1F or ord(ch) == 0x7F or ch in ("/", "\\") for ch in name):
            fail(f"unsafe filename in unsigned bundle: {name!r}")
        rel = f"{rel_prefix}/{name}" if rel_prefix else name
        lower = rel.lower()
        if lower in seen_lower:
            fail(f"case-colliding entry in unsigned bundle: {rel}")
        seen_lower.add(lower)
        full_bytes = os.path.join(dir_bytes, name_bytes)
        st = os.lstat(full_bytes)
        mode = stat.S_IMODE(st.st_mode)
        if stat.S_ISLNK(st.st_mode):
            fail(f"symlink not permitted in unsigned bundle: {rel}")
        if stat.S_ISDIR(st.st_mode):
            if is_disallowed_nested_bundle(rel):
                fail(f"disallowed nested bundle in unsigned bundle: {rel}")
            dirs.append(full_bytes)
            walk(full_bytes, rel)
        elif stat.S_ISREG(st.st_mode):
            files_seen.add(rel)
            if lower.endswith(".js"):
                fail(f"JavaScript file in the bundle: {rel}. The signer refuses .js files outside a Safari extension.")
            if rel_prefix == "Contents/MacOS":
                app_macos_children.append(name)
            elif rel_prefix == f"{ALLOWED_NESTED_APP}/Contents/MacOS":
                helper_macos_children.append(name)
            with open(full_bytes, "rb") as f:
                hdr = f.read(4096)
            if rel in ALLOWED_EXECUTABLES:
                if not is_arm64_mh_execute(hdr):
                    fail(f"{rel} is not a thin arm64 MH_EXECUTE Mach-O binary")
                exec_files.append(full_bytes)
            else:
                if rel.startswith("Contents/MacOS/") or rel.startswith(f"{ALLOWED_NESTED_APP}/Contents/MacOS/"):
                    fail(f"unexpected file in Contents/MacOS: {rel}")
                if rel in (
                    "Contents/Resources/Assets.car",
                    "Contents/Resources/icon.icns",
                    f"{ALLOWED_NESTED_APP}/Contents/Resources/Assets.car",
                    f"{ALLOWED_NESTED_APP}/Contents/Resources/icon.icns",
                ):
                    fail(f"disallowed icon/asset-catalog resource in unsigned bundle: {rel}")
                if is_macho_header(hdr):
                    fail(f"unexpected Mach-O binary outside signing policy: {rel}")
                if hdr[:4] == b"\x7fELF":
                    fail(f"unexpected ELF binary outside signing policy: {rel}")
                if any(lower.endswith(ext) for ext in FORBIDDEN_NATIVE_SUFFIXES):
                    fail(f"unexpected native binary or shared library outside signing policy: {rel}")
                if hdr[:2] == b"#!":
                    fail(f"unexpected executable script (#!) outside signing policy: {rel}")
                if (mode & 0o111) and any(lower.endswith(ext) for ext in FORBIDDEN_EXEC_SCRIPT_SUFFIXES):
                    fail(f"unexpected executable script outside signing policy: {rel}")
                non_exec_files.append(full_bytes)
        else:
            fail(f"unsupported special file in unsigned bundle: {rel}")

walk(os.fsencode(app_root), "")

for required in sorted(REQUIRED_FILES):
    if required not in files_seen:
        fail(f"required file missing from unsigned bundle: {required}")
if app_macos_children != ["Annotator"]:
    fail(f"unexpected Contents/MacOS entries: {app_macos_children}")
if helper_macos_children != ["annotator-native"]:
    fail(f"unexpected helper Contents/MacOS entries: {helper_macos_children}")

with open(os.path.join(app_root, "Contents/Resources/annotator-core"), "rb") as f:
    core = f.read()
built = sorted(
    os.path.relpath(os.path.join(d, n), extension_source)
    for d, _, names in os.walk(extension_source) for n in names
)
for name in sorted(set(EXTENSION_FILES) | set(built)):
    path = os.path.join(extension_source, name)
    if os.path.islink(path) or not os.path.isfile(path):
        fail(f"missing built Chrome extension file: {path}")
    with open(path, "rb") as f:
        if f.read() not in core:
            fail(f"annotator-core does not embed the built Chrome extension's {name}")

with open(icon_source, "rb") as f:
    want_icon = f.read()
if not want_icon.startswith(b"icns"):
    fail("source icon.icns does not start with icns header")
for icon_rel in ("Contents/Resources/Annotator.icns", f"{ALLOWED_NESTED_APP}/Contents/Resources/Annotator.icns"):
    with open(os.path.join(app_root, icon_rel), "rb") as f:
        if f.read() != want_icon:
            fail(f"{icon_rel} does not match source icon.icns")

with open(os.path.join(app_root, "Contents/Info.plist"), "rb") as f:
    info = plistlib.loads(f.read())
app_expect = {
    "CFBundleIdentifier": want_bundle_id,
    "CFBundleName": "Annotator",
    "CFBundleDisplayName": "Annotator",
    "CFBundleExecutable": "Annotator",
    "CFBundleIconFile": "Annotator",
    "CFBundlePackageType": "APPL",
    "CFBundleShortVersionString": want_version,
    "CFBundleVersion": want_build,
    "AnnotatorCommit": want_commit,
    "LSUIElement": True,
}
for key, want in app_expect.items():
    if info.get(key) != want:
        fail(f"Info.plist {key} is {info.get(key)!r}, expected {want!r}")
if "CFBundleIconName" in info:
    fail("Info.plist must not set CFBundleIconName")

with open(os.path.join(app_root, f"{ALLOWED_NESTED_APP}/Contents/Info.plist"), "rb") as f:
    helper_info = plistlib.loads(f.read())
helper_expect = {
    "CFBundleIdentifier": want_helper_id,
    "CFBundleName": "Annotator Capture",
    "CFBundleExecutable": "annotator-native",
    "CFBundleIconFile": "Annotator",
    "CFBundlePackageType": "APPL",
    "LSUIElement": True,
}
for key, want in helper_expect.items():
    if helper_info.get(key) != want:
        fail(f"helper Info.plist {key} is {helper_info.get(key)!r}, expected {want!r}")
if "CFBundleIconName" in helper_info:
    fail("helper Info.plist must not set CFBundleIconName")

if normalize:
    for d in dirs:
        os.chmod(d, 0o755)
    for f in exec_files:
        os.chmod(f, 0o755)
    for f in non_exec_files:
        os.chmod(f, 0o644)
PY
}

if [[ -n "$CHECK_APP" ]]; then
    [[ -d "$CHECK_APP" && ! -L "$CHECK_APP" ]] || die "--check '$CHECK_APP' is not a bundle folder"
    stage_check_unsigned "$CHECK_APP" 0
    echo "bundle-unsigned: $CHECK_APP passes the bundle checks"
    exit 0
fi

umask 022

STAGE_WORK="$(mktemp -d "${TMPDIR:-/tmp}/annotator-unsigned.XXXXXX")"
TMP_OUT_APP=""
TMP_ZIP=""
TMP_SHA=""
cleanup() {
    local status=$?
    if [[ -n "$TMP_SHA" && -e "$TMP_SHA" ]]; then
        rm -f "$TMP_SHA"
    fi
    if [[ -n "$TMP_ZIP" && -e "$TMP_ZIP" ]]; then
        rm -f "$TMP_ZIP"
    fi
    if [[ -n "$TMP_OUT_APP" && -e "$TMP_OUT_APP" ]]; then
        chmod -R u+w "$TMP_OUT_APP" 2>/dev/null || true
        rm -rf "$TMP_OUT_APP"
    fi
    if [[ -n "$STAGE_WORK" && -e "$STAGE_WORK" ]]; then
        chmod -R u+w "$STAGE_WORK" 2>/dev/null || true
        rm -rf "$STAGE_WORK"
    fi
    vm_build_cleanup "$status" "$MAC_DIR/build/swift-app" "$MAC_DIR/build/rust" "$MAC_DIR/build/swift-native"
}
trap cleanup EXIT
trap 'exit 143' TERM
trap 'exit 130' INT
trap 'exit 129' HUP

# Build all three release binaries without running codesign.
"$SWIFT_BIN" build --package-path app --scratch-path build/swift-app -c release >&2
APP_BIN_DIR="$("$SWIFT_BIN" build --package-path app --scratch-path build/swift-app -c release --show-bin-path)"
BUILT_APP_BIN="$APP_BIN_DIR/Annotator"
[[ ! -L "$BUILT_APP_BIN" && -f "$BUILT_APP_BIN" ]] || die "built app executable missing at $BUILT_APP_BIN"

"$SWIFT_BIN" build --package-path native --scratch-path build/swift-native -c release >&2
NATIVE_BIN_DIR="$("$SWIFT_BIN" build --package-path native --scratch-path build/swift-native -c release --show-bin-path)"
BUILT_NATIVE_BIN="$NATIVE_BIN_DIR/AnnotatorNative"
[[ ! -L "$BUILT_NATIVE_BIN" && -f "$BUILT_NATIVE_BIN" ]] || die "built helper executable missing at $BUILT_NATIVE_BIN"

CARGO_TARGET_DIR="$MAC_DIR/build/rust" "$CARGO_BIN" build --manifest-path src-tauri/Cargo.toml --release >&2
BUILT_CORE_BIN="$MAC_DIR/build/rust/release/annotator"
[[ ! -L "$BUILT_CORE_BIN" && -f "$BUILT_CORE_BIN" ]] || die "built core executable missing at $BUILT_CORE_BIN"

STAGE_APP="$STAGE_WORK/$BUNDLE_NAME"
STAGE_HELPER="$STAGE_APP/Contents/Helpers/$HELPER_BUNDLE_NAME"
mkdir -p \
    "$STAGE_APP/Contents/MacOS" \
    "$STAGE_APP/Contents/Resources" \
    "$STAGE_HELPER/Contents/MacOS" \
    "$STAGE_HELPER/Contents/Resources"

/usr/bin/ditto --norsrc --noextattr --noacl "$BUILT_APP_BIN" "$STAGE_APP/Contents/MacOS/Annotator"
/usr/bin/ditto --norsrc --noextattr --noacl "$BUILT_NATIVE_BIN" "$STAGE_HELPER/Contents/MacOS/annotator-native"
/usr/bin/ditto --norsrc --noextattr --noacl "$BUILT_CORE_BIN" "$STAGE_APP/Contents/Resources/annotator-core"

cp "$ICON_SOURCE" "$STAGE_APP/Contents/Resources/Annotator.icns"
cp "$ICON_SOURCE" "$STAGE_HELPER/Contents/Resources/Annotator.icns"

# Copy SwiftPM resource bundles (e.g. DesignKit_DesignKit.bundle) without xattrs or resource forks.
for bundle in "$APP_BIN_DIR"/*.bundle; do
    [[ -e "$bundle" ]] || continue
    /usr/bin/ditto --norsrc --noextattr --noacl "$bundle" "$STAGE_APP/Contents/Resources/$(basename "$bundle")"
done

cp "$MAC_DIR/app/Info.plist" "$STAGE_APP/Contents/Info.plist"
/usr/bin/plutil -replace CFBundleShortVersionString -string "$RELEASE_VERSION" "$STAGE_APP/Contents/Info.plist"
/usr/bin/plutil -replace CFBundleVersion -string "$RELEASE_BUILD" "$STAGE_APP/Contents/Info.plist"
/usr/bin/plutil -replace AnnotatorCommit -string "$RELEASE_COMMIT" "$STAGE_APP/Contents/Info.plist"
/usr/bin/plutil -convert xml1 "$STAGE_APP/Contents/Info.plist"
/usr/bin/plutil -lint "$STAGE_APP/Contents/Info.plist" >/dev/null

cp "$MAC_DIR/native/Helper-Info.plist" "$STAGE_HELPER/Contents/Info.plist"
/usr/bin/plutil -convert xml1 "$STAGE_HELPER/Contents/Info.plist"
/usr/bin/plutil -lint "$STAGE_HELPER/Contents/Info.plist" >/dev/null

# Verify Core Foundation can pack CFBundleVersion (CFBundleGetVersionNumber returns 0 on overflow).
packed="$(/usr/bin/python3 -I - "$STAGE_APP" <<'PY'
import ctypes, sys
cf = ctypes.CDLL("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")
cf.CFURLCreateFromFileSystemRepresentation.restype = ctypes.c_void_p
cf.CFURLCreateFromFileSystemRepresentation.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_long, ctypes.c_bool]
cf.CFBundleCreate.restype = ctypes.c_void_p
cf.CFBundleCreate.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
cf.CFBundleGetVersionNumber.restype = ctypes.c_uint32
cf.CFBundleGetVersionNumber.argtypes = [ctypes.c_void_p]
path = sys.argv[1].encode()
url = cf.CFURLCreateFromFileSystemRepresentation(None, path, len(path), True)
bundle = cf.CFBundleCreate(None, url) if url else None
if not bundle:
    sys.exit("CFBundleCreate failed")
print(cf.CFBundleGetVersionNumber(bundle))
PY
)" || die "could not read bundle version with Core Foundation"
[[ "$packed" =~ ^[0-9]+$ && "$packed" != 0 ]] \
    || die "Core Foundation cannot parse CFBundleVersion $RELEASE_BUILD (CFBundleGetVersionNumber returned ${packed:-nothing})"


stage_check_unsigned "$STAGE_APP" 1

if [[ -n "$OUT_DIR" ]]; then
    mkdir -p "$OUT_DIR"
    TMP_OUT_APP="$OUT_DIR/.${BUNDLE_NAME}.tmp.$$"
    rm -rf "$TMP_OUT_APP"
    /usr/bin/ditto --norsrc --noextattr --noacl "$STAGE_APP" "$TMP_OUT_APP"
    stage_check_unsigned "$TMP_OUT_APP" 1
    OUT_APP="$OUT_DIR/$BUNDLE_NAME"
    rm -rf "$OUT_APP"
    mv "$TMP_OUT_APP" "$OUT_APP"
    TMP_OUT_APP=""
fi

if [[ -n "$ZIP_OUT" ]]; then
    mkdir -p "$(dirname "$ZIP_OUT")"
    TMP_ZIP="$ZIP_OUT.tmp.$$"
    TMP_SHA="$ZIP_OUT.sha256.tmp.$$"
    rm -f "$TMP_ZIP" "$TMP_SHA"
    /usr/bin/ditto -c -k --keepParent --norsrc --noextattr --noacl "$STAGE_APP" "$TMP_ZIP"
    /usr/bin/python3 -I - "$TMP_ZIP" <<'PY'
import sys, zipfile

zip_path = sys.argv[1]
required = {
    "Annotator.app/Contents/Info.plist",
    "Annotator.app/Contents/MacOS/Annotator",
    "Annotator.app/Contents/Resources/annotator-core",
    "Annotator.app/Contents/Resources/Annotator.icns",
    "Annotator.app/Contents/Helpers/AnnotatorNative.app/Contents/Info.plist",
    "Annotator.app/Contents/Helpers/AnnotatorNative.app/Contents/MacOS/annotator-native",
    "Annotator.app/Contents/Helpers/AnnotatorNative.app/Contents/Resources/Annotator.icns",
}
with zipfile.ZipFile(zip_path, "r") as zf:
    names = set(zf.namelist())
    for name in names:
        if name.startswith("__MACOSX/") or "/._" in name or name.startswith("._") or name.endswith("/.DS_Store") or name == ".DS_Store":
            sys.exit(f"bundle-unsigned: zip contains AppleDouble/metadata entry: {name}")
        if "_CodeSignature" in name.split("/"):
            sys.exit(f"bundle-unsigned: zip contains signature metadata: {name}")
        if "embedded.provisionprofile" in name.split("/"):
            sys.exit(f"bundle-unsigned: zip contains provisioning profile: {name}")
        if not (name == "Annotator.app/" or name.startswith("Annotator.app/")):
            sys.exit(f"bundle-unsigned: zip contains unexpected root entry: {name}")
        if not name.endswith("/") and name.lower().endswith(".js"):
            sys.exit(f"bundle-unsigned: zip contains a JavaScript file: {name}")
    missing = required - names
    if missing:
        sys.exit(f"bundle-unsigned: zip missing required entries: {sorted(missing)}")
PY
    zip_sha="$(/usr/bin/shasum -a 256 "$TMP_ZIP" | awk '{print $1}')"
    printf '%s  %s\n' "$zip_sha" "$(basename "$ZIP_OUT")" > "$TMP_SHA"
    mv -f "$TMP_ZIP" "$ZIP_OUT"
    TMP_ZIP=""
    mv -f "$TMP_SHA" "${ZIP_OUT}.sha256"
    TMP_SHA=""
    echo "$ZIP_OUT"
else
    echo "$OUT_APP"
fi
