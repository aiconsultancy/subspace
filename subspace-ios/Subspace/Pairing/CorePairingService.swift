import Foundation

/// The device keys named by `DeviceKeyMaterial.keyReference` (REQ-12).
protocol DeviceKeyVault: Sendable {
    /// Whether new keys live in the Secure Enclave rather than the Keychain (the simulator).
    var storesInSecureEnclave: Bool { get }
    func createKey(reference: String) throws -> any DeviceKeySigner
    func loadKey(reference: String) throws -> any DeviceKeySigner
    /// A key that no longer exists counts as deleted.
    func deleteKey(reference: String) throws
}

/// Keys in the Secure Enclave, or in the Keychain on the simulator, tagged by
/// `DeviceKey.tag(forReference:)`.
struct SecureEnclaveKeyVault: DeviceKeyVault {
    var storesInSecureEnclave: Bool {
        #if targetEnvironment(simulator)
        false
        #else
        true
        #endif
    }

    func createKey(reference: String) throws -> any DeviceKeySigner {
        try DeviceKey.create(tag: DeviceKey.tag(forReference: reference))
    }

    func loadKey(reference: String) throws -> any DeviceKeySigner {
        try DeviceKey.load(tag: DeviceKey.tag(forReference: reference))
    }

    func deleteKey(reference: String) throws {
        try DeviceKey.delete(tag: DeviceKey.tag(forReference: reference))
    }
}

/// Builds the single-attempt pairing client for an API origin and optional root pin (REQ-02).
typealias PairingApiFactory = @Sendable (_ origin: String, _ caFingerprint: String?) throws -> any PairingApiProtocol

/// `PairingService` over the Rust core's `PairingApi` and the device key vault (REQ-04, REQ-09).
///
/// Each call is one attempt; `PairingModel` owns retries, the budget and every wipe decision.
struct CorePairingService: PairingService {
    static let keyReferencePrefix = "subspace.device."

    private let keys: any DeviceKeyVault
    private let wallClock: any WallClock
    private let makeApi: PairingApiFactory

    init(
        keys: any DeviceKeyVault = SecureEnclaveKeyVault(),
        wallClock: any WallClock = SystemWallClock(),
        makeApi: @escaping PairingApiFactory = { try PairingApi.forOrigin(origin: $0, caFingerprint: $1) }
    ) {
        self.keys = keys
        self.wallClock = wallClock
        self.makeApi = makeApi
    }

    func parseLink(_ rawLink: String) throws(PairingLinkParseError) -> ParsedPairingLink {
        try CorePairingLinkParser.parse(rawLink)
    }

    func fetchTokenProfile(link: ParsedPairingLink) async -> PairingCallOutcome<DeviceTokenProfile> {
        guard let api = try? makeApi(link.api, link.caFingerprint),
              let reply = try? await pairingProfile(api: api)
        else {
            return .unknown(apiDate: nil)
        }
        let apiDate = Self.apiDate(reply.date)
        if case .profile(let audience) = reply.outcome {
            return .success(DeviceTokenProfile(audience: audience), apiDate: apiDate)
        }
        return Self.unsuccessful(reply.outcome, apiDate: apiDate)
    }

    /// A key whose certificate cannot be made, or whose creation is cancelled, is deleted before
    /// this throws: no reference to it could ever be saved.
    func createDeviceKey() async throws -> DeviceKeyMaterial {
        let reference = Self.keyReferencePrefix + UUID().uuidString
        do {
            let signer = try keys.createKey(reference: reference)
            let certificate = try await deviceCertificate(signer: signer)
            try Task.checkCancellation()
            return DeviceKeyMaterial(
                keyReference: reference,
                certificate: certificate,
                storedInSecureEnclave: keys.storesInSecureEnclave
            )
        } catch {
            try? keys.deleteKey(reference: reference)
            throw error
        }
    }

    func deleteDeviceKey(reference: String) async throws {
        try keys.deleteKey(reference: reference)
    }

    func redeemInvite(
        link: ParsedPairingLink,
        deviceKey: DeviceKeyMaterial,
        deviceLabel: String
    ) async -> PairingCallOutcome<Void> {
        guard let api = try? makeApi(link.api, link.caFingerprint),
              let reply = try? await pairingRedeem(
                  api: api,
                  secrets: link.core.secrets(),
                  certificate: deviceKey.certificate,
                  label: deviceLabel
              )
        else {
            return .unknown(apiDate: nil)
        }
        let apiDate = Self.apiDate(reply.date)
        if case .redeemed = reply.outcome {
            return .success((), apiDate: apiDate)
        }
        return Self.unsuccessful(reply.outcome, apiDate: apiDate)
    }

    func confirmIdentity(
        link: ParsedPairingLink,
        deviceKey: DeviceKeyMaterial,
        tokenProfile: DeviceTokenProfile
    ) async -> PairingCallOutcome<PairedMember> {
        await me(api: link.api, caFingerprint: link.caFingerprint, deviceKey: deviceKey, tokenProfile: tokenProfile)
    }

