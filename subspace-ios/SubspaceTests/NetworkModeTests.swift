import Foundation
import XCTest
@testable import Subspace

final class NetworkModeTests: XCTestCase {
    private var suiteName = ""
    private var defaults: UserDefaults!

    override func setUp() {
        super.setUp()
        suiteName = "com.example.subspace.tests.\(UUID().uuidString)"
        defaults = UserDefaults(suiteName: suiteName)
    }

    override func tearDown() {
        defaults.removePersistentDomain(forName: suiteName)
        defaults = nil
        super.tearDown()
    }

    func testNetworkModeDefaultsToAutomaticAndPersistsInUserDefaults() {
        let store = UserDefaultsNetworkModeStore(defaults: defaults, key: "mode")
        XCTAssertEqual(store.loadMode(), .automatic)

        store.saveMode(.existingNetwork)
        let reloaded = UserDefaultsNetworkModeStore(defaults: defaults, key: "mode")
        XCTAssertEqual(reloaded.loadMode(), .existingNetwork)
    }

    func testSocksEndpointRedactsCredentialsInDescriptions() {
        let endpoint = Socks5Endpoint(
            host: "127.0.0.1",
            port: 1080,
            username: "secret-socks-user",
            password: "super-secret-socks-password"
        )
        let described = String(describing: endpoint)
        let debugDescribed = String(reflecting: endpoint)
        XCTAssertFalse(described.contains("secret-socks-user"))
        XCTAssertFalse(described.contains("super-secret-socks-password"))
        XCTAssertFalse(debugDescribed.contains("secret-socks-user"))
        XCTAssertFalse(debugDescribed.contains("super-secret-socks-password"))
        var dumped = ""
        dump(endpoint, to: &dumped)
        XCTAssertFalse(dumped.contains("secret-socks-user"))
        XCTAssertFalse(dumped.contains("super-secret-socks-password"))
    }

    func testAutomaticSwitchesToEmbeddedOnlyOnDnsConnectOrTimeout() async throws {
        let api = RouteTarget.api(URL(string: "https://api.example.com")!)
        let irc = RouteTarget.irc(id: "fleet", host: "irc.example.com", port: 6697, tls: true)
        let node = FakeEmbeddedNode(initialJoined: true)
        let rawEndpoint = await node.socksEndpoint
        let endpoint = try XCTUnwrap(rawEndpoint)

        for reason in [UnreachableReason.dns, .connect, .timeout] {
            let prober = StubProber(outcomes: [
                api: .unreachable(reason),
                irc: .unreachable(reason),
            ])
            let selector = RouteSelector(embeddedNode: node, prober: prober)
            let routes = await selector.selectRoutes(mode: .automatic, targets: [api, irc])
            XCTAssertEqual(routes[api], .embedded(endpoint))
            XCTAssertEqual(routes[irc], .embedded(endpoint))
        }
    }

    func testAutomaticTimeoutTriggersAtThreeSecondsWithInjectedClock() async throws {
        let api = RouteTarget.api(URL(string: "https://api.example.com")!)
        let node = FakeEmbeddedNode(initialJoined: true)
        let rawEndpoint = await node.socksEndpoint
        let endpoint = try XCTUnwrap(rawEndpoint)
        let prober = HangingProber()
        let clock = RecordingTimeoutClock()
        let selector = RouteSelector(
            embeddedNode: node,
            prober: prober,
            probeTimeout: .seconds(3),
            sleepForTimeout: { duration in
                await clock.sleep(duration)
            }
        )

        let routes = await selector.selectRoutes(mode: .automatic, targets: [api])
        let recorded = await clock.recordedDurations
        XCTAssertEqual(recorded, [.seconds(3)])
        XCTAssertEqual(routes[api], .embedded(endpoint))
    }

    func testAutomaticNeverSwitchesOnAuthOrCertificateFailure() async {
        let api = RouteTarget.api(URL(string: "https://api.example.com")!)
        let irc = RouteTarget.irc(id: "fleet", host: "irc.example.com", port: 6697, tls: true)
        let node = FakeEmbeddedNode(initialJoined: true)

        for failure in [ProbeOutcome.authFailure, .certificateError, .otherFailure("bad status")] {
            let prober = StubProber(outcomes: [api: failure, irc: failure])
            let selector = RouteSelector(embeddedNode: node, prober: prober)
            let routes = await selector.selectRoutes(mode: .automatic, targets: [api, irc])
            XCTAssertEqual(routes[api], .existingNetwork)
            XCTAssertEqual(routes[irc], .existingNetwork)
        }
    }

