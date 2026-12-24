#!/usr/bin/env bash
# Build outside the fleet, using local Git object stores. No branch or worktree inputs.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
source_tree=${1:?Supply the path to the Suco checkout}
out=${2:?Supply an output directory}
suco=82315930ca1e9b21f14243373b7de782b8a80708
collection=5adde8e3c4491778496026943249f771e1ea12e5
[[ $(bun --version) == 1.5.0 ]] || { echo "Use Bun 1.5.0" >&2; exit 1; }
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
git -C "$source_tree" archive "$suco" | tar -xf - -C "$stage"
git -C "$here/../.." archive "$collection" abilities | tar -xf - -C "$stage"
cp "$here/client.ts" "$stage/abilities/_subspace/client.ts"
cp "$here/server.ts" "$stage/"
(
  cd "$stage"
  bun install --ignore-scripts --frozen-lockfile
  bun build server.ts --target=bun --minify --outfile=fleet.mjs
)
# Check the bundle before copying it to the operator's staging directory.
python3 -B - "$here/../lib" "$stage/fleet.mjs" "$suco" "$collection" <<'PYTHON'
import hashlib
from pathlib import Path
import sys
sys.path.insert(0, sys.argv[1])
from runtime import SUCO_DIGEST, SUCO_REVISIONS
digest = hashlib.sha256(Path(sys.argv[2]).read_bytes()).hexdigest()
if digest != SUCO_DIGEST or SUCO_REVISIONS.splitlines() != sys.argv[3:]:
    sys.exit(f"Review the changed Suco build and pins before staging. Built SHA-256 {digest}")
PYTHON
mkdir -p "$out"
cp "$stage/fleet.mjs" "$out/"
printf '%s\n%s\n' "$suco" "$collection" > "$out/revisions"
