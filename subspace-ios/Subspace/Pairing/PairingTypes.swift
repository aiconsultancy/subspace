import Foundation

/// How TLS trust is evaluated for a deployment's API and IRC connections (REQ-02).
enum PairingTrustMode: Equatable, Sendable {
    case systemTrust
    case pinnedRoot(fingerprint: String)
}

/// Typed certificate validation failures (REQ-02).
enum PairingCertificateError: Equatable, Sendable {
    /// With a pinned root, the server chain ended without a self-signed root.
    case missingRootInChain
    /// With a pinned root, the server chain ended in a root other than the pinned fingerprint.
    case rootMismatch
    /// Without a pinned root, the chain is untrusted or incomplete.
    case untrustedOrIncompleteChain
    /// Another TLS failure such as an expired certificate or a wrong host name.
    case invalidCertificate

    /// User-facing explanation tailored to the active trust mode (REQ-02).
    func userMessage(for trustMode: PairingTrustMode) -> String {
        switch trustMode {
        case .pinnedRoot:
            switch self {
            case .missingRootInChain:
                return "The deployment's servers did not send the private root certificate. Ask your deployment's administrator to configure the servers to send it. A new pairing link will not help."
            case .rootMismatch, .untrustedOrIncompleteChain, .invalidCertificate:
                return "The server's certificate is not valid. Ask your deployment's administrator to check the server certificate chain or the pinned root."
            }
        case .systemTrust:
            switch self {
            case .untrustedOrIncompleteChain, .missingRootInChain, .rootMismatch:
                return "The server's certificate is not trusted. Install the private root certificate from your deployment's administrator, never from this failed connection. If you install it by hand, enable it under Settings › General › About › Certificate Trust Settings. A root installed by device management needs no separate trust step."
            case .invalidCertificate:
                return "The server's certificate is not valid. Ask your deployment's administrator to check the server certificate."
            }
        }
    }
}

/// Opaque container for pairing link secrets (invite and optional Headscale pre-auth key).
///
/// Redacts all secret material from `String(describing:)`, `String(reflecting:)`, and `dump(_:)`.
final class OpaquePairingSecrets: Sendable, CustomStringConvertible, CustomDebugStringConvertible, CustomReflectable {
    private let inviteProvider: @Sendable () -> String
    private let keyProvider: @Sendable () -> String?

    init(invite: String, headscaleKey: String? = nil) {
        self.inviteProvider = { invite }
        self.keyProvider = { headscaleKey }
    }

    init(
        inviteProvider: @escaping @Sendable () -> String,
        keyProvider: @escaping @Sendable () -> String?
    ) {
        self.inviteProvider = inviteProvider
        self.keyProvider = keyProvider
    }

    /// Exposes the invite only at the Keychain or API redemption boundary.
    func exposeInvite() -> String {
        inviteProvider()
    }

    /// Exposes the optional Headscale pre-auth key only at the Keychain or network join boundary.
    func exposeHeadscaleKey() -> String? {
        keyProvider()
    }

    var description: String { "OpaquePairingSecrets(<redacted>)" }
    var debugDescription: String { "OpaquePairingSecrets(<redacted>)" }
    var customMirror: Mirror { Mirror(self, children: EmptyCollection()) }
}

/// Parsed, validated fields of a `subspace://pair#…` link (REQ-02).
struct ParsedPairingLink: Sendable, CustomStringConvertible, CustomDebugStringConvertible, CustomReflectable {
    let api: String
    let expiresAtUnixSeconds: UInt64
    let control: String?
    let caFingerprint: String?
    let hasHeadscaleKey: Bool
    let secrets: OpaquePairingSecrets

    var expiresAt: Date {
        Date(timeIntervalSince1970: TimeInterval(expiresAtUnixSeconds))
    }

    var trustMode: PairingTrustMode {
        if let caFingerprint {
            return .pinnedRoot(fingerprint: caFingerprint)
        }
        return .systemTrust
    }

    var description: String {
        "ParsedPairingLink(api: \(api), expiresAt: \(expiresAtUnixSeconds), hasControl: \(control != nil), hasCA: \(caFingerprint != nil), hasHeadscaleKey: \(hasHeadscaleKey))"
    }

    var debugDescription: String { description }

    var customMirror: Mirror {
        Mirror(
            self,
            children: [
                "api": api,
                "expiresAtUnixSeconds": expiresAtUnixSeconds,
                "control": control as Any,
                "caFingerprint": caFingerprint as Any,
                "hasHeadscaleKey": hasHeadscaleKey,
            ]
        )
    }
}

