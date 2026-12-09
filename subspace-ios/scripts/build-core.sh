#!/usr/bin/env bash
set -euo pipefail

IOS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MANIFEST="$IOS_DIR/core/Cargo.toml"
OUTPUT="$IOS_DIR/Generated"

if ! command -v cargo >/dev/null; then
  echo "Rust Cargo is missing; run \`mise install\` in subspace-ios." >&2
  exit 1
fi
if ! command -v xcodebuild >/dev/null; then
  echo "Xcode command-line tools are required to create the XCFramework." >&2
  exit 1
fi

DEPLOYMENT_TARGET="$(sed -n 's/^let minimumIOSVersion = "\(.*\)"$/\1/p' "$IOS_DIR/Project.swift")"
if [[ -z "$DEPLOYMENT_TARGET" ]]; then
  echo "Could not read minimumIOSVersion from subspace-ios/Project.swift." >&2
  exit 1
fi
export IPHONEOS_DEPLOYMENT_TARGET="$DEPLOYMENT_TARGET"
cargo build --locked --manifest-path "$MANIFEST" --release --target aarch64-apple-ios
cargo build --locked --manifest-path "$MANIFEST" --release --target aarch64-apple-ios-sim

mkdir -p "$OUTPUT/Swift"
(cd "$IOS_DIR/core" && cargo run --locked --features cli --bin uniffi-bindgen -- generate \
  --library --no-format --metadata-no-deps \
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
