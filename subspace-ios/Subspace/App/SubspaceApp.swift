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
                session: environment.session,
                channelsService: environment.channelsService,
                networkService: environment.networkService,
                initialSection: environment.initialSection,
                fixtureIssues: environment.fixtureIssues?.issues
            )
            .task {
                await environment.session.launch()
            }
            .onChange(of: scenePhase) { _, phase in
                environment.session.scenePhaseChanged(phase, returnedToForeground: foregroundReturn.record(phase))
            }
            .onOpenURL { url in
                Task {
                    await environment.session.pairingModel.openLink(url.absoluteString, source: .external)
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
    /// A paired session over in-memory Issues data, shown without pairing; fixture mode only.
    var fixtureIssues: PairedSession?
    var session: AppSession
    var networkService: NetworkServiceProtocol = NetworkController()
    var initialSection: AppSection = .defaultSelection

    static func live() -> AppEnvironment {
        AppEnvironment(session: AppSession(
            pairingModel: PairingModel(service: CorePairingService(), store: KeychainPairingIdentityStore()),
            // Channels over the Rust core for the confirmed identity; never in fixture mode.
            channels: .live
        ))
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
        var issues: PairedSession?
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
            issues = PairedSession(
                id: UUID(), identity: fixtureIdentity, active: true, channels: nil, issues: service, reportRevoked: {}
            )
        }
        return AppEnvironment(
            isFixture: true,
            channelsService: channels,
            fixtureIssues: issues,
            session: AppSession(
                pairingModel: PairingFixture.model(environment: ProcessInfo.processInfo.environment),
                channels: nil
            ),
            networkService: NetworkController(
                store: FixtureNetworkModeStore(),
                embeddedNode: FakeEmbeddedNode(initialJoined: joined),
                pathMonitor: FixtureNetworkPathMonitor()
            ),
            initialSection: settings ? .settings : .defaultSelection
        )
    }
}

private let fixtureIdentity = ConfirmedPairingIdentity(
    api: "https://api.example.test",
    caFingerprint: nil,
    deviceKey: DeviceKeyMaterial(keyReference: "fixture-key", certificate: "fixture-certificate", storedInSecureEnclave: false),
    tokenProfile: DeviceTokenProfile(audience: "https://api.example.test"),
    member: PairedMember(userID: "member-1", displayName: "Corin Tarrowmere"),
    pairedAt: Date(timeIntervalSince1970: 0)
)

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
