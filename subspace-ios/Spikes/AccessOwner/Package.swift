// swift-tools-version: 6.0
// Spike only: compiles the app's unchanged Issues model, service and view model files
// (symlinked) beside the proposed single owner, so both run under one interleaving harness.
import PackageDescription

let package = Package(
    name: "AccessOwnerSpike",
    platforms: [.macOS(.v15)],
    targets: [
        .target(name: "Issues", path: "Sources/Issues"),
        .testTarget(name: "AccessOwnerTests", dependencies: ["Issues"], path: "Tests/AccessOwnerTests"),
    ]
)
