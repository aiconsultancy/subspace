import Foundation

enum NetworkMode: String, CaseIterable, Identifiable, Codable, Sendable {
    case automatic
    case existingNetwork
    case embedded

    var id: String { rawValue }

    var title: String {
        switch self {
        case .automatic:
            "Automatic"
        case .existingNetwork:
            "Existing network"
        case .embedded:
            "Embedded"
        }
    }

    var explanation: String {
        switch self {
        case .automatic:
            "Tries ordinary networking first with a 3-second timeout and uses the embedded node only when a server cannot be reached."
        case .existingNetwork:
            "Uses ordinary system networking only, such as Wi-Fi, cellular, or an active VPN."
        case .embedded:
            "Routes all API and IRC connections through the embedded Tailscale node."
        }
    }
}

enum SelectedRoute: Equatable, Sendable {
    case existingNetwork
    case embedded(Socks5Endpoint)
    case unavailable

    var isEmbedded: Bool {
        switch self {
        case .existingNetwork, .unavailable:
            false
        case .embedded:
            true
        }
    }
}

struct SelectedRoutes: Sendable {
    let mode: NetworkMode
    let values: [RouteTarget: SelectedRoute]

    subscript(target: RouteTarget) -> SelectedRoute {
        values[target] ?? (mode == .embedded ? .unavailable : .existingNetwork)
    }
}

enum EffectiveNetworkMode: Equatable, Sendable {
    case existingNetwork
    case embedded
    case embeddedUnavailable
    case automaticExisting
    case automaticEmbedded
    case automaticMixed

    var title: String {
        switch self {
        case .existingNetwork:
            "Existing network"
        case .embedded:
            "Embedded"
        case .embeddedUnavailable:
            "Embedded (unavailable)"
        case .automaticExisting:
            "Automatic (using existing network)"
        case .automaticEmbedded:
            "Automatic (using embedded node)"
        case .automaticMixed:
            "Automatic (mixed routes)"
        }
    }
}

protocol NetworkModeStoring: Sendable {
    func loadMode() -> NetworkMode
    func saveMode(_ mode: NetworkMode)
}

final class UserDefaultsNetworkModeStore: NetworkModeStoring, @unchecked Sendable {
    private let defaults: UserDefaults
    private let key: String

    init(defaults: UserDefaults = .standard, key: String = "subspace.network.mode") {
        self.defaults = defaults
        self.key = key
    }

    func loadMode() -> NetworkMode {
        guard let raw = defaults.string(forKey: key),
              let mode = NetworkMode(rawValue: raw) else {
            return .automatic
        }
        return mode
    }

    func saveMode(_ mode: NetworkMode) {
        defaults.set(mode.rawValue, forKey: key)
    }
}
