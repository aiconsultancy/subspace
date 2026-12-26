#!/usr/bin/env bash
# Build outside the fleet, using local Git object stores. Basic and briefing modes use their original pinned adapters.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
source_tree=${1:?Supply the path to the Suco checkout}
out=${2:?Supply an output directory}
mode=${3:-basic}
case "$mode" in
  basic|briefings|workflows) ;;
  *) echo "Choose basic, briefings or workflows" >&2; exit 1 ;;
esac
[[ $(bun --version) == 1.5.0 ]] || { echo "Use Bun 1.5.0" >&2; exit 1; }
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
PYTHONPATH="$here/../lib" python3 -B -c 'import sys; from suco import BUILDS; c = BUILDS[sys.argv[1]]; print(c.receipt + (c.adapter or ""))' "$mode" > "$stage/revisions"
{ read -r suco; read -r collection; read -r legacy; } < "$stage/revisions"
git -C "$source_tree" archive "$suco" | tar -xf - -C "$stage"
git -C "$here/../.." archive "$collection" abilities | tar -xf - -C "$stage"
head -n 2 "$stage/revisions" > "$stage/receipt"
if [[ -n $legacy ]]; then
  # Each previous adapter remains reproducible for existing installations.
  git -C "$here" show "$legacy:subspace-installer/suco/client.ts" > "$stage/abilities/_subspace/client.ts"
  git -C "$here" show "$legacy:subspace-installer/suco/server.ts" > "$stage/server.ts"
else
  cp "$here/client.ts" "$stage/abilities/_subspace/client.ts"
  cp "$here/server.ts" "$stage/"
fi
(
  cd "$stage"
  bun install --ignore-scripts --frozen-lockfile
  bun build server.ts --target=bun --minify --outfile=fleet.mjs
)
# Check the bundle before copying it to the operator's staging directory.
python3 -B - "$here/../lib" "$stage/fleet.mjs" "$mode" <<'PYTHON'
import hashlib
from pathlib import Path
import sys
sys.path.insert(0, sys.argv[1])
from suco import BUILDS
selected = BUILDS[sys.argv[3]]
digest = hashlib.sha256(Path(sys.argv[2]).read_bytes()).hexdigest()
if digest != selected.digest:
    sys.exit(f"Review the changed Suco build and pins before staging. Built SHA-256 {digest}")
print(f"Stage both files in {selected.directory}")
PYTHON
mkdir -p "$out"
cp "$stage/fleet.mjs" "$out/"
cp "$stage/receipt" "$out/revisions"
