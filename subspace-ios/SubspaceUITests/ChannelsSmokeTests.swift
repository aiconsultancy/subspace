import XCTest

final class ChannelsSmokeTests: XCTestCase {
    func testOpenChannelAndSendMessage() {
        let app = XCUIApplication()
        app.launchArguments += ["--uitesting-fixture", "--channels-fixture"]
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
        app.launchArguments += ["--uitesting-fixture", "--channels-fixture", "-channels-accessibility-testing"]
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
        XCTAssertTrue(app.staticTexts["Welcome to #general. See example.test for details."].exists)
        composer.tap()
        composer.typeText("Reply at a larger size")
        XCTAssertTrue(app.buttons["channel-send"].isHittable)
        app.buttons["channel-send"].tap()
        XCTAssertTrue(app.staticTexts["Reply at a larger size"].waitForExistence(timeout: 5))
    }

    func testIncomingMessagesRespectScrollPositionAndMarkReadAtBottom() throws {
        let app = XCUIApplication()
        continueAfterFailure = false
        defer { print("Channels accessibility tree:\n\(app.debugDescription)") }
        app.launchArguments += ["--uitesting-fixture", "--channels-fixture", "-channels-scroll-testing"]
        app.launch()
        let channel = app.buttons.matching(NSPredicate(format: "label CONTAINS '#general'")).firstMatch
        XCTAssertTrue(channel.waitForExistence(timeout: 10))
        channel.tap()
        let inject = app.buttons["Inject incoming"]
        XCTAssertTrue(inject.waitForExistence(timeout: 5))
        let newest = app.staticTexts["History message 60"]
        XCTAssertTrue(newest.waitForExistence(timeout: 5), "Opening a conversation should show the newest line")
        XCTAssertTrue(newest.isHittable)
        XCTAssertTrue(app.staticTexts["Unread 0, mentions 0"].waitForExistence(timeout: 5))

        inject.tap()
        let first = app.staticTexts["Incoming message 1"]
        XCTAssertTrue(first.waitForExistence(timeout: 5))
        XCTAssertTrue(first.isHittable, "A new line should remain visible when already at the bottom")
        XCTAssertTrue(app.staticTexts["Unread 0, mentions 0"].waitForExistence(timeout: 5))

        app.scrollViews.firstMatch.swipeDown()
        XCTAssertFalse(first.isHittable)
        let candidates = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'History message '"))
        let anchor = try XCTUnwrap(candidates.allElementsBoundByIndex.first(where: { $0.isHittable }))
        let before = anchor.frame.midY
        inject.tap()
        XCTAssertTrue(app.staticTexts["Unread 1, mentions 1"].waitForExistence(timeout: 5))
        inject.tap()
        XCTAssertTrue(app.staticTexts["Unread 2, mentions 2"].waitForExistence(timeout: 5))
        XCTAssertTrue(anchor.isHittable)
        XCTAssertEqual(anchor.frame.midY, before, accuracy: 3)
        XCTAssertFalse(app.staticTexts["Incoming message 3"].isHittable)

        app.buttons["Jump to latest message"].tap()
        XCTAssertTrue(app.staticTexts["Unread 0, mentions 0"].waitForExistence(timeout: 5))
        let last = app.staticTexts["Incoming message 3"]
        XCTAssertTrue(last.waitForExistence(timeout: 5))
        XCTAssertTrue(last.isHittable)
    }

    func testLoadingEarlierMessagesKeepsVisiblePosition() {
        let app = XCUIApplication()
        continueAfterFailure = false
        app.launchArguments += ["--uitesting-fixture", "--channels-fixture", "-channels-scroll-testing"]
        app.launch()
        let channel = app.buttons.matching(NSPredicate(format: "label CONTAINS '#general'")).firstMatch
        XCTAssertTrue(channel.waitForExistence(timeout: 10))
        channel.tap()
        XCTAssertTrue(app.staticTexts["History message 60"].waitForExistence(timeout: 5))
        let older = app.buttons["Load earlier messages"]
        for _ in 0..<10 where !older.isHittable {
            app.scrollViews.firstMatch.swipeDown()
        }
        XCTAssertTrue(older.isHittable)
        let anchor = app.staticTexts["History message 1"]
        // The swipe ends with a bounce at the top; measure once it settles.
        var before = anchor.frame.midY
        for _ in 0..<10 {
            Thread.sleep(forTimeInterval: 0.2)
            let settled = anchor.frame.midY
            if settled == before { break }
            before = settled
        }
        older.tap()
        XCTAssertTrue(app.staticTexts["Earlier conversation"].waitForExistence(timeout: 5))
        XCTAssertTrue(anchor.isHittable)
        XCTAssertEqual(anchor.frame.midY, before, accuracy: 3)
    }

    func testNewLineInShortConversationIsMarkedReadOnceShown() {
        let app = XCUIApplication()
        continueAfterFailure = false
        app.launchArguments += ["--uitesting-fixture", "--channels-fixture", "-channels-scroll-testing"]
        app.launch()
        let conversation = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Direct message Member'")).firstMatch
        XCTAssertTrue(conversation.waitForExistence(timeout: 10))
        conversation.tap()
        let inject = app.buttons["Inject incoming"]
        XCTAssertTrue(inject.waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["Unread 0, mentions 0"].exists)
        inject.tap()
        let line = app.staticTexts["Incoming message 1"]
        XCTAssertTrue(line.waitForExistence(timeout: 5))
        XCTAssertTrue(line.isHittable)
        XCTAssertTrue(app.staticTexts["Unread 0, mentions 0"].waitForExistence(timeout: 5))
    }

    func testOpeningShortConversationMarksItRead() {
        let app = XCUIApplication()
        app.launchArguments += ["--uitesting-fixture", "--channels-fixture"]
        app.launch()
        let channel = app.buttons.matching(NSPredicate(format: "label CONTAINS '#general'")).firstMatch
        XCTAssertTrue(channel.waitForExistence(timeout: 10))
        XCTAssertTrue(channel.label.contains("3 unread"))
        channel.tap()
        XCTAssertTrue(app.staticTexts["Welcome to #general. See example.test for details."].waitForExistence(timeout: 5))
        app.navigationBars.buttons["Channels"].tap()
        let read = app.buttons["Channel #general, 0 unread, 0 mentions"]
        XCTAssertTrue(read.waitForExistence(timeout: 5))
    }

    func testUncertainSendKeepsDraftAndOffersNoRetry() {
        let app = XCUIApplication()
        app.launchArguments += ["--uitesting-fixture", "--channels-fixture", "-channels-send-uncertain"]
        app.launch()
        let channel = app.buttons.matching(NSPredicate(format: "label CONTAINS '#general'")).firstMatch
        XCTAssertTrue(channel.waitForExistence(timeout: 10))
        channel.tap()
        let composer = app.textFields["channel-composer"]
        XCTAssertTrue(composer.waitForExistence(timeout: 5))
        composer.tap()
        composer.typeText("Maybe sent")
        app.buttons["channel-send"].tap()
        XCTAssertTrue(app.descendants(matching: .any)["channel-send-uncertain"].waitForExistence(timeout: 5))
        XCTAssertEqual(composer.value as? String, "Maybe sent")
        XCTAssertFalse(app.buttons["channel-send"].isEnabled)
        XCTAssertFalse(app.staticTexts["Could not send the message. Try again."].exists)
    }
}
