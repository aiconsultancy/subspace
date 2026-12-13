import XCTest

@MainActor
final class SettingsSmokeTests: XCTestCase {
    func testSettingsShowsUnjoinedEmbeddedDisabled() {
        let app = XCUIApplication()
        // The fixture shows the pairing screen until the device is paired.
        app.launchArguments = ["--uitesting-fixture"]
        app.launchEnvironment["SUBSPACE_PAIRING_FIXTURE"] = "paired"
        app.launch()

        let settingsTab = app.tabBars.buttons["Settings"].firstMatch
        if settingsTab.waitForExistence(timeout: 5) {
            settingsTab.tap()
        } else {
            let settingsRow = app.staticTexts["Settings"].firstMatch
            XCTAssertTrue(settingsRow.waitForExistence(timeout: 5))
            settingsRow.tap()
        }

        let automatic = app.buttons["network-mode-automatic"]
        reveal(automatic, in: app)
        XCTAssertTrue(automatic.waitForExistence(timeout: 5))
        let embedded = app.buttons["network-mode-embedded"]
        // The form is lazy: the row below the fold is absent from the
        // accessibility hierarchy until it is scrolled into view.
        reveal(embedded, in: app)
        XCTAssertFalse(embedded.isEnabled)
        let status = app.staticTexts["embedded-node-status"]
        reveal(status, in: app)
        XCTAssertTrue(status.waitForExistence(timeout: 5))
        XCTAssertTrue(status.label.contains("Not joined"), "Unexpected status label: \(status.label)")
        XCTAssertFalse(app.buttons["leave-tailnet-button"].exists)
    }

    func testSettingsAllowsEmbeddedAndLeaveTailnetWhenJoined() {
        let app = XCUIApplication()
        app.launchArguments = ["--uitesting-joined-node"]
        // The fixture shows the pairing screen until the device is paired.
        app.launchEnvironment["SUBSPACE_PAIRING_FIXTURE"] = "paired"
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
        reveal(embeddedButton, in: app)
        XCTAssertTrue(embeddedButton.waitForExistence(timeout: 5))
        expectation(for: NSPredicate(format: "enabled == true"), evaluatedWith: embeddedButton)
        waitForExpectations(timeout: 5)
        XCTAssertTrue(embeddedButton.isEnabled)
        let joinedStatus = app.staticTexts["embedded-node-status"]
        reveal(joinedStatus, in: app)
        XCTAssertTrue(joinedStatus.waitForExistence(timeout: 5))
        XCTAssertTrue(joinedStatus.label.contains("Joined"), "Unexpected status label: \(joinedStatus.label)")

        reveal(embeddedButton, in: app)
        embeddedButton.tap()
        let effectiveMode = app.staticTexts["effective-network-mode"]
        reveal(effectiveMode, in: app)
        let embedded = NSPredicate(format: "label == %@", "Effective mode, Embedded")
        expectation(for: embedded, evaluatedWith: effectiveMode)
        waitForExpectations(timeout: 5)
        XCTAssertEqual(effectiveMode.label, "Effective mode, Embedded")

        let leaveButton = app.buttons["leave-tailnet-button"]
        reveal(leaveButton, in: app)
        XCTAssertTrue(leaveButton.waitForExistence(timeout: 5))
        leaveButton.tap()
        let confirmation = app.alerts["Leave tailnet?"]
        XCTAssertTrue(confirmation.waitForExistence(timeout: 5))
        let warning = "This device will stop using the embedded network. Rejoining needs a new pre-auth key, "
            + "and a deployment that can only be reached through the tailnet will become unreachable."
        let warningText = confirmation.staticTexts.matching(NSPredicate(format: "label == %@", warning))
        XCTAssertEqual(warningText.count, 1, "The leave alert must explain its consequences")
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

    /// Scrolls until the element is on screen; the network rows sit below the paired identity.
    private func reveal(_ element: XCUIElement, in app: XCUIApplication) {
        for _ in 0..<4 where !(element.exists && element.isHittable) {
            app.swipeUp()
        }
    }
}
