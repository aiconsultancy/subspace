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

protocol EmbeddedNode: AnyObject, Sendable {
    var isJoined: Bool { get async }
    var state: EmbeddedNodeState { get async }
    var socksEndpoint: Socks5Endpoint? { get async }
    func join(controlURL: URL, preAuthKey: String) async throws
    func leave() async
}

enum FakeEmbeddedNodeError: Error, LocalizedError, Equatable {
    case emptyPreAuthKey
    case simulatedFailure(String)

    var errorDescription: String? {
        switch self {
        case .emptyPreAuthKey:
            "Missing pre-auth key."
        case .simulatedFailure(let message):
            message
        }
    }
}

actor FakeEmbeddedNode: EmbeddedNode {
    private var currentState: EmbeddedNodeState
    private var endpoint: Socks5Endpoint?
    private let defaultEndpoint: Socks5Endpoint
    private var nextJoinError: FakeEmbeddedNodeError?
    private(set) var joinedControlURLs: [URL] = []
    private(set) var leaveCount = 0

    init(
        initialJoined: Bool = false,
        endpoint: Socks5Endpoint = Socks5Endpoint(
            host: "127.0.0.1",
            port: 1080,
            username: "subspace",
            password: "fake-socks-password"
        ),
        joinError: FakeEmbeddedNodeError? = nil
    ) {
        self.defaultEndpoint = endpoint
        self.currentState = initialJoined ? .joined : .notJoined
        self.endpoint = initialJoined ? endpoint : nil
        self.nextJoinError = joinError
    }

    var isJoined: Bool {
        currentState == .joined && endpoint != nil
    }

    var state: EmbeddedNodeState {
        currentState
    }

    var socksEndpoint: Socks5Endpoint? {
        guard currentState == .joined else { return nil }
        return endpoint
    }

    func setJoinError(_ error: FakeEmbeddedNodeError?) {
        nextJoinError = error
    }

    func join(controlURL: URL, preAuthKey: String) async throws {
        guard !preAuthKey.isEmpty else {
            currentState = .failed("Missing pre-auth key.")
            endpoint = nil
            throw FakeEmbeddedNodeError.emptyPreAuthKey
        }
        currentState = .joining
        joinedControlURLs.append(controlURL)
        if let error = nextJoinError {
            currentState = .failed(error.localizedDescription)
            endpoint = nil
            throw error
        }
        currentState = .joined
        endpoint = defaultEndpoint
    }

    func leave() async {
        leaveCount += 1
        currentState = .notJoined
        endpoint = nil
    }
}
