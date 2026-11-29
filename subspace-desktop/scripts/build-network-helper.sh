#!/usr/bin/env bash
# Build the network helper for a Rust target using the Go version in go.mod.
# Usage: bash scripts/build-network-helper.sh RUST_TARGET OUTPUT [NOTICE_DIRECTORY]
set -euo pipefail

usage() {
    echo 'usage: build-network-helper.sh --test | RUST_TARGET OUTPUT [NOTICE_DIRECTORY]' >&2
    exit 2
}
mode=${1:-}
case "$mode" in
    --test)
        [[ "$#" = 1 ]] || usage
        unset GOOS GOARCH
        ;;
    *)
        [[ "$#" -ge 2 && "$#" -le 3 ]] || usage
        case "$mode" in
            aarch64-apple-darwin) GOOS=darwin GOARCH=arm64 ;;
            x86_64-apple-darwin) GOOS=darwin GOARCH=amd64 ;;
            aarch64-unknown-linux-gnu) GOOS=linux GOARCH=arm64 ;;
            x86_64-unknown-linux-gnu) GOOS=linux GOARCH=amd64 ;;
            x86_64-pc-windows-msvc) GOOS=windows GOARCH=amd64 ;;
            *) echo "unsupported network helper target: $mode" >&2; exit 2 ;;
        esac
        export GOOS GOARCH
        ;;
esac

absolute_path() {
    local path="$1" directory
    case "$path" in
        [A-Za-z]:/* | [A-Za-z]:\\* | \\\\*) path="$(cygpath -u "$path")" || return ;;
    esac
    directory="$(dirname "$path")"
    mkdir -p "$directory" || return
    directory="$(cd "$directory" && pwd -P)" || return
    printf '%s/%s\n' "$directory" "$(basename "$path")"
}

scripts="$(cd "$(dirname "$0")" && pwd -P)"
if [[ "$mode" != --test ]]; then
    output="$(absolute_path "$2")"
    notices=""
    if [[ "$#" = 3 ]]; then notices="$(absolute_path "$3")"; fi
fi
cd "$scripts/../products/subspace/network-helper"
version="$(sed -nE 's/^go ([0-9]+\.[0-9]+\.[0-9]+)$/\1/p' go.mod)"
if [[ ! "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    echo 'the network helper go.mod must pin the full Go toolchain version' >&2
    exit 1
fi

# Prevent the Go subprocess from inheriting the main executable's OAuth input.
unset SUBSPACE_GITHUB_OAUTH_CLIENT_SECRET
export CGO_ENABLED=0 GOAMD64=v1 GOARM64=v8.0
export GOTOOLCHAIN=local GOWORK=off GOENV=off GOFLAGS='' GOEXPERIMENT=''
go_tool=(mise exec "go@$version" -- go)
if [[ "$("${go_tool[@]}" version)" != "go version go$version "* ]]; then
    echo "the network helper requires Go $version" >&2
    exit 1
fi

# tsnet only needs the private transport. Omit Tailscale's management web UI.
flags=(-mod=readonly -tags=ts_omit_webclient)
if [[ "$mode" = --test ]]; then
    exec "${go_tool[@]}" test "${flags[@]}" ./...
fi
"${go_tool[@]}" build "${flags[@]}" -trimpath -buildvcs=false -ldflags='-s -w' -o "$output" .
if [[ -n "$notices" ]]; then
    goroot="$("${go_tool[@]}" env GOROOT)"
    "${go_tool[@]}" list "${flags[@]}" -deps -json . |
        python3 "$scripts/stage-network-licenses.py" "$notices" "$goroot" "$version"
fi
