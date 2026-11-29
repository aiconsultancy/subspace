#!/usr/bin/env bash
# Render a coordinator's connection address without any enrolment credentials.
set -euo pipefail

usage() {
    printf '%s\n' 'Usage: ./install.sh headscale-qr [--png] https://headscale.example.com' \
        'Print a QR code in the terminal, or write PNG bytes to standard output with --png.'
}

format=ANSIUTF8
case ${1:-} in
    --help|-h) usage; exit 0 ;;
    --png) format=PNG; shift ;;
esac
[[ $# == 1 ]] || { usage >&2; exit 2; }
origin=${1%/}
host=${origin#https://}
if [[ $origin != "https://$host" || ${#host} -gt 253 ||
    ! $host =~ ^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$ ]]; then
    printf '%s\n' 'Use a coordinator HTTPS URL with a DNS name and no credentials, path or query.' >&2
    exit 2
fi
if ! command -v qrencode >/dev/null; then
    printf '%s\n' 'Install qrencode to render this coordinator URL locally.' >&2
    exit 1
fi
printf '%s' "$origin" | qrencode -t "$format" -o -
