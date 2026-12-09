import Foundation
import Observation
import SwiftUI

@MainActor
protocol NetworkServiceProtocol: AnyObject {
    var requestedMode: NetworkMode { get }
    var effectiveMode: EffectiveNetworkMode { get }
    var nodeState: EmbeddedNodeState { get }
    var isNodeJoined: Bool { get }
    var lastError: String? { get }

    func refresh() async
    func selectMode(_ mode: NetworkMode) async
    func leaveTailnet() async
    func handleScenePhase(_ phase: ScenePhase) async
    func route(for target: RouteTarget) -> SelectedRoute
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

    private(set) var requestedMode: NetworkMode
    private(set) var effectiveMode: EffectiveNetworkMode
    private(set) var nodeState: EmbeddedNodeState
    private(set) var isNodeJoined = false
    private(set) var lastError: String?
    private(set) var routes: [RouteTarget: SelectedRoute] = [:]

    init(
        store: NetworkModeStoring = UserDefaultsNetworkModeStore(),
        embeddedNode: EmbeddedNode = FakeEmbeddedNode(),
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
        self.effectiveMode = initialMode == .existingNetwork ? .existingNetwork : .automaticExisting
        self.nodeState = .notJoined

        pathMonitor.start { [weak self] in
            Task { @MainActor [weak self] in
                await self?.handleNetworkPathChanged()
            }
        }
    }

    func stopMonitoring() {
        pathMonitor.stop()
    }

    func refresh() async {
        await syncNodeState()
        let targets = targetsProvider()
        let workingIrcIds = workingIrcIdsProvider()
        routes = await selector.selectRoutes(
            mode: requestedMode,
            targets: targets,
            workingIrcIds: workingIrcIds
        )
        effectiveMode = await selector.effectiveMode(for: requestedMode, isNodeJoined: isNodeJoined)
    }

    func selectMode(_ mode: NetworkMode) async {
        await syncNodeState()
        if mode == .embedded && !isNodeJoined {
            lastError = "Embedded mode is available only after joining the tailnet."
            return
        }
        lastError = nil
        requestedMode = mode
        store.saveMode(mode)
        await refresh()
    }

    func leaveTailnet() async {
        await embeddedNode.leave()
        lastError = nil
        await syncNodeState()
        if requestedMode == .embedded {
            requestedMode = .automatic
            store.saveMode(.automatic)
        }
        await refresh()
    }

    func handleScenePhase(_ phase: ScenePhase) async {
        guard phase == .active else { return }
        await syncNodeState()
        let targets = targetsProvider()
        let workingIrcIds = workingIrcIdsProvider()
        routes = await selector.handleForeground(
            mode: requestedMode,
            targets: targets,
            workingIrcIds: workingIrcIds
        )
        effectiveMode = await selector.effectiveMode(for: requestedMode, isNodeJoined: isNodeJoined)
    }

    func route(for target: RouteTarget) -> SelectedRoute {
        routes[target] ?? .existingNetwork
    }

    private func handleNetworkPathChanged() async {
        await syncNodeState()
        let targets = targetsProvider()
        let workingIrcIds = workingIrcIdsProvider()
        routes = await selector.handleNetworkPathChanged(
            mode: requestedMode,
            targets: targets,
            workingIrcIds: workingIrcIds
        )
        effectiveMode = await selector.effectiveMode(for: requestedMode, isNodeJoined: isNodeJoined)
    }

    private func syncNodeState() async {
        nodeState = await embeddedNode.state
        isNodeJoined = await embeddedNode.isJoined
        if requestedMode == .embedded && !isNodeJoined {
            requestedMode = .automatic
            store.saveMode(.automatic)
        }
    }
}
