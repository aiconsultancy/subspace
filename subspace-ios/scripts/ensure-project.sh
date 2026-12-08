#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
if [ ! -d Subspace.xcodeproj ]; then
  mise exec -- tuist generate --no-open
fi
