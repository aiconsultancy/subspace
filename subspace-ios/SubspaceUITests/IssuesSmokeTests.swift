import XCTest

final class IssuesSmokeTests: XCTestCase {
    func testNormalLaunchDoesNotExposeFakeIssuesData() {
        let app = XCUIApplication()
        app.launch()

        let issuesTabButton = app.tabBars.buttons["Issues"]
        if issuesTabButton.waitForExistence(timeout: 5) {
            issuesTabButton.tap()
        } else {
            let sidebarIssues = app.buttons["Issues"].firstMatch
            XCTAssertTrue(sidebarIssues.waitForExistence(timeout: 5))
            sidebarIssues.tap()
        }

        XCTAssertTrue(app.staticTexts["Not paired yet"].firstMatch.waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["issues.row.DEMO-12"].exists)
    }

    func testDebugLaunchOpensIssuesListDetailAndPostsComment() {
        let app = XCUIApplication()
        app.launchArguments = ["--uitesting-fixture", "--fixture-issues"]
        app.launch()

        let issueRow = app.buttons["issues.row.DEMO-12"].firstMatch
        XCTAssertTrue(issueRow.waitForExistence(timeout: 5))
        issueRow.tap()

        let detailTitle = app.staticTexts["issueDetail.title"].firstMatch
        XCTAssertTrue(detailTitle.waitForExistence(timeout: 5))
        XCTAssertEqual(detailTitle.label, "Verify embedded network route recovery")

        let commentField = app.textFields["issueDetail.commentField"].firstMatch
        let fallbackCommentField = app.textViews["issueDetail.commentField"].firstMatch
        if commentField.waitForExistence(timeout: 3) {
            commentField.tap()
            commentField.typeText("Checked on simulator")
        } else {
            XCTAssertTrue(fallbackCommentField.waitForExistence(timeout: 3))
            fallbackCommentField.tap()
            fallbackCommentField.typeText("Checked on simulator")
        }

        let sendButton = app.buttons["issueDetail.sendCommentButton"].firstMatch
        XCTAssertTrue(sendButton.isEnabled)
        sendButton.tap()

        XCTAssertTrue(app.staticTexts["Checked on simulator"].firstMatch.waitForExistence(timeout: 5))
    }

    func testDismissingConflictNoticeStillAllowsResolutionAndSave() {
        let app = XCUIApplication()
        app.launchArguments = ["--uitesting-fixture", "--fixture-issues", "--fixture-issues-conflict"]
        app.launch()

        let issueRow = app.buttons["issues.row.DEMO-12"].firstMatch
        XCTAssertTrue(issueRow.waitForExistence(timeout: 5))
        issueRow.tap()

        let editButton = app.buttons["issueDetail.editButton"].firstMatch
        XCTAssertTrue(editButton.waitForExistence(timeout: 5))
        editButton.tap()

        let titleField = app.textFields["issueDetail.titleField"].firstMatch
        XCTAssertTrue(titleField.waitForExistence(timeout: 5))
        titleField.tap()
        titleField.typeText(" local")

        let saveButton = app.buttons["issueDetail.saveButton"].firstMatch
        saveButton.tap()

        let keepButton = app.buttons["Keep my changes"].firstMatch
        XCTAssertTrue(keepButton.waitForExistence(timeout: 10))

        let dismissButton = app.buttons["Dismiss notice"].firstMatch
        XCTAssertTrue(dismissButton.waitForExistence(timeout: 5))
        dismissButton.tap()

        XCTAssertTrue(keepButton.waitForExistence(timeout: 5))
        saveButton.tap()
        XCTAssertTrue(app.descendants(matching: .any)["issueDetail.writeErrorBanner"].firstMatch.waitForExistence(timeout: 5))

        keepButton.tap()
        XCTAssertFalse(keepButton.exists)
        XCTAssertFalse(app.descendants(matching: .any)["issueDetail.writeErrorBanner"].exists)
        XCTAssertTrue(saveButton.isEnabled)
    }
}
