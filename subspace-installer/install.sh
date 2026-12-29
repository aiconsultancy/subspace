#!/usr/bin/env bash
set -euo pipefail
umask 077
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

scratch=
impeccable_stage=
installer_lock_busy=false
activated=false
# The gateways' InvocationIDs recorded before render (runtime.py record-invocations), and whether a restart has been
# submitted to systemd since (submit_services).
invocations=
services_submitted=false
cleanup_incomplete=false
clean_scratch() {
    if [[ -n $scratch ]]; then
        rm -rf -- "$scratch" || return
        scratch=
    fi
    if [[ -n $impeccable_stage ]]; then
        rm -rf -- "$impeccable_stage" || return
        impeccable_stage=
    fi
}

finish_install() {
    local code=$?
    trap '' INT TERM HUP  # A second signal must not replace the cleanup's outcome.
    local -a every=()
    # Reserve 75 for our lock and 76/77 for our activation and cleanup outcomes, not a child's status.
    case $code in
        75) if ! "$installer_lock_busy"; then code=1; fi ;;
        76|77) code=1 ;;
    esac
    # Before the commit point, a failure after render may have started the candidate's settings: runtime.py
    # stop-gateways stops, and confirms stopped, each gateway whose invocation changed since the record (each one
    # once a restart was submitted), leaving the unchanged live ones running.
    if (( code != 0 )) && [[ -n $invocations ]] && ! "$activated"; then
        if "$services_submitted"; then every=(--all); fi
        python3 "$app/lib/runtime.py" stop-gateways "$invocations" "${every[@]}" || cleanup_incomplete=true
        # A later restart can still load settings left on disk, even after a confirmed stop.
        # Guided setup must keep metadata revocations until a successful retry.
        if [[ ${action:-} == apply-prepared ]]; then cleanup_incomplete=true; fi
    fi
    [[ -z $scratch ]] || rm -rf -- "$scratch" || code=1
    [[ -z $impeccable_stage ]] || rm -rf -- "$impeccable_stage" || code=1
    # 77, for candidates that could still run (runtime.CLEANUP_INCOMPLETE_EXIT): guided setup keeps its metadata
    # revocations; and 76, for a failure after the commit point (runtime.POST_ACTIVATION_EXIT): retried, never undone.
    if "$cleanup_incomplete"; then code=77; fi
    if (( code != 0 )) && "$activated"; then
        printf 'subspace-fleet: the new Stargate gateway is active, but a later step failed; %s\n' \
            'run the installer again.' >&2
        code=76
    fi
    exit "$code"
}
trap 'exit 130' INT TERM HUP
trap finish_install EXIT

here=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
# The staged payload's Python helpers, which payload_snapshot sets: everything after the snapshot runs exactly what is
# validated and published, read as ${installer_lib:?} so a use before it fails. Earlier steps, and uninstall, which
# takes no snapshot, name "$here/lib" themselves.
installer_lib=
app=/opt/subspace-fleet
etc=/etc/subspace-fleet
request_grant=$etc/engineer-requests.json
# Shared with lib/engineer_grant.py, which validates it with the same pattern. Revocation needs only this.
if ! IFS= read -r request_guard_suffix < "$here/lib/engineer-admission.guard" ||
    [[ ! $request_guard_suffix =~ ^\.[a-z]+$ ]]; then
    printf 'subspace-fleet: The installer payload is incomplete; reinstall it.\n' >&2
    exit 1
fi
request_guard=$request_grant$request_guard_suffix
state=/var/lib/subspace-fleet
docker_gpg_sha256=1500c1f56fa9e26b9b8f42452a553675796ade0807cdce11975eb98170b3a570
action=install
reapply=false
# The restore unit's file (lib/install_restore.py), for install.sh upgrade --restore FILE alone.
restore=
config=
secrets=
app_secrets=
prune_secrets=false
dry_run=false
no_systemd=false
verify_toolchains=false
wait_for_install_lock=true
stargate_path=
plan_result=
stargate_output=
prepared_install=
late_values=
audit_identity=
defer_demo_overlay_user=false
irc_checkout=
installed_baseline=
bootstrap_preview=

usage() {
    cat <<'USAGE'
Usage: install.sh [install|upgrade|uninstall] [--config FILE] [--secrets FILE]
                  [--secrets-dir DIR] [--prune-secrets] [--dry-run] [--no-systemd]
                  [--verify-toolchains] [--no-wait] [--stargate-checkout DIR]
                  [--bootstrap-preview DIR]
       install.sh upgrade --restore FILE [--config FILE] [--secrets FILE] ...
Config is required for the first install. Upgrade reuses the saved inputs by
default. Uninstall stops the fleet and retains its accounts and persistent data.
--verify-toolchains runs each repository's basic check as a crew member would
after installing, and reports pass or fail per repository without failing.
Exit 75 is reserved for --no-wait when another fleet installer holds the lock. Exit 76: the new
Stargate gateway is active but a later step failed; run the installer again to finish. Exit 77:
a step failed before activation and candidate gateways may run on the next restart or still be running.
--stargate-checkout reuses guided setup's checkout for a dry run.
Internal guided setup actions: prepare-stargate CHECKOUT OUTPUT --config FILE --secrets FILE
[--secrets-dir DIR] [--audit-identity installed] [--irc-checkout DIR] [--defer-demo-overlay-user]
[--installed-baseline FILE]; apply-prepared DIR [LATE]. --audit-identity installed checks a remote
Fleet Audit channel as the installed rear admiral (dry run or prepare). --irc-checkout is setup's
local IRC checkout, which apply publishes; --defer-demo-overlay-user leaves the local demo's overlay
account to setup; --installed-baseline is setup's record of the installed inputs it read.
--bootstrap-preview checks the incoming bootstrap during a guided dry run only.
--restore is the Chief Engineer's restore unit's: a real upgrade by this installer version that refreshes no
repository and keeps only the Engineer requesters on both the current and the saved list, as a reapply does.
With systemd as PID 1, --no-systemd (install, upgrade or uninstall) is refused
while the Chief Engineer is installed or the config enables it; run without it,
or turn the Engineer off with a normal run first.
Internal guided setup action: prepare-engineer-sudo.
USAGE
}

die() { printf 'subspace-fleet: %s\n' "$*" >&2; exit 1; }

staged_input_limit() {
    # Shared with lib/agent_files.py, which validates it with the same pattern; read under the installer lock, so
    # an incomplete payload goes through the same revocation as a failed snapshot.
    local limit
    IFS= read -r limit < "$here/lib/staged-input.bytes" && [[ $limit =~ ^[1-9][0-9]{0,9}$ ]] && printf '%s\n' "$limit"
}

snapshot_config() {
    # perl-base is Essential on the supported systems, including hosts that have not installed Python yet.
    # Open non-blocking before checking the descriptor so a FIFO cannot hold the installer or retain its old grant.
    perl -MFcntl=O_RDONLY,O_NONBLOCK -e '
        sysopen(my $source, $ARGV[0], O_RDONLY | O_NONBLOCK) or exit 1;
        -f $source or exit 1;
        my $remaining = $ARGV[1] + 1;
        while ($remaining) {
            my $size = sysread($source, my $bytes, $remaining < 65536 ? $remaining : 65536);
            defined($size) or exit 1;
            last unless $size;
            $remaining -= $size;
            exit 1 unless $remaining;
            print $bytes or exit 1;
        }
        close(STDOUT) or exit 1;
    ' -- "$1" "$staged_input_bytes" > "$2"  # agent_files.MAX_BYTES, also enforced by the staged readers.
}

request_files_present() {
    # Unlike Bash's file tests, lstat distinguishes absence from denied access. perl-base is Essential.
    perl -MErrno=ENOENT -e 'exit(lstat($ARGV[0]) ? 0 : $! == ENOENT ? 1 : 2)' -- "$1"
}

revoke_request_grant() {
    # Succeeds once the guard is durable; an unconfirmed drain of existing handlers is reported, not failed.
    if ! mkdir -p -- "$etc" ||
        ! { (set -o noclobber; : > "$request_guard") 2>/dev/null || [[ -e $request_guard || -L $request_guard ]]; } ||
        ! sync -- "$etc"; then
        printf 'subspace-fleet: Could not durably raise the Engineer admission guard.\n' >&2
        return 1
    fi
    # New non-root requests are already refused. Give existing handlers a bounded drain using the shared lock.
    command -v python3 >/dev/null && python3 -B "$here/lib/engineer_admission.py" drain ||
        printf 'subspace-fleet: %s\n' >&2 \
            'Non-root Engineer admissions are guarded; the handler drain could not be confirmed.'
}

