import Foundation
import Network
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
        let rawEndpoint = await node.snapshot().endpoint
        let endpoint = try XCTUnwrap(rawEndpoint)

        for reason in [UnreachableReason.dns, .connect, .timeout] {
            let prober = StubProber(outcomes: [
                api: .unreachable(reason),
                irc: .unreachable(reason),
            ])
            let selector = RouteSelector(embeddedNode: node, prober: prober)
            let routes = try await selector.selectRoutes(mode: .automatic, targets: [api, irc]).routes
            XCTAssertEqual(routes[api], .embedded(endpoint))
            XCTAssertEqual(routes[irc], .embedded(endpoint))
        }
    }

    func testAutomaticTimeoutTriggersAtThreeSecondsWithInjectedClock() async throws {
        let api = RouteTarget.api(URL(string: "https://api.example.com")!)
        let node = FakeEmbeddedNode(initialJoined: true)
        let rawEndpoint = await node.snapshot().endpoint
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

        let routes = try await selector.selectRoutes(mode: .automatic, targets: [api]).routes
        let recorded = await clock.recordedDurations
        XCTAssertEqual(recorded, [.seconds(3)])
        XCTAssertEqual(routes[api], .embedded(endpoint))
    }

    func testAutomaticNeverSwitchesOnAuthOrCertificateFailure() async throws {
        let api = RouteTarget.api(URL(string: "https://api.example.com")!)
        let irc = RouteTarget.irc(id: "fleet", host: "irc.example.com", port: 6697, tls: true)
        let node = FakeEmbeddedNode(initialJoined: true)

        for failure in [ProbeOutcome.authFailure, .certificateError, .otherFailure("bad status")] {
            let prober = StubProber(outcomes: [api: failure, irc: failure])
            let selector = RouteSelector(embeddedNode: node, prober: prober)
            let routes = try await selector.selectRoutes(mode: .automatic, targets: [api, irc]).routes
            XCTAssertEqual(routes[api], .existingNetwork)
            XCTAssertEqual(routes[irc], .existingNetwork)
        }
    }

    func testAutomaticRechecksOnForegroundAndNetworkChangeWithoutMovingWorkingIrc() async throws {
        let api = RouteTarget.api(URL(string: "https://api.example.com")!)
        let ircWorking = RouteTarget.irc(id: "working", host: "irc1.example.com", port: 6697, tls: true)
        let ircDropped = RouteTarget.irc(id: "dropped", host: "irc2.example.com", port: 6697, tls: true)
        let node = FakeEmbeddedNode(initialJoined: true)
        let rawEndpoint = await node.snapshot().endpoint
        let endpoint = try XCTUnwrap(rawEndpoint)

        let prober = MutableProber(outcomes: [
            api: .reachable,
            ircWorking: .reachable,
            ircDropped: .reachable,
        ])
        let selector = RouteSelector(embeddedNode: node, prober: prober)

        let initial = try await selector.selectRoutes(
            mode: .automatic,
            targets: [api, ircWorking, ircDropped]
        ).routes
        XCTAssertEqual(initial[api], .existingNetwork)
        XCTAssertEqual(initial[ircWorking], .existingNetwork)
        XCTAssertEqual(initial[ircDropped], .existingNetwork)

        // Now all servers become unreachable on ordinary networking, but "working" stays connected.
        await prober.setOutcome(.unreachable(.connect), for: api)
        await prober.setOutcome(.unreachable(.connect), for: ircWorking)
        await prober.setOutcome(.unreachable(.connect), for: ircDropped)

        let afterForeground = try await selector.selectRoutes(
            mode: .automatic,
            targets: [api, ircWorking, ircDropped],
            workingRoutes: [ircWorking: try XCTUnwrap(initial[ircWorking])]
        ).routes
        XCTAssertEqual(afterForeground[api], .embedded(endpoint))
        XCTAssertEqual(afterForeground[ircWorking], .existingNetwork)
        XCTAssertEqual(afterForeground[ircDropped], .embedded(endpoint))

        // On network change, ordinary networking recovers, but "dropped" (now working on embedded) stays put.
        await prober.setOutcome(.reachable, for: api)
        await prober.setOutcome(.reachable, for: ircWorking)
        await prober.setOutcome(.reachable, for: ircDropped)
        let afterPathChange = try await selector.selectRoutes(
            mode: .automatic,
            targets: [api, ircWorking, ircDropped],
            workingRoutes: [ircDropped: try XCTUnwrap(afterForeground[ircDropped])]
        ).routes
        XCTAssertEqual(afterPathChange[api], .existingNetwork)
        XCTAssertEqual(afterPathChange[ircWorking], .existingNetwork)
        XCTAssertEqual(afterPathChange[ircDropped], .embedded(endpoint))
    }

    func testWorkingIrcRouteIsRecheckedWhenProxyEndpointChanges() async throws {
        let irc = RouteTarget.irc(id: "fleet", host: "irc.example.com", port: 6697, tls: true)
        let first = Socks5Endpoint(host: "127.0.0.1", port: 1080, username: "u", password: "p")
        let second = Socks5Endpoint(host: "127.0.0.1", port: 1081, username: "u", password: "p")
        let prober = MutableProber(outcomes: [irc: .unreachable(.connect)])
        let selector = RouteSelector(embeddedNode: FakeEmbeddedNode(), prober: prober)
        let firstSnapshot = EmbeddedNodeSnapshot(state: .joined, membership: .joined, endpoint: first)
        let secondSnapshot = EmbeddedNodeSnapshot(state: .joined, membership: .joined, endpoint: second)
        let initial = try await selector.selectRoutes(mode: .automatic, targets: [irc], snapshot: firstSnapshot).routes
        XCTAssertEqual(initial[irc], .embedded(first))
        let changed = try await selector.selectRoutes(
            mode: .automatic,
            targets: [irc],
            workingRoutes: [irc: try XCTUnwrap(initial[irc])],
            snapshot: secondSnapshot
        ).routes
        XCTAssertEqual(changed[irc], .embedded(second))
    }

    func testSelectorPinsOnlyTheRouteTheCallerReports() async throws {
        let irc = RouteTarget.irc(id: "fleet", host: "irc.example.com", port: 6697, tls: true)
        let node = FakeEmbeddedNode(initialJoined: true)
        let rawEndpoint = await node.snapshot().endpoint
        let endpoint = try XCTUnwrap(rawEndpoint)
        let selector = RouteSelector(embeddedNode: node, prober: StubProber(outcomes: [irc: .unreachable(.connect)]))

        let pinned = try await selector.selectRoutes(
            mode: .automatic,
            targets: [irc],
            workingRoutes: [irc: .existingNetwork]
        ).routes
        XCTAssertEqual(pinned[irc], .existingNetwork)

        // A selection the caller never published does not pin the next one.
        let unpinned = try await selector.selectRoutes(mode: .automatic, targets: [irc]).routes
        XCTAssertEqual(unpinned[irc], .embedded(endpoint))
        let again = try await selector.selectRoutes(mode: .automatic, targets: [irc]).routes
        XCTAssertEqual(again[irc], .embedded(endpoint))
    }

    @MainActor
    func testTransientUnjoinedKeepsEmbeddedPreference() async {
        let store = UserDefaultsNetworkModeStore(defaults: defaults, key: "mode")
        store.saveMode(.embedded)
        let target = RouteTarget.api(URL(string: "https://api.example.com")!)
        let controller = NetworkController(store: store, embeddedNode: FakeEmbeddedNode(), prober: StubProber(outcomes: [:]), pathMonitor: FakeNetworkPathMonitor(), targetsProvider: { [target] })
        await controller.refresh()
        XCTAssertEqual(controller.requestedMode, .embedded)
        XCTAssertEqual(controller.routes[target], .unavailable)
        XCTAssertEqual(controller.routes[.api(URL(string: "https://other.example.com")!)], .unavailable)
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
        XCTAssertTrue(controller.routes[api].isEmbedded)

        // Leaving resets embedded back to automatic.
        await controller.leaveTailnet()
        XCTAssertFalse(controller.isNodeJoined)
        XCTAssertEqual(controller.requestedMode, .automatic)
        XCTAssertEqual(controller.effectiveMode, .automaticExisting)
        XCTAssertEqual(controller.routes[api], .existingNetwork)

        controller.stopMonitoring()
    }

    func testAutomaticProbeIgnoringCancellationReturnsWithinLimit() async throws {
        let irc = RouteTarget.irc(id: "fleet", host: "irc.example.com", port: 6697, tls: true)
        let api = RouteTarget.api(URL(string: "https://api.example.com")!)
        let node = FakeEmbeddedNode(initialJoined: true)
        let rawEndpoint = await node.snapshot().endpoint
        let endpoint = try XCTUnwrap(rawEndpoint)

        let prober = NeverReturningForTargetProber(hangingTarget: irc, fallbackOutcome: .reachable)
        let selector = RouteSelector(
            embeddedNode: node,
            prober: prober,
            probeTimeout: .milliseconds(50)
        )

        let clock = ContinuousClock()
        let start = clock.now
        let routes = try await selector.selectRoutes(mode: .automatic, targets: [irc, api]).routes
        let elapsed = start.duration(to: clock.now)

        await prober.release()
        XCTAssertLessThan(elapsed, .seconds(1))
        XCTAssertEqual(routes[irc], .embedded(endpoint))
        XCTAssertEqual(routes[api], .existingNetwork)
    }

    func testAutomaticProbesTargetsConcurrently() async throws {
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
        _ = try await selector.selectRoutes(mode: .automatic, targets: targets)
        XCTAssertLessThan(start.duration(to: .now), .milliseconds(350))
    }

    func testIrcProbeEnforcesItsDeadlineAndHonoursCancellation() async {
        let irc = RouteTarget.irc(id: "fleet", host: "irc.example.com", port: 6697, tls: true)
        let silent = SystemNetworkProber(probeTimeout: .milliseconds(100), makeConnection: { _, _, _ in
            .scripted(nil)
        })
        let clock = ContinuousClock()
        let start = clock.now
        let outcome = await silent.probe(irc)
        XCTAssertLessThan(start.duration(to: clock.now), .seconds(1))
        XCTAssertEqual(outcome, .unreachable(.timeout))

        let waiting = SystemNetworkProber(probeTimeout: .seconds(10), makeConnection: { _, _, _ in
            .scripted(nil)
        })
        let task = Task { await waiting.probe(irc) }
        try? await Task.sleep(for: .milliseconds(20))
        let cancelStart = clock.now
        task.cancel()
        let cancelled = await task.value
        XCTAssertLessThan(cancelStart.duration(to: clock.now), .seconds(1))
        XCTAssertEqual(cancelled, .cancelled)
    }

    func testApiProbeUsesItsTimeoutAndAStatelessSessionThatDoesNotFollowRedirects() async {
        let url = URL(string: "https://api.example.com/healthz")!
        let prober = SystemNetworkProber(probeTimeout: .milliseconds(1500))
        let request = prober.makeRequest(for: url)
        XCTAssertEqual(request.httpMethod, "HEAD")
        XCTAssertEqual(request.timeoutInterval, 1.5, accuracy: 0.001)

        let session = SystemNetworkProber.probeSession
        XCTAssertNil(session.configuration.httpCookieStorage)
        XCTAssertNil(session.configuration.urlCache)
        XCTAssertNil(session.configuration.urlCredentialStorage)
        let delegate = session.delegate as? NoRedirectSessionDelegate
        XCTAssertNotNil(delegate)

        let redirect = HTTPURLResponse(
            url: url,
            statusCode: 302,
            httpVersion: nil,
            headerFields: ["Location": "https://elsewhere.example.com"]
        )!
        let next = await delegate?.urlSession(
            session,
            task: session.dataTask(with: url),
            willPerformHTTPRedirection: redirect,
            newRequest: URLRequest(url: URL(string: "https://elsewhere.example.com")!)
        )
        XCTAssertNil(next)
    }

    func testIrcProbeClassifiesConnectionStates() async {
        let irc = RouteTarget.irc(id: "fleet", host: "irc.example.com", port: 6697, tls: true)
        let cases: [(NWConnection.State, ProbeOutcome)] = [
            (.ready, .reachable),
            (.waiting(.dns(-1)), .unreachable(.dns)),
            (.failed(.posix(.ECONNREFUSED)), .unreachable(.connect)),
        ]
        for (state, expected) in cases {
            let prober = SystemNetworkProber(probeTimeout: .seconds(10), makeConnection: { _, _, _ in
                .scripted(state)
            })
            let outcome = await prober.probe(irc)
            XCTAssertEqual(outcome, expected, "\(state)")
        }
    }

    func testCancelledRouteSelectionChoosesAndStartsNothing() async throws {
        let irc = RouteTarget.irc(id: "fleet", host: "irc.example.com", port: 6697, tls: true)
        let node = CountingEmbeddedNode()
        let prober = SuspendingProber(afterSuspension: .unreachable(.connect))
        let selector = RouteSelector(embeddedNode: node, prober: prober)
        let selection = Task { try await selector.selectRoutes(mode: .automatic, targets: [irc]) }
        await prober.waitUntilSuspended()
        selection.cancel()
        do {
            let routes = try await selection.value.routes
            XCTFail("A cancelled selection chose \(routes)")
        } catch is CancellationError {}
        let startsAfterCancel = await node.startCount
        XCTAssertEqual(startsAfterCancel, 0)

        // The next selection probes again; nothing from the cancelled one carries over.
        let next = try await selector.selectRoutes(mode: .automatic, targets: [irc]).routes
        XCTAssertEqual(next[irc], .embedded(CountingEmbeddedNode.endpoint))
        await prober.resume(with: .reachable)
    }

    @MainActor
    func testExistingNetworkPublishesDirectRoutesBeforeRefreshFinishes() async {
        let store = UserDefaultsNetworkModeStore(defaults: defaults, key: "mode")
        store.saveMode(.embedded)
        let api = RouteTarget.api(URL(string: "https://api.example.com")!)
        let node = GatedSnapshotNode()
        let controller = NetworkController(
            store: store,
            embeddedNode: node,
            prober: StubProber(outcomes: [:]),
            pathMonitor: FakeNetworkPathMonitor(),
            targetsProvider: { [api] }
        )
        await controller.refresh()
        XCTAssertTrue(controller.routes[api].isEmbedded)

        await node.holdNextSnapshot()
        let select = Task { await controller.selectMode(.existingNetwork) }
        await node.waitUntilHeld()
        XCTAssertEqual(controller.requestedMode, .existingNetwork)
        XCTAssertEqual(controller.routes[api], .existingNetwork)
        XCTAssertEqual(controller.effectiveMode, .existingNetwork)

        await node.releaseSnapshot()
        await select.value
        XCTAssertEqual(controller.routes[api], .existingNetwork)
        controller.stopMonitoring()
    }

    @MainActor
    func testSwitchToAutomaticNeverPublishesUnavailableRoutes() async {
        let store = UserDefaultsNetworkModeStore(defaults: defaults, key: "mode")
        store.saveMode(.embedded)
        let api = RouteTarget.api(URL(string: "https://api.example.com")!)
        let node = GatedSnapshotNode(running: false)
        let controller = NetworkController(
            store: store,
            embeddedNode: node,
            prober: StubProber(outcomes: [:]),
            pathMonitor: FakeNetworkPathMonitor(),
            targetsProvider: { [api] }
        )
        await controller.refresh()
        XCTAssertEqual(controller.routes[api], .unavailable)

        await node.holdNextSnapshot()
        let select = Task { await controller.selectMode(.automatic) }
        await node.waitUntilHeld()
        XCTAssertEqual(controller.routes[api], .existingNetwork)
        XCTAssertEqual(controller.effectiveMode, .automaticExisting)

        await node.releaseSnapshot()
        await select.value
        XCTAssertEqual(controller.routes[api], .existingNetwork)
        controller.stopMonitoring()
    }

    @MainActor
    func testLeaveTailnetDropsEmbeddedRoutesBeforeRefreshFinishes() async {
        let api = RouteTarget.api(URL(string: "https://api.example.com")!)
        for mode in [NetworkMode.embedded, .automatic] {
            let store = UserDefaultsNetworkModeStore(defaults: defaults, key: "mode-\(mode.rawValue)")
            store.saveMode(mode)
            let node = GatedSnapshotNode()
            let controller = NetworkController(
                store: store,
                embeddedNode: node,
                prober: StubProber(outcomes: [api: .unreachable(.connect)]),
                pathMonitor: FakeNetworkPathMonitor(),
                targetsProvider: { [api] }
            )
            await controller.refresh()
            XCTAssertTrue(controller.routes[api].isEmbedded, "\(mode)")

            await node.holdNextSnapshot()
            let leave = Task { await controller.leaveTailnet() }
            await node.waitUntilHeld()
            XCTAssertEqual(controller.requestedMode, .automatic, "\(mode)")
            XCTAssertEqual(controller.routes[api], .existingNetwork, "\(mode)")
            XCTAssertEqual(controller.effectiveMode, .automaticExisting, "\(mode)")

            await node.releaseSnapshot()
            await leave.value
            XCTAssertEqual(controller.routes[api], .existingNetwork, "\(mode)")
            XCTAssertFalse(controller.isNodeJoined, "\(mode)")
            controller.stopMonitoring()
        }
    }

    @MainActor
    func testEmbeddedEffectiveModeWithoutTargetsFollowsNode() async {
        for joined in [true, false] {
            let store = UserDefaultsNetworkModeStore(defaults: defaults, key: "mode-\(joined)")
            store.saveMode(.embedded)
            let controller = NetworkController(
                store: store,
                embeddedNode: FakeEmbeddedNode(initialJoined: joined),
                prober: StubProber(outcomes: [:]),
                pathMonitor: FakeNetworkPathMonitor()
            )
            await controller.refresh()
            XCTAssertEqual(controller.effectiveMode.title, joined ? "Embedded" : "Embedded (unavailable)")
            controller.stopMonitoring()
        }
    }

    @MainActor
    func testRefusedEmbeddedRefreshesNodeState() async {
        let node = FakeEmbeddedNode(initialJoined: true)
        let controller = NetworkController(
            store: UserDefaultsNetworkModeStore(defaults: defaults, key: "mode"),
            embeddedNode: node,
            prober: StubProber(outcomes: [:]),
            pathMonitor: FakeNetworkPathMonitor()
        )
        await controller.refresh()
        XCTAssertTrue(controller.isNodeJoined)

        await node.leave()
        await controller.selectMode(.embedded)
        XCTAssertEqual(controller.requestedMode, .automatic)
        XCTAssertNotNil(controller.lastError)
        XCTAssertFalse(controller.isNodeJoined)
        XCTAssertEqual(controller.nodeState, .notJoined)
        controller.stopMonitoring()
    }

    @MainActor
    func testFailedLeaveRefreshesNodeState() async {
        let controller = NetworkController(
            store: UserDefaultsNetworkModeStore(defaults: defaults, key: "mode"),
            embeddedNode: FailingLeaveNode(),
            prober: StubProber(outcomes: [:]),
            pathMonitor: FakeNetworkPathMonitor()
        )
        XCTAssertEqual(controller.membership, .notJoined)
        await controller.leaveTailnet()
        XCTAssertNotNil(controller.lastError)
        XCTAssertEqual(controller.membership, .joined)
        XCTAssertEqual(controller.nodeState, .joined)
        controller.stopMonitoring()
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
        XCTAssertEqual(controller.routes[api], .existingNetwork)

        await prober.resume(with: .unreachable(.connect))
        await recheckTask.value

        XCTAssertEqual(controller.requestedMode, .existingNetwork)
        XCTAssertEqual(controller.effectiveMode, .existingNetwork)
        XCTAssertEqual(controller.routes[api], .existingNetwork)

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
        XCTAssertEqual(controller.routes[api], .existingNetwork)

        await prober.resume(with: .unreachable(.connect))
        await recheckTask.value

        XCTAssertFalse(controller.isNodeJoined)
        XCTAssertEqual(controller.effectiveMode, .automaticExisting)
        XCTAssertEqual(controller.routes[api], .existingNetwork)

        controller.stopMonitoring()
    }

    func testEmbeddedModeWithoutEndpointReturnsUnavailableNeverDirect() async throws {
        let api = RouteTarget.api(URL(string: "https://api.example.com")!)
        let irc = RouteTarget.irc(id: "fleet", host: "irc.example.com", port: 6697, tls: true)
        let node = FakeEmbeddedNode(initialJoined: false)
        let prober = StubProber(outcomes: [api: .reachable, irc: .reachable])
        let selector = RouteSelector(embeddedNode: node, prober: prober)

        let routes = try await selector.selectRoutes(mode: .embedded, targets: [api, irc]).routes
        XCTAssertEqual(routes[api], .unavailable)
        XCTAssertEqual(routes[irc], .unavailable)

    }

    @MainActor
    func testEmbeddedModeUncachedTargetAndTransientUnjoinedKeepPreferenceUntilLeave() async throws {
        let store = UserDefaultsNetworkModeStore(defaults: defaults, key: "mode")
        let node = TransientFakeEmbeddedNode(initialJoined: true)
        let pathMonitor = FakeNetworkPathMonitor()
        let api = RouteTarget.api(URL(string: "https://api.example.com")!)
        let uncached = RouteTarget.api(URL(string: "https://uncached.example.com")!)
        let prober = StubProber(outcomes: [api: .reachable, uncached: .reachable])

        let controller = NetworkController(
            store: store,
            embeddedNode: node,
            prober: prober,
            pathMonitor: pathMonitor,
            targetsProvider: { [api] }
        )

        await controller.selectMode(.embedded)
        XCTAssertEqual(controller.requestedMode, .embedded)
        XCTAssertEqual(controller.effectiveMode, .embedded)
        XCTAssertEqual(controller.routes[uncached], .unavailable)

        // Simulate a transient unjoined state (e.g. node restarting/reconnecting, not an explicit leave).
        await node.setTransientState(.joining)
        await controller.refresh()

        XCTAssertFalse(controller.isNodeJoined)
        XCTAssertEqual(controller.requestedMode, .embedded)
        XCTAssertEqual(store.loadMode(), .embedded)
        XCTAssertEqual(controller.effectiveMode, .embeddedUnavailable)
        XCTAssertEqual(controller.routes[api], .unavailable)
        XCTAssertEqual(controller.routes[uncached], .unavailable)

        // Only an explicit Leave tailnet changes Embedded back to Automatic.
        await controller.leaveTailnet()
        XCTAssertEqual(controller.requestedMode, .automatic)
        XCTAssertEqual(store.loadMode(), .automatic)
        XCTAssertEqual(controller.routes[api], .existingNetwork)

        controller.stopMonitoring()
    }

    func testConnectionDroppedAfterEstablishedIsNotConnectFailureAndDoesNotSwitch() async throws {
        let api = RouteTarget.api(URL(string: "https://api.example.com")!)
        let outcome = SystemNetworkProber.classifyURLError(URLError(.networkConnectionLost))
        XCTAssertFalse(outcome.allowsEmbeddedFallback)

        let node = FakeEmbeddedNode(initialJoined: true)
        let prober = StubProber(outcomes: [api: outcome])
        let selector = RouteSelector(embeddedNode: node, prober: prober)
        let routes = try await selector.selectRoutes(mode: .automatic, targets: [api]).routes
        XCTAssertEqual(routes[api], .existingNetwork)
    }

    func testSystemErrorClassification() {
        XCTAssertEqual(SystemNetworkProber.classifyURLError(URLError(.timedOut)), .unreachable(.timeout))
        XCTAssertEqual(SystemNetworkProber.classifyURLError(URLError(.dnsLookupFailed)), .unreachable(.dns))
        XCTAssertEqual(SystemNetworkProber.classifyURLError(URLError(.cannotConnectToHost)), .unreachable(.connect))
        XCTAssertEqual(SystemNetworkProber.classifyURLError(URLError(.serverCertificateUntrusted)), .certificateError)
        XCTAssertEqual(SystemNetworkProber.classifyURLError(URLError(.userAuthenticationRequired)), .authFailure)
        XCTAssertEqual(SystemNetworkProber.classifyNWError(.dns(-1)), .unreachable(.dns))
        XCTAssertEqual(SystemNetworkProber.classifyNWError(.posix(.ECONNREFUSED)), .unreachable(.connect))
    }

    func testEmbeddedSnapshotAndChangeStream() async throws {
        let node = FakeEmbeddedNode(initialJoined: false)
        let stream = await node.changes()
        var changes = stream.makeAsyncIterator()
        let initial = await node.snapshot()
        XCTAssertEqual(initial.membership, .notJoined)
        XCTAssertNil(initial.endpoint)
        try await node.join(controlURL: URL(string: "https://headscale.example.com")!, preAuthKey: "k")
        let joining = await changes.next()
        XCTAssertEqual(joining?.state, .joining)
        let joined = await changes.next()
        XCTAssertEqual(joined?.state, .joined)
        XCTAssertEqual(joined?.membership, .joined)
        XCTAssertNotNil(joined?.endpoint)
        try await node.leave()
        let left = await changes.next()
        XCTAssertEqual(left?.membership, .notJoined)
        XCTAssertNil(left?.endpoint)
    }

    @MainActor
    func testMembershipPersistsAndIsReadAtLaunch() async throws {
        let first = FakeEmbeddedNode(membershipSuiteName: suiteName)
        try await first.join(controlURL: URL(string: "https://headscale.example.com")!, preAuthKey: "k")
        let restarted = FakeEmbeddedNode(membershipSuiteName: suiteName)
        let beforeStart = await restarted.snapshot()
        XCTAssertEqual(beforeStart.membership, .joined)
        XCTAssertNil(beforeStart.endpoint)
        let controller = NetworkController(
            store: UserDefaultsNetworkModeStore(defaults: defaults, key: "mode"),
            embeddedNode: restarted,
            prober: StubProber(outcomes: [:]),
            pathMonitor: FakeNetworkPathMonitor()
        )
        await controller.start()
        XCTAssertEqual(controller.membership, .joined)
        try await restarted.leave()
        let reloaded = FakeEmbeddedNode(membershipSuiteName: suiteName)
        let afterLeave = await reloaded.snapshot()
        XCTAssertEqual(afterLeave.membership, .notJoined)
        controller.stopMonitoring()
    }

    @MainActor
    func testFailedLeaveKeepsEmbeddedPreference() async {
        let store = UserDefaultsNetworkModeStore(defaults: defaults, key: "mode")
        store.saveMode(.embedded)
        let controller = NetworkController(
            store: store,
            embeddedNode: FailingLeaveNode(),
            prober: StubProber(outcomes: [:]),
            pathMonitor: FakeNetworkPathMonitor()
        )
        await controller.leaveTailnet()
        XCTAssertEqual(controller.requestedMode, .embedded)
        XCTAssertEqual(store.loadMode(), .embedded)
        XCTAssertNotNil(controller.lastError)
        controller.stopMonitoring()
    }

    @MainActor
    func testForegroundAndPathEventsTriggerRechecks() async {
        let api = RouteTarget.api(URL(string: "https://api.example.com")!)
        let monitor = FakeNetworkPathMonitor()
        let prober = CountingProber()
        let controller = NetworkController(
            store: UserDefaultsNetworkModeStore(defaults: defaults, key: "mode"),
            embeddedNode: FakeEmbeddedNode(),
            prober: prober,
            pathMonitor: monitor,
            targetsProvider: { [api] }
        )
        await controller.start()
        let afterStart = await prober.count
        XCTAssertEqual(afterStart, 1)
        await controller.handleForeground()
        let afterForeground = await prober.count
        XCTAssertEqual(afterForeground, 2)
        monitor.trigger()
        for _ in 0..<100 {
            if await prober.count >= 3 { break }
            try? await Task.sleep(for: .milliseconds(10))
        }
        let afterPath = await prober.count
        XCTAssertEqual(afterPath, 3)
        controller.stopMonitoring()
    }

    @MainActor
    func testEmbeddedNodeStartsOnlyWhenARouteNeedsIt() async throws {
        let api = RouteTarget.api(URL(string: "https://api.example.com")!)
        let irc = RouteTarget.irc(id: "fleet", host: "irc.example.com", port: 6697, tls: true)
        let cases: [(NetworkMode, ProbeOutcome, Int)] = [
            (.automatic, .reachable, 0),
            (.automatic, .authFailure, 0),
            (.existingNetwork, .unreachable(.connect), 0),
            (.automatic, .unreachable(.connect), 1),
            (.embedded, .reachable, 1),
        ]
        for (index, (mode, outcome, expectedStarts)) in cases.enumerated() {
            let store = UserDefaultsNetworkModeStore(defaults: defaults, key: "mode-\(index)")
            store.saveMode(mode)
            let node = CountingEmbeddedNode()
            let controller = NetworkController(
                store: store,
                embeddedNode: node,
                prober: StubProber(outcomes: [api: outcome, irc: outcome]),
                pathMonitor: FakeNetworkPathMonitor(),
                targetsProvider: { [api, irc] }
            )
            await controller.start()
            await controller.handleForeground()
            let starts = await node.startCount
            XCTAssertEqual(starts, expectedStarts, "\(mode) \(outcome)")
            if expectedStarts == 1 {
                XCTAssertEqual(controller.routes[api], .embedded(CountingEmbeddedNode.endpoint), "\(mode) \(outcome)")
            }
            controller.stopMonitoring()
        }
    }

    func testSelectorIgnoresEndpointUntilNodeIsJoined() async throws {
        let api = RouteTarget.api(URL(string: "https://api.example.com")!)
        let endpoint = Socks5Endpoint(host: "127.0.0.1", port: 1080, username: "u", password: "p")
        let selector = RouteSelector(
            embeddedNode: FakeEmbeddedNode(),
            prober: StubProber(outcomes: [api: .unreachable(.connect)])
        )
        for state in [EmbeddedNodeState.joining, .failed("stopped"), .notJoined] {
            let snapshot = EmbeddedNodeSnapshot(state: state, membership: .notJoined, endpoint: endpoint)
            let automatic = try await selector.selectRoutes(mode: .automatic, targets: [api], snapshot: snapshot)
            XCTAssertEqual(automatic.routes[api], .existingNetwork, "\(state)")
            let embedded = try await selector.selectRoutes(mode: .embedded, targets: [api], snapshot: snapshot)
            XCTAssertEqual(embedded.routes[api], .unavailable, "\(state)")
        }
    }

    @MainActor
    func testCancelledNodeStartIsNotReportedAsAFailure() async {
        let store = UserDefaultsNetworkModeStore(defaults: defaults, key: "mode")
        store.saveMode(.embedded)
        let controller = NetworkController(
            store: store,
            embeddedNode: CountingEmbeddedNode(startError: CancellationError()),
            prober: StubProber(outcomes: [:]),
            pathMonitor: FakeNetworkPathMonitor()
        )
        await controller.start()
        XCTAssertNil(controller.lastError)

        let failing = NetworkController(
            store: store,
            embeddedNode: CountingEmbeddedNode(startError: UnavailableEmbeddedNodeError.unavailable),
            prober: StubProber(outcomes: [:]),
            pathMonitor: FakeNetworkPathMonitor()
        )
        await failing.start()
        XCTAssertEqual(failing.lastError, "Could not start the embedded node.")
        controller.stopMonitoring()
        failing.stopMonitoring()
    }

    @MainActor
    func testJoinedDeviceKeepsEmbeddedAndLeaveWhileItsNodeIsNotRunning() async {
        let api = RouteTarget.api(URL(string: "https://api.example.com")!)
        let nodes: [(String, any EmbeddedNode)] = [
            ("failed", StuckMemberNode(state: .failed("Node stopped"))),
            ("joining", StuckMemberNode(state: .joining)),
            ("stopped", CountingEmbeddedNode()),
        ]
        for (name, node) in nodes {
            let store = UserDefaultsNetworkModeStore(defaults: defaults, key: "mode-\(name)")
            let controller = NetworkController(
                store: store,
                embeddedNode: node,
                prober: StubProber(outcomes: [:]),
                pathMonitor: FakeNetworkPathMonitor(),
                targetsProvider: { [api] }
            )
            await controller.refresh()
            XCTAssertTrue(controller.isTailnetMember, name)

            await controller.selectMode(.embedded)
            XCTAssertEqual(controller.requestedMode, .embedded, name)
            XCTAssertEqual(store.loadMode(), .embedded, name)
            XCTAssertNil(controller.lastError, name)
            if name == "stopped" {
                XCTAssertEqual(controller.routes[api], .embedded(CountingEmbeddedNode.endpoint), name)
            } else {
                XCTAssertEqual(controller.routes[api], .unavailable, name)
            }

            await controller.leaveTailnet()
            XCTAssertFalse(controller.isTailnetMember, name)
            XCTAssertEqual(controller.requestedMode, .automatic, name)
            controller.stopMonitoring()
        }
    }

    @MainActor
    func testSuccessfulLeaveDowngradesEmbeddedChosenDuringTheLeave() async {
        let store = UserDefaultsNetworkModeStore(defaults: defaults, key: "mode")
        let api = RouteTarget.api(URL(string: "https://api.example.com")!)
        let node = GatedLeaveNode()
        let controller = NetworkController(
            store: store,
            embeddedNode: node,
            prober: StubProber(outcomes: [:]),
            pathMonitor: FakeNetworkPathMonitor(),
            targetsProvider: { [api] }
        )
        await controller.refresh()
        XCTAssertFalse(controller.isLeaving)

        let leave = Task { await controller.leaveTailnet() }
        await node.waitUntilLeaving()
        XCTAssertTrue(controller.isLeaving)
        await controller.selectMode(.embedded)
        XCTAssertEqual(controller.requestedMode, .embedded)

        await node.finishLeave()
        await leave.value
        XCTAssertFalse(controller.isLeaving)
        XCTAssertFalse(controller.isTailnetMember)
        XCTAssertEqual(controller.requestedMode, .automatic)
        XCTAssertEqual(store.loadMode(), .automatic)
        XCTAssertEqual(controller.routes[api], .existingNetwork)
        XCTAssertNil(controller.lastError)
        controller.stopMonitoring()
    }

    @MainActor
    func testSuccessfulRefreshClearsTheLastError() async {
        let controller = NetworkController(
            store: UserDefaultsNetworkModeStore(defaults: defaults, key: "mode"),
            embeddedNode: FailingLeaveNode(),
            prober: StubProber(outcomes: [:]),
            pathMonitor: FakeNetworkPathMonitor()
        )
        await controller.leaveTailnet()
        XCTAssertEqual(controller.lastError, "Could not leave the tailnet.")
        await controller.refresh()
        XCTAssertNil(controller.lastError)

        let unjoined = NetworkController(
            store: UserDefaultsNetworkModeStore(defaults: defaults, key: "unjoined"),
            embeddedNode: FakeEmbeddedNode(),
            prober: StubProber(outcomes: [:]),
            pathMonitor: FakeNetworkPathMonitor()
        )
        await unjoined.selectMode(.embedded)
        XCTAssertEqual(unjoined.lastError, "Embedded mode is available only after joining the tailnet.")
        await unjoined.handleForeground()
        XCTAssertNil(unjoined.lastError)
        controller.stopMonitoring()
        unjoined.stopMonitoring()
    }

    @MainActor
    func testCancelledViewRefreshStillPublishesTheRefreshItReplaced() async throws {
        let api = RouteTarget.api(URL(string: "https://api.example.com")!)
        let node = FakeEmbeddedNode(initialJoined: true)
        let rawEndpoint = await node.snapshot().endpoint
        let endpoint = try XCTUnwrap(rawEndpoint)
        let prober = HoldingProber()
        let controller = NetworkController(
            store: UserDefaultsNetworkModeStore(defaults: defaults, key: "mode"),
            embeddedNode: node,
            prober: prober,
            pathMonitor: FakeNetworkPathMonitor(),
            targetsProvider: { [api] }
        )
        let launch = Task { await controller.refresh() }
        await prober.waitUntilStarted(1)

        // A view's .task refresh that the view cancels when it disappears.
        let view = Task { await controller.refresh() }
        await prober.waitUntilStarted(2)
        view.cancel()
        await prober.releaseAll(with: .unreachable(.connect))
        await view.value
        await launch.value

        XCTAssertEqual(controller.routes[api], .embedded(endpoint))
        XCTAssertEqual(controller.effectiveMode, .automaticEmbedded)
        controller.stopMonitoring()
    }

    @MainActor
    func testSupersededAutomaticRefreshDoesNotStartTheNode() async {
        let api = RouteTarget.api(URL(string: "https://api.example.com")!)
        let node = CountingEmbeddedNode()
        let prober = HoldingProber()
        let controller = NetworkController(
            store: UserDefaultsNetworkModeStore(defaults: defaults, key: "mode"),
            embeddedNode: node,
            prober: prober,
            pathMonitor: FakeNetworkPathMonitor(),
            targetsProvider: { [api] }
        )
        let automatic = Task { await controller.refresh() }
        await prober.waitUntilStarted(1)

        await controller.selectMode(.existingNetwork)
        await prober.releaseAll(with: .unreachable(.connect))
        await automatic.value

        let starts = await node.startCount
        XCTAssertEqual(starts, 0)
        XCTAssertEqual(controller.routes[api], .existingNetwork)
        controller.stopMonitoring()
    }

    @MainActor
    func testRefreshesDuringALeaveNeverStartTheNode() async {
        let api = RouteTarget.api(URL(string: "https://api.example.com")!)
        let node = CountingEmbeddedNode()
        await node.holdNextLeave()
        let monitor = FakeNetworkPathMonitor()
        let controller = NetworkController(
            store: UserDefaultsNetworkModeStore(defaults: defaults, key: "mode"),
            embeddedNode: node,
            prober: StubProber(outcomes: [api: .unreachable(.connect)]),
            pathMonitor: monitor,
            targetsProvider: { [api] }
        )
        let leave = Task { await controller.leaveTailnet() }
        await node.waitUntilLeaving()

        monitor.trigger()
        await controller.handleForeground()
        await controller.refresh()
        await controller.leaveTailnet()
        for _ in 0..<20 { await Task.yield() }
        let startsDuringLeave = await node.startCount
        let leaves = await node.leaveCount
        XCTAssertEqual(startsDuringLeave, 0)
        XCTAssertEqual(leaves, 1)

        await node.finishLeave()
        await leave.value
        let starts = await node.startCount
        XCTAssertEqual(starts, 0)
        XCTAssertFalse(controller.isTailnetMember)
        XCTAssertEqual(controller.routes[api], .existingNetwork)
        controller.stopMonitoring()
    }

    @MainActor
    func testNodeChangesWhileStartingTheNodeDoNotRestartOrReprobe() async {
        let api = RouteTarget.api(URL(string: "https://api.example.com")!)
        let node = StreamingStartNode()
        let prober = CountingProber(outcome: .unreachable(.connect))
        let controller = NetworkController(
            store: UserDefaultsNetworkModeStore(defaults: defaults, key: "mode"),
            embeddedNode: node,
            prober: prober,
            pathMonitor: FakeNetworkPathMonitor(),
            targetsProvider: { [api] }
        )

        // At launch the first refresh starts the node, which publishes .joining and .joined.
        await controller.start()
        await settle()
        var starts = await node.startCount
        var probes = await prober.count
        XCTAssertEqual(starts, 1)
        XCTAssertEqual(probes, 1)
        XCTAssertEqual(controller.routes[api], .embedded(CountingEmbeddedNode.endpoint))

        // Later, a foreground refresh restarts a node that stopped while the app was suspended.
        await node.stopSilently()
        await controller.handleForeground()
        await settle()
        starts = await node.startCount
        probes = await prober.count
        XCTAssertEqual(starts, 2)
        XCTAssertEqual(probes, 2)
        XCTAssertEqual(controller.routes[api], .embedded(CountingEmbeddedNode.endpoint))
        controller.stopMonitoring()
    }

    @MainActor
    func testNodeChangeDeferredByACancelledRefreshIsReconciled() async {
        let api = RouteTarget.api(URL(string: "https://api.example.com")!)
        let node = StreamingStartNode()
        await node.holdStart()
        let controller = NetworkController(
            store: UserDefaultsNetworkModeStore(defaults: defaults, key: "mode"),
            embeddedNode: node,
            prober: CountingProber(outcome: .unreachable(.connect)),
            pathMonitor: FakeNetworkPathMonitor(),
            targetsProvider: { [api] }
        )
        // The launch refresh fails its probe and starts the node, which publishes .joining.
        let launch = Task { await controller.start() }
        await node.waitUntilStarting()

        // Choosing Existing network cancels it; the replacement finishes while start() still runs.
        await controller.selectMode(.existingNetwork)
        XCTAssertEqual(controller.requestedMode, .existingNetwork)

        // start() then publishes .joined, and the cancelled launch refresh is the last to finish.
        await node.finishStart()
        await launch.value
        await settle()

        XCTAssertEqual(controller.nodeState, .joined)
        XCTAssertEqual(controller.routes[api], .existingNetwork)
        controller.stopMonitoring()
    }

    @MainActor
    func testLateCancelledRefreshDoesNotDropItsReplacement() async throws {
        let api = RouteTarget.api(URL(string: "https://api.example.com")!)
        let node = FakeEmbeddedNode(initialJoined: true)
        let rawEndpoint = await node.snapshot().endpoint
        let endpoint = try XCTUnwrap(rawEndpoint)
        let prober = HoldingProber()
        let controller = NetworkController(
            store: UserDefaultsNetworkModeStore(defaults: defaults, key: "mode"),
            embeddedNode: node,
            prober: prober,
            pathMonitor: FakeNetworkPathMonitor(),
            targetsProvider: { [api] }
        )
        let replacement = Task { await controller.refresh() }
        await prober.waitUntilStarted(1)

        // The refresh it replaced only starts running now, cancelled, with its own generation.
        let stale = Task { await controller.performRefresh(expectedGeneration: 0) }
        stale.cancel()
        await stale.value

        await prober.releaseAll(with: .unreachable(.connect))
        await replacement.value
        XCTAssertEqual(controller.routes[api], .embedded(endpoint))
        controller.stopMonitoring()
    }

    /// Lets node changes and the refreshes they trigger finish.
    @MainActor
    private func settle() async {
        for _ in 0..<20 { await Task.yield() }
        try? await Task.sleep(for: .milliseconds(300))
        for _ in 0..<20 { await Task.yield() }
    }

    func testUnavailableEmbeddedNodeIsAlwaysUnjoined() async {
        let node = UnavailableEmbeddedNode()
        let snapshot = node.snapshot()
        XCTAssertEqual(snapshot.membership, .notJoined)
        XCTAssertEqual(snapshot.state, .notJoined)
        XCTAssertNil(snapshot.endpoint)
        do {
            try await node.join(controlURL: URL(string: "https://headscale.example.com")!, preAuthKey: "k-1")
            XCTFail("Expected join to throw")
        } catch let error as UnavailableEmbeddedNodeError {
            XCTAssertEqual(error, .unavailable)
        } catch {
            XCTFail("Unexpected error: \(error)")
        }
    }
}