    func testAutomaticRechecksOnForegroundAndNetworkChangeWithoutMovingWorkingIrc() async throws {
        let api = RouteTarget.api(URL(string: "https://api.example.com")!)
        let ircWorking = RouteTarget.irc(id: "working", host: "irc1.example.com", port: 6697, tls: true)
        let ircDropped = RouteTarget.irc(id: "dropped", host: "irc2.example.com", port: 6697, tls: true)
        let node = FakeEmbeddedNode(initialJoined: true)
        let rawEndpoint = await node.socksEndpoint
        let endpoint = try XCTUnwrap(rawEndpoint)

        let prober = MutableProber(outcomes: [
            api: .reachable,
            ircWorking: .reachable,
            ircDropped: .reachable,
        ])
        let selector = RouteSelector(embeddedNode: node, prober: prober)

        let initial = await selector.selectRoutes(
            mode: .automatic,
            targets: [api, ircWorking, ircDropped]
        )
        XCTAssertEqual(initial[api], .existingNetwork)
        XCTAssertEqual(initial[ircWorking], .existingNetwork)
        XCTAssertEqual(initial[ircDropped], .existingNetwork)

        // Now all servers become unreachable on ordinary networking, but "working" stays connected.
        await prober.setOutcome(.unreachable(.connect), for: api)
        await prober.setOutcome(.unreachable(.connect), for: ircWorking)
        await prober.setOutcome(.unreachable(.connect), for: ircDropped)

        let afterForeground = await selector.handleForeground(
            mode: .automatic,
            targets: [api, ircWorking, ircDropped],
            workingIrcIds: ["working"]
        )
        XCTAssertEqual(afterForeground[api], .embedded(endpoint))
        XCTAssertEqual(afterForeground[ircWorking], .existingNetwork)
        XCTAssertEqual(afterForeground[ircDropped], .embedded(endpoint))

        // On network change, ordinary networking recovers, but "dropped" (now working on embedded) stays put.
        await prober.setOutcome(.reachable, for: api)
        await prober.setOutcome(.reachable, for: ircWorking)
        await prober.setOutcome(.reachable, for: ircDropped)
        let afterPathChange = await selector.handleNetworkPathChanged(
            mode: .automatic,
            targets: [api, ircWorking, ircDropped],
            workingIrcIds: ["dropped"]
        )
        XCTAssertEqual(afterPathChange[api], .existingNetwork)
        XCTAssertEqual(afterPathChange[ircWorking], .existingNetwork)
        XCTAssertEqual(afterPathChange[ircDropped], .embedded(endpoint))
    }

    func testAutomaticProbeIgnoringCancellationReturnsWithinLimit() async throws {
        let irc = RouteTarget.irc(id: "fleet", host: "irc.example.com", port: 6697, tls: true)
        let api = RouteTarget.api(URL(string: "https://api.example.com")!)
        let node = FakeEmbeddedNode(initialJoined: true)
        let rawEndpoint = await node.socksEndpoint
        let endpoint = try XCTUnwrap(rawEndpoint)

        let prober = NeverReturningForTargetProber(hangingTarget: irc, fallbackOutcome: .reachable)
        let selector = RouteSelector(
            embeddedNode: node,
            prober: prober,
            probeTimeout: .milliseconds(50)
        )

        let clock = ContinuousClock()
        let start = clock.now
        let routes = await selector.selectRoutes(mode: .automatic, targets: [irc, api])
        let elapsed = start.duration(to: clock.now)

        await prober.release()
        XCTAssertLessThan(elapsed, .seconds(1))
        XCTAssertEqual(routes[irc], .embedded(endpoint))
        XCTAssertEqual(routes[api], .existingNetwork)
    }


    func testAutomaticProbesTargetsConcurrently() async {
        let selector = RouteSelector(
            embeddedNode: FakeEmbeddedNode(),
            prober: DelayedProber(),
            probeTimeout: .seconds(2)
        )
        let targets: [RouteTarget] = [
            .api(URL(string: "https://api.example.com")!),
            .irc(id: "fleet", host: "irc.example.com", port: 6697, tls: true),
        ]
        let start = ContinuousClock.now
        _ = await selector.selectRoutes(mode: .automatic, targets: targets)
        XCTAssertLessThan(start.duration(to: .now), .milliseconds(350))
    }

    func testSystemNetworkProberIrcProbeEnforcesDeadlineAndCancellation() async {
        let prober = SystemNetworkProber(probeTimeout: .milliseconds(100))
        let irc = RouteTarget.irc(id: "fleet", host: "192.0.2.1", port: 6697, tls: true)

        let clock = ContinuousClock()
        let start = clock.now
        let outcome = await prober.probe(irc)
        let elapsed = start.duration(to: clock.now)

        XCTAssertLessThan(elapsed, .seconds(1))
        XCTAssertEqual(outcome, .unreachable(.timeout))

        let cancelStart = clock.now
        let task = Task {
            await SystemNetworkProber(probeTimeout: .seconds(10)).probe(irc)
        }
        try? await Task.sleep(for: .milliseconds(20))
        task.cancel()
        let cancelledOutcome = await task.value
        let cancelElapsed = cancelStart.duration(to: clock.now)

        XCTAssertLessThan(cancelElapsed, .seconds(1))
        XCTAssertTrue(cancelledOutcome == .unreachable(.timeout) || cancelledOutcome == .unreachable(.connect))
    }


