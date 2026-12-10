import XCTest

final class ChannelsCaptureTests: CaptureTestCase {
    private func launch(scroll: Bool = false, sendUncertain: Bool = false) -> XCUIApplication {
        XCUIDevice.shared.orientation = ProcessInfo.processInfo.environment["SUBSPACE_CAPTURE_DEVICE"] == "ipad"
            ? .landscapeLeft : .portrait
        let app = XCUIApplication()
        app.launchArguments = ["--uitesting-fixture", "--channels-fixture"]
        if scroll { app.launchArguments.append("-channels-scroll-testing") }
        if sendUncertain { app.launchArguments.append("-channels-send-uncertain") }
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

    func test_capture_reply_composing() {
        let app = launch()
        open("#general", in: app)
        app.buttons["Reply to Member"].firstMatch.tap()
        let composer = app.textFields["channel-composer"]
        composer.tap()
        composer.typeText("Thanks for the update")
        XCTAssertTrue(app.staticTexts["Replying to Member"].exists)
        shot("reply-composing", app: app)
    }

    func test_capture_threaded_reply() {
        let app = launch()
        open("#general", in: app)
        app.buttons["Reply to Member"].firstMatch.tap()
        let composer = app.textFields["channel-composer"]
        composer.tap()
        composer.typeText("Thanks for the update")
        app.buttons["channel-send"].tap()
        XCTAssertTrue(app.staticTexts["Reply to Member"].waitForExistence(timeout: 5))
        shot("threaded-reply", app: app)
    }

    func test_capture_send_uncertain() {
        let app = launch(sendUncertain: true)
        open("#general", in: app)
        let composer = app.textFields["channel-composer"]
        composer.tap()
        composer.typeText("Deploy finished on staging")
        app.buttons["channel-send"].tap()
        XCTAssertTrue(app.descendants(matching: .any)["channel-send-uncertain"].waitForExistence(timeout: 5))
        shot("send-uncertain", app: app)
    }

    func test_capture_new_direct_message() {
        let app = launch()
        app.buttons["Add conversation on example.test"].tap()
        app.buttons["New direct message"].tap()
        XCTAssertTrue(app.textFields["Nickname"].waitForExistence(timeout: 5))
        shot("new-direct-message", app: app)
    }

    func test_capture_join_channel() {
        let app = launch()
        app.buttons["Add conversation on example.test"].tap()
        app.buttons["Join channel"].tap()
        XCTAssertTrue(app.textFields["#channel"].waitForExistence(timeout: 5))
        shot("join-channel", app: app)
    }

    func test_capture_leave_channel() {
        let app = launch()
        open("#general", in: app)
        let leave = app.buttons["Leave channel"]
        if !leave.isHittable {
            app.buttons["More"].tap()
        }
        XCTAssertTrue(leave.waitForExistence(timeout: 5))
        shot("leave-channel", app: app)
    }

    func test_capture_link_tint() {
        let app = launch()
        open("#general", in: app)
        XCTAssertTrue(app.staticTexts["Welcome to #general. See example.test for details."].waitForExistence(timeout: 5))
        shot("link-tint", app: app)
    }

    func test_capture_unread_while_scrolled_up() {
        let app = launch(scroll: true)
        open("#general", in: app)
        XCTAssertTrue(app.staticTexts["History message 60"].waitForExistence(timeout: 5))
        app.scrollViews.firstMatch.swipeDown()
        app.buttons["Inject incoming"].tap()
        XCTAssertTrue(app.staticTexts["Unread 1, mentions 1"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Jump to latest message"].exists)
        shot("unread-scrolled-up", app: app)
    }
}
