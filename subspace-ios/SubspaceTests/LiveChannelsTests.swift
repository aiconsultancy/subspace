import XCTest
@testable import Subspace

@MainActor
final class LiveChannelsTests: XCTestCase {
    final class Account: ChannelsAccount, @unchecked Sendable {
        var servers: [CoreIrcServer] = []
        func servers(memberID: String) async throws -> [CoreIrcServer] { servers }
        func login(endpoint: String) async throws -> ManagedIrcLogin {
            ManagedIrcLogin(account: "ada", password: "fixture-password")
        }
        func forget(endpoint: String) {}
    }

    func testAConfirmedIdentityConfiguresEachTLSServerAndFollowsTheApp() async throws {
        let core = FakeChannelsCore()
        let account = Account()
        account.servers = [
            CoreIrcServer(networkId: "@account.a.b", name: "Aurora", endpoint: "ircs://irc.example.com:6697", host: "irc.example.com", port: 6697, tls: true),
            CoreIrcServer(networkId: "@account.a.c", name: "Local", endpoint: "irc://127.0.0.1:6667", host: "127.0.0.1", port: 6667, tls: false),
        ]
        let live = LiveChannels(dependencies: .init(
            makeAccount: { _ in account }, makeClient: { core }, connectionID: { "0123456789abcdef" }
        ))
        live.update(identity: pairingTestConfirmed())
        XCTAssertNotNil(live.service)
        XCTAssertNotNil(core.provider)
        for _ in 0..<100 where core.configured.isEmpty { try await Task.sleep(for: .milliseconds(20)) }
        let config = try XCTUnwrap(core.configured.first)
        XCTAssertEqual(core.configured.count, 1, "a sign-in is only sent over TLS")
        XCTAssertEqual(config.id, "@account.a.b")
        XCTAssertEqual(config.nickname, "ada")
        XCTAssertTrue(config.sasl && config.tls && config.autoConnect)
        XCTAssertEqual(config.path, .existingNetwork)

        live.setActive(false)
        live.setActive(true)
        XCTAssertTrue(core.calls.contains("disconnect @account.a.b"))
        XCTAssertTrue(core.calls.contains("connect @account.a.b"))

        live.update(identity: nil)
        XCTAssertNil(live.service)
        XCTAssertTrue(core.calls.contains("shutdown"))
        XCTAssertNil(core.provider)
    }
}
