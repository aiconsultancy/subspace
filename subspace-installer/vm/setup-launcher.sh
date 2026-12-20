#!/usr/bin/env bash
# subspace-setup's launcher, installed as PAYLOAD.setup beside the payload tree it runs (receive-payload.sh).
#   PAYLOAD.setup [COMMAND ...]      run PAYLOAD's subspace-setup
#   setup-launcher.sh --check TREE   print SUBSPACE-PAYLOAD-OK-1 if TREE meets this version's contract
# All payload Python entry points hold the setup lock. Lockdown recovery and the commands in the bypass table
# do not wait. Keep fd 8 with the command that owns the lock; close it in helpers so they cannot outlive the lock holder.
set -euo pipefail
die() { printf 'subspace-setup: %s\n' "$*" >&2; exit 1; }

# Executed scripts and the local Python import closure of the entry points in setup.sh.
executed=(install.sh vm/docker.sh vm/setup.sh vm/audit.sh vm/lockdown.sh vm/providers.sh)
startup=(
    vm/setup-launcher.sh vm/fleet_setup.py vm/irc_server.py vm/postgres_check.py vm/private_network.py vm/setup_inputs.py
    lib/agent_files.py lib/agentsview.py lib/crew_mapping.py lib/fleet_checkout.py lib/fleet_records.py
    lib/fleet_validate.py lib/github_policy.py lib/irc_accounts.py lib/memory.py lib/mockups.py lib/network.py
    lib/officer_code.py lib/roles.py lib/runtime.py lib/screenshots.py lib/sessions.py lib/standard_channels.py
    lib/toolchains.py lib/web.py lib/workspaces.py
)
contract() {
    local tree=$1 path root=$1/subspace-installer
    for path in subspace-installer subspace-installer/vm subspace-installer/lib; do
        [[ -d $tree/$path && ! -L $tree/$path ]] || { echo "The payload has no $path directory."; return 1; }
    done
    for path in "${executed[@]}" "${startup[@]}"; do
        [[ -f $root/$path && ! -L $root/$path ]] || { echo "The payload has no subspace-installer/$path."; return 1; }
    done
    for path in "${executed[@]}"; do
        [[ -x $root/$path ]] || { echo "The payload's ${path##*/} is not executable."; return 1; }
    done
}

if [[ ${1:-} == --check ]]; then
    [[ $# == 2 ]] || die "Usage: setup-launcher.sh --check TREE"
    why=$(contract "$2") || { printf '%s\n' "$why" >&2; exit 1; }
    printf '%s\n' SUBSPACE-PAYLOAD-OK-1
    exit 0
fi
(( EUID == 0 )) || die 'Run with sudo.'
umask 077
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
launcher=$(realpath -- "${BASH_SOURCE[0]}")
tree=${launcher%.setup}
if [[ ${1:-} == lockdown ]]; then
    case ${2:-} in
        confirm|rollback|status)
            [[ -x /usr/local/sbin/subspace-lockdown ]] || die 'Lockdown has never been applied on this VM.'
            shift; exec /usr/local/sbin/subspace-lockdown "$@" ;;
    esac
fi

take_setup_lock() {
    local lock=/run/subspace-setup.lock
    [[ ! -L $lock ]] || die "$lock is a symbolic link; remove it, then try again."
    exec 8<>"$lock" || die "Could not open $lock."
    [[ $(readlink /proc/self/fd/8) == "$lock" ]] || die "$lock changed while it was opened."
    [[ -O $lock ]] || die "$lock belongs to another account; remove it, then try again."
    chmod 600 -- "$lock"
    if ! flock -n 8; then
        echo 'waiting for another subspace-setup run or a payload upload on this VM to finish' >&2
        flock 8
    fi
}
# Kept identical to receive-payload.sh: both must lock before opening any code under bootstrap.
case ${1:-setup} in
    providers|stargate-token|status) ;;
    *) take_setup_lock ;;
esac
if [[ ! -e $tree && ! -L $tree ]]; then
    aside=("$tree".old.*)
    [[ ! -d ${aside[0]} ]] || die 'A payload upload stopped mid-swap; the previous tree is still aside. Rerun the upload.'
fi
entry=$tree/subspace-installer/vm/setup.sh
# Only an upload checks a version's contract. This launcher may survive an upload of a newer tree.
[[ -f $entry && ! -L $entry && -x $entry ]] || die 'The payload has no executable setup.sh. Run the host installer again.'
exec "$entry" "$@"
