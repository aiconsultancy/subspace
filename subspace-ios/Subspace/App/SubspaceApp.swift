import SwiftUI

@main
struct SubspaceApp: App {
    @State private var environment: AppEnvironment = {
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains("--uitesting-fixture") {
            return FixtureEnvironment.make()
        }
        #endif
        return AppEnvironment.live()
    }()

    var body: some Scene {
        WindowGroup {
            RootView(channelsService: environment.channelsService, pairingModel: environment.pairingModel)
                .task {
                    await environment.pairingModel.restoreOnLaunch()
                }
                .onOpenURL { url in
                    Task {
                        await environment.pairingModel.openLink(url.absoluteString, source: .external)
                    }
                }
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
@MainActor
struct AppEnvironment {
    var isFixture = false
    var channelsService: (any ChannelsService)?
    var pairingModel: PairingModel

    static func live() -> AppEnvironment {
        AppEnvironment(
            pairingModel: PairingModel(
                service: UnwiredPairingService(),
                store: KeychainPairingIdentityStore()
            )
        )
    }
}

#if DEBUG
enum FixtureEnvironment {
    // Feature services added to AppEnvironment must be replaced with in-memory
    // fakes here; fixture construction must never open a network or Keychain.
    @MainActor
    static func make() -> AppEnvironment {
        let arguments = ProcessInfo.processInfo.arguments
        return AppEnvironment(
            isFixture: true,
            channelsService: arguments.contains("--channels-fixture")
                ? FakeChannelsService(snapshot: arguments.contains("-channels-scroll-testing")
                    ? FakeChannelsService.scrollExample : FakeChannelsService.example)
                : nil,
            pairingModel: PairingModel(
                service: FakePairingService(),
                store: InMemoryPairingIdentityStore(),
                pasteboard: FixturePasteboardReader()
            )
        )
    }
}

private struct FixturePasteboardReader: PasteboardReading {
    @MainActor
    func readString() -> String? {
        let futureExpiry = UInt64(Date().timeIntervalSince1970) + 300
        let invite = "spair1.0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ-_"
        return "subspace://pair#v=1&api=https%3A%2F%2Fapi.example.com&invite=\(invite)&exp=\(futureExpiry)"
    }
}
#endif
