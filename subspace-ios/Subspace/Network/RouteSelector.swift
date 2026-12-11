import Foundation
import Network

enum RouteTarget: Hashable, Sendable {
    case api(URL)
    case irc(id: String, host: String, port: UInt16, tls: Bool)
}

enum UnreachableReason: Equatable, Sendable {
    case dns
    case connect
    case timeout
}

enum ProbeOutcome: Equatable, Sendable {
    case reachable
    case unreachable(UnreachableReason)
    case authFailure
    case certificateError
    case otherFailure(String)
    case cancelled

    var allowsEmbeddedFallback: Bool {
        switch self {
        case .unreachable(.dns), .unreachable(.connect), .unreachable(.timeout):
            true
        case .reachable, .authFailure, .certificateError, .otherFailure, .cancelled:
            false
        }
    }
}

protocol NetworkProbing: Sendable {
    func probe(_ target: RouteTarget) async -> ProbeOutcome
}

private final class ProbeRace: @unchecked Sendable {
    private let lock = NSLock()
    private var outcome: ProbeOutcome?
    private var continuation: CheckedContinuation<ProbeOutcome, Never>?
    private var tasks: [Task<Void, Never>] = []

    func install(_ continuation: CheckedContinuation<ProbeOutcome, Never>) {
        lock.lock()
        if let outcome {
            lock.unlock()
            continuation.resume(returning: outcome)
        } else {
            self.continuation = continuation
            lock.unlock()
        }
    }

    func add(_ task: Task<Void, Never>) {
        lock.lock()
        if outcome != nil {
            lock.unlock()
            task.cancel()
        } else {
            tasks.append(task)
            lock.unlock()
        }
    }

    func finish(_ result: ProbeOutcome) {
        lock.lock()
        guard outcome == nil else {
            lock.unlock()
            return
        }
        outcome = result
        let continuation = self.continuation
        self.continuation = nil
        let tasks = self.tasks
        self.tasks = []
        lock.unlock()
        tasks.forEach { $0.cancel() }
        continuation?.resume(returning: result)
    }
}

protocol NetworkPathMonitoring: Sendable {
    func start(onChange: @escaping @Sendable () -> Void)
    func stop()
}

final class SystemNetworkPathMonitor: NetworkPathMonitoring, @unchecked Sendable {
    private let lock = NSLock()
    private var monitor: NWPathMonitor?
    private var hasReceivedInitial = false
    private let queue = DispatchQueue(label: "com.example.subspace.network-path-monitor")

    func start(onChange: @escaping @Sendable () -> Void) {
        lock.lock()
        defer { lock.unlock() }
        monitor?.cancel()
        hasReceivedInitial = false
        let next = NWPathMonitor()
        next.pathUpdateHandler = { [weak self] _ in
            guard let self else { return }
            let shouldNotify = self.consumePathUpdate()
            if shouldNotify {
                onChange()
            }
        }
        next.start(queue: queue)
        monitor = next
    }

    func stop() {
        lock.lock()
        let current = monitor
        monitor = nil
        hasReceivedInitial = false
        lock.unlock()
        current?.cancel()
    }

    private func consumePathUpdate() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        if !hasReceivedInitial {
            hasReceivedInitial = true
            return false
        }
        return true
    }
}

/// The TCP connection an IRC probe opens, so tests can script its states without a network.
struct TCPProbeConnection: Sendable {
    let start: @Sendable (_ onState: @escaping @Sendable (NWConnection.State) -> Void) -> Void
    let cancel: @Sendable () -> Void

    static func network(host: String, port: NWEndpoint.Port, timeout: Duration) -> TCPProbeConnection {
        let options = NWProtocolTCP.Options()
        options.connectionTimeout = max(1, Int(timeout.components.seconds))
        let connection = NWConnection(
            host: NWEndpoint.Host(host),
            port: port,
            using: NWParameters(tls: nil, tcp: options)
        )
        return TCPProbeConnection(
            start: { onState in
                connection.stateUpdateHandler = { onState($0) }
                connection.start(queue: DispatchQueue(label: "com.example.subspace.irc-probe"))
            },
            cancel: { connection.cancel() }
        )
    }
}

/// Reports a redirect as the server's answer instead of following it to another host.
final class NoRedirectSessionDelegate: NSObject, URLSessionTaskDelegate, Sendable {
    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest
    ) async -> URLRequest? {
        nil
    }
}

