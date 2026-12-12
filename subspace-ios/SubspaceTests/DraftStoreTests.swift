import XCTest
@testable import Subspace

@MainActor
final class DraftStoreTests: XCTestCase {
    private func detail(version: Int64 = 1, title: String = "Base", description: String? = "Body") async throws -> IssueDetail {
        var detail = try await FakeIssuesService.sample().readIssue(id: "issue-sub-101")
        detail.fields.version = version
        detail.fields.title = title
        detail.description = description
        return detail
    }

    func testASubmissionSendsOnlyTheChangedFields() async throws {
        var edit = DraftStore.Edit(base: try await detail(version: 4))
        XCTAssertEqual(edit.submission, .unchanged)

        edit.title = "  New title "
        edit.description = "   "
        guard case .request(let request) = edit.submission else { return XCTFail("\(edit.submission)") }
        XCTAssertEqual(request.expectedVersion, 4)
        XCTAssertEqual(request.title, "New title")
        XCTAssertEqual(request.descriptionChange, .clear)
        XCTAssertNil(request.stateId)
        XCTAssertEqual(request.assigneeChange, .unchanged)

        edit.title = ""
        XCTAssertEqual(edit.submission, .invalid("Enter a title of 1 to 200 characters on a single line."))
    }

    func testAConfirmedSaveKeepsOnlyWhatWasTypedSince() async throws {
        let drafts = DraftStore()
        let base = try await detail()
        drafts.beginEditing(base)
        drafts.edits[base.id]?.title = "Sent"
        let submitted = try XCTUnwrap(drafts.edits[base.id])
        drafts.edits[base.id]?.description = "Typed while saving"

        drafts.confirm(base.id, submitted: submitted, saved: try await detail(version: 2, title: "Sent"))

        XCTAssertEqual(drafts.edits[base.id]?.title, "Sent")
        XCTAssertEqual(drafts.edits[base.id]?.description, "Typed while saving")
        XCTAssertEqual(drafts.edits[base.id]?.base.fields.version, 2)

        let rest = try XCTUnwrap(drafts.edits[base.id])
        drafts.confirm(base.id, submitted: rest, saved: try await detail(version: 3, title: "Sent", description: "Typed while saving"))
        XCTAssertNil(drafts.edits[base.id], "nothing unsent is left")
    }

    func testFollowingANewerVersionKeepsMyChangesAndFlagsClashes() async throws {
        let drafts = DraftStore()
        let base = try await detail()
        drafts.beginEditing(base)
        drafts.edits[base.id]?.title = "Mine"

        drafts.follow([base.id: try await detail(version: 2, title: "Base", description: "Their body")])
        XCTAssertEqual(drafts.edits[base.id]?.title, "Mine")
        XCTAssertEqual(drafts.edits[base.id]?.description, "Their body", "an untouched field takes the server's value")
        XCTAssertNil(drafts.edits[base.id]?.conflict)

        drafts.follow([base.id: try await detail(version: 3, title: "Theirs", description: "Their body")])
        XCTAssertEqual(drafts.edits[base.id]?.title, "Mine")
        XCTAssertEqual(drafts.edits[base.id]?.conflict, .init(title: "Theirs"))
        guard case .invalid = drafts.edits[base.id]?.submission else { return XCTFail("a conflict blocks saving") }

        drafts.keepMine(base.id)
        guard case .request(let request) = drafts.edits[base.id]?.submission else { return XCTFail() }
        XCTAssertEqual(request.expectedVersion, 3)
        XCTAssertEqual(request.title, "Mine")
    }

    func testARefusalAndTheSessionEndClearTheText() async throws {
        let drafts = DraftStore()
        let base = try await detail()
        drafts.beginEditing(base)
        drafts.comments[base.id] = "Unsent comment"
        drafts.comments["other"] = "Kept"
        drafts.newIssue.title = "New"

        drafts.discard(base.id)
        XCTAssertNil(drafts.edits[base.id])
        XCTAssertNil(drafts.comments[base.id])
        XCTAssertEqual(drafts.comments["other"], "Kept")

        drafts.removeAll()
        XCTAssertTrue(drafts.comments.isEmpty)
        XCTAssertEqual(drafts.newIssue, .init())
    }
}
