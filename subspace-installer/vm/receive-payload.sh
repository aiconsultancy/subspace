#!/usr/bin/env bash
# receive-payload.sh DEST RECORD MODE UPLOAD: receive the archive in this run's private UPLOAD directory and
# publish it at DEST with the Base64 RECORD decoded as source.json. Install mode also provisions the stable
# launcher and providers command; dry-run leaves them alone. Host packagers issue this receiver with the archive.
#
# Validate and publish under the setup lock. A first link migration is committed with its new tree; a receiver
# killed before that commit leaves the old tree and link available to restore on the next upload.
set -euo pipefail
dest=$1 record=$2 mode=$3 upload=$4
command_path=/usr/local/sbin/subspace-setup
providers_path=/opt/subspace-fleet/lib/providers.sh
die() { printf 'receive-payload: %s\n' "$*" >&2; exit 1; }
[[ $mode == install || $mode == dry-run ]] || die "unknown mode $mode."
[[ -d $upload && ! -L $upload && -O $upload && $(stat -c %a -- "$upload") == 700 ]] || die 'Invalid upload directory.'
[[ $mode != dry-run || $dest == "$upload/bootstrap" ]] || die 'Dry-run payload must stay in its upload directory.'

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
    local previous=$1 state=$1.state
    if [[ -f $state/launcher ]]; then
        if [[ ! $state/launcher -ef $dest.setup ]]; then
            ln -fT -- "$state/launcher" "$dest.setup.new" && mv -Tf -- "$dest.setup.new" "$dest.setup" || return
        fi
    else
        rm -f -- "$dest.setup" || return
    fi
    if [[ $mode == install && -L $state/link ]]; then
        local target
        target=$(readlink -- "$state/link") || return
        if [[ $(readlink -- "$command_path" || true) != "$target" ]]; then
            ln -sfnT -- "$target" "$command_path.new" && mv -Tf -- "$command_path.new" "$command_path" || return
        fi
    elif [[ $mode == install && -f $state/link ]]; then
        rm -f -- "$command_path" || return
    fi
    if [[ -f $state/providers ]] && cmp -s -- "$state/providers" "$providers_path"; then
        rm -f -- "$providers_path" || return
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
if [[ $mode == install ]]; then rm -f -- "$command_path.new" "$providers_path.new"; fi
stage=$(mktemp -d -- "$dest.new.XXXXXX") old='' backup='' providers_new=''
restore() {
    # The staged tree's rename is the last required operation and the commit point.
    if [[ -n $old && -d $stage ]]; then
        restore_previous "$old" || echo "receive-payload: could not put the previous payload back from $old." >&2
    fi
    rm -rf -- "$stage" "$dest.setup.new"
    if [[ -n $providers_new ]]; then rm -f -- "$providers_new"; fi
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
    iconv -f UTF-8 -t UTF-8 < "$1" |
        LC_ALL=C awk -f "$stage/subspace-installer/host-payload/lines.awk"
}

check_payload() {
    local root=subspace-installer lists=subspace-installer/host-payload rows required executables path
    require_file "$lists/lines.awk"
    require_file "$root/lib/payload.list"
    require_file "$lists/required"
    require_file "$lists/executables"
    rows=$(manifest_required "$stage/$root/lib/payload.list") || die 'Malformed installer payload list.'
    required=$(listed_paths "$stage/$lists/required") || die 'Could not read required payload paths.'
    executables=$(listed_paths "$stage/$lists/executables") || die 'Could not read executable payload paths.'
    while IFS= read -r path; do
        [[ -n $path ]] || continue
        require_file "$path"
    done <<< "$rows"
    while IFS= read -r path; do
        case $path in */) require_directory "${path%/}" ;; '') ;; *) require_file "$path" ;; esac
    done <<< "$required"
    while IFS= read -r path; do
        [[ -n $path ]] || continue
        [[ $path =~ ^[A-Za-z0-9._/-]+$ ]] || die "Invalid executable payload path: $path."
        require_file "$path"
        [[ -x $stage/$path ]] || die "The payload's ${path##*/} is not executable."
    done <<< "$executables"
}

archive=$(mktemp -- "$upload/payload.XXXXXXXX")
cat > "$archive" || die 'could not receive the payload archive.'
tar --warning=no-unknown-keyword --no-same-owner -xzf "$archive" -C "$stage" || die 'could not unpack the payload.'
rm -f -- "$archive"
check_payload
for path in source.json publication-id; do
    [[ ! -e $stage/$path && ! -L $stage/$path ]] || die "the payload must not carry its own $path."
done
base64 -d <<<"$record" > "$stage/source.json" || die 'the source record is not Base64.'
publication=$(tr -d '-' < /proc/sys/kernel/random/uuid)
[[ $publication =~ ^[0-9a-f]{32}$ ]] || die 'could not generate a payload publication ID.'
printf '%s\n' "$publication" > "$stage/publication-id"
[[ ! -e $upload/publication-id && ! -L $upload/publication-id ]] || die 'This upload directory already has a publication ID.'
(umask 077; printf '%s\n' "$publication" > "$upload/publication-id")
chmod 644 "$stage/source.json"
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
if [[ $mode == install && ! -e $providers_path && ! -L $providers_path ]]; then
    mkdir -p -- "${providers_path%/*}"
    providers_new=$providers_path.new
    install -m 755 -- "$stage/subspace-installer/vm/providers.sh" "$providers_new"
    cp -- "$providers_new" "$backup/providers"
fi
[[ ! -e $dest && ! -L $dest || -d $dest && ! -L $dest ]] || die "$dest is not a directory."
: > "$backup/ready"
old=$aside
if [[ -d $dest ]]; then
    mv -T -- "$dest" "$old" || die "could not move $dest aside."
fi
mv -Tf -- "$dest.setup.new" "$dest.setup" || die "could not publish the launcher $dest.setup."
if [[ -n $providers_new ]]; then
    mv -Tf -- "$providers_new" "$providers_path" || die "could not publish the providers helper."
fi
if "$migrate"; then
    # A legacy direct link must never see the new tree. Switch it while the destination is absent.
    if ! { ln -sfnT -- "$dest.setup" "$command_path.new" && mv -Tf -- "$command_path.new" "$command_path"; }; then
        die "could not point $command_path at $dest.setup."
    fi
fi
mv -T -- "$stage" "$dest" || die "could not move the payload to $dest."
rm -rf -- "$old" "$backup" || echo "receive-payload: published $dest; could not clean up the previous payload." >&2
printf 'SUBSPACE-PAYLOAD-PUBLISHED-2:%s:%s\n' "$mode" "$publication"
