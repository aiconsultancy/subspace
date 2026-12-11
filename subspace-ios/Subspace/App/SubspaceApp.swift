import SwiftUI

@main
struct SubspaceApp: App {
    @Environment(\.scenePhase) private var scenePhase
    @State private var foregroundReturn = ForegroundReturnDetector()
    @State private var environment: AppEnvironment = {
        #if DEBUG
        let arguments = ProcessInfo.processInfo.arguments
        if arguments.contains("--uitesting-fixture") || arguments.contains("--uitesting-joined-node") {
            return FixtureEnvironment.make(
                joined: arguments.contains("--uitesting-joined-node"),
                settings: arguments.contains("--uitesting-settings")
            )
        }
        #endif
        return AppEnvironment.live()
    }()

    var body: some Scene {
        WindowGroup {
            RootView(
                channelsService: environment.channelsService,
                liveChannels: environment.liveChannels,
                pairingModel: environment.pairingModel,
                networkService: environment.networkService,
                initialSection: environment.initialSection,
                issuesService: environment.issuesService
            )
            .task {
                await environment.lifecycle.launch()
            }
            .onChange(of: environment.pairingModel.confirmedIdentity) { _, identity in
                environment.liveChannels?.update(identity: identity)
            }
            .onChange(of: scenePhase) { _, phase in
                environment.liveChannels?.scenePhaseChanged(phase)
                if foregroundReturn.record(phase) {
                    environment.lifecycle.foregroundReturned()
                }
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
    /// Channels over the Rust core for the confirmed identity; never in fixture mode.
    var liveChannels: LiveChannels?
    var issuesService: (any IssuesService)?
    var pairingModel: PairingModel
    var networkService: NetworkServiceProtocol = NetworkController()
    var initialSection: AppSection = .defaultSelection

    var lifecycle: IdentityLifecycle {
        IdentityLifecycle(pairingModel: pairingModel, liveChannels: liveChannels)
    }

    static func live() -> AppEnvironment {
        let pairingModel = PairingModel(
            service: CorePairingService(),
            store: KeychainPairingIdentityStore()
        )
        return AppEnvironment(
            liveChannels: LiveChannels(onDeviceRevokedSignal: {
                Task { await pairingModel.checkConfirmedIdentity() }
            }),
            pairingModel: pairingModel
        )
    }
}

#if DEBUG
enum FixtureEnvironment {
    // Feature services added to AppEnvironment must be replaced with in-memory
    // fakes here; fixture construction must never open a network or Keychain.
    @MainActor
    static func make(joined: Bool = false, settings: Bool = false) -> AppEnvironment {
        let arguments = ProcessInfo.processInfo.arguments
        var channels: FakeChannelsService?
        if arguments.contains("--channels-fixture") {
            channels = FakeChannelsService(snapshot: arguments.contains("-channels-scroll-testing")
                ? FakeChannelsService.scrollExample : FakeChannelsService.example)
            if arguments.contains("-channels-send-uncertain") { channels?.sendOutcome = .uncertain }
        }
        var issuesService: (any IssuesService)?
        if arguments.contains("--fixture-issues") {
            let service = FakeIssuesService.sample()
            if arguments.contains("--fixture-issues-offline") {
                service.setNextListFailure(.offline)
            }
            if arguments.contains("--fixture-issues-conflict") {
                let remote = service.simulateServerEdit(
                    issueId: "issue-sub-101",
                    title: "Title changed elsewhere"
                )
                service.simulateServerEdit(
                    issueId: "issue-sub-101",
                    title: "Verify embedded network route recovery"
                )
                service.setNextWriteError(.staleVersion(latest: remote))
            }
            issuesService = service
        }
        return AppEnvironment(
            isFixture: true,
            channelsService: channels,
            issuesService: issuesService,
            pairingModel: PairingFixture.model(environment: ProcessInfo.processInfo.environment),
            networkService: NetworkController(
                store: FixtureNetworkModeStore(),
                embeddedNode: FakeEmbeddedNode(initialJoined: joined),
                pathMonitor: FixtureNetworkPathMonitor()
            ),
            initialSection: settings ? .settings : .defaultSelection
        )
    }
}

private struct FixtureNetworkPathMonitor: NetworkPathMonitoring {
    func start(onChange: @escaping @Sendable () -> Void) {}
    func stop() {}
}

private final class FixtureNetworkModeStore: NetworkModeStoring, @unchecked Sendable {
    private let lock = NSLock()
    private var mode: NetworkMode = .automatic

    func loadMode() -> NetworkMode {
        lock.lock()
        defer { lock.unlock() }
        return mode
    }

    func saveMode(_ mode: NetworkMode) {
        lock.lock()
        defer { lock.unlock() }
        self.mode = mode
    }
}
#endif
