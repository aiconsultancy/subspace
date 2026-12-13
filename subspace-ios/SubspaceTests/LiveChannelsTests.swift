import SwiftUI
import XCTest
@testable import Subspace

@MainActor
final class LiveChannelsTests: XCTestCase {
    final class Account: ChannelsAccount, @unchecked Sendable {
        private let lock = NSLock()
        var servers: [CoreIrcServer] = []
        /// A login for this endpoint waits until `release()`.
        var gatedEndpoint: String?
        private var gate: CheckedContinuation<Void, Never>?
        private var released = false

        var waiting: Bool { lock.withLock { gate != nil } }

        func release() {
            let gate = lock.withLock {
                released = true
                defer { self.gate = nil }
                return self.gate
            }
            gate?.resume()
        }

        func servers(memberID: String) async throws -> [CoreIrcServer] { servers }
        func login(endpoint: String) async throws -> ManagedIrcLogin {
            if endpoint == gatedEndpoint {
                await withCheckedContinuation { continuation in
                    let resume = lock.withLock {
                        if released { return true }
                        gate = continuation
                        return false
                    }
                    if resume { continuation.resume() }
                }
            }
            return ManagedIrcLogin(account: "ada", password: "fixture-password")
        }
        func forget(endpoint: String) {}
    }

    private static func server(_ suffix: String) -> CoreIrcServer {
        CoreIrcServer(
            networkId: "@account.a.\(suffix)", name: suffix, endpoint: "ircs://\(suffix).example.com:6697",
            host: "\(suffix).example.com", port: 6697, tls: true
        )
    }

    func testGoingToTheBackgroundDuringSetupConnectsNoNetwork() async throws {
        let core = FakeChannelsCore()
        let account = Account()
        account.servers = [Self.server("one"), Self.server("two")]
        account.gatedEndpoint = Self.server("two").endpoint
        let live = LiveChannels(identity: pairingTestConfirmed(), active: true, dependencies: .init(
            makeAccount: { _ in account }, makeClient: { core }, connectionID: { "0123456789abcdef" }
        ), reportRevoked: {})
        for _ in 0..<100 where !account.waiting { try await Task.sleep(for: .milliseconds(20)) }
        XCTAssertTrue(account.waiting, "setup waits on the second server's login")
        live.scenePhaseChanged(.background)
        account.release()
        for _ in 0..<100 where core.configured.isEmpty { try await Task.sleep(for: .milliseconds(20)) }
        XCTAssertEqual(core.configured.map(\.id), ["@account.a.one", "@account.a.two"])
        XCTAssertFalse(core.configured.contains { $0.autoConnect }, "no sign-in dials in the background")
        XCTAssertFalse(core.calls.contains { $0.hasPrefix("connect") })
        live.shutdown()
    }

    func testAPairingCompletedWhileBackgroundedStillDialsOnReturn() async throws {
        let core = FakeChannelsCore()
        let account = Account()
        account.servers = [Self.server("one")]
        let store = InMemoryPairingIdentityStore()
        let model = pairingTestModel(service: FakePairingService(), store: store)
        let session = AppSession(pairingModel: model, channels: .init(
            makeAccount: { _ in account }, makeClient: { core }, connectionID: { "0123456789abcdef" }
        ))
        // The member leaves for Desktop while unpaired, then comes back paired.
        session.scenePhaseChanged(.background, returnedToForeground: false)
        session.scenePhaseChanged(.active, returnedToForeground: true)
        try store.saveConfirmedIdentity(pairingTestConfirmed())
        model.state = .paired(pairingTestConfirmed())
        for _ in 0..<100 where core.configured.isEmpty { try await Task.sleep(for: .milliseconds(20)) }

        let config = try XCTUnwrap(core.configured.first)
        XCTAssertTrue(config.autoConnect, "the foreground return is recorded even while unpaired")
        session.paired?.shutdown()
    }

    func testAConfirmedIdentityConfiguresEachTLSServerAndFollowsTheApp() async throws {
        let core = FakeChannelsCore()
        let account = Account()
        account.servers = [
            CoreIrcServer(networkId: "@account.a.b", name: "Aurora", endpoint: "ircs://irc.example.com:6697", host: "irc.example.com", port: 6697, tls: true),
            CoreIrcServer(networkId: "@account.a.c", name: "Local", endpoint: "irc://127.0.0.1:6667", host: "127.0.0.1", port: 6667, tls: false),
        ]
        let live = LiveChannels(identity: pairingTestConfirmed(), active: true, dependencies: .init(
            makeAccount: { _ in account }, makeClient: { core }, connectionID: { "0123456789abcdef" }
        ), reportRevoked: {})
        XCTAssertNotNil(live.service)
        XCTAssertNotNil(core.provider)
        for _ in 0..<100 where core.configured.isEmpty { try await Task.sleep(for: .milliseconds(20)) }
        let config = try XCTUnwrap(core.configured.first)
        XCTAssertEqual(core.configured.count, 1, "a sign-in is only sent over TLS")
        XCTAssertEqual(config.id, "@account.a.b")
        XCTAssertEqual(config.nickname, "ada")
        XCTAssertTrue(config.sasl && config.tls && config.autoConnect)
        XCTAssertEqual(config.path, .existingNetwork)

        // A passing interruption, such as Control Centre, keeps the connection.
        live.scenePhaseChanged(.inactive)
        XCTAssertFalse(core.calls.contains { $0.hasPrefix("disconnect") })
        live.scenePhaseChanged(.background)
        XCTAssertTrue(core.calls.contains("disconnect @account.a.b"))
        live.scenePhaseChanged(.inactive)
        XCTAssertFalse(core.calls.contains("connect @account.a.b"))
        live.scenePhaseChanged(.active)
        XCTAssertTrue(core.calls.contains("connect @account.a.b"))

        live.shutdown()
        XCTAssertNil(live.service)
        XCTAssertTrue(core.calls.contains("shutdown"))
        XCTAssertNil(core.provider)
    }
}
