#!/usr/bin/env bash
# receive-payload.sh UPLOAD {install|dry-run} -- SETUP_ARGS...
# The host spools payload.tgz, source.json, this receiver (receiver.sh) and operator files to its private UPLOAD,
# then runs this copy by path over the setup TTY. Publish the payload, then exec its launcher under the same setup
# lock: at the installed path, or for a dry run at UPLOAD/bootstrap, which leaves the
# installed command alone.
#
# Validate and publish under the setup lock. A first link migration is committed with its new tree; a receiver
# killed before that commit leaves the old tree and link available to restore on the next upload.
set -euo pipefail
[[ ${3:-} == -- && ( $2 == install || $2 == dry-run ) ]] || {
    echo 'receive-payload: expected UPLOAD {install|dry-run} -- SETUP_ARGS' >&2; exit 2;
}
upload=$1
mode=$2
shift 3
payload_dir=/opt/subspace/bootstrap  # The one install path; tests rewrite it.
command_path=/usr/local/sbin/subspace-setup
die() { printf 'receive-payload: %s\n' "$*" >&2; exit 1; }
[[ -d $upload && ! -L $upload && -O $upload && $(stat -c %a -- "$upload") == 700 ]] || die 'Invalid upload directory.'
# The host can distinguish a rejected command from a receiver that never started.
receipt=$(mktemp "$upload/.lockdown-confirmation.XXXXXXXX") || die 'Could not stage the setup receipt.'
if ! printf 'none\n' > "$receipt" || ! mv -Tf -- "$receipt" "$upload/lockdown-confirmation"; then
    die 'Could not publish the setup receipt.'
fi
dest=$payload_dir
if [[ $mode == dry-run ]]; then dest=$upload/bootstrap; fi
[[ ${1:-} == setup || ( ${1:-} == irc-server && ${2:-} == setup && $mode == install ) ]] || die 'Expected a setup command.'
dry_flag=false
shopt -s nocasematch
for arg do
    case ${arg%%=*} in
        --d|--dr|--dry|--dry-|--dry-r|--dry-ru|--dry-run)
            [ "$arg" = --dry-run ] || die 'Spell --dry-run in full, without a value.'
            dry_flag=true ;;
    esac
done
shopt -u nocasematch
[[ $mode == dry-run && $dry_flag == true || $mode == install && $dry_flag == false ]] ||
    die 'Publication mode does not match the setup command.'
for file in payload.tgz source.json; do
    [[ -f $upload/$file && ! -L $upload/$file && -O $upload/$file ]] || die "Invalid uploaded $file."
done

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

# A receiver is the first owner of the setup lock, after the upload is complete. setup-launcher.sh, which adopts this
# lock, has the same take_setup_lock for a run of its own (payload_test checks they match).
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
umask 077
take_setup_lock
umask 022

mkdir -p -- "${dest%/*}"

restore_previous() {
    local previous=$1 state=$1.state
    if [[ -f $state/launcher ]]; then
        if [[ ! $state/launcher -ef $dest.setup ]]; then
            ln -fT -- "$state/launcher" "$dest.setup.new" && mv -Tf -- "$dest.setup.new" "$dest.setup" || return
        fi
    else
        rm -f -- "$dest.setup" || return
    fi
    # Only an install's first migration records the link (never a dry run).
    if [[ -L $state/link ]]; then
        local target
        target=$(readlink -- "$state/link") || return
        if [[ $(readlink -- "$command_path" || true) != "$target" ]]; then
            ln -sfnT -- "$target" "$command_path.new" && mv -Tf -- "$command_path.new" "$command_path" || return
        fi
    elif [[ -f $state/link ]]; then
        rm -f -- "$command_path" || return
    fi
    if [[ -d $previous ]]; then mv -T -- "$previous" "$dest" || return; fi
    rm -rf -- "$state"
}

if [[ ! -e $dest && ! -L $dest ]]; then
    for state in "$dest".old.*.state; do
        if [[ -f $state/ready && ! -L $state ]]; then
            restore_previous "${state%.state}" || die "could not restore $dest from ${state%.state}."
            break
        fi
    done
fi
rm -rf -- "$dest.new" "$dest".new.* "$dest".old.* "$dest.setup.new"
if [[ $mode == install ]]; then rm -f -- "$command_path.new"; fi
stage=$(mktemp -d -- "$dest.new.XXXXXX") old='' backup=''
restore() {
    # The staged tree's rename is the last required operation and the commit point.
    if [[ -n $old && -d $stage ]]; then
        restore_previous "$old" || echo "receive-payload: could not put the previous payload back from $old." >&2
    fi
    rm -rf -- "$stage" "$dest.setup.new"
    if [[ -n $backup && -z $old ]]; then rm -rf -- "$backup"; fi
}
trap restore EXIT
trap 'exit 1' HUP INT TERM

validate_path() {
    local path=$1
    case /$path/ in *//*|*/./*|*/../*) die "Invalid installer payload path: $path." ;; esac
}

