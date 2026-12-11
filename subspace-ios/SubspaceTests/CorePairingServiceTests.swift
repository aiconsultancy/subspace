import XCTest
@testable import Subspace

/// The production pairing service over a scripted core client and software keys (REQ-02, REQ-04,
/// REQ-09). The Secure Enclave vault needs a signed host: see `docs/pairing.md`.
final class CorePairingServiceTests: XCTestCase {
    private let now = Date(timeIntervalSince1970: 1_800_000_000)

    private func makeService(
        api: ScriptedPairingApi,
        keys: InMemoryDeviceKeyVault = InMemoryDeviceKeyVault(),
        origins: OriginLog? = nil
    ) -> CorePairingService {
        let clock = TestWallClock(now: now)
        api.dateHeader = { [now] in ScriptedPairingApi.httpDate(now) }
        return CorePairingService(keys: keys, wallClock: clock) { origin, ca in
            origins?.append(origin, ca)
            return api
        }
    }

    private func link(pinned: Bool = false) throws -> ParsedPairingLink {
        let ca = pinned ? "&ca=" + String(repeating: "ab", count: 32) : ""
        return try CorePairingLinkParser.parse(pairingTestLink(extra: ca))
    }

    private func confirmed(keys: InMemoryDeviceKeyVault) throws -> (ConfirmedPairingIdentity, DeviceKeyMaterial) {
        _ = try keys.createKey(reference: "subspace.device.confirmed")
        let key = DeviceKeyMaterial(keyReference: "subspace.device.confirmed", certificate: "certificate", storedInSecureEnclave: false)
        let identity = ConfirmedPairingIdentity(
            api: "https://api.example.com",
            caFingerprint: nil,
            deviceKey: key,
            tokenProfile: DeviceTokenProfile(audience: "audience-1"),
            member: PairedMember(userID: "m1", displayName: "Corin Tarrowmere"),
            pairedAt: now
        )
        return (identity, key)
    }

    // MARK: - Profile and redemption

    func testProfileUsesTheLinksOriginAndPinAndReadsTheAPIDate() async throws {
        let origins = OriginLog()
        let service = makeService(api: ScriptedPairingApi(), origins: origins)

        let outcome = await service.fetchTokenProfile(link: try link(pinned: true))

        guard case .success(let profile, let apiDate) = outcome else {
            return XCTFail("Expected a profile, got \(outcome)")
        }
        XCTAssertEqual(profile.audience, "https://api.example.test")
        XCTAssertEqual(apiDate, now)
        XCTAssertEqual(origins.entries.map(\.origin), ["https://api.example.com"])
        XCTAssertEqual(origins.entries.map(\.ca), [String(repeating: "ab", count: 32)])
    }

    func testCertificateFailuresAreTheirOwnOutcomeAndOthersAreUnknown() async throws {
        let cases: [(PairingFailure, String)] = [
            (.missingRoot, "missingRoot"), (.rootMismatch, "rootMismatch"),
            (.network, "unknown"), (.signing, "unknown"), (.invalidResponse, "unknown"),
            (.http(status: 503), "unknown"),
        ]
        for (failure, expected) in cases {
            let service = makeService(api: ScriptedPairingApi(profiles: [.unknown(reason: failure)]))
            let outcome = await service.fetchTokenProfile(link: try link(pinned: true))
            switch outcome {
            case .certificateError(.missingRoot): XCTAssertEqual(expected, "missingRoot")
            case .certificateError(.rootMismatch): XCTAssertEqual(expected, "rootMismatch")
            case .unknown: XCTAssertEqual(expected, "unknown")
            default: XCTFail("Unexpected \(outcome) for \(failure)")
            }
        }
    }

    func testRedemptionOutcomesMapToTheModelsAnswers() async throws {
        let keys = InMemoryDeviceKeyVault()
        let key = try await makeService(api: ScriptedPairingApi(), keys: keys).createDeviceKey()
        let replies: [PairingOutcome] = [.redeemed, .inviteUnusable, .refused(status: 409), .refused(status: 401), .linkMismatch, .unknown(reason: .network)]
        var mapped: [String] = []
        for reply in replies {
            let service = makeService(api: ScriptedPairingApi(redeems: [reply]), keys: keys)
            let outcome = await service.redeemInvite(link: try link(), deviceKey: key, deviceLabel: "iPhone (Test)")
            switch outcome {
            case .success: mapped.append("success")
            case .inviteUnusable: mapped.append("inviteUnusable")
            case .definiteRefusal(let status, _): mapped.append("refused \(status)")
            case .unknown: mapped.append("unknown")
            default: mapped.append("other")
            }
        }
        // A link mismatch sent nothing, so it must not settle the invite.
        XCTAssertEqual(mapped, ["success", "inviteUnusable", "refused 409", "refused 401", "unknown", "unknown"])
    }

