import XCTest

@MainActor
final class LaunchCaptureTests: CaptureTestCase {
    func test_capture_launch_shell() {
        let app = XCUIApplication()
        app.launchArguments = ["--uitesting-fixture"]
        // The shell appears once the device is paired.
        app.launchEnvironment["SUBSPACE_PAIRING_FIXTURE"] = "paired"
        app.launch()

        XCTAssertTrue(app.staticTexts["Channels"].firstMatch.waitForExistence(timeout: 5))
        shot("launch-shell", app: app)
    }
}
