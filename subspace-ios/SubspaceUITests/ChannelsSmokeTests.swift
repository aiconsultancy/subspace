import XCTest

final class ChannelsSmokeTests: XCTestCase {
    func testOpenChannelAndSendMessage() {
        let app = XCUIApplication()
        app.launchArguments.append("-channels-ui-testing")
        app.launch()
        let channel = app.buttons.matching(NSPredicate(format: "label CONTAINS '#general'")).firstMatch
        XCTAssertTrue(channel.waitForExistence(timeout: 10))
        channel.tap()
        let composer = app.textFields["channel-composer"]
        XCTAssertTrue(composer.waitForExistence(timeout: 5))
        composer.tap()
        composer.typeText("Hello example.com")
        app.buttons["channel-send"].tap()
        XCTAssertTrue(app.staticTexts["Hello example.com"].waitForExistence(timeout: 5))
    }

    func testReplyAtAccessibilityTextSizeAndLoadEarlierMessages() {
        let app = XCUIApplication()
        app.launchArguments += ["-channels-ui-testing", "-channels-accessibility-testing"]
        app.launch()
        let channel = app.buttons.matching(NSPredicate(format: "label CONTAINS '#general'")).firstMatch
        XCTAssertTrue(channel.waitForExistence(timeout: 10))
        channel.tap()
        let older = app.buttons["Load earlier messages"]
        XCTAssertTrue(older.waitForExistence(timeout: 5))
        older.tap()
        XCTAssertTrue(app.staticTexts["Earlier conversation"].waitForExistence(timeout: 5))
        let reply = app.buttons["Reply to Member"].firstMatch
        XCTAssertTrue(reply.waitForExistence(timeout: 5))
        reply.tap()
        XCTAssertTrue(app.staticTexts["Replying to Member"].exists)
        let composer = app.textFields["channel-composer"]
        XCTAssertTrue(composer.isHittable)
        XCTAssertTrue(app.buttons["channel-send"].exists)
        XCTAssertTrue(app.staticTexts["Welcome to #general. See example.com for details."].exists)
        composer.tap()
        composer.typeText("Reply at a larger size")
        XCTAssertTrue(app.buttons["channel-send"].isHittable)
        app.buttons["channel-send"].tap()
        XCTAssertTrue(app.staticTexts["Reply at a larger size"].waitForExistence(timeout: 5))
    }

    func testIncomingMessagesRespectScrollPositionAndMarkReadAtBottom() throws {
        let app = XCUIApplication()
        app.launchArguments += ["-channels-ui-testing", "-channels-scroll-testing"]
        app.launch()
        let channel = app.buttons.matching(NSPredicate(format: "label CONTAINS '#general'")).firstMatch
        XCTAssertTrue(channel.waitForExistence(timeout: 10))
        channel.tap()
        let inject = app.buttons["Inject incoming"]
        XCTAssertTrue(inject.waitForExistence(timeout: 5))
        app.buttons["Jump to latest message"].tap()
        let counts = app.staticTexts["channel-test-counts"]
        let cleared = expectation(for: NSPredicate(format: "label == 'Unread 0, mentions 0'"), evaluatedWith: counts)
        wait(for: [cleared], timeout: 5)

        inject.tap()
        let latest = app.staticTexts["Incoming message 1"]
        XCTAssertTrue(latest.waitForExistence(timeout: 5))
        XCTAssertTrue(latest.isHittable, "A new line should remain visible when already at the bottom")
        let followed = expectation(for: NSPredicate(format: "label == 'Unread 0, mentions 0'"), evaluatedWith: counts)
        wait(for: [followed], timeout: 5)

        app.scrollViews.firstMatch.swipeDown()
        let candidates = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'History message '"))
        let anchor = try XCTUnwrap(candidates.allElementsBoundByIndex.first(where: { $0.isHittable }))
        let before = anchor.frame.midY
        inject.tap()
        let unread = expectation(for: NSPredicate(format: "label == 'Unread 1, mentions 1'"), evaluatedWith: counts)
        wait(for: [unread], timeout: 5)
        XCTAssertTrue(anchor.isHittable)
        XCTAssertEqual(anchor.frame.midY, before, accuracy: 3)

        app.buttons["Jump to latest message"].tap()
        let read = expectation(for: NSPredicate(format: "label == 'Unread 0, mentions 0'"), evaluatedWith: counts)
        wait(for: [read], timeout: 5)
        XCTAssertTrue(app.staticTexts["Incoming message 2"].isHittable)
    }
}