require_file() {
    local path=$1 parent=$1
    validate_path "$path"
    while [[ $parent == */* ]]; do
        parent=${parent%/*}
        [[ -d $stage/$parent && ! -L $stage/$parent ]] || die "The payload has no real $parent directory."
    done
    [[ -f $stage/$path && ! -L $stage/$path ]] || die "The payload has no $path."
}

require_directory() {
    local path=$1 parent=$1 entry
    validate_path "$path"
    while [[ -n $parent ]]; do
        [[ -d $stage/$parent && ! -L $stage/$parent ]] || die "The payload has no real $parent directory."
        [[ $parent == */* ]] || break
        parent=${parent%/*}
    done
    entry=$(find "$stage/$path" -mindepth 1 -maxdepth 1 -print -quit) || die "Could not inspect $path."
    [[ -n $entry ]] || die "The payload's $path directory is empty."
}

manifest_required() {
    # Same row grammar as lib/payload.py, without depending on Python before bootstrap.
    listed_paths "$1" | LC_ALL=C awk 'BEGIN { FS = " +" }
        { sub(/^ +/, ""); sub(/ +$/, "") }
        NF < 3 || NF > 4 || (NF == 4 && $4 != "optional") ||
          ($3 != "-" && $3 != "0644" && $3 != "0755") || (($2 == "-") != ($3 == "-")) { exit 1 }
        NF == 3 { print "subspace-installer/" $1 }'
}

listed_paths() {
    sh "$stage/subspace-installer/host-payload/lines.sh" "$1"
}

check_payload() {
    local root=subspace-installer lists=subspace-installer/host-payload rows required run_by_path path
    # The launcher's own minimum, whatever the lists say: it runs vm/setup.sh (setup-launcher.sh).
    require_file "$root/vm/setup.sh"
    [[ -x $stage/$root/vm/setup.sh ]] || die "The payload's setup.sh is not executable."
    require_file "$lists/lines.sh"
    require_file "$root/lib/payload.list"
    require_file "$lists/required"
    require_file "$lists/run-by-path"
    rows=$(manifest_required "$stage/$root/lib/payload.list") || die 'Malformed installer payload list.'
    required=$(listed_paths "$stage/$lists/required") || die 'Could not read required payload paths.'
    # What the VM runs by path from this tree, so needs its execute bit (host-payload/run-by-path, which a Windows
    # host's packer marks executable too; the fleet installer installs each payload.list row with its own mode).
    run_by_path=$(listed_paths "$stage/$lists/run-by-path") || die 'Could not read the payload paths the VM runs.'
    while IFS= read -r path; do
        [[ -n $path ]] || continue
        require_file "$path"
    done <<< "$rows"
    while IFS= read -r path; do
        case $path in */) require_directory "${path%/}" ;; '') ;; *) require_file "$path" ;; esac
    done <<< "$required"
    while IFS= read -r path; do
        [[ -n $path ]] || continue
        require_file "$path"
        [[ -x $stage/$path ]] || die "The payload's ${path##*/} is not executable."
    done <<< "$run_by_path"
}

tar --warning=no-unknown-keyword --no-same-owner -xzf "$upload/payload.tgz" -C "$stage" || die 'could not unpack the payload.'
check_payload
[[ ! -e $stage/source.json && ! -L $stage/source.json ]] || die 'the payload must not carry its own source.json.'
install -m 644 -- "$upload/source.json" "$stage/source.json"
chown -hR root:root "$stage"
chmod -R go-w "$stage"
chmod 755 "$stage"

install -m 755 -- "$stage/subspace-installer/vm/setup-launcher.sh" "$dest.setup.new" ||
    die "could not prepare the launcher $dest.setup."

migrate=false
if [[ $mode == install && $(readlink -- "$command_path" || true) != "$dest.setup" ]]; then
    [[ -L $command_path || ! -e $command_path ]] || die "$command_path is not a symbolic link."
    migrate=true
fi
aside=$dest.old.$$
backup=$aside.state
mkdir -m 0700 -- "$backup"
if [[ -e $dest.setup || -L $dest.setup ]]; then
    [[ -f $dest.setup && ! -L $dest.setup ]] || die "$dest.setup is not a regular file."
    ln -- "$dest.setup" "$backup/launcher"
fi
if "$migrate"; then
    if [[ -L $command_path ]]; then
        ln -s -- "$(readlink -- "$command_path")" "$backup/link"
    else
        : > "$backup/link"
    fi
fi
[[ ! -e $dest && ! -L $dest || -d $dest && ! -L $dest ]] || die "$dest is not a directory."
: > "$backup/ready"
old=$aside
if [[ -d $dest ]]; then
    mv -T -- "$dest" "$old" || die "could not move $dest aside."
fi
mv -Tf -- "$dest.setup.new" "$dest.setup" || die "could not publish the launcher $dest.setup."
if "$migrate"; then
    # A legacy direct link must never see the new tree. Switch it while the destination is absent.
    if ! { ln -sfnT -- "$dest.setup" "$command_path.new" && mv -Tf -- "$command_path.new" "$command_path"; }; then
        die "could not point $command_path at $dest.setup."
    fi
fi
mv -T -- "$stage" "$dest" || die "could not move the payload to $dest."
rm -rf -- "$old" "$backup" || echo "receive-payload: published $dest; could not clean up the previous payload." >&2
SUBSPACE_SETUP_UPLOAD=$upload SUBSPACE_SETUP_LOCK_FD=8 exec "$dest.setup" "$@"
