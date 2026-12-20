#!/usr/bin/env bash
# The installer holds its exclusive lock for these grant transitions.
# Paths and the config argument are set by the sourcing installer.
# shellcheck disable=SC2154

request_grant_exists() {
    [[ -e $request_grant || -L $request_grant ]]
}

narrow_request_grant() {
    # A fresh host can bootstrap Python if there are no existing admissions to protect.
    if ! command -v python3 >/dev/null && ! request_grant_exists; then return 0; fi
    python3 -B "$1" narrow "$2"
}

stage_request_config() {
    # Narrow and prepare must see the same policy. Later edits to the source file are for the next install.
    if [[ ! -f $config ]] || ! install -m 0600 -- "$config" "$scratch/input-fleet.json"; then
        printf 'subspace-fleet: Could not snapshot the fleet config; supply a regular file with --config.\n' >&2
        return 2
    fi
    config=$scratch/input-fleet.json
    narrow_request_grant "$here/lib/engineer_admission.py" "$config"
}

publish_request_grant() {
    # A changed admission stays guarded until the installer finishes durable pending-marker cleanup.
    python3 "$app/lib/runtime.py" grant-requests "$scratch" "$@"
}
