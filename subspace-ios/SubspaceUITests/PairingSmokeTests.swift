import XCTest

final class PairingSmokeTests: XCTestCase {
    func testPasteLinkPairsAndSettingsUnpairs() {
        let app = XCUIApplication()
        app.launchArguments = ["--uitesting-fixture"]
        app.launch()

        let pasteButton = app.buttons["pairing.pasteLinkButton"]
        XCTAssertTrue(pasteButton.waitForExistence(timeout: 5))
        pasteButton.tap()

        let pasteFromClipboard = app.buttons["pairing.pasteFromClipboardButton"]
        XCTAssertTrue(pasteFromClipboard.waitForExistence(timeout: 5))
        pasteFromClipboard.tap()

        // After pairing, the shell shows the signed-in member name and Settings.
        XCTAssertTrue(app.staticTexts["Signed in as Corin Tarrowmere"].waitForExistence(timeout: 10))

        // Navigate to Settings and verify Unpair returns to the pairing screen.
        let settingsTab = app.tabBars.buttons["Settings"]
        if settingsTab.exists {
            settingsTab.tap()
        } else {
            let settingsRow = app.staticTexts["Settings"].firstMatch
            XCTAssertTrue(settingsRow.waitForExistence(timeout: 5))
            settingsRow.tap()
        }

        let unpairButton = app.buttons["settings.unpairButton"]
        XCTAssertTrue(unpairButton.waitForExistence(timeout: 5))
        unpairButton.tap()

        let confirmUnpair = app.buttons["settings.confirmUnpairButton"].firstMatch
        if confirmUnpair.waitForExistence(timeout: 3) {
            confirmUnpair.tap()
        } else {
            app.sheets.buttons["Unpair"].firstMatch.tap()
        }

        XCTAssertTrue(app.buttons["pairing.pasteLinkButton"].waitForExistence(timeout: 5))
    }
}