struct SystemNetworkProber: NetworkProbing {
    /// Keeps no cookies, cache or credentials between probes.
    static let probeSession: URLSession = {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpCookieStorage = nil
        configuration.urlCache = nil
        configuration.urlCredentialStorage = nil
        return URLSession(configuration: configuration, delegate: NoRedirectSessionDelegate(), delegateQueue: nil)
    }()

    var probeTimeout: Duration = .seconds(3)
    var makeConnection: @Sendable (String, NWEndpoint.Port, Duration) -> TCPProbeConnection = TCPProbeConnection.network

    func makeRequest(for url: URL) -> URLRequest {
        var request = URLRequest(url: url)
        request.httpMethod = "HEAD"
        let seconds = probeTimeout.components
        request.timeoutInterval = Double(seconds.seconds) + Double(seconds.attoseconds) / 1e18
        return request
    }

    func probe(_ target: RouteTarget) async -> ProbeOutcome {
        switch target {
        case .api(let url):
            do {
                let (_, response) = try await Self.probeSession.data(for: makeRequest(for: url))
                if let http = response as? HTTPURLResponse,
                   http.statusCode == 401 || http.statusCode == 403 {
                    return .authFailure
                }
                return .reachable
            } catch let error as URLError {
                return Self.classifyURLError(error)
            } catch {
                return .otherFailure(error.localizedDescription)
            }
        case .irc(_, let host, let port, _):
            guard let nwPort = NWEndpoint.Port(rawValue: port) else {
                return .otherFailure("Invalid IRC port")
            }
            return await probeTCP(host: host, port: nwPort)
        }
    }

    static func classifyURLError(_ error: URLError) -> ProbeOutcome {
        switch error.code {
        case .cancelled:
            .cancelled
        case .timedOut:
            .unreachable(.timeout)
        case .cannotFindHost, .dnsLookupFailed:
            .unreachable(.dns)
        case .cannotConnectToHost, .notConnectedToInternet:
            .unreachable(.connect)
        case .serverCertificateHasBadDate,
             .serverCertificateUntrusted,
             .serverCertificateHasUnknownRoot,
             .serverCertificateNotYetValid,
             .clientCertificateRejected,
             .clientCertificateRequired,
             .secureConnectionFailed:
            .certificateError
        case .userAuthenticationRequired:
            .authFailure
        default:
            .otherFailure(error.localizedDescription)
        }
    }

    private func probeTCP(host: String, port: NWEndpoint.Port) async -> ProbeOutcome {
        let connection = makeConnection(host, port, probeTimeout)
        let race = ProbeRace()
        return await withTaskCancellationHandler {
            await withCheckedContinuation { continuation in
                race.install(continuation)
                race.add(Task {
                    do {
                        try await Task.sleep(for: probeTimeout)
                        race.finish(.unreachable(.timeout))
                        connection.cancel()
                    } catch {}
                })
                connection.start { state in
                    switch state {
                    case .ready:
                        race.finish(.reachable)
                        connection.cancel()
                    case .waiting(let error), .failed(let error):
                        race.finish(Self.classifyNWError(error))
                        connection.cancel()
                    case .cancelled:
                        race.finish(.unreachable(.connect))
                    default:
                        break
                    }
                }
            }
        } onCancel: {
            race.finish(.cancelled)
            connection.cancel()
        }
    }

    static func classifyNWError(_ error: NWError) -> ProbeOutcome {
        if case .dns = error { return .unreachable(.dns) }
        // This is a TCP-only probe. Certificate failures come from typed core failures.
        return .unreachable(.connect)
    }
}

struct RouteSelection: Sendable {
    let routes: [RouteTarget: SelectedRoute]
    /// The node state the routes were chosen from, taken after any start.
    let node: EmbeddedNodeSnapshot
    let startFailed: Bool
}

