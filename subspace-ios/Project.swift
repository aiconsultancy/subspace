import ProjectDescription

let project = Project(
    name: "Subspace",
    organizationName: "Example",
    options: .options(defaultKnownRegions: ["en"], developmentRegion: "en"),
    settings: .settings(base: ["IPHONEOS_DEPLOYMENT_TARGET": "18.0", "PRODUCT_BUNDLE_IDENTIFIER": "$(SUBSPACE_BUNDLE_IDENTIFIER)", "SUBSPACE_BUNDLE_IDENTIFIER": "com.example.subspace", "SWIFT_VERSION": "6.0"]),
    targets: [
        .target(name: "Subspace", destinations: [.iPhone, .iPad], product: .app, bundleId: "com.example.subspace", deploymentTargets: .iOS("18.0"), infoPlist: .extendingDefault(with: ["CFBundleDisplayName": "Subspace", "UILaunchScreen": [:]]), sources: ["Subspace/**"], settings: .settings(base: ["PRODUCT_BUNDLE_IDENTIFIER": "$(SUBSPACE_BUNDLE_IDENTIFIER)", "SUBSPACE_BUNDLE_IDENTIFIER": "com.example.subspace"])),
        .target(name: "SubspaceTests", destinations: [.iPhone, .iPad], product: .unitTests, bundleId: "com.example.subspace.tests", deploymentTargets: .iOS("18.0"), sources: ["SubspaceTests/**"], dependencies: [.target(name: "Subspace")]),
        .target(name: "SubspaceUITests", destinations: [.iPhone, .iPad], product: .uiTests, bundleId: "com.example.subspace.uitests", deploymentTargets: .iOS("18.0"), sources: ["SubspaceUITests/**"], dependencies: [.target(name: "Subspace")]),
    ],
    schemes: [
        .scheme(
            name: "Subspace",
            shared: true,
            buildAction: .buildAction(targets: ["Subspace"]),
            testAction: .testPlans([
                "TestPlans/Unit.xctestplan",
                "TestPlans/Smoke.xctestplan",
            ])
        ),
    ]
)
