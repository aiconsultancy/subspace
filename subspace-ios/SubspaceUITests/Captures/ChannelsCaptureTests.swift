import XCTest

final class ChannelsCaptureTests: CaptureTestCase {
    private func launch() -> XCUIApplication {
        XCUIDevice.shared.orientation = ProcessInfo.processInfo.environment["SUBSPACE_CAPTURE_DEVICE"] == "ipad"
            ? .landscapeLeft : .portrait
        let app = XCUIApplication()
        app.launchArguments = ["--uitesting-fixture", "--channels-fixture"]
        app.launch()
        XCTAssertTrue(app.buttons.matching(NSPredicate(format: "label CONTAINS '#general'")).firstMatch.waitForExistence(timeout: 10))
        return app
    }

    private func open(_ name: String, in app: XCUIApplication) {
        let row = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", name)).firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 5))
        row.tap()
        XCTAssertTrue(app.textFields["channel-composer"].waitForExistence(timeout: 5))
    }

    func test_capture_channel_list() {
        let app = launch()
        shot("channel-list", app: app)
    }

    func test_capture_channel_transcript() {
        let app = launch()
        open("#general", in: app)
        shot("channel-transcript", app: app)
    }

    func test_capture_direct_message() {
        let app = launch()
        open("Member", in: app)
        shot("direct-message", app: app)
    }

    func test_capture_composer_draft() {
        let app = launch()
        open("#general", in: app)
        let composer = app.textFields["channel-composer"]
        composer.tap()
        composer.typeText("A draft message")
        shot("composer-draft", app: app)
    }
}
