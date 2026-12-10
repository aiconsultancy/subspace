import XCTest

final class IssuesCaptureTests: CaptureTestCase {
    private func launch(_ extra: String? = nil) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["--uitesting-fixture", "--fixture-issues"]
        if let extra { app.launchArguments.append(extra) }
        if ProcessInfo.processInfo.environment["SUBSPACE_CAPTURE_DEVICE"] == "ipad" {
            XCUIDevice.shared.orientation = .landscapeLeft
        }
        app.launch()
        return app
    }

    private func openIssue(_ app: XCUIApplication) {
        let row = app.buttons["issues.row.SUB-101"].firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        row.tap()
        XCTAssertTrue(app.staticTexts["issueDetail.title"].firstMatch.waitForExistence(timeout: 10))
    }

    func test_capture_issues_list() {
        let app = launch()
        XCTAssertTrue(app.buttons["issues.row.SUB-101"].firstMatch.waitForExistence(timeout: 10))
        shot("issues-list", app: app)
    }

    func test_capture_issue_detail() {
        let app = launch()
        openIssue(app)
        shot("issue-detail", app: app)
    }

    func test_capture_issue_editor() {
        let app = launch()
        openIssue(app)
        let edit = app.buttons["issueDetail.editButton"].firstMatch
        XCTAssertTrue(edit.waitForExistence(timeout: 5))
        edit.tap()
        XCTAssertTrue(app.textFields["issueDetail.titleField"].firstMatch.waitForExistence(timeout: 5))
        shot("issue-editor", app: app)
    }

    func test_capture_issue_conflict() {
        let app = launch("--fixture-issues-conflict")
        openIssue(app)
        app.buttons["issueDetail.editButton"].firstMatch.tap()
        let title = app.textFields["issueDetail.titleField"].firstMatch
        XCTAssertTrue(title.waitForExistence(timeout: 5))
        title.tap()
        title.typeText(" local")
        app.buttons["issueDetail.saveButton"].firstMatch.tap()
        let keep = app.buttons["Keep my changes"].firstMatch
        XCTAssertTrue(keep.waitForExistence(timeout: 10))
        app.swipeDown()
        app.swipeDown()
        XCTAssertTrue(keep.isHittable)
        shot("issue-conflict", app: app)
    }

    func test_capture_issues_offline() {
        let app = launch("--fixture-issues-offline")
        XCTAssertTrue(app.staticTexts["Offline"].firstMatch.waitForExistence(timeout: 10))
        shot("issues-offline", app: app)
    }
}
