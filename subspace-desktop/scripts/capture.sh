#!/usr/bin/env bash
# Screenshot evidence from the debug capture build, isolated from the real
# user. Usage: scripts/capture.sh <out-dir> [steps]
#
# scripts/capture.py does the work; `scripts/capture.sh --help` lists the
# CAPTURE_* options, and docs/capture.md describes them. Never launch a
# capture build any other way.
set -euo pipefail

if ! command -v uv >/dev/null 2>&1; then
    case "$(uname -s)" in
        Darwin) install='brew install uv' ;;
        *) install='curl -LsSf https://astral.sh/uv/install.sh | sh' ;;
    esac
    echo "capture needs uv. Run \`mise install\` in subspace-desktop, or install it with: $install" >&2
    exit 2
fi
# uv leaves a lock file in its temporary folder, so it uses its cache, and
# capture.py restores the caller's TMPDIR for the fixture and its commands.
if [ -n "${TMPDIR+set}" ]; then
    export SUBSPACE_CAPTURE_TMPDIR="set:$TMPDIR"
else
    export SUBSPACE_CAPTURE_TMPDIR=unset
fi
uv_temporary="$(uv cache dir)"
mkdir -p "$uv_temporary"
TMPDIR="$uv_temporary" exec uv run --quiet --script "$(dirname "$0")/capture.py" "$@"
