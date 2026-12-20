#!/usr/bin/env bash
# subspace-setup: set up and look after a Subspace fleet VM. Run as root.
#
#   subspace-setup [setup] [options]   set up or update this fleet (see --help)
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
#
# The host installer copies this payload to /opt/subspace/bootstrap and links /usr/local/sbin/subspace-setup to
# its launcher, /opt/subspace/bootstrap.setup (vm/setup-launcher.sh).
set -euo pipefail
umask 077
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

here=$(cd -- "$(dirname -- "$(realpath -- "${BASH_SOURCE[0]}")")" && pwd)
die() { printf 'subspace-setup: %s\n' "$*" >&2; exit 1; }
helper() { "$@" 8>&-; }
setup_fd=''
if [[ -e /proc/$$/fd/8 ]]; then setup_fd=8; fi

(( EUID == 0 )) || die 'Run with sudo.'
# shellcheck disable=SC1091
. /etc/os-release
case "${ID:-}:${VERSION_ID:-}" in
    ubuntu:24.04|debian:12) ;;
    *) die "Use Ubuntu 24.04 or Debian 12 (this is ${PRETTY_NAME:-unknown})." ;;
esac

need=()
command -v python3 >/dev/null || need+=(python3)
command -v git >/dev/null || need+=(git)
command -v openssl >/dev/null || need+=(openssl)
command -v curl >/dev/null || need+=(curl ca-certificates)
command -v nft >/dev/null || need+=(nftables)
dry_run=false
for arg in "$@"; do [[ $arg == --dry-run ]] && dry_run=true; done
if (( ${#need[@]} )); then
    # Setup cannot run, not even a dry run, without these; the one thing a dry run may change on the VM.
    "$dry_run" && printf 'subspace-setup: the dry run first installs %s, which setup needs to run.\n' "${need[*]}"
    helper apt-get update -qq
    DEBIAN_FRONTEND=noninteractive helper apt-get install -y --no-install-recommends "${need[@]}"
fi
command=${1:-setup}
case $command in
    irc-server) shift; SUBSPACE_SETUP_LOCK_FD=$setup_fd exec python3 -B "$here/irc_server.py" "$@" ;;
    lockdown) shift; helper "$here/lockdown.sh" "$@"; exit ;;
    providers) shift; helper "$here/providers.sh" "$@"; exit ;;
    audit) helper "$here/audit.sh"; exit ;;
    stargate-token) helper /usr/local/bin/subspace-fleetctl api-token; exit ;;
    status)
        if [[ -f /root/fleet/summary.env ]]; then helper cat /root/fleet/summary.env; fi
        if [[ -f /root/irc/summary.env ]]; then helper cat /root/irc/summary.env; fi
        helper systemctl --no-pager --plain list-units 'subspace-*' || true
        # Each engine's live memory limits and use, swap, and fleet processes killed for memory since boot.
        if [[ -x /usr/local/bin/subspace-fleetctl ]]; then helper /usr/local/bin/subspace-fleetctl memory || true; fi
        if [[ -x /usr/local/sbin/subspace-lockdown ]]; then
            helper /usr/local/sbin/subspace-lockdown status || true
        else
            printf '%s\n' 'Lockdown has never been applied on this VM.'
        fi
        exit 0
        ;;
    -h|--help|help) helper sed -n '2,21p' "${BASH_SOURCE[0]}"; set -- --help ;;
esac
SUBSPACE_SETUP_LOCK_FD=$setup_fd exec python3 -B "$here/fleet_setup.py" "$@"