/// Typed validation errors when parsing a pairing link (REQ-02).
enum PairingLinkParseError: Error, Equatable, Sendable {
    case notPairingLink
    case tooLarge
    case unknownVersion
    case insecureAPI
    case insecureControl
    case missingField(String)
    case invalidFormat

    var userMessage: String {
        switch self {
        case .notPairingLink:
            return "That is not a Subspace pairing link."
        case .tooLarge:
            return "That pairing link is too large."
        case .unknownVersion:
            return "This pairing link uses an unsupported format version. Update the app or request a new link."
        case .insecureAPI:
            return "The pairing link's server address must use HTTPS."
        case .insecureControl:
            return "The pairing link's coordinator address must use HTTPS."
        case .missingField(let field):
            return "The pairing link is missing a required field (\(field))."
        case .invalidFormat:
            return "The pairing link is malformed and cannot be used."
        }
    }
}

/// Token profile read from `GET /api/v1/pairing` (REQ-04).
struct DeviceTokenProfile: Codable, Equatable, Sendable {
    let audience: String
    let tokenType: String
    let maxLifetimeSeconds: Int

    init(
        audience: String,
        tokenType: String = "subspace-device+jwt",
        maxLifetimeSeconds: Int = 300
    ) {
        self.audience = audience
        self.tokenType = tokenType
        self.maxLifetimeSeconds = maxLifetimeSeconds
    }
}

/// Reference to the device's P-256 key and self-signed certificate.
///
/// The private key itself never leaves the Secure Enclave or Keychain (REQ-12).
struct DeviceKeyMaterial: Codable, Equatable, Sendable, CustomStringConvertible, CustomDebugStringConvertible {
    let keyReference: String
    let certificateDER: Data
    let fingerprint: String
    let storedInSecureEnclave: Bool

    var description: String {
        "DeviceKeyMaterial(fingerprint: \(fingerprint), secureEnclave: \(storedInSecureEnclave))"
    }

    var debugDescription: String { description }
}

/// Result returned by a successful invite redemption (`POST /api/v1/pairing/redeem`).
struct RedemptionResult: Codable, Equatable, Sendable {
    let memberID: String
    let organisationID: String
    let credentialID: String
    let fingerprint: String
    let scopes: [String]
}

/// Authenticated member returned by `GET /api/v1/me`.
struct PairedMember: Codable, Equatable, Sendable {
    let userID: String
    let displayName: String
    let email: String?
    let organisationName: String?

    init(
        userID: String,
        displayName: String,
        email: String? = nil,
        organisationName: String? = nil
    ) {
        self.userID = userID
        self.displayName = displayName
        self.email = email
        self.organisationName = organisationName
    }
}

/// Typed outcome of a pairing API call, carrying the API's `Date` header when readable.
enum PairingCallOutcome<Value: Sendable>: Sendable {
    case success(Value, apiDate: Date?)
    case definiteRefusal(statusCode: Int, problemType: String?, apiDate: Date?)
    case inviteUnusable(apiDate: Date?)
    case deviceRevoked(apiDate: Date?)
    case certificateError(PairingCertificateError)
    case unknown(apiDate: Date?)
}

/// Outcome of asking the API to revoke the current device during Unpair (REQ-09).
enum UnpairOutcome: Equatable, Sendable {
    case revokedOnServer
    case unreachable
}

/// Injectable wall clock for device-time expiry checks and UI deadlines.
protocol WallClock: Sendable {
    func now() -> Date
}

struct SystemWallClock: WallClock {
    func now() -> Date { Date() }
}

/// Injectable monotonic clock that advances during device sleep and ignores wall-clock changes.
protocol MonotonicClock: Sendable {
    func now() -> Duration
}

struct ContinuousMonotonicClock: MonotonicClock {
    private let origin: ContinuousClock.Instant

    init() {
        self.origin = ContinuousClock.now
    }

    func now() -> Duration {
        origin.duration(to: ContinuousClock.now)
    }
}

/// Injectable sleeper for retry backoff so unit tests run without real delays.
protocol RetrySleeper: Sendable {
    func sleep(for duration: Duration) async throws
}

struct ContinuousRetrySleeper: RetrySleeper {
    func sleep(for duration: Duration) async throws {
        try await Task.sleep(for: duration)
    }
}

/// Abstraction for reading the system pasteboard without calling UIPasteboard from views.
protocol PasteboardReading: Sendable {
    @MainActor func readString() -> String?
}

/// Provides the device label `<device model> (<device name>)` required by REQ-04.
protocol DeviceLabelProviding: Sendable {
    @MainActor func deviceLabel() -> String
}
