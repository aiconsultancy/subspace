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
            dependencies: .init(
                makeAccount: { _ in RevokedAccount() },
                makeClient: { core },
                connectionID: { "0123456789abcdef" },
                retryDelay: .seconds(60)
            ),
            onDeviceRevokedSignal: { reports += 1 }
        )

        live.update(identity: pairingTestConfirmed())
        for _ in 0..<100 where reports == 0 { try await Task.sleep(for: .milliseconds(20)) }
        live.update(identity: nil)

        XCTAssertEqual(reports, 1)
    }

    func testIssuesReportsARevocationAndClearsOnlyItsOwnState() async throws {
        var reports = 0
        let viewModel = IssuesListViewModel(
            service: FakeIssuesService.sample(),
            onDeviceRevokedSignal: { reports += 1 }
        )

        viewModel.handleDeviceRevoked()

        XCTAssertEqual(reports, 1)
        XCTAssertEqual(viewModel.status, .failed(.deviceRevoked))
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

        await model.restoreOnLaunch()
        guard case .storageError = model.state else {
            return XCTFail("Expected storage error, got \(model.state)")
        }
        XCTAssertTrue(service.checkedKeyReferences.isEmpty)

        store.failConfirmedRead = false
        await model.retryStorage()

        XCTAssertEqual(service.checkedKeyReferences, ["confirmed-key"])
        XCTAssertEqual(model.state, .unpaired(notice: PairingModel.revokedNotice))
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
        let live = LiveChannels(dependencies: .init(
            makeAccount: { _ in
                accountsMade += 1
                return LiveChannelsTests.Account()
            },
            makeClient: { FakeChannelsCore() },
            connectionID: { "0123456789abcdef" }
        ))
        let lifecycle = IdentityLifecycle(pairingModel: model, liveChannels: live)

        let launching = Task { await lifecycle.launch() }
        await gate.waitForArrival()

        XCTAssertEqual(accountsMade, 1, "Channels starts without waiting for the launch check")
        XCTAssertNotNil(live.service)
        await gate.open()
        await launching.value
        live.update(identity: nil)
    }

    func testARevocationFoundByTheCheckStopsChannels() async throws {
        let service = FakePairingService()
        service.defaultCheckOutcome = .deviceRevoked(apiDate: nil)
        let model = pairingTestModel(
            service: service,
            store: InMemoryPairingIdentityStore(confirmedIdentity: pairingTestConfirmed())
        )
        let live = LiveChannels(dependencies: .init(
            makeAccount: { _ in LiveChannelsTests.Account() },
            makeClient: { FakeChannelsCore() },
            connectionID: { "0123456789abcdef" }
        ))
        let lifecycle = IdentityLifecycle(pairingModel: model, liveChannels: live)

        await lifecycle.launch()
        lifecycle.syncChannels()

        XCTAssertNil(model.confirmedIdentity)
        XCTAssertNil(live.service)
    }

    func testAForegroundReturnRunsTheIdentityCheck() async throws {
        let service = FakePairingService()
        let model = pairingTestModel(
            service: service,
            store: InMemoryPairingIdentityStore(confirmedIdentity: pairingTestConfirmed())
        )
        let lifecycle = IdentityLifecycle(pairingModel: model, liveChannels: nil)

        await lifecycle.foregroundReturned().value

        XCTAssertEqual(service.checkedKeyReferences, ["confirmed-key"])
    }
}
