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

struct SystemNetworkProber: NetworkProbing {
    var probeTimeout: Duration = .seconds(3)

    func probe(_ target: RouteTarget) async -> ProbeOutcome {
        switch target {
        case .api(let url):
            var request = URLRequest(url: url)
            request.httpMethod = "HEAD"
            request.timeoutInterval = 3.0
            do {
                let (_, response) = try await URLSession.shared.data(for: request)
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
        let options = NWProtocolTCP.Options()
        options.connectionTimeout = 3
        let connection = NWConnection(
            host: NWEndpoint.Host(host),
            port: port,
            using: NWParameters(tls: nil, tcp: options)
        )
        let race = ProbeRace()
        return await withTaskCancellationHandler {
            await withCheckedContinuation { continuation in
                race.install(continuation)
                connection.stateUpdateHandler = { state in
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
                connection.start(queue: DispatchQueue(label: "com.example.subspace.irc-probe"))
                race.add(Task {
                    do {
                        try await Task.sleep(for: probeTimeout)
                        race.finish(.unreachable(.timeout))
                        connection.cancel()
                    } catch {}
                })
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
    private var ircRoutes: [String: (target: RouteTarget, route: SelectedRoute)] = [:]
    private var generation: UInt64 = 0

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
        workingIrcIds: Set<String> = [],
        snapshot: EmbeddedNodeSnapshot? = nil
    ) async throws(CancellationError) -> RouteSelection {
        generation &+= 1
        let currentGeneration = generation
        var node = if let snapshot { snapshot } else { await embeddedNode.snapshot() }
        var startFailed = false
        switch mode {
        case .existingNetwork:
            var next: [RouteTarget: SelectedRoute] = [:]
            for target in targets {
                next[target] = .existingNetwork
            }
            if Task.isCancelled { throw CancellationError() }
            if generation == currentGeneration { save(next) }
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
            if generation == currentGeneration { save(next) }
            return RouteSelection(routes: next, node: node, startFailed: startFailed)

        case .automatic:
            var next: [RouteTarget: SelectedRoute] = [:]
            var outcomes: [(RouteTarget, ProbeOutcome)] = []
            let runningEndpoint = node.readyEndpoint
            await withTaskGroup(of: (RouteTarget, ProbeOutcome).self) { group in
                for target in targets {
                    if case .irc(let id, _, _, _) = target,
                       workingIrcIds.contains(id),
                       let existing = ircRoutes[id], existing.target == target {
                        switch existing.route {
                        case .embedded(let previous) where previous != runningEndpoint:
                            break
                        case .unavailable:
                            break
                        default:
                            next[target] = existing.route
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
            if generation == currentGeneration { save(next) }
            return RouteSelection(routes: next, node: node, startFailed: startFailed)
        }
    }

    /// Starts a joined node that is not running and returns the snapshot taken after `start()`,
    /// which returns once the node has an endpoint or has failed.
    private func startIfNeeded(
        _ node: EmbeddedNodeSnapshot
    ) async throws(CancellationError) -> (EmbeddedNodeSnapshot, Bool) {
        guard node.readyEndpoint == nil, node.membership == .joined else { return (node, false) }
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

    private func save(_ selected: [RouteTarget: SelectedRoute]) {
        var next: [String: (target: RouteTarget, route: SelectedRoute)] = [:]
        for (target, route) in selected {
            if case .irc(let id, _, _, _) = target {
                next[id] = (target, route)
            }
        }
        ircRoutes = next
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
