import Foundation
import Observation
import Security
import SwiftUI

/// This installation's IRC connection ID (REQ-07): 16 lower-case hexadecimal
/// digits, made once and kept in the Keychain. It is not the API's device ID.
enum IrcConnectionID {
    struct Unavailable: Error {}

    static let account = "channels.irc.connection-id"

    static func loadOrCreate(backing: any KeychainItemBacking, service: String) throws -> String {
        if let data = try backing.loadData(service: service, account: account),
           let stored = String(data: data, encoding: .utf8), isValid(stored) {
            return stored
        }
        let made = try generate()
        try backing.saveData(Data(made.utf8), service: service, account: account)
        return made
    }

    static func isValid(_ id: String) -> Bool {
        id.utf8.count == 16 && id.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
    }

    static func generate() throws -> String {
        var bytes = [UInt8](repeating: 0, count: 8)
        guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else {
            throw Unavailable()
        }
        return bytes.map { String(format: "%02x", $0) }.joined()
    }
}

/// Runs Channels for the confirmed identity: one `ChannelsClient`, signed in
/// to each IRC server the member's fleets use with managed logins.
///
/// The connection is kept only while the app is active; returning to the
/// foreground reconnects, and the core catches up with `draft/chathistory`.
@MainActor
@Observable
final class LiveChannels {
    struct Dependencies {
        var makeAccount: @MainActor (ConfirmedPairingIdentity) throws -> any ChannelsAccount
        var makeClient: @MainActor () throws -> any ChannelsClientProtocol
        var connectionID: @MainActor () throws -> String
        var retryDelay: Duration = .seconds(5)

        static let live = Dependencies(
            makeAccount: { identity in
                DeviceChannelsAccount(issues: try IssuesClient(
                    origin: identity.api,
                    caFingerprint: identity.caFingerprint,
                    signer: DeviceKey.load(tag: DeviceKey.tag(forReference: identity.deviceKey.keyReference)),
                    certificate: identity.deviceKey.certificate,
                    audience: identity.tokenProfile.audience
                ))
            },
            makeClient: { try ChannelsClient() },
            connectionID: {
                try IrcConnectionID.loadOrCreate(
                    backing: SystemKeychainBacking(),
                    service: Bundle.main.bundleIdentifier ?? "com.example.subspace"
                )
            }
        )
    }

    private let dependencies: Dependencies
    private(set) var service: CoreChannelsService?
    private var identity: ConfirmedPairingIdentity?
    private var client: (any ChannelsClientProtocol)?
    private var networks: [String] = []
    private var setup: Task<Void, Never>?
    private var active = true
    private let onDeviceRevokedSignal: @MainActor () -> Void

    init(
        dependencies: Dependencies = .live,
        onDeviceRevokedSignal: @escaping @MainActor () -> Void = {}
    ) {
        self.dependencies = dependencies
        self.onDeviceRevokedSignal = onDeviceRevokedSignal
    }

    /// Starts Channels for `identity`, or stops it when the identity is gone or replaced.
    func update(identity: ConfirmedPairingIdentity?) {
        guard identity != self.identity else { return }
        stop()
        self.identity = identity
        guard let identity else { return }
        do {
            let account = RevocationReportingAccount(
                base: try dependencies.makeAccount(identity),
                onDeviceRevoked: onDeviceRevokedSignal
            )
            let client = try dependencies.makeClient()
            let provider = ManagedIrcCredentialProvider(source: account, connectionID: try dependencies.connectionID())
            client.setCredentialProvider(provider: provider)
            self.client = client
            service = CoreChannelsService(client: client)
            setup = Task { [weak self] in
                await self?.configure(identity: identity, account: account, provider: provider, client: client)
            }
        } catch {
            // Without a key or a runtime there is nothing to show; the
            // Channels tab keeps its placeholder.
            stop()
        }
    }

    /// Disconnects in the background and reconnects once active again. An
    /// inactive app, such as one under Control Centre, keeps its connection.
    func scenePhaseChanged(_ phase: ScenePhase) {
        switch phase {
        case .active:
            // A wiped identity must never reconnect, even if the scene returns first.
            guard identity != nil else { return }
            setActive(true)
        case .background: setActive(false)
        default: break
        }
    }

    private func setActive(_ active: Bool) {
        guard active != self.active else { return }
        self.active = active
        guard let client else { return }
        for network in networks {
            if active {
                try? client.connectNetwork(networkId: network)
            } else {
                try? client.disconnectNetwork(networkId: network, reason: "")
            }
        }
    }

    /// Finds the servers and asks one login of each, for the account name
    /// the nick uses, then configures their networks. Retries until it works.
    private func configure(
        identity: ConfirmedPairingIdentity,
        account: any ChannelsAccount,
        provider: ManagedIrcCredentialProvider,
        client: any ChannelsClientProtocol
    ) async {
        var delay = dependencies.retryDelay
        while !Task.isCancelled {
            do {
                var configs: [IrcNetworkConfig] = []
                for server in try await account.servers(memberID: identity.member.userID) where server.tls {
                    let login = try await account.login(endpoint: server.endpoint)
                    provider.register(networkID: server.networkId, endpoint: server.endpoint)
                    configs.append(IrcNetworkConfig(
                        id: server.networkId, name: server.name, host: server.host, port: server.port,
                        tls: true, nickname: login.account, altNicks: [], username: "", realname: "",
                        sasl: true, channels: [], autoConnect: false, highlights: [],
                        caFingerprint: identity.caFingerprint, path: .existingNetwork
                    ))
                }
                guard !Task.isCancelled else { return }
                // Read after the last await: the app may have left the
                // foreground during setup, and no sign-in dials from there.
                for index in configs.indices { configs[index].autoConnect = active }
                try client.configureNetworks(configs: configs, highlights: [])
                networks = configs.map(\.id)
                return
            } catch {
                try? await Task.sleep(for: delay)
                delay = min(delay * 2, .seconds(300))
            }
        }
    }

    private func stop() {
        setup?.cancel()
        setup = nil
        service?.shutdown()
        service = nil
        client?.setCredentialProvider(provider: nil)
        client = nil
        networks = []
    }
}
