#!/usr/bin/env bash
# subspace-setup's launcher, installed as PAYLOAD.setup beside the payload tree it runs (receive-payload.sh).
#   PAYLOAD.setup [COMMAND ...]      run PAYLOAD's subspace-setup
#   setup-launcher.sh --check TREE   exit 0 if TREE meets the payload contract, else say what it lacks
# Only the commands that run fleet_setup.py or irc_server.py, which read the tree for minutes, take subspace-setup's
# lock, before opening the tree, and hand it to setup_inputs.py on descriptor 8; lockdown never waits on it.
set -euo pipefail
die() { printf 'subspace-setup: %s\n' "$*" >&2; exit 1; }

# The payload contract: what a tree must hold for this launcher, and for receive-payload.sh to publish it.
contract() {
    local tree=$1 path
    for path in subspace-installer subspace-installer/vm subspace-installer/lib; do
        [[ -d $tree/$path && ! -L $tree/$path ]] || { echo "The payload has no $path directory."; return 1; }
    done
    for path in setup.sh setup-launcher.sh setup_inputs.py fleet_setup.py irc_server.py; do
        path=$tree/subspace-installer/vm/$path
        [[ -f $path && ! -L $path ]] || { echo "The payload has no ${path#"$tree"/}."; return 1; }
    done
    [[ -x $tree/subspace-installer/vm/setup.sh ]] || { echo "The payload's setup.sh is not executable."; return 1; }
}

if [[ ${1:-} == --check ]]; then
    why=$(contract "$2") || { printf '%s\n' "$why" >&2; exit 1; }
    exit 0
fi
(( EUID == 0 )) || die 'Run with sudo.'
umask 077
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
launcher=$(realpath -- "${BASH_SOURCE[0]}")
tree=${launcher%.setup}
case ${1:-setup} in
    lockdown|providers|audit|stargate-token|status|-h|--help|help) ;;
    *)
        lock=/run/subspace-setup.lock
        [[ ! -L $lock ]] || die "$lock is a symbolic link; remove it, then try again."
        exec 8<>"$lock" || die "Could not open $lock."
        [[ -O $lock ]] || die "$lock belongs to another account; remove it, then try again."
        chmod 600 -- "$lock"
        if ! flock -n 8; then
            echo 'subspace-setup: waiting for another subspace-setup run or a payload upload on this VM to finish' >&2
            flock 8
        fi
        export SUBSPACE_SETUP_LOCK_FD=8
        ;;
esac
why=$(contract "$tree") || die "$why Run the host installer again."
exec "$tree/subspace-installer/vm/setup.sh" "$@"
