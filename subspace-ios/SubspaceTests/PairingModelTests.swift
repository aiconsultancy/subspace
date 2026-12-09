import XCTest
@testable import Subspace

@MainActor
final class PairingModelTests: XCTestCase {
    private let baseNow = Date(timeIntervalSince1970: 1_800_000_000)
    private let validInvite = "spair1.0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ-_"

    private func makeLink(
        api: String = "https%3A%2F%2Fapi.example.com",
        exp: UInt64 = 1_800_000_300,
        version: String = "1",
        extra: String = ""
    ) -> String {
        "subspace://pair#v=\(version)&api=\(api)&invite=\(validInvite)&exp=\(exp)\(extra)"
    }

    private func makeHarness(
        service: FakePairingService = FakePairingService(),
        store: InMemoryPairingIdentityStore = InMemoryPairingIdentityStore(),
        now: Date? = nil,
        monotonicStep: Duration = .seconds(5)
    ) -> (PairingModel, FakePairingService, InMemoryPairingIdentityStore, TestWallClock, TestMonotonicClock, TestSleeper) {
        let wallClock = TestWallClock(now: now ?? baseNow)
        let monotonicClock = TestMonotonicClock()
        let sleeper = TestSleeper(monotonicClock: monotonicClock, stepOverride: monotonicStep)
        let model = PairingModel(
            service: service,
            store: store,
            wallClock: wallClock,
            monotonicClock: monotonicClock,
            sleeper: sleeper,
            pasteboard: TestPasteboard(value: nil),
            deviceLabelProvider: TestDeviceLabelProvider(label: "iPhone (Test Phone)")
        )
        return (model, service, store, wallClock, monotonicClock, sleeper)
    }

    // MARK: - Expiry & link validation (A-03, A-04, REQ-02, REQ-04)

    func testRefusesExpiredLinkBeforeAnyRequest() async throws {
        let (model, service, store, _, _, _) = makeHarness(now: baseNow)
        // 301 seconds past exp (> 5 minutes)
        let expiredExp = UInt64(baseNow.timeIntervalSince1970) - 301
        await model.openLink(makeLink(exp: expiredExp))

        XCTAssertEqual(service.profileCallCount, 0)
        XCTAssertTrue(service.redeemCalls.isEmpty)
        XCTAssertNil(try store.loadPendingIdentity())
        XCTAssertNil(try store.loadConfirmedIdentity())
        guard case .unpaired(let notice) = model.state else {
            return XCTFail("Expected unpaired state, got \(model.state)")
        }
        XCTAssertEqual(notice?.kind, .error)
        XCTAssertTrue(notice?.message.contains("expired") == true)
    }

    func testRefusesExpiredLinkAgainstAPIDateBeforeRedeeming() async throws {
        // Device clock is within 5 minutes, but API Date is 6 minutes past exp.
        let exp = UInt64(baseNow.timeIntervalSince1970)
        let apiDate = baseNow.addingTimeInterval(360)
        let service = FakePairingService(
            profileOutcomes: [.success(DeviceTokenProfile(audience: "https://api.example.com"), apiDate: apiDate)]
        )
        let (model, _, store, _, _, _) = makeHarness(service: service, now: baseNow)

        await model.openLink(makeLink(exp: exp))

        XCTAssertEqual(service.profileCallCount, 1)
        XCTAssertTrue(service.redeemCalls.isEmpty)
        XCTAssertNil(try store.loadPendingIdentity())
        guard case .unpaired(let notice) = model.state else {
            return XCTFail("Expected unpaired state, got \(model.state)")
        }
        XCTAssertTrue(notice?.message.contains("expired") == true)
    }

    func testRefusesInvalidLinksAndStoresNothing() async throws {
        let (model, service, store, _, _, _) = makeHarness()

        await model.openLink(makeLink(version: "2"))
        XCTAssertEqual(service.profileCallCount, 0)
        XCTAssertNil(try store.loadPendingIdentity())

        await model.openLink(makeLink(api: "http%3A%2F%2Fapi.example.com"))
        XCTAssertEqual(service.profileCallCount, 0)
        XCTAssertNil(try store.loadPendingIdentity())
        guard case .unpaired(let notice) = model.state else {
            return XCTFail("Expected unpaired state")
        }
        XCTAssertTrue(notice?.message.contains("HTTPS") == true)
    }

