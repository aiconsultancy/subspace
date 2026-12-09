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
}
