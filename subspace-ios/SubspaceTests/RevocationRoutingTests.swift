import XCTest
@testable import Subspace

/// Every route that sees a device revocation hands it to the signed identity check (REQ-09).
@MainActor
final class RevocationRoutingTests: XCTestCase {
    private final class RevokedAccount: ChannelsAccount, @unchecked Sendable {
        func servers(memberID: String) async throws -> [CoreIrcServer] {
            throw ServiceError.DeviceRevoked
        }

        func login(endpoint: String) async throws -> ManagedIrcLogin {
            throw ServiceError.DeviceRevoked
        }

        func forget(endpoint: String) {}
    }

    func testChannelsReportsARevocationFromItsAccountOnce() async throws {
        let core = FakeChannelsCore()
        var reports = 0
        let live = LiveChannels(
            identity: pairingTestConfirmed(),
            active: true,
            dependencies: .init(
                makeAccount: { _ in RevokedAccount() },
                makeClient: { core },
                connectionID: { "0123456789abcdef" },
                retryDelay: .seconds(60)
            ),
            reportRevoked: { reports += 1 }
        )

        for _ in 0..<100 where reports == 0 { try await Task.sleep(for: .milliseconds(20)) }
        live.shutdown()

        XCTAssertEqual(reports, 1)
    }

    func testIssuesReportsARevocationWithoutEndingItsStore() async throws {
        let service = FakeIssuesService.sample()
        service.setNextListFailure(.deviceRevoked)
        var reports = 0
        let issues = IssuesStore(service: service, drafts: DraftStore(), debounce: .zero) { reports += 1 }

        await issues.reload()

        XCTAssertEqual(reports, 1)
        XCTAssertNotEqual(issues.snapshot.phase, .ended, "only the session's identity check ends it")
    }

    func testConcurrentIdentityChecksShareOneRunAndOneFollowUp() async throws {
        let gate = TestGate()
        let service = FakePairingService()
        service.onCheckIdentity = { await gate.wait() }
        let store = InMemoryPairingIdentityStore(confirmedIdentity: pairingTestConfirmed())
        let model = pairingTestModel(service: service, store: store)

        let first = Task { await model.checkConfirmedIdentity() }
        await gate.waitForArrival()
        let joined = (0..<3).map { _ in Task { await model.checkConfirmedIdentity() } }
        for _ in 0..<5 { await Task.yield() }
        await gate.open()
        await first.value
        for task in joined { await task.value }

        XCTAssertEqual(service.checkedKeyReferences, ["confirmed-key", "confirmed-key"])
    }

    func testStorageRetryThatRestoresTheIdentityChecksIt() async throws {
        let store = FailingPairingIdentityStore(
            inner: InMemoryPairingIdentityStore(confirmedIdentity: pairingTestConfirmed())
        )
        store.failConfirmedRead = true
        let service = FakePairingService()
        service.defaultCheckOutcome = .deviceRevoked(apiDate: nil)
        let model = pairingTestModel(service: service, store: store)
        let session = AppSession(pairingModel: model, channels: nil)

        await session.launch()
        guard case .storageError = model.state else {
            return XCTFail("Expected storage error, got \(model.state)")
        }
        XCTAssertTrue(service.checkedKeyReferences.isEmpty)

        store.failConfirmedRead = false
        await model.retryStorage()

        XCTAssertEqual(service.checkedKeyReferences, ["confirmed-key"])
        XCTAssertEqual(model.state, .unpaired(notice: PairingModel.revokedNotice))
        XCTAssertNil(session.paired)
    }

    func testLaunchStartsChannelsWhileTheIdentityCheckStalls() async throws {
        let gate = TestGate()
        let service = FakePairingService()
        service.onCheckIdentity = { await gate.wait() }
        let model = pairingTestModel(
            service: service,
            store: InMemoryPairingIdentityStore(confirmedIdentity: pairingTestConfirmed())
        )
        var accountsMade = 0
        let session = AppSession(pairingModel: model, channels: .init(
            makeAccount: { _ in
                accountsMade += 1
                return LiveChannelsTests.Account()
            },
            makeClient: { FakeChannelsCore() },
            connectionID: { "0123456789abcdef" }
        ))
        let live = try XCTUnwrap(session.paired?.channels)

        let launching = Task { await session.launch() }
        await gate.waitForArrival()

        XCTAssertEqual(accountsMade, 1, "Channels starts without waiting for the launch check")
        XCTAssertNotNil(live.service)
        await gate.open()
        await launching.value
        live.shutdown()
    }

    func testARevocationFoundByTheCheckStopsChannels() async throws {
        let gate = TestGate()
        let service = FakePairingService()
        service.defaultCheckOutcome = .deviceRevoked(apiDate: nil)
        service.onCheckIdentity = { await gate.wait() }
        let model = pairingTestModel(
            service: service,
            store: InMemoryPairingIdentityStore(confirmedIdentity: pairingTestConfirmed())
        )
        let core = FakeChannelsCore()
        let session = AppSession(pairingModel: model, channels: .init(
            makeAccount: { _ in LiveChannelsTests.Account() },
            makeClient: { core },
            connectionID: { "0123456789abcdef" }
        ))
        let live = try XCTUnwrap(session.paired?.channels)

        let launching = Task { await session.launch() }
        await gate.waitForArrival()
        XCTAssertNotNil(live.service, "Channels runs while the check waits")

        await gate.open()
        await launching.value

        XCTAssertNil(model.confirmedIdentity)
        XCTAssertNil(live.service)
        XCTAssertTrue(core.calls.contains("shutdown"))
    }