    func testRefusesHeadscaleKeyLinkUntilTask10() async throws {
        let (model, service, store, _, _, _) = makeHarness()
        let link = makeLink(extra: "&control=https%3A%2F%2Fheadscale.example.com&key=hskey-test123")
        await model.openLink(link)

        XCTAssertEqual(service.profileCallCount, 0)
        XCTAssertTrue(service.redeemCalls.isEmpty)
        XCTAssertNil(try store.loadPendingIdentity())
        guard case .unpaired(let notice) = model.state else {
            return XCTFail("Expected unpaired state")
        }
        XCTAssertEqual(notice?.kind, .error)
    }

    // MARK: - Happy path (REQ-04)

    func testSuccessfulPairingPromotesPendingIdentityAndDiscardsInvite() async throws {
        let (model, service, store, _, _, _) = makeHarness()
        await model.openLink(makeLink())

        XCTAssertEqual(service.profileCallCount, 1)
        XCTAssertEqual(service.redeemCalls.count, 1)
        XCTAssertEqual(service.redeemCalls.first?.deviceLabel, "iPhone (Test Phone)")
        XCTAssertEqual(service.confirmCalls.count, 1)

        XCTAssertNil(try store.loadPendingIdentity())
        XCTAssertNil(try store.loadPendingInviteSecret())

        let confirmed = try XCTUnwrap(try store.loadConfirmedIdentity())
        XCTAssertEqual(confirmed.member.displayName, "Corin Tarrowmere")
        XCTAssertEqual(model.confirmedIdentity, confirmed)
    }

    // MARK: - Invite unusable (A-03, A-15, REQ-04)

    func testInviteUnusableWithConfirmingMeSucceeds() async throws {
        let service = FakePairingService(
            redeemOutcomes: [.inviteUnusable(apiDate: baseNow)],
            confirmOutcomes: [.success(PairedMember(userID: "u1", displayName: "Corin Tarrowmere"), apiDate: baseNow)]
        )
        let (model, _, store, _, _, _) = makeHarness(service: service)

        await model.openLink(makeLink())

        XCTAssertTrue(model.isPaired)
        XCTAssertEqual(model.confirmedIdentity?.member.displayName, "Corin Tarrowmere")
        XCTAssertNil(try store.loadPendingIdentity())
        XCTAssertNil(try store.loadPendingInviteSecret())
    }

    func testInviteUnusableWithMe401UnlocksNewLinkAndDeletesAbandonedKeyAfterNextSuccess() async throws {
        let service = FakePairingService(
            redeemOutcomes: [
                .inviteUnusable(apiDate: baseNow),
                .success(
                    RedemptionResult(
                        memberID: "m1",
                        organisationID: "o1",
                        credentialID: "c2",
                        fingerprint: String(repeating: "b", count: 64),
                        scopes: ["api", "irc"]
                    ),
                    apiDate: baseNow
                ),
            ],
            confirmOutcomes: [
                .definiteRefusal(statusCode: 401, problemType: "about:blank", apiDate: baseNow),
                .success(PairedMember(userID: "m1", displayName: "Corin Tarrowmere"), apiDate: baseNow),
            ]
        )
        let (model, _, store, _, _, _) = makeHarness(service: service)

        await model.openLink(makeLink())

        guard case .inviteUnusable(let message) = model.state else {
            return XCTFail("Expected inviteUnusable state, got \(model.state)")
        }
        XCTAssertTrue(message.contains("can no longer be used"))
        XCTAssertNil(try store.loadPendingIdentity())
        XCTAssertNil(try store.loadPendingInviteSecret())
        // Abandoned pending key is NOT deleted until a later pairing is confirmed (REQ-04).
        XCTAssertEqual(try store.loadAbandonedKeyReferences(), ["fake-key-1"])
        XCTAssertTrue(service.deletedKeyReferences.isEmpty)

        // Pair again with a new link -> uses a new key and deletes fake-key-1 once confirmed.
        await model.openLink(makeLink())

        XCTAssertTrue(model.isPaired)
        XCTAssertEqual(model.confirmedIdentity?.deviceKey.keyReference, "fake-key-2")
        XCTAssertEqual(service.deletedKeyReferences, ["fake-key-1"])
        XCTAssertTrue(try store.loadAbandonedKeyReferences().isEmpty)
    }

    // MARK: - Unknown response, retry, and 15-minute budget (A-15, REQ-04)