private struct StubProber: NetworkProbing {
    let outcomes: [RouteTarget: ProbeOutcome]

    func probe(_ target: RouteTarget) async -> ProbeOutcome {
        outcomes[target] ?? .reachable
    }
}

private struct DelayedProber: NetworkProbing {
    func probe(_ target: RouteTarget) async -> ProbeOutcome {
        try? await Task.sleep(for: .milliseconds(200))
        return .reachable
    }
}

private actor CountingProber: NetworkProbing {
    private(set) var count = 0
    private var outcome: ProbeOutcome

    init(outcome: ProbeOutcome = .reachable) {
        self.outcome = outcome
    }

    func probe(_ target: RouteTarget) -> ProbeOutcome {
        count += 1
        return outcome
    }
}

/// A joined device whose node takes a moment to start, publishing `.joining` then `.joined` on a
/// change stream that stays open.
private actor StreamingStartNode: EmbeddedNode {
    private(set) var startCount = 0
    private var state = EmbeddedNodeState.notJoined
    private var observers: [AsyncStream<EmbeddedNodeSnapshot>.Continuation] = []
    private var holdsStart = false
    private var starting: CheckedContinuation<Void, Never>?
    private var startWaiter: CheckedContinuation<Void, Never>?

    func snapshot() -> EmbeddedNodeSnapshot {
        EmbeddedNodeSnapshot(
            state: state,
            membership: .joined,
            endpoint: state == .joined ? CountingEmbeddedNode.endpoint : nil
        )
    }

    func changes() -> AsyncStream<EmbeddedNodeSnapshot> {
        let (stream, continuation) = AsyncStream<EmbeddedNodeSnapshot>.makeStream()
        observers.append(continuation)
        return stream
    }

    func start() async throws {
        startCount += 1
        guard state != .joined else { return }
        state = .joining
        publish()
        if holdsStart {
            holdsStart = false
            await withCheckedContinuation { cont in
                starting = cont
                let pending = startWaiter
                startWaiter = nil
                pending?.resume()
            }
        } else {
            try? await Task.sleep(for: .milliseconds(100))
        }
        state = .joined
        publish()
    }

    /// Makes the next `start()` wait after publishing `.joining` until `finishStart()`.
    func holdStart() {
        holdsStart = true
    }

    func waitUntilStarting() async {
        if starting != nil { return }
        await withCheckedContinuation { startWaiter = $0 }
    }

    func finishStart() {
        let pending = starting
        starting = nil
        pending?.resume()
    }

    /// The node stops without telling observers, as after the app was suspended.
    func stopSilently() {
        state = .notJoined
    }

    func join(controlURL: URL, preAuthKey: String) async throws {}

    func leave() async {}

    private func publish() {
        let current = snapshot()
        observers.forEach { $0.yield(current) }
    }
}

