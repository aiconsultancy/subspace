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

    func testALateConfirmationNeverMovesTheBaseBack() async throws {
        let drafts = DraftStore()
        drafts.beginEditing(try await detail(version: 1))
        drafts.edits["issue-sub-101"]?.title = "Sent"
        let submitted = try XCTUnwrap(drafts.edits["issue-sub-101"])
        drafts.follow(["issue-sub-101": try await detail(version: 3, title: "Sent", description: "Newer body")])

        drafts.confirm("issue-sub-101", submitted: submitted, saved: try await detail(version: 2, title: "Sent"))

        XCTAssertNil(drafts.edits["issue-sub-101"], "nothing unsent is left against the newer version")
    }

    func testAConfirmedCreateClearsTheSentFieldsAndKeepsTextTypedSince() {
        let drafts = DraftStore()
        drafts.newIssue = .init(title: "Sent", description: "")
        let submitted = drafts.newIssue
        drafts.newIssue.description = "Typed while creating"

        drafts.confirmNewIssue(submitted)

        XCTAssertEqual(drafts.newIssue, .init(title: "", description: "Typed while creating"))
    }

    func testAStateClashClearsOnceTheServerAgreesWithMine() async throws {
        let drafts = DraftStore()
        let base = try await detail(version: 1)
        let states = try await FakeIssuesService.sample().catalogue().projects
            .first { $0.id == base.fields.projectId }!.states.map(\.id).filter { $0 != base.fields.state.id }
        drafts.beginEditing(base)
        drafts.edits[base.id]?.stateId = states[0]

        var theirs = try await detail(version: 2)
        theirs.fields.state = IssueStateSummary(id: states[1], name: "Theirs", kind: .started)
        drafts.follow([base.id: theirs])
        XCTAssertNotNil(drafts.edits[base.id]?.conflict)

        var agreed = try await detail(version: 3)
        agreed.fields.state = IssueStateSummary(id: states[0], name: "Mine", kind: .started)
        drafts.follow([base.id: agreed])
        XCTAssertNil(drafts.edits[base.id]?.conflict, "no clash is left to review")
    }

    func testARefusalClearsOnlyTextUnchangedSinceTheWriteWasSent() async throws {
        let drafts = DraftStore()
        let base = try await detail()
        drafts.beginEditing(base)
        drafts.comments[base.id] = "Comment"
        let sent = drafts.sent(base.id)
        drafts.edits[base.id]?.title = "Typed after sending"

        drafts.discard(base.id, unchangedSince: sent)

        XCTAssertEqual(drafts.edits[base.id]?.title, "Typed after sending")
        XCTAssertNil(drafts.comments[base.id])
    }

    func testTakingTheServersValueEndsTheClash() async throws {
        let drafts = DraftStore()
        let base = try await detail(version: 1)
        drafts.beginEditing(base)
        drafts.edits[base.id]?.title = "Mine"
        drafts.follow([base.id: try await detail(version: 2, title: "Theirs")])
        XCTAssertNotNil(drafts.edits[base.id]?.conflict)

        drafts.edits[base.id]?.title = "Theirs"
        drafts.follow([base.id: try await detail(version: 3, title: "Newest")])

        XCTAssertEqual(drafts.edits[base.id]?.title, "Newest", "an untouched field follows the server")
        XCTAssertNil(drafts.edits[base.id]?.conflict)
    }

    func testAConfirmationAgainstANewerVersionKeepsItsRemainingClashes() async throws {
        let drafts = DraftStore()
        drafts.beginEditing(try await detail(version: 1))
        drafts.edits["issue-sub-101"]?.description = "Sent body"
        let submitted = try XCTUnwrap(drafts.edits["issue-sub-101"])
        drafts.edits["issue-sub-101"]?.title = "Typed while saving"
        drafts.follow(["issue-sub-101": try await detail(version: 3, title: "Collaborator", description: "Sent body")])
        XCTAssertEqual(drafts.edits["issue-sub-101"]?.conflict?.title, "Collaborator")

        drafts.confirm("issue-sub-101", submitted: submitted, saved: try await detail(version: 2, description: "Sent body"))

        XCTAssertEqual(drafts.edits["issue-sub-101"]?.title, "Typed while saving")
        XCTAssertEqual(drafts.edits["issue-sub-101"]?.conflict?.title, "Collaborator", "the clash is still there to review")
    }

    func testARefusalClearsTextTheServerMovedButTheMemberDidNotRetype() async throws {
        let drafts = DraftStore()
        let base = try await detail(version: 1)
        drafts.beginEditing(base)
        drafts.edits[base.id]?.title = "Refused"
        let sent = drafts.sent(base.id)
        drafts.follow([base.id: try await detail(version: 2, description: "Their body")])

        drafts.discard(base.id, unchangedSince: sent)

        XCTAssertNil(drafts.edits[base.id])
    }

    func testARefusalAndTheSessionEndClearTheText() async throws {
        let drafts = DraftStore()
        let base = try await detail()
        drafts.beginEditing(base)
        drafts.comments[base.id] = "Unsent comment"
        drafts.comments["other"] = "Kept"
        drafts.newIssue.title = "New"

        drafts.discard(base.id, unchangedSince: drafts.sent(base.id))
        XCTAssertNil(drafts.edits[base.id])
        XCTAssertNil(drafts.comments[base.id])
        XCTAssertEqual(drafts.comments["other"], "Kept")

        drafts.removeAll()
        XCTAssertTrue(drafts.comments.isEmpty)
        XCTAssertEqual(drafts.newIssue, .init())
    }
}