    func testUnknownRedemptionFollowedByConfirmingMeSucceeds() async throws {
        let service = FakePairingService(
            redeemOutcomes: [.unknown(apiDate: nil)],
            confirmOutcomes: [.success(PairedMember(userID: "m1", displayName: "Corin Tarrowmere"), apiDate: baseNow)]
        )
        let (model, _, _, _, _, _) = makeHarness(service: service)

        await model.openLink(makeLink())

        XCTAssertTrue(model.isPaired)
        XCTAssertEqual(service.redeemCalls.count, 1)
        XCTAssertEqual(service.confirmCalls.count, 1)
    }

    func testUnknownRedemptionThenMe401RetriesSameKeyAndSucceeds() async throws {
        let service = FakePairingService(
            redeemOutcomes: [
                .unknown(apiDate: nil),
                .success(
                    RedemptionResult(
                        memberID: "m1",
                        organisationID: "o1",
                        credentialID: "c1",
                        fingerprint: String(repeating: "a", count: 64),
                        scopes: ["api", "irc"]
                    ),
                    apiDate: baseNow
                ),
            ],
            confirmOutcomes: [
                .definiteRefusal(statusCode: 401, problemType: "about:blank", apiDate: baseNow),
                .success(PairedMember(userID: "m1", displayName: "Corin Tarrowmere"), apiDate: baseNow),
            ]
        )
        let (model, _, _, _, _, _) = makeHarness(service: service)

        await model.openLink(makeLink())

        XCTAssertTrue(model.isPaired)
        XCTAssertEqual(service.redeemCalls.count, 2)
        // Retries use the exact same pending key!
        XCTAssertEqual(service.redeemCalls[0].keyReference, service.redeemCalls[1].keyReference)
    }

    func testBudgetExhaustedKeepsPendingIdentityAndCheckAgainStartsFreshBudget() async throws {
        let service = FakePairingService(
            defaultRedeemOutcome: .unknown(apiDate: nil),
            defaultConfirmOutcome: .unknown(apiDate: nil)
        )
        let (model, _, store, _, _, _) = makeHarness(
            service: service,
            monotonicStep: .seconds(500)
        )

        await model.openLink(makeLink())

        guard case .unresolved(let pending, _, nil) = model.state else {
            return XCTFail("Expected unresolved state, got \(model.state)")
        }
        XCTAssertEqual(try store.loadPendingIdentity(), pending)
        XCTAssertNotNil(try store.loadPendingInviteSecret())

        // Now API recovers; tapping Check again starts a fresh 15-minute budget and confirms!
        service.defaultConfirmOutcome = .success(
            PairedMember(userID: "m1", displayName: "Corin Tarrowmere"),
            apiDate: baseNow
        )
        await model.checkAgain()

        XCTAssertTrue(model.isPaired)
        XCTAssertNil(try store.loadPendingIdentity())
    }

    func testWallClockJumpDoesNotExhaustSharedMonotonicBudget() async throws {
        let service = FakePairingService(
            redeemOutcomes: [
                .unknown(apiDate: nil),
                .success(
                    RedemptionResult(
                        memberID: "m1",
                        organisationID: "o1",
                        credentialID: "c1",
                        fingerprint: String(repeating: "a", count: 64),
                        scopes: ["api", "irc"]
                    ),
                    apiDate: baseNow.addingTimeInterval(3600)
                ),
            ],
            confirmOutcomes: [
                .unknown(apiDate: nil),
                .success(PairedMember(userID: "m1", displayName: "Corin Tarrowmere"), apiDate: baseNow),
            ]
        )
        let wallClock = TestWallClock(now: baseNow)
        let monotonicClock = TestMonotonicClock()
        // Advance wall clock by 1 hour during the first sleep, but monotonic clock by only 1 second.
        let sleeper = TestSleeper(
            monotonicClock: monotonicClock,
            stepOverride: .seconds(1),
            onSleep: { wallClock.advance(by: 3600) }
        )
        let model = PairingModel(
            service: service,
            store: InMemoryPairingIdentityStore(),
            wallClock: wallClock,
            monotonicClock: monotonicClock,
            sleeper: sleeper,
            pasteboard: TestPasteboard(value: nil),
            deviceLabelProvider: TestDeviceLabelProvider(label: "iPhone (Test)")
        )

        await model.openLink(makeLink())
        XCTAssertTrue(model.isPaired)
    }

    func testOtherDefiniteRefusalContinuesConfirmingWithMe() async throws {
        let service = FakePairingService(
            redeemOutcomes: [.definiteRefusal(statusCode: 409, problemType: "urn:subspace:problem:credential-conflict", apiDate: baseNow)],
            confirmOutcomes: [.success(PairedMember(userID: "m1", displayName: "Corin Tarrowmere"), apiDate: baseNow)]
        )
        let (model, _, _, _, _, _) = makeHarness(service: service)

        await model.openLink(makeLink())

        XCTAssertTrue(model.isPaired)
        XCTAssertEqual(service.redeemCalls.count, 1)
        XCTAssertEqual(service.confirmCalls.count, 1)
    }

