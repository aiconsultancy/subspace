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
        XCTAssertFalse(app.buttons["issues.row.SUB-101"].exists)
    }

    func testDebugLaunchOpensIssuesListDetailAndPostsComment() {
        let app = XCUIApplication()
        app.launchArguments = ["--uitesting-fixture", "--fixture-issues"]
        app.launch()

        let issueRow = app.buttons["issues.row.SUB-101"].firstMatch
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
}
