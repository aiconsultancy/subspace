import XCTest

/// Acceptance scenarios for pairing and device lifecycle (A-03, A-04, A-11, A-14, A-15, A-16, A-17, A-19).
///
/// The `core-*` fixture scenarios run the production `CorePairingService` over a scripted core
/// client and software keys; the scenarios that still wait for other features stay skipped.
final class PairingAcceptanceTests: AcceptanceTestCase {
    func testA03ExpiredLinkRefusedBeforeRequestAndUsedInviteRejected() throws {
        let app = launchFixtureApp(pairingFixture: "core-used-invite")

        openExternally(link(exp: Int(Date().timeIntervalSince1970) - 400), in: app)
        XCTAssertTrue(notice(in: app, contains: "This pairing link has expired."))
        XCTAssertTrue(app.buttons["pairing.pasteLinkButton"].exists)

        pasteFixtureLink(in: app)
        XCTAssertTrue(notice(in: app, contains: "This invite can no longer be used."))
        XCTAssertTrue(app.buttons["pairing.pasteLinkButton"].exists)
        XCTAssertFalse(app.staticTexts["Signed in as Corin Tarrowmere"].exists)
    }

    func testA04InvalidVersionAndInsecureAPIRefused() throws {
        let app = launchFixtureApp()
        let expiry = Int(Date().timeIntervalSince1970) + 300

        openExternally(link(exp: expiry, version: "2"), in: app)
        XCTAssertTrue(notice(in: app, contains: "unsupported format version"))

        openExternally(link(exp: expiry, api: "http%3A%2F%2Fapi.example.test"), in: app)
        XCTAssertTrue(notice(in: app, contains: "must use HTTPS"))
        XCTAssertFalse(app.buttons["pairing.approveLinkButton"].exists)
        XCTAssertTrue(app.buttons["pairing.pasteLinkButton"].exists)
    }

    func testA11DeviceRevocationWipesIdentityAndReturnsToPairing() throws {
        let app = launchFixtureApp(pairingFixture: "core-revoked")

        XCTAssertTrue(notice(in: app, contains: "This device has been revoked."))
        XCTAssertTrue(app.buttons["pairing.pasteLinkButton"].exists)
        XCTAssertFalse(app.buttons["settings.unpairButton"].exists)
    }

    func testA14NoSecretsInCapturedLogsAfterFixturePairing() throws {
        launchFixtureApp()
        throw XCTSkip("Awaiting Channels (task 12): after a fixture pairing and message, assert the fake log sink holds no invite prefix, pre-auth key, IRC password or device token.")
    }

    func testA15LostRedemptionResponseRetriesAndRecoversAcrossRestart() throws {
        // The API committed the redemption but its response was lost: /me confirms it.
        var app = launchFixtureApp(pairingFixture: "core-lost-response")
        pasteFixtureLink(in: app)
        XCTAssertTrue(app.staticTexts["Signed in as Corin Tarrowmere"].firstMatch.waitForExistence(timeout: 15))
        app.terminate()

        // /me refuses once before the redemption commits; the retry with the same invite pairs.
        app = launchFixtureApp(pairingFixture: "core-early-me-401")
        pasteFixtureLink(in: app)
        XCTAssertTrue(app.staticTexts["Signed in as Corin Tarrowmere"].firstMatch.waitForExistence(timeout: 15))
        app.terminate()

        // A pending identity kept by an earlier run resumes on launch and pairs.
        app = launchFixtureApp(pairingFixture: "core-resume-pending")
        XCTAssertTrue(app.staticTexts["Signed in as Corin Tarrowmere"].firstMatch.waitForExistence(timeout: 15))
    }

    func testA16ExpiredIRCPasswordAndDeviceTokenKeepDataAndReconnect() throws {
        launchFixtureApp()
        throw XCTSkip("Awaiting Channels wiring (#277): the IRC password and device token legs run through its signed services.")
    }

    func testA17PinnedRootMissingFromChainStopsBeforeSendingCredential() throws {
        let app = launchFixtureApp(pairingFixture: "core-missing-root")

        pasteFixtureLink(in: app)
        XCTAssertTrue(notice(in: app, contains: "did not send the private root certificate"))
        XCTAssertTrue(notice(in: app, contains: "A new pairing link will not help."))
        XCTAssertFalse(app.buttons["pairing.stopButton"].exists)
        XCTAssertFalse(app.buttons["pairing.checkAgainButton"].exists)
    }

    func testA19OfflineEmbeddedRevocationKeepsDataAndLocalUnpairRemovesIt() throws {
        launchFixtureApp()
        throw XCTSkip("Awaiting network mode (task 10) to merge; wire its fakes into FixtureEnvironment.")
    }

    // MARK: - Helpers

    private func link(exp: Int, version: String = "1", api: String = "https%3A%2F%2Fapi.example.test") -> String {
        let invite = "spair1.0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ-_"
        return "subspace://pair#v=\(version)&api=\(api)&invite=\(invite)&exp=\(exp)"
    }

    private func openExternally(_ link: String, in app: XCUIApplication) {
        XCUIDevice.shared.system.open(URL(string: link)!)
        let systemOpen = XCUIApplication(bundleIdentifier: "com.apple.springboard").buttons["Open"]
        if systemOpen.waitForExistence(timeout: 3) {
            systemOpen.tap()
        }
    }

    /// Pastes the fixture pasteboard's link, which expires five minutes from now.
    private func pasteFixtureLink(in app: XCUIApplication) {
        let pasteButton = app.buttons["pairing.pasteLinkButton"]
        XCTAssertTrue(pasteButton.waitForExistence(timeout: 5))
        pasteButton.tap()
        let fromClipboard = app.buttons["pairing.pasteFromClipboardButton"]
        XCTAssertTrue(fromClipboard.waitForExistence(timeout: 5))
        fromClipboard.tap()
    }

    private func notice(in app: XCUIApplication, contains text: String) -> Bool {
        let banner = app.descendants(matching: .any)["pairing.noticeBanner"].firstMatch
        let predicate = NSPredicate(format: "label CONTAINS %@", text)
        let match = app.descendants(matching: .any).matching(identifier: "pairing.noticeBanner")
            .matching(predicate).firstMatch
        return banner.waitForExistence(timeout: 15) && match.waitForExistence(timeout: 15)
    }
}
