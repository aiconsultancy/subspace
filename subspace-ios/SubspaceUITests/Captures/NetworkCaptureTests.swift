import XCTest

@MainActor
final class NetworkCaptureTests: CaptureTestCase {
    func test_capture_automatic_and_existing_network() {
        let app = launchSettings(joined: false)
        XCTAssertTrue(app.buttons["network-mode-automatic"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["network-mode-embedded"].isEnabled)
        reveal(app.staticTexts["effective-network-mode"], in: app)
        shot("network-automatic", app: app)

        let existing = app.buttons["network-mode-existingNetwork"]
        reveal(existing, in: app)
        existing.tap()
        let effective = app.staticTexts["effective-network-mode"]
        reveal(effective, in: app)
        expectation(for: NSPredicate(format: "label == %@", "Effective mode, Existing network"), evaluatedWith: effective)
        waitForExpectations(timeout: 5)
        XCTAssertTrue(app.staticTexts["This setting takes effect once the app connects."].exists)
        shot("network-existing", app: app)
    }

    func test_capture_embedded_and_leave_confirmation() {
        let app = launchSettings(joined: true)
        let embedded = app.buttons["network-mode-embedded"]
        reveal(embedded, in: app)
        XCTAssertTrue(embedded.waitForExistence(timeout: 5))
        expectation(for: NSPredicate(format: "enabled == true"), evaluatedWith: embedded)
        waitForExpectations(timeout: 5)
        embedded.tap()
        let effective = app.staticTexts["effective-network-mode"]
        reveal(effective, in: app)
        expectation(for: NSPredicate(format: "label == %@", "Effective mode, Embedded"), evaluatedWith: effective)
        waitForExpectations(timeout: 5)
        XCTAssertEqual(effective.label, "Effective mode, Embedded")
        shot("network-embedded", app: app)

        let leave = app.buttons["leave-tailnet-button"]
        reveal(leave, in: app)
        XCTAssertTrue(leave.waitForExistence(timeout: 5))
        leave.tap()
        XCTAssertTrue(app.alerts["Leave tailnet?"].waitForExistence(timeout: 5))
        shot("network-leave-confirmation", app: app)
    }

    private func launchSettings(joined: Bool) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["--uitesting-fixture", "--uitesting-settings"]
        // The fixture shows the pairing screen until the device is paired.
        app.launchEnvironment["SUBSPACE_PAIRING_FIXTURE"] = "paired"
        if joined {
            app.launchArguments.append("--uitesting-joined-node")
        }
        app.launch()
        let automatic = app.buttons["network-mode-automatic"]
        reveal(automatic, in: app)
        XCTAssertTrue(automatic.waitForExistence(timeout: 5))
        return app
    }

    /// Scrolls until the element is on screen; the network rows sit below the paired identity.
    private func reveal(_ element: XCUIElement, in app: XCUIApplication) {
        for _ in 0..<4 where !(element.exists && element.isHittable) {
            app.swipeUp()
        }
    }
}
