#!/usr/bin/env bash
# Build outside the fleet, using local Git object stores. The fleet adapter comes from this checkout.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
source_tree=${1:?Supply the path to the Suco checkout}
out=${2:?Supply an output directory}
mode=${3:-basic}
case "$mode" in
  basic|briefings) ;;
  *) echo "Choose basic or briefings" >&2; exit 1 ;;
esac
[[ $(bun --version) == 1.5.0 ]] || { echo "Use Bun 1.5.0" >&2; exit 1; }
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
PYTHONPATH="$here/../lib" python3 -B -c 'import sys; from suco import pins; print(pins(sys.argv[1])[2], end="")' "$mode" > "$stage/revisions"
{ read -r suco; read -r collection; } < "$stage/revisions"
git -C "$source_tree" archive "$suco" | tar -xf - -C "$stage"
git -C "$here/../.." archive "$collection" abilities | tar -xf - -C "$stage"
if [[ $mode == basic ]]; then
  # The original five-tool adapter remains reproducible for existing installations.
  legacy=d986570fb2f1ca1e1a5df93e11bdec15b5b449ff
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
from suco import pins
DIRECTORY, DIGEST, _ = pins(sys.argv[3])
digest = hashlib.sha256(Path(sys.argv[2]).read_bytes()).hexdigest()
if digest != DIGEST:
    sys.exit(f"Review the changed Suco build and pins before staging. Built SHA-256 {digest}")
print(f"Stage both files in {DIRECTORY}")
PYTHON
mkdir -p "$out"
cp "$stage/fleet.mjs" "$stage/revisions" "$out/"
