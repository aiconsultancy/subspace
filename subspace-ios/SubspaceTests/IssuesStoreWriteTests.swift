import XCTest
@testable import Subspace

/// Writes through the store's one gateway. Drafts clear when the server confirms the text,
/// refuses the write or the session ends, and survive a stale-version conflict.
@MainActor
final class IssuesStoreWriteTests: XCTestCase {
    private let id = "issue-sub-101"
    private var service: GatedIssuesService!
    private var drafts: DraftStore!
    private var store: IssuesStore!

    override func setUp() async throws {
        service = GatedIssuesService(pageSize: 1)
        drafts = DraftStore()
        store = IssuesStore(service: service, drafts: drafts, debounce: .zero)
        service.setPassThrough(true)
        await store.select(tab: .all)
        await store.open(id)
        service.setPassThrough(false)
        drafts.beginEditing(try XCTUnwrap(store.snapshot.openDetail))
    }

    func testAConfirmedSaveClearsTheSentTextAndKeepsWhatWasTypedSince() async throws {
        drafts.edits[id]?.title = "Sent title"
        let save = Task { await store.save(id) }
        try await waitFor("write")
        XCTAssertTrue(store.snapshot.saving.contains(id))
        drafts.edits[id]?.description = "Typed while saving"
        service.release(kind: "write")
        await finish(save)

        XCTAssertEqual(store.snapshot.openDetail?.fields.title, "Sent title")
        XCTAssertEqual(store.snapshot.rows.first { $0.id == id }?.title, "Sent title")
        XCTAssertFalse(store.snapshot.saving.contains(id))
        XCTAssertEqual(drafts.edits[id]?.title, "Sent title")
        XCTAssertEqual(drafts.edits[id]?.description, "Typed while saving")
    }

    /// Jack's decision: a refused write clears the drafts, as the app does today.
    func testARefusedSaveClearsTheDraftsAndDropsOnlyThatIssue() async throws {
        for (refusal, lost) in [(IssueServiceError.failure(.forbidden), IssueFailure.forbidden), (.notFound("DEMO-12"), .notFound)] {
            try await setUp()
            drafts.edits[id]?.title = "Refused title"
            drafts.comments[id] = "Unsent comment"
            let save = Task { await store.save(id) }
            try await waitFor("write")
            service.release(kind: "write", .fail(refusal))
            await finish(save)

            XCTAssertNil(drafts.edits[id])
            XCTAssertNil(drafts.comments[id])
            XCTAssertEqual(store.snapshot.openIssue?.status, .unavailable(lost))
            XCTAssertFalse(store.snapshot.saving.contains(id))
            XCTAssertEqual(store.snapshot.phase, .ready, "a refused write is not an account refusal")
        }
    }

    func testARefusedCommentOrCreateClearsItsDraft() async throws {
        drafts.comments[id] = "Unsent comment"
        let comment = Task { await store.comment(on: id) }
        try await waitFor("comment")
        service.release(kind: "comment", .fail(.failure(.notFound)))
        await finish(comment)
        XCTAssertNil(drafts.comments[id])

        drafts.newIssue = .init(title: "Refused issue", description: "")
        let create = Task { await store.create(in: "project-flt") }
        try await waitFor("create")
        service.release(kind: "create", .fail(.failure(.forbidden)))
        await finish(create)

        XCTAssertEqual(drafts.newIssue, .init())
        XCTAssertEqual(store.snapshot.createError, IssueFailure.forbidden.screenMessage)
        XCTAssertFalse(store.snapshot.isCreating)
        XCTAssertEqual(store.snapshot.phase, .ready)
    }

    func testAStaleVersionRereadsKeepsTheDraftsAndFlagsTheConflict() async throws {
        drafts.edits[id]?.title = "Mine"
        service.base.simulateServerEdit(issueId: id, title: "Theirs")
        let save = Task { await store.save(id) }
        try await waitFor("write")
        service.release(kind: "write", .fail(.staleVersion(latest: nil)))
        await finish(save)
        try await waitFor("read")
        service.release(kind: "read")
        await eventually { self.store.snapshot.openDetail?.fields.title == "Theirs" }

        XCTAssertEqual(drafts.edits[id]?.title, "Mine")
        XCTAssertEqual(drafts.edits[id]?.conflict?.title, "Theirs")
        XCTAssertNotNil(store.snapshot.openIssue?.notice)

        await store.save(id)
        XCTAssertTrue(service.pending.isEmpty, "a conflict waits for Keep my changes")
        drafts.keepMine(id)
        let retry = Task { await store.save(id) }
        try await waitFor("write")
        service.release(kind: "write")
        await finish(retry)
        XCTAssertEqual(store.snapshot.openDetail?.fields.title, "Mine")
        XCTAssertNil(drafts.edits[id])
    }

