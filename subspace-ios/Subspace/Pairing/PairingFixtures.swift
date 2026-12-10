#if DEBUG
import Foundation

/// Fixture pairing models for smoke and capture tests. Everything is in memory and fictional:
/// no network, no Keychain and no real host, name or credential.
enum PairingFixture {
    /// Selects a scenario through the `SUBSPACE_PAIRING_FIXTURE` launch environment value.
    enum Scenario: String {
        case unpaired
        case slowProfile = "slow-profile"
        case recovery
        case certificate
        case paired
        /// Paired, and the deployment refuses a replacement's profile request.
        case pairedRefusing = "paired-refusing"
    }

    static let api = "https://api.example.test"
    static let caFingerprint = String(repeating: "ab", count: 32)
    static let invite = "spair1.0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ-_"

    static func link(expiresAt: Date, pinned: Bool = false) -> String {
        let ca = pinned ? "&ca=\(caFingerprint)" : ""
        return "subspace://pair#v=1&api=https%3A%2F%2Fapi.example.test&invite=\(invite)&exp=\(UInt64(expiresAt.timeIntervalSince1970))\(ca)"
    }

    @MainActor
    static func model(environment: [String: String]) -> PairingModel {
        let scenario = environment["SUBSPACE_PAIRING_FIXTURE"].flatMap(Scenario.init(rawValue:)) ?? .unpaired
        let service = FakePairingService(
            defaultProfileOutcome: .success(DeviceTokenProfile(audience: api), apiDate: nil)
        )
        let store = InMemoryPairingIdentityStore()
        let clock = FixtureMonotonicClock()
        var pasteboard = FixturePasteboardReader(pinned: false)

        switch scenario {
        case .unpaired:
            break
        case .slowProfile:
            service.onFetchProfile = { try? await Task.sleep(for: .seconds(3600)) }
        case .recovery:
            // Only unknown answers: the budget runs out at once on the fixture clock.
            service.defaultRedeemOutcome = .unknown(apiDate: nil)
            service.defaultConfirmOutcome = .unknown(apiDate: nil)
            try? store.savePendingRecord(
                PendingPairingRecord(
                    identity: PendingPairingIdentity(
                        api: api,
                        caFingerprint: nil,
                        expiresAtUnixSeconds: UInt64(Date().timeIntervalSince1970) + 300,
                        deviceKey: fixtureKey,
                        tokenProfile: DeviceTokenProfile(audience: api),
                        deviceLabel: "iPhone (Fixture)",
                        inviteRefusedAsUnusable: false,
                        redemptionSettled: false
                    ),
                    rawLink: link(expiresAt: Date().addingTimeInterval(300))
                )
            )
        case .certificate:
            service.defaultProfileOutcome = .certificateError(.missingRoot)
            pasteboard = FixturePasteboardReader(pinned: true)
        case .paired, .pairedRefusing:
            if scenario == .pairedRefusing {
                service.defaultProfileOutcome = .definiteRefusal(statusCode: 404, apiDate: nil)
            }
            try? store.saveConfirmedIdentity(
                ConfirmedPairingIdentity(
                    api: api,
                    caFingerprint: nil,
                    deviceKey: fixtureKey,
                    tokenProfile: DeviceTokenProfile(audience: api),
                    member: PairedMember(userID: "member-1", displayName: "Corin Tarrowmere"),
                    pairedAt: Date()
                )
            )
        }

        return PairingModel(
            service: service,
            store: store,
            monotonicClock: clock,
            sleeper: FixtureSleeper(clock: clock),
            pasteboard: pasteboard
        )
    }

    private static let fixtureKey = DeviceKeyMaterial(
        keyReference: "fixture-key",
        certificate: "fixture-certificate",
        storedInSecureEnclave: false
    )
}

private struct FixturePasteboardReader: PasteboardReading {
    let pinned: Bool

    @MainActor
    func readString() -> String? {
        PairingFixture.link(expiresAt: Date().addingTimeInterval(300), pinned: pinned)
    }
}

/// A monotonic clock that the fixture sleeper advances instead of waiting.
private final class FixtureMonotonicClock: MonotonicClock, @unchecked Sendable {
    private let lock = NSLock()
    private let origin = ContinuousClock.now
    private var skipped: Duration = .zero

    func now() -> Duration {
        lock.withLock { origin.duration(to: ContinuousClock.now) + skipped }
    }

    func skip(_ duration: Duration) {
        lock.withLock { skipped += duration }
    }
}

private struct FixtureSleeper: RetrySleeper {
    let clock: FixtureMonotonicClock

    func sleep(for duration: Duration) async throws {
        clock.skip(duration)
        await Task.yield()
    }
}
#endif
