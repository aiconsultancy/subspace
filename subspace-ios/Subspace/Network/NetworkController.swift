import Foundation
import Observation

@MainActor
protocol NetworkServiceProtocol: AnyObject {
    var requestedMode: NetworkMode { get }
    var effectiveMode: EffectiveNetworkMode { get }
    var nodeState: EmbeddedNodeState { get }
    var membership: EmbeddedMembership { get }
    var lastError: String? { get }
    var isLeaving: Bool { get }

    func start() async
    func refresh() async
    func selectMode(_ mode: NetworkMode) async
    func leaveTailnet() async
    func handleForeground() async
}

extension NetworkServiceProtocol {
    /// Whether the device has joined the tailnet, whether or not its node is running now.
    var isTailnetMember: Bool {
        membership == .joined
    }
}

@Observable
@MainActor
final class NetworkController: NetworkServiceProtocol {
    private let store: NetworkModeStoring
    private let embeddedNode: EmbeddedNode
    private let selector: RouteSelector
    private let pathMonitor: NetworkPathMonitoring
    private let targetsProvider: @MainActor () -> [RouteTarget]
    private let workingIrcIdsProvider: @MainActor () -> Set<String>
    private var generation: UInt64 = 0
    private var intentGeneration: UInt64 = 0
    private var changesTask: Task<Void, Never>?
    private var refreshTask: Task<Void, Never>?
    private var refreshesRunning = 0
    private var nodeChangedDuringRefresh = false
    private var lastAppliedNode: EmbeddedNodeSnapshot?
    private var isStarting = false

    private(set) var requestedMode: NetworkMode
    private(set) var effectiveMode: EffectiveNetworkMode
    private(set) var nodeState: EmbeddedNodeState
    private(set) var membership: EmbeddedMembership = .notJoined
    private(set) var isNodeJoined = false
    private(set) var lastError: String?
    private(set) var isLeaving = false
    private(set) var routes: SelectedRoutes

    init(
        store: NetworkModeStoring = UserDefaultsNetworkModeStore(),
        embeddedNode: EmbeddedNode = UnavailableEmbeddedNode(),
        prober: NetworkProbing = SystemNetworkProber(),
        pathMonitor: NetworkPathMonitoring = SystemNetworkPathMonitor(),
        probeTimeout: Duration = RouteSelector.defaultProbeTimeout,
        targetsProvider: @escaping @MainActor () -> [RouteTarget] = { [] },
        workingIrcIdsProvider: @escaping @MainActor () -> Set<String> = { [] }
    ) {
        self.store = store
        self.embeddedNode = embeddedNode
        self.selector = RouteSelector(
            embeddedNode: embeddedNode,
            prober: prober,
            probeTimeout: probeTimeout
        )
        self.pathMonitor = pathMonitor
        self.targetsProvider = targetsProvider
        self.workingIrcIdsProvider = workingIrcIdsProvider

        let initialMode = store.loadMode()
        self.requestedMode = initialMode
        self.routes = SelectedRoutes(mode: initialMode, values: [:])
        switch initialMode {
        case .automatic: self.effectiveMode = .automaticExisting
        case .existingNetwork: self.effectiveMode = .existingNetwork
        case .embedded: self.effectiveMode = .embeddedUnavailable
        }
        self.nodeState = .notJoined

        pathMonitor.start { [weak self] in
            Task { @MainActor [weak self] in
                await self?.handleNetworkPathChanged()
            }
        }
    }

    func stopMonitoring() {
        pathMonitor.stop()
        changesTask?.cancel()
        changesTask = nil
    }

    func start() async {
        guard changesTask == nil, !isStarting else { return }
        isStarting = true
        defer { isStarting = false }
        let changes = await embeddedNode.changes()
        // Listen before the first refresh, so the changes it causes by starting the node are coalesced.
        changesTask = Task { [weak self] in
            for await _ in changes {
                guard !Task.isCancelled else { return }
                await self?.handleNodeChange()
            }
        }
        // Route selection starts the node: at once in Embedded, only on a failed probe in Automatic.
        await refresh()
    }

    /// A node change never cancels a running refresh, which may be the one starting the node and
    /// causing the change. It is reconciled once that refresh settles, and only if the node differs
    /// from the state last applied.
    private func handleNodeChange() async {
        guard !isLeaving else { return }
        guard refreshesRunning == 0 else {
            nodeChangedDuringRefresh = true
            return
        }
        let current = await embeddedNode.snapshot()
        guard refreshesRunning == 0 else {
            nodeChangedDuringRefresh = true
            return
        }
        guard current != lastAppliedNode, !isLeaving else { return }
        await replaceRefresh()
    }

    /// Runs when any refresh finishes, cancelled or not: the last one to finish may be a cancelled
    /// refresh, and the change must not wait for an unrelated event.
    private func reconcileNodeChanges() {
        guard nodeChangedDuringRefresh, refreshesRunning == 0 else { return }
        nodeChangedDuringRefresh = false
        Task { [weak self] in
            await self?.handleNodeChange()
        }
    }

    func refresh() async {
        // A leave runs its own refresh once the node has left; a refresh before then could start it.
        guard !isLeaving else { return }
        await replaceRefresh()
    }

