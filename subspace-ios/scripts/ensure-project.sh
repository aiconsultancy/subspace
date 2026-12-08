#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
stamp="Derived/.project-inputs.sha256"
inputs_file=$(mktemp)
trap 'rm -f "$inputs_file"' EXIT HUP INT TERM
{
  printf '%s\n' Project.swift Tuist.swift
  if [ -d Tuist ]; then
    find Tuist -type f -print
  fi
} | LC_ALL=C sort > "$inputs_file"
digest_file=$(mktemp)
trap 'rm -f "$inputs_file" "$digest_file"' EXIT HUP INT TERM
while IFS= read -r input; do
  if [ -f "$input" ]; then
    shasum -a 256 "$input"
  else
    printf 'missing %s\n' "$input"
  fi
done < "$inputs_file" > "$digest_file"
digest=$(shasum -a 256 "$digest_file" | cut -d ' ' -f 1)

if [ ! -d Subspace.xcodeproj ] || [ ! -d Derived ] || [ ! -f "$stamp" ] || [ "$(cat "$stamp")" != "$digest" ]; then
  mise exec -- tuist generate --no-open
  mkdir -p Derived
  printf '%s\n' "$digest" > "$stamp"
fi
