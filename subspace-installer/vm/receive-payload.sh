#!/usr/bin/env bash
# receive-payload.sh DEST RECORD MODE: publish the payload archive on standard input at DEST, with RECORD, its Base64
# source record, as DEST/source.json. MODE is install, which also makes /usr/local/sbin/subspace-setup the payload's
# launcher, or dry-run, which leaves the installed command alone. Both host installers send this file, read from the
# archive they send.
#
# Under subspace-setup's lock (/run/subspace-setup.lock) throughout, it checks the unpacked tree against the payload
# contract (vm/setup-launcher.sh --check) before changing any live path, then: swaps the tree (putting the old one back
# if that fails, or in the next run if killed between the renames), publishes the tree's launcher as DEST.setup, and
# switches the public command to it once. Each step leaves a usable command, and the next run completes the rest.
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
aside=("$dest".old.*)
if [[ ! -e $dest && ! -L $dest && -d ${aside[0]} ]]; then
    mv -T -- "${aside[0]}" "$dest" || die "could not restore $dest from ${aside[0]}."
fi
rm -rf -- "$dest.new" "$dest".new.* "$dest".old.* "$dest.setup.new" "$command_path.new"
stage=$(mktemp -d -- "$dest.new.XXXXXX") old=
# However the run ends, even by a signal between the two renames, the previous tree is put back if the new one is not
# in place.
restore() {
    if [[ -n $old && -d $old && ! -e $dest && ! -L $dest ]]; then
        mv -T -- "$old" "$dest" || echo "receive-payload: could not put the previous payload back from $old." >&2
    fi
    rm -rf -- "$stage"
}
trap restore EXIT
trap 'exit 1' HUP INT TERM
tar --warning=no-unknown-keyword --no-same-owner -xzf - -C "$stage" || die 'could not unpack the payload.'
launcher=$stage/subspace-installer/vm/setup-launcher.sh
# Check the path before executing the staged contract, which checks the rest of the tree.
for path in "$stage/subspace-installer" "$stage/subspace-installer/vm"; do
    [[ -d $path && ! -L $path ]] || die 'The payload has no real launcher directory.'
done
[[ -f $launcher && ! -L $launcher ]] || die 'The payload has no regular launcher file.'
response=$(bash "$launcher" --check "$stage" 2>&1) || die "${response:-The payload launcher check failed.}"
[[ $response == SUBSPACE-PAYLOAD-OK-1 ]] || die 'The payload launcher did not confirm the payload contract.'
[[ ! -e $stage/source.json && ! -L $stage/source.json ]] || die 'the payload must not carry its own source.json.'
base64 -d <<<"$record" > "$stage/source.json" || die 'the source record is not Base64.'
chmod 644 "$stage/source.json"
chown -hR root:root "$stage"
chmod -R go-w "$stage"
chmod 755 "$stage"

# 1. The tree.
if [[ -e $dest || -L $dest ]]; then
    [[ -d $dest && ! -L $dest ]] || die "$dest is not a directory."
    old=$dest.old.$$
    mv -T -- "$dest" "$old" || die "could not move $dest aside."
    mv -T -- "$stage" "$dest" || die "could not move the payload to $dest."
    rm -rf -- "$old"
else
    mv -T -- "$stage" "$dest" || die "could not move the payload to $dest."
fi
# 2. Its launcher, outside the tree.
if ! { install -m 755 -- "$dest/subspace-installer/vm/setup-launcher.sh" "$dest.setup.new" &&
        mv -Tf -- "$dest.setup.new" "$dest.setup"; }; then
    die "could not publish the launcher $dest.setup."
fi
# 3. The public command, switched to the launcher once.
if [[ $mode == install && $(readlink -- "$command_path" || true) != "$dest.setup" ]]; then
    [[ -L $command_path || ! -e $command_path ]] || die "$command_path is not a symbolic link."
    if ! { ln -sfnT -- "$dest.setup" "$command_path.new" && mv -Tf -- "$command_path.new" "$command_path"; }; then
        die "could not point $command_path at $dest.setup."
    fi
fi
