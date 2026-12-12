import XCTest
@testable import Subspace

/// `AppSession` is the one owner of the paired identity (REQ-09).
@MainActor
final class AppSessionTests: XCTestCase {
    /// Records each signed call and holds `servers` until the test releases it.
    private final class GatedAccount: ChannelsAccount, @unchecked Sendable {
        let gate = TestGate()
        let answer: Result<[CoreIrcServer], ServiceError>
        private let lock = NSLock()
        private var recorded: [String] = []

        init(answer: Result<[CoreIrcServer], ServiceError>) {
            self.answer = answer
        }

        var calls: [String] { lock.withLock { recorded } }

        func servers(memberID: String) async throws -> [CoreIrcServer] {
            lock.withLock { recorded.append("servers") }
            await gate.wait()
            return try answer.get()
        }

        func login(endpoint: String) async throws -> ManagedIrcLogin {
            lock.withLock { recorded.append("login \(endpoint)") }
            return ManagedIrcLogin(account: "ada", password: "fixture-password")
        }

        func forget(endpoint: String) {}
    }

    private static let server = CoreIrcServer(
        networkId: "@account.a.one", name: "One", endpoint: "ircs://one.example.com:6697",
        host: "one.example.com", port: 6697, tls: true
    )

    private func dependencies(
        _ account: any ChannelsAccount,
        core: FakeChannelsCore = FakeChannelsCore()
    ) -> LiveChannels.Dependencies {
        .init(
            makeAccount: { _ in account },
            makeClient: { core },
            connectionID: { "0123456789abcdef" },
            retryDelay: .seconds(60)
        )
    }

    /// After the state leaves `.paired(x)`, nothing created for `x` sends a request or changes
    /// observable state, even when its answers arrive after a new identity has paired.
    func testAnEndedSessionSendsNothingAndChangesNothing() async throws {
        for answer: Result<[CoreIrcServer], ServiceError> in [.success([Self.server]), .failure(.DeviceRevoked)] {
            let old = GatedAccount(answer: answer)
            let oldCore = FakeChannelsCore()
            var accounts: [any ChannelsAccount] = [old, LiveChannelsTests.Account()]
            var cores = [oldCore, FakeChannelsCore()]
            let service = FakePairingService()
            let store = InMemoryPairingIdentityStore(confirmedIdentity: pairingTestConfirmed())
            let model = pairingTestModel(service: service, store: store)
            let session = AppSession(pairingModel: model, channels: .init(
                makeAccount: { _ in accounts.removeFirst() },
                makeClient: { cores.removeFirst() },
                connectionID: { "0123456789abcdef" },
                retryDelay: .seconds(60)
            ))
            let ended = try XCTUnwrap(session.paired)
            let channels = try XCTUnwrap(ended.channels)
            await old.gate.waitForArrival()

            await model.unpair()

            guard case .unpaired = session.state else { return XCTFail("Expected unpaired, got \(session.state)") }
            XCTAssertNil(channels.service)
            XCTAssertTrue(oldCore.calls.contains("shutdown"))
            let coreCalls = oldCore.calls
            session.scenePhaseChanged(.background, returnedToForeground: false)
            session.scenePhaseChanged(.active, returnedToForeground: false)
            let next = pairingTestConfirmed(keyReference: "next-key")
            try store.saveConfirmedIdentity(next)
            model.state = .paired(next)
            XCTAssertFalse(session.paired === ended)
            await old.gate.open()
            try await Task.sleep(for: .milliseconds(200))

            XCTAssertEqual(old.calls, ["servers"], "no request after the session ends")
            XCTAssertEqual(oldCore.calls, coreCalls)
            XCTAssertTrue(oldCore.configured.isEmpty)
            XCTAssertNil(channels.service)
            XCTAssertTrue(service.checkedKeyReferences.isEmpty, "an ended session's report runs no check")
        }
    }

    func testAnUnconfirmedRevocationSignalRunsTheCheckAndKeepsTheSession() async throws {
        let account = GatedAccount(answer: .failure(.DeviceRevoked))
        await account.gate.open()
        let service = FakePairingService()
        let model = pairingTestModel(
            service: service,
            store: InMemoryPairingIdentityStore(confirmedIdentity: pairingTestConfirmed())
        )
        let session = AppSession(pairingModel: model, channels: dependencies(account))
        let paired = try XCTUnwrap(session.paired)

        for _ in 0..<100 where service.checkedKeyReferences.isEmpty { try await Task.sleep(for: .milliseconds(20)) }
        await model.checkConfirmedIdentity()

        XCTAssertEqual(service.checkedKeyReferences.first, "confirmed-key")
        XCTAssertNotNil(model.confirmedIdentity)
        XCTAssertTrue(session.paired === paired)
        XCTAssertNotNil(paired.channels?.service)
    }

    func testAConfirmedRevocationSignalEndsTheSession() async throws {
        let account = GatedAccount(answer: .failure(.DeviceRevoked))
        await account.gate.open()
        let service = FakePairingService()
        service.defaultCheckOutcome = .deviceRevoked(apiDate: nil)
        let model = pairingTestModel(
            service: service,
            store: InMemoryPairingIdentityStore(confirmedIdentity: pairingTestConfirmed())
        )
        let session = AppSession(pairingModel: model, channels: dependencies(account))

        for _ in 0..<100 where session.paired != nil { try await Task.sleep(for: .milliseconds(20)) }

        XCTAssertNil(session.paired)
        XCTAssertEqual(model.state, .unpaired(notice: PairingModel.revokedNotice))
    }

    func testANewIdentityGetsANewSession() async throws {
        let store = InMemoryPairingIdentityStore(confirmedIdentity: pairingTestConfirmed())
        let model = pairingTestModel(service: FakePairingService(), store: store)
        let session = AppSession(pairingModel: model, channels: nil)
        let first = try XCTUnwrap(session.paired)

        try store.saveConfirmedIdentity(pairingTestConfirmed(keyReference: "replacement-key"))
        model.state = .paired(pairingTestConfirmed(keyReference: "replacement-key"))

        let second = try XCTUnwrap(session.paired)
        XCTAssertNotEqual(first.id, second.id)
        XCTAssertEqual(second.identity.deviceKey.keyReference, "replacement-key")
    }
}
