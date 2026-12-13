import XCTest
@testable import Subspace

@MainActor
private final class RecordingIssueOpener: IssueURLOpening {
    var opened: [URL] = []
    func open(_ url: URL) { opened.append(url) }
}

@MainActor
final class IssuesTests: XCTestCase {
    func testCompactPathClearsOnSelectionLossAndClearsSelectionOnPop() {
        XCTAssertEqual(
            IssuesWorkspaceView.compactPathAfterSelectionChange(nil, currentPath: ["issue-sub-101"]),
            []
        )
        XCTAssertEqual(
            IssuesWorkspaceView.compactPathAfterSelectionChange("issue-sub-101", currentPath: ["issue-sub-101"]),
            ["issue-sub-101"]
        )
        XCTAssertNil(
            IssuesWorkspaceView.selectionAfterCompactPathChange([], currentSelection: "issue-sub-101")
        )
        XCTAssertEqual(
            IssuesWorkspaceView.selectionAfterCompactPathChange(["issue-sub-101"], currentSelection: "issue-sub-101"),
            "issue-sub-101"
        )
    }

    func testMarkdownLinksOnlyOpenWebURLsThroughInjectedService() throws {
        let opener = RecordingIssueOpener()
        let web = try XCTUnwrap(URL(string: "https://example.com/issues"))
        let http = try XCTUnwrap(URL(string: "http://example.com/"))
        let file = try XCTUnwrap(URL(string: "file:///private/data"))
        let custom = try XCTUnwrap(URL(string: "subspace://pair"))
        XCTAssertTrue(IssueLinkPolicy.open(web, using: opener))
        XCTAssertTrue(IssueLinkPolicy.open(http, using: opener))
        XCTAssertFalse(IssueLinkPolicy.open(file, using: opener))
        XCTAssertFalse(IssueLinkPolicy.open(custom, using: opener))
        XCTAssertFalse(IssueLinkPolicy.open(web, using: nil))
        XCTAssertEqual(opener.opened, [web, http])
    }

    func testMarkdownPreservesBlockquotesAndRawHTML() {
        let blocks = IssueMarkdownRenderer.parseBlocks(
            "# Heading\n\n> Quoted <raw> note -> preserved\n\nParagraph with <raw> HTML and `<code>`.\n\n```swift\nlet a = 1 < 2\n```"
        )
        XCTAssertEqual(blocks.count, 4)
        XCTAssertEqual(blocks[0].plainText, "Heading")
        if case .blockquote = blocks[1] {
            XCTAssertEqual(blocks[1].plainText, "Quoted <raw> note -> preserved")
        } else {
            XCTFail("Expected second block to be a blockquote, got \(blocks[1])")
        }
        XCTAssertTrue(blocks[2].plainText.contains("<raw>"))
        XCTAssertEqual(blocks[3].plainText, "let a = 1 < 2")
    }

    func testSampleDataUsesExampleDotComIdentitiesOnly() async throws {
        let service = FakeIssuesService.sample()
        let response = try await service.catalogue()
        XCTAssertTrue(response.currentUser.displayName.hasSuffix("@example.com"))
        for person in response.assignees {
            XCTAssertTrue(
                person.displayName.hasSuffix("@example.com"),
                "Expected example.com identity, got \(person.displayName)"
            )
            if let actedFor = person.actedForDisplayName {
                XCTAssertTrue(actedFor.hasSuffix("@example.com"))
            }
        }
    }

}
