#!/usr/bin/env bash
# The installer holds its exclusive lock for these grant transitions.
# Paths and the config argument are set by the sourcing installer.
# shellcheck disable=SC2154

request_grant_exists() {
    local grant=$etc/engineer-requests.json
    [[ -e $grant || -L $grant ]]
}

fail_closed_request_grant() {
    request_grant_exists || return 0
    # An installed reader that understands root-only can retain an existing root pair. Otherwise refuse everyone.
    python3 -B "$app/lib/engineer_admission.py" root-only || rm -f -- "$etc/engineer-requests.json"
}

narrow_request_grant() {
    local code
    # A fresh host can bootstrap Python if there are no existing admissions to protect.
    if ! command -v python3 >/dev/null && ! request_grant_exists; then return 0; fi
    if python3 -B "$1" narrow "$2"; then return 0; else code=$?; fi
    # EX_DATAERR means the command narrowed successfully despite invalid policy. All other failures must revoke.
    [[ $code == 65 ]] || fail_closed_request_grant || return
    return "$code"
}

stage_request_config() {
    # Narrow and prepare must see the same policy. Later edits to the source file are for the next install.
    if [[ ! -f $config ]] || ! install -m 0600 -- "$config" "$scratch/input-fleet.json"; then
        fail_closed_request_grant
        die 'Could not snapshot the fleet config; supply a regular file with --config.'
    fi
    config=$scratch/input-fleet.json
    narrow_request_grant "$here/lib/engineer_admission.py" "$config"
}

revoke_request_grant() {
    request_grant_exists || return 0
    python3 -B "$here/lib/engineer_admission.py" revoke || rm -f -- "$etc/engineer-requests.json"
}

publish_request_grant() {
    # Recheck host identities against the prepared inputs. Leave the install pending on any failure.
    python3 "$app/lib/runtime.py" grant-requests "$scratch" "$@" || return
    rm -f -- "$state/pending-fleet-checkouts" "$state/pending"
}
