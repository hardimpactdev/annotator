#!/usr/bin/env bash
# Type checks, builds and unit-tests the extension. The end-to-end test needs the Mac
# app's Rust helper; run it with scripts/e2e.sh on macOS.
set -euo pipefail
dir="$(cd "$(dirname "$0")/.." && pwd)"
repo_root="$(cd "$dir/../.." && pwd)"

if [[ ! -f "$repo_root/packages/annotator/dist/web-anchor.js" ]]; then
  bun run --cwd "$repo_root/packages/annotator" build
fi

cd "$dir"
bun run typecheck
bun run build
bun test tests/unit/*.test.mjs
