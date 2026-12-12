import XCTest

final class LaunchTests: XCTestCase {
    /// Simulator builds are signed ad hoc, so the live Keychain store is readable and an unpaired
    /// device offers Paste link.
    func testLiveLaunchShowsThePairingScreenWhenUnpaired() {
        let app = XCUIApplication()
        app.launch()
        XCTAssertTrue(app.buttons["pairing.pasteLinkButton"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["pairing.retryStorageButton"].exists)
        XCTAssertFalse(app.descendants(matching: .any)["subspace.fixture-mode"].exists)
    }

    func testFixtureLaunchShowsPairingScreenWhenUnpaired() {
        let app = XCUIApplication()
        app.launchArguments = ["--uitesting-fixture"]
        app.launch()
        XCTAssertTrue(app.buttons["pairing.pasteLinkButton"].waitForExistence(timeout: 5))
    }
}