    func testABackgroundedWipeDoesNotReconnectOnReturn() async throws {
        let gate = TestGate()
        let service = FakePairingService()
        service.defaultCheckOutcome = .deviceRevoked(apiDate: nil)
        service.onCheckIdentity = { await gate.wait() }
        let model = pairingTestModel(
            service: service,
            store: InMemoryPairingIdentityStore(confirmedIdentity: pairingTestConfirmed())
        )
        let core = FakeChannelsCore()
        let account = LiveChannelsTests.Account()
        account.servers = [
            CoreIrcServer(
                networkId: "@account.a.one", name: "One", endpoint: "ircs://one.example.com:6697",
                host: "one.example.com", port: 6697, tls: true
            ),
        ]
        let session = AppSession(pairingModel: model, channels: .init(
            makeAccount: { _ in account }, makeClient: { core }, connectionID: { "0123456789abcdef" }
        ))
        let live = try XCTUnwrap(session.paired?.channels)

        let launching = Task { await session.launch() }
        await gate.waitForArrival()
        for _ in 0..<100 where core.configured.isEmpty { try await Task.sleep(for: .milliseconds(20)) }
        session.scenePhaseChanged(.background, returnedToForeground: false)
        await gate.open()
        await launching.value
        XCTAssertNil(live.service, "the wipe must stop Channels")
        XCTAssertTrue(core.calls.contains("shutdown"), "the wipe must shut the client down")

        let callsBeforeReturn = core.calls.count
        await session.scenePhaseChanged(.active, returnedToForeground: true)?.value

        XCTAssertFalse(core.calls.dropFirst(callsBeforeReturn).contains { $0.hasPrefix("connect") })
    }

    func testAForegroundReturnAfterAWipeStartsNoChannels() async throws {
        let store = InMemoryPairingIdentityStore()
        let model = pairingTestModel(service: FakePairingService(), store: store)
        var accountsMade = 0
        let session = AppSession(pairingModel: model, channels: .init(
            makeAccount: { _ in
                accountsMade += 1
                return LiveChannelsTests.Account()
            },
            makeClient: { FakeChannelsCore() },
            connectionID: { "0123456789abcdef" }
        ))

        await session.scenePhaseChanged(.active, returnedToForeground: true)?.value

        XCTAssertEqual(accountsMade, 0)
        XCTAssertNil(session.paired)
    }

    func testLoginReportsARevocation() async throws {
        final class LoginRevokedAccount: ChannelsAccount, @unchecked Sendable {
            func servers(memberID: String) async throws -> [CoreIrcServer] {
                [CoreIrcServer(
                    networkId: "@account.a.one", name: "One", endpoint: "ircs://one.example.com:6697",
                    host: "one.example.com", port: 6697, tls: true
                )]
            }

            func login(endpoint: String) async throws -> ManagedIrcLogin {
                throw ServiceError.DeviceRevoked
            }

            func forget(endpoint: String) {}
        }
        var reports = 0
        let live = LiveChannels(
            identity: pairingTestConfirmed(),
            active: true,
            dependencies: .init(
                makeAccount: { _ in LoginRevokedAccount() },
                makeClient: { FakeChannelsCore() },
                connectionID: { "0123456789abcdef" },
                retryDelay: .seconds(60)
            ),
            reportRevoked: { reports += 1 }
        )

        for _ in 0..<100 where reports == 0 { try await Task.sleep(for: .milliseconds(20)) }
        live.shutdown()

        XCTAssertEqual(reports, 1)
    }

    func testOfflineDoesNotReportARevocation() async throws {
        final class OfflineAccount: ChannelsAccount, @unchecked Sendable {
            func servers(memberID: String) async throws -> [CoreIrcServer] {
                throw ServiceError.Offline
            }

            func login(endpoint: String) async throws -> ManagedIrcLogin {
                throw ServiceError.Offline
            }

            func forget(endpoint: String) {}
        }
        var reports = 0
        let live = LiveChannels(
            identity: pairingTestConfirmed(),
            active: true,
            dependencies: .init(
                makeAccount: { _ in OfflineAccount() },
                makeClient: { FakeChannelsCore() },
                connectionID: { "0123456789abcdef" },
                retryDelay: .seconds(60)
            ),
            reportRevoked: { reports += 1 }
        )

        try await Task.sleep(for: .milliseconds(200))
        live.shutdown()

        XCTAssertEqual(reports, 0)
    }

    func testAForegroundReturnRunsTheIdentityCheck() async throws {
        let service = FakePairingService()
        let model = pairingTestModel(
            service: service,
            store: InMemoryPairingIdentityStore(confirmedIdentity: pairingTestConfirmed())
        )
        let session = AppSession(pairingModel: model, channels: nil)

        await session.scenePhaseChanged(.active, returnedToForeground: true)?.value

        XCTAssertEqual(service.checkedKeyReferences, ["confirmed-key"])
    }
}
