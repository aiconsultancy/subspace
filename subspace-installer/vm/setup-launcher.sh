#!/usr/bin/env bash
# subspace-setup's launcher, installed as PAYLOAD.setup beside the payload tree it runs (receive-payload.sh).
# BEGIN USAGE
#   subspace-setup [setup] [options]   set up or update this fleet (see setup --help)
#   subspace-setup irc-server ...      run a shared IRC server on this host instead
#   subspace-setup providers [login P] model provider accounts (agents need one)
#   subspace-setup status              summary, service state and memory
#   subspace-setup audit               check that the VM is private
#   subspace-setup lockdown apply|confirm|rollback|status
#   subspace-setup secret irc-admin    print your IRC password (local IRC)
#   subspace-setup token               print a development API token for the admin
#   subspace-setup stargate-token      print the Stargate Fleet API token
#   subspace-setup irc-bundle          print this fleet's accounts for a shared IRC server
#   subspace-setup fleet-registration  print this fleet's details for another fleet's API
#   subspace-setup register-fleet -    register a further fleet (from stdin) with this VM's API
#   subspace-setup register-fleet-services FLEET_UUID -  register the fleet's service metadata from stdin
#   subspace-setup rename-officers     give an installed fleet's officers plain names (--help)
#   subspace-setup toolchains [detect] the recorded toolchains, or a proposal from the repositories
#   subspace-setup demo                seed the fictional demo data again
#   subspace-setup edit [FILE]         edit a file in /root/fleet (fleet.json) while no setup runs
# END USAGE
# Bootstrapped commands lock before opening the payload. Stable commands below do not need it.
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
    -h|--help|help)
        sed -n '/^# BEGIN USAGE$/,/^# END USAGE$/{ /^# \(BEGIN\|END\) USAGE$/d; s/^# //; p; }' "${BASH_SOURCE[0]}"
        exit 0 ;;
    providers)
        # The installed fleet's helper needs no lock. Before the fleet is installed, the payload's runs under it.
        if [[ -x /opt/subspace-fleet/lib/providers.sh ]]; then shift; exec /opt/subspace-fleet/lib/providers.sh "$@"; fi ;;
    lockdown)
        case ${2:-} in
            confirm|confirm-id|rollback|status) shift; stable_lockdown "$@" ;;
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

# safe_lock PATH [FD]: whether PATH may be a cooperating writer's lock: absolute, under real directories owned by
# root (or this account, which installed runs require to be root) that nobody else may write unless sticky, as
# /run/lock is, and naming a regular file of this account's: never a symbolic link, pipe or other entry, which is
# refused before anything opens it. Without FD, a missing lock is first created as a private file published by
# link(2), which never replaces an entry another writer made meanwhile; ask it before opening.
# With FD, also that FD holds PATH's own file now and nobody else may write it; ask it once locked or adopted, before
# any work.
safe_lock() {
    local dir=${1%/*} info fresh
    [[ $1 == /* ]] || return 1
    while :; do
        dir=${dir:-/}
        [[ -d $dir && ! -L $dir ]] && info=$(stat -c '%u %a' -- "$dir") || return 1
        [[ ${info% *} == 0 || ${info% *} == "$EUID" ]] || return 1
        (( ! (8#${info#* } & 8#022) || 8#${info#* } & 8#1000 )) || return 1
        [[ $dir == / ]] && break
        dir=${dir%/*}
    done
    if [[ -z ${2:-} && ! -e $1 && ! -L $1 ]]; then
        fresh=$(mktemp -- "${1%/*}/.${1##*/}.XXXXXX") || return 1
        ln -T -- "$fresh" "$1" 2>/dev/null || true  # Another writer's entry, if any, stays and is checked below.
        rm -f -- "$fresh"
    fi
    [[ -f $1 && ! -L $1 && $(stat -c %u -- "$1") == "$EUID" ]] || return 1  # Its mode is checked once held.
    [[ -n ${2:-} ]] || return 0
    [[ /proc/self/fd/$2 -ef $1 ]] && info=$(stat -L -c '%u %a' -- "/proc/self/fd/$2") || return 1
    [[ ${info% *} == "$EUID" ]] && (( ! (8#${info#* } & 8#022) ))
}

# The same as receive-payload.sh's, whose lock a host's run adopts instead (payload_test checks they match).
take_setup_lock() {
    local lock=/run/subspace-setup.lock
    [[ ! -L $lock ]] || die "$lock is a symbolic link; remove it, then try again."
    safe_lock "$lock" || die "$lock is not in a folder protected by root."
    exec 8<>"$lock" || die "Could not open $lock."
    [[ $(readlink /proc/self/fd/8) == "$lock" ]] || die "$lock changed while it was opened."
    [[ -O $lock ]] || die "$lock belongs to another account; remove it, then try again."
    chmod 600 -- "$lock"
    if ! flock -n 8; then
        echo 'waiting for another subspace-setup run or payload publication on this VM to finish' >&2
        flock 8
    fi
    safe_lock "$lock" 8 || die "$lock was replaced while it was being taken."
}
if [[ -v SUBSPACE_SETUP_LOCK_FD ]]; then
    lock=/run/subspace-setup.lock
    [[ $SUBSPACE_SETUP_LOCK_FD == 8 && -f /proc/self/fd/8 && ! -L $lock && -O $lock && $lock -ef /proc/self/fd/8 ]] ||
        die 'Invalid inherited setup lock.'
    flock -n 8 || die 'Could not adopt the inherited setup lock.'
    safe_lock "$lock" 8 || die 'Invalid inherited setup lock.'
else
    take_setup_lock
fi
launcher=$(realpath -- "${BASH_SOURCE[0]}")
tree=${launcher%.setup}
if [[ ! -e $tree && ! -L $tree ]]; then
    for ready in "$tree".old.*.state/ready; do
        [[ ! -f $ready || -L ${ready%/*} ]] || die 'A payload upload stopped mid-swap. Rerun the upload.'
    done
fi
entry=$tree/subspace-installer/vm/setup.sh
# Only an upload checks a version's contract. This launcher may survive an upload of a newer tree.
[[ -f $entry && ! -L $entry && -x $entry ]] || die 'The payload has no executable setup.sh. Run the host installer again.'
SUBSPACE_SETUP_ENTRY=$entry SUBSPACE_SETUP_LOCK_FD=8 exec "$entry" "$@"
