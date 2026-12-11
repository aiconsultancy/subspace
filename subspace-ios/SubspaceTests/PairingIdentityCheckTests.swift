import XCTest
@testable import Subspace

/// The confirmed identity's signed `GET /api/v1/me` check (REQ-09, A-11).
@MainActor
final class PairingIdentityCheckTests: XCTestCase {
    private func makeModel(
        service: FakePairingService,
        store: InMemoryPairingIdentityStore
    ) -> PairingModel {
        let monotonicClock = TestMonotonicClock()
        return PairingModel(
            service: service,
            store: store,
            wallClock: TestWallClock(now: pairingTestNow),
            monotonicClock: monotonicClock,
            sleeper: TestSleeper(monotonicClock: monotonicClock),
            pasteboard: TestPasteboard(value: nil),
            deviceLabelProvider: TestDeviceLabelProvider(label: "iPhone (Test Phone)")
        )
    }

    func testLaunchChecksTheConfirmedIdentityAndKeepsItWhenItStands() async throws {
        let confirmed = pairingTestConfirmed()
        let store = InMemoryPairingIdentityStore(confirmedIdentity: confirmed)
        let service = FakePairingService()
        let model = makeModel(service: service, store: store)

        await model.restoreOnLaunch()

        XCTAssertEqual(service.checkedKeyReferences, ["confirmed-key"])
        XCTAssertEqual(model.state, .paired(confirmed))
        XCTAssertTrue(service.deletedKeyReferences.isEmpty)
    }

    func testOnlyASignedRevocationWipesTheConfirmedIdentity() async throws {
        let keeps: [PairingCallOutcome<PairedMember>] = [
            .unauthorisedWithCheckedToken(apiDate: pairingTestNow),
            .definiteRefusal(statusCode: 401, apiDate: pairingTestNow),
            .definiteRefusal(statusCode: 403, apiDate: nil),
            .inviteUnusable(apiDate: nil),
            .certificateError(.missingRoot),
            .certificateError(.rootMismatch),
            .unknown(apiDate: nil),
        ]
        for outcome in keeps {
            let confirmed = pairingTestConfirmed()
            let store = InMemoryPairingIdentityStore(confirmedIdentity: confirmed)
            let service = FakePairingService()
            service.defaultCheckOutcome = outcome
            let model = makeModel(service: service, store: store)

            await model.restoreOnLaunch()

            XCTAssertEqual(model.state, .paired(confirmed))
            XCTAssertEqual(try store.loadConfirmedIdentity(), confirmed)
            XCTAssertTrue(service.deletedKeyReferences.isEmpty)
        }
    }

    func testRevocationRemovesTheIdentityAndEveryKeyAndReturnsToPairing() async throws {
        let store = InMemoryPairingIdentityStore(
            confirmedIdentity: pairingTestConfirmed(),
            abandonedKeyReferences: ["abandoned-key"]
        )
        let service = FakePairingService()
        service.defaultCheckOutcome = .deviceRevoked(apiDate: pairingTestNow)
        let model = makeModel(service: service, store: store)

        await model.restoreOnLaunch()

        XCTAssertEqual(model.state, .unpaired(notice: PairingModel.revokedNotice))
        XCTAssertNil(try store.loadConfirmedIdentity())
        XCTAssertEqual(Set(service.deletedKeyReferences), ["confirmed-key", "abandoned-key"])
        XCTAssertEqual(try store.loadAbandonedKeyReferences(), [])
        XCTAssertFalse(model.isUnpairing)
    }

    func testARevocationThatCannotDeleteTheKeyKeepsARetryableCleanup() async throws {
        let store = InMemoryPairingIdentityStore(confirmedIdentity: pairingTestConfirmed())
        let service = FakePairingService()
        service.defaultCheckOutcome = .deviceRevoked(apiDate: nil)
        service.failingKeyDeletions = ["confirmed-key"]
        let model = makeModel(service: service, store: store)

        await model.restoreOnLaunch()

        guard case .cleanupFailed = model.state else {
            return XCTFail("Expected a retryable cleanup, got \(model.state)")
        }
        XCTAssertEqual(try store.loadAbandonedKeyReferences(), ["confirmed-key"])
    }

    func testAnAttemptThatStartsDuringTheCheckIsNotWiped() async throws {
        let confirmed = pairingTestConfirmed()
        let store = InMemoryPairingIdentityStore(confirmedIdentity: confirmed)
        let gate = TestGate()
        let service = FakePairingService()
        service.defaultCheckOutcome = .deviceRevoked(apiDate: nil)
        service.onCheckIdentity = { await gate.wait() }
        let profileGate = TestGate()
        service.onFetchProfile = { await profileGate.wait() }
        let model = makeModel(service: service, store: store)

        let checking = Task { await model.checkConfirmedIdentity() }
        await gate.waitForArrival()
        // The member starts a replacement while the check waits; it owns the state now.
        let replacement = model.approveLink(try model.service.parseLink(pairingTestLink()))
        await profileGate.waitForArrival()
        await gate.open()
        await checking.value

        guard case .fetchingProfile = model.state else {
            return XCTFail("Expected the replacement to keep the state, got \(model.state)")
        }
        XCTAssertEqual(try store.loadConfirmedIdentity(), confirmed)
        XCTAssertTrue(service.deletedKeyReferences.isEmpty)
        model.cancel()
        await profileGate.open()
        await replacement?.value
    }

    func testNothingIsCheckedWithoutAConfirmedIdentity() async throws {
        let service = FakePairingService()
        let model = makeModel(service: service, store: InMemoryPairingIdentityStore())

        await model.restoreOnLaunch()

        XCTAssertTrue(service.checkedKeyReferences.isEmpty)
        XCTAssertEqual(model.state, .unpaired(notice: nil))
    }
}
