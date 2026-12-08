#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
mise exec -- tuist generate --no-open
