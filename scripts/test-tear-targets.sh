#!/usr/bin/env bash
# Exercise the real tasks without downloading Tear or compiling the workspaces.
set -euo pipefail
cd "$(dirname "$0")/.."
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
cp subspace-ios/Makefile "$tmp/"
python3 -c 'import tomllib; print(tomllib.load(open("subspace-desktop/mise.toml", "rb"))["tasks"]["tear-build"]["run"])' > "$tmp/build"
cd "$tmp"
export PATH="$PWD:$PATH"
cat > mise <<'SH'
#!/bin/sh
set -eu
shift 2
export DEFAULT_TARGET=core/target
exec "$@"
SH
cat > cargo <<'SH'
#!/bin/sh
set -eu
dir="${CARGO_TARGET_DIR:-${DEFAULT_TARGET:-target}}/debug/examples"
mkdir -p "$dir"
while [ "$#" -gt 0 ]; do
    if [ "$1" = --example ]; then
        shift
        echo "$1" > "$dir/$1"
    fi
    shift
done
SH
cat > tear <<'SH'
#!/bin/sh
set -eu
case "$3" in *" "*) exit 1 ;; esac
cat "$3" >> "$HOST_LOG"
SH
chmod +x cargo mise tear
for output in default relative absolute; do
    mkdir "$output"
    (
        cd "$output"
        unset CARGO_TARGET_DIR
        case "$output" in
            relative) export CARGO_TARGET_DIR="build folder" ;;
            absolute) export CARGO_TARGET_DIR="$PWD/build folder" ;;
        esac
        bash ../build
        for host in tear_hub_listing tear_server_login; do
            test "$(cat ".local/tear-models/$host")" = "$host"
        done
        HOST_LOG="$PWD/hosts" make -s -f ../Makefile core-tear TEAR="$PWD/../tear"
        test "$(cat hosts)" = "$(printf 'tear_channels\ntear_device_login')"
    )
done
