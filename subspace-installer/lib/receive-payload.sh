#!/usr/bin/env bash
# Receive an archive on stdin and publish it with its source record under a per-destination lock.
set -euo pipefail
dest=$1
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
rm -rf -- "$backup" "$dest".new.*
stage=$(mktemp -d -- "$dest.new.XXXXXX")
cleanup() { restore; rm -rf -- "$stage"; }
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
tar --warning=no-unknown-keyword --no-same-owner -xzf - -C "$stage"
for path in subspace-installer subspace-installer/vm subspace-installer/lib; do
    [[ -d $stage/$path && ! -L $stage/$path ]]
done
[[ ! -e $stage/source.json && ! -L $stage/source.json ]]
printf '%s' "$2" | base64 -d > "$stage/source.json"
chmod 644 "$stage/source.json"
find "$stage" -type f \( -name '*.sh' -o -path "$stage/subspace-installer/vm/*.py" -o \
    -path "$stage/subspace-installer/lib/*.py" \) -exec chmod 755 {} +
chown -hR root:root "$stage"
chmod -R go-w "$stage"
chmod 755 "$stage"
if [[ -e $dest || -L $dest ]]; then mv -T -- "$dest" "$backup"; fi
mv -T -- "$stage" "$dest"
rm -rf -- "$backup"
