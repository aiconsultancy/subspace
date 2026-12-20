#!/usr/bin/env bash
# Serialize bootstrap readers with setup, and competing writers with the destination lock.
set -euo pipefail
dest=$1
exec 8>>/run/subspace-setup.lock
flock -x 8
mkdir -p -- "${dest%/*}"
exec 9>"$dest.lock"
flock -x 9
backup=$dest.old
restore() {
    if [[ -e $backup && ! -e $dest && ! -L $dest ]]; then
        mv -T -- "$backup" "$dest"
    fi
}
restore
rm -rf -- "$backup" "$dest.new" "$dest".new.*
stage=$(mktemp -d -- "$dest.new.XXXXXX")
cleanup() { restore; rm -rf -- "$stage"; }
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
tar --warning=no-unknown-keyword --no-same-owner -xzf - -C "$stage"
for path in subspace-installer subspace-installer/vm subspace-installer/lib; do
    [[ -d $stage/$path && ! -L $stage/$path ]]
done
entry=subspace-installer/vm/setup.sh
link=/usr/local/sbin/subspace-setup
if [[ ! -f $stage/$entry || -L $stage/$entry || ! -x $stage/$entry ]]; then
    printf 'Payload has no executable setup entry point: %s\n' "$entry" >&2
    exit 1
fi
if [[ -e $link || -L $link ]] && [[ $(readlink -- "$link") != "/opt/subspace/bootstrap/$entry" ]]; then
    printf 'Unexpected setup launcher target: %s\n' "$link" >&2
    exit 1
fi
[[ ! -e $stage/source.json && ! -L $stage/source.json ]]
printf '%s' "$2" | base64 -d > "$stage/source.json"
chmod 644 "$stage/source.json"
chown -hR root:root "$stage"
chmod -R go-w "$stage"
chmod 755 "$stage"
if [[ -e $dest || -L $dest ]]; then mv -T -- "$dest" "$backup"; fi
mv -T -- "$stage" "$dest"
rm -rf -- "$backup"
