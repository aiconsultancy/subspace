import XCTest

@MainActor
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

    func testReplacingWhilePairedPairsWithTheNewDeployment() {
        let app = XCUIApplication()
        app.launchArguments = ["--uitesting-fixture"]
        app.launch()

        let pasteButton = app.buttons["pairing.pasteLinkButton"]
        XCTAssertTrue(pasteButton.waitForExistence(timeout: 5))
        pasteButton.tap()
        let pasteFromClipboard = app.buttons["pairing.pasteFromClipboardButton"]
        XCTAssertTrue(pasteFromClipboard.waitForExistence(timeout: 5))
        pasteFromClipboard.tap()
        XCTAssertTrue(app.staticTexts["Signed in as Corin Tarrowmere"].waitForExistence(timeout: 10))

        let expiry = Int(Date().timeIntervalSince1970) + 300
        let invite = "spair1.ZYXWVUTSRQPONMLKJIHGFEDCBAzyxwvutsrqponmlkjihgfedcba9876543210-_"
        let link = "subspace://pair#v=1&api=https%3A%2F%2Freplacement.example.test&invite=\(invite)&exp=\(expiry)"
        XCUIDevice.shared.system.open(URL(string: link)!)
        let systemOpen = XCUIApplication(bundleIdentifier: "com.apple.springboard").buttons["Open"]
        if systemOpen.waitForExistence(timeout: 3) {
            systemOpen.tap()
        }

        let replaceButton = app.alerts.buttons["Replace"]
        XCTAssertTrue(replaceButton.waitForExistence(timeout: 10))
        replaceButton.tap()

        openSettings(in: app)
        let deployment = app.staticTexts["settings.deploymentAPI"]
        XCTAssertTrue(deployment.waitForExistence(timeout: 10))
        XCTAssertTrue(deployment.label.contains("https://replacement.example.test"))
    }

    func testAFailedReplacementShowsItsNoticeInThePairedShell() {
        let app = XCUIApplication()
        app.launchArguments = ["--uitesting-fixture"]
        app.launchEnvironment["SUBSPACE_PAIRING_FIXTURE"] = "paired-refusing"
        app.launch()
        XCTAssertTrue(app.staticTexts["Signed in as Corin Tarrowmere"].firstMatch.waitForExistence(timeout: 10))

        let expiry = Int(Date().timeIntervalSince1970) + 300
        let invite = "spair1.ZYXWVUTSRQPONMLKJIHGFEDCBAzyxwvutsrqponmlkjihgfedcba9876543210-_"
        let link = "subspace://pair#v=1&api=https%3A%2F%2Freplacement.example.test&invite=\(invite)&exp=\(expiry)"
        XCUIDevice.shared.system.open(URL(string: link)!)
        let systemOpen = XCUIApplication(bundleIdentifier: "com.apple.springboard").buttons["Open"]
        if systemOpen.waitForExistence(timeout: 3) {
            systemOpen.tap()
        }
        let replaceButton = app.alerts.buttons["Replace"]
        XCTAssertTrue(replaceButton.waitForExistence(timeout: 10))
        replaceButton.tap()

        let banner = app.descendants(matching: .any)["pairing.shellBanner"]
        XCTAssertTrue(banner.waitForExistence(timeout: 10))
        XCTAssertTrue(banner.label.contains("does not support device pairing"))

        // The dismiss control is a full 44 by 44 point tap target.
        let dismiss = app.buttons["pairing.dismissBannerButton"]
        XCTAssertTrue(dismiss.exists)
        XCTAssertGreaterThanOrEqual(dismiss.frame.width, 44)
        XCTAssertGreaterThanOrEqual(dismiss.frame.height, 44)
        dismiss.tap()
        XCTAssertFalse(banner.waitForExistence(timeout: 2))
    }

    func testAPendingReplacementKeepsTheShellReachableAndCanBeAbandoned() {
        let app = XCUIApplication()
        app.launchArguments = ["--uitesting-fixture"]
        app.launchEnvironment["SUBSPACE_PAIRING_FIXTURE"] = "paired-pending"
        app.launch()
        XCTAssertTrue(app.staticTexts["Signed in as Corin Tarrowmere"].firstMatch.waitForExistence(timeout: 10))

        let expiry = Int(Date().timeIntervalSince1970) + 300
        let invite = "spair1.ZYXWVUTSRQPONMLKJIHGFEDCBAzyxwvutsrqponmlkjihgfedcba9876543210-_"
        let link = "subspace://pair#v=1&api=https%3A%2F%2Freplacement.example.test&invite=\(invite)&exp=\(expiry)"
        XCUIDevice.shared.system.open(URL(string: link)!)
        let systemOpen = XCUIApplication(bundleIdentifier: "com.apple.springboard").buttons["Open"]
        if systemOpen.waitForExistence(timeout: 3) {
            systemOpen.tap()
        }
        let replaceButton = app.alerts.buttons["Replace"]
        XCTAssertTrue(replaceButton.waitForExistence(timeout: 10))
        replaceButton.tap()

        // The replacement ends unresolved; the app can go back to the paired shell.
        let abandon = app.buttons["pairing.abandonButton"]
        XCTAssertTrue(abandon.waitForExistence(timeout: 15))
        app.buttons["pairing.returnToAppButton"].tap()
        let view = app.buttons["pairing.viewPendingButton"].firstMatch
        XCTAssertTrue(view.waitForExistence(timeout: 5))
        // The View control names what it opens and is a full 44 by 44 point tap target.
        XCTAssertEqual(view.label, "View pending pairing")
        XCTAssertGreaterThanOrEqual(view.frame.width, 44)
        XCTAssertGreaterThanOrEqual(view.frame.height, 44)
        openSettings(in: app)
        XCTAssertTrue(app.buttons["settings.unpairButton"].waitForExistence(timeout: 5))

        // Back to the pending pairing, then abandon it once an administrator has confirmed.
        app.buttons["pairing.viewPendingButton"].firstMatch.tap()
        XCTAssertTrue(abandon.waitForExistence(timeout: 5))
        abandon.tap()
        let confirm = app.buttons["pairing.confirmAbandonButton"].firstMatch
        XCTAssertTrue(confirm.waitForExistence(timeout: 5))
        confirm.tap()
        // Abandoning returns to the paired shell on Settings, still paired with the original
        // deployment, with no pending banner.
        XCTAssertTrue(app.buttons["settings.unpairButton"].waitForExistence(timeout: 10))
        let deployment = app.staticTexts["settings.deploymentAPI"]
        XCTAssertTrue(deployment.exists)
        XCTAssertTrue(deployment.label.contains("https://api.example.test"))
        XCTAssertFalse(abandon.exists)
        XCTAssertFalse(app.buttons["pairing.viewPendingButton"].exists)
    }

    private func openSettings(in app: XCUIApplication) {
        let settingsTab = app.tabBars.buttons["Settings"]
        if settingsTab.waitForExistence(timeout: 5) {
            settingsTab.tap()
        } else {
            let settingsRow = app.staticTexts["Settings"].firstMatch
            XCTAssertTrue(settingsRow.waitForExistence(timeout: 5))
            settingsRow.tap()
        }
    }
}
