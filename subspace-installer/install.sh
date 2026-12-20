#!/usr/bin/env bash
set -euo pipefail
umask 077
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

scratch=
impeccable_stage=
installer_lock_busy=false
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
    clean_scratch || code=1
    # Reserve 75 for contention on this installer's lock, not a child's EX_TEMPFAIL.
    if (( code == 75 )) && ! "$installer_lock_busy"; then code=1; fi
    exit "$code"
}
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
config=
secrets=
app_secrets=
prune_secrets=false
dry_run=false
no_systemd=false
verify_toolchains=false
wait_for_install_lock=true
bootstrap_preview=

usage() {
    cat <<'USAGE'
Usage: install.sh [install|upgrade|uninstall] [--config FILE] [--secrets FILE]
                  [--secrets-dir DIR] [--prune-secrets] [--dry-run] [--no-systemd]
                  [--verify-toolchains] [--no-wait] [--bootstrap-preview DIR]
Config is required for the first install. Upgrade reuses the saved inputs by
default. Uninstall stops the fleet and retains its accounts and persistent data.
--verify-toolchains runs each repository's basic check as a crew member would
after installing, and reports pass or fail per repository without failing.
Exit 75 is reserved for --no-wait when another fleet installer holds the lock.
--bootstrap-preview checks the incoming bootstrap during a guided dry run only.
With systemd as PID 1, --no-systemd (install, upgrade or uninstall) is refused
while the Chief Engineer is installed or the config enables it; run without it,
or turn the Engineer off with a normal run first.
Internal guided setup action: prepare-engineer-sudo.
USAGE
}

die() { printf 'subspace-fleet: %s\n' "$*" >&2; exit 1; }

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
        --reapply) reapply=true; shift ;;
        --no-wait) wait_for_install_lock=false; shift ;;
        --bootstrap-preview) bootstrap_preview=${2:?missing bootstrap directory}; shift 2 ;;
        --help|-h) usage; exit ;;
        *) die "Unknown argument $1" ;;
    esac
done

if [[ -n $bootstrap_preview ]]; then
    [[ $dry_run == true && $action != uninstall ]] || die '--bootstrap-preview needs an install or upgrade dry run.'
    bootstrap_preview=$(realpath -- "$bootstrap_preview")
fi

[[ $reapply == false || ( $action == upgrade && $dry_run == false ) ]] || die '--reapply needs a real upgrade.'
if [[ $action == prepare-engineer-sudo ]]; then
    [[ -z $config && -z $secrets && -z $app_secrets && $prune_secrets == false && $dry_run == false &&
       $no_systemd == false && $verify_toolchains == false ]] || die 'prepare-engineer-sudo accepts no fleet or dry-run options.'
elif [[ $action == uninstall ]]; then
    [[ -z $config && -z $secrets && -z $app_secrets && $prune_secrets == false ]] || die 'Uninstall uses the installed fleet.'
fi
if ! "$dry_run"; then
    (( EUID == 0 )) || die 'Run the installer as root.'
fi

