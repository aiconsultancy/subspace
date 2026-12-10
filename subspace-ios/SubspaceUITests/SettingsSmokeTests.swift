import XCTest

@MainActor
final class SettingsSmokeTests: XCTestCase {
    func testSettingsShowsUnjoinedEmbeddedDisabled() {
        let app = XCUIApplication()
        app.launch()

        let settingsTab = app.tabBars.buttons["Settings"].firstMatch
        if settingsTab.waitForExistence(timeout: 5) {
            settingsTab.tap()
        } else {
            let settingsRow = app.staticTexts["Settings"].firstMatch
            XCTAssertTrue(settingsRow.waitForExistence(timeout: 5))
            settingsRow.tap()
        }

        XCTAssertTrue(app.buttons["network-mode-automatic"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["network-mode-embedded"].isEnabled)
        let status = app.staticTexts["embedded-node-status"]
        XCTAssertTrue(status.waitForExistence(timeout: 5))
        XCTAssertTrue(status.label.contains("Not joined"), "Unexpected status label: \(status.label)")
        XCTAssertFalse(app.buttons["leave-tailnet-button"].exists)
    }

    func testSettingsAllowsEmbeddedAndLeaveTailnetWhenJoined() {
        let app = XCUIApplication()
        app.launchArguments = ["--uitesting-joined-node"]
        app.launch()

        let settingsTab = app.tabBars.buttons["Settings"].firstMatch
        if settingsTab.waitForExistence(timeout: 5) {
            settingsTab.tap()
        } else {
            let settingsRow = app.staticTexts["Settings"].firstMatch
            XCTAssertTrue(settingsRow.waitForExistence(timeout: 5))
            settingsRow.tap()
        }

        let embeddedButton = app.buttons["network-mode-embedded"]
        XCTAssertTrue(embeddedButton.waitForExistence(timeout: 5))
        expectation(for: NSPredicate(format: "enabled == true"), evaluatedWith: embeddedButton)
        waitForExpectations(timeout: 5)
        XCTAssertTrue(embeddedButton.isEnabled)
        let joinedStatus = app.staticTexts["embedded-node-status"]
        XCTAssertTrue(joinedStatus.waitForExistence(timeout: 5))
        XCTAssertTrue(joinedStatus.label.contains("Joined"), "Unexpected status label: \(joinedStatus.label)")

        embeddedButton.tap()
        let effectiveMode = app.staticTexts["effective-network-mode"]
        let embedded = NSPredicate(format: "label CONTAINS %@", "Embedded")
        expectation(for: embedded, evaluatedWith: effectiveMode)
        waitForExpectations(timeout: 5)
        XCTAssertTrue(effectiveMode.label.contains("Embedded"), "Unexpected effective label: \(effectiveMode.label)")

        let leaveButton = app.buttons["leave-tailnet-button"]
        XCTAssertTrue(leaveButton.waitForExistence(timeout: 5))
        leaveButton.tap()
        let confirmation = app.alerts["Leave tailnet?"]
        XCTAssertTrue(confirmation.waitForExistence(timeout: 5))
        confirmation.buttons["Cancel"].tap()
        XCTAssertTrue(joinedStatus.label.contains("Joined"))
        leaveButton.tap()
        XCTAssertTrue(confirmation.waitForExistence(timeout: 5))
        confirmation.buttons["Leave tailnet"].tap()

        let notJoined = NSPredicate(format: "label CONTAINS %@", "Not joined")
        expectation(for: notJoined, evaluatedWith: joinedStatus)
        waitForExpectations(timeout: 5)
        XCTAssertTrue(joinedStatus.label.contains("Not joined"), "Unexpected status label: \(joinedStatus.label)")
        XCTAssertFalse(app.buttons["network-mode-embedded"].isEnabled)
    }
}
