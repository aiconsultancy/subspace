import ProjectDescription

let supportedDestinations: Destinations = [.iPhone, .iPad]
let minimumIOSVersion = "18.0"
let defaultBundleIdentifier = "com.example.subspace"
let bundleIdentifierSetting = "$(SUBSPACE_BUNDLE_IDENTIFIER)"

let project = Project(
    name: "Subspace",
    organizationName: "Example",
    options: .options(defaultKnownRegions: ["en"], developmentRegion: "en"),
    settings: .settings(
        base: [
            "IPHONEOS_DEPLOYMENT_TARGET": .string(minimumIOSVersion),
            "SUBSPACE_BUNDLE_IDENTIFIER": .string(defaultBundleIdentifier),
            "SWIFT_VERSION": "6.0",
        ]
    ),
    targets: [
        .target(
            name: "Subspace",
            destinations: supportedDestinations,
            product: .app,
            bundleId: defaultBundleIdentifier,
            deploymentTargets: .iOS(minimumIOSVersion),
            infoPlist: .extendingDefault(
                with: [
                    "CFBundleDisplayName": "Subspace",
                    "UILaunchScreen": [:],
                    "NSCameraUsageDescription": "Subspace uses the camera to scan pairing QR codes.",
                    "CFBundleURLTypes": [
                        [
                            "CFBundleURLName": "$(PRODUCT_BUNDLE_IDENTIFIER).pairing",
                            "CFBundleURLSchemes": ["subspace"],
                        ]
                    ],
                ]
            ),
            sources: ["Subspace/**", "Generated/Swift/**"],
            dependencies: [
                .xcframework(path: "Generated/SubspaceCore.xcframework"),
            ],
            settings: .settings(
                base: ["PRODUCT_BUNDLE_IDENTIFIER": .string(bundleIdentifierSetting)]
            )
        ),
        .target(
            name: "SubspaceTests",
            destinations: supportedDestinations,
            product: .unitTests,
            bundleId: "\(bundleIdentifierSetting).tests",
            deploymentTargets: .iOS(minimumIOSVersion),
            sources: ["SubspaceTests/**"],
            resources: [
                "../subspace-desktop/clients/subspace-api/tests/pairing_link_vectors.json",
            ],
            dependencies: [.target(name: "Subspace")]
        ),
        .target(
            name: "SubspaceUITests",
            destinations: supportedDestinations,
            product: .uiTests,
            bundleId: "\(bundleIdentifierSetting).uitests",
            deploymentTargets: .iOS(minimumIOSVersion),
            sources: ["SubspaceUITests/**"],
            dependencies: [.target(name: "Subspace")]
        ),
    ],
    schemes: [
        .scheme(
            name: "Subspace",
            shared: true,
            buildAction: .buildAction(targets: ["Subspace"]),
            testAction: .testPlans([
                "TestPlans/Unit.xctestplan",
                "TestPlans/Smoke.xctestplan",
                "TestPlans/Capture.xctestplan",
                "TestPlans/Acceptance.xctestplan",
            ])
        ),
    ]
)