    /// Runs a refresh the controller owns, replacing any refresh still running. Cancelling the
    /// caller does not cancel the refresh; the caller still waits for it to finish.
    private func replaceRefresh() async {
        // Claim the generation now, so a replaced task that only starts later cannot claim it.
        generation &+= 1
        let expectedGeneration = generation
        refreshTask?.cancel()
        // Count the refresh before it is spawned, so a node change in between is deferred to it.
        refreshesRunning += 1
        let task = Task { [weak self] in
            guard let self else { return }
            await self.performRefresh(expectedGeneration: expectedGeneration)
            self.refreshesRunning -= 1
            self.reconcileNodeChanges()
        }
        refreshTask = task
        await task.value
    }

    /// Publishes routes only while `expectedGeneration` is still current and the task is live.
    /// Internal so tests can run a replaced refresh late.
    func performRefresh(expectedGeneration: UInt64) async {
        guard isCurrent(expectedGeneration) else { return }
        let snapshot = await embeddedNode.snapshot()
        guard isCurrent(expectedGeneration) else { return }
        let targets = targetsProvider()
        let workingIrcIds = workingIrcIdsProvider()
        var workingRoutes: [RouteTarget: SelectedRoute] = [:]
        for target in targets {
            if case .irc(let id, _, _, _) = target, workingIrcIds.contains(id), let route = routes.values[target] {
                workingRoutes[target] = route
            }
        }
        let mode = requestedMode
        let selection: RouteSelection
        do {
            selection = try await selector.selectRoutes(
                mode: mode,
                targets: targets,
                workingRoutes: workingRoutes,
                snapshot: snapshot
            )
        } catch {
            return
        }
        guard isCurrent(expectedGeneration) else { return }
        lastAppliedNode = selection.node
        nodeState = selection.node.state
        membership = selection.node.membership
        isNodeJoined = selection.node.readyEndpoint != nil
        routes = SelectedRoutes(mode: mode, values: selection.routes)
        effectiveMode = Self.effectiveMode(for: mode, routes: selection.routes, nodeReady: isNodeJoined)
        lastError = selection.startFailed ? "Could not start the embedded node." : nil
    }

    private func isCurrent(_ expectedGeneration: UInt64) -> Bool {
        !Task.isCancelled && generation == expectedGeneration
    }

    func selectMode(_ mode: NetworkMode) async {
        intentGeneration &+= 1
        let currentIntent = intentGeneration
        generation &+= 1
        refreshTask?.cancel()
        if mode == .embedded {
            let snapshot = await embeddedNode.snapshot()
            guard intentGeneration == currentIntent else { return }
            // A member whose node is stopped or failing can still choose Embedded; routing starts it.
            if snapshot.membership != .joined {
                await refresh()
                lastError = "Embedded mode is available only after joining the tailnet."
                return
            }
        }
        lastError = nil
        requestedMode = mode
        store.saveMode(mode)
        switch mode {
        case .existingNetwork:
            publishDirectRoutes()
        case .embedded:
            routes = SelectedRoutes(mode: .embedded, values: [:])
            effectiveMode = .embeddedUnavailable
        case .automatic:
            // Embedded routes stay valid while the node runs; Automatic never publishes `.unavailable`.
            let carried = routes.values.mapValues { $0 == .unavailable ? SelectedRoute.existingNetwork : $0 }
            routes = SelectedRoutes(mode: .automatic, values: carried)
            effectiveMode = Self.effectiveMode(for: .automatic, routes: carried, nodeReady: isNodeJoined)
        }
        await refresh()
    }

    func leaveTailnet() async {
        guard !isLeaving else { return }
        intentGeneration &+= 1
        generation &+= 1
        isLeaving = true
        defer { isLeaving = false }
        refreshTask?.cancel()
        do {
            try await embeddedNode.leave()
        } catch {
            await replaceRefresh()
            lastError = "Could not leave the tailnet."
            return
        }
        // The node has gone, so no choice made during the leave may keep Embedded or its routes.
        intentGeneration &+= 1
        generation &+= 1
        lastError = nil
        if requestedMode == .embedded || store.loadMode() == .embedded {
            requestedMode = .automatic
            store.saveMode(.automatic)
        }
        // With no embedded node, Automatic can only choose the existing network.
        publishDirectRoutes()
        await replaceRefresh()
    }

    func handleForeground() async {
        await refresh()
    }

    private func publishDirectRoutes() {
        var direct: [RouteTarget: SelectedRoute] = [:]
        for target in targetsProvider() {
            direct[target] = .existingNetwork
        }
        routes = SelectedRoutes(mode: requestedMode, values: direct)
        effectiveMode = Self.effectiveMode(for: requestedMode, routes: direct, nodeReady: false)
    }

    private func handleNetworkPathChanged() async {
        await refresh()
    }

    private static func effectiveMode(
        for mode: NetworkMode,
        routes: [RouteTarget: SelectedRoute],
        nodeReady: Bool
    ) -> EffectiveNetworkMode {
        switch mode {
        case .existingNetwork:
            .existingNetwork
        case .embedded where routes.isEmpty:
            nodeReady ? .embedded : .embeddedUnavailable
        case .embedded:
            routes.values.contains(where: { $0.isEmbedded }) ? .embedded : .embeddedUnavailable
        case .automatic:
            routes.values.contains(where: { $0.isEmbedded })
                ? (routes.values.contains(.existingNetwork) ? .automaticMixed : .automaticEmbedded)
                : .automaticExisting
        }
    }

}
