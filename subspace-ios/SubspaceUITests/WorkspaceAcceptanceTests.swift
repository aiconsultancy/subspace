import XCTest

/// Acceptance scenarios for Issues, Channels, and iPad keyboard shortcuts (A-06, A-07, A-08, A-12).
///
/// Skipped until the real Issues and Channels integrations and the iPad layout land (tasks 11 to 13).
final class WorkspaceAcceptanceTests: AcceptanceTestCase {
    func testA06IssuesCommentCreateAndStateChange() throws {
        launchFixtureApp()
        throw XCTSkip("Awaiting Issues UI (task 11) to merge; wire its fakes into FixtureEnvironment.")
    }

    func testA07StaleIssueEditReloadsAndPreservesUnsentText() throws {
        launchFixtureApp()
        throw XCTSkip("Awaiting Issues UI (task 11) to merge; wire its fakes into FixtureEnvironment.")
    }

    /// The fixture leg of A-08: a message sent in a fleet channel appears in its transcript.
    /// The second-client check is a device run (runbook §7).
    func testA08FleetChannelSendMessage() throws {
        let app = XCUIApplication()
        app.launchArguments = ["--uitesting-fixture", "--channels-fixture"]
        app.launch()
        XCTAssertTrue(app.descendants(matching: .any)["subspace.fixture-mode"].waitForExistence(timeout: 5))
        let channel = app.buttons.matching(NSPredicate(format: "label CONTAINS '#general'")).firstMatch
        XCTAssertTrue(channel.waitForExistence(timeout: 10))
        channel.tap()
        let composer = app.textFields["channel-composer"]
        XCTAssertTrue(composer.waitForExistence(timeout: 5))
        composer.tap()
        composer.typeText("Status update for the fleet")
        app.buttons["channel-send"].tap()
        XCTAssertTrue(app.staticTexts["Status update for the fleet"].waitForExistence(timeout: 5))
    }

    func testA12iPadKeyboardShortcutsJumpAndSend() throws {
        launchFixtureApp()
        throw XCTSkip("Awaiting iPad layout and shortcuts (task 13), with Issues (task 11) and the real Channels integration (task 12); wire its fakes into FixtureEnvironment.")
    }
}
