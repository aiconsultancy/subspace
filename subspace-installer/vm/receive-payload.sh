#!/usr/bin/env bash
# receive-payload.sh DEST RECORD: publish the payload archive on standard input at DEST, with RECORD, its Base64
# source record, as DEST/source.json. Both host installers send this file, read from the archive they send.
#
# It holds subspace-setup's lock (/run/subspace-setup.lock, opened as setup_inputs.lock opens it) throughout, so
# setup, the Engineer's reapply and other uploads never see a half-published tree. It unpacks into a fresh staging
# directory beside DEST and checks it; then a live DEST is exchanged with it in one renameat2(RENAME_EXCHANGE), or a
# missing one is renamed into place. A kill at any point leaves a complete tree at DEST. Modes are never widened.
#
# Not done: immutable generations behind a symlink pointer, with setup pinning one before its lock. The protected
# tree checks refuse a symlinked bootstrap, the Engineer copies the bootstrap under the setup lock, and uploading
# while running setup on the same VM is the operator's own conflict, which the lock already orders.
set -euo pipefail
dest=$1
die() { printf 'receive-payload: %s\n' "$*" >&2; exit 1; }

lock=/run/subspace-setup.lock
umask 077
[[ ! -L $lock ]] || die "$lock is a symbolic link; remove it, then try again."
exec 8<>"$lock" || die "could not open $lock; run as root."
[[ -O $lock ]] || die "$lock belongs to another account; remove it, then try again."
chmod 600 -- "$lock"
if ! flock -n 8; then
    echo 'waiting for another subspace-setup run on this VM to finish' >&2
    flock 8
fi
umask 022

mkdir -p -- "${dest%/*}"
rm -rf -- "$dest".new.*
stage=$(mktemp -d -- "$dest.new.XXXXXX")
trap 'rm -rf -- "$stage"' EXIT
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
if [[ -e $dest || -L $dest ]]; then
    [[ -d $dest && ! -L $dest ]] || die "$dest is not a directory."
    # Afterwards the staging path holds the old tree, which the exit trap removes.
    python3 -c 'import ctypes, os, sys
libc = ctypes.CDLL(None, use_errno=True)
if libc.renameat2(-100, os.fsencode(sys.argv[1]), -100, os.fsencode(sys.argv[2]), 2):
    sys.exit(f"renameat2: {os.strerror(ctypes.get_errno())}")' "$stage" "$dest" || die "could not exchange $dest."
else
    mv -T -- "$stage" "$dest" || die "could not move the payload to $dest."
fi
