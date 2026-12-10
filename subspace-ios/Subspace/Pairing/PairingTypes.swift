import Foundation

/// How TLS trust is evaluated for a deployment's API and IRC connections (REQ-02).
enum PairingTrustMode: Equatable, Sendable {
    case systemTrust
    case pinnedRoot(fingerprint: String)

    init(caFingerprint: String?) {
        if let caFingerprint {
            self = .pinnedRoot(fingerprint: caFingerprint)
        } else {
            self = .systemTrust
        }
    }
}

/// Certificate failures the core reports separately from network failures (REQ-02).
///
/// Without a pinned root the core cannot tell an untrusted chain from a network failure, so that
/// case arrives as `PairingCallOutcome.unknown` and gets the install advice there.
enum PairingCertificateError: Equatable, Sendable {
    /// With a pinned root, the server chain ended without a self-signed root.
    case missingRoot
    /// With a pinned root, the server chain ended in a root other than the pinned fingerprint.
    case rootMismatch

    /// User-facing explanation tailored to the active trust mode (REQ-02).
    func userMessage(for trustMode: PairingTrustMode) -> String {
        switch (trustMode, self) {
        case (.pinnedRoot, .missingRoot):
            return "The deployment's servers did not send the private root certificate. Ask your deployment's administrator to configure the servers to send it. A new pairing link will not help."
        case (.pinnedRoot, .rootMismatch):
            return "The server's certificate is not valid. Ask your deployment's administrator to check the server certificate chain or the pinned root."
        case (.systemTrust, _):
            return "The server's certificate is not valid. Ask your deployment's administrator to check the server certificate."
        }
    }
}

/// A validated `subspace://pair#…` link: a thin wrapper over the core `PairingLink` (REQ-02).
///
/// Keeps the raw link so the pending record can persist it and the core can rebuild the link for
/// each request. Neither the raw link nor the secrets appear in `description` or `dump`.
struct ParsedPairingLink: Sendable, CustomStringConvertible, CustomDebugStringConvertible, CustomReflectable {
    let core: PairingLink
    let rawLink: String

    var api: String { core.api() }
    var expiresAtUnixSeconds: UInt64 { core.expiresAt() }
    var caFingerprint: String? { core.caFingerprint() }
    var hasHeadscaleKey: Bool { core.secrets().exposeKey() != nil }

    var host: String {
        URLComponents(string: api)?.host ?? api
    }

    /// Scheme, host and any port, as the member should see it before approving a link.
    var displayOrigin: String {
        guard let components = URLComponents(string: api), let scheme = components.scheme,
              let host = components.host
        else {
            return api
        }
        return components.port.map { "\(scheme)://\(host):\($0)" } ?? "\(scheme)://\(host)"
    }

    var expiresAt: Date {
        Date(timeIntervalSince1970: TimeInterval(expiresAtUnixSeconds))
    }

    var trustMode: PairingTrustMode {
        PairingTrustMode(caFingerprint: caFingerprint)
    }

    var description: String {
        "ParsedPairingLink(api: \(api), expiresAt: \(expiresAtUnixSeconds), hasCA: \(caFingerprint != nil))"
    }

    var debugDescription: String { description }

    var customMirror: Mirror {
        Mirror(self, children: ["api": api, "expiresAtUnixSeconds": expiresAtUnixSeconds])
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
}

/// Reference to the device's P-256 key and self-signed certificate.
///
/// The private key itself never leaves the Secure Enclave or Keychain (REQ-12).
struct DeviceKeyMaterial: Codable, Equatable, Sendable, CustomStringConvertible, CustomDebugStringConvertible {
    let keyReference: String
    let certificate: String
    let storedInSecureEnclave: Bool

    var description: String {
        "DeviceKeyMaterial(secureEnclave: \(storedInSecureEnclave))"
    }

    var debugDescription: String { description }
}

/// Authenticated member returned by `GET /api/v1/me`.
struct PairedMember: Codable, Equatable, Sendable {
    let userID: String
    let displayName: String
}

/// Typed outcome of one pairing API call, carrying the API's `Date` header when readable.
enum PairingCallOutcome<Value: Sendable>: Sendable {
    case success(Value, apiDate: Date?)
    /// A definite 4xx other than 408 and 429 that is not one of the cases below.
    case definiteRefusal(statusCode: Int, apiDate: Date?)
    case inviteUnusable(apiDate: Date?)
    /// A `GET /api/v1/me` 401 to a token signed with the profile's audience, sent while the device
    /// clock agreed with the API's `Date` header. Only the service can establish both (REQ-04).
    case unauthorisedWithCheckedToken(apiDate: Date?)
    case deviceRevoked(apiDate: Date?)
    case certificateError(PairingCertificateError)
    /// A network failure, a 5xx, a 408 or a 429: the request may or may not have taken effect.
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
