#!/usr/bin/env bash
# receive-payload.sh DEST RECORD MODE: publish the payload archive on standard input at DEST, with RECORD, its Base64
# source record, as DEST/source.json. MODE is install, which also makes /usr/local/sbin/subspace-setup the payload's
# launcher, or dry-run, which leaves the installed command alone. Both host installers send this file, read from the
# archive they send.
#
# Validate and publish under the setup lock. A first link migration is committed with its new tree; a receiver
# killed before that commit leaves the old tree and link available to restore on the next upload.
set -euo pipefail
dest=$1 record=$2 mode=$3
command_path=/usr/local/sbin/subspace-setup
die() { printf 'receive-payload: %s\n' "$*" >&2; exit 1; }
[[ $mode == install || $mode == dry-run ]] || die "unknown mode $mode."

# Kept identical to setup-launcher.sh: both must lock before opening any code under bootstrap.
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
umask 077
take_setup_lock
umask 022

mkdir -p -- "${dest%/*}"

restore_previous() {
    local previous=$1
    if [[ $mode == install && -L $previous.link ]]; then
        local target
        target=$(readlink -- "$previous.link") || return
        if [[ $(readlink -- "$command_path" || true) != "$target" ]]; then
            ln -sfnT -- "$target" "$command_path.new" && mv -Tf -- "$command_path.new" "$command_path" || return
        fi
    elif [[ $mode == install && -f $previous.link ]]; then
        rm -f -- "$command_path" || return
    fi
    mv -T -- "$previous" "$dest"
}

if [[ ! -e $dest && ! -L $dest ]]; then
    for previous in "$dest".old.*; do
        if [[ -d $previous && ! -L $previous ]]; then
            restore_previous "$previous" || die "could not restore $dest from $previous."
            break
        fi
    done
fi
rm -rf -- "$dest.new" "$dest".new.* "$dest".old.* "$dest.setup.new"
if [[ $mode == install ]]; then rm -f -- "$command_path.new"; fi
stage=$(mktemp -d -- "$dest.new.XXXXXX") old=''
restore() {
    if [[ -n $old && -d $old && ! -e $dest && ! -L $dest ]]; then
        restore_previous "$old" || echo "receive-payload: could not put the previous payload back from $old." >&2
    fi
    rm -rf -- "$stage"
}
trap restore EXIT
trap 'exit 1' HUP INT TERM

require_file() {
    local path=$1 parent=$1
    while [[ $parent == */* ]]; do
        parent=${parent%/*}
        [[ -d $stage/$parent && ! -L $stage/$parent ]] || die "The payload has no real $parent directory."
    done
    [[ -f $stage/$path && ! -L $stage/$path ]] || die "The payload has no $path."
}

check_payload() {
    local root=subspace-installer rows source target file_mode optional extra path
    local manifest=false reader=false runtime=false
    # payload.list is the installer manifest. Parse it without executing a staged program or needing Python.
    require_file "$root/lib/payload.list"
    rows=$(cat -- "$stage/$root/lib/payload.list") || die 'Could not read the installer payload list.'
    while IFS=$' \t\r\n' read -r source target file_mode optional extra; do
        case $source in ''|'#'*) continue ;; esac
        [[ -n $target && -z $extra && ( -z $optional || $optional == optional ) ]] || die 'Malformed installer payload list.'
        case $file_mode in -|0644|0755) ;; *) die 'Malformed installer payload mode.' ;; esac
        [[ $optional != optional ]] || continue
        case /$source/ in *//*|*/./*|*/../*) die "Invalid installer payload path: $source." ;; esac
        require_file "$root/$source"
        case $source in
            lib/payload.list) manifest=true ;;
            lib/payload.py) reader=true ;;
            lib/runtime.py) runtime=true ;;
        esac
    done <<< "$rows"
    [[ $manifest == true && $reader == true && $runtime == true ]] ||
        die 'The installer payload list must require its manifest, reader and runtime.'
    # Bootstrap entry points that are not copied as part of the installed fleet payload.
    for path in vm/setup-launcher.sh vm/setup_inputs.py vm/private_network.py vm/fleet_setup.py vm/irc_server.py; do
        require_file "$root/$path"
    done
    for path in install.sh vm/setup.sh vm/audit.sh vm/docker.sh vm/lockdown.sh vm/providers.sh; do
        require_file "$root/$path"
        [[ -x $stage/$root/$path ]] || die "The payload's ${path##*/} is not executable."
    done
    for path in subspace-api/compose.yaml subspace-api/Dockerfile subspace-api/package.json subspace-api/src/main.ts \
                subspace-web/package.json subspace-web/index.html \
                subspace-irc/compose.yaml subspace-irc/Dockerfile subspace-irc/entrypoint.sh subspace-irc/check-api-accounts.py; do
        require_file "$path"
    done
}

publish_launcher() {
    install -m 755 -- "$1/subspace-installer/vm/setup-launcher.sh" "$dest.setup.new" &&
        mv -Tf -- "$dest.setup.new" "$dest.setup"
}

tar --warning=no-unknown-keyword --no-same-owner -xzf - -C "$stage" || die 'could not unpack the payload.'
check_payload
[[ ! -e $stage/source.json && ! -L $stage/source.json ]] || die 'the payload must not carry its own source.json.'
base64 -d <<<"$record" > "$stage/source.json" || die 'the source record is not Base64.'
chmod 644 "$stage/source.json"
chown -hR root:root "$stage"
chmod -R go-w "$stage"
chmod 755 "$stage"

migrate=false
if [[ $mode == install && $(readlink -- "$command_path" || true) != "$dest.setup" ]]; then
    [[ -L $command_path || ! -e $command_path ]] || die "$command_path is not a symbolic link."
    migrate=true
fi
if [[ -e $dest || -L $dest ]]; then
    [[ -d $dest && ! -L $dest ]] || die "$dest is not a directory."
    old=$dest.old.$$
    if "$migrate"; then
        if [[ -L $command_path ]]; then
            previous_link=$(readlink -- "$command_path")
            ln -s -- "$previous_link" "$old.link"
        else
            : > "$old.link"
        fi
    fi
    mv -T -- "$dest" "$old" || die "could not move $dest aside."
fi
if "$migrate"; then
    # A legacy direct link must never see the new tree. Switch it while the destination is absent.
    publish_launcher "$stage" || die "could not publish the launcher $dest.setup."
    if ! { ln -sfnT -- "$dest.setup" "$command_path.new" && mv -Tf -- "$command_path.new" "$command_path"; }; then
        die "could not point $command_path at $dest.setup."
    fi
fi
mv -T -- "$stage" "$dest" || die "could not move the payload to $dest."
if [[ -n $old ]]; then rm -rf -- "$old" "$old.link"; fi
# An already stable launcher remains usable if refreshing it fails after the tree commit.
if ! "$migrate"; then
    publish_launcher "$dest" || die "could not publish the launcher $dest.setup."
fi
printf 'SUBSPACE-PAYLOAD-PUBLISHED-1:%s\n' "$mode"
