#!/usr/bin/env bash
# Real Chrome for Testing with the built extension and the Rust helper (annotator-core).
# Needs macOS, a built extension (scripts/build.mjs) and the debug core
# (cargo build in apps/mac/src-tauri, or ANNOTATOR_CORE_BIN).
set -euo pipefail
dir="$(cd "$(dirname "$0")/.." && pwd)"
cd "$dir"
node tests/e2e/chrome-bridge.mjs
