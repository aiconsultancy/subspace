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
        var channels: FakeChannelsService?
        if arguments.contains("--channels-fixture") {
            channels = FakeChannelsService(snapshot: arguments.contains("-channels-scroll-testing")
                ? FakeChannelsService.scrollExample : FakeChannelsService.example)
            if arguments.contains("-channels-send-uncertain") { channels?.sendOutcome = .uncertain }
        }
        return AppEnvironment(
            isFixture: true,
            channelsService: channels,
            pairingModel: PairingFixture.model(environment: ProcessInfo.processInfo.environment)
        )
    }
}
#endif
