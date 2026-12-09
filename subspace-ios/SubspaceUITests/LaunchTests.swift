import XCTest

final class LaunchTests: XCTestCase {
    func testLaunchShowsChannelsTab() {
        let app = XCUIApplication()
        app.launch()
        XCTAssertTrue(app.staticTexts["Channels"].firstMatch.waitForExistence(timeout: 5))
        XCTAssertFalse(app.descendants(matching: .any)["subspace.fixture-mode"].exists)
    }

    func testFixtureLaunchShowsPairingScreenWhenUnpaired() {
        let app = XCUIApplication()
        app.launchArguments = ["--uitesting-fixture"]
        app.launch()
        XCTAssertTrue(app.buttons["pairing.pasteLinkButton"].waitForExistence(timeout: 5))
    }
}