# Take the installer's lock on file descriptor 9, which it holds until it exits: wait for it, or with --no-wait
# exit 75 when another fleet installer holds it. The Engineer and guided setup use the same path.
acquire_install_lock() {
    local code
    if [[ ! /proc/self/fd/9 -ef $1 ]]; then
        exec 9>"$1"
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
}
# A mutating run takes the lock before it reads anything installed; a dry run takes none.
if ! "$dry_run"; then acquire_install_lock /run/lock/subspace-fleet.lock; fi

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
request_files_present() {
    # Unlike Bash's file tests, lstat distinguishes absence from denied access. perl-base is Essential.
    perl -MErrno=ENOENT -e 'exit(lstat($ARGV[0]) ? 0 : $! == ENOENT ? 1 : 2)' -- "$1"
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

resolve_inputs() {
    local caller
    case $action in uninstall|prepare-engineer-sudo) return 0 ;; esac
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
    # Keep paths absolute when we leave the caller's possibly inaccessible working directory for /.
    caller=$(pwd -P)
    [[ $config == /* ]] || config=$caller/$config
    [[ $secrets == /* ]] || secrets=$caller/$secrets
    [[ -z $app_secrets || $app_secrets == /* ]] || app_secrets=$caller/$app_secrets
}
resolve_inputs
cd /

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
            revoke_request_grant || die 'Could not guard local requests.'
            die 'The installer payload is incomplete; reinstall it.'
        elif ! snapshot_config "$config" "$scratch/input-fleet.json"; then
            revoke_request_grant || die 'Could not guard local requests.'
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
    elif [[ $action == install || $action == upgrade ]] && ! command -v python3 >/dev/null; then
        ensure_packages python3
    fi
}
finalise_install() {
    local admission_error=0
    python3 -B "$app/lib/engineer_admission.py" publish "$scratch" "$@" || admission_error=$?
    # Fleet activation is complete independently of admission. A changed grant remains guarded through this sync.
    rm -f -- "$state/pending-fleet-checkouts" "$state/pending" && sync -- "$state" || return
    (( admission_error == 0 )) || return "$admission_error"
    clean_scratch || return
    python3 -B "$app/lib/engineer_admission.py" finish
}

if "$dry_run"; then bootstrap_python; fi
snapshot_inputs
if ! "$dry_run" && [[ $action == install || $action == upgrade ]]; then
    prepare_request_grant || exit
    bootstrap_python
fi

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

if "$dry_run"; then
    if [[ $action == uninstall ]]; then
        printf 'Would disable fleet services and remove installed programs and units. Fleet state and system packages are retained.\n'
    else
        payload_snapshot
        plan=(plan --payload-manifest "$manifest")
        if [[ -n $bootstrap_preview ]]; then plan+=(--bootstrap-preview "$bootstrap_preview"); fi
        plan+=("$config" "$secrets" "$app_secrets" "$prune_secrets")
        # The plan says what this run would do: with --no-systemd, leave swap as it is.
        if "$no_systemd"; then plan+=(--no-systemd); fi
        python3 "${installer_lib:?}/runtime.py" "${plan[@]}"
        printf 'Would install packages and pinned %s binaries, converge service files, and apply optional fleet registration.\n' "$arch"
        if "$no_systemd"; then
            printf 'Would skip systemd and container startup.\n'
        fi
    fi
    exit
fi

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

if [[ $action != uninstall && ( -e $engineer_rule || -L $engineer_rule ) ]]; then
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
    local unit
    for unit; do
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
    rm -f -- /usr/local/bin/subspace-fleetctl "$etc/units" "$etc/retired-units" "$state/pending"
    printf 'Fleet programs removed. Configuration and data remain under %s and %s.\n' "$etc" "$state"
}

if [[ $action == uninstall ]]; then
    uninstall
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

install_releases() {
    local tool target_arch version repo asset checksum member tag record previous
    while read -r tool target_arch version repo asset checksum member; do
        [[ $target_arch == "$arch" ]] || continue
        [[ $tool != agentsview || ! -e $scratch/skip-agentsview ]] || continue
        [[ $tool != caddy || ! -e $scratch/skip-caddy ]] || continue
        record="$app/bin/.$tool"
        if [[ -x $app/bin/$tool && -f $record ]] &&
            read -r previous < "$record" && [[ $previous == "$checksum" ]]; then
            continue
        fi
        tag=v$version
        [[ $tool != bun ]] || tag=bun-$tag
        curl -fsSL --retry 3 "https://github.com/$repo/releases/download/$tag/$asset" -o "$scratch/$asset"
        (cd -- "$scratch" && printf '%s  %s\n' "$checksum" "$asset" | sha256sum --check --status)
        case $asset in
            *.zip) unzip -p "$scratch/$asset" "$member" > "$scratch/$tool" ;;
            *.tar.gz) tar -xOzf "$scratch/$asset" "$member" > "$scratch/$tool" ;;
            *)
                [[ $member == - ]] || die 'Unknown release asset format.'
                cp -- "$scratch/$asset" "$scratch/$tool"
                ;;
        esac
        install_file "$scratch/$tool" "$app/bin/$tool" 0755
        printf '%s\n' "$checksum" > "$record"
        printf 'Installed %s %s\n' "$tool" "$version"
    done < "${installer_lib:?}/releases.tsv"
}

install_impeccable() {
    [[ ! -e $scratch/skip-impeccable ]] || return 0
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
        # Restore the immutable installer-owned source on upgrades from patched releases.
        if [[ $name == stargate ]] && ! git -C "$destination" diff --quiet HEAD --; then
            (umask 022; git -C "$destination" restore --source=HEAD --staged --worktree -- .)
            touch "$state/pending"
        fi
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
    chmod -R a+rX "$staging"
    mv -T -- "$staging" "$destination"
    touch "$state/pending"
}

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
    activate_units true "${engineer_unit_names[@]}"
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
    local unit listing collector_retirement_failed=false
    local -a units=() retired=() removing=() after_cutover=() collector_units=()
    if "$no_systemd"; then
        printf 'Service definitions installed. Activation skipped (--no-systemd).\n'
        return
    fi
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
        retire_unit_files --defer-reload "${removing[@]}"
    fi
    local publisher
    publisher=$(python3 "$app/lib/runtime.py" preview-publisher)
    # The old preview publisher stops while earlier previews become the web server's group's, then starts again with
    # the units below, or here if activating them fails. A failure to share only warns: the next install tries again.
    python3 "$app/lib/runtime.py" share-previews ||
        printf 'subspace-fleet: warning: earlier previews could not be shared with the web server; the next install tries again.\n' >&2
    if ! activate_units prepare_fleet_cutover "${units[@]}"; then
        systemctl start "$publisher" || true
        return 1
    fi
    if "$collector_retirement_failed"; then return 1; fi
    # The retired list stays until this has worked, so the next install retries the removal.
    rm -f -- "$etc/retired-units"
}

# Refuse an incomplete payload before prepare or any fleet write.
payload_snapshot
if ! command -v git >/dev/null; then
    ensure_packages git
fi
# prepare checks the sites' certificates with openssl.
if ! command -v openssl >/dev/null; then
    ensure_packages openssl
fi
grant_options=()
if "$reapply"; then grant_options+=(--reapply); fi
python3 "${installer_lib:?}/runtime.py" prepare "${grant_options[@]}" --payload-manifest "$manifest" "$config" "$secrets" "$scratch" \
    "$app_secrets" "$prune_secrets"
if [[ -e $scratch/engineer-enabled ]]; then
    prepare_engineer_sudo "${installer_lib:?}"
else
    revoke_engineer_sudo
fi
load_engineer_units "${installer_lib:?}"
validate_unit_names "${engineer_unit_names[@]}"
install -d -m 0755 "$app" "$app/bin" "$app/src" "$app/lib" "$state"
install -d -m 0711 "$etc"
# Copy and use the validated snapshots so startup never reads a changed input file.
install_file "$scratch/fleet.json" "$etc/fleet.json" 0600
install_file "$scratch/secrets.json" "$etc/secrets.json" 0600
install_file "$scratch/extra-secrets.json" "$etc/extra-secrets.json" 0600
mapfile -t source < "$scratch/sources"
ensure_packages ca-certificates curl git openssh-client tmux unzip zip xz-utils build-essential jq ripgrep rsync nftables python3-venv
# fleet.json's systemPackages, which runtime.py prepare checked are Debian package names. Never removed.
mapfile -t system_packages < "$scratch/system-packages"
if (( ${#system_packages[@]} )); then
    ensure_listed_packages required "${system_packages[@]}"
fi
# The base screenshot tools' packages (lib/screenshots/package.json): a virtual display with keyboard maps, fonts
# and the browser's libraries. Unless fleet.json turns screenshots off; one apt cannot install is reported.
mapfile -t screenshot_packages < "$scratch/screenshot-packages"
if (( ${#screenshot_packages[@]} )); then
    ensure_listed_packages optional "${screenshot_packages[@]}"
fi
if [[ ${source[2]} == local ]]; then
    install_docker
fi
if [[ -d $scratch/github-apps ]]; then
    ensure_packages gh openssl
    install -d -m 0700 "$etc/github-apps"
    for key in "$scratch/github-apps/"*/github-app.pem; do
        member=${key%/github-app.pem}
        member=${member##*/}
        openssl rsa -in "$key" -passin pass: -noout -check >/dev/null 2>&1 ||
            die "Invalid RSA private key for $member."
        install -d -m 0700 "$etc/github-apps/$member"
        install_file "$key" "$etc/github-apps/$member/github-app.pem" 0600
    done
fi
# Officers' IRC certificate bundles supplied in the secrets directory. The render gives each to the gateway
# user that serves its officer, and generates any that are missing with openssl (runtime.py irc_certificates).
ensure_packages openssl
install -d -m 0711 "$etc/irc-certs"
if [[ -d $scratch/irc-certs ]]; then
    for bundle in "$scratch/irc-certs/"*.pem; do
        install_file "$bundle" "$etc/irc-certs/${bundle##*/}" 0600
    done
fi
# The files fleet.json's sites name, which runtime.py prepare checked: this directory holds exactly them.
install -d -m 0700 "$etc/sites"
for file in "$etc/sites/"*; do
    if [[ -f $file && ! -f $scratch/sites/${file##*/} ]]; then
        rm -f -- "$file"
        touch "$state/pending"
    fi
done
if [[ -d $scratch/sites ]]; then
    for file in "$scratch/sites/"*; do
        install_file "$file" "$etc/sites/${file##*/}" 0600
    done
fi
install_releases
install_impeccable
checkout_source stargate "${source[0]}" "${source[1]}"
stargate=$app/src/stargate-${source[1]}
if [[ ! -f $stargate/.subspace-deps ]]; then
    install -d -m 0700 "$scratch/bun-cache"
    BUN_INSTALL_CACHE_DIR="$scratch/bun-cache" "$app/bin/bun" install --cwd "$stargate" --frozen-lockfile --production --ignore-scripts
    chmod -R a+rX "$stargate/node_modules"
    touch "$stargate/.subspace-deps" "$state/pending"
fi
if [[ ${source[2]} == local ]]; then
    checkout_source irc "${source[3]}" "${source[4]}"
    [[ -f $app/src/irc-${source[4]}/subspace-irc/compose.yaml ]] || die 'Pinned Subspace revision has no IRC Compose file.'
fi
install_payload_files
install_payload_manifest
if [[ $(readlink /usr/local/bin/subspace-fleetctl) != "$app/lib/fleetctl.py" ]]; then
    ln -sfnT "$app/lib/fleetctl.py" /usr/local/bin/subspace-fleetctl
fi
if [[ $(readlink "$app/bin/subspace-github") != "$app/lib/github_app.py" ]]; then
    ln -sfnT "$app/lib/github_app.py" "$app/bin/subspace-github"
fi
# installer_lib ends here. From render on, every helper runs from $app/lib: the published, verified, root-owned copy
# that units and runuser'd officers run too, never the staged tree in this run's scratch directory.
python3 "$app/lib/runtime.py" render --stage "$scratch" "$prune_secrets"
start_engineer
python3 "$app/lib/runtime.py" prepare-builds || printf 'subspace-fleet: inspect the build preparation failures above.\n' >&2
python3 "$app/lib/runtime.py" check
if ! "$no_systemd"; then
    # Swap for the engines' swap allowances, before they start (lib/memory.py). A problem is reported, never fatal.
    python3 "$app/lib/runtime.py" swap || printf 'subspace-fleet: swap could not be checked; the install carries on.\n' >&2
fi
if [[ ${source[2]} == local ]]; then
    python3 "$app/lib/runtime.py" irc config --quiet
fi
if ! "$no_systemd"; then
    # Update pinned captain sessions' permissions on their running engines before the gateway
    # restarts with the new policy. Best effort: the full commission below reports any failure.
    python3 "$app/lib/runtime.py" commission --stage "$scratch" "$prune_secrets" existing
fi
start_services
if "$no_systemd"; then
    printf 'Captains with crew pin their root session once their OpenCode engine runs (runtime.py commission).\n'
else
    # Crew need their captain's root session, created on the running engine. The gateway serves a
    # captain with crew only once its pin is rendered, so it keeps serving the rest meanwhile.
    commissioned=true
    python3 "$app/lib/runtime.py" commission --stage "$scratch" "$prune_secrets" "$scratch/restart-after-commission" || commissioned=false
    if [[ -e $scratch/restart-after-commission ]]; then
        unit_files_reloaded=false  # The commission re-rendered the units.
        python3 "$app/lib/runtime.py" check
        start_services
    fi
    "$commissioned" || die 'Commissioning did not complete (see above). Running services keep running. Fix the cause and run the installer again.'
fi
if ! "$no_systemd" && [[ -e $scratch/engineer-enabled ]]; then
    # The Chief Engineer's source survey (engineer_model.SURVEY), best effort once the fleet has cut over: never part
    # of the install, which goes on if it cannot start.
    systemctl --no-block start subspace-fleet-engineer-survey.service || printf '%s\n' \
        'subspace-fleet: warning: the Chief Engineer survey did not start; its daily check starts it again.' >&2
fi
if "$prune_secrets"; then
    python3 "$app/lib/runtime.py" prune-app-keys
fi
if ! "$no_systemd"; then
    python3 "$app/lib/fleetctl.py" register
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
if "$no_systemd"; then summary+=(--no-systemd); fi
python3 "$app/lib/runtime.py" "${summary[@]}" || printf 'subspace-fleet: the memory summary could not run.\n' >&2
if ! "$no_systemd"; then
    finalise_install "${grant_options[@]}"
fi
# Admission has committed; a closed output pipe must not turn a successful install into a failure.
printf 'Fleet installation complete.\n' || true