private struct FailingLeaveNode: EmbeddedNode {
    func snapshot() -> EmbeddedNodeSnapshot {
        EmbeddedNodeSnapshot(state: .joined, membership: .joined, endpoint: nil)
    }
    func changes() -> AsyncStream<EmbeddedNodeSnapshot> { AsyncStream { $0.finish() } }
    func start() async throws {}
    func join(controlURL: URL, preAuthKey: String) async throws {}
    func leave() async throws { throw UnavailableEmbeddedNodeError.unavailable }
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

    func trigger() {
        onChange?()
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

private actor SuspendingProber: NetworkProbing {
    private var continuation: CheckedContinuation<ProbeOutcome, Never>?
    private var waitContinuation: CheckedContinuation<Void, Never>?
    private var hasSuspended = false
    private let afterSuspension: ProbeOutcome

    init(afterSuspension: ProbeOutcome = .reachable) {
        self.afterSuspension = afterSuspension
    }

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
        if hasSuspended { return afterSuspension }
        hasSuspended = true
        return await withCheckedContinuation { cont in
            continuation = cont
            let waiter = waitContinuation
            waitContinuation = nil
            waiter?.resume()
        }
    }
}

/// A device that has joined the tailnet but whose node has not started yet.
private actor CountingEmbeddedNode: EmbeddedNode {
    static let endpoint = Socks5Endpoint(
        host: "127.0.0.1",
        port: 1080,
        username: "subspace",
        password: "fake-socks-password"
    )

    private(set) var startCount = 0
    private(set) var leaveCount = 0
    private var running = false
    private var membership = EmbeddedMembership.joined
    private let startError: (any Error)?
    private var holdsLeave = false
    private var leaving: CheckedContinuation<Void, Never>?
    private var leaveWaiter: CheckedContinuation<Void, Never>?

    init(startError: (any Error)? = nil) {
        self.startError = startError
    }

    func snapshot() -> EmbeddedNodeSnapshot {
        EmbeddedNodeSnapshot(
            state: running ? .joined : .notJoined,
            membership: membership,
            endpoint: running ? Self.endpoint : nil
        )
    }

    func changes() -> AsyncStream<EmbeddedNodeSnapshot> {
        AsyncStream { $0.finish() }
    }

    func start() async throws {
        startCount += 1
        if let startError { throw startError }
        running = membership == .joined
    }

    func join(controlURL: URL, preAuthKey: String) async throws {}

    func leave() async {
        leaveCount += 1
        if holdsLeave {
            holdsLeave = false
            await withCheckedContinuation { cont in
                leaving = cont
                let pending = leaveWaiter
                leaveWaiter = nil
                pending?.resume()
            }
        }
        running = false
        membership = .notJoined
    }

    func holdNextLeave() {
        holdsLeave = true
    }

    func waitUntilLeaving() async {
        if leaving != nil { return }
        await withCheckedContinuation { leaveWaiter = $0 }
    }

    func finishLeave() {
        let pending = leaving
        leaving = nil
        pending?.resume()
    }
}

/// Holds every probe until the test releases them all with one outcome.
private actor HoldingProber: NetworkProbing {
    private var held: [CheckedContinuation<ProbeOutcome, Never>] = []
    private var started = 0
    private var waiters: [(count: Int, continuation: CheckedContinuation<Void, Never>)] = []

    func probe(_ target: RouteTarget) async -> ProbeOutcome {
        await withCheckedContinuation { cont in
            held.append(cont)
            started += 1
            let ready = waiters.filter { $0.count <= started }
            waiters.removeAll { $0.count <= started }
            ready.forEach { $0.continuation.resume() }
        }
    }

    func waitUntilStarted(_ count: Int) async {
        if started >= count { return }
        await withCheckedContinuation { waiters.append((count, $0)) }
    }

    func releaseAll(with outcome: ProbeOutcome) {
        let pending = held
        held = []
        pending.forEach { $0.resume(returning: outcome) }
    }
}

/// A joined device whose node stays in one state however often it is started.
private actor StuckMemberNode: EmbeddedNode {
    private let state: EmbeddedNodeState
    private var membership = EmbeddedMembership.joined

    init(state: EmbeddedNodeState) {
        self.state = state
    }

    func snapshot() -> EmbeddedNodeSnapshot {
        EmbeddedNodeSnapshot(state: membership == .joined ? state : .notJoined, membership: membership, endpoint: nil)
    }

    func changes() -> AsyncStream<EmbeddedNodeSnapshot> {
        AsyncStream { $0.finish() }
    }

    func start() async throws {}

    func join(controlURL: URL, preAuthKey: String) async throws {}

    func leave() async {
        membership = .notJoined
    }
}

/// A running, joined node whose `leave()` waits until the test finishes it.
private actor GatedLeaveNode: EmbeddedNode {
    private var joined = true
    private var leaving: CheckedContinuation<Void, Never>?
    private var waiter: CheckedContinuation<Void, Never>?

    func waitUntilLeaving() async {
        if leaving != nil { return }
        await withCheckedContinuation { waiter = $0 }
    }

    func finishLeave() {
        joined = false
        let pending = leaving
        leaving = nil
        pending?.resume()
    }

    func snapshot() -> EmbeddedNodeSnapshot {
        EmbeddedNodeSnapshot(
            state: joined ? .joined : .notJoined,
            membership: joined ? .joined : .notJoined,
            endpoint: joined ? CountingEmbeddedNode.endpoint : nil
        )
    }

    func changes() -> AsyncStream<EmbeddedNodeSnapshot> {
        AsyncStream { $0.finish() }
    }

    func start() async throws {}

    func join(controlURL: URL, preAuthKey: String) async throws {}

    func leave() async {
        await withCheckedContinuation { cont in
            leaving = cont
            let pending = waiter
            waiter = nil
            pending?.resume()
        }
    }
}

private actor GatedSnapshotNode: EmbeddedNode {
    private var joined = true
    private let running: Bool
    private var holdNext = false
    private var held: CheckedContinuation<Void, Never>?
    private var waiter: CheckedContinuation<Void, Never>?
    private let endpoint = Socks5Endpoint(
        host: "127.0.0.1",
        port: 1080,
        username: "subspace",
        password: "fake-socks-password"
    )

    /// A node that is not running reports `.joining` with no endpoint while the device stays joined.
    init(running: Bool = true) {
        self.running = running
    }

    func holdNextSnapshot() {
        holdNext = true
    }

    func waitUntilHeld() async {
        if held != nil { return }
        await withCheckedContinuation { waiter = $0 }
    }

    func releaseSnapshot() {
        let pending = held
        held = nil
        pending?.resume()
    }

    func snapshot() async -> EmbeddedNodeSnapshot {
        if holdNext {
            holdNext = false
            await withCheckedContinuation { cont in
                held = cont
                let pending = waiter
                waiter = nil
                pending?.resume()
            }
        }
        return EmbeddedNodeSnapshot(
            state: joined ? (running ? .joined : .joining) : .notJoined,
            membership: joined ? .joined : .notJoined,
            endpoint: joined && running ? endpoint : nil
        )
    }

    func changes() -> AsyncStream<EmbeddedNodeSnapshot> {
        AsyncStream { $0.finish() }
    }

    func start() async throws {}

    func join(controlURL: URL, preAuthKey: String) async throws {
        joined = true
    }

    func leave() async {
        joined = false
    }
}

private actor TransientFakeEmbeddedNode: EmbeddedNode {
    private var currentState: EmbeddedNodeState
    private let defaultEndpoint: Socks5Endpoint

    init(
        initialJoined: Bool,
        endpoint: Socks5Endpoint = Socks5Endpoint(
            host: "127.0.0.1",
            port: 1080,
            username: "subspace",
            password: "fake-socks-password"
        )
    ) {
        self.currentState = initialJoined ? .joined : .notJoined
        self.defaultEndpoint = endpoint
    }

    func snapshot() -> EmbeddedNodeSnapshot {
        EmbeddedNodeSnapshot(
            state: currentState,
            membership: .joined,
            endpoint: currentState == .joined ? defaultEndpoint : nil
        )
    }

    func changes() -> AsyncStream<EmbeddedNodeSnapshot> {
        AsyncStream { $0.finish() }
    }

    func start() async throws {}

    func setTransientState(_ next: EmbeddedNodeState) {
        currentState = next
    }

    func join(controlURL: URL, preAuthKey: String) async throws {
        currentState = .joined
    }

    func leave() async {
        currentState = .notJoined
    }
}

private extension TCPProbeConnection {
    /// A connection that reports one state when started, or none at all.
    static func scripted(_ state: NWConnection.State?) -> TCPProbeConnection {
        TCPProbeConnection(
            start: { onState in
                if let state { onState(state) }
            },
            cancel: {}
        )
    }
}
