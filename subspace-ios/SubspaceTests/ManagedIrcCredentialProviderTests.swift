import XCTest
@testable import Subspace

final class ManagedIrcCredentialProviderTests: XCTestCase {
    final class Source: ManagedIrcLoginSource, @unchecked Sendable {
        let lock = NSLock()
        var events: [String] = []
        var forgetGate: DispatchSemaphore?
        var hang = false

        func login(endpoint: String) async throws -> ManagedIrcLogin {
            if hang { try await Task.sleep(for: .seconds(60)) }
            lock.withLock { events.append("login \(endpoint)") }
            return ManagedIrcLogin(account: "ada", password: "fixture-password")
        }

        func forget(endpoint: String) {
            forgetGate?.wait()
            lock.withLock { events.append("forget \(endpoint)") }
        }
    }

    private let endpoint = "ircs://irc.example.com:6697"

    /// Calls `issueLogin` from a low-priority thread, as the core's blocking pool does.
    private func issue(_ provider: ManagedIrcCredentialProvider, _ network: String) -> Result<IrcIssuedLogin, any Error> {
        let done = expectation(description: "issued")
        nonisolated(unsafe) var result: Result<IrcIssuedLogin, any Error>?
        DispatchQueue.global(qos: .utility).async {
            result = Result { try provider.issueLogin(networkId: network) }
            done.fulfill()
        }
        wait(for: [done], timeout: 5)
        return result ?? .failure(IrcCredentialError.Unavailable)
    }

    func testIssuesTheAccountLoginForThisInstallation() throws {
        let source = Source()
        let provider = ManagedIrcCredentialProvider(source: source, connectionID: "0123456789abcdef")
        provider.register(networkID: "net", endpoint: endpoint)
        let login = try issue(provider, "net").get()
        XCTAssertEqual(login.nickname, "ada")
        XCTAssertEqual(login.username, "ada@0123456789abcdef")
        XCTAssertEqual(login.password, "fixture-password")
        XCTAssertFalse(String(describing: ManagedIrcLogin(account: "ada", password: "fixture-password")).contains("fixture-password"))
        XCTAssertThrowsError(try issue(provider, "other").get())
    }

    func testARefusalForgetsWithoutBlockingAndBeforeTheNextLogin() throws {
        let source = Source()
        let gate = DispatchSemaphore(value: 0)
        source.forgetGate = gate
        let provider = ManagedIrcCredentialProvider(source: source, connectionID: "0123456789abcdef")
        provider.register(networkID: "net", endpoint: endpoint)
        let started = Date()
        provider.loginRefused(networkId: "net")
        XCTAssertLessThan(Date().timeIntervalSince(started), 0.5, "the runtime worker is not blocked")
        let issued = expectation(description: "issued")
        DispatchQueue.global(qos: .utility).async {
            _ = try? provider.issueLogin(networkId: "net")
            issued.fulfill()
        }
        Thread.sleep(forTimeInterval: 0.2)
        XCTAssertEqual(source.lock.withLock { source.events }, [], "the login waits for the forget")
        gate.signal()
        wait(for: [issued], timeout: 5)
        XCTAssertEqual(source.lock.withLock { source.events }, ["forget \(endpoint)", "login \(endpoint)"])
    }

    func testASlowAPIIsUnavailableAfterTheTimeout() {
        let source = Source()
        source.hang = true
        let provider = ManagedIrcCredentialProvider(source: source, connectionID: "0123456789abcdef", timeout: .milliseconds(100))
        provider.register(networkID: "net", endpoint: endpoint)
        XCTAssertThrowsError(try issue(provider, "net").get())
    }

    func testTheConnectionIDIsMadeOnceAndKept() throws {
        let backing = FakeKeychainBacking()
        let first = try IrcConnectionID.loadOrCreate(backing: backing, service: "test")
        XCTAssertTrue(IrcConnectionID.isValid(first))
        XCTAssertEqual(try IrcConnectionID.loadOrCreate(backing: backing, service: "test"), first)
        backing.setRaw(Data("not-an-id".utf8), account: IrcConnectionID.account)
        let replaced = try IrcConnectionID.loadOrCreate(backing: backing, service: "test")
        XCTAssertTrue(IrcConnectionID.isValid(replaced))
        XCTAssertFalse(IrcConnectionID.isValid("0123456789ABCDEF"))
    }
}