    // MARK: - Restart persistence & pending protection (A-15, REQ-04)

    func testRestartKeepsPendingIdentityAndRejectsOverwriteByNewLink() async throws {
        let store = InMemoryPairingIdentityStore()
        let firstService = FakePairingService(
            defaultRedeemOutcome: .unknown(apiDate: nil),
            defaultConfirmOutcome: .unknown(apiDate: nil)
        )
        let (firstModel, _, _, _, _, _) = makeHarness(
            service: firstService,
            store: store,
            monotonicStep: .seconds(500)
        )

        await firstModel.openLink(makeLink())
        let storedPending = try XCTUnwrap(try store.loadPendingIdentity())

        // Simulate app restart with a fresh model and fresh monotonic clock against the same store.
        let secondService = FakePairingService(
            defaultRedeemOutcome: .unknown(apiDate: nil),
            defaultConfirmOutcome: .success(
                PairedMember(userID: "m1", displayName: "Corin Tarrowmere"),
                apiDate: baseNow
            )
        )
        let (restartedModel, _, _, _, _, _) = makeHarness(
            service: secondService,
            store: store,
            monotonicStep: .seconds(5)
        )

        // Before restore finishes, opening another link must NOT overwrite the pending identity.
        await restartedModel.openLink(makeLink(api: "https%3A%2F%2Fother.example.com"))
        XCTAssertEqual(try store.loadPendingIdentity(), storedPending)
        XCTAssertNotNil(restartedModel.transientBanner)

        // Launch restoration reconciles with a fresh budget and completes pairing.
        await restartedModel.restoreOnLaunch()
        XCTAssertTrue(restartedModel.isPaired)
        XCTAssertEqual(restartedModel.confirmedIdentity?.deviceKey, storedPending.deviceKey)
    }

    // MARK: - Device revocation & Unpair (A-11, A-16, A-19, REQ-09)

    func testDeviceRevokedWipesIdentityAndDeletesKey() async throws {
        let service = FakePairingService(
            redeemOutcomes: [.unknown(apiDate: nil)],
            confirmOutcomes: [.deviceRevoked(apiDate: baseNow)]
        )
        let (model, _, store, _, _, _) = makeHarness(service: service)

        await model.openLink(makeLink())

        XCTAssertFalse(model.isPaired)
        XCTAssertNil(try store.loadPendingIdentity())
        XCTAssertNil(try store.loadConfirmedIdentity())
        XCTAssertEqual(service.deletedKeyReferences, ["fake-key-1"])
        guard case .unpaired(let notice) = model.state else {
            return XCTFail("Expected unpaired state")
        }
        XCTAssertTrue(notice?.message.contains("revoked") == true)
    }

    func testUnpairWorksOfflineAndInstructsRevokingFromDesktop() async throws {
        let service = FakePairingService(defaultUnpairOutcome: .unreachable)
        let (model, _, store, _, _, _) = makeHarness(service: service)

        await model.openLink(makeLink())
        XCTAssertTrue(model.isPaired)

        let outcome = await model.unpair()
        XCTAssertEqual(outcome, .unreachable)
        XCTAssertFalse(model.isPaired)
        XCTAssertNil(try store.loadConfirmedIdentity())
        XCTAssertEqual(service.unpairCallCount, 1)
        XCTAssertEqual(service.deletedKeyReferences, ["fake-key-1"])
        guard case .unpaired(let notice) = model.state else {
            return XCTFail("Expected unpaired state")
        }
        XCTAssertTrue(notice?.message.contains("Desktop") == true)
    }

    // MARK: - Certificate messages by trust mode (A-17, REQ-02)

    func testPinnedRootMissingRootMessageNeverOffersInstall() async throws {
        let fingerprint = String(repeating: "a", count: 64)
        let service = FakePairingService(
            profileOutcomes: [.certificateError(.missingRootInChain)]
        )
        let (model, _, store, _, _, _) = makeHarness(service: service)

        await model.openLink(makeLink(extra: "&ca=\(fingerprint)"))

        XCTAssertTrue(service.redeemCalls.isEmpty)
        XCTAssertNil(try store.loadPendingIdentity())
        guard case .unpaired(let notice) = model.state else {
            return XCTFail("Expected unpaired state")
        }
        let message = try XCTUnwrap(notice?.message)
        XCTAssertTrue(message.contains("configure the servers to send it"))
        XCTAssertTrue(message.contains("new pairing link will not help"))
        XCTAssertFalse(message.localizedCaseInsensitiveContains("install"))
    }

