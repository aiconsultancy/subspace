import XCTest

/// Active baseline acceptance tests that run on the current app shell without overlapping
/// feature lanes' own smoke tests.
@MainActor
final class ShellAcceptanceTests: XCTestCase {
    private func launchAcceptanceApp(extraArguments: [String] = []) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-subspace-acceptance"] + extraArguments
        app.launch()
        return app
    }

    func testShellNavigationCoversAllSectionsAndPreservesState() {
        let app = launchAcceptanceApp()

        // Default selection is Channels (REQ-10 shell baseline).
        XCTAssertTrue(app.staticTexts["Channels"].firstMatch.waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["Not paired yet"].firstMatch.waitForExistence(timeout: 5))

        // Navigate through Issues, Settings, and back to Channels across compact or regular layouts.
        selectSection("Issues", in: app)
        XCTAssertTrue(app.staticTexts["Issues"].firstMatch.waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["Not paired yet"].firstMatch.waitForExistence(timeout: 5))

        selectSection("Settings", in: app)
        XCTAssertTrue(app.staticTexts["Settings"].firstMatch.waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["Not paired yet"].firstMatch.waitForExistence(timeout: 5))

        selectSection("Channels", in: app)
        XCTAssertTrue(app.staticTexts["Channels"].firstMatch.waitForExistence(timeout: 5))
    }

    func testUnpairedShellDoesNotExposeSecretMarkers() {
        let app = launchAcceptanceApp()
        XCTAssertTrue(app.staticTexts["Channels"].firstMatch.waitForExistence(timeout: 5))

        let allStaticTexts = app.staticTexts.allElementsBoundByIndex.map { $0.label }
        for label in allStaticTexts {
            XCTAssertFalse(label.contains("spair1."), "Unexpected invite prefix in UI text")
            XCTAssertFalse(label.contains("eyJ"), "Unexpected JWT marker in UI text")
        }
    }

    private func selectSection(_ title: String, in app: XCUIApplication) {
        let tabButton = app.tabBars.buttons[title]
        if tabButton.exists {
            tabButton.tap()
            return
        }
        let sidebarRow = app.staticTexts[title].firstMatch
        XCTAssertTrue(sidebarRow.waitForExistence(timeout: 5), "Expected \(title) navigation item")
        sidebarRow.tap()
    }
}
