#!/usr/bin/env bash
# Build outside the fleet, using local Git object stores. The fleet adapter comes from this checkout.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
source_tree=${1:?Supply the path to the Suco checkout}
out=${2:?Supply an output directory}
[[ $(bun --version) == 1.5.0 ]] || { echo "Use Bun 1.5.0" >&2; exit 1; }
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
PYTHONPATH="$here/../lib" python3 -B -c 'from suco import RECEIPT; print(RECEIPT, end="")' > "$stage/revisions"
{ read -r suco; read -r collection; } < "$stage/revisions"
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
python3 -B - "$here/../lib" "$stage/fleet.mjs" <<'PYTHON'
import hashlib
from pathlib import Path
import sys
sys.path.insert(0, sys.argv[1])
from suco import DIGEST, DIRECTORY
digest = hashlib.sha256(Path(sys.argv[2]).read_bytes()).hexdigest()
if digest != DIGEST:
    sys.exit(f"Review the changed Suco build and pins before staging. Built SHA-256 {digest}")
print(f"Stage both files in {DIRECTORY}")
PYTHON
mkdir -p "$out"
cp "$stage/fleet.mjs" "$stage/revisions" "$out/"
