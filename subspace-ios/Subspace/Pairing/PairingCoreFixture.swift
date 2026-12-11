#if DEBUG
import Foundation

/// Fixture scenarios that run the production `CorePairingService` over a scripted core client and
/// in-memory software keys, so acceptance tests cover its outcome mapping. Nothing leaves the
/// process: no network, no Keychain and no real host, name or credential.
enum PairingCoreFixture {
    enum Scenario: String {
        /// The invite was used: redemption is refused as unusable and a checked `/me` gets 401.
        case usedInvite = "core-used-invite"
        /// A pinned link whose servers do not send the private root.
        case missingRoot = "core-missing-root"
        /// The API commits the redemption but its response is lost; `/me` then confirms.
        case lostResponse = "core-lost-response"
        /// `/me` refuses once before the redemption commits; the retry pairs.
        case earlyMeRefusal = "core-early-me-401"
        /// A pending identity left by an earlier run resumes on launch and pairs.
        case resumePending = "core-resume-pending"
        /// The paired device was revoked: the launch check's `/me` says so.
        case revoked = "core-revoked"
    }

    @MainActor
    static func model(named name: String) -> PairingModel? {
        guard let scenario = Scenario(rawValue: name) else { return nil }
        let api = scenario == .earlyMeRefusal
            ? ScriptedPairingApi(redeems: [.unknown(reason: .network)], confirms: [.refused(status: 401)])
            : ScriptedPairingApi()
        api.defaultProfile = .profile(audience: PairingFixture.api)
        let keys = InMemoryDeviceKeyVault()
        let store = InMemoryPairingIdentityStore()
        var pinned = false

        switch scenario {
        case .usedInvite:
            api.defaultRedeem = .inviteUnusable
            api.defaultConfirm = .refused(status: 401)
        case .missingRoot:
            api.defaultProfile = .unknown(reason: .missingRoot)
            pinned = true
        case .lostResponse:
            api.defaultRedeem = .unknown(reason: .network)
        case .earlyMeRefusal:
            break
        case .resumePending:
            api.defaultRedeem = .unknown(reason: .network)
            try? store.savePendingRecord(
                PendingPairingRecord(
                    identity: PendingPairingIdentity(
                        api: PairingFixture.api,
                        caFingerprint: nil,
                        expiresAtUnixSeconds: UInt64(Date().timeIntervalSince1970) + 300,
                        deviceKey: key(in: keys),
                        tokenProfile: DeviceTokenProfile(audience: PairingFixture.api),
                        deviceLabel: "iPhone (Fixture)",
                        inviteRefusedAsUnusable: false,
                        redemptionSettled: false
                    ),
                    rawLink: PairingFixture.link(expiresAt: Date().addingTimeInterval(300))
                )
            )
        case .revoked:
            api.defaultConfirm = .deviceRevoked
            try? store.saveConfirmedIdentity(
                ConfirmedPairingIdentity(
                    api: PairingFixture.api,
                    caFingerprint: nil,
                    deviceKey: key(in: keys),
                    tokenProfile: DeviceTokenProfile(audience: PairingFixture.api),
                    member: PairedMember(userID: "member-1", displayName: "Corin Tarrowmere"),
                    pairedAt: Date()
                )
            )
        }
        return model(api: api, keys: keys, store: store, pinned: pinned)
    }

    @MainActor
    private static func model(
        api: ScriptedPairingApi,
        keys: InMemoryDeviceKeyVault,
        store: InMemoryPairingIdentityStore,
        pinned: Bool
    ) -> PairingModel {
        let clock = FixtureMonotonicClock()
        return PairingModel(
            service: CorePairingService(keys: keys) { _, _ in api },
            store: store,
            monotonicClock: clock,
            sleeper: FixtureSleeper(clock: clock),
            pasteboard: FixturePasteboardReader(pinned: pinned)
        )
    }

    private static func key(in keys: InMemoryDeviceKeyVault) -> DeviceKeyMaterial {
        let reference = CorePairingService.keyReferencePrefix + "fixture"
        _ = try? keys.createKey(reference: reference)
        return DeviceKeyMaterial(keyReference: reference, certificate: "fixture-certificate", storedInSecureEnclave: false)
    }
}
#endif