    func testRedemptionSendsTheKeysCertificate() async throws {
        let api = ScriptedPairingApi()
        let service = makeService(api: api)
        let key = try await service.createDeviceKey()

        _ = await service.redeemInvite(link: try link(), deviceKey: key, deviceLabel: "iPhone (Test)")

        XCTAssertEqual(api.redeemCertificates, [key.certificate])
        XCTAssertTrue(key.certificate.hasPrefix("-----BEGIN CERTIFICATE-----"))
    }

    // MARK: - Device keys

    func testCreatedKeysAreUniqueSoftwareKeysThatCanBeDeleted() async throws {
        let keys = InMemoryDeviceKeyVault()
        let service = makeService(api: ScriptedPairingApi(), keys: keys)

        let first = try await service.createDeviceKey()
        let second = try await service.createDeviceKey()

        XCTAssertNotEqual(first.keyReference, second.keyReference)
        XCTAssertTrue(first.keyReference.hasPrefix(CorePairingService.keyReferencePrefix))
        XCTAssertFalse(first.storedInSecureEnclave)
        XCTAssertEqual(keys.references, [first.keyReference, second.keyReference])
        try await service.deleteDeviceKey(reference: first.keyReference)
        try await service.deleteDeviceKey(reference: first.keyReference)
        XCTAssertEqual(keys.references, [second.keyReference])
    }

    func testAFailedCertificateLeavesNoKeyBehind() async throws {
        let keys = InMemoryDeviceKeyVault()
        keys.failsNextCertificate = true
        let service = makeService(api: ScriptedPairingApi(), keys: keys)

        do {
            _ = try await service.createDeviceKey()
            XCTFail("Expected the key creation to fail")
        } catch {
            XCTAssertTrue(keys.references.isEmpty)
        }
    }

    func testACancelledCreationLeavesNoKeyBehind() async throws {
        let keys = InMemoryDeviceKeyVault()
        let service = makeService(api: ScriptedPairingApi(), keys: keys)
        let task = Task {
            withUnsafeCurrentTask { $0?.cancel() }
            return try await service.createDeviceKey()
        }

        do {
            _ = try await task.value
            XCTFail("A cancelled creation must not return a key")
        } catch {
            XCTAssertTrue(error is CancellationError)
        }
        XCTAssertTrue(keys.references.isEmpty)
    }

    func testTheKeychainTagIsTheReferencesUTF8Bytes() {
        XCTAssertEqual(DeviceKey.tag(forReference: "subspace.device.A"), Data("subspace.device.A".utf8))
    }

    // MARK: - GET /api/v1/me

    func testConfirmationSignsForTheProfilesAudience() async throws {
        let keys = InMemoryDeviceKeyVault()
        let api = ScriptedPairingApi()
        let service = makeService(api: api, keys: keys)
        let (identity, key) = try confirmed(keys: keys)

        let outcome = await service.confirmIdentity(link: try link(), deviceKey: key, tokenProfile: identity.tokenProfile)

        guard case .success(let member, _) = outcome else {
            return XCTFail("Expected the member, got \(outcome)")
        }
        XCTAssertEqual(member, PairedMember(userID: "member-1", displayName: "Corin Tarrowmere"))
        XCTAssertEqual(api.confirmAudiences, ["audience-1"])
    }

    func testOnlyAMeRevocationIsADeviceRevocation() async throws {
        let keys = InMemoryDeviceKeyVault()
        let service = makeService(api: ScriptedPairingApi(confirms: [.deviceRevoked]), keys: keys)
        let (identity, _) = try confirmed(keys: keys)

        guard case .deviceRevoked = await service.checkIdentity(identity) else {
            return XCTFail("Expected the revocation")
        }
    }

    func testA401IsCheckedOnlyWhenTheDeviceClockAgreesWithTheAPI() async throws {
        let keys = InMemoryDeviceKeyVault()
        let (identity, _) = try confirmed(keys: keys)
        let cases: [(String?, Bool)] = [
            (ScriptedPairingApi.httpDate(now), true),
            (ScriptedPairingApi.httpDate(now.addingTimeInterval(-5)), true),
            (ScriptedPairingApi.httpDate(now.addingTimeInterval(-6)), false),
            (ScriptedPairingApi.httpDate(now.addingTimeInterval(58)), true),
            (ScriptedPairingApi.httpDate(now.addingTimeInterval(59)), false),
            ("not a date", false),
            (nil, false),
        ]
        for (header, checked) in cases {
            let api = ScriptedPairingApi(confirms: [.refused(status: 401)])
            let service = makeService(api: api, keys: keys)
            api.dateHeader = { header }
            let outcome = await service.checkIdentity(identity)
            switch outcome {
            case .unauthorisedWithCheckedToken:
                XCTAssertTrue(checked, "\(header ?? "nil") should not be checked")
            case .definiteRefusal(401, _):
                XCTAssertFalse(checked, "\(header ?? "nil") should be checked")
            default:
                XCTFail("Unexpected \(outcome)")
            }
        }
    }