    func testSystemTrustUntrustedChainOffersInstallAdvice() async throws {
        let service = FakePairingService(
            profileOutcomes: [.certificateError(.untrustedOrIncompleteChain)]
        )
        let (model, _, _, _, _, _) = makeHarness(service: service)

        await model.openLink(makeLink())

        guard case .unpaired(let notice) = model.state else {
            return XCTFail("Expected unpaired state")
        }
        let message = try XCTUnwrap(notice?.message)
        XCTAssertTrue(message.contains("Certificate Trust Settings"))
        XCTAssertTrue(message.contains("never from this failed connection"))
    }

    // MARK: - Expiry dual-clock deadline & secret redaction (task 09, REQ-12)

    func testExpiryDeadlineEndsOnWhicheverClockExpiresFirst() {
        let deadline = PairingExpiryDeadline(
            expiresAt: baseNow.addingTimeInterval(120),
            referenceNow: baseNow,
            wallNow: baseNow,
            monotonicNow: .seconds(10)
        )
        XCTAssertFalse(deadline.isExpired(wallNow: baseNow.addingTimeInterval(60), monotonicNow: .seconds(70)))
        // Monotonic clock advances through sleep even if wall clock did not:
        XCTAssertTrue(deadline.isExpired(wallNow: baseNow, monotonicNow: .seconds(130)))
        // Wall clock jumps forward even if monotonic clock did not:
        XCTAssertTrue(deadline.isExpired(wallNow: baseNow.addingTimeInterval(121), monotonicNow: .seconds(10)))
    }

    func testOpaquePairingSecretsRedactsInDescriptionsAndDump() {
        let secret = OpaquePairingSecrets(invite: validInvite, headscaleKey: "hskey-secret")
        let descriptions = [String(describing: secret), String(reflecting: secret)]
        var dumped = ""
        dump(secret, to: &dumped)
        for text in descriptions + [dumped] {
            XCTAssertFalse(text.contains(validInvite))
            XCTAssertFalse(text.contains("hskey-secret"))
        }
    }

    // MARK: - Atomic pending Keychain write & wipe errors (REQ-04, REQ-09)

    func testSavePendingIdentityIsAtomicSingleKeychainWriteAndSurvivesSecondWriteFailure() throws {
        let backing = FakeKeychainBacking()
        backing.failOnWriteNumber = 2
        let store = KeychainPairingIdentityStore(service: "com.example.subspace.tests", backing: backing)

        let pending = PendingPairingIdentity(
            api: "https://api.example.com",
            caFingerprint: nil,
            expiresAtUnixSeconds: 1_800_000_300,
            deviceKey: DeviceKeyMaterial(
                keyReference: "key-atomic-1",
                certificateDER: Data([0x30, 0x03, 0x01]),
                fingerprint: String(repeating: "a", count: 64),
                storedInSecureEnclave: false
            ),
            tokenProfile: DeviceTokenProfile(audience: "https://api.example.com"),
            deviceLabel: "iPhone (Test Phone)",
            inviteRefusedAsUnusable: false,
            redemptionSettled: false
        )

        // With a single atomic Keychain item, a failure injected on the 2nd write is never hit.
        try store.savePendingIdentity(pending, inviteSecret: OpaquePairingSecrets(invite: validInvite))
        XCTAssertEqual(backing.writeCount, 1)
        XCTAssertEqual(try store.loadPendingIdentity(), pending)
        XCTAssertEqual(try store.loadPendingInviteSecret()?.exposeInvite(), validInvite)

        // If the single write fails, neither the pending identity nor the invite is left behind.
        let failingBacking = FakeKeychainBacking()
        failingBacking.failOnWriteNumber = 1
        let failingStore = KeychainPairingIdentityStore(service: "com.example.subspace.tests", backing: failingBacking)
        XCTAssertThrowsError(
            try failingStore.savePendingIdentity(pending, inviteSecret: OpaquePairingSecrets(invite: validInvite))
        )
        XCTAssertNil(try failingStore.loadPendingIdentity())
        XCTAssertNil(try failingStore.loadPendingInviteSecret())
    }

