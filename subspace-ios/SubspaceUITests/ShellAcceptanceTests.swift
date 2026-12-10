import XCTest

/// Active baseline acceptance tests for the app shell. The acceptance tier runs on iPhone, so these
/// assert the compact tab bar; the iPad layout is covered by the A-12 scenario, which needs an
/// iPad destination.
final class ShellAcceptanceTests: AcceptanceTestCase {
    func testShellNavigationSelectsEachSectionInTurn() {
        // The shell is shown once the device is paired.
        let app = launchFixtureApp(pairingFixture: "paired")

        assertPaneSelected("Channels", in: app)

        selectSection("Issues", in: app)
        assertPaneSelected("Issues", in: app)

        selectSection("Settings", in: app)
        assertPaneSelected("Settings", in: app)

        selectSection("Channels", in: app)
        assertPaneSelected("Channels", in: app)
    }

    private func selectSection(_ title: String, in app: XCUIApplication) {
        let tabButton = app.tabBars.buttons[title]
        XCTAssertTrue(tabButton.waitForExistence(timeout: 5), "Expected \(title) tab")
        tabButton.tap()
    }

    private func assertPaneSelected(_ title: String, in app: XCUIApplication) {
        let pane = app.descendants(matching: .any)["subspace.pane.\(title.lowercased())"]
        XCTAssertTrue(pane.waitForExistence(timeout: 5), "Expected the \(title) pane")
        XCTAssertTrue(app.tabBars.buttons[title].isSelected, "Expected the \(title) tab to be selected")
    }
}
