import Foundation

struct Socks5Endpoint: Equatable, Sendable, CustomStringConvertible, CustomDebugStringConvertible, CustomReflectable {
    let host: String
    let port: UInt16
    let username: String
    let password: String

    var description: String {
        "Socks5Endpoint(host: \(host), port: \(port), username: ***, password: ***)"
    }

    var debugDescription: String {
        description
    }

    var customMirror: Mirror {
        Mirror(self, children: ["host": host, "port": port, "username": "***", "password": "***"])
    }
}

enum EmbeddedNodeState: Equatable, Sendable {
    case notJoined
    case joining
    case joined
    case failed(String)

    var label: String {
        switch self {
        case .notJoined:
            "Not joined"
        case .joining:
            "Joining"
        case .joined:
            "Joined"
        case .failed(let message):
            "Failed: \(message)"
        }
    }
}

enum EmbeddedMembership: Equatable, Sendable {
    case notJoined
    case joined
}

struct EmbeddedNodeSnapshot: Equatable, Sendable {
    let state: EmbeddedNodeState
    let membership: EmbeddedMembership
    let endpoint: Socks5Endpoint?

    /// The endpoint, but only while the node is joined and running.
    var readyEndpoint: Socks5Endpoint? {
        state == .joined ? endpoint : nil
    }
}

protocol EmbeddedNode: Sendable {
    func snapshot() async -> EmbeddedNodeSnapshot
    func changes() async -> AsyncStream<EmbeddedNodeSnapshot>
    /// Starts a joined node. Idempotent; returns once the node has an endpoint, or throws.
    func start() async throws
    func join(controlURL: URL, preAuthKey: String) async throws
    func leave() async throws
}

enum UnavailableEmbeddedNodeError: Error, Equatable {
    case unavailable
}

struct UnavailableEmbeddedNode: EmbeddedNode {
    func snapshot() -> EmbeddedNodeSnapshot {
        EmbeddedNodeSnapshot(state: .notJoined, membership: .notJoined, endpoint: nil)
    }

    func changes() -> AsyncStream<EmbeddedNodeSnapshot> {
        AsyncStream { $0.finish() }
    }

    func start() async throws {}

    func join(controlURL: URL, preAuthKey: String) async throws {
        throw UnavailableEmbeddedNodeError.unavailable
    }

    func leave() async {}
}

#if DEBUG
enum FakeEmbeddedNodeError: Error, LocalizedError, Equatable {
    case emptyPreAuthKey

    var errorDescription: String? {
        switch self {
        case .emptyPreAuthKey:
            "Missing pre-auth key."
        }
    }
}
actor FakeEmbeddedNode: EmbeddedNode {
    private var currentState: EmbeddedNodeState
    private var endpoint: Socks5Endpoint?
    private var membership: EmbeddedMembership
    private let membershipDefaults: UserDefaults?
    private let membershipKey = "subspace.embedded.membership"
    private let defaultEndpoint: Socks5Endpoint
    private var observers: [UUID: AsyncStream<EmbeddedNodeSnapshot>.Continuation] = [:]

    init(
        initialJoined: Bool = false,
        membershipSuiteName: String? = nil,
        endpoint: Socks5Endpoint = Socks5Endpoint(
            host: "127.0.0.1",
            port: 1080,
            username: "subspace",
            password: "fake-socks-password"
        )
    ) {
        self.defaultEndpoint = endpoint
        let membershipDefaults = membershipSuiteName.flatMap { UserDefaults(suiteName: $0) }
        let joined = initialJoined || (membershipDefaults?.bool(forKey: "subspace.embedded.membership") ?? false)
        self.membershipDefaults = membershipDefaults
        self.currentState = initialJoined ? .joined : .notJoined
        self.membership = joined ? .joined : .notJoined
        self.endpoint = initialJoined ? endpoint : nil
    }

    func snapshot() -> EmbeddedNodeSnapshot {
        EmbeddedNodeSnapshot(state: currentState, membership: membership, endpoint: endpoint)
    }

    func changes() -> AsyncStream<EmbeddedNodeSnapshot> {
        let id = UUID()
        let (stream, continuation) = AsyncStream<EmbeddedNodeSnapshot>.makeStream()
        observers[id] = continuation
        continuation.onTermination = { [weak self] _ in
            Task { await self?.removeObserver(id) }
        }
        return stream
    }

    private func removeObserver(_ id: UUID) {
        observers.removeValue(forKey: id)
    }

    private func publish() {
        let current = snapshot()
        for observer in observers.values { observer.yield(current) }
    }

    func start() async throws {
        guard membership == .joined, currentState != .joined else { return }
        currentState = .joined
        endpoint = defaultEndpoint
        publish()
    }

    func join(controlURL: URL, preAuthKey: String) async throws {
        guard !preAuthKey.isEmpty else {
            currentState = .failed("Missing pre-auth key.")
            endpoint = nil
            publish()
            throw FakeEmbeddedNodeError.emptyPreAuthKey
        }
        currentState = .joining
        publish()
        currentState = .joined
        membership = .joined
        membershipDefaults?.set(true, forKey: membershipKey)
        endpoint = defaultEndpoint
        publish()
    }

    func leave() async {
        currentState = .notJoined
        membership = .notJoined
        membershipDefaults?.set(false, forKey: membershipKey)
        endpoint = nil
        publish()
    }
}
#endif
