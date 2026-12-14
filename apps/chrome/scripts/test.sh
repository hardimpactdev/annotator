#!/usr/bin/env bash
# Runs typecheck, build, unit/security tests, and isolated real-Chrome E2E verification.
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
node tests/e2e/chrome-bridge.mjs
