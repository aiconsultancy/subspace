#!/usr/bin/env bash
# receive-payload.sh DEST RECORD: publish the payload archive on standard input at DEST, with RECORD, its Base64
# source record, as DEST/source.json. Both host installers send this file, read from the archive they send.
#
# Hold the setup lock through validation, the two renames and any rollback.
set -euo pipefail
dest=$1
die() { printf 'receive-payload: %s\n' "$*" >&2; exit 1; }

take_lock() {
    local lock=/run/subspace-setup.lock
    [[ ! -L $lock ]] || die "$lock is a symbolic link; remove it, then try again."
    exec 8<>"$lock" || die "could not open $lock; run as root."
    [[ ! -e /proc/self/fd/8 || $(readlink /proc/self/fd/8) == "$lock" ]] || die "$lock changed while it was opened."
    [[ -O $lock ]] || die "$lock belongs to another account; remove it, then try again."
    chmod 600 -- "$lock"
    if ! flock -n 8; then
        echo 'waiting for another subspace-setup run on this VM to finish' >&2
        flock 8
    fi
}
umask 077
take_lock
umask 022

mkdir -p -- "${dest%/*}"
aside=("$dest".old.*)
if [[ ! -e $dest && ! -L $dest && -d ${aside[0]} ]]; then
    mv -T -- "${aside[0]}" "$dest" || die "could not restore $dest from ${aside[0]}."
fi
rm -rf -- "$dest.new" "$dest".new.* "$dest".old.*
stage=$(mktemp -d -- "$dest.new.XXXXXX")
old='' alias_path='' previous_link=''
finish() {
    local status=$?
    if [[ -n $old && -d $old && ! -e $dest && ! -L $dest ]]; then
        mv -T -- "$old" "$dest" || { echo "Could not restore $dest from $old." >&2; status=1; }
    fi
    if (( status )) && [[ -n $alias_path && -d $stage ]]; then
        if [[ -n $previous_link ]]; then ln -sfnT -- "$previous_link" "$alias_path" || status=1
        else rm -f -- "$alias_path" || status=1
        fi
    fi
    rm -rf -- "$stage" "$stage.setup" || status=1
    exit "$status"
}
trap finish EXIT
trap 'exit 1' HUP INT TERM
tar --warning=no-unknown-keyword --no-same-owner -xzf - -C "$stage" || die 'could not unpack the payload.'
for path in subspace-installer subspace-installer/vm subspace-installer/lib; do
    [[ -d $stage/$path && ! -L $stage/$path ]] || die "the payload has no $path directory."
done
entry=subspace-installer/vm/setup.sh
[[ -f $stage/$entry && ! -L $stage/$entry && -x $stage/$entry ]] || die "the payload has no executable $entry."
[[ ! -e $stage/source.json && ! -L $stage/source.json ]] || die 'the payload must not carry its own source.json.'
base64 -d <<<"$2" > "$stage/source.json" || die 'the source record is not Base64.'
chmod 644 "$stage/source.json"
chown -hR root:root "$stage"
chmod -R go-w "$stage"
chmod 755 "$stage"
# The entry point itself stays outside the tree that moves. It opens no payload file before taking fd 8.
{
    printf '%s\n' '#!/usr/bin/env bash' 'set -euo pipefail'
    declare -f die take_lock
    cat <<'LAUNCHER'
(( EUID == 0 )) || die 'Run with sudo.'
umask 077
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
take_lock
launcher=$(realpath -- "${BASH_SOURCE[0]}")
vm=${launcher%.setup}/subspace-installer/vm
grep -q SUBSPACE_SETUP_LOCK_FD "$vm/setup_inputs.py" || die 'The payload does not support locked startup; re-run the host installer.'
export SUBSPACE_SETUP_LOCK_FD=8
exec "$vm/setup.sh" "$@"
LAUNCHER
} > "$stage.setup"
chmod 755 "$stage.setup"
mv -Tf -- "$stage.setup" "$dest.setup"
if [[ $dest == /opt/subspace/bootstrap ]]; then
    command_path=/usr/local/sbin/subspace-setup
    [[ -L $command_path || ! -e $command_path ]] || die "$command_path is not a symbolic link."
    previous_link=$(readlink -- "$command_path" || true)
    alias_path=$command_path
    ln -sfnT -- "$dest.setup" "$alias_path"
fi
if [[ -e $dest || -L $dest ]]; then
    [[ -d $dest && ! -L $dest ]] || die "$dest is not a directory."
    old=$dest.old.$$
    mv -T -- "$dest" "$old" || die "could not move $dest aside."
fi
mv -T -- "$stage" "$dest" || die "could not move the payload to $dest."
alias_path=
[[ -z $old ]] || rm -rf -- "$old"
