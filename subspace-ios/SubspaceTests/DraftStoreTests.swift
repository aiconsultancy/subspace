import XCTest
@testable import Subspace

@MainActor
final class DraftStoreTests: XCTestCase {
    func testConfirmedTextLeavesAndTextTypedSinceStays() {
        let drafts = DraftStore()
        drafts["issue-1"] = .init(title: "Sent", description: "Typed after sending")

        drafts.confirm("issue-1", submitted: .init(title: "Sent", description: "Sent body"))

        XCTAssertEqual(drafts["issue-1"], .init(title: nil, description: "Typed after sending"))
        drafts.confirm("issue-1", submitted: .init(description: "Typed after sending"))
        XCTAssertNil(drafts["issue-1"])
    }

    func testARefusedWriteAndTheSessionEndClearTheText() {
        let drafts = DraftStore()
        drafts["issue-1"] = .init(title: "Refused")
        drafts["issue-2"] = .init(title: "Kept")
        drafts.newIssueTitle = "New"

        drafts.discard("issue-1")
        XCTAssertNil(drafts["issue-1"])
        XCTAssertNotNil(drafts["issue-2"])

        drafts.removeAll()
        XCTAssertTrue(drafts.issues.isEmpty)
        XCTAssertEqual(drafts.newIssueTitle, "")
    }
}
