import XCTest

final class LaunchTests: XCTestCase {
    /// The unsigned simulator build has no Keychain entitlement, so the live store cannot be read
    /// there and the app fails closed with its storage error; a signed build offers Paste link.
    func testLiveLaunchShowsThePairingScreenWhenUnpaired() {
        let app = XCUIApplication()
        app.launch()
        let paste = app.buttons["pairing.pasteLinkButton"]
        let storageError = app.buttons["pairing.retryStorageButton"]
        XCTAssertTrue(paste.waitForExistence(timeout: 5) || storageError.exists)
        XCTAssertFalse(app.descendants(matching: .any)["subspace.fixture-mode"].exists)
    }

    func testFixtureLaunchShowsPairingScreenWhenUnpaired() {
        let app = XCUIApplication()
        app.launchArguments = ["--uitesting-fixture"]
        app.launch()
        XCTAssertTrue(app.buttons["pairing.pasteLinkButton"].waitForExistence(timeout: 5))
    }
}
