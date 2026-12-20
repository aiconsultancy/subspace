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
        shift
        [[ -x /opt/subspace-fleet/lib/providers.sh ]] || die 'The fleet is not installed yet. Run subspace-setup first.'
        exec /opt/subspace-fleet/lib/providers.sh "$@" ;;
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
take_setup_lock
launcher=$(realpath -- "${BASH_SOURCE[0]}")
tree=${launcher%.setup}
if [[ ! -e $tree && ! -L $tree ]]; then
    for ready in "$tree".old.*.state/ready; do
        [[ ! -f $ready || -L ${ready%/*} ]] || die 'A payload upload stopped mid-swap. Rerun the upload.'
    done
fi
publication=''
if [[ ${1:-} == --payload-id ]]; then
    [[ ${2:-} =~ ^[0-9a-f]{32}$ ]] || die 'Invalid payload publication ID.'
    [[ -f $tree/publication-id && ! -L $tree/publication-id && $(< "$tree/publication-id") == "$2" ]] ||
        die 'The payload published by this upload is no longer installed. Rerun the host installer.'
    publication=$2
    shift 2
fi
entry=$tree/subspace-installer/vm/setup.sh
# Only an upload checks a version's contract. This launcher may survive an upload of a newer tree.
[[ -f $entry && ! -L $entry && -x $entry ]] || die 'The payload has no executable setup.sh. Run the host installer again.'
# Routing and lock ownership are distinct: setup_inputs consumes the descriptor variable when it adopts the lock.
SUBSPACE_SETUP_LAUNCHED=1 SUBSPACE_SETUP_LOCK_FD=8 SUBSPACE_SETUP_PAYLOAD_ID="$publication" exec "$entry" "$@"