    func testAStaleVersionWithTheLatestTakesItsUntouchedFields() async throws {
        drafts.edits[id]?.description = "My description"
        let latest = service.base.simulateServerEdit(issueId: id, title: "Their title")
        let save = Task { await store.save(id) }
        try await waitFor("write")
        service.release(kind: "write", .fail(.staleVersion(latest: latest)))
        await finish(save)

        XCTAssertEqual(store.snapshot.openDetail, latest)
        XCTAssertEqual(drafts.edits[id]?.title, "Their title")
        XCTAssertEqual(drafts.edits[id]?.description, "My description")
        XCTAssertNil(drafts.edits[id]?.conflict)
        XCTAssertTrue(service.pending.isEmpty, "no reread when the latest came with the conflict")
    }

    func testQuickChangesSendOnlyTheirField() async throws {
        let before = try XCTUnwrap(store.snapshot.openDetail)
        let state = try XCTUnwrap(store.snapshot.catalogue?.projects.first { $0.id == before.fields.projectId }?
            .states.first { $0.id != before.fields.state.id })
        service.setPassThrough(true)
        await store.changeState(id, to: state.id)
        await store.changeAssignee(id, to: nil)
        service.setPassThrough(false)

        let after = try XCTUnwrap(store.snapshot.openDetail)
        XCTAssertEqual(after.fields.state.id, state.id)
        XCTAssertNil(after.fields.assignee)
        XCTAssertEqual(after.fields.title, before.fields.title)
        XCTAssertNotNil(drafts.edits[id], "a quick change leaves the edit in progress alone")
    }

    func testACommentConfirmedKeepsTextTypedWhileSending() async throws {
        drafts.comments[id] = "First"
        let comment = Task { await store.comment(on: id) }
        try await waitFor("comment")
        drafts.comments[id] = "Second"
        service.release(kind: "comment")
        await finish(comment)

        XCTAssertEqual(drafts.comments[id], "Second")
        XCTAssertTrue(store.snapshot.openDetail?.comments.contains { $0.body == "First" } == true)
    }

    func testACreatedIssueOpensAndItsDraftClears() async throws {
        drafts.newIssue = .init(title: "Created here", description: "")
        await passThrough { await store.create(in: "project-flt") }

        XCTAssertEqual(store.snapshot.openDetail?.fields.title, "Created here")
        XCTAssertEqual(drafts.newIssue, .init())
    }

    func testAWriteConfirmedAfterAnAccessChangeClearsItsDraftButNotTheCache() async throws {
        drafts.edits[id]?.title = "Saved before access changed"
        let save = Task { await store.save(id) }
        try await waitFor("write")
        service.changeAccess(hiding: ["project-sub"])
        let change = Task { await store.accessChanged() }
        await eventually { !self.store.snapshot.saving.contains(id) }
        service.release(kind: "write")
        await finish(save)
        await serve()
        await finish(change)

        XCTAssertNil(store.snapshot.openDetail, "the write landed in the old scope only")
        XCTAssertEqual(store.snapshot.openIssue?.status, .unavailable(.forbidden))
        XCTAssertNil(drafts.edits[id], "the server confirmed the text, so it is no longer unsent")
        XCTAssertFalse(store.snapshot.saving.contains(id))
    }

    func testEndingClearsTheDraftsAndALateAnswerChangesNothing() async throws {
        drafts.edits[id]?.title = "In flight"
        let save = Task { await store.save(id) }
        try await waitFor("write")
        store.end()
        let ended = store.snapshot
        service.release(kind: "write")
        await finish(save)

        XCTAssertEqual(store.snapshot, ended)
        XCTAssertTrue(drafts.edits.isEmpty)
    }

    // MARK: Helpers

    private func passThrough(_ work: () async -> Void) async {
        service.setPassThrough(true)
        defer { service.setPassThrough(false) }
        await work()
    }

    private func waitFor(_ kind: String, file: StaticString = #filePath, line: UInt = #line) async throws {
        let arrived = await eventually {
            self.service.release(kind: "catalogue")
            return self.service.pending.contains { $0.kind == kind }
        }
        XCTAssertTrue(arrived, "no \(kind) call arrived", file: file, line: line)
    }

    private func serve() async {
        var quiet = 0
        for _ in 0..<3000 where quiet < 20 {
            let calls = service.pending
            for call in calls { service.release(call.id) }
            quiet = calls.isEmpty ? quiet + 1 : 0
            try? await Task.sleep(for: .milliseconds(1))
        }
    }
}
