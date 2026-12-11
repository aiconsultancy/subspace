#if DEBUG
import CryptoKit
import Foundation

/// Software P-256 keys in memory, for unit tests and fixtures where the unsigned simulator host
/// cannot keep Keychain keys. Production keys come from `SecureEnclaveKeyVault`.
final class InMemoryDeviceKeyVault: DeviceKeyVault, @unchecked Sendable {
    private final class Signer: DeviceKeySigner, @unchecked Sendable {
        let key: P256.Signing.PrivateKey

        init(key: P256.Signing.PrivateKey) {
            self.key = key
        }

        func publicKey() throws -> Data { key.publicKey.x963Representation }
        func sign(message: Data) throws -> Data { try key.signature(for: message).rawRepresentation }
    }

    struct Failure: Error {}

    private let lock = NSLock()
    private var keys: [String: P256.Signing.PrivateKey] = [:]
    /// The next creation stores a key whose public half cannot be read, so its certificate fails.
    var failsNextCertificate = false
    /// References whose deletion is not confirmed.
    var failingDeletions: Set<String> = []

    var storesInSecureEnclave: Bool { false }

    var references: Set<String> {
        lock.withLock { Set(keys.keys) }
    }

    func createKey(reference: String) throws -> any DeviceKeySigner {
        let key = P256.Signing.PrivateKey()
        let broken = lock.withLock {
            keys[reference] = key
            defer { failsNextCertificate = false }
            return failsNextCertificate
        }
        return broken ? BrokenSigner() : Signer(key: key)
    }

    func loadKey(reference: String) throws -> any DeviceKeySigner {
        guard let key = lock.withLock({ keys[reference] }) else { throw Failure() }
        return Signer(key: key)
    }

    func deleteKey(reference: String) throws {
        try lock.withLock {
            if failingDeletions.contains(reference) {
                throw Failure()
            }
            keys[reference] = nil
        }
    }

    private final class BrokenSigner: DeviceKeySigner, @unchecked Sendable {
        func publicKey() throws -> Data { throw Failure() }
        func sign(message: Data) throws -> Data { throw Failure() }
    }
}

/// A scripted core `PairingApi`: each call answers with its next queued outcome, or the default,
/// stamped with `dateHeader()`. It records calls without keeping any invite or token.
final class ScriptedPairingApi: PairingApiProtocol, @unchecked Sendable {
    private let lock = NSLock()
    private var profiles: [PairingOutcome]
    private var redeems: [PairingOutcome]
    private var confirms: [PairingOutcome]
    private(set) var profileCount = 0
    private(set) var redeemCertificates: [String] = []
    private(set) var confirmAudiences: [String] = []
    var defaultProfile: PairingOutcome = .profile(audience: "https://api.example.test")
    var defaultRedeem: PairingOutcome = .redeemed
    var defaultConfirm: PairingOutcome = .confirmed(userId: "member-1", displayName: "Corin Tarrowmere")
    /// The API's `Date` header for every reply; the current time unless a test fixes it.
    var dateHeader: @Sendable () -> String? = { ScriptedPairingApi.httpDate(Date()) }

    init(profiles: [PairingOutcome] = [], redeems: [PairingOutcome] = [], confirms: [PairingOutcome] = []) {
        self.profiles = profiles
        self.redeems = redeems
        self.confirms = confirms
    }

    func profile(cancellation: Cancellation) async throws -> PairingReply {
        reply(lock.withLock {
            profileCount += 1
            return profiles.isEmpty ? defaultProfile : profiles.removeFirst()
        })
    }

    func redeem(secrets: PairingSecrets, certificate: String, label: String, cancellation: Cancellation) async throws -> PairingReply {
        reply(lock.withLock {
            redeemCertificates.append(certificate)
            return redeems.isEmpty ? defaultRedeem : redeems.removeFirst()
        })
    }

    /// Signs once, as the core does for a fresh token, so a missing key fails as it would there.
    func confirm(signer: DeviceKeySigner, certificate: String, audience: String, cancellation: Cancellation) async throws -> PairingReply {
        _ = try signer.sign(message: Data("fixture-header.fixture-claims".utf8))
        return reply(lock.withLock {
            confirmAudiences.append(audience)
            return confirms.isEmpty ? defaultConfirm : confirms.removeFirst()
        })
    }

    private func reply(_ outcome: PairingOutcome) -> PairingReply {
        PairingReply(date: dateHeader(), outcome: outcome)
    }

    static func httpDate(_ date: Date) -> String {
        date.formatted(
            Date.VerbatimFormatStyle(
                format: "\(weekday: .abbreviated), \(day: .twoDigits) \(month: .abbreviated) \(year: .defaultDigits) \(hour: .twoDigits(clock: .twentyFourHour, hourCycle: .zeroBased)):\(minute: .twoDigits):\(second: .twoDigits) GMT",
                locale: Locale(identifier: "en_US_POSIX"),
                timeZone: .gmt,
                calendar: Calendar(identifier: .gregorian)
            )
        )
    }
}
#endif