    func checkIdentity(_ identity: ConfirmedPairingIdentity) async -> PairingCallOutcome<PairedMember> {
        await me(
            api: identity.api,
            caFingerprint: identity.caFingerprint,
            deviceKey: identity.deviceKey,
            tokenProfile: identity.tokenProfile
        )
    }

    /// The core has no call that revokes the current device yet, so Unpair removes local data and
    /// tells the member to revoke the device from Desktop (REQ-09).
    func unpairDevice(
        api: String,
        trustMode: PairingTrustMode,
        deviceKey: DeviceKeyMaterial,
        tokenProfile: DeviceTokenProfile
    ) async -> UnpairOutcome {
        .unreachable
    }

    /// One signed `GET /api/v1/me` with a fresh token for the profile's audience.
    private func me(
        api origin: String,
        caFingerprint: String?,
        deviceKey: DeviceKeyMaterial,
        tokenProfile: DeviceTokenProfile
    ) async -> PairingCallOutcome<PairedMember> {
        guard let api = try? makeApi(origin, caFingerprint),
              let signer = try? keys.loadKey(reference: deviceKey.keyReference)
        else {
            return .unknown(apiDate: nil)
        }
        let sentAt = wallClock.now()
        guard let reply = try? await pairingConfirm(
            api: api,
            signer: signer,
            certificate: deviceKey.certificate,
            audience: tokenProfile.audience
        ) else {
            return .unknown(apiDate: nil)
        }
        let receivedAt = wallClock.now()
        let apiDate = Self.apiDate(reply.date)
        switch reply.outcome {
        case .confirmed(let userId, let displayName):
            return .success(PairedMember(userID: userId, displayName: displayName), apiDate: apiDate)
        case .refused(401) where Self.clockAgrees(sentAt: sentAt, receivedAt: receivedAt, apiDate: apiDate):
            return .unauthorisedWithCheckedToken(apiDate: apiDate)
        default:
            return Self.unsuccessful(reply.outcome, apiDate: apiDate)
        }
    }

    /// Maps every outcome but the call's own success. Only the missing root and root mismatch are
    /// certificate errors; a proxy challenge, a link mismatch (nothing was sent) and every other
    /// failure are unknown, so none of them settles an invite or wipes anything.
    static func unsuccessful<Value>(_ outcome: PairingOutcome, apiDate: Date?) -> PairingCallOutcome<Value> {
        switch outcome {
        case .refused(let status):
            return .definiteRefusal(statusCode: Int(status), apiDate: apiDate)
        case .inviteUnusable:
            return .inviteUnusable(apiDate: apiDate)
        case .deviceRevoked:
            return .deviceRevoked(apiDate: apiDate)
        case .unknown(.missingRoot):
            return .certificateError(.missingRoot)
        case .unknown(.rootMismatch):
            return .certificateError(.rootMismatch)
        case .unknown, .linkMismatch, .profile, .redeemed, .confirmed:
            return .unknown(apiDate: apiDate)
        }
    }

    /// The API's tolerance for a token issued ahead of its clock (`externalClockTolerance`).
    static let apiClockToleranceSeconds: TimeInterval = 5
    /// Well inside the core's 120-second token lifetime.
    static let maximumClockLagSeconds: TimeInterval = 60

    /// REQ-04: a `GET /api/v1/me` 401 is checked only when the device clock agreed with the API's
    /// `Date`, so the fresh token was neither issued in the API's future nor already expired.
    /// The header has whole seconds and is stamped before the reply arrives: the device clock
    /// leads by at most `receivedAt - apiDate` and trails by under `apiDate + 1 - sentAt`. Both
    /// bounds hold only while the device clock runs forwards, so a backward step is never checked.
    static func clockAgrees(sentAt: Date, receivedAt: Date, apiDate: Date?) -> Bool {
        guard let apiDate, receivedAt >= sentAt else { return false }
        let maximumLead = receivedAt.timeIntervalSince(apiDate)
        let maximumLag = apiDate.timeIntervalSince(sentAt) + 1
        return maximumLead <= apiClockToleranceSeconds && maximumLag < maximumClockLagSeconds
    }

    private static let httpDate = Date.ParseStrategy(
        format: "\(weekday: .abbreviated), \(day: .twoDigits) \(month: .abbreviated) \(year: .defaultDigits) \(hour: .twoDigits(clock: .twentyFourHour, hourCycle: .zeroBased)):\(minute: .twoDigits):\(second: .twoDigits) GMT",
        locale: Locale(identifier: "en_US_POSIX"),
        timeZone: .gmt,
        isLenient: false
    )

    /// The API's `Date` header (IMF-fixdate), or nil when it is missing or unreadable.
    static func apiDate(_ header: String?) -> Date? {
        guard let header else { return nil }
        return try? Date(header, strategy: httpDate)
    }
}
