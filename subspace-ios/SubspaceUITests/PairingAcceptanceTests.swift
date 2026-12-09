import XCTest

/// Acceptance scenarios for pairing and device lifecycle (A-03, A-04, A-11, A-15, A-16, A-17, A-19).
///
/// Each test uses debug-only launch arguments to drive fake services and is skipped until its
/// owning feature PR merges to `main`.
final class PairingAcceptanceTests: XCTestCase {
    func testA03ExpiredLinkRefusedBeforeRequestAndUsedInviteRejected() throws {
        throw XCTSkip("Awaiting pairing UI (task 09) to merge.")
    }

    func testA04InvalidVersionAndInsecureAPIRefused() throws {
        throw XCTSkip("Awaiting pairing UI (task 09) to merge.")
    }

    func testA11DeviceRevocationWipesIdentityAndReturnsToPairing() throws {
        throw XCTSkip("Awaiting pairing UI (task 09) to merge.")
    }

    func testA15LostRedemptionResponseRetriesAndRecoversAcrossRestart() throws {
        throw XCTSkip("Awaiting pairing UI (task 09) to merge.")
    }

    func testA16ExpiredIRCPasswordAndDeviceTokenKeepDataAndReconnect() throws {
        throw XCTSkip("Awaiting pairing UI (task 09) to merge; the IRC password leg also needs Channels (task 12).")
    }

    func testA17PinnedRootMissingFromChainStopsBeforeSendingCredential() throws {
        throw XCTSkip("Awaiting pairing UI (task 09) to merge; no task file yet claims A-17, see acceptance-matrix.md.")
    }

    func testA19OfflineEmbeddedRevocationKeepsDataAndLocalUnpairRemovesIt() throws {
        throw XCTSkip("Awaiting pairing UI (task 09) and network mode (task 10) to merge.")
    }
}