prepare_request_grant() {
    local code
    local -r invalid_policy=65  # Narrowed successfully, but bad policy stops the installation.
    if ! command -v python3 >/dev/null; then
        if request_files_present "$request_grant"; then
            revoke_request_grant || die 'Could not durably revoke the local Engineer request grant.'
            bootstrap_python || return
        elif [[ $? == 1 ]]; then
            return 0  # Nothing to revoke on a new install before Python is installed.
        else
            revoke_request_grant || die 'Could not durably revoke the local Engineer request grant.'
            return 1
        fi
    fi
    if python3 -B "$here/lib/engineer_admission.py" narrow "$config"; then return 0
    else code=$?
    fi
    if [[ $code == "$invalid_policy" ]]; then return "$code"; fi
    revoke_request_grant || die 'Could not durably revoke the local Engineer request grant.'
    printf 'subspace-fleet: Could not prepare Engineer admissions; non-root requests are closed.\n' >&2
    return "$code"
}

refuse_restore() {
    local arg
    for arg; do [[ $arg != --restore ]] || die 'A restore is only for install.sh upgrade.'; done
}

prepare_stargate_entry() {
    (( $# >= 3 )) && [[ $2 != -* && $3 != -* ]] ||
        die 'prepare-stargate needs CHECKOUT, OUTPUT, --config and --secrets.'
    action=$1
    stargate_path=$(realpath -- "$2")
    stargate_output=$(realpath -m -- "$3")
    shift 3
    # Its own allowlist: explicit inputs and the audit identity, nothing else.
    while (( $# )); do
        case $1 in
            --config) config=${2:?missing config file}; shift 2 ;;
            --secrets) secrets=${2:?missing secrets file}; shift 2 ;;
            --secrets-dir) app_secrets=${2:?missing secrets directory}; shift 2 ;;
            --defer-demo-overlay-user) defer_demo_overlay_user=true; shift ;;
            --irc-checkout) irc_checkout=$(realpath -- "${2:?missing IRC checkout}"); shift 2 ;;
            --installed-baseline) installed_baseline=$(realpath -- "${2:?missing installed baseline}"); shift 2 ;;
            --audit-identity)
                [[ ${2:-} == installed ]] || die 'The only other audit identity is installed.'
                audit_identity=$2; shift 2 ;;
            *) die 'prepare-stargate needs CHECKOUT, OUTPUT, --config and --secrets.' ;;
        esac
    done
    [[ -f $config && -f $secrets ]] || die 'prepare-stargate needs CHECKOUT, OUTPUT, --config and --secrets.'
    # Guided setup's record of the installed inputs it read: a prepare without it could adopt a change it never saw.
    [[ -n $installed_baseline && -f $installed_baseline ]] ||
        die 'prepare-stargate needs --installed-baseline, the record of the installed inputs setup read.'
    [[ -z $app_secrets || -d $app_secrets ]] || die 'The secrets directory does not exist.'
}

apply_prepared_entry() {
    (( $# == 2 || $# == 3 )) || die 'apply-prepared needs DIR and, optionally, LATE.'
    action=$1
    prepared_install=$(realpath -- "$2")
    if (( $# == 3 )); then late_values=$(realpath -- "$3"); fi
    config=$prepared_install/fleet.json
    secrets=$prepared_install/secrets.json
    [[ -f $config && -f $secrets && ( -z $late_values || -f $late_values ) ]] || die 'apply-prepared needs DIR and, optionally, LATE.'
}

case ${1:-} in
    prepare-stargate) refuse_restore "$@"; prepare_stargate_entry "$@"; shift "$#" ;;
    apply-prepared) refuse_restore "$@"; apply_prepared_entry "$@"; shift "$#" ;;
    *)
        while (( $# )); do
            case $1 in
                install|upgrade|uninstall|prepare-engineer-sudo) action=$1; shift ;;
                --config) config=${2:?missing config file}; shift 2 ;;
                --secrets) secrets=${2:?missing secrets file}; shift 2 ;;
                --secrets-dir) app_secrets=${2:?missing secrets directory}; shift 2 ;;
                --prune-secrets) prune_secrets=true; shift ;;
                --dry-run) dry_run=true; shift ;;
                --no-systemd) no_systemd=true; shift ;;
                --verify-toolchains) verify_toolchains=true; shift ;;
                --no-wait) wait_for_install_lock=false; shift ;;
                --reapply) reapply=true; shift ;;
                --restore)
                    [[ -z $restore ]] || die 'Specify only one restore file.'
                    restore=${2:?missing restore file}; shift 2 ;;
                --stargate-checkout)
                    [[ -z $stargate_path ]] || die 'Specify only one Stargate checkout.'
                    stargate_path=$(realpath -- "${2:?missing Stargate path}"); shift 2 ;;
                --bootstrap-preview) bootstrap_preview=$(realpath -- "${2:?missing bootstrap directory}"); shift 2 ;;
                --plan-result)
                    [[ -z $plan_result ]] || die 'Specify only one plan result.'
                    plan_result=$(realpath -m -- "${2:?missing plan result}"); shift 2 ;;
                --audit-identity)
                    [[ ${2:-} == installed ]] || die 'The only other audit identity is installed.'
                    audit_identity=$2; shift 2 ;;
                --help|-h) usage; exit ;;
                *) die "Unknown argument $1" ;;
            esac
        done
        [[ -z $stargate_path || $dry_run == true ]] || die 'A staged checkout needs a dry run.'
        [[ -z $plan_result || $dry_run == true ]] || die 'A plan result needs a dry run.'
        [[ -z $audit_identity || $dry_run == true ]] ||
            die 'An audit identity is for a dry run or prepare-stargate.'
        if [[ $action == prepare-engineer-sudo ]]; then
            [[ -z $config$secrets$app_secrets$stargate_path$plan_result$audit_identity$bootstrap_preview &&
                $prune_secrets == false && $dry_run == false && $no_systemd == false && $verify_toolchains == false ]] ||
                die 'prepare-engineer-sudo accepts no fleet or dry-run options.'
        elif [[ $action == uninstall ]]; then
            [[ -z $config && -z $secrets && -z $app_secrets && $prune_secrets == false &&
                -z $stargate_path$plan_result$audit_identity ]] ||
                die 'Uninstall uses the installed fleet.'
        fi
        # Named for its action, never the default one, and with no other mode: refused before anything is read.
        # Nor does a restore prune keys or run the repositories' checks, which may download.
        if [[ -n $restore ]]; then
            [[ $action == upgrade && $dry_run == false && $reapply == false && $no_systemd == false &&
                -z $stargate_path ]] ||
                die 'A restore is only for a real install.sh upgrade, with no other mode.'
            [[ $prune_secrets == false && $verify_toolchains == false ]] ||
                die 'A restore neither prunes secrets nor verifies toolchains.'
        fi
    ;;
