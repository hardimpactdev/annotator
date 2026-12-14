#!/usr/bin/env bash
# Builds (if needed) and installs the optional Annotator Chrome companion bridge.
# Never modifies Chrome Preferences, enables Developer mode, or touches live apps.
set -euo pipefail
dir="$(cd "$(dirname "$0")/.." && pwd)"
if [[ ! -f "$dir/dist/companion/cli.mjs" || ! -f "$dir/dist/extension/manifest.json" ]]; then
  node "$dir/scripts/build.mjs"
fi
exec node "$dir/dist/companion/cli.mjs" install --source-dir "$dir/dist" "$@"
