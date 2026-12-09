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

    var allowsEmbeddedFallback: Bool {
        switch self {
        case .unreachable(.dns), .unreachable(.connect), .unreachable(.timeout):
            true
        case .reachable, .authFailure, .certificateError, .otherFailure:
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
            race.finish(.unreachable(.timeout))
            connection.cancel()
        }
    }

    static func classifyNWError(_ error: NWError) -> ProbeOutcome {
        if case .dns = error { return .unreachable(.dns) }
        // This is a TCP-only probe. Certificate failures come from typed core failures.
        return .unreachable(.connect)
    }
}

actor RouteSelector {
    static let defaultProbeTimeout: Duration = .seconds(3)

    private let embeddedNode: EmbeddedNode
    private let prober: NetworkProbing
    private let probeTimeout: Duration
    private let sleepForTimeout: @Sendable (Duration) async throws -> Void
    private var routes: [RouteTarget: SelectedRoute] = [:]
    private var generation: UInt64 = 0
    private var selectedMode: NetworkMode = .automatic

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

    func currentRoutes() -> [RouteTarget: SelectedRoute] {
        routes
    }

    func route(for target: RouteTarget) -> SelectedRoute {
        routes[target] ?? (selectedMode == .embedded ? .unavailable : .existingNetwork)
    }

    func selectRoutes(
        mode: NetworkMode,
        targets: [RouteTarget],
        workingIrcIds: Set<String> = []
    ) async -> [RouteTarget: SelectedRoute] {
        generation &+= 1
        let current = generation
        selectedMode = mode
        switch mode {
        case .existingNetwork:
            var next: [RouteTarget: SelectedRoute] = [:]
            for target in targets {
                next[target] = .existingNetwork
            }
            if generation == current { routes = next }
            return next

        case .embedded:
            let endpoint = await embeddedNode.socksEndpoint
            var next: [RouteTarget: SelectedRoute] = [:]
            for target in targets {
                if let endpoint {
                    next[target] = .embedded(endpoint)
                } else {
                    next[target] = .unavailable
                }
            }
            if generation == current { routes = next }
            return next

        case .automatic:
            let endpoint = await embeddedNode.socksEndpoint
            var next: [RouteTarget: SelectedRoute] = [:]
            await withTaskGroup(of: (RouteTarget, SelectedRoute).self) { group in
                for target in targets {
                    if case .irc(let id, _, _, _) = target,
                       workingIrcIds.contains(id),
                       let existing = routes[target] {
                        next[target] = existing
                        continue
                    }
                    group.addTask {
                        let outcome = await self.probeWithTimeout(target)
                        if outcome.allowsEmbeddedFallback, let endpoint {
                            return (target, .embedded(endpoint))
                        }
                        return (target, .existingNetwork)
                    }
                }
                for await (target, route) in group {
                    next[target] = route
                }
            }
            if generation == current { routes = next }
            return next
        }
    }

    func handleForeground(
        mode: NetworkMode,
        targets: [RouteTarget],
        workingIrcIds: Set<String>
    ) async -> [RouteTarget: SelectedRoute] {
        await selectRoutes(mode: mode, targets: targets, workingIrcIds: workingIrcIds)
    }

    func handleNetworkPathChanged(
        mode: NetworkMode,
        targets: [RouteTarget],
        workingIrcIds: Set<String>
    ) async -> [RouteTarget: SelectedRoute] {
        await selectRoutes(mode: mode, targets: targets, workingIrcIds: workingIrcIds)
    }

    func effectiveMode(for mode: NetworkMode, isNodeJoined: Bool) -> EffectiveNetworkMode {
        switch mode {
        case .existingNetwork:
            return .existingNetwork
        case .embedded:
            return routes.values.contains(where: { $0.isEmbedded }) ? .embedded : .embeddedUnavailable
        case .automatic:
            if routes.isEmpty {
                return .automaticExisting
            }
            let hasEmbedded = routes.values.contains { $0.isEmbedded }
            let hasExisting = routes.values.contains { !$0.isEmbedded }
            if hasEmbedded && hasExisting {
                return .automaticMixed
            }
            return hasEmbedded ? .automaticEmbedded : .automaticExisting
        }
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
            race.finish(.unreachable(.timeout))
        }
    }
}
