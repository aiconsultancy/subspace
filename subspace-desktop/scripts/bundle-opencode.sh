#!/usr/bin/env bash
# Package the local GUI with the desktop release version. OpenCode supplies
# the external modules. No dependency installation or lifecycle scripts here.
set -euo pipefail
app="${1:?app bundle}"
version="${2:?desktop version}"
# Match the numeric desktop version even for local capture builds.
version="${version%%[-+]*}"
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "Invalid desktop version" >&2; exit 1; }
source_dir="$(cd "$(dirname "$0")/../../integrations/opencode-fleet-pairing" && pwd)"
dest="$app/Contents/Resources/subspace-fleet-opencode-pairing"
mkdir -p "$dest/dist"
bun build "$source_dir/src/gui.ts" --target=node --format=cjs --packages=external \
    --minify --outfile="$dest/dist/gui-experimental.cjs"
# Preserve the local plugin identity, including existing sealed fleets.
jq --arg version "$version" \
    '{name:"subspace-fleet-opencode-pairing", $version, license, type, exports}' \
    "$source_dir/package.json" >"$dest/package.json"
