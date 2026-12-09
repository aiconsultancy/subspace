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
                return classifyURLError(error)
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

    private func classifyURLError(_ error: URLError) -> ProbeOutcome {
        switch error.code {
        case .timedOut:
            .unreachable(.timeout)
        case .cannotFindHost, .dnsLookupFailed:
            .unreachable(.dns)
        case .cannotConnectToHost, .networkConnectionLost, .notConnectedToInternet:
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
        await withCheckedContinuation { continuation in
            final class ResumeGuard: @unchecked Sendable {
                private let lock = NSLock()
                private var resumed = false
                func resumeOnce(_ block: () -> Void) {
                    lock.lock()
                    defer { lock.unlock() }
                    guard !resumed else { return }
                    resumed = true
                    block()
                }
            }

            let guarder = ResumeGuard()
            let connection = NWConnection(
                host: NWEndpoint.Host(host),
                port: port,
                using: .tcp
            )
            connection.stateUpdateHandler = { state in
                switch state {
                case .ready:
                    guarder.resumeOnce {
                        connection.cancel()
                        continuation.resume(returning: .reachable)
                    }
                case .waiting(let error), .failed(let error):
                    guarder.resumeOnce {
                        connection.cancel()
                        switch error {
                        case .dns:
                            continuation.resume(returning: .unreachable(.dns))
                        case .tls:
                            continuation.resume(returning: .certificateError)
                        default:
                            continuation.resume(returning: .unreachable(.connect))
                        }
                    }
                case .cancelled:
                    guarder.resumeOnce {
                        continuation.resume(returning: .unreachable(.connect))
                    }
                default:
                    break
                }
            }
            connection.start(queue: DispatchQueue(label: "com.example.subspace.irc-probe"))
        }
    }
}

actor RouteSelector {
    static let defaultProbeTimeout: Duration = .seconds(3)

    private let embeddedNode: EmbeddedNode
    private let prober: NetworkProbing
    private let probeTimeout: Duration
    private let sleepForTimeout: @Sendable (Duration) async throws -> Void
    private var routes: [RouteTarget: SelectedRoute] = [:]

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
        routes[target] ?? .existingNetwork
    }

    func selectRoutes(
        mode: NetworkMode,
        targets: [RouteTarget],
        workingIrcIds: Set<String> = []
    ) async -> [RouteTarget: SelectedRoute] {
        switch mode {
        case .existingNetwork:
            var next: [RouteTarget: SelectedRoute] = [:]
            for target in targets {
                next[target] = .existingNetwork
            }
            routes = next
            return next

        case .embedded:
            let endpoint = await embeddedNode.socksEndpoint
            var next: [RouteTarget: SelectedRoute] = [:]
            for target in targets {
                if let endpoint {
                    next[target] = .embedded(endpoint)
                } else {
                    next[target] = .existingNetwork
                }
            }
            routes = next
            return next

        case .automatic:
            let endpoint = await embeddedNode.socksEndpoint
            var next: [RouteTarget: SelectedRoute] = [:]
            for target in targets {
                if case .irc(let id, _, _, _) = target,
                   workingIrcIds.contains(id),
                   let existing = routes[target] {
                    next[target] = existing
                    continue
                }
                let outcome = await probeWithTimeout(target)
                if outcome.allowsEmbeddedFallback, let endpoint {
                    next[target] = .embedded(endpoint)
                } else {
                    next[target] = .existingNetwork
                }
            }
            routes = next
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
            return isNodeJoined ? .embedded : .existingNetwork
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
        return await withTaskGroup(of: ProbeOutcome.self) { group in
            group.addTask {
                await prober.probe(target)
            }
            group.addTask {
                do {
                    try await sleep(timeout)
                    return .unreachable(.timeout)
                } catch {
                    return .unreachable(.timeout)
                }
            }
            let first = await group.next() ?? .unreachable(.timeout)
            group.cancelAll()
            return first
        }
    }
}
