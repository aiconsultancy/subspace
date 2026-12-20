#!/usr/bin/env bash
# subspace-setup's launcher, installed as PAYLOAD.setup beside the payload tree it runs (receive-payload.sh).
#   PAYLOAD.setup [COMMAND ...]      run PAYLOAD's subspace-setup
#   subspace-setup status              summary, service state and memory
#   subspace-setup stargate-token      print the Stargate Fleet API token
#   subspace-setup lockdown confirm|rollback|status
# Lock before opening bootstrap, except for stable commands below and providers, which can wait for browser sign-in.
# Keep fd 8 with the command that owns the lock, not with any helpers that might outlive it.
set -euo pipefail
die() { printf 'subspace-setup: %s\n' "$*" >&2; exit 1; }

(( EUID == 0 )) || die 'Run with sudo.'
umask 077
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
stable_lockdown() {
    [[ -x /usr/local/sbin/subspace-lockdown ]] || die 'Lockdown has never been applied on this VM.'
    exec /usr/local/sbin/subspace-lockdown "$@"
}
case ${1:-setup} in
    -h|--help|help) sed -n '4,6p' "${BASH_SOURCE[0]}" ;;
    lockdown)
        case ${2:-} in
            confirm|rollback|status) shift; stable_lockdown "$@" ;;
        esac
        ;;
    stargate-token) exec /usr/local/bin/subspace-fleetctl api-token ;;
    status)
        if [[ -f /root/fleet/summary.env ]]; then cat /root/fleet/summary.env; fi
        if [[ -f /root/irc/summary.env ]]; then cat /root/irc/summary.env; fi
        systemctl --no-pager --plain list-units 'subspace-*' || true
        if [[ -x /usr/local/bin/subspace-fleetctl ]]; then /usr/local/bin/subspace-fleetctl memory || true; fi
        (stable_lockdown status) || true
        exit 0
        ;;
esac

# Kept identical to receive-payload.sh: both must lock before opening any code under bootstrap.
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
case ${1:-setup} in
    providers) lock_held=false ;;
    *) take_setup_lock; lock_held=true ;;
esac
launcher=$(realpath -- "${BASH_SOURCE[0]}")
tree=${launcher%.setup}
if "$lock_held" && [[ ! -e $tree && ! -L $tree ]]; then
    aside=("$tree".old.*)
    [[ ! -d ${aside[0]} ]] || die 'A payload upload stopped mid-swap; the previous tree is still aside. Rerun the upload.'
fi
entry=$tree/subspace-installer/vm/setup.sh
# Only an upload checks a version's contract. This launcher may survive an upload of a newer tree.
[[ -f $entry && ! -L $entry && -x $entry ]] || die 'The payload has no executable setup.sh. Run the host installer again.'
if "$lock_held"; then
    SUBSPACE_SETUP_LOCK_FD=8 exec "$entry" "$@"
fi
SUBSPACE_SETUP_LOCK_FD='' exec "$entry" "$@" 8>&-
