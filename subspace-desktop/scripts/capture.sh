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
# uv run changes these, and uv leaves a lock file in its temporary folder,
# so uv uses its cache instead. capture.py gives the caller's values back to
# the fixture, the build and the fixture servers.
for name in PATH TMPDIR VIRTUAL_ENV UV UV_RUN_RECURSION_DEPTH; do
    if [ -n "${!name+set}" ]; then
        export "SUBSPACE_CAPTURE_CALLER_$name=set:${!name}"
    else
        export "SUBSPACE_CAPTURE_CALLER_$name=unset"
    fi
done
uv_temporary="$(uv cache dir)"
mkdir -p "$uv_temporary"
TMPDIR="$uv_temporary" exec uv run --quiet --script "$(dirname "$0")/capture.py" "$@"
