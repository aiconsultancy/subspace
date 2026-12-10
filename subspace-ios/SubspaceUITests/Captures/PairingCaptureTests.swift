import XCTest

final class PairingCaptureTests: CaptureTestCase {
    func test_capture_pairing_unpaired() {
        let app = launch()
        XCTAssertTrue(app.buttons["pairing.pasteLinkButton"].waitForExistence(timeout: 5))
        shot("pairing-unpaired", app: app)
    }

    func test_capture_pairing_external_link() {
        let app = launch()
        XCTAssertTrue(app.buttons["pairing.pasteLinkButton"].waitForExistence(timeout: 5))
        let expiry = Int(Date().timeIntervalSince1970) + 300
        let invite = "spair1.0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ-_"
        let link = "subspace://pair#v=1&api=https%3A%2F%2Fapi.example.test&invite=\(invite)&exp=\(expiry)"
        XCUIDevice.shared.system.open(URL(string: link)!)
        let systemOpen = XCUIApplication(bundleIdentifier: "com.apple.springboard").buttons["Open"]
        if systemOpen.waitForExistence(timeout: 3) {
            systemOpen.tap()
        }
        XCTAssertTrue(app.buttons["pairing.approveLinkButton"].waitForExistence(timeout: 10))
        shot("pairing-external-link", app: app)
    }

    func test_capture_pairing_countdown() {
        let app = launch(scenario: "slow-profile")
        pasteFixtureLink(app)
        XCTAssertTrue(app.staticTexts["pairing.expiryText"].waitForExistence(timeout: 10))
        shot("pairing-countdown", app: app)
    }

    func test_capture_pairing_recovery() {
        let app = launch(scenario: "recovery")
        XCTAssertTrue(app.buttons["pairing.checkAgainButton"].waitForExistence(timeout: 10))
        shot("pairing-recovery", app: app)
    }

    func test_capture_pairing_certificate() {
        let app = launch(scenario: "certificate")
        pasteFixtureLink(app)
        XCTAssertTrue(app.descendants(matching: .any)["pairing.noticeBanner"].waitForExistence(timeout: 10))
        shot("pairing-certificate", app: app)
    }

    func test_capture_settings_paired() {
        let app = launch(scenario: "paired")
        let settingsTab = app.tabBars.buttons["Settings"]
        if settingsTab.waitForExistence(timeout: 5) {
            settingsTab.tap()
        } else {
            // On iPad the sidebar starts collapsed in portrait; navigate before `shot` turns it.
            let showSidebar = app.buttons["Show Sidebar"]
            if showSidebar.waitForExistence(timeout: 5) {
                showSidebar.tap()
            }
            let settingsRow = app.collectionViews["Sidebar"].cells.containing(.staticText, identifier: "Settings").firstMatch
            XCTAssertTrue(settingsRow.waitForExistence(timeout: 5))
            settingsRow.tap()
        }
        XCTAssertTrue(app.buttons["settings.unpairButton"].waitForExistence(timeout: 5))
        shot("settings-paired", app: app)
    }

    func test_capture_pairing_storage_error() {
        let app = launch(scenario: "storage-error")
        XCTAssertTrue(app.buttons["pairing.retryStorageButton"].waitForExistence(timeout: 10))
        shot("pairing-storage-error", app: app)
    }

    func test_capture_shell_replacement_banner() {
        let app = launch(scenario: "paired-refusing")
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
        XCTAssertTrue(app.descendants(matching: .any)["pairing.shellBanner"].waitForExistence(timeout: 10))
        shot("shell-replacement-banner", app: app)
    }

    func test_capture_shell_pending_replacement() {
        let app = launch(scenario: "paired-pending")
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
        XCTAssertTrue(app.buttons["pairing.abandonButton"].waitForExistence(timeout: 15))
        app.buttons["pairing.returnToAppButton"].tap()
        XCTAssertTrue(app.buttons["pairing.viewPendingButton"].waitForExistence(timeout: 10))
        shot("shell-pending-replacement", app: app)
    }

    private func launch(scenario: String? = nil) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["--uitesting-fixture"]
        if let scenario {
            app.launchEnvironment["SUBSPACE_PAIRING_FIXTURE"] = scenario
        }
        app.launch()
        return app
    }

    private func pasteFixtureLink(_ app: XCUIApplication) {
        let pasteButton = app.buttons["pairing.pasteLinkButton"]
        XCTAssertTrue(pasteButton.waitForExistence(timeout: 5))
        pasteButton.tap()
        let fromClipboard = app.buttons["pairing.pasteFromClipboardButton"]
        XCTAssertTrue(fromClipboard.waitForExistence(timeout: 5))
        fromClipboard.tap()
    }
}