esac
stargate_options=()
if [[ -n $stargate_path ]]; then stargate_options+=(--stargate-checkout "$stargate_path"); fi
if [[ -n $plan_result ]]; then stargate_options+=(--plan-result "$plan_result"); fi
if [[ -n $audit_identity ]]; then stargate_options+=(--audit-identity "$audit_identity"); fi
# Officers' commands, such as git, run as their own users from this directory, and fail where they cannot reach it:
# below a private home or /root, or in a cloud agent's work folder. Run from /, with paths made absolute against
# the physical directory, so a symlink on the way that changes afterwards cannot move them.
caller=$(pwd -P)
[[ -z $config || $config == /* ]] || config=$caller/$config
[[ -z $secrets || $secrets == /* ]] || secrets=$caller/$secrets
[[ -z $app_secrets || $app_secrets == /* ]] || app_secrets=$caller/$app_secrets
[[ -z $restore || $restore == /* ]] || restore=$caller/$restore
[[ -z $bootstrap_preview || ( $dry_run == true && $action != uninstall ) ]] ||
    die '--bootstrap-preview needs an install or upgrade dry run.'
[[ $reapply == false || ( $action == upgrade && $dry_run == false ) ]] || die '--reapply needs a real upgrade.'
if ! "$dry_run"; then
    (( EUID == 0 )) || die 'Run the installer as root.'
fi
cd /
# The restore file is checked whole against this installer's payload before the run takes its lock or changes
# anything; install_restore.py names what is wrong in a fixed sentence and never quotes the file.
if [[ -n $restore ]]; then
    command -v python3 >/dev/null || die 'A restore needs python3, which it never installs.'
    python3 -B "$here/lib/install_restore.py" check "$restore" --build ||
        die 'The restore stopped before changing anything.'
fi

# Installed defaults are resolved only after a mutating run holds the installer lock.
resolve_inputs() {
    case $action in install|upgrade) ;; *) return 0 ;; esac
    config=${config:-$etc/fleet.json}
    if [[ ! -f $config ]]; then
        if ! "$dry_run"; then revoke_request_grant || die 'Could not guard local requests.'; fi
        die 'Supply an existing fleet config with --config.'
    fi
    if [[ $(realpath -- "$config") == "$etc/fleet.json" ]]; then
        secrets=${secrets:-$etc/secrets.json}
    else
        if [[ -z $secrets ]]; then
            secrets=${config%.json}.secrets.json
            if [[ $action == upgrade && ! -e $secrets && -f $etc/secrets.json ]]; then
                secrets=$etc/secrets.json
            fi
        fi
        if [[ -z $app_secrets && -e ${config%.json}.secrets ]]; then
            app_secrets=${config%.json}.secrets
        fi
    fi
    [[ -z $app_secrets || -d $app_secrets ]] || die 'The secrets directory does not exist.'
    [[ $prune_secrets == false || -n $app_secrets ]] || die '--prune-secrets requires a secrets directory.'
}

# Plan, the systemd-mode check and prepare use the same candidate, even if the caller edits the input meanwhile:
# for a mutating run, snapshotted under the installer lock, from one descriptor of a regular file (installer_io.py).
snapshot_inputs() {
    scratch=$(mktemp -d)
    # Neither a cache beside the source nor one inherited from the caller may supply installer bytecode.
    mkdir -m 0700 -- "$scratch/pycache"
    export PYTHONPYCACHEPREFIX="$scratch/pycache" PYTHONDONTWRITEBYTECODE=1
    if [[ -n $config ]]; then
        if "$dry_run"; then
            python3 "$here/lib/installer_io.py" snapshot-input "$config" "$scratch/input-fleet.json"
        elif ! staged_input_bytes=$(staged_input_limit); then
            if [[ $action != prepare-stargate ]]; then revoke_request_grant || die 'Could not guard local requests.'; fi
            die 'The installer payload is incomplete; reinstall it.'
        elif ! snapshot_config "$config" "$scratch/input-fleet.json"; then
            if [[ $action != prepare-stargate ]]; then revoke_request_grant || die 'Could not guard local requests.'; fi
            die 'Could not snapshot the fleet configuration.'
        fi
        config=$scratch/input-fleet.json
    fi
}

# shellcheck disable=SC1091
. /etc/os-release
case "${ID:-}:${VERSION_ID:-}" in
    ubuntu:24.04|debian:12) ;;
    *) die 'Use Ubuntu 24.04 or Debian 12.' ;;
esac
arch=$(dpkg --print-architecture)
[[ $arch == amd64 || $arch == arm64 ]] || die "Unsupported architecture $arch."

dry_plan() {
    command -v python3 >/dev/null || die 'Install python3 to validate a dry run.'
    if [[ $action == uninstall ]]; then
        printf 'Would %sremove installed programs and units. Fleet state and system packages are retained.\n' "$(if ! "$no_systemd"; then printf 'disable fleet services and '; fi)"
    else
        plan=(plan --payload-manifest "$manifest" "${stargate_options[@]}" --stage "$scratch" "$config" "$secrets" "$prune_secrets")
        if [[ -n $app_secrets ]]; then plan+=(--secrets-dir "$app_secrets"); fi
        if [[ -n $bootstrap_preview ]]; then plan+=(--bootstrap-preview "$bootstrap_preview"); fi
        # The plan says what this run would do: with --no-systemd, leave swap as it is.
        if "$no_systemd"; then plan+=(--no-systemd); fi
        python3 "$runtime" "${plan[@]}"
        printf 'Would install packages and pinned %s binaries, converge service files, and apply optional fleet registration.\n' "$arch"
        if "$no_systemd"; then
            printf 'Would skip systemd and container startup.\n'
        fi
    fi
}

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

# Take the installer's lock on file descriptor 9, which it holds until it exits: wait for it, or with --no-wait
# exit 75 when another fleet installer holds it. Its cooperating writers (engineer_model.INSTALL_LOCK) lock this one
# root-owned file and never replace or remove it, so once held the path must still name it.
acquire_install_lock() {
    local code
    safe_lock "$1" || die "The fleet installer lock $1 is not protected by root."
    if [[ ${action:-} == apply-prepared && -n ${SUBSPACE_INSTALL_LOCK_FD:-} ]]; then
        [[ $SUBSPACE_INSTALL_LOCK_FD =~ ^[0-9]+$ && /proc/self/fd/$SUBSPACE_INSTALL_LOCK_FD -ef $1 ]] ||
            die 'The inherited installer lock is not the fleet installer lock.'
        exec 9>&"$SUBSPACE_INSTALL_LOCK_FD"
        flock -n 9 || die 'Another process holds the fleet installer lock, not the setup run that passed it on.'
        safe_lock "$1" 9 || die 'The inherited installer lock is not the fleet installer lock.'
        return
    fi
    # The Chief Engineer's reapply already holds this file description on descriptor 9.
    if [[ ! /proc/self/fd/9 -ef $1 ]]; then
        exec 9>>"$1"  # safe_lock made it if missing; appending never truncates it.
    fi
    if "$wait_for_install_lock"; then
        flock 9
    elif flock -n -E 75 9; then
        :
    else
        code=$?
        if (( code == 75 )); then
            installer_lock_busy=true
            printf 'subspace-fleet: installer lock held\n' >&2
        fi
        exit "$code"
    fi
    safe_lock "$1" 9 || die 'The fleet installer lock was replaced or is not protected: refusing it.'
}
# apt and dpkg run from /, never from the caller's working directory.
apt_get() { (cd / && DEBIAN_FRONTEND=noninteractive apt-get "$@"); }
package_installed() { [[ $(cd / && dpkg-query -W -f '${db:Status-Status}' "$1" 2>/dev/null) == installed ]]; }

ensure_packages() {
    local package
    local -a missing=()
    for package in "$@"; do
        package_installed "$package" || missing+=("$package")
    done
    if (( ${#missing[@]} )); then
        apt_get update -qq
        apt_get install -y --no-install-recommends "${missing[@]}"
    fi
}

# Ubuntu's needrestart restarts a service as soon as a package replaces a library it uses, whatever its agents are
# doing. Leave ours on its list of pending restarts, for 'subspace-fleetctl restart' or 'reboot' to clear. Its restart
# mode is the operator's: it covers every service on the VM.
defer_library_restarts() {
    cat >"$scratch/needrestart.conf" <<'CONF'
# Managed by the Subspace fleet installer.
$nrconf{override_rc}->{qr(^subspace-)} = 0;
CONF
    install -d -m 0755 /etc/needrestart/conf.d
    replace_file "$scratch/needrestart.conf" /etc/needrestart/conf.d/subspace-fleet.conf 0644
}

systemd_running() {
    grep -qxF systemd /proc/1/comm 2>/dev/null
}
# Without systemd as PID 1, only --no-systemd or a dry run goes on: refused in Bash, before python3 is installed.
check_systemd_host() {
    systemd_running || "$no_systemd" || "$dry_run" || die 'Use --no-systemd when PID 1 is not systemd.'
}
check_systemd_host

bootstrap_python() {
    if "$dry_run"; then
        command -v python3 >/dev/null || die 'Install python3 to validate a dry run.'
    elif [[ $action == prepare-stargate ]]; then
        command -v python3 >/dev/null || die 'Install python3 before preparing Stargate.'
    elif [[ $action != uninstall && $action != prepare-engineer-sudo ]] && ! command -v python3 >/dev/null; then
        ensure_packages python3
    fi
}
finalise_install() {
    local admission_error=0
    python3 -B "$app/lib/engineer_admission.py" publish "$@" || admission_error=$?
    # Fleet activation is complete independently of admission. A changed grant remains guarded through this sync.
    rm -f -- "$state/pending-fleet-checkouts" "$state/pending" && sync -- "$state" || return
    (( admission_error == 0 )) || return "$admission_error"
    clean_scratch || return
    python3 -B "$app/lib/engineer_admission.py" finish
}

if ! "$dry_run" && [[ $action != prepare-stargate ]]; then
    acquire_install_lock /run/lock/subspace-fleet.lock
fi
resolve_inputs
if "$dry_run"; then bootstrap_python; fi
snapshot_inputs
if ! "$dry_run" && [[ $action == install || $action == upgrade || $action == apply-prepared ]]; then
    prepare_request_grant || exit
fi
bootstrap_python

# With systemd running, --no-systemd stages files that a running Chief Engineer would act on: refused, before anything
# else changes, while the Engineer is installed or the candidate enables it. Otherwise it works as it always has.
check_systemd_mode() {
    [[ $action != prepare-engineer-sudo ]] || return 0
    systemd_running && "$no_systemd" || return 0
    command -v python3 >/dev/null || die 'Cannot check for the Chief Engineer; run without --no-systemd.'
    python3 "$here/lib/engineer_install.py" allow-no-systemd ${config:+"$config"}
}
check_systemd_mode
# Stage the payload's exact bytes and their manifest: plan and prepare run from this staged tree, and only these bytes
# are published (install_payload_files), so what is validated is what goes live.
payload_snapshot() {
    manifest=$scratch/installer-payload.sha256
    staged=$scratch/payload/subspace-installer
    # Its own destination preflight too, from the same set of managed paths, before anything is installed.
    python3 "$here/lib/payload.py" --snapshot "$scratch" "$app"
    installer_lib=$staged/lib
}

replace_file() {
    local temporary
    temporary=$(mktemp -- "$2.XXXXXXXX")
    if ! install -m "$3" -- "$1" "$temporary" || ! mv -Tf -- "$temporary" "$2"; then
        rm -f -- "$temporary"
        return 1
    fi
}

file_metadata() {
    [[ -f $1 && ! -L $1 && $(stat -c %u:%a -- "$1") == "$EUID:${2#0}" ]]
}

install_file() {
    local source=$1 destination=$2 mode=$3
    if ! file_metadata "$destination" "$mode" || ! cmp -s -- "$source" "$destination"; then
        replace_file "$source" "$destination" "$mode"
        touch "$state/pending"
    fi
}

# Read the staged payload plan (lib/payload.py), including managed optional files that are absent from this source.
install_payload_files() {
    local file destination mode presence
    while read -r file destination mode presence; do
        [[ $destination == - ]] && continue
        case $presence in
            present)
                install -d -m 0755 "$(dirname -- "$app/$destination")"
                install_file "$staged/$file" "$app/$destination" "$mode"
                ;;
            absent)
                if [[ -e $app/$destination || -L $app/$destination ]]; then
                    rm -f -- "$app/$destination"
                    touch "$state/pending"
                fi
                ;;
            *) die 'Invalid staged payload presence state.' ;;
        esac
    done < "$scratch/payload.rows"
    # No bytecode from before this publication may be imported in place of the published sources. Installer runs
    # write none (PYTHONDONTWRITEBYTECODE); a service may have, beside a file this run has replaced.
    find "$app/lib" -name __pycache__ \( -type d -o -type l \) -prune -exec rm -rf -- {} +
}

# The manifest lists every payload file, so an unattended repair can check a bootstrap against it before reusing that
# bootstrap. It only describes the payload, so a new manifest alone, as from a change to install.sh or the pins,
# restarts nothing: it is replaced without marking the install pending.
install_payload_manifest() {
    python3 "${installer_lib:?}/payload.py" --verify-installed "$scratch" "$app" || return
    if ! file_metadata "$app/lib/installer-payload.sha256" 0644 ||
        ! cmp -s -- "$manifest" "$app/lib/installer-payload.sha256"; then
        replace_file "$manifest" "$app/lib/installer-payload.sha256" 0644
    fi
}

# Revocation is plain Bash: a guard that fails, an Engineer turned off and an uninstall all revoke the rule without
# running any Python.
engineer_rule=/etc/sudoers.d/ss-fleet-engineer
revoke_engineer_sudo() {
    [[ -L $engineer_rule || ! -d $engineer_rule ]] || die "$engineer_rule is a directory, not the Chief Engineer's rule."
    if [[ -e $engineer_rule || -L $engineer_rule ]]; then
        rm -f -- "$engineer_rule"
        sync -f -- "${engineer_rule%/*}"
    fi
}

if ! "$dry_run" && [[ $action != uninstall && $action != prepare-stargate &&
        ( -e $engineer_rule || -L $engineer_rule ) ]]; then
    if ! python3 "$here/lib/engineer_install.py" guard; then
        revoke_engineer_sudo
        die 'Could not verify the existing Chief Engineer sudo rule. The rule was revoked.'
    fi
fi
unit_enablement_links() {
    local link
    for link in /etc/systemd/system/*.{wants,requires,upholds}/"$1"; do
        if [[ ! -L ${link%/*} && -L $link ]]; then printf '%s\n' "$link"; fi
    done
}

# Read jobs first: if a queued start disappears because it completed, list-units will see the resulting active unit.
loaded_units() {
    local listing jobs
    if ! jobs=$(systemctl list-jobs --plain --no-legend -- "$@"); then
        printf 'subspace-fleet: could not list systemd jobs; retirement stopped before disabling or removing any unit.\n' >&2
        return 1
    fi
    if ! listing=$(systemctl list-units --all --plain --no-legend -- "$@"); then
        printf 'subspace-fleet: could not list the units systemd has loaded; retirement stopped before disabling or removing any unit.\n' >&2
        return 1
    fi
    # Not inactive (a not-found unit kept by a dangling link cannot be stopped), or with a job queued.
    { awk 'NF && $3 != "inactive" { print $1 }' <<< "$listing"; awk 'NF { print $2 }' <<< "$jobs"; } | LC_ALL=C sort -u
}

# Whether this run has reloaded systemd since the unit files it activates were last written (render, or commission's
# re-render, which resets it).
unit_files_reloaded=false

reload_unit_files() {
    systemctl daemon-reload || return
    unit_files_reloaded=true
    rm -f -- "$state/pending-unit-reload"
}

# Reload for a pending install, whose unit files may already be on disk though an earlier run failed before it
# reloaded (as before the marker existed), once a run; and for the retirement marker whenever it is there.
reload_pending_units() {
    if "$no_systemd"; then return 0; fi
    if [[ -e $state/pending-unit-reload ]] || { [[ -e $state/pending ]] && ! "$unit_files_reloaded"; }; then
        reload_unit_files
    fi
}

# Record the reload obligation, enable, then reload definitions and new enablement links before the cutover hook.
# Then start the units, or restart if the install is pending. The marker is written before enable, so an interrupted
# enable still leaves it; one this step wrote goes again only after an enable that succeeded and changed no link.
activate_units() {
    local before_start=$1 unit path verb=start before after created=false
    local -a enableable=()
    shift
    for unit; do
        path=/etc/systemd/system/$unit
        if grep -qxF '[Install]' "$path"; then
            enableable+=("$unit")
        elif (( $? != 1 )); then
            printf 'subspace-fleet: Could not read unit file %s.\n' "$path" >&2
            return 1
        fi
    done
    if (( ${#enableable[@]} )); then
        before=$(for unit in "${enableable[@]}"; do unit_enablement_links "$unit"; done) || return
        if [[ ! -e $state/pending-unit-reload ]]; then
            touch "$state/pending-unit-reload" && sync -f -- "$state" || return
            created=true
        fi
        systemctl enable --no-reload -- "${enableable[@]}" || return
        after=$(for unit in "${enableable[@]}"; do unit_enablement_links "$unit"; done) || return
        if "$created" && [[ $before == "$after" ]]; then rm -f -- "$state/pending-unit-reload"; fi
    fi
    reload_pending_units || return
    "$before_start" || return
    if [[ $before_start == prepare_fleet_cutover ]]; then
        service_units=("${enableable[@]}")
        return
    fi
    (( ${#enableable[@]} )) || return 0
    if [[ -e $state/pending ]]; then verb=restart; fi
    systemctl "$verb" -- "${enableable[@]}"
}

# Stop the units systemd has loaded or queued for the patterns given: the triggers (sockets and timers) or the others.
stop_loaded() {
    local kind=$1 kind_of listing unit
    local -a loaded=() stopping=()
    shift
    listing=$(loaded_units "$@") || return
    mapfile -t loaded <<< "$listing"
    for unit in "${loaded[@]}"; do
        [[ -n $unit ]] || continue
        if [[ $unit == *.socket || $unit == *.timer ]]; then kind_of=triggers; else kind_of=others; fi
        if [[ $kind_of == "$kind" ]]; then stopping+=("$unit"); fi
    done
    if (( ${#stopping[@]} )); then systemctl stop -- "${stopping[@]}"; fi
}

# Whether NEEDLE is one of the ITEMs.
contains() {
    local needle=$1 item
    shift
    for item; do [[ $item == "$needle" ]] && return 0; done
    return 1
}

validate_unit_names() {
    # Accept only fleet units and the local demo's replaced gateway (web.REPLACED_UNITS in lib/web.py).
    # Mounts must be in the trusted Engineer unit inventory from the selected installer payload.
    local unit
    for unit; do
        if [[ $unit == *.mount ]] && contains "$unit" "${engineer_unit_names[@]}"; then continue; fi
        [[ $unit =~ ^subspace-fleet-[a-z0-9@-]+\.(service|socket|timer|target)$ || $unit == subspace-local-gateway.service ]] ||
            die 'Invalid installed unit name; no unit was retired.'
    done
}

# For live retirement, stop loaded instances of sockets and timers first, then the other units and queued jobs
# (including what a trigger started meanwhile). Do not change files until both reads and stops have succeeded. The
# whole batch is validated first. In either mode, record the reload obligation before disabling or removing unit
# files and their enablement links. Before fleet activation, defer the reload so it also loads new enablement links;
# otherwise reload only if this retirement changed something.
retire_unit_files() {
    local unit reload=true
    local -a patterns=() present=() links=() files=()
    if [[ ${1:-} == --defer-reload ]]; then reload=false; shift; fi
    validate_unit_names "$@"
    if ! "$no_systemd"; then
        for unit; do patterns+=("${unit/@./@*.}"); done
        stop_loaded triggers "${patterns[@]}" || return
        stop_loaded others "${patterns[@]}" || return
    fi
    for unit; do
        if ! "$no_systemd" && [[ -f /etc/systemd/system/$unit ]]; then present+=("$unit"); fi
        mapfile -t -O "${#links[@]}" links < <(unit_enablement_links "$unit")
        if [[ -e /etc/systemd/system/$unit || -L /etc/systemd/system/$unit ]]; then
            files+=("/etc/systemd/system/$unit")
        fi
    done
    if (( ${#present[@]} + ${#links[@]} + ${#files[@]} )); then
        mkdir -p -- "$state" && touch "$state/pending-unit-reload" && sync -f -- "$state" || return
        if (( ${#present[@]} )); then systemctl disable --no-reload -- "${present[@]}" || return; fi
        rm -f -- "${links[@]}" "${files[@]}" || return
        if "$reload" && ! "$no_systemd"; then reload_unit_files || return; fi
    fi
}

# The same inventory the payload in the helper directory given renders, including when the candidate turns the
# Engineer off.
load_engineer_units() {
    local listing
    listing=$(python3 "$1/engineer_install.py" units) || return
    [[ -n $listing ]] || die 'The Chief Engineer unit inventory is empty.'
    mapfile -t engineer_unit_names <<< "$listing"
}

uninstall() {
    revoke_engineer_sudo
    revoke_request_grant || die "Could not revoke local request access."
    local list sorted unit
    local -a units=() inventories=() ingress_cleanup=(remove)
    load_engineer_units "$here/lib"  # Uninstall takes no snapshot.
    for list in "$etc/units" "$etc/retired-units"; do
        if [[ -e $list || -L $list ]]; then
            [[ -f $list ]] || die "Could not read the installed unit list $list."
            inventories+=("$list")
        fi
    done
    sorted=$(printf '%s\n' "${engineer_unit_names[@]}" | LC_ALL=C sort -u -- - "${inventories[@]}") ||
        die 'Could not read the installed unit lists; no unit was retired.'
    mapfile -t units <<< "$sorted"
    validate_unit_names "${units[@]}"
    if "$no_systemd"; then ingress_cleanup+=(--no-systemd); fi
    # Keep the account until guided setup removes its UID's firewall exception.
    python3 "$here/vm/private_network.py" "${ingress_cleanup[@]}"
    if "$no_systemd"; then
        # As on main, remove unit files only: links stay, so an offline reinstall keeps its enablement.
        for unit in "${units[@]}"; do
            if [[ -f /etc/systemd/system/$unit ]]; then rm -f -- "/etc/systemd/system/$unit"; fi
        done
    else
        # One reload, always, before the settings and inventories go: it also finishes one an earlier, interrupted
        # uninstall owed, marked or not (main's left no marker).
        retire_unit_files --defer-reload "${units[@]}"
        reload_unit_files
    fi
    rm -f -- "$etc/engineer.json" "$etc/engineer-opencode.json"  # The Engineer's settings go only once its units have.
    if ! "$no_systemd" && /usr/sbin/nft list table inet subspace_fleet >/dev/null 2>&1; then
        /usr/sbin/nft delete table inet subspace_fleet
    fi
    pid1=$(cat /proc/1/comm 2>/dev/null || true)
    if ! "$no_systemd" || [[ -n $pid1 && $pid1 != systemd ]]; then
        # Do not reopen admission if deletion fails or is not durable.
        if ! { rm -f -- "$request_grant" && sync -- "$etc" && rm -f -- "$request_guard"; }; then
            die 'Could not remove the local Engineer request grant durably; non-root requests remain guarded.'
        fi
    else
        printf 'subspace-fleet: Unit shutdown was not checked; retaining the guarded Engineer grant.\n' >&2
    fi
    rm -rf -- "$app"
    rm -f -- /usr/local/bin/subspace-fleetctl "$etc/units" "$etc/retired-units" "$state/pending" \
        "$state/restart.json" /etc/needrestart/conf.d/subspace-fleet.conf
    printf 'Fleet programs removed. Configuration and data remain under %s and %s.\n' "$etc" "$state"
}

if [[ $action == uninstall ]]; then
    if "$dry_run"; then dry_plan; else uninstall; fi  # A dry run neither locks nor changes anything.
    exit
fi

# Keep a retained conffile; if dpkg thinks a damaged sudo package is installed, restore its tools as well.
# Called only with the installer lock held, before copying any fleet inputs, with the helpers' directory to use.
prepare_engineer_sudo() {
    if [[ ! -x /usr/bin/sudo || ! -x /usr/sbin/visudo ]]; then
        apt_get update -qq
        apt_get -o Dpkg::Options::=--force-confold install --reinstall -y --no-install-recommends sudo
    fi
    python3 "$1/engineer_install.py" check-sudo
}

if [[ $action == prepare-engineer-sudo ]]; then
    prepare_engineer_sudo "$here/lib"  # Guided setup's own action, which takes no snapshot.
    exit
fi

# Packages named in fleet.json (systemPackages) or by the installer's screenshot list, installed and never
# removed. apt-get install reads a name ending in "-" as "remove this package" and a name it does not know as a
# pattern, so each name must be a plain package name that apt knows exactly, and --no-remove stops apt rather
# than remove anything to make room. With "optional", a package no apt source offers, or that apt cannot install,
# is reported and left out instead of stopping the install.
ensure_listed_packages() {
    local mode=$1 package names
    local -a missing=() offered=()
    shift
    for package in "$@"; do
        [[ $package =~ ^[a-z0-9][a-z0-9+.-]*[a-z0-9+.]$ ]] || die "Invalid system package name $package."
        package_installed "$package" || missing+=("$package")
    done
    (( ${#missing[@]} )) || return 0
    apt_get update -qq
    for package in "${missing[@]}"; do
        names=$(cd / && apt-cache pkgnames "$package") || names=
        if grep -qxF -- "$package" <<< "$names"; then
            offered+=("$package")
        elif [[ $mode == optional ]]; then
            printf 'subspace-fleet: no apt source on this VM offers %s; left out.\n' "$package" >&2
        else
            die "No apt source on this VM offers the package $package."
        fi
    done
    (( ${#offered[@]} )) || return 0
    if [[ $mode == optional ]]; then
        apt_get install -y --no-install-recommends --no-remove "${offered[@]}" ||
            printf 'subspace-fleet: apt could not install %s; left out.\n' "${offered[*]}" >&2
    else
        apt_get install -y --no-install-recommends --no-remove "${offered[@]}"
    fi
}

install_docker() {
    local base=https://download.docker.com/linux/$ID
    install -d -m 0755 /etc/apt/keyrings
    if [[ ! -s /etc/apt/keyrings/subspace-docker.asc ]]; then
        curl -fsSL --retry 3 "$base/gpg" -o "$scratch/docker.asc"
        # Docker's release key file (fingerprint 9DC8 5822 9FC7 DD38 854A E2D8 8D81 803C 0EBF CD88).
        printf '%s  %s\n' "$docker_gpg_sha256" "$scratch/docker.asc" | sha256sum --check --status ||
            die 'Docker apt signing key checksum mismatch.'
        install_file "$scratch/docker.asc" /etc/apt/keyrings/subspace-docker.asc 0644
    fi
    cat > "$scratch/docker.sources" <<SOURCE
Types: deb
URIs: $base
Suites: $VERSION_CODENAME
Components: stable
Architectures: $arch
Signed-By: /etc/apt/keyrings/subspace-docker.asc
SOURCE
    install_file "$scratch/docker.sources" /etc/apt/sources.list.d/subspace-docker.sources 0644
    ensure_packages docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
}

fetch_release_archive() {
    local version repo asset checksum url
    read -r _ _ version repo asset checksum _ <<< "$1"
    url="https://github.com/$repo/releases/download/v$version/$asset"
    curl -fsSL --retry 3 "$url" -o "$scratch/$asset" || return
    (cd -- "$scratch" && printf '%s  %s\n' "$checksum" "$asset" | sha256sum --check --status) || return
    printf '%s\n' "$scratch/$asset"
}

extract_release() {
    local archive=$1 member=$2 destination=$3 asset=$4
    case $asset in
        *.tar.gz) tar -xOzf "$archive" "$member" > "$destination" ;;
        *) [[ $member == - ]] || die 'Unknown release asset format.'; cp -- "$archive" "$destination" ;;
    esac
}

install_releases() {
    local inputs=$1 row tool target_arch version _repo asset checksum member record previous archive
    while IFS= read -r row; do
        read -r tool target_arch version _repo asset checksum member <<< "$row"
        [[ $target_arch == "$arch" ]] || continue
        [[ $tool != agentsview || ! -e $inputs/skip-agentsview ]] || continue
        [[ $tool != caddy || ! -e $inputs/skip-caddy ]] || continue
        record="$app/bin/.$tool"
        if [[ $tool == bun ]]; then
            # Bun's one rule: the staged binary, prepare's verified copy of the release, wins over whatever is
            # installed, its record included; install_file checks its contents and mode.
            install_file "$inputs/bun" "$app/bin/bun" 0755
            printf '%s\n' "$checksum" > "$record"
            continue
        fi
        if [[ -x $app/bin/$tool && -f $record ]] && read -r previous < "$record" && [[ $previous == "$checksum" ]]; then
            continue
        fi
        archive=$(fetch_release_archive "$row")
        extract_release "$archive" "$member" "$scratch/$tool" "$asset"
        install_file "$scratch/$tool" "$app/bin/$tool" 0755
        printf '%s\n' "$checksum" > "$record"
        printf 'Installed %s %s\n' "$tool" "$version"
    done < "${installer_lib:?}/releases.tsv"
}

install_impeccable() {
    local inputs=$1
    [[ ! -e $inputs/skip-impeccable ]] || return 0
    local skill=4.11.1 engine=0.1.31 architecture checksum release destination
    case $arch in
        amd64) architecture=x64; checksum=01c642862b0e505277bb8810b1a74aacc42b2b38eb24bc69bc0bcf324089be77 ;;
        arm64) architecture=arm64; checksum=fd488471ae6df728e260bb54c26d0f7fa9235765777f8ee2ff28e9d3dba0dc6b ;;
    esac
    release=https://github.com/pbakaus/impeccable/releases/download
    destination="$app/share/impeccable-$skill-$engine"
    if [[ ! -x $destination/scripts/bin/linux-$architecture/impeccable ]]; then
        install -d -m 0755 "$app/share"
        impeccable_stage=$(mktemp -d "$app/share/.impeccable.XXXXXXXX")
        curl -fsSL --retry 3 "$release/skill-v$skill/universal.zip" -o "$scratch/impeccable.zip"
        printf '%s  %s\n' c0907957a5892b7a0eae6f8d6fb12420ec370a16dfad27115e09e946285e9531 "$scratch/impeccable.zip" |
            sha256sum --check --status
        unzip -q "$scratch/impeccable.zip" '.opencode/skills/impeccable/*' -d "$impeccable_stage"
        local package="$impeccable_stage/.opencode/skills/impeccable"
        curl -fsSL --retry 3 "$release/engine-v$engine/impeccable-linux-$architecture" -o "$scratch/impeccable-engine"
        printf '%s  %s\n' "$checksum" "$scratch/impeccable-engine" | sha256sum --check --status
        install -D -m 0755 "$scratch/impeccable-engine" "$package/scripts/bin/linux-$architecture/impeccable"
        chmod 0755 "$package/scripts/impeccable"
        chmod -R a+rX "$package"
        mv -T "$package" "$destination"
    fi
    if [[ $(readlink "$app/share/impeccable") != "$destination" ]]; then
        ln -sfnT "$destination" "$app/share/impeccable"
        touch "$state/pending"
    fi
}

checkout_source() {
    local name=$1 repo=$2 revision=$3 destination=$app/src/$1-$3 staging=$app/src/.$1-$3
    if [[ -d $destination ]]; then
        [[ $(git -C "$destination" rev-parse HEAD) == "$revision" ]] || die "Unexpected revision in $destination."
        return
    fi
    rm -rf -- "$staging"
    git init -q "$staging"
    git -C "$staging" -c advice.detachedHead=false fetch -q --depth=1 "$repo" "$revision" ||
        die "Could not fetch $name $revision from $repo. Check Git access and that the commit is available there."
    git -C "$staging" checkout -q --detach FETCH_HEAD
    [[ $(git -C "$staging" rev-parse HEAD) == "$revision" ]] || die "Unexpected $name revision."
    # Fetch the release tag that points at this commit, if any, so the checkout knows its
    # version (Stargate reports `git tag --points-at HEAD` through its Fleet API).
    local tag
    tag=$(git ls-remote --tags "$repo" 2>/dev/null | awk -v sha="$revision" \
        '$1 == sha { ref = $2; sub("^refs/tags/", "", ref); sub("[\\^][{][}]$", "", ref); print ref }' |
        grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' | head -n 1) || true
    if [[ -n $tag ]]; then
        git -C "$staging" fetch -q --depth=1 --no-tags "$repo" "refs/tags/$tag:refs/tags/$tag" || true
    fi
    chmod -R a+rX,go-w "$staging"
    mv -T -- "$staging" "$destination"
    touch "$state/pending"
}

publish_staged_source() {
    # A checkout prepare kept in its private stage (guided setup's local IRC), published under the installer lock.
    # Never move a live checkout out of the way. A divergent checkout needs operator reconciliation.
    local name=$1 checkout=$2 revision=$3 destination=$app/src/$1-$3 staging=$app/src/.$1-$3
    [[ $(git -C "$checkout" rev-parse HEAD) == "$revision" ]] || die "The prepared $name checkout changed."
    if [[ -d $destination && $(git -C "$destination" rev-parse HEAD 2>/dev/null) == "$revision" ]] &&
        diff -rq --no-dereference --exclude=.git -- "$checkout" "$destination" > /dev/null; then
        return
    fi
    if [[ -e $destination || -L $destination || -e $staging.old || -L $staging.old ]]; then
        die "Refusing to replace the divergent $name checkout at $destination. Reconcile it before retrying."
    fi
    mkdir -p -- "$app/src"
    rm -rf -- "$staging"
    cp -a -- "$checkout" "$staging"
    chmod -R a+rX,go-w "$staging"
    mv -T -- "$staging" "$destination"
    touch "$state/pending"
}

# The units prepare_services readied and submit_services starts, and the preview publisher to restart on failure.
service_units=()
service_publisher=
after_cutover=()
# Whether the retired usage collector could not be retired after the cutover (prepare_fleet_cutover): reported once
# the gateways are ready, never through pre-activation cleanup.
collector_retirement_failed=false
start_engineer() {
    if "$no_systemd"; then return; fi
    # Render has reconciled the Engineer's sudo. Start the enabled units or finish retiring old ones before checking
    # the rest of the fleet, so an unrelated failure cannot strand the repair service or leave retired units loaded.
    # Only the Engineer is activated here, though its reload loads every pending unit file. An old retirement
    # marker alone does not trigger a reload when the Engineer is off; fleet activation will load it after check.
    if [[ ! -e $scratch/engineer-enabled ]]; then
        # Turned off: every Engineer unit retires, then the settings they read go. While they remain, a reload an
        # earlier retirement still owes (its marker) is finished first, so systemd has unloaded the units that read
        # them; a marker with no Engineer settings left waits for fleet activation as before.
        retire_unit_files "${engineer_unit_names[@]}"
        # Not reload_pending_units: it also reloads a pending install, which would load fleet unit changes before
        # runtime.py check (only Engineer work reloads early).
        if [[ -e $etc/engineer.json || -L $etc/engineer.json ]] &&
            [[ -e $state/pending-unit-reload ]]; then
            reload_unit_files
        fi
        rm -f -- "$etc/engineer.json" "$etc/engineer-opencode.json"
        return
    fi
    # A dormant render keeps the Engineer but omits the update mount. Retire a mount left by an earlier enabled
    # build before reloading the Engineer, even if an interrupted install never put it in the installed roster.
    local unit
    local -a rendered=() active=() stale=()
    mapfile -t rendered < "$etc/units" || return
    for unit in "${engineer_unit_names[@]}"; do
        if [[ $unit == *.mount ]] && ! contains "$unit" "${rendered[@]}"; then
            stale+=("$unit")
        else
            active+=("$unit")
        fi
    done
    if (( ${#stale[@]} )); then retire_unit_files --defer-reload "${stale[@]}" || return; fi
    activate_units true "${active[@]}"
}

prepare_fleet_cutover() {
    # Restore the table even if another firewall reload removed it while the unit stayed active.
    if [[ ! -e $state/pending ]]; then systemctl reload-or-restart subspace-fleet-firewall.service || return; fi
    if [[ -f $etc/staged-proxy/proxy.json ]]; then python3 "$app/lib/runtime.py" activate-proxy || return; fi
    # A retired collector (start_services' after_cutover) goes as soon as the cutover has quiesced it, before
    # anything else starts, so an unrelated failure cannot leave its timer enabled against a config that is gone.
    if (( ${#after_cutover[@]} )) && ! retire_unit_files "${after_cutover[@]}"; then
        printf 'subspace-fleet: Could not retire the usage collector after cutover; activating the fleet before retrying retirement on the next install.\n' >&2
        collector_retirement_failed=true
    fi
}

start_services() {
    if "$no_systemd"; then
        printf 'Service definitions installed. Activation skipped (--no-systemd).\n'
        return
    fi
    prepare_services || return
    submit_services
}

# Everything before the start: retire, reload, enable and the staged proxy's activation. A failure here starts no
# candidate, so the live gateways keep running (finish_install stops nothing).
prepare_services() {
    local unit listing
    local -a units=() retired=() removing=() collector_units=()
    after_cutover=() collector_retirement_failed=false
    if [[ -f $etc/retired-units ]]; then
        mapfile -t retired < "$etc/retired-units"
        validate_unit_names "${retired[@]}"
        if (( ${#retired[@]} )); then
            listing=$(python3 "$app/lib/runtime.py" collector-units) || return
            mapfile -t collector_units <<< "$listing"
        fi
    fi
    while IFS= read -r unit; do
        # start_engineer already reconciled the Engineer's.
        contains "$unit" "${engineer_unit_names[@]}" || units+=("$unit")
    done < "$etc/units"
    for unit in "${retired[@]}"; do
        if contains "$unit" "${engineer_unit_names[@]}"; then continue; fi
        # The quota collector (runtime.py USAGE_COLLECTOR_UNITS) keeps running on the old proxy key until
        # activate-proxy quiesces it at the cutover: when retired, its units go only after the cutover.
        if contains "$unit" "${collector_units[@]}"; then after_cutover+=("$unit"); else removing+=("$unit"); fi
    done
    if (( ${#removing[@]} )); then
        retire_unit_files --defer-reload "${removing[@]}" || return
    fi
    local publisher
    publisher=$(python3 "$app/lib/runtime.py" preview-publisher) || return
    # The old preview publisher stops while earlier previews become the web server's group's, then starts again with
    # the units below, or here if activating them fails. A failure to share only warns: the next install tries again.
    python3 "$app/lib/runtime.py" share-previews ||
        printf 'subspace-fleet: warning: earlier previews could not be shared with the web server; the next install tries again.\n' >&2
    service_publisher=$publisher
    if ! activate_units prepare_fleet_cutover "${units[@]}"; then
        systemctl start "$publisher" || true
        return 1
    fi
}

# In a restore, the officers' engines are queued without waiting (--no-block) and the strict call for everything
# else follows: the gateway's Wants and After make it wait for them, so one engine that cannot start (a missing
# directory, a broken checkout) costs its start timeout once and fails no strict unit. By then a healthy engine is
# active; any other (activating covers a failed one waiting to restart, as Restart=on-failure has it) is a warning
# naming its officer, once per run. The rest stay strict. If systemd refuses the engines' request, an old engine
# may still run, active: then each engine whose InvocationID is still the one it had before the run's first engine
# request is named too.
warned_engines=()
declare -A restore_engine_invocation=()
restore_engines() {
    local activation=$1 unit
    local -a engines=()
    strict_units=()
    for unit in "${service_units[@]}"; do
        if [[ $unit == subspace-fleet-engine-*.service ]]; then engines+=("$unit"); else strict_units+=("$unit"); fi
    done
    restore_engine_units=("${engines[@]}")
    (( ${#engines[@]} )) || return 0
    # Once per run: a later request compares with what ran before the restore, not with what an earlier one started.
    for unit in "${engines[@]}"; do
        [[ -v restore_engine_invocation[$unit] ]] || restore_engine_invocation[$unit]=$(engine_invocation "$unit")
    done
    # A refused start leaves no engine running, which is-active reports; a refused restart may leave an old one.
    if ! systemctl --no-block "$activation" -- "${engines[@]}" && [[ $activation == restart ]]; then
        restore_engines_refused=true
    fi
}

engine_invocation() {
    systemctl show --property=InvocationID --value -- "$1" || true
}

warn_down_engines() {
    local unit state names
    local -a down=() old=()
    for unit in "${restore_engine_units[@]}"; do
        contains "$unit" "${warned_engines[@]}" && continue
        state=$(systemctl is-active -- "$unit") || true
        case $state in
            active|reloading)
                # A refused request: one still running from before the restore was not newly started.
                "$restore_engines_refused" && [[ -n ${restore_engine_invocation[$unit]:-} &&
                    $(engine_invocation "$unit") == "${restore_engine_invocation[$unit]}" ]] || continue
                old+=("${unit#subspace-fleet-engine-}") ;;
            *) down+=("${unit#subspace-fleet-engine-}") ;;
        esac
        warned_engines+=("$unit")
    done
    if (( ${#down[@]} )); then
        printf -v names '%s, ' "${down[@]%.service}"
        printf 'subspace-fleet: warning: the engine of %s is not running; the rest of the fleet runs.\n' \
            "${names%, }" >&2
    fi
    if (( ${#old[@]} )); then
        printf -v names '%s, ' "${old[@]%.service}"
        printf 'subspace-fleet: warning: the engine of %s was not started again; it still runs from before the %s\n' \
            "${names%, }" 'restore.' >&2
    fi
}

# The start (or restart) of the units prepare_services readied: from its submission to systemd on, a failure before
# the commit point stops the candidate gateways (finish_install).
submit_services() {
    local activation=start
    if [[ -e $state/restart.json ]]; then
        # Take over an unfinished planned restart (lib/fleet_restart.py). Its boot unit may be waiting for this run's
        # lock: starting it would wait in turn, but a restart ends it. If this run fails, the pending marker remains.
        touch "$state/pending"
        sync -- "$state"
        rm -f -- "$state/restart.json"
    fi
    if [[ -e $state/pending ]]; then activation=restart; fi
    if (( ${#service_units[@]} )); then
        # A plain start leaves already-running units alone. Only a restart targets every invocation.
        if [[ $activation == restart ]]; then services_submitted=true; fi
        local -a units=("${service_units[@]}") strict_units=() restore_engine_units=()
        local restore_engines_refused=false
        if [[ -n ${restore:-} ]]; then
            restore_engines "$activation"
            units=("${strict_units[@]}")
        fi
        if (( ${#units[@]} )) && ! systemctl "$activation" -- "${units[@]}"; then
            systemctl start "$service_publisher" || true
            return 1
        fi
        if [[ -n ${restore:-} ]]; then warn_down_engines; fi
    fi
    # The retired list stays until this has worked, so the next install retries the removal.
    "$collector_retirement_failed" || rm -f -- "$etc/retired-units"
}

ensure_base_packages() {
    # What install_fleet, which prepares and applies in one run, needs for sources and certificate checks; Bun
    # runtime.py fetches and extracts itself.
    ensure_packages python3 git ca-certificates curl openssl
}

prepare_inputs() {
    local stage=$1
    local -a options=()
    # A restore keeps only the Engineer requesters on both the current and the saved list, as a reapply does.
    if "$reapply" || [[ -n ${restore:-} ]]; then options+=(--reapply); fi
    if [[ -n ${restore:-} ]]; then options+=(--restore "$restore"); fi
    if [[ $action == prepare-stargate ]]; then options+=(--read-only); fi
    if [[ -n $app_secrets ]]; then options+=(--secrets-dir "$app_secrets"); fi
    if "$defer_demo_overlay_user"; then options+=(--defer-demo-overlay-user); fi
    if [[ -n $irc_checkout ]]; then options+=(--irc-checkout "$irc_checkout"); fi
    if [[ -n $installed_baseline ]]; then options+=(--installed-baseline "$installed_baseline"); fi
    python3 "$runtime" prepare --payload-manifest "$manifest" "${stargate_options[@]}" "${options[@]}" --stage "$stage" \
        "$config" "$secrets" "$prune_secrets"
}

prepare_stargate() {
    mkdir -m 0700 -- "$stargate_output"
    prepare_inputs "$stargate_output"
}

# The credential files render installs for units' LoadCredential (irc-files, render-files): staged ones are installed
# before render; those no longer staged are removed only after the units are replaced or retired.
remove_unstaged_credentials() {
    local family file
    for family in "${credential_families[@]}"; do
        for file in "$etc/$family/"*; do
            if [[ -f $file && ! -f $1/$family/${file##*/} ]]; then rm -f -- "$file"; fi
        done
    done
}

