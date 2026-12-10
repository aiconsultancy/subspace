import XCTest
@testable import Subspace

@MainActor
final class PairingModelTests: XCTestCase {
    private let baseNow = pairingTestNow

    private func makeLink(
        api: String = "https%3A%2F%2Fapi.example.com",
        invite: String = pairingTestInvite,
        exp: UInt64 = 1_800_000_300,
        version: String = "1",
        extra: String = ""
    ) -> String {
        pairingTestLink(api: api, invite: invite, exp: exp, version: version, extra: extra)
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

    func testRechecksExpiryWhenTheApprovedLinkReachesItsFirstRequest() async throws {
        let (model, service, store, wallClock, _, _) = makeHarness()

        await model.openLink(makeLink(), source: .external)
        let link = try XCTUnwrap(model.linkAwaitingApproval)
        wallClock.advance(by: 15 * 60)
        await model.approveLink(link)?.value

        XCTAssertEqual(service.profileCallCount, 0)
        XCTAssertNil(try store.loadPendingRecord())
        guard case .unpaired(let notice) = model.state else {
            return XCTFail("Expected unpaired state, got \(model.state)")
        }
        XCTAssertTrue(notice?.message.contains("expired") == true)
    }

    func testShowsTheExpiryDeadlineWhileFetchingTheProfile() async throws {
        let gate = TestGate()
        let service = FakePairingService()
        service.onFetchProfile = { await gate.wait() }
        let (model, _, _, _, monotonicClock, _) = makeHarness(service: service)

        let opening = Task { await model.openLink(makeLink(exp: 1_800_000_300)) }
        await gate.waitForArrival()
        XCTAssertEqual(model.linkExpiryRemaining(), 300)
        monotonicClock.advance(by: .seconds(100))
        XCTAssertEqual(model.linkExpiryRemaining(), 200)

        await gate.open()
        await opening.value
        XCTAssertNil(model.linkExpiryRemaining())
    }

    func testRefusesAnImplausiblyDistantExpiryWithoutTrapping() async throws {
        let (model, service, store, _, _, _) = makeHarness()

        await model.openLink(makeLink(exp: UInt64.max))
        await model.openLink(makeLink(exp: UInt64.max), source: .external)

        XCTAssertEqual(service.profileCallCount, 0)
        XCTAssertNil(model.linkAwaitingApproval)
        XCTAssertNil(try store.loadPendingRecord())
        guard case .unpaired(let notice) = model.state else {
            return XCTFail("Expected unpaired state, got \(model.state)")
        }
        XCTAssertTrue(notice?.message.contains("too far in the future") == true)
    }

    func testExpiryDeadlineClampsHugeAndNegativeValues() {
        let far = PairingExpiryDeadline(
            expiresAt: Date(timeIntervalSince1970: 1e300),
            referenceNow: baseNow,
            wallNow: baseNow,
            monotonicNow: .seconds(Int64.max / 2)
        )
        XCTAssertFalse(far.isExpired(wallNow: baseNow, monotonicNow: .seconds(Int64.max / 2)))
        XCTAssertEqual(PairingExpiryDeadline.countdownSeconds(.infinity), Int.max)
        XCTAssertEqual(PairingExpiryDeadline.countdownSeconds(-.infinity), 0)
        XCTAssertEqual(PairingExpiryDeadline.countdownSeconds(.nan), 0)
        XCTAssertEqual(PairingExpiryDeadline.countdownSeconds(299.2), 300)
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
        XCTAssertNil(try store.loadPendingRecord())

        let confirmed = try XCTUnwrap(try store.loadConfirmedIdentity())
        XCTAssertEqual(confirmed.member.displayName, "Corin Tarrowmere")
        XCTAssertEqual(model.confirmedIdentity, confirmed)
    }

    func testDeviceLabelFitsTheAPILineRule() async throws {
        let service = FakePairingService()
        let monotonicClock = TestMonotonicClock()
        let model = PairingModel(
            service: service,
            store: InMemoryPairingIdentityStore(),
            wallClock: TestWallClock(now: baseNow),
            monotonicClock: monotonicClock,
            sleeper: TestSleeper(monotonicClock: monotonicClock),
            pasteboard: TestPasteboard(value: nil),
            deviceLabelProvider: TestDeviceLabelProvider(
                label: "  iPhone\u{0} (Corin\n\u{7F}\t" + String(repeating: "é👍", count: 100) + ")  "
            )
        )

        await model.openLink(makeLink())

        let label = try XCTUnwrap(service.redeemCalls.first?.deviceLabel)
        XCTAssertTrue(label.hasPrefix("iPhone (Corin"))
        XCTAssertLessThanOrEqual(label.utf16.count, 120)
        XCTAssertFalse(label.unicodeScalars.contains { $0.value < 32 || $0.value == 127 })
        XCTAssertEqual(label, label.trimmingCharacters(in: .whitespacesAndNewlines))
    }

    func testAKeyThatCannotBeSavedOrDeletedIsListedAsAbandoned() async throws {
        let store = FailingPairingIdentityStore()
        store.failPendingSave = true
        let service = FakePairingService()
        service.failingKeyDeletions = ["fake-key-1"]
        let model = pairingTestModel(service: service, store: store)

        await model.openLink(makeLink())

        XCTAssertTrue(service.redeemCalls.isEmpty)
        XCTAssertNil(try store.loadPendingRecord())
        XCTAssertEqual(try store.loadAbandonedKeyReferences(), ["fake-key-1"])
    }

    func testAKeyCreatedForAStoppedAttemptIsListedIfItCannotBeDeleted() async throws {
        let gate = TestGate()
        let store = InMemoryPairingIdentityStore()
        let service = FakePairingService()
        service.onCreateDeviceKey = { await gate.wait() }
        service.failingKeyDeletions = ["fake-key-1"]
        let model = pairingTestModel(service: service, store: store)

        let opening = Task { await model.openLink(makeLink()) }
        await gate.waitForArrival()
        // The key arrives after the attempt stops, so it is unwanted and its deletion fails.
        model.cancel()
        await gate.open()
        await opening.value

        XCTAssertTrue(service.redeemCalls.isEmpty)
        XCTAssertNil(try store.loadPendingRecord())
        XCTAssertEqual(try store.loadAbandonedKeyReferences(), ["fake-key-1"])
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
        XCTAssertNil(try store.loadPendingRecord())
    }

    func testInviteUnusableWithMe401UnlocksNewLinkAndDeletesAbandonedKeyAfterNextSuccess() async throws {
        let service = FakePairingService(
            redeemOutcomes: [
                .inviteUnusable(apiDate: baseNow),
                .success((), apiDate: baseNow),
            ],
            confirmOutcomes: [
                .unauthorisedWithCheckedToken(apiDate: baseNow),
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
        XCTAssertNil(try store.loadPendingRecord())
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

    func testUnusableReplacementInviteRestoresTheConfirmedSession() async throws {
        let previous = pairingTestConfirmed(keyReference: "previous-key")
        let store = InMemoryPairingIdentityStore(confirmedIdentity: previous)
        let service = FakePairingService(
            redeemOutcomes: [.inviteUnusable(apiDate: baseNow)],
            confirmOutcomes: [.unauthorisedWithCheckedToken(apiDate: baseNow)]
        )
        let model = pairingTestModel(service: service, store: store)

        await model.openLink(makeLink())
        await model.approveLink(try XCTUnwrap(model.linkAwaitingApproval))?.value

        XCTAssertEqual(model.state, .paired(previous))
        XCTAssertTrue(model.transientBanner?.message.contains("can no longer be used") == true)
        XCTAssertTrue(service.deletedKeyReferences.isEmpty)

        // The next in-app link must still ask before replacing the stored identity.
        await model.openLink(makeLink())
        XCTAssertNotNil(model.linkAwaitingApproval)
        XCTAssertEqual(service.profileCallCount, 1)
    }

    func testAnUnreadableIdentityBlocksLinksUntilTryAgain() async throws {
        let previous = pairingTestConfirmed(keyReference: "previous-key")
        let store = FailingPairingIdentityStore(inner: InMemoryPairingIdentityStore(confirmedIdentity: previous))
        store.failConfirmedRead = true
        let service = FakePairingService()
        let model = pairingTestModel(service: service, store: store)

        // An unreadable identity is never treated as absent, so no link can replace it.
        await model.openLink(makeLink())
        XCTAssertNil(model.linkAwaitingApproval)
        XCTAssertEqual(service.profileCallCount, 0)
        guard case .storageError = model.state else {
            return XCTFail("Expected storage error, got \(model.state)")
        }

        store.failConfirmedRead = false
        await model.retryStorage()
        await model.openLink(makeLink())
        XCTAssertTrue(model.approvalReplacesIdentity)
        XCTAssertEqual(service.profileCallCount, 0)
        XCTAssertEqual(try store.loadConfirmedIdentity(), previous)
    }

    func testInviteUnusableWithAPlain401OrTransportFailureNeverUnlocksANewLink() async throws {
        let service = FakePairingService(
            redeemOutcomes: [.inviteUnusable(apiDate: baseNow)],
            confirmOutcomes: [.definiteRefusal(statusCode: 401, apiDate: baseNow)],
            defaultConfirmOutcome: .unknown(apiDate: nil)
        )
        let (model, _, store, _, _, _) = makeHarness(service: service, monotonicStep: .seconds(500))

        await model.openLink(makeLink())

        guard case .unresolved(let pending, _, nil) = model.state else {
            return XCTFail("Expected unresolved state, got \(model.state)")
        }
        XCTAssertTrue(pending.inviteRefusedAsUnusable)
        XCTAssertEqual(try store.loadPendingIdentity(), pending)
        XCTAssertTrue(try store.loadAbandonedKeyReferences().isEmpty)
    }

    func testExternalLinkShowsItsHostAndWaitsForAnInAppTap() async throws {
        let (model, service, store, _, _, _) = makeHarness()

        await model.openLink(makeLink(), source: .external)

        XCTAssertEqual(model.linkAwaitingApproval?.host, "api.example.com")
        XCTAssertEqual(service.profileCallCount, 0)
        XCTAssertNil(try store.loadPendingRecord())

        await model.approveLink(try XCTUnwrap(model.linkAwaitingApproval))?.value
        XCTAssertNil(model.linkAwaitingApproval)
        XCTAssertTrue(model.isPaired)
    }

    func testApprovalShowsTheFullOriginIncludingThePort() async throws {
        let (model, _, _, _, _, _) = makeHarness()

        await model.openLink(makeLink(api: "https%3A%2F%2Fapi.example.test%3A8443"), source: .external)

        XCTAssertEqual(model.linkAwaitingApproval?.displayOrigin, "https://api.example.test:8443")
    }

    func testApprovalBracketsAnIPv6Host() async throws {
        let (model, _, _, _, _, _) = makeHarness()

        await model.openLink(makeLink(api: "https%3A%2F%2F%5B2001%3Adb8%3A%3A1%5D%3A8443"), source: .external)
        XCTAssertEqual(model.linkAwaitingApproval?.displayOrigin, "https://[2001:db8::1]:8443")

        model.dismissLinkApproval()
        await model.openLink(makeLink(api: "https%3A%2F%2F%5B2001%3Adb8%3A%3A1%5D"), source: .external)
        XCTAssertEqual(model.linkAwaitingApproval?.displayOrigin, "https://[2001:db8::1]")
    }

    func testApprovalRecordsWhetherItReplacesTheStoredIdentity() async throws {
        let store = FailingPairingIdentityStore(
            inner: InMemoryPairingIdentityStore(confirmedIdentity: pairingTestConfirmed())
        )
        let model = pairingTestModel(service: FakePairingService(), store: store)

        await model.openLink(makeLink())
        // Decided once when the approval is set; a later store change does not alter the prompt.
        try store.inner.deleteConfirmedIdentity()
        XCTAssertTrue(model.approvalReplacesIdentity)

        model.dismissLinkApproval()
        XCTAssertFalse(model.approvalReplacesIdentity)
        await model.openLink(makeLink(), source: .external)
        XCTAssertFalse(model.approvalReplacesIdentity)
    }

    func testReplacingWhilePairedUsesTheApprovedLink() async throws {
        let previous = pairingTestConfirmed(keyReference: "previous-key")
        let store = InMemoryPairingIdentityStore(confirmedIdentity: previous)
        let (model, service, _, _, _, _) = makeHarness(store: store)
        let replacement = pairingTestLink(api: "https%3A%2F%2Freplacement.example.com")

        await model.openLink(replacement)
        XCTAssertEqual(service.profileCallCount, 0)
        let link = try XCTUnwrap(model.linkAwaitingApproval)
        // The alert's dismissal leaves the link to the button, which passes it on directly.
        await model.approveLink(link)?.value

        XCTAssertEqual(model.confirmedIdentity?.api, "https://replacement.example.com")
        XCTAssertEqual(service.deletedKeyReferences, ["previous-key"])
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
                .success((), apiDate: baseNow),
            ],
            confirmOutcomes: [
                .definiteRefusal(statusCode: 401, apiDate: baseNow),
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
        XCTAssertEqual(try store.loadPendingRecord()?.rawLink, makeLink())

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
                .success((), apiDate: baseNow.addingTimeInterval(3600)),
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

    func testChecksTheBudgetBeforeEachRequest() async throws {
        let monotonicClock = TestMonotonicClock()
        let service = FakePairingService(defaultRedeemOutcome: .unknown(apiDate: nil))
        // The redemption request itself outlasts the shared budget.
        service.onRedeemInvite = { monotonicClock.advance(by: .seconds(16 * 60)) }
        let store = InMemoryPairingIdentityStore()
        let model = PairingModel(
            service: service,
            store: store,
            wallClock: TestWallClock(now: baseNow),
            monotonicClock: monotonicClock,
            sleeper: TestSleeper(monotonicClock: monotonicClock),
            pasteboard: TestPasteboard(value: nil),
            deviceLabelProvider: TestDeviceLabelProvider(label: "iPhone (Test Phone)")
        )

        await model.openLink(makeLink())

        XCTAssertEqual(service.redeemCalls.count, 1)
        XCTAssertTrue(service.confirmCalls.isEmpty)
        guard case .unresolved = model.state else {
            return XCTFail("Expected unresolved state, got \(model.state)")
        }
        XCTAssertNotNil(try store.loadPendingRecord())
    }

    func testAbandoningAnAttemptWhoseRecordIsGoneShowsWhatTheStoreHolds() async throws {
        let service = FakePairingService(
            redeemOutcomes: [.definiteRefusal(statusCode: 400, apiDate: baseNow)],
            defaultConfirmOutcome: .definiteRefusal(statusCode: 401, apiDate: baseNow)
        )
        let (model, _, store, _, _, _) = makeHarness(service: service, monotonicStep: .seconds(500))
        await model.openLink(makeLink())
        guard case .unresolved = model.state else {
            return XCTFail("Expected unresolved state, got \(model.state)")
        }
        // Another scene ended the attempt meanwhile.
        try store.deletePendingRecord()

        await model.abandonAfterAdministratorConfirmation()

        guard case .unpaired = model.state else {
            return XCTFail("Expected unpaired state, got \(model.state)")
        }
    }

    func testASettledBadRequestCanBeAbandonedOnceAnAdministratorConfirms() async throws {
        // A 400 settles the invite; /me keeps answering a plain 401, so the budget runs out.
        let service = FakePairingService(
            redeemOutcomes: [.definiteRefusal(statusCode: 400, apiDate: baseNow)],
            defaultConfirmOutcome: .definiteRefusal(statusCode: 401, apiDate: baseNow)
        )
        let (model, _, store, _, _, _) = makeHarness(service: service, monotonicStep: .seconds(500))

        await model.openLink(makeLink())
        guard case .unresolved(let pending, _, _) = model.state else {
            return XCTFail("Expected unresolved state, got \(model.state)")
        }
        XCTAssertTrue(pending.redemptionSettled)
        await model.openLink(makeLink())
        XCTAssertEqual(service.profileCallCount, 1)

        await model.abandonAfterAdministratorConfirmation()

        guard case .unpaired = model.state else {
            return XCTFail("Expected unpaired state, got \(model.state)")
        }
        XCTAssertNil(try store.loadPendingRecord())
        XCTAssertEqual(try store.loadAbandonedKeyReferences(), ["fake-key-1"])
        XCTAssertTrue(service.deletedKeyReferences.isEmpty)

        // A new link now pairs with a new key and deletes the abandoned one once confirmed.
        service.defaultConfirmOutcome = pairingTestMember()
        await model.openLink(makeLink())
        XCTAssertTrue(model.isPaired)
        XCTAssertEqual(model.confirmedIdentity?.deviceKey.keyReference, "fake-key-2")
        XCTAssertEqual(service.deletedKeyReferences, ["fake-key-1"])
    }

    func testAbandoningAPendingReplacementReturnsToTheConfirmedIdentity() async throws {
        let previous = pairingTestConfirmed(keyReference: "previous-key")
        let store = InMemoryPairingIdentityStore(confirmedIdentity: previous)
        let service = FakePairingService(
            defaultRedeemOutcome: .unknown(apiDate: nil),
            defaultConfirmOutcome: .unknown(apiDate: nil)
        )
        let monotonicClock = TestMonotonicClock()
        let model = PairingModel(
            service: service,
            store: store,
            wallClock: TestWallClock(now: baseNow),
            monotonicClock: monotonicClock,
            sleeper: TestSleeper(monotonicClock: monotonicClock, stepOverride: .seconds(500)),
            pasteboard: TestPasteboard(value: nil),
            deviceLabelProvider: TestDeviceLabelProvider(label: "iPhone (Test Phone)")
        )

        await model.openLink(makeLink())
        await model.approveLink(try XCTUnwrap(model.linkAwaitingApproval))?.value
        guard case .unresolved = model.state else {
            return XCTFail("Expected unresolved state, got \(model.state)")
        }
        // While the replacement is pending, the shell and Unpair can still reach this identity.
        XCTAssertEqual(model.replacedIdentity, previous)
        XCTAssertEqual(model.confirmedIdentity, previous)

        await model.abandonAfterAdministratorConfirmation()

        XCTAssertEqual(model.state, .paired(previous))
        XCTAssertNil(model.replacedIdentity)
        XCTAssertNil(try store.loadPendingRecord())
        XCTAssertEqual(try store.loadAbandonedKeyReferences(), ["fake-key-1"])
    }

    func testOtherDefiniteRefusalContinuesConfirmingWithMe() async throws {
        let service = FakePairingService(
            redeemOutcomes: [.definiteRefusal(statusCode: 409, apiDate: baseNow)],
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

    // MARK: - Unreadable storage (REQ-04)

    func testAnUnreadablePendingRecordAtLaunchBlocksNewLinksUntilTryAgain() async throws {
        let record = pairingTestPendingRecord(keyReference: "pending-key")
        let inner = InMemoryPairingIdentityStore(pendingRecord: record)
        let store = FailingPairingIdentityStore(inner: inner)
        store.failPendingRead = true
        let service = FakePairingService()
        let model = pairingTestModel(service: service, store: store)
        await model.restoreOnLaunch()

        guard case .storageError = model.state else {
            return XCTFail("Expected storage error, got \(model.state)")
        }
        await model.openLink(makeLink(api: "https%3A%2F%2Fother.example.com"))
        XCTAssertEqual(service.profileCallCount, 0)
        XCTAssertEqual(try inner.loadPendingRecord(), record)

        store.failPendingRead = false
        await model.retryStorage()
        XCTAssertTrue(model.isPaired)
        XCTAssertEqual(model.confirmedIdentity?.deviceKey.keyReference, "pending-key")
    }

    func testAPendingReadFailureRefusesANewLinkInsteadOfOverwriting() async throws {
        let store = FailingPairingIdentityStore()
        let service = FakePairingService()
        let model = pairingTestModel(service: service, store: store)

        store.failPendingRead = true
        await model.openLink(makeLink())
        guard case .storageError = model.state else {
            return XCTFail("Expected storage error, got \(model.state)")
        }

        await model.openLink(makeLink(), source: .external)
        XCTAssertNil(model.linkAwaitingApproval)
        XCTAssertEqual(service.profileCallCount, 0)
        XCTAssertNil(try store.inner.loadPendingRecord())
    }

    func testAnUnreadableConfirmedIdentityDuringConfirmationIsNeverOverwritten() async throws {
        let previous = pairingTestConfirmed(keyReference: "previous-key")
        let store = FailingPairingIdentityStore(inner: InMemoryPairingIdentityStore(confirmedIdentity: previous))
        let service = FakePairingService()
        let model = pairingTestModel(service: service, store: store)

        await model.openLink(makeLink())
        let link = try XCTUnwrap(model.linkAwaitingApproval)
        store.failConfirmedRead = true
        await model.approveLink(link)?.value

        guard case .unresolved = model.state else {
            return XCTFail("Expected unresolved state, got \(model.state)")
        }
        XCTAssertEqual(try store.inner.loadConfirmedIdentity(), previous)
        XCTAssertTrue(service.deletedKeyReferences.isEmpty)
        XCTAssertNotNil(try store.inner.loadPendingRecord())
    }

    func testAnUnreadableConfirmedIdentityAtLaunchIsAStorageError() async throws {
        let store = FailingPairingIdentityStore(
            inner: InMemoryPairingIdentityStore(confirmedIdentity: pairingTestConfirmed())
        )
        store.failConfirmedRead = true
        let model = pairingTestModel(service: FakePairingService(), store: store)
        await model.restoreOnLaunch()

        guard case .storageError = model.state else {
            return XCTFail("Expected storage error, got \(model.state)")
        }
        store.failConfirmedRead = false
        await model.retryStorage()
        XCTAssertTrue(model.isPaired)
    }

    func testAFailedAttemptWithAnUnreadableConfirmedIdentityIsAStorageError() async throws {
        let store = FailingPairingIdentityStore(
            inner: InMemoryPairingIdentityStore(confirmedIdentity: pairingTestConfirmed())
        )
        let service = FakePairingService(profileOutcomes: [.definiteRefusal(statusCode: 404, apiDate: nil)])
        let model = pairingTestModel(service: service, store: store)

        await model.openLink(makeLink())
        let link = try XCTUnwrap(model.linkAwaitingApproval)
        store.failConfirmedRead = true
        await model.approveLink(link)?.value

        guard case .storageError = model.state else {
            return XCTFail("Expected storage error, got \(model.state)")
        }
    }

    func testCheckAgainAndCancelTreatAnUnreadablePendingRecordAsAStorageError() async throws {
        let service = FakePairingService(
            defaultRedeemOutcome: .unknown(apiDate: nil),
            defaultConfirmOutcome: .unknown(apiDate: nil)
        )
        let store = FailingPairingIdentityStore()
        let monotonicClock = TestMonotonicClock()
        let model = PairingModel(
            service: service,
            store: store,
            wallClock: TestWallClock(now: baseNow),
            monotonicClock: monotonicClock,
            sleeper: TestSleeper(monotonicClock: monotonicClock, stepOverride: .seconds(500)),
            pasteboard: TestPasteboard(value: nil),
            deviceLabelProvider: TestDeviceLabelProvider(label: "iPhone (Test Phone)")
        )
        await model.openLink(makeLink())
        guard case .unresolved = model.state else {
            return XCTFail("Expected unresolved state, got \(model.state)")
        }

        store.failPendingRead = true
        await model.checkAgain()
        guard case .storageError = model.state else {
            return XCTFail("Expected storage error after Check again, got \(model.state)")
        }
        XCTAssertNotNil(try store.inner.loadPendingRecord())

        // Cancel during an attempt whose record cannot then be read.
        store.failPendingRead = false
        await model.retryStorage()
        let gate = TestGate()
        service.onRedeemInvite = { await gate.wait() }
        let checking = Task { await model.checkAgain() }
        await gate.waitForArrival()
        store.failPendingRead = true
        model.cancel()
        guard case .storageError = model.state else {
            return XCTFail("Expected storage error after cancel, got \(model.state)")
        }
        await gate.open()
        await checking.value
    }

    func testRemovePairingDataRecoversFromItemsThatCannotBeDecoded() async throws {
        let backing = FakeKeychainBacking()
        let store = KeychainPairingIdentityStore(service: "com.example.subspace.tests", backing: backing)
        try store.addAbandonedKeyReference("old-key")
        backing.setRaw(Data("not json".utf8), account: "pairing.confirmed.identity")
        backing.setRaw(Data("{".utf8), account: "pairing.pending.identity")
        let service = FakePairingService()
        let model = pairingTestModel(service: service, store: store)
        await model.restoreOnLaunch()
        guard case .storageError = model.state else {
            return XCTFail("Expected storage error, got \(model.state)")
        }

        await model.removePairingData()

        guard case .unpaired = model.state else {
            return XCTFail("Expected unpaired state, got \(model.state)")
        }
        XCTAssertEqual(service.deletedKeyReferences, ["old-key"])
        XCTAssertFalse(backing.hasItem("pairing.confirmed.identity"))
        XCTAssertFalse(backing.hasItem("pairing.pending.identity"))
        XCTAssertTrue(try store.loadAbandonedKeyReferences().isEmpty)

        // The device can pair again.
        await model.openLink(makeLink())
        XCTAssertTrue(model.isPaired)
    }

    func testRemovePairingDataDeletesAKeyItCannotList() async throws {
        let store = FailingPairingIdentityStore(inner: InMemoryPairingIdentityStore(confirmedIdentity: pairingTestConfirmed()))
        store.failAbandonedAdd = true
        let service = FakePairingService()
        let model = pairingTestModel(service: service, store: store)
        await model.unpair()
        guard case .cleanupFailed = model.state else {
            return XCTFail("Expected cleanup state, got \(model.state)")
        }

        await model.removePairingData()

        // The record is gone and the key could not be listed, so it is deleted at once.
        XCTAssertEqual(service.deletedKeyReferences, ["confirmed-key"])
        XCTAssertNil(try store.inner.loadConfirmedIdentity())
        guard case .unpaired = model.state else {
            return XCTFail("Expected unpaired state, got \(model.state)")
        }
    }

    func testRemovePairingDataKeepsAKeyItCanNeitherListNorDeleteForRetry() async throws {
        let store = FailingPairingIdentityStore(inner: InMemoryPairingIdentityStore(confirmedIdentity: pairingTestConfirmed()))
        store.failAbandonedAdd = true
        let service = FakePairingService()
        service.failingKeyDeletions = ["confirmed-key"]
        let model = pairingTestModel(service: service, store: store)
        await model.unpair()

        await model.removePairingData()

        guard case .cleanupFailed = model.state else {
            return XCTFail("Expected cleanup state, got \(model.state)")
        }
        XCTAssertNil(try store.inner.loadConfirmedIdentity())

        // Try again still knows the key.
        store.failAbandonedAdd = false
        service.failingKeyDeletions = []
        await model.retryCleanup()
        XCTAssertEqual(service.deletedKeyReferences, ["confirmed-key"])
        XCTAssertTrue(try store.inner.loadAbandonedKeyReferences().isEmpty)
        guard case .unpaired = model.state else {
            return XCTFail("Expected unpaired state, got \(model.state)")
        }
    }

    func testRemovePairingDataIgnoresASecondRemoveOrRetryWhileDeletingKeys() async throws {
        let backing = FakeKeychainBacking()
        let store = KeychainPairingIdentityStore(service: "com.example.subspace.tests", backing: backing)
        try store.addAbandonedKeyReference("old-key")
        backing.setRaw(Data("not json".utf8), account: "pairing.confirmed.identity")
        let service = FakePairingService()
        let deletion = TestGate()
        let heldOnce = HeldOnce()
        service.onDeleteDeviceKey = { _ in
            if await heldOnce.claim() {
                await deletion.wait()
            }
        }
        let model = pairingTestModel(service: service, store: store)
        await model.restoreOnLaunch()
        guard case .storageError = model.state else {
            return XCTFail("Expected storage error, got \(model.state)")
        }

        let removal = Task { await model.removePairingData() }
        await deletion.waitForArrival()
        XCTAssertTrue(model.isUnpairing)

        await model.removePairingData()
        await model.retryStorage()
        await model.retryCleanup()

        XCTAssertTrue(service.deletedKeyReferences.isEmpty)
        guard case .storageError = model.state else {
            return XCTFail("Expected the removal to keep the state, got \(model.state)")
        }
        await deletion.open()
        await removal.value
        XCTAssertEqual(service.deletedKeyReferences, ["old-key"])
        XCTAssertFalse(model.isUnpairing)
        guard case .unpaired = model.state else {
            return XCTFail("Expected unpaired state, got \(model.state)")
        }
    }

    func testRemovePairingDataStopsOnAReadErrorThatIsNotUndecodableData() async throws {
        for failing in ["confirmed", "pending", "abandoned"] {
            let inner = InMemoryPairingIdentityStore(confirmedIdentity: pairingTestConfirmed())
            try inner.savePendingRecord(pairingTestPendingRecord(keyReference: "pending-key"))
            try inner.addAbandonedKeyReference("old-key")
            let store = FailingPairingIdentityStore(inner: inner)
            store.failPendingRead = true
            let service = FakePairingService()
            let model = pairingTestModel(service: service, store: store)
            await model.restoreOnLaunch()
            guard case .storageError = model.state else {
                return XCTFail("\(failing): expected storage error, got \(model.state)")
            }
            // A transient Keychain failure, not undecodable data.
            store.failPendingRead = failing == "pending"
            store.failConfirmedRead = failing == "confirmed"
            store.failAbandonedRead = failing == "abandoned"

            await model.removePairingData()

            guard case .storageError = model.state else {
                return XCTFail("\(failing): expected storage error, got \(model.state)")
            }
            XCTAssertNotNil(try inner.loadConfirmedIdentity(), failing)
            XCTAssertNotNil(try inner.loadPendingRecord(), failing)
            XCTAssertEqual(try inner.loadAbandonedKeyReferences(), ["old-key"], failing)
            XCTAssertTrue(service.deletedKeyReferences.isEmpty, failing)
        }
    }

    func testACleanupAfterAReplacementShowsTheNewIdentity() async throws {
        let store = FailingPairingIdentityStore(
            inner: InMemoryPairingIdentityStore(confirmedIdentity: pairingTestConfirmed(keyReference: "old-key"))
        )
        // The new identity is saved, then the concluded pending record cannot be deleted.
        store.failPendingDelete = true
        let service = FakePairingService()
        let model = pairingTestModel(service: service, store: store)
        await model.openLink(makeLink())
        let link = try XCTUnwrap(model.linkAwaitingApproval)

        await model.approveLink(link)?.value

        guard case .cleanupFailed = model.state else {
            return XCTFail("Expected cleanup state, got \(model.state)")
        }
        let saved = try XCTUnwrap(try store.loadConfirmedIdentity())
        XCTAssertNotEqual(saved.deviceKey.keyReference, "old-key")
        // The shell shows the identity now stored, not the one it replaced.
        XCTAssertEqual(model.confirmedIdentity, saved)
    }

    func testRemovePairingDataReplacesAnAbandonedListThatCannotBeDecoded() async throws {
        let backing = FakeKeychainBacking()
        let store = KeychainPairingIdentityStore(service: "com.example.subspace.tests", backing: backing)
        backing.setRaw(Data("{".utf8), account: "pairing.pending.identity")
        backing.setRaw(Data("[1, 2".utf8), account: "pairing.abandoned.keys")
        let model = pairingTestModel(service: FakePairingService(), store: store)
        await model.restoreOnLaunch()

        await model.removePairingData()

        guard case .unpaired = model.state else {
            return XCTFail("Expected unpaired state, got \(model.state)")
        }
        XCTAssertTrue(try store.loadAbandonedKeyReferences().isEmpty)
        XCTAssertFalse(backing.hasItem("pairing.pending.identity"))
    }

    func testAStorageErrorWithAReadableIdentityKeepsTheShellReachable() async throws {
        let confirmed = pairingTestConfirmed()
        let store = FailingPairingIdentityStore(inner: InMemoryPairingIdentityStore(confirmedIdentity: confirmed))
        store.failPendingRead = true
        let model = pairingTestModel(service: FakePairingService(), store: store)
        await model.restoreOnLaunch()

        guard case .storageError = model.state else {
            return XCTFail("Expected storage error, got \(model.state)")
        }
        XCTAssertEqual(model.replacedIdentity, confirmed)
        XCTAssertEqual(model.confirmedIdentity, confirmed)
        XCTAssertEqual(model.shellAttentionMessage, PairingModel.storageAttentionMessage)
    }

    func testThePendingReplacementBannerNamesThePendingPairing() async throws {
        let confirmed = pairingTestConfirmed()
        let store = InMemoryPairingIdentityStore(confirmedIdentity: confirmed)
        try store.savePendingRecord(pairingTestPendingRecord(keyReference: "pending-key"))
        let model = pairingTestModel(service: FakePairingService(), store: store)
        XCTAssertEqual(model.shellAttentionMessage, PairingModel.pendingAttentionMessage)
    }

    func testAnInAppOpenThatStartsAnAttemptClearsTheLinkAwaitingApproval() async throws {
        let model = pairingTestModel(service: FakePairingService(), store: InMemoryPairingIdentityStore())
        await model.openLink(makeLink(), source: .external)
        XCTAssertNotNil(model.linkAwaitingApproval)

        await model.openLink(makeLink(), source: .inApp)

        XCTAssertTrue(model.isPaired)
        // Otherwise the stale link would ask to replace the identity just paired.
        XCTAssertNil(model.linkAwaitingApproval)
    }

    func testPasteDoesNotReadTheClipboardWhilePairingIsPending() async throws {
        let store = InMemoryPairingIdentityStore()
        try store.savePendingRecord(pairingTestPendingRecord(keyReference: "pending-key"))
        let pasteboard = CountingPasteboard(value: makeLink())
        let model = pairingTestModel(service: FakePairingService(), store: store, pasteboard: pasteboard)

        await model.pasteLinkFromClipboard()

        XCTAssertEqual(pasteboard.reads, 0)
        XCTAssertEqual(
            model.transientBanner?.message,
            "Pairing is still confirming for https://api.example.com. A new link cannot replace it until this attempt is resolved."
        )
    }

    func testPasteDoesNotReadTheClipboardDuringACleanup() async throws {
        let store = FailingPairingIdentityStore(inner: InMemoryPairingIdentityStore(confirmedIdentity: pairingTestConfirmed()))
        store.failConfirmedDelete = true
        let pasteboard = CountingPasteboard(value: makeLink())
        let model = pairingTestModel(service: FakePairingService(), store: store, pasteboard: pasteboard)
        await model.unpair()
        guard case .cleanupFailed = model.state else {
            return XCTFail("Expected cleanup state, got \(model.state)")
        }

        await model.pasteLinkFromClipboard()

        XCTAssertEqual(pasteboard.reads, 0)
        XCTAssertEqual(
            model.transientBanner?.message,
            "Finish removing this device's old pairing data before opening a new link."
        )
    }

    func testOpeningALinkFromAStorageErrorShowsTheStorageMessage() async throws {
        let store = FailingPairingIdentityStore(inner: InMemoryPairingIdentityStore(confirmedIdentity: pairingTestConfirmed()))
        store.failConfirmedRead = true
        let service = FakePairingService()
        let model = pairingTestModel(service: service, store: store)
        await model.restoreOnLaunch()
        guard case .storageError(let message) = model.state else {
            return XCTFail("Expected storage error, got \(model.state)")
        }

        await model.openLink(makeLink())

        XCTAssertEqual(model.transientBanner?.message, message)
        XCTAssertNotEqual(model.transientBanner, PairingModel.busyNotice)
        XCTAssertNil(model.linkAwaitingApproval)
        XCTAssertEqual(service.profileCallCount, 0)
    }

    // MARK: - One attempt at a time (REQ-04)

    func testOverlappingOpensReserveOneAttemptAndRedeemOnlyItsOwnLink() async throws {
        let gate = TestGate()
        let service = FakePairingService()
        service.onFetchProfile = { await gate.wait() }
        let (model, _, store, _, _, _) = makeHarness(service: service)
        let linkA = pairingTestLink(api: "https%3A%2F%2Fa.example.com")
        let linkB = pairingTestLink(api: "https%3A%2F%2Fb.example.com", invite: pairingTestOtherInvite)

        let first = Task { await model.openLink(linkA) }
        await gate.waitForArrival()
        let second = Task { await model.openLink(linkB) }
        for _ in 0..<20 {
            await Task.yield()
        }
        XCTAssertNotNil(model.transientBanner)

        await gate.open()
        await first.value
        await second.value

        XCTAssertEqual(service.profileCallCount, 1)
        XCTAssertEqual(service.redeemCalls.map(\.rawLink), [linkA])
        XCTAssertEqual(service.confirmCalls.map(\.api), ["https://a.example.com"])
        XCTAssertEqual(try store.loadConfirmedIdentity()?.api, "https://a.example.com")
    }

    func testRestoreOnLaunchDoesNotOverwriteAnInFlightPairing() async throws {
        let gate = TestGate()
        let service = FakePairingService()
        service.onFetchProfile = { await gate.wait() }
        let (model, _, _, _, _, _) = makeHarness(service: service)

        let opening = Task { await model.openLink(makeLink()) }
        await gate.waitForArrival()
        await model.restoreOnLaunch()
        guard case .fetchingProfile = model.state else {
            return XCTFail("Expected the pairing in flight to be kept, got \(model.state)")
        }

        await gate.open()
        await opening.value
        XCTAssertTrue(model.isPaired)
    }

    func testASecondSceneDoesNotRestoreAgain() async throws {
        let (model, _, _, _, _, _) = makeHarness()
        await model.restoreOnLaunch()
        await model.openLink(makeLink(version: "2"))
        let refused = model.state

        // A second iPad scene runs the same launch task.
        await model.restoreOnLaunch()

        XCTAssertEqual(model.state, refused)
    }

    func testCancelStopsTheAttemptBeforeAnyKeyOrRedemption() async throws {
        let gate = TestGate()
        let service = FakePairingService()
        service.onFetchProfile = { await gate.wait() }
        let (model, _, store, _, _, _) = makeHarness(service: service)

        let opening = Task { await model.openLink(makeLink()) }
        await gate.waitForArrival()
        model.cancel()
        await gate.open()
        await opening.value

        XCTAssertTrue(service.redeemCalls.isEmpty)
        XCTAssertNil(try store.loadPendingRecord())
        guard case .unpaired = model.state else {
            return XCTFail("Expected unpaired state, got \(model.state)")
        }
    }

    func testAStoppedAttemptWritesNoStateAfterItsKeyDeletions() async throws {
        let previous = pairingTestConfirmed(keyReference: "previous-key")
        let store = InMemoryPairingIdentityStore(confirmedIdentity: previous)
        let gate = TestGate()
        let service = FakePairingService()
        service.onDeleteDeviceKey = { _ in await gate.wait() }
        let model = pairingTestModel(service: service, store: store)

        await model.openLink(makeLink())
        let pairing = model.approveLink(try XCTUnwrap(model.linkAwaitingApproval))
        await gate.waitForArrival()
        model.cancel()
        // The new identity is already confirmed, so cancelling shows it, not "unresolved".
        guard case .paired(let shown) = model.state else {
            return XCTFail("Expected the confirmed identity after cancel, got \(model.state)")
        }
        XCTAssertEqual(shown.deviceKey.keyReference, "fake-key-1")
        let stateAfterCancel = model.state
        await gate.open()
        await pairing?.value

        XCTAssertEqual(model.state, stateAfterCancel)
        XCTAssertNil(try store.loadPendingRecord())
    }

    func testAStaleCleanupNeverTouchesANewerAttemptsRecord() async throws {
        let store = InMemoryPairingIdentityStore()
        let firstDeletion = TestGate()
        let redemption = TestGate()
        let service = FakePairingService(confirmOutcomes: [.deviceRevoked(apiDate: baseNow)])
        let heldOnce = HeldOnce()
        service.onDeleteDeviceKey = { reference in
            if reference == "fake-key-1", await heldOnce.claim() {
                await firstDeletion.wait()
            }
        }
        let model = pairingTestModel(service: service, store: store)

        // Attempt A is revoked; its cleanup is held while deleting its key.
        let attemptA = Task { await model.openLink(makeLink()) }
        await firstDeletion.waitForArrival()
        // A's record is gone and its key, mid-deletion, is still listed.
        XCTAssertNil(try store.loadPendingRecord())
        XCTAssertEqual(try store.loadAbandonedKeyReferences(), ["fake-key-1"])

        // Unpair stops A; attempt B then saves its own pending record.
        await model.unpair()
        service.onRedeemInvite = { await redemption.wait() }
        let attemptB = Task { await model.openLink(makeLink(invite: pairingTestOtherInvite)) }
        await redemption.waitForArrival()
        let recordB = try XCTUnwrap(try store.loadPendingRecord())
        XCTAssertEqual(recordB.identity.deviceKey.keyReference, "fake-key-2")

        // A resumes: it must neither delete nor overwrite B's record.
        await firstDeletion.open()
        await attemptA.value
        XCTAssertEqual(try store.loadPendingRecord(), recordB)

        await redemption.open()
        await attemptB.value
        XCTAssertTrue(model.isPaired)
    }

    func testAStoppedRevocationWritesNoStateAfterItsKeyDeletion() async throws {
        let previous = pairingTestConfirmed(keyReference: "previous-key")
        let store = InMemoryPairingIdentityStore(confirmedIdentity: previous)
        let gate = TestGate()
        let service = FakePairingService(confirmOutcomes: [.deviceRevoked(apiDate: baseNow)])
        service.onDeleteDeviceKey = { _ in await gate.wait() }
        let model = pairingTestModel(service: service, store: store)

        await model.openLink(makeLink())
        let pairing = model.approveLink(try XCTUnwrap(model.linkAwaitingApproval))
        await gate.waitForArrival()
        model.cancel()
        // The attempt is already revoked, so cancelling returns to the stored identity.
        XCTAssertEqual(model.state, .paired(previous))
        await gate.open()
        await pairing?.value

        XCTAssertEqual(model.state, .paired(previous))
        XCTAssertNil(model.transientBanner)
        XCTAssertNil(try store.loadPendingRecord())
    }

    func testUnpairStopsAnInFlightRedemptionLoop() async throws {
        let gate = TestGate()
        let service = FakePairingService()
        service.onRedeemInvite = { await gate.wait() }
        let (model, _, store, _, _, _) = makeHarness(service: service)

        let opening = Task { await model.openLink(makeLink()) }
        await gate.waitForArrival()
        await model.unpair()
        await gate.open()
        await opening.value

        XCTAssertTrue(service.confirmCalls.isEmpty)
        XCTAssertNil(try store.loadPendingRecord())
        XCTAssertNil(try store.loadConfirmedIdentity())
        XCTAssertFalse(model.isPaired)
    }

    // MARK: - Unwired builds

    func testUnwiredServiceGatesPairingOff() async throws {
        let store = InMemoryPairingIdentityStore()
        let model = PairingModel(service: UnwiredPairingService(), store: store)

        XCTAssertFalse(model.isAvailable)
        await model.openLink(makeLink())
        await model.restoreOnLaunch()

        XCTAssertEqual(model.state, .unpaired(notice: nil))
        XCTAssertNil(try store.loadPendingRecord())
    }

    // MARK: - Promotion (REQ-04)

    func testConfirmedIdentityWriteFailureKeepsRecoveryStateAndPreviousKey() async throws {
        let previous = pairingTestConfirmed(keyReference: "previous-key")
        let store = FailingPairingIdentityStore(inner: InMemoryPairingIdentityStore(confirmedIdentity: previous))
        store.failConfirmedSave = true
        let service = FakePairingService()
        let wallClock = TestWallClock(now: baseNow)
        let monotonicClock = TestMonotonicClock()
        let model = PairingModel(
            service: service,
            store: store,
            wallClock: wallClock,
            monotonicClock: monotonicClock,
            sleeper: TestSleeper(monotonicClock: monotonicClock),
            pasteboard: TestPasteboard(value: nil),
            deviceLabelProvider: TestDeviceLabelProvider(label: "iPhone (Test Phone)")
        )

        await model.openLink(makeLink())
        await model.approveLink(try XCTUnwrap(model.linkAwaitingApproval))?.value

        guard case .unresolved(let pending, let message, nil) = model.state else {
            return XCTFail("Expected the recovery state, got \(model.state)")
        }
        XCTAssertTrue(message.contains("could not be saved"))
        XCTAssertEqual(try store.loadPendingIdentity(), pending)
        XCTAssertEqual(try store.loadConfirmedIdentity(), previous)
        XCTAssertTrue(service.deletedKeyReferences.isEmpty)

        store.failConfirmedSave = false
        await model.checkAgain()
        XCTAssertTrue(model.isPaired)
        XCTAssertEqual(service.deletedKeyReferences, ["previous-key"])
    }

    func testConfirmedPairingWithAnUndeletablePendingRecordNeverResumesIt() async throws {
        let store = FailingPairingIdentityStore()
        store.failPendingDelete = true
        let service = FakePairingService()
        let model = pairingTestModel(service: service, store: store)

        await model.openLink(makeLink())

        guard case .cleanupFailed = model.state else {
            return XCTFail("Expected cleanup state, got \(model.state)")
        }
        let confirmed = try XCTUnwrap(try store.loadConfirmedIdentity())
        XCTAssertEqual(try store.loadPendingRecord()?.identity.conclusion, .confirmed)

        // A restart must not resume the concluded attempt.
        let restartedService = FakePairingService()
        let restarted = pairingTestModel(service: restartedService, store: store)
        await restarted.restoreOnLaunch()
        XCTAssertTrue(restartedService.redeemCalls.isEmpty)
        XCTAssertTrue(restartedService.confirmCalls.isEmpty)
        guard case .cleanupFailed = restarted.state else {
            return XCTFail("Expected cleanup state, got \(restarted.state)")
        }

        store.failPendingDelete = false
        await restarted.retryCleanup()
        XCTAssertEqual(restarted.state, .paired(confirmed))
        XCTAssertNil(try store.loadPendingRecord())
        XCTAssertTrue(restartedService.deletedKeyReferences.isEmpty)
    }

    func testAbandonedPairingWithAnUndeletablePendingRecordKeepsARetryableCleanup() async throws {
        let store = FailingPairingIdentityStore()
        store.failPendingDelete = true
        let service = FakePairingService(
            redeemOutcomes: [.inviteUnusable(apiDate: baseNow)],
            confirmOutcomes: [.unauthorisedWithCheckedToken(apiDate: baseNow)]
        )
        let model = pairingTestModel(service: service, store: store)

        await model.openLink(makeLink())

        guard case .cleanupFailed = model.state else {
            return XCTFail("Expected cleanup state, got \(model.state)")
        }
        XCTAssertEqual(try store.loadPendingRecord()?.identity.conclusion, .abandoned)
        XCTAssertEqual(try store.loadAbandonedKeyReferences(), ["fake-key-1"])

        store.failPendingDelete = false
        await model.retryCleanup()
        guard case .inviteUnusable = model.state else {
            return XCTFail("Expected inviteUnusable state, got \(model.state)")
        }
        XCTAssertNil(try store.loadPendingRecord())
        XCTAssertTrue(service.deletedKeyReferences.isEmpty)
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

    func testRevokedReplacementDiscardsOnlyThePendingIdentity() async throws {
        let previous = pairingTestConfirmed(keyReference: "previous-key")
        let service = FakePairingService(confirmOutcomes: [.deviceRevoked(apiDate: baseNow)])
        let store = InMemoryPairingIdentityStore(confirmedIdentity: previous)
        let (model, _, _, _, _, _) = makeHarness(service: service, store: store)

        await model.openLink(makeLink())
        await model.approveLink(try XCTUnwrap(model.linkAwaitingApproval))?.value

        XCTAssertEqual(model.state, .paired(previous))
        XCTAssertEqual(try store.loadConfirmedIdentity(), previous)
        XCTAssertNil(try store.loadPendingRecord())
        XCTAssertEqual(service.deletedKeyReferences, ["fake-key-1"])
        XCTAssertNotNil(model.transientBanner)
    }

    func testRevocationWithAnUnreadableConfirmedIdentityDiscardsOnlyThePendingIdentity() async throws {
        let previous = pairingTestConfirmed(keyReference: "previous-key")
        let store = FailingPairingIdentityStore(inner: InMemoryPairingIdentityStore(confirmedIdentity: previous))
        let service = FakePairingService(confirmOutcomes: [.deviceRevoked(apiDate: baseNow)])
        let model = pairingTestModel(service: service, store: store)

        await model.openLink(makeLink())
        let link = try XCTUnwrap(model.linkAwaitingApproval)
        store.failConfirmedRead = true
        await model.approveLink(link)?.value

        XCTAssertEqual(try store.inner.loadConfirmedIdentity(), previous)
        XCTAssertNil(try store.loadPendingRecord())
        XCTAssertEqual(service.deletedKeyReferences, ["fake-key-1"])
    }

    func testRevokedReplacementKeyStaysReferencedAcrossARestart() async throws {
        let previous = pairingTestConfirmed(keyReference: "previous-key")
        let store = InMemoryPairingIdentityStore(confirmedIdentity: previous)
        let service = FakePairingService(confirmOutcomes: [.deviceRevoked(apiDate: baseNow)])
        service.failingKeyDeletions = ["fake-key-1"]
        let model = pairingTestModel(service: service, store: store)

        await model.openLink(makeLink())
        await model.approveLink(try XCTUnwrap(model.linkAwaitingApproval))?.value

        guard case .cleanupFailed = model.state else {
            return XCTFail("Expected cleanup state, got \(model.state)")
        }
        XCTAssertNil(try store.loadPendingRecord())
        XCTAssertEqual(try store.loadAbandonedKeyReferences(), ["fake-key-1"])

        // Restart: the in-memory cleanup is gone, but the key is still referenced on disk and is
        // deleted with the other abandoned keys once a later pairing is confirmed.
        let restartedService = FakePairingService()
        restartedService.keyPrefix = "restarted-key"
        let restarted = pairingTestModel(service: restartedService, store: store)
        await restarted.restoreOnLaunch()
        XCTAssertEqual(restarted.state, .paired(previous))
        XCTAssertEqual(try store.loadAbandonedKeyReferences(), ["fake-key-1"])

        await restarted.openLink(makeLink())
        await restarted.approveLink(try XCTUnwrap(restarted.linkAwaitingApproval))?.value
        XCTAssertTrue(restartedService.deletedKeyReferences.contains("fake-key-1"))
        XCTAssertTrue(try store.loadAbandonedKeyReferences().isEmpty)
    }

    func testARevokedRecordThatCannotBeDeletedIsNeverResumedAfterARestart() async throws {
        let previous = pairingTestConfirmed(keyReference: "previous-key")
        let store = FailingPairingIdentityStore(inner: InMemoryPairingIdentityStore(confirmedIdentity: previous))
        store.failPendingDelete = true
        let service = FakePairingService(confirmOutcomes: [.deviceRevoked(apiDate: baseNow)])
        let model = pairingTestModel(service: service, store: store)

        await model.openLink(makeLink())
        await model.approveLink(try XCTUnwrap(model.linkAwaitingApproval))?.value
        guard case .cleanupFailed = model.state else {
            return XCTFail("Expected cleanup state, got \(model.state)")
        }

        try await assertRestartDoesNotResume(store: store, previous: previous)
    }

    func testARevokedKeyThatCannotBeListedIsKeptWithItsRecordAndNeverResumed() async throws {
        let previous = pairingTestConfirmed(keyReference: "previous-key")
        let store = FailingPairingIdentityStore(inner: InMemoryPairingIdentityStore(confirmedIdentity: previous))
        store.failAbandonedAdd = true
        let service = FakePairingService(confirmOutcomes: [.deviceRevoked(apiDate: baseNow)])
        let model = pairingTestModel(service: service, store: store)

        await model.openLink(makeLink())
        await model.approveLink(try XCTUnwrap(model.linkAwaitingApproval))?.value
        guard case .cleanupFailed = model.state else {
            return XCTFail("Expected cleanup state, got \(model.state)")
        }
        // The record still refers to the key, so the key must still exist.
        XCTAssertTrue(service.deletedKeyReferences.isEmpty)
        XCTAssertNotNil(try store.loadPendingRecord())

        try await assertRestartDoesNotResume(store: store, previous: previous)
    }

    private func assertRestartDoesNotResume(
        store: FailingPairingIdentityStore,
        previous: ConfirmedPairingIdentity
    ) async throws {
        let restartedService = FakePairingService()
        restartedService.keyPrefix = "restarted-key"
        let restarted = pairingTestModel(service: restartedService, store: store)
        await restarted.restoreOnLaunch()

        XCTAssertTrue(restartedService.redeemCalls.isEmpty)
        XCTAssertTrue(restartedService.confirmCalls.isEmpty)
        if case .confirming = restarted.state {
            XCTFail("A revoked record must not be resumed")
        }

        // Once storage works again, the cleanup finishes and the confirmed identity returns.
        store.failPendingDelete = false
        store.failAbandonedAdd = false
        await restarted.retryCleanup()
        XCTAssertEqual(restarted.state, .paired(previous))
        XCTAssertNil(try store.loadPendingRecord())
        XCTAssertTrue(restartedService.deletedKeyReferences.contains("fake-key-1"))
        XCTAssertTrue(try store.loadAbandonedKeyReferences().isEmpty)
    }

    func testConfirmationKeepsObsoleteKeysListedUntilEachIsDeleted() async throws {
        let previous = pairingTestConfirmed(keyReference: "previous-key")
        let store = InMemoryPairingIdentityStore(confirmedIdentity: previous, abandonedKeyReferences: ["old-key"])
        let gate = TestGate()
        let service = FakePairingService()
        service.onDeleteDeviceKey = { _ in await gate.wait() }
        let model = pairingTestModel(service: service, store: store)

        await model.openLink(makeLink())
        let pairing = model.approveLink(try XCTUnwrap(model.linkAwaitingApproval))
        await gate.waitForArrival()
        // The confirmed record now names the new key: the replaced key and the old abandoned key
        // must both still be listed while their deletion is in flight.
        XCTAssertEqual(Set(try store.loadAbandonedKeyReferences()), ["old-key", "previous-key"])

        await gate.open()
        await pairing?.value
        XCTAssertEqual(Set(service.deletedKeyReferences), ["old-key", "previous-key"])
        XCTAssertTrue(try store.loadAbandonedKeyReferences().isEmpty)
    }

    func testConfirmationKeepsAnUnreadableAbandonedListForLater() async throws {
        let previous = pairingTestConfirmed(keyReference: "previous-key")
        let inner = InMemoryPairingIdentityStore(confirmedIdentity: previous, abandonedKeyReferences: ["old-key"])
        let store = FailingPairingIdentityStore(inner: inner)
        store.failAbandonedRead = true
        let service = FakePairingService()
        let model = pairingTestModel(service: service, store: store)

        await model.openLink(makeLink())
        await model.approveLink(try XCTUnwrap(model.linkAwaitingApproval))?.value

        // The replaced key cannot be listed, so the new identity is not saved over it.
        guard case .unresolved = model.state else {
            return XCTFail("Expected unresolved state, got \(model.state)")
        }
        XCTAssertEqual(try inner.loadConfirmedIdentity(), previous)
        XCTAssertTrue(service.deletedKeyReferences.isEmpty)
        XCTAssertEqual(try inner.loadAbandonedKeyReferences(), ["old-key"])

        // Once the list is readable, Check again confirms and deletes both keys.
        store.failAbandonedRead = false
        await model.checkAgain()
        XCTAssertTrue(model.isPaired)
        XCTAssertEqual(Set(service.deletedKeyReferences), ["old-key", "previous-key"])
        XCTAssertFalse(try inner.loadAbandonedKeyReferences().contains("old-key"))
        XCTAssertFalse(try inner.loadAbandonedKeyReferences().contains("previous-key"))
    }

    func testConfirmationInterruptedDuringKeyDeletionKeepsTheRestReferenced() async throws {
        let previous = pairingTestConfirmed(keyReference: "previous-key")
        let store = InMemoryPairingIdentityStore(confirmedIdentity: previous, abandonedKeyReferences: ["old-key"])
        let service = FakePairingService()
        // Stands in for termination partway: the replaced key's deletion never completes.
        service.failingKeyDeletions = ["previous-key"]
        let model = pairingTestModel(service: service, store: store)

        await model.openLink(makeLink())
        await model.approveLink(try XCTUnwrap(model.linkAwaitingApproval))?.value

        let restarted = pairingTestModel(service: FakePairingService(), store: store)
        await restarted.restoreOnLaunch()
        XCTAssertTrue(restarted.isPaired)
        XCTAssertEqual(service.deletedKeyReferences, ["old-key"])
        XCTAssertEqual(try store.loadAbandonedKeyReferences(), ["previous-key"])
    }

    func testTryAgainDeletesTheRevokedKeyAndItsDurableReference() async throws {
        let previous = pairingTestConfirmed(keyReference: "previous-key")
        let store = InMemoryPairingIdentityStore(confirmedIdentity: previous)
        let service = FakePairingService(confirmOutcomes: [.deviceRevoked(apiDate: baseNow)])
        service.failingKeyDeletions = ["fake-key-1"]
        let model = pairingTestModel(service: service, store: store)

        await model.openLink(makeLink())
        await model.approveLink(try XCTUnwrap(model.linkAwaitingApproval))?.value
        service.failingKeyDeletions = []
        await model.retryCleanup()

        XCTAssertEqual(model.state, .paired(previous))
        XCTAssertEqual(service.deletedKeyReferences, ["fake-key-1"])
        XCTAssertTrue(try store.loadAbandonedKeyReferences().isEmpty)
    }

    func testRevocationAnswerToTheUnsignedRedemptionIsADefiniteRefusal() async throws {
        let service = FakePairingService(redeemOutcomes: [.deviceRevoked(apiDate: baseNow)])
        let (model, _, store, _, _, _) = makeHarness(service: service)

        await model.openLink(makeLink())

        // The redemption is unsigned, so it says nothing about this key: confirm instead.
        XCTAssertTrue(service.deletedKeyReferences.isEmpty)
        XCTAssertEqual(service.confirmCalls.count, 1)
        XCTAssertTrue(model.isPaired)
        XCTAssertNil(try store.loadPendingRecord())
    }

    func testUnsignedProfileRevocationNeverWipes() async throws {
        let previous = pairingTestConfirmed(keyReference: "previous-key")
        let service = FakePairingService(profileOutcomes: [.deviceRevoked(apiDate: baseNow)])
        let store = InMemoryPairingIdentityStore(confirmedIdentity: previous)
        let (model, _, _, _, _, _) = makeHarness(service: service, store: store)

        await model.openLink(makeLink())
        await model.approveLink(try XCTUnwrap(model.linkAwaitingApproval))?.value

        XCTAssertEqual(model.state, .paired(previous))
        XCTAssertEqual(try store.loadConfirmedIdentity(), previous)
        XCTAssertTrue(service.deletedKeyReferences.isEmpty)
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

    func testUnpairKeepsARetryableCleanupStateWhenKeyDeletionFails() async throws {
        let confirmed = pairingTestConfirmed(keyReference: "confirmed-key")
        let service = FakePairingService()
        service.failingKeyDeletions = ["confirmed-key"]
        let store = InMemoryPairingIdentityStore(confirmedIdentity: confirmed)
        let (model, _, _, _, _, _) = makeHarness(service: service, store: store)

        await model.unpair()

        guard case .cleanupFailed(let message) = model.state else {
            return XCTFail("Expected cleanup state, got \(model.state)")
        }
        XCTAssertTrue(message.contains("could not be removed"))
        XCTAssertFalse(model.isPaired)

        service.failingKeyDeletions = []
        await model.retryCleanup()

        guard case .unpaired = model.state else {
            return XCTFail("Expected unpaired state, got \(model.state)")
        }
        XCTAssertEqual(service.deletedKeyReferences, ["confirmed-key"])
        XCTAssertEqual(service.unpairCallCount, 1)
    }

    func testUnpairKeepsAFailedKeyReferencedAcrossARestart() async throws {
        let confirmed = pairingTestConfirmed(keyReference: "confirmed-key")
        let store = InMemoryPairingIdentityStore(confirmedIdentity: confirmed, abandonedKeyReferences: ["old-key"])
        let service = FakePairingService()
        service.failingKeyDeletions = ["confirmed-key"]
        let model = pairingTestModel(service: service, store: store)

        await model.unpair()

        guard case .cleanupFailed = model.state else {
            return XCTFail("Expected cleanup state, got \(model.state)")
        }
        // The identity records go, but the key that survived stays referenced on disk.
        XCTAssertNil(try store.loadConfirmedIdentity())
        XCTAssertEqual(try store.loadAbandonedKeyReferences(), ["confirmed-key"])

        let restartedService = FakePairingService()
        restartedService.keyPrefix = "restarted-key"
        let restarted = pairingTestModel(service: restartedService, store: store)
        await restarted.restoreOnLaunch()
        XCTAssertEqual(try store.loadAbandonedKeyReferences(), ["confirmed-key"])

        await restarted.openLink(makeLink())
        XCTAssertTrue(restarted.isPaired)
        XCTAssertEqual(restartedService.deletedKeyReferences, ["confirmed-key"])
        XCTAssertTrue(try store.loadAbandonedKeyReferences().isEmpty)
    }

    func testUnpairConcludesAPendingRecordBeforeItsCleanup() async throws {
        let record = pairingTestPendingRecord(keyReference: "pending-key")
        let store = FailingPairingIdentityStore(inner: InMemoryPairingIdentityStore(pendingRecord: record))
        store.failPendingDelete = true
        let service = FakePairingService()
        let model = pairingTestModel(service: service, store: store)

        await model.unpair()

        guard case .cleanupFailed = model.state else {
            return XCTFail("Expected cleanup state, got \(model.state)")
        }
        let stored = try XCTUnwrap(try store.inner.loadPendingRecord())
        XCTAssertEqual(stored.identity.conclusion, .revoked)
        XCTAssertEqual(stored.rawLink, "")

        // A restart removes the concluded record instead of resuming it.
        store.failPendingDelete = false
        let restartedService = FakePairingService()
        let restarted = pairingTestModel(service: restartedService, store: store)
        await restarted.restoreOnLaunch()
        XCTAssertTrue(restartedService.redeemCalls.isEmpty)
        XCTAssertTrue(restartedService.confirmCalls.isEmpty)
        XCTAssertNil(try store.inner.loadPendingRecord())
    }

    func testUnpairDeletesNoKeyWhenItCannotReadEveryRecord() async throws {
        let confirmed = pairingTestConfirmed(keyReference: "confirmed-key")
        let store = FailingPairingIdentityStore(inner: InMemoryPairingIdentityStore(confirmedIdentity: confirmed))
        store.failAbandonedRead = true
        let service = FakePairingService()
        let model = pairingTestModel(service: service, store: store)

        await model.unpair()

        guard case .cleanupFailed = model.state else {
            return XCTFail("Expected cleanup state, got \(model.state)")
        }
        // The confirmed record is kept, so its key must still exist.
        XCTAssertTrue(service.deletedKeyReferences.isEmpty)
        XCTAssertEqual(try store.inner.loadConfirmedIdentity(), confirmed)

        store.failAbandonedRead = false
        await model.retryCleanup()
        XCTAssertEqual(service.deletedKeyReferences, ["confirmed-key"])
        XCTAssertNil(try store.inner.loadConfirmedIdentity())
    }

    func testUnpairNeverLeavesARecordForAKeyItDeleted() async throws {
        let confirmed = pairingTestConfirmed(keyReference: "confirmed-key")
        let store = FailingPairingIdentityStore(inner: InMemoryPairingIdentityStore(confirmedIdentity: confirmed))
        store.failConfirmedDelete = true
        let service = FakePairingService()
        let model = pairingTestModel(service: service, store: store)

        await model.unpair()

        guard case .cleanupFailed = model.state else {
            return XCTFail("Expected cleanup state, got \(model.state)")
        }
        // The record could not be deleted, so its key must still exist and stay listed.
        XCTAssertTrue(service.deletedKeyReferences.isEmpty)
        XCTAssertEqual(try store.inner.loadAbandonedKeyReferences(), ["confirmed-key"])

        // A launch before Try again is paired with a key that still exists.
        let restartedService = FakePairingService()
        let restarted = pairingTestModel(service: restartedService, store: store)
        await restarted.restoreOnLaunch()
        XCTAssertEqual(restarted.state, .paired(confirmed))
        XCTAssertFalse(service.deletedKeyReferences.contains("confirmed-key"))

        store.failConfirmedDelete = false
        await model.retryCleanup()
        XCTAssertEqual(service.deletedKeyReferences, ["confirmed-key"])
        XCTAssertNil(try store.inner.loadConfirmedIdentity())
        XCTAssertTrue(try store.inner.loadAbandonedKeyReferences().isEmpty)
    }

    func testUnpairKeepsRecordsWhoseKeysCannotBeRead() async throws {
        let confirmed = pairingTestConfirmed(keyReference: "confirmed-key")
        let store = FailingPairingIdentityStore(inner: InMemoryPairingIdentityStore(confirmedIdentity: confirmed))
        store.failConfirmedRead = true
        let service = FakePairingService()
        let model = pairingTestModel(service: service, store: store)

        await model.unpair()

        guard case .cleanupFailed = model.state else {
            return XCTFail("Expected cleanup state, got \(model.state)")
        }
        XCTAssertEqual(try store.inner.loadConfirmedIdentity(), confirmed)

        store.failConfirmedRead = false
        await model.retryCleanup()
        XCTAssertNil(try store.inner.loadConfirmedIdentity())
        XCTAssertEqual(service.deletedKeyReferences, ["confirmed-key"])
    }

    func testRevocationKeepsARetryableCleanupStateWhenThePendingRecordDeleteFails() async throws {
        let store = FailingPairingIdentityStore()
        store.failPendingDelete = true
        let service = FakePairingService(confirmOutcomes: [.deviceRevoked(apiDate: baseNow)])
        let wallClock = TestWallClock(now: baseNow)
        let monotonicClock = TestMonotonicClock()
        let model = PairingModel(
            service: service,
            store: store,
            wallClock: wallClock,
            monotonicClock: monotonicClock,
            sleeper: TestSleeper(monotonicClock: monotonicClock),
            pasteboard: TestPasteboard(value: nil),
            deviceLabelProvider: TestDeviceLabelProvider(label: "iPhone (Test Phone)")
        )

        await model.openLink(makeLink())

        guard case .cleanupFailed = model.state else {
            return XCTFail("Expected cleanup state, got \(model.state)")
        }
        XCTAssertNotNil(try store.loadPendingRecord())

        store.failPendingDelete = false
        await model.retryCleanup()

        guard case .unpaired(let notice) = model.state else {
            return XCTFail("Expected unpaired state, got \(model.state)")
        }
        XCTAssertTrue(notice?.message.contains("revoked") == true)
        XCTAssertNil(try store.loadPendingRecord())
    }

    // MARK: - Certificate messages by trust mode (A-17, REQ-02)

    func testPinnedRootMissingRootMessageNeverOffersInstall() async throws {
        let fingerprint = String(repeating: "a", count: 64)
        let service = FakePairingService(
            profileOutcomes: [.certificateError(.missingRoot)]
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

    func testSystemTrustConnectionFailureOffersInstallAdvice() async throws {
        let service = FakePairingService(profileOutcomes: [.unknown(apiDate: nil)])
        let (model, _, _, _, _, _) = makeHarness(service: service)

        await model.openLink(makeLink())

        guard case .unpaired(let notice) = model.state else {
            return XCTFail("Expected unpaired state")
        }
        let message = try XCTUnwrap(notice?.message)
        XCTAssertTrue(message.contains("Certificate Trust Settings"))
        XCTAssertTrue(message.contains("never from this failed connection"))
        XCTAssertTrue(message.contains("check the server certificate chain first"))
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

    func testLinkAndPendingRecordRedactSecretsInDescriptionsAndDump() throws {
        let link = try CorePairingLinkParser.parse(makeLink())
        let record = pairingTestPendingRecord(rawLink: makeLink())
        var texts = [String(describing: link), String(reflecting: link), String(describing: record), String(reflecting: record)]
        var dumped = ""
        dump(link, to: &dumped)
        dump(record, to: &dumped)
        texts.append(dumped)
        for text in texts {
            XCTAssertFalse(text.contains(pairingTestInvite))
        }
    }

    // MARK: - Atomic pending Keychain write & wipe errors (REQ-04, REQ-09)

    func testPendingRecordIsOneKeychainWriteAndAFailedWriteLeavesNothing() throws {
        let backing = FakeKeychainBacking()
        backing.failOnWriteNumber = 2
        let store = KeychainPairingIdentityStore(service: "com.example.subspace.tests", backing: backing)
        let record = pairingTestPendingRecord(keyReference: "key-atomic-1")

        try store.savePendingRecord(record)
        XCTAssertEqual(backing.writeCount, 1)
        XCTAssertEqual(try store.loadPendingRecord(), record)

        let failingBacking = FakeKeychainBacking()
        failingBacking.failOnWriteNumber = 1
        let failingStore = KeychainPairingIdentityStore(service: "com.example.subspace.tests", backing: failingBacking)
        XCTAssertThrowsError(try failingStore.savePendingRecord(record))
        XCTAssertNil(try failingStore.loadPendingRecord())
    }
}
