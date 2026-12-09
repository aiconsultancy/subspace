#!/usr/bin/env bash
set -euo pipefail

IOS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ROOT="$(cd "$IOS_DIR/.." && pwd)"
MANIFEST="$IOS_DIR/core/Cargo.toml"
OUTPUT="$IOS_DIR/Generated"
VERSION=0.29.4

if ! command -v cargo >/dev/null || ! command -v xcodebuild >/dev/null; then
  echo "Rust Cargo and Xcode are required; install the subspace-desktop mise toolchain first." >&2
  exit 1
fi

export IPHONEOS_DEPLOYMENT_TARGET=18.0
cargo build --manifest-path "$MANIFEST" --release --target aarch64-apple-ios
cargo build --manifest-path "$MANIFEST" --release --target aarch64-apple-ios-sim

mkdir -p "$OUTPUT/Swift"
(cd "$IOS_DIR/core" && cargo run --features cli --bin uniffi-bindgen -- generate --library \
  "$IOS_DIR/core/target/aarch64-apple-ios/release/libsubspace_mobile_core.a" \
  --language swift --out-dir "$OUTPUT/Swift")
mkdir -p "$OUTPUT/Headers"
cp "$OUTPUT/Swift/subspace_mobile_coreFFI.h" "$OUTPUT/Headers/"
cp "$OUTPUT/Swift/subspace_mobile_coreFFI.modulemap" "$OUTPUT/Headers/module.modulemap"
rm -rf "$OUTPUT/SubspaceCore.xcframework"
xcodebuild -create-xcframework \
  -library "$IOS_DIR/core/target/aarch64-apple-ios/release/libsubspace_mobile_core.a" \
  -headers "$OUTPUT/Headers" \
  -library "$IOS_DIR/core/target/aarch64-apple-ios-sim/release/libsubspace_mobile_core.a" \
  -headers "$OUTPUT/Headers" \
  -output "$OUTPUT/SubspaceCore.xcframework"

test -d "$OUTPUT/SubspaceCore.xcframework" || {
  echo "XCFramework creation failed; rerun subspace-ios/scripts/build-core.sh." >&2
  exit 1
}