install_fleet() {
    local inputs file member key commissioned credential_dirs
    local -a publish_options=() source system_packages screenshot_packages summary credential_families
    if [[ -n $prepared_install ]]; then
        # The prepared handoff and its pins are still current, under the installer lock, before any live change.
        python3 "$runtime" check-prepared "$prepared_install"
    fi
    defer_library_restarts
    ensure_base_packages
    if [[ -n $prepared_install ]]; then
        inputs=$prepared_install
        if [[ -n $late_values ]]; then publish_options=(--late "$late_values"); fi
    else
        prepare_inputs "$scratch"
        inputs=$scratch
    fi
    if [[ -e $inputs/engineer-enabled ]]; then
        prepare_engineer_sudo "${installer_lib:?}"
        touch "$scratch/engineer-enabled"
    else
        revoke_engineer_sudo
    fi
    load_engineer_units "${installer_lib:?}"
    validate_unit_names "${engineer_unit_names[@]}"
    if ! "$no_systemd"; then
        python3 "$runtime" record-invocations "$scratch/gateway-invocations.json"
    fi
    # A restore can move the selection before a later step fails, or find the
    # old files already in place while the newer gateway is still running.
    if [[ -n ${restore:-} ]]; then
        install -d -m 0755 "$state"
        touch "$state/pending"
        sync -f -- "$state"
    fi
    python3 "$runtime" publish-stargate "$inputs" "${publish_options[@]}"
    credential_dirs=$(python3 "$runtime" credential-families)
    mapfile -t credential_families <<< "$credential_dirs"
    install -d -m 0755 "$app" "$app/bin" "$app/src" "$app/lib" "$state"
    mapfile -t source < "$inputs/sources"
    install_releases "$inputs"
    install -d -m 0711 "$etc"
    ensure_packages openssh-client tmux zip unzip xz-utils build-essential jq ripgrep rsync nftables python3-venv
    # fleet.json's systemPackages, which runtime.py prepare checked are Debian package names. Never removed.
    mapfile -t system_packages < "$inputs/system-packages"
    if (( ${#system_packages[@]} )); then
        ensure_listed_packages required "${system_packages[@]}"
    fi
    # The base screenshot tools' packages (lib/screenshots/package.json): a virtual display with keyboard maps, fonts
    # and the browser's libraries. Unless fleet.json turns screenshots off; one apt cannot install is reported.
    mapfile -t screenshot_packages < "$inputs/screenshot-packages"
    if (( ${#screenshot_packages[@]} )); then
        ensure_listed_packages optional "${screenshot_packages[@]}"
    fi
    if [[ ${source[0]} == local ]]; then
        install_docker
    fi
    if [[ -d $inputs/github-apps ]]; then
        ensure_packages gh
        install -d -m 0700 "$etc/github-apps"
        for key in "$inputs/github-apps/"*/github-app.pem; do
            member=${key%/github-app.pem}
            member=${member##*/}
            install -d -m 0700 "$etc/github-apps/$member"
            install_file "$key" "$etc/github-apps/$member/github-app.pem" 0600
        done
    fi
    local family
    for family in "${credential_families[@]}"; do
        install -d -m 0700 "$etc/$family"
        if [[ -d $inputs/$family ]]; then
            for file in "$inputs/$family/"*; do
                install_file "$file" "$etc/$family/${file##*/}" 0600
            done
        fi
    done
    # Copy and use the validated snapshots so startup never reads a changed input file.
    install_file "$inputs/secrets.json" "$etc/secrets.json" 0600
    install_file "$inputs/extra-secrets.json" "$etc/extra-secrets.json" 0600
    install_file "$inputs/installed-fleet.json" "$etc/fleet.json" 0600
    # The files fleet.json's sites name, which runtime.py prepare checked: this directory holds exactly them.
    install -d -m 0700 "$etc/sites"
    for file in "$etc/sites/"*; do
        if [[ -f $file && ! -f $inputs/sites/${file##*/} ]]; then
            rm -f -- "$file"
            touch "$state/pending"
        fi
    done
    if [[ -d $inputs/sites ]]; then
        for file in "$inputs/sites/"*; do
            install_file "$file" "$etc/sites/${file##*/}" 0600
        done
    fi
    install_impeccable "$inputs"
    if [[ ${source[0]} == local && -d $inputs/irc ]]; then
        publish_staged_source irc "$inputs/irc" "${source[2]}"
    elif [[ ${source[0]} == local ]]; then
        checkout_source irc "${source[1]}" "${source[2]}"
    fi
    if [[ ${source[0]} == local ]]; then
        [[ -f $app/src/irc-${source[2]}/subspace-irc/compose.yaml ]] || die 'Pinned Subspace revision has no IRC Compose file.'
    fi
    install_payload_files
    install_payload_manifest
    if [[ $(readlink /usr/local/bin/subspace-fleetctl) != "$app/lib/fleetctl.py" ]]; then
        ln -sfnT "$app/lib/fleetctl.py" /usr/local/bin/subspace-fleetctl
    fi
    if [[ $(readlink "$app/bin/subspace-github") != "$app/lib/github_app.py" ]]; then
        ln -sfnT "$app/lib/github_app.py" "$app/bin/subspace-github"
    fi
    if ! "$no_systemd"; then
        # The evidence a pre-commit failure's cleanup judges by (finish_install), before render writes the gateways'
        # settings, which an automatic restart would then run.
        invocations=$scratch/gateway-invocations.json
    fi
    # The published $app/lib is the sole helper tree after this boundary.
    # A restore's render and commissioning read no repository's URL (runtime.py render, commission), and its
    # activation accepts gateways that run without the fleet's state (runtime.py restore_gateway_ready).
    local -a render_options=()
    if [[ -n ${restore:-} ]]; then render_options+=(--restore); fi
    python3 "$app/lib/runtime.py" render --prepared-stage "$inputs" "${render_options[@]}" "$prune_secrets"
    start_engineer
    python3 "$app/lib/runtime.py" prepare-builds || printf 'subspace-fleet: inspect the build preparation failures above.\n' >&2
    python3 "$app/lib/runtime.py" check
    if ! "$no_systemd"; then
        # Swap for the engines' swap allowances, before they start (lib/memory.py). A problem is reported, never fatal.
        python3 "$app/lib/runtime.py" swap || printf 'subspace-fleet: swap could not be checked; the install carries on.\n' >&2
    fi
    if [[ ${source[0]} == local ]]; then
        "$app/lib/runtime.py" irc config --quiet
    fi
    if ! "$no_systemd"; then
        # Update pinned captain sessions' permissions before the gateway restarts with the new policy.
        python3 "$app/lib/runtime.py" commission --prepared-stage "$inputs" "${render_options[@]}" "$prune_secrets" \
            existing
    fi
    start_services
    if "$no_systemd"; then
        printf 'Captains with crew pin their root session once their OpenCode engine runs (runtime.py commission).\n'
    else
        # A gateway serves a captain with crew only once its pin is rendered; it serves the rest meanwhile.
        commissioned=true
        python3 "$app/lib/runtime.py" commission --prepared-stage "$inputs" "${render_options[@]}" "$prune_secrets" \
            "$scratch/restart-after-commission" || commissioned=false
        if [[ -e $scratch/restart-after-commission ]]; then
            unit_files_reloaded=false
            python3 "$app/lib/runtime.py" check
            start_services
        fi
        # The cleanup's own outcome (finish_install) says what became of the gateways that started.
        "$commissioned" || die 'Commissioning did not complete (see above). Fix the cause and run the installer again.'
        python3 "$app/lib/runtime.py" activate-stargate "${render_options[@]}" "$inputs"
        activated=true
        # Post-activation, retried by the next run if it fails (exit 76): the previous generations go.
        python3 "$app/lib/runtime.py" prune-stargate "$inputs"
        # Credentials no longer staged go once the units that loaded them are replaced or retired (start_services).
        remove_unstaged_credentials "$inputs"
        # After the commit point: the fleet runs, and the next install retries the retirement (exit 76).
        if "$collector_retirement_failed"; then die 'Could not retire the usage collector; run the installer again.'; fi
        # Here the proxy and the collector timer have started with the gateway (start_services), and activation has
        # confirmed the gateway that reads the snapshot: the first quota reading (runtime.py check_usage_collection)
        # only warns, and nothing it does changes the install's outcome. It ends itself within a minute, a warning
        # blocked on a full standard error pipe included, and stays in the foreground so Ctrl-C reaches it.
        python3 "$app/lib/runtime.py" check-usage-collection || true
    fi
    if ! "$no_systemd" && [[ -e $scratch/engineer-enabled ]]; then
        # The Chief Engineer's source survey (engineer_model.SURVEY), best effort once the fleet has cut over: never
        # part of the install, which goes on if it cannot start.
        systemctl --no-block start subspace-fleet-engineer-survey.service || printf '%s\n' \
            'subspace-fleet: warning: the Chief Engineer survey did not start; its daily check starts it again.' >&2
    fi
    if "$prune_secrets"; then
        python3 "$app/lib/runtime.py" prune-app-keys
    fi
    if ! "$no_systemd" && [[ -n ${restore:-} ]]; then
        # A restore needs the fleet running, not its registration: a failure is reported, and the next install
        # registers again.
        "$app/lib/fleetctl.py" register ||
            printf 'subspace-fleet: warning: fleet registration failed; the restore carries on.\n' >&2
    elif ! "$no_systemd"; then
        "$app/lib/fleetctl.py" register
    fi
    # With certificates, the fingerprints an IRC operator binds to the officers' accounts. No key material.
    python3 "$app/lib/runtime.py" irc-fingerprints
    # A crew member takes one screenshot of a local page; a failure is reported, never fatal.
    python3 "$app/lib/runtime.py" check-screenshots || printf 'subspace-fleet: the screenshot check could not run.\n' >&2
    if "$verify_toolchains"; then
        # Reports each repository's result; a failed check never fails the install.
        python3 "$app/lib/runtime.py" verify-toolchains || printf 'subspace-fleet: the toolchain check could not run.\n' >&2
    fi
    python3 "$app/lib/runtime.py" usage-guard-summary || printf 'subspace-fleet: the usage guard summary could not run.\n' >&2
    # The VM's memory, each engine's limits and why, limits set by hand, and swap: for the operator and their agent.
    summary=(memory-summary)
    if "$no_systemd"; then summary+=(no-systemd); fi
    python3 "$app/lib/runtime.py" "${summary[@]}" || printf 'subspace-fleet: the memory summary could not run.\n' >&2
    if ! "$no_systemd"; then
        local -a grant_options=()
        if "$reapply" || [[ -n ${restore:-} ]]; then grant_options+=(--reapply); fi
        finalise_install "$inputs" "${grant_options[@]}"
    fi
    # Admission has committed; a closed output pipe must not turn a successful install into a failure.
    printf 'Fleet installation complete.\n' || true
}

# All installer helpers run from the checked payload until it has been published.
payload_snapshot
runtime=${installer_lib:?}/runtime.py
if [[ -n $restore ]]; then
    # Recheck the staged payload and named build under the installer lock.
    python3 -B "$installer_lib/install_restore.py" check "$restore" --manifest "$manifest" --build ||
        die 'The restore stopped: the restore file or saved Stargate build failed verification.'
fi
if "$dry_run"; then
    dry_plan
elif [[ $action == prepare-stargate ]]; then
    prepare_stargate
else
    install_fleet
fi
