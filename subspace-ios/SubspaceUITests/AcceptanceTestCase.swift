import XCTest

/// Base class for acceptance scenarios. Every scenario launches the app in fixture mode, the
/// DEBUG seam that feature lanes wire their in-memory fakes into (see `FixtureEnvironment`).
@MainActor
class AcceptanceTestCase: XCTestCase {
    override func setUpWithError() throws {
        try super.setUpWithError()
        continueAfterFailure = false
    }

    @discardableResult
    func launchFixtureApp() -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["--uitesting-fixture"]
        app.launch()
        XCTAssertTrue(
            app.descendants(matching: .any)["subspace.fixture-mode"].waitForExistence(timeout: 5),
            "App did not start in fixture mode"
        )
        return app
    }
}
