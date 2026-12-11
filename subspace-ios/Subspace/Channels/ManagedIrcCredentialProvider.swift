import Foundation

/// A managed IRC login: the account it was issued for and its password.
/// Never log or persist it.
struct ManagedIrcLogin: Sendable, CustomStringConvertible, CustomDebugStringConvertible, CustomReflectable {
    let account: String
    let password: String

    var description: String { "ManagedIrcLogin(account: \(account))" }
    var debugDescription: String { description }
    var customMirror: Mirror { Mirror(self, children: ["account": account]) }
}

/// Where managed IRC logins come from: the device-signed API.
protocol ManagedIrcLoginSource: Sendable {
    func login(endpoint: String) async throws -> ManagedIrcLogin
    func forget(endpoint: String)
}

/// The paired member's view of IRC through the API: their fleets' servers
/// and a managed login for each.
protocol ChannelsAccount: ManagedIrcLoginSource {
    func servers(memberID: String) async throws -> [CoreIrcServer]
}

/// Uses the paired device's signed `IssuesClient` (REQ-07).
struct DeviceChannelsAccount: ChannelsAccount {
    let issues: any IssuesClientProtocol

    func servers(memberID: String) async throws -> [CoreIrcServer] {
        let cancellation = Cancellation()
        return try await cancellableCall(onCancel: { cancellation.cancel() }) { [issues] in
            try await issues.ircServers(memberId: memberID, cancellation: cancellation)
        }
    }

    func login(endpoint: String) async throws -> ManagedIrcLogin {
        let credential = try await loadIrcCredential(api: issues, endpoint: endpoint)
        return ManagedIrcLogin(account: credential.username(), password: credential.password())
    }

    func forget(endpoint: String) {
        try? issues.forgetIrcLogin(endpoint: endpoint)
    }
}

/// Issues the SASL login for each dial of a managed network.
///
/// The core calls `issueLogin` on a blocking thread before every dial, so it
/// waits there for the API. `loginRefused` runs on a runtime worker and must
/// not block, so it only queues the forget; the next `issueLogin` waits for
/// that queue first, so it never reuses the refused login.
final class ManagedIrcCredentialProvider: IrcCredentialProvider, @unchecked Sendable {
    private let source: any ManagedIrcLoginSource
    private let connectionID: String
    private let timeout: Duration
    private let lock = NSLock()
    private var endpoints: [String: String] = [:]
    private let forgets = DispatchQueue(label: "com.example.subspace.irc-login-forget")

    init(source: any ManagedIrcLoginSource, connectionID: String, timeout: Duration = .seconds(30)) {
        self.source = source
        self.connectionID = connectionID
        self.timeout = timeout
    }

    /// Records which server a network signs in to.
    func register(networkID: String, endpoint: String) {
        lock.withLock { endpoints[networkID] = endpoint }
    }

    private func endpoint(_ networkID: String) -> String? {
        lock.withLock { endpoints[networkID] }
    }

    func issueLogin(networkId: String) throws -> IrcIssuedLogin {
        guard let endpoint = endpoint(networkId) else { throw IrcCredentialError.Unavailable }
        forgets.sync {}
        let login = try wait { [source] in try await source.login(endpoint: endpoint) }
        // The nick stays the plain account; the SASL username names this
        // installation so the server replays what this device missed.
        return IrcIssuedLogin(
            nickname: login.account,
            username: "\(login.account)@\(connectionID)",
            password: login.password
        )
    }

    func loginRefused(networkId: String) {
        guard let endpoint = endpoint(networkId) else { return }
        forgets.async { [source] in source.forget(endpoint: endpoint) }
    }

    /// Runs `operation` and blocks this (non-cooperative) thread for its
    /// result, cancelling it after `timeout`.
    private func wait<Value: Sendable>(
        _ operation: @escaping @Sendable () async throws -> Value
    ) throws -> Value {
        let result = ResultBox<Value>()
        let done = DispatchSemaphore(value: 0)
        let task = Task.detached {
            do {
                result.set(.success(try await operation()))
            } catch {
                result.set(.failure(error))
            }
            done.signal()
        }
        let seconds = Double(timeout.components.seconds) + Double(timeout.components.attoseconds) / 1e18
        guard done.wait(timeout: .now() + seconds) == .success, case .success(let value)? = result.get() else {
            task.cancel()
            throw IrcCredentialError.Unavailable
        }
        return value
    }
}

private final class ResultBox<Value: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var value: Result<Value, any Error>?

    func set(_ value: Result<Value, any Error>) {
        lock.withLock { self.value = value }
    }

    func get() -> Result<Value, any Error>? {
        lock.withLock { value }
    }
}