actor RouteSelector {
    static let defaultProbeTimeout: Duration = .seconds(3)

    private let embeddedNode: EmbeddedNode
    private let prober: NetworkProbing
    private let probeTimeout: Duration
    private let sleepForTimeout: @Sendable (Duration) async throws -> Void

    init(
        embeddedNode: EmbeddedNode,
        prober: NetworkProbing,
        probeTimeout: Duration = RouteSelector.defaultProbeTimeout,
        sleepForTimeout: @escaping @Sendable (Duration) async throws -> Void = { duration in
            try await Task.sleep(for: duration)
        }
    ) {
        self.embeddedNode = embeddedNode
        self.prober = prober
        self.probeTimeout = probeTimeout
        self.sleepForTimeout = sleepForTimeout
    }

    func selectRoutes(
        mode: NetworkMode,
        targets: [RouteTarget],
        workingRoutes: [RouteTarget: SelectedRoute] = [:],
        snapshot: EmbeddedNodeSnapshot? = nil
    ) async throws(CancellationError) -> RouteSelection {
        var node = if let snapshot { snapshot } else { await embeddedNode.snapshot() }
        var startFailed = false
        switch mode {
        case .existingNetwork:
            var next: [RouteTarget: SelectedRoute] = [:]
            for target in targets {
                next[target] = .existingNetwork
            }
            if Task.isCancelled { throw CancellationError() }
            return RouteSelection(routes: next, node: node, startFailed: false)

        case .embedded:
            (node, startFailed) = try await startIfNeeded(node)
            let endpoint = node.readyEndpoint
            var next: [RouteTarget: SelectedRoute] = [:]
            for target in targets {
                if let endpoint {
                    next[target] = .embedded(endpoint)
                } else {
                    next[target] = .unavailable
                }
            }
            if Task.isCancelled { throw CancellationError() }
            return RouteSelection(routes: next, node: node, startFailed: startFailed)

        case .automatic:
            var next: [RouteTarget: SelectedRoute] = [:]
            var outcomes: [(RouteTarget, ProbeOutcome)] = []
            let runningEndpoint = node.readyEndpoint
            await withTaskGroup(of: (RouteTarget, ProbeOutcome).self) { group in
                for target in targets {
                    // A working IRC connection keeps the route it already uses.
                    if case .irc = target, let existing = workingRoutes[target] {
                        switch existing {
                        case .embedded(let previous) where previous != runningEndpoint:
                            break
                        case .unavailable:
                            break
                        default:
                            next[target] = existing
                            continue
                        }
                    }
                    group.addTask {
                        (target, await self.probeWithTimeout(target))
                    }
                }
                for await result in group {
                    outcomes.append(result)
                }
            }
            if Task.isCancelled || outcomes.contains(where: { $0.1 == .cancelled }) {
                throw CancellationError()
            }
            // The node starts only once a server cannot be reached over ordinary networking.
            if outcomes.contains(where: { $0.1.allowsEmbeddedFallback }) {
                (node, startFailed) = try await startIfNeeded(node)
            }
            let endpoint = node.readyEndpoint
            for (target, outcome) in outcomes {
                if outcome.allowsEmbeddedFallback, let endpoint {
                    next[target] = .embedded(endpoint)
                } else {
                    next[target] = .existingNetwork
                }
            }
            return RouteSelection(routes: next, node: node, startFailed: startFailed)
        }
    }

    /// Starts a joined node that is not running and returns the snapshot taken after `start()`,
    /// which returns once the node has an endpoint or has failed.
    private func startIfNeeded(
        _ node: EmbeddedNodeSnapshot
    ) async throws(CancellationError) -> (EmbeddedNodeSnapshot, Bool) {
        guard node.readyEndpoint == nil, node.membership == .joined else { return (node, false) }
        // A superseded selection must not start the node after the mode changed or a leave began.
        if Task.isCancelled { throw CancellationError() }
        var failed = false
        do {
            try await embeddedNode.start()
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            failed = true
        }
        if Task.isCancelled { throw CancellationError() }
        return (await embeddedNode.snapshot(), failed)
    }

    private func probeWithTimeout(_ target: RouteTarget) async -> ProbeOutcome {
        let prober = self.prober
        let timeout = self.probeTimeout
        let sleep = self.sleepForTimeout
        let race = ProbeRace()
        return await withTaskCancellationHandler {
            await withCheckedContinuation { continuation in
                race.install(continuation)
                race.add(Task {
                    race.finish(await prober.probe(target))
                })
                race.add(Task {
                    do {
                        try await sleep(timeout)
                        race.finish(.unreachable(.timeout))
                    } catch {}
                })
            }
        } onCancel: {
            race.finish(.cancelled)
        }
    }
}
