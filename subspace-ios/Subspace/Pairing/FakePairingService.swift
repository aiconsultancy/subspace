#if DEBUG
import Foundation

/// Scripted `PairingService` for unit tests, SwiftUI previews and simulator smoke tests.
final class FakePairingService: PairingService, @unchecked Sendable {
    struct RecordedRedeemCall: Equatable, Sendable {
        let api: String
        let rawLink: String
        let keyReference: String
        let deviceLabel: String
    }

    struct RecordedConfirmCall: Equatable, Sendable {
        let api: String
        let keyReference: String
        let audience: String
    }

    private let lock = NSLock()
    private var profileOutcomes: [PairingCallOutcome<DeviceTokenProfile>]
    private var redeemOutcomes: [PairingCallOutcome<Void>]
    private var confirmOutcomes: [PairingCallOutcome<PairedMember>]
    private var unpairOutcomes: [UnpairOutcome]
    private var keyCounter = 0

    private(set) var profileCallCount = 0
    private(set) var redeemCalls: [RecordedRedeemCall] = []
    private(set) var confirmCalls: [RecordedConfirmCall] = []
    private(set) var deletedKeyReferences: [String] = []
    private(set) var unpairCallCount = 0
    private(set) var checkedKeyReferences: [String] = []

    var defaultProfileOutcome: PairingCallOutcome<DeviceTokenProfile>
    var defaultRedeemOutcome: PairingCallOutcome<Void>
    var defaultConfirmOutcome: PairingCallOutcome<PairedMember>
    /// The confirmed identity's launch check; it stands unless a test says otherwise.
    var defaultCheckOutcome: PairingCallOutcome<PairedMember> = .success(
        PairedMember(userID: "member-1", displayName: "Corin Tarrowmere"),
        apiDate: nil
    )
    /// Awaited at the start of the identity check, so a test can hold it open.
    var onCheckIdentity: (@Sendable () async -> Void)?
    var defaultUnpairOutcome: UnpairOutcome
    /// Awaited at the start of the call, so a test can hold the call open.
    var onFetchProfile: (@Sendable () async -> Void)?
    var onRedeemInvite: (@Sendable () async -> Void)?
    var onDeleteDeviceKey: (@Sendable (String) async -> Void)?
    var onCreateDeviceKey: (@Sendable () async -> Void)?
    var keyPrefix = "fake-key"
    /// Key references whose deletion the Keychain does not confirm.
    var failingKeyDeletions: Set<String> = []

    init(
        profileOutcomes: [PairingCallOutcome<DeviceTokenProfile>] = [],
        redeemOutcomes: [PairingCallOutcome<Void>] = [],
        confirmOutcomes: [PairingCallOutcome<PairedMember>] = [],
        unpairOutcomes: [UnpairOutcome] = [],
        defaultProfileOutcome: PairingCallOutcome<DeviceTokenProfile> = .success(
            DeviceTokenProfile(audience: "https://api.example.test"),
            apiDate: nil
        ),
        defaultRedeemOutcome: PairingCallOutcome<Void> = .success((), apiDate: nil),
        defaultConfirmOutcome: PairingCallOutcome<PairedMember> = .success(
            PairedMember(userID: "member-1", displayName: "Corin Tarrowmere"),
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

    func fetchTokenProfile(link: ParsedPairingLink) async -> PairingCallOutcome<DeviceTokenProfile> {
        if let hook = lock.withLock({ onFetchProfile }) {
            await hook()
        }
        return lock.withLock {
            profileCallCount += 1
            return profileOutcomes.isEmpty ? defaultProfileOutcome : profileOutcomes.removeFirst()
        }
    }

    func createDeviceKey() async throws -> DeviceKeyMaterial {
        if let hook = lock.withLock({ onCreateDeviceKey }) {
            await hook()
        }
        return lock.withLock {
            keyCounter += 1
            return DeviceKeyMaterial(
                keyReference: "\(keyPrefix)-\(keyCounter)",
                certificate: "fake-certificate-\(keyCounter)",
                storedInSecureEnclave: false
            )
        }
    }

    struct DeletionFailure: Error {}

    func deleteDeviceKey(reference: String) async throws {
        if let hook = lock.withLock({ onDeleteDeviceKey }) {
            await hook(reference)
        }
        try lock.withLock {
            if failingKeyDeletions.contains(reference) {
                throw DeletionFailure()
            }
            deletedKeyReferences.append(reference)
        }
    }

    func redeemInvite(
        link: ParsedPairingLink,
        deviceKey: DeviceKeyMaterial,
        deviceLabel: String
    ) async -> PairingCallOutcome<Void> {
        if let hook = lock.withLock({ onRedeemInvite }) {
            await hook()
        }
        return lock.withLock {
            redeemCalls.append(
                RecordedRedeemCall(
                    api: link.api,
                    rawLink: link.rawLink,
                    keyReference: deviceKey.keyReference,
                    deviceLabel: deviceLabel
                )
            )
            return redeemOutcomes.isEmpty ? defaultRedeemOutcome : redeemOutcomes.removeFirst()
        }
    }

    func confirmIdentity(
        link: ParsedPairingLink,
        deviceKey: DeviceKeyMaterial,
        tokenProfile: DeviceTokenProfile
    ) async -> PairingCallOutcome<PairedMember> {
        lock.withLock {
            confirmCalls.append(
                RecordedConfirmCall(
                    api: link.api,
                    keyReference: deviceKey.keyReference,
                    audience: tokenProfile.audience
                )
            )
            return confirmOutcomes.isEmpty ? defaultConfirmOutcome : confirmOutcomes.removeFirst()
        }
    }

    func checkIdentity(_ identity: ConfirmedPairingIdentity) async -> PairingCallOutcome<PairedMember> {
        if let hook = lock.withLock({ onCheckIdentity }) {
            await hook()
        }
        return lock.withLock {
            checkedKeyReferences.append(identity.deviceKey.keyReference)
            return defaultCheckOutcome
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
            return unpairOutcomes.isEmpty ? defaultUnpairOutcome : unpairOutcomes.removeFirst()
        }
    }
}
#endif
