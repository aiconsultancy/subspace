import XCTest

/// Acceptance scenarios for pairing and device lifecycle (A-03, A-04, A-11, A-14, A-15, A-16, A-17, A-19).
///
/// Each test launches in fixture mode, where feature fakes will be wired, and is skipped until its
/// owning feature PR merges to `main`. Task 09 enables these scenarios; see its acceptance list.
final class PairingAcceptanceTests: AcceptanceTestCase {
    func testA03ExpiredLinkRefusedBeforeRequestAndUsedInviteRejected() throws {
        launchFixtureApp()
        throw XCTSkip("Awaiting pairing UI (task 09) to merge; wire its fakes into FixtureEnvironment.")
    }

    func testA04InvalidVersionAndInsecureAPIRefused() throws {
        launchFixtureApp()
        throw XCTSkip("Awaiting pairing UI (task 09) to merge; wire its fakes into FixtureEnvironment.")
    }

    func testA11DeviceRevocationWipesIdentityAndReturnsToPairing() throws {
        launchFixtureApp()
        throw XCTSkip("Awaiting pairing UI (task 09) to merge; wire its fakes into FixtureEnvironment.")
    }

    func testA14NoSecretsInCapturedLogsAfterFixturePairing() throws {
        launchFixtureApp()
        throw XCTSkip("Awaiting pairing UI (task 09) to merge; after a fixture pairing and message, assert the fake log sink holds no invite prefix, pre-auth key, IRC password or device token; wire its fakes into FixtureEnvironment.")
    }

    func testA15LostRedemptionResponseRetriesAndRecoversAcrossRestart() throws {
        launchFixtureApp()
        throw XCTSkip("Awaiting pairing UI (task 09) to merge; wire its fakes into FixtureEnvironment.")
    }

    func testA16ExpiredIRCPasswordAndDeviceTokenKeepDataAndReconnect() throws {
        launchFixtureApp()
        throw XCTSkip("Awaiting pairing UI (task 09) to merge; the IRC password leg also needs Channels (task 12); wire its fakes into FixtureEnvironment.")
    }

    func testA17PinnedRootMissingFromChainStopsBeforeSendingCredential() throws {
        launchFixtureApp()
        throw XCTSkip("Awaiting pairing UI (task 09) to merge; wire its fakes into FixtureEnvironment.")
    }

    func testA19OfflineEmbeddedRevocationKeepsDataAndLocalUnpairRemovesIt() throws {
        launchFixtureApp()
        throw XCTSkip("Awaiting pairing UI (task 09) and network mode (task 10) to merge; wire its fakes into FixtureEnvironment.")
    }
}
