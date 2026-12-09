import SwiftUI

@main
struct SubspaceApp: App {
    private let environment: AppEnvironment = {
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains("--uitesting-fixture") {
            return FixtureEnvironment.make()
        }
        #endif
        return AppEnvironment()
    }()

    var body: some Scene {
        WindowGroup {
            RootView()
                #if DEBUG
                .overlay(alignment: .topLeading) {
                    if environment.isFixture {
                        Color.clear.frame(width: 1, height: 1)
                            .accessibilityElement()
                            .accessibilityLabel("Fixture mode")
                            .accessibilityIdentifier("subspace.fixture-mode")
                    }
                }
                #endif
        }
    }
}

// All app services belong in this composition root, never constructed by views.
struct AppEnvironment {
    var isFixture = false
}

#if DEBUG
enum FixtureEnvironment {
    // Feature services added to AppEnvironment must be replaced with in-memory
    // fakes here; fixture construction must never open a network or Keychain.
    static func make() -> AppEnvironment {
        AppEnvironment(isFixture: true)
    }
}
#endif