    @MainActor
    func testStaleRecheckDoesNotOverrideSwitchToExistingNetwork() async throws {
        let store = UserDefaultsNetworkModeStore(defaults: defaults, key: "mode")
        let node = FakeEmbeddedNode(initialJoined: true)
        let pathMonitor = FakeNetworkPathMonitor()
        let api = RouteTarget.api(URL(string: "https://api.example.com")!)
        let prober = SuspendingProber()

        let controller = NetworkController(
            store: store,
            embeddedNode: node,
            prober: prober,
            pathMonitor: pathMonitor,
            targetsProvider: { [api] }
        )

        let recheckTask = Task {
            await controller.refresh()
        }
        await prober.waitUntilSuspended()

        await controller.selectMode(.existingNetwork)
        XCTAssertEqual(controller.requestedMode, .existingNetwork)
        XCTAssertEqual(controller.effectiveMode, .existingNetwork)
        XCTAssertEqual(controller.route(for: api), .existingNetwork)

        await prober.resume(with: .unreachable(.connect))
        await recheckTask.value

        XCTAssertEqual(controller.requestedMode, .existingNetwork)
        XCTAssertEqual(controller.effectiveMode, .existingNetwork)
        XCTAssertEqual(controller.route(for: api), .existingNetwork)

        controller.stopMonitoring()
    }

    @MainActor
    func testStaleRecheckDoesNotOverrideLeaveTailnet() async throws {
        let store = UserDefaultsNetworkModeStore(defaults: defaults, key: "mode")
        let node = FakeEmbeddedNode(initialJoined: true)
        let pathMonitor = FakeNetworkPathMonitor()
        let api = RouteTarget.api(URL(string: "https://api.example.com")!)
        let prober = SuspendingProber()

        let controller = NetworkController(
            store: store,
            embeddedNode: node,
            prober: prober,
            pathMonitor: pathMonitor,
            targetsProvider: { [api] }
        )

        let recheckTask = Task {
            await controller.refresh()
        }
        await prober.waitUntilSuspended()

        await controller.leaveTailnet()
        XCTAssertFalse(controller.isNodeJoined)
        XCTAssertEqual(controller.effectiveMode, .automaticExisting)
        XCTAssertEqual(controller.route(for: api), .existingNetwork)

        await prober.resume(with: .unreachable(.connect))
        await recheckTask.value

        XCTAssertFalse(controller.isNodeJoined)
        XCTAssertEqual(controller.effectiveMode, .automaticExisting)
        XCTAssertEqual(controller.route(for: api), .existingNetwork)

        controller.stopMonitoring()
    }

    func testEmbeddedModeWithoutEndpointReturnsUnavailableNeverDirect() async {
        let api = RouteTarget.api(URL(string: "https://api.example.com")!)
        let irc = RouteTarget.irc(id: "fleet", host: "irc.example.com", port: 6697, tls: true)
        let node = FakeEmbeddedNode(initialJoined: false)
        let prober = StubProber(outcomes: [api: .reachable, irc: .reachable])
        let selector = RouteSelector(embeddedNode: node, prober: prober)

        let routes = await selector.selectRoutes(mode: .embedded, targets: [api, irc])
        XCTAssertEqual(routes[api], .unavailable)
        XCTAssertEqual(routes[irc], .unavailable)

    }

    @MainActor
    func testTransientUnjoinedKeepsEmbeddedPreference() async {
        let store = UserDefaultsNetworkModeStore(defaults: defaults, key: "mode")
        store.saveMode(.embedded)
        let target = RouteTarget.api(URL(string: "https://api.example.com")!)
        let controller = NetworkController(store: store, embeddedNode: FakeEmbeddedNode(), prober: StubProber(outcomes: [:]), pathMonitor: FakeNetworkPathMonitor(), targetsProvider: { [target] })
        await controller.refresh()
        XCTAssertEqual(controller.requestedMode, .embedded)
        XCTAssertEqual(controller.route(for: target), .unavailable)
        XCTAssertEqual(controller.route(for: .api(URL(string: "https://other.example.com")!)), .unavailable)
        controller.stopMonitoring()
    }

