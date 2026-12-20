#!/usr/bin/env bash
# The bootstrapped entry point for subspace-setup. The stable launcher owns its usage text.
# The host installer copies this payload to /opt/subspace/bootstrap and links /usr/local/sbin/subspace-setup to
# its launcher, /opt/subspace/bootstrap.setup (vm/setup-launcher.sh).
set -euo pipefail
umask 077
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

here=$(cd -- "$(dirname -- "$(realpath -- "${BASH_SOURCE[0]}")")" && pwd)
die() { printf 'subspace-setup: %s\n' "$*" >&2; exit 1; }
helper() { env -u SUBSPACE_SETUP_LOCK_FD "$@" 8>&-; }
(( EUID == 0 )) || die 'Run with sudo.'
if [[ ${SUBSPACE_SETUP_LAUNCHED:-} != 1 ]]; then
    # An older setup already in flight can relink the public command to setup.sh. Do not enter the tree directly.
    launcher=${here%/subspace-installer/vm}.setup
    [[ -x $launcher ]] || die 'The stable launcher is missing. Run the host installer again.'
    exec "$launcher" "$@" 8>&-
fi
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
    irc-server) shift; exec python3 -B "$here/irc_server.py" "$@" ;;
    lockdown) shift; helper "$here/lockdown.sh" "$@"; exit ;;
    audit) helper "$here/audit.sh"; exit ;;
esac
exec python3 -B "$here/fleet_setup.py" "$@"
