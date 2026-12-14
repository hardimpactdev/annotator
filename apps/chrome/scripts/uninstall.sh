#!/usr/bin/env bash
# Removes the Annotator Chrome native messaging manifest, companion files, and Chrome surface manifests.
set -euo pipefail
dir="$(cd "$(dirname "$0")/.." && pwd)"
if [[ ! -f "$dir/dist/companion/cli.mjs" ]]; then
  node "$dir/scripts/build.mjs"
fi
exec node "$dir/dist/companion/cli.mjs" uninstall "$@"