    @MainActor
    func testControllerDisablesEmbeddedUntilJoinedAndResetsOnLeave() async throws {
        let store = UserDefaultsNetworkModeStore(defaults: defaults, key: "mode")
        let node = FakeEmbeddedNode(initialJoined: false)
        let pathMonitor = FakeNetworkPathMonitor()
        let api = RouteTarget.api(URL(string: "https://api.example.com")!)
        let prober = StubProber(outcomes: [api: .reachable])

        let controller = NetworkController(
            store: store,
            embeddedNode: node,
            prober: prober,
            pathMonitor: pathMonitor,
            targetsProvider: { [api] }
        )

        await controller.refresh()
        XCTAssertFalse(controller.isNodeJoined)
        XCTAssertEqual(controller.requestedMode, .automatic)

        // Cannot select embedded while not joined.
        await controller.selectMode(.embedded)
        XCTAssertEqual(controller.requestedMode, .automatic)
        XCTAssertNotNil(controller.lastError)

        // Join the fake node, then select embedded.
        try await node.join(controlURL: URL(string: "https://headscale.example.com")!, preAuthKey: "k-1")
        await controller.selectMode(.embedded)
        XCTAssertEqual(controller.requestedMode, .embedded)
        XCTAssertEqual(controller.effectiveMode, .embedded)
        XCTAssertNil(controller.lastError)
        XCTAssertTrue(controller.route(for: api).isEmbedded)

        // Leaving resets embedded back to automatic.
        await controller.leaveTailnet()
        XCTAssertFalse(controller.isNodeJoined)
        XCTAssertEqual(controller.requestedMode, .automatic)
        XCTAssertEqual(controller.effectiveMode, .automaticExisting)
        XCTAssertEqual(controller.route(for: api), .existingNetwork)

        controller.stopMonitoring()
    }
}

private struct StubProber: NetworkProbing {
    let outcomes: [RouteTarget: ProbeOutcome]

    func probe(_ target: RouteTarget) async -> ProbeOutcome {
        outcomes[target] ?? .reachable
    }
}

private actor MutableProber: NetworkProbing {
    private var outcomes: [RouteTarget: ProbeOutcome]

    init(outcomes: [RouteTarget: ProbeOutcome]) {
        self.outcomes = outcomes
    }

    func setOutcome(_ outcome: ProbeOutcome, for target: RouteTarget) {
        outcomes[target] = outcome
    }

    func probe(_ target: RouteTarget) async -> ProbeOutcome {
        outcomes[target] ?? .reachable
    }
}

private struct HangingProber: NetworkProbing {
    func probe(_ target: RouteTarget) async -> ProbeOutcome {
        try? await Task.sleep(for: .seconds(30))
        return .reachable
    }
}

private actor RecordingTimeoutClock {
    private(set) var recordedDurations: [Duration] = []

    func sleep(_ duration: Duration) async {
        recordedDurations.append(duration)
    }
}

private final class FakeNetworkPathMonitor: NetworkPathMonitoring, @unchecked Sendable {
    private var onChange: (@Sendable () -> Void)?

    func start(onChange: @escaping @Sendable () -> Void) {
        self.onChange = onChange
    }

    func stop() {
        onChange = nil
    }
}

private actor NeverReturningForTargetProber: NetworkProbing {
    let hangingTarget: RouteTarget
    let fallbackOutcome: ProbeOutcome
    private var continuation: CheckedContinuation<ProbeOutcome, Never>?
    private var released = false

    init(hangingTarget: RouteTarget, fallbackOutcome: ProbeOutcome) {
        self.hangingTarget = hangingTarget
        self.fallbackOutcome = fallbackOutcome
    }

    func release() {
        released = true
        let pending = continuation
        continuation = nil
        pending?.resume(returning: fallbackOutcome)
    }

    func probe(_ target: RouteTarget) async -> ProbeOutcome {
        if target == hangingTarget {
            if released { return fallbackOutcome }
            return await withCheckedContinuation { continuation in
                self.continuation = continuation
            }
        }
        return fallbackOutcome
    }
}


private struct DelayedProber: NetworkProbing {
    func probe(_ target: RouteTarget) async -> ProbeOutcome {
        try? await Task.sleep(for: .milliseconds(200))
        return .reachable
    }
}

private actor SuspendingProber: NetworkProbing {
    private var continuation: CheckedContinuation<ProbeOutcome, Never>?
    private var waitContinuation: CheckedContinuation<Void, Never>?
    private var hasSuspended = false

    func waitUntilSuspended() async {
        if continuation != nil {
            return
        }
        await withCheckedContinuation { cont in
            waitContinuation = cont
        }
    }

    func resume(with outcome: ProbeOutcome) {
        let cont = continuation
        continuation = nil
        cont?.resume(returning: outcome)
    }

    func probe(_ target: RouteTarget) async -> ProbeOutcome {
        if hasSuspended { return .reachable }
        hasSuspended = true
        return await withCheckedContinuation { cont in
            continuation = cont
            let waiter = waitContinuation
            waitContinuation = nil
            waiter?.resume()
        }
    }
}