    func testKeychainWipeAllAttemptsAllDeletionsAndSurfacesDeleteFailure() throws {
        let backing = FakeKeychainBacking()
        let store = KeychainPairingIdentityStore(service: "com.example.subspace.tests", backing: backing)

        let key = DeviceKeyMaterial(
            keyReference: "key-wipe-1",
            certificateDER: Data([0x30, 0x03]),
            fingerprint: String(repeating: "b", count: 64),
            storedInSecureEnclave: false
        )
        let confirmed = ConfirmedPairingIdentity(
            api: "https://api.example.com",
            caFingerprint: nil,
            deviceKey: key,
            tokenProfile: DeviceTokenProfile(audience: "https://api.example.com"),
            member: PairedMember(userID: "u1", displayName: "Corin Tarrowmere"),
            pairedAt: baseNow
        )
        let pending = PendingPairingIdentity(
            api: "https://api.example.com",
            caFingerprint: nil,
            expiresAtUnixSeconds: 1_800_000_300,
            deviceKey: key,
            tokenProfile: DeviceTokenProfile(audience: "https://api.example.com"),
            deviceLabel: "iPhone (Test Phone)",
            inviteRefusedAsUnusable: false,
            redemptionSettled: false
        )
        try store.saveConfirmedIdentity(confirmed)
        try store.savePendingIdentity(pending, inviteSecret: OpaquePairingSecrets(invite: validInvite))
        try store.addAbandonedKeyReference("abandoned-1")

        backing.failingDeleteAccounts.insert("pairing.confirmed.identity")

        XCTAssertThrowsError(try store.wipeAll())
        // Even though confirmed identity deletion failed, pending and abandoned items were still cleared.
        XCTAssertNil(try store.loadPendingIdentity())
        XCTAssertNil(try store.loadPendingInviteSecret())
        XCTAssertTrue(try store.loadAbandonedKeyReferences().isEmpty)
    }
}

// MARK: - Test doubles

private final class TestWallClock: WallClock, @unchecked Sendable {
    private let lock = NSLock()
    private var current: Date

    init(now: Date) {
        self.current = now
    }

    func now() -> Date {
        lock.withLock { current }
    }

    func advance(by seconds: TimeInterval) {
        lock.withLock { current = current.addingTimeInterval(seconds) }
    }
}

private final class TestMonotonicClock: MonotonicClock, @unchecked Sendable {
    private let lock = NSLock()
    private var current: Duration

    init(initial: Duration = .zero) {
        self.current = initial
    }

    func now() -> Duration {
        lock.withLock { current }
    }

    func advance(by duration: Duration) {
        lock.withLock { current += duration }
    }
}

private final class TestSleeper: RetrySleeper, @unchecked Sendable {
    private let monotonicClock: TestMonotonicClock
    private let stepOverride: Duration?
    private let onSleep: (@Sendable () -> Void)?

    init(
        monotonicClock: TestMonotonicClock,
        stepOverride: Duration? = nil,
        onSleep: (@Sendable () -> Void)? = nil
    ) {
        self.monotonicClock = monotonicClock
        self.stepOverride = stepOverride
        self.onSleep = onSleep
    }

    func sleep(for duration: Duration) async throws {
        monotonicClock.advance(by: stepOverride ?? duration)
        onSleep?()
    }
}

private struct TestPasteboard: PasteboardReading {
    let value: String?
    @MainActor func readString() -> String? { value }
}

private struct TestDeviceLabelProvider: DeviceLabelProviding {
    let label: String
    @MainActor func deviceLabel() -> String { label }
}

private final class FakeKeychainBacking: KeychainItemBacking, @unchecked Sendable {
    private let lock = NSLock()
    private var storage: [String: Data] = [:]
    var failOnWriteNumber: Int?
    var failingDeleteAccounts: Set<String> = []
    private(set) var writeCount = 0

    func loadData(service: String, account: String) throws -> Data? {
        lock.withLock { storage[account] }
    }

    func saveData(_ data: Data, service: String, account: String) throws {
        try lock.withLock {
            writeCount += 1
            if let failOnWriteNumber, writeCount == failOnWriteNumber {
                throw PairingIdentityStoreError.keychainStatus(errSecIO)
            }
            storage[account] = data
        }
    }

    func deleteItem(service: String, account: String) throws {
        try lock.withLock {
            if failingDeleteAccounts.contains(account) {
                throw PairingIdentityStoreError.keychainStatus(errSecIO)
            }
            storage.removeValue(forKey: account)
        }
    }
}
