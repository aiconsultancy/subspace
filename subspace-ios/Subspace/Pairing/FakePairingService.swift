import Foundation

/// Scripted `PairingService` for unit tests, SwiftUI previews, and simulator smoke tests.
final class FakePairingService: PairingService, @unchecked Sendable {
    struct RecordedRedeemCall: Equatable, Sendable {
        let api: String
        let trustMode: PairingTrustMode
        let keyReference: String
        let fingerprint: String
        let deviceLabel: String
    }

    struct RecordedConfirmCall: Equatable, Sendable {
        let api: String
        let trustMode: PairingTrustMode
        let keyReference: String
        let audience: String
        let serverDate: Date?
    }

    private let lock = NSLock()
    private var profileOutcomes: [PairingCallOutcome<DeviceTokenProfile>]
    private var redeemOutcomes: [PairingCallOutcome<RedemptionResult>]
    private var confirmOutcomes: [PairingCallOutcome<PairedMember>]
    private var unpairOutcomes: [UnpairOutcome]
    private var keyCounter = 0

    private(set) var profileCallCount = 0
    private(set) var redeemCalls: [RecordedRedeemCall] = []
    private(set) var confirmCalls: [RecordedConfirmCall] = []
    private(set) var deletedKeyReferences: [String] = []
    private(set) var unpairCallCount = 0

    var defaultProfileOutcome: PairingCallOutcome<DeviceTokenProfile>
    var defaultRedeemOutcome: PairingCallOutcome<RedemptionResult>
    var defaultConfirmOutcome: PairingCallOutcome<PairedMember>
    var defaultUnpairOutcome: UnpairOutcome

    init(
        profileOutcomes: [PairingCallOutcome<DeviceTokenProfile>] = [],
        redeemOutcomes: [PairingCallOutcome<RedemptionResult>] = [],
        confirmOutcomes: [PairingCallOutcome<PairedMember>] = [],
        unpairOutcomes: [UnpairOutcome] = [],
        defaultProfileOutcome: PairingCallOutcome<DeviceTokenProfile> = .success(
            DeviceTokenProfile(audience: "https://api.example.com"),
            apiDate: nil
        ),
        defaultRedeemOutcome: PairingCallOutcome<RedemptionResult> = .success(
            RedemptionResult(
                memberID: "member-1",
                organisationID: "org-1",
                credentialID: "cred-1",
                fingerprint: String(repeating: "a", count: 64),
                scopes: ["api", "irc"]
            ),
            apiDate: nil
        ),
        defaultConfirmOutcome: PairingCallOutcome<PairedMember> = .success(
            PairedMember(
                userID: "member-1",
                displayName: "Corin Tarrowmere",
                email: "corin@example.com",
                organisationName: "Example Fleet"
            ),
            apiDate: nil
        ),
        defaultUnpairOutcome: UnpairOutcome = .revokedOnServer
    ) {
        self.profileOutcomes = profileOutcomes
        self.redeemOutcomes = redeemOutcomes
        self.confirmOutcomes = confirmOutcomes
        self.unpairOutcomes = unpairOutcomes
        self.defaultProfileOutcome = defaultProfileOutcome
        self.defaultRedeemOutcome = defaultRedeemOutcome
        self.defaultConfirmOutcome = defaultConfirmOutcome
        self.defaultUnpairOutcome = defaultUnpairOutcome
    }

    func parseLink(_ rawLink: String) throws(PairingLinkParseError) -> ParsedPairingLink {
        try CorePairingLinkParser.parse(rawLink)
    }

    func fetchTokenProfile(
        api: String,
        trustMode: PairingTrustMode
    ) async -> PairingCallOutcome<DeviceTokenProfile> {
        lock.withLock {
            profileCallCount += 1
            if !profileOutcomes.isEmpty {
                return profileOutcomes.removeFirst()
            }
            return defaultProfileOutcome
        }
    }

    func createOrLoadDeviceKey(existingReference: String?) async throws -> DeviceKeyMaterial {
        lock.withLock {
            if let existingReference {
                return DeviceKeyMaterial(
                    keyReference: existingReference,
                    certificateDER: Data([0x30, 0x03]),
                    fingerprint: fingerprintFor(reference: existingReference),
                    storedInSecureEnclave: false
                )
            }
            keyCounter += 1
            let reference = "fake-key-\(keyCounter)"
            return DeviceKeyMaterial(
                keyReference: reference,
                certificateDER: Data([0x30, 0x03, UInt8(keyCounter & 0xFF)]),
                fingerprint: fingerprintFor(reference: reference),
                storedInSecureEnclave: false
            )
        }
    }

    func deleteDeviceKey(reference: String) async {
        lock.withLock {
            deletedKeyReferences.append(reference)
        }
    }

    func redeemInvite(
        api: String,
        trustMode: PairingTrustMode,
        secrets: OpaquePairingSecrets,
        deviceKey: DeviceKeyMaterial,
        deviceLabel: String
    ) async -> PairingCallOutcome<RedemptionResult> {
        lock.withLock {
            redeemCalls.append(
                RecordedRedeemCall(
                    api: api,
                    trustMode: trustMode,
                    keyReference: deviceKey.keyReference,
                    fingerprint: deviceKey.fingerprint,
                    deviceLabel: deviceLabel
                )
            )
            if !redeemOutcomes.isEmpty {
                return redeemOutcomes.removeFirst()
            }
            return defaultRedeemOutcome
        }
    }

    func confirmIdentity(
        api: String,
        trustMode: PairingTrustMode,
        deviceKey: DeviceKeyMaterial,
        tokenProfile: DeviceTokenProfile,
        serverDate: Date?
    ) async -> PairingCallOutcome<PairedMember> {
        lock.withLock {
            confirmCalls.append(
                RecordedConfirmCall(
                    api: api,
                    trustMode: trustMode,
                    keyReference: deviceKey.keyReference,
                    audience: tokenProfile.audience,
                    serverDate: serverDate
                )
            )
            if !confirmOutcomes.isEmpty {
                return confirmOutcomes.removeFirst()
            }
            return defaultConfirmOutcome
        }
    }

    func unpairDevice(
        api: String,
        trustMode: PairingTrustMode,
        deviceKey: DeviceKeyMaterial,
        tokenProfile: DeviceTokenProfile
    ) async -> UnpairOutcome {
        lock.withLock {
            unpairCallCount += 1
            if !unpairOutcomes.isEmpty {
                return unpairOutcomes.removeFirst()
            }
            return defaultUnpairOutcome
        }
    }

    func enqueueConfirmOutcomes(_ outcomes: [PairingCallOutcome<PairedMember>]) {
        lock.withLock {
            confirmOutcomes.append(contentsOf: outcomes)
        }
    }

    func enqueueRedeemOutcomes(_ outcomes: [PairingCallOutcome<RedemptionResult>]) {
        lock.withLock {
            redeemOutcomes.append(contentsOf: outcomes)
        }
    }

    private func fingerprintFor(reference: String) -> String {
        let hex = reference.utf8.map { String(format: "%02x", $0) }.joined()
        if hex.count >= 64 {
            return String(hex.prefix(64))
        }
        return hex + String(repeating: "0", count: 64 - hex.count)
    }
}