    func testAProxyChallengeOrAMissingKeyIsUnknown() async throws {
        let keys = InMemoryDeviceKeyVault()
        let (identity, _) = try confirmed(keys: keys)
        let challenged = makeService(api: ScriptedPairingApi(confirms: [.unknown(reason: .invalidResponse)]), keys: keys)
        guard case .unknown = await challenged.checkIdentity(identity) else {
            return XCTFail("A proxy challenge must stay unknown")
        }
        try keys.deleteKey(reference: identity.deviceKey.keyReference)
        let api = ScriptedPairingApi()
        guard case .unknown = await makeService(api: api, keys: keys).checkIdentity(identity) else {
            return XCTFail("A missing key must stay unknown")
        }
        XCTAssertTrue(api.confirmAudiences.isEmpty)
    }

    func testTheIdentityCheckUsesTheStoredOriginAndPin() async throws {
        let keys = InMemoryDeviceKeyVault()
        let origins = OriginLog()
        let service = makeService(api: ScriptedPairingApi(), keys: keys, origins: origins)
        let (identity, _) = try confirmed(keys: keys)

        _ = await service.checkIdentity(identity)

        XCTAssertEqual(origins.entries.map(\.origin), ["https://api.example.com"])
        XCTAssertEqual(origins.entries.map(\.ca), [nil])
    }

    func testTheRealClientRefusesAnInsecureStoredOrigin() async throws {
        let keys = InMemoryDeviceKeyVault()
        var (identity, _) = try confirmed(keys: keys)
        identity = ConfirmedPairingIdentity(
            api: "http://api.example.com", caFingerprint: nil, deviceKey: identity.deviceKey,
            tokenProfile: identity.tokenProfile, member: identity.member, pairedAt: identity.pairedAt
        )
        guard case .unknown = await CorePairingService(keys: keys).checkIdentity(identity) else {
            return XCTFail("An insecure origin must not be contacted")
        }
    }

    func testUnpairCannotRevokeThroughTheAPIYet() async throws {
        let outcome = await CorePairingService(keys: InMemoryDeviceKeyVault()).unpairDevice(
            api: "https://api.example.com", trustMode: .systemTrust,
            deviceKey: pairingTestKey("k"), tokenProfile: DeviceTokenProfile(audience: "a")
        )
        XCTAssertEqual(outcome, .unreachable)
    }

    func testAPIDatesParseOnlyIMFFixdate() {
        XCTAssertEqual(CorePairingService.apiDate("Sat, 10 Oct 2026 10:00:00 GMT"), Date(timeIntervalSince1970: 1_791_626_400))
        XCTAssertNil(CorePairingService.apiDate("2026-10-10T10:00:00Z"))
        XCTAssertNil(CorePairingService.apiDate(nil))
    }

    func testAnOutOfRangeAPIDateIsRefusedRatherThanRolledOver() {
        XCTAssertNil(CorePairingService.apiDate("Thu, 31 Sep 2026 10:00:00 GMT"))
        XCTAssertNil(CorePairingService.apiDate("Sat, 10 Oct 2026 10:61:00 GMT"))
    }

    /// A clock stepped back during `/me` hides how far apart the clocks were, so its 401 is not
    /// checked: it must never unlock a new link.
    func testABackwardClockStepDuringMeIsNeverAChecked401() {
        let sentAt = now
        let receivedAt = now.addingTimeInterval(-30)
        XCTAssertFalse(CorePairingService.clockAgrees(sentAt: sentAt, receivedAt: receivedAt, apiDate: receivedAt))
        XCTAssertTrue(CorePairingService.clockAgrees(sentAt: sentAt, receivedAt: sentAt, apiDate: sentAt))
    }
}

final class OriginLog: @unchecked Sendable {
    private let lock = NSLock()
    private var stored: [(origin: String, ca: String?)] = []

    var entries: [(origin: String, ca: String?)] { lock.withLock { stored } }

    func append(_ origin: String, _ ca: String?) {
        lock.withLock { stored.append((origin, ca)) }
    }
}
