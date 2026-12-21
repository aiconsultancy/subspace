#!/bin/sh
# Read a payload list once and print its entries. Both bootstrap callers can run this without Python.
set -eu
export LC_ALL=C
die() { printf 'payload list: %s\n' "$1" >&2; exit 1; }
work=$(mktemp -d) || die 'Could not create list scratch space.'
trap 'rm -rf -- "$work"' EXIT
trap 'exit 1' HUP INT TERM

# Some awks ignore NUL bytes. Map them to SOH, which the grammar always rejects, even in comments.
tr '\000' '\001' < "$1" > "$work/raw" || die 'Could not read the list bytes.'
# GNU iconv's UTF-8 identity conversion accepts out-of-range code points; UTF-16 does not.
iconv -f UTF-8 -t UTF-16LE < "$work/raw" > /dev/null || die 'Invalid UTF-8 in the list.'
awk '
    NR == 1 && /^\357\273\277/ { exit 21 }
    { sub(/\r$/, ""); if (/[[:cntrl:]]|\302[\200-\237]/) exit 22 }
    length && !/^#/ { print }
' "$work/raw" || case $? in
    21) die 'Invalid byte-order mark in the list.' ;;
    22) die 'Invalid control character in the list.' ;;
    *) die 'Could not parse the list.' ;;
esac
