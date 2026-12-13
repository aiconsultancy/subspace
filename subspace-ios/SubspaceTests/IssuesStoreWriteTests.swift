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
            drafts.comments["issue-flt-204"] = "Another issue's comment"
            let save = Task { await store.save(id) }
            try await waitFor("write")
            service.release(kind: "write", .fail(refusal))
            await finish(save)

            XCTAssertNil(drafts.edits[id])
            XCTAssertNil(drafts.comments[id])
            XCTAssertEqual(drafts.comments["issue-flt-204"], "Another issue's comment")
            XCTAssertNil(store.edit(for: id), "a hidden issue offers no edit to render")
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

        await finish(Task { await store.save(id) }, timeout: .seconds(1))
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
        XCTAssertEqual(service.updates, [
            IssueUpdateRequest(issueId: id, expectedVersion: before.fields.version, stateId: state.id),
            IssueUpdateRequest(issueId: id, expectedVersion: before.fields.version + 1, assigneeChange: .unassign),
        ])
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

    func testACreatedIssueIsRecordedAndCachedAndItsDraftClears() async throws {
        drafts.newIssue = .init(title: "Created here", description: "")
        await passThrough { await store.create(in: "project-flt") }

        let created = try XCTUnwrap(store.snapshot.created)
        XCTAssertEqual(created.projectId, "project-flt")
        XCTAssertEqual(store.snapshot.details[created.id]?.fields.title, "Created here")
        XCTAssertEqual(store.snapshot.openIssue?.id, id, "the workspace, not the store, selects it")
        XCTAssertEqual(drafts.newIssue, .init())
    }

    func testAWriteConfirmedAfterAnAccessChangeClearsItsDraftButNotTheCache() async throws {
        drafts.edits[id]?.title = "Saved before access changed"
        let save = Task { await store.save(id) }
        try await waitFor("write")
        service.changeAccess(hiding: ["project-sub"])
        let change = Task { await store.accessChanged() }
        try await waitFor("list")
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

    func testAWriteInFlightAcrossAnAccessChangeBlocksAResendUntilItSettles() async throws {
        drafts.edits[id]?.title = "Sent once"
        let save = Task { await store.save(id) }
        try await waitFor("write")
        let change = Task { await store.accessChanged() }
        await serve(except: "write")

        XCTAssertTrue(store.snapshot.saving.contains(id), "the server may still apply it")
        await finish(Task { await store.save(id) }, timeout: .seconds(1))
        XCTAssertEqual(service.updates.count, 1, "no duplicate is sent")
        service.release(kind: "write")
        await finish(save)
        await finish(change)
        XCTAssertFalse(store.snapshot.saving.contains(id))
    }

    func testAnAccessChangeDoesNotStopAWriteThatWasAboutToBeSent() async throws {
        drafts.edits[id]?.title = "Sent after the change"
        let save = Task { await store.save(id) }
        let change = Task { await store.accessChanged() }
        try await waitFor("write")
        service.release(kind: "write")
        await finish(save)
        await serve()
        await finish(change)

        XCTAssertEqual(service.updates.count, 1)
        XCTAssertFalse(store.snapshot.saving.contains(id))
        XCTAssertNil(drafts.edits[id])
    }

    func testAWriteConfirmedForAnOlderScopeIsRereadInTheNewOne() async throws {
        drafts.edits[id]?.title = "Confirmed late"
        let save = Task { await store.save(id) }
        try await waitFor("write")
        await passThrough { await store.accessChanged() }
        XCTAssertNotEqual(store.snapshot.openDetail?.fields.title, "Confirmed late")

        let reads = service.requestCount
        service.release(kind: "write")
        await finish(save)
        try await waitFor("read")
        XCTAssertGreaterThan(service.requestCount, reads)
        service.release(kind: "read")
        await eventually { self.store.snapshot.openDetail?.fields.title == "Confirmed late" }
        XCTAssertEqual(store.snapshot.openDetail?.fields.title, "Confirmed late")
    }

    func testARefusalKeepsTextTypedAfterTheWriteWasSent() async throws {
        drafts.edits[id]?.title = "Sent"
        let save = Task { await store.save(id) }
        try await waitFor("write")
        drafts.edits[id]?.description = "Typed after sending"
        service.release(kind: "write", .fail(.failure(.forbidden)))
        await finish(save)

        XCTAssertEqual(drafts.edits[id]?.description, "Typed after sending")
    }

    func testSavingAgainDuringASaveKeepsARevertedEdit() async throws {
        let original = try XCTUnwrap(store.snapshot.openDetail?.fields.title)
        drafts.edits[id]?.title = "Sent"
        let save = Task { await store.save(id) }
        try await waitFor("write")
        drafts.edits[id]?.title = original
        await finish(Task { await store.save(id) }, timeout: .seconds(1))

        XCTAssertNotNil(drafts.edits[id], "the second save waits for the first instead of cancelling the edit")
        service.release(kind: "write")
        await finish(save)
    }

    func testAWriteNeverRecachesAnIssueTheCatalogueNoLongerShows() async throws {
        drafts.edits[id]?.title = "Saved"
        let save = Task { await store.save(id) }
        try await waitFor("write")
        service.changeAccess(hiding: ["project-sub"])
        await passThrough { await store.reload() }
        XCTAssertNil(store.snapshot.details[id])

        service.release(kind: "write")
        await finish(save)
        XCTAssertNil(store.snapshot.details[id])
        XCTAssertFalse(store.snapshot.rows.contains { $0.id == id })
    }

    func testACommentClearsTheNoticeWhenItStarts() async throws {
        drafts.edits[id]?.title = ""
        await finish(Task { await store.save(id) }, timeout: .seconds(1))
        XCTAssertNotNil(store.snapshot.openIssue?.notice)

        drafts.comments[id] = "A comment"
        let comment = Task { await store.comment(on: id) }
        try await waitFor("comment")
        XCTAssertNil(store.snapshot.openIssue?.notice)
        service.release(kind: "comment")
        await finish(comment)
    }

    func testAnIssueTheDeviceCanNoLongerReadOffersNoEditToRender() async throws {
        drafts.edits[id]?.title = "Unsent"
        XCTAssertEqual(store.edit(for: id)?.title, "Unsent", "a readable issue offers its edit")
        let reread = Task { await store.open(id) }
        try await waitFor("read")
        service.release(kind: "read", .fail(.failure(.forbidden)))
        await finish(reread)

        XCTAssertNotNil(drafts.edits[id], "a refused read is not a refused write")
        XCTAssertNil(store.edit(for: id))
    }

    /// With an adapter that abandons a cancelled request, cancelling a write on an access change
    /// would leave its outcome unknown and let the member send it again.
    func testAnAccessChangeLetsAWriteInFlightFinish() async throws {
        service.setObservesCancellation(true)
        drafts.edits[id]?.title = "Sent once"
        let save = Task { await store.save(id) }
        try await waitFor("write")
        let change = Task { await store.accessChanged() }
        try await waitFor("list")

        XCTAssertTrue(service.pending.contains { $0.kind == "write" }, "the write is still waiting for its answer")
        service.release(kind: "write")
        await finish(save)
        await serve()
        await finish(change)
        XCTAssertNil(drafts.edits[id], "its confirmation settled the draft")
        XCTAssertEqual(service.updates.count, 1)
    }

    func testAReadForAnIssueTheCatalogueNoLongerShowsDoesNotSpin() async throws {
        let reread = Task { await store.open("issue-sub-102") }
        try await waitFor("read")
        service.changeAccess(hiding: ["project-sub"])
        await passThrough { await store.reload() }
        service.release(kind: "read")
        await finish(reread)

        XCTAssertEqual(store.snapshot.openIssue?.status, .unavailable(.forbidden))
        XCTAssertTrue(service.pending.isEmpty)
    }

    func testACreateTheListCannotShowStillReportsWhatWasCreated() async throws {
        drafts.newIssue = .init(title: "Created out of sight", description: "")
        let create = Task { await store.create(in: "project-sub") }
        try await waitFor("create")
        service.changeAccess(hiding: ["project-sub"])
        let change = Task { await store.accessChanged() }
        try await waitFor("list")
        service.release(kind: "create")
        await finish(create)
        await serve()
        await finish(change)

        let created = try XCTUnwrap(store.snapshot.created)
        XCTAssertTrue(created.identifier.hasPrefix("DEMO-"))
        XCTAssertNil(store.snapshot.details[created.id])
    }

    func testAWriteConfirmedForAnIssueAlreadyUnavailableIsNotReread() async throws {
        drafts.edits[id]?.title = "Saved"
        let save = Task { await store.save(id) }
        try await waitFor("write")
        service.changeAccess(hiding: ["project-sub"])
        let change = Task { await store.accessChanged() }
        await serve(except: "write")
        await finish(change)
        XCTAssertEqual(store.snapshot.openIssue?.status, .unavailable(.forbidden))

        service.release(kind: "write")
        await finish(save)
        try await Task.sleep(for: .milliseconds(50))
        XCTAssertTrue(service.pending.isEmpty, "nothing shown, so nothing to reread")
        XCTAssertEqual(store.snapshot.openIssue?.status, .unavailable(.forbidden))
    }

    /// A write an access change let run on still belongs to the session: ending it stops the
    /// write even before its task has started.
    func testEndingAfterAnAccessChangeStopsAQueuedWrite() async throws {
        drafts.edits[id]?.title = "Never sent"
        // Main-actor jobs run in order: the save queues its write, the access change swaps the
        // scope, and the end runs before the write's task does.
        let save = Task { await store.save(id) }
        let change = Task { await store.accessChanged() }
        let end = Task { store.end() }
        await finish(end)
        await finish(save)
        await finish(change)
        try await Task.sleep(for: .milliseconds(50))

        XCTAssertTrue(service.updates.isEmpty, "no write reaches the service after the end")
        XCTAssertEqual(store.snapshot.phase, .ended)
    }

    func testEndingAfterAnAccessChangeCancelsAWriteInFlight() async throws {
        for refusal in [false, true] {
            try await setUp()
            service.setObservesCancellation(true)
            drafts.edits[id]?.title = "In flight"
            let save = Task { await store.save(id) }
            try await waitFor("write")
            let change = Task { await store.accessChanged() }
            try await waitFor("list")
            if refusal {
                // A current refusal swaps the scope too.
                service.release(kind: "list", .fail(.failure(.forbidden)))
                await eventually { self.store.snapshot.phase == .refused }
            }

            store.end()
            let abandoned = await eventually { !self.service.pending.contains { $0.kind == "write" } }

            XCTAssertTrue(abandoned, "the write was cancelled (refusal: \(refusal))")
            await finish(save)
            await serve()
            await finish(change)
        }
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

    private func serve(except held: String? = nil) async {
        var quiet = 0
        for _ in 0..<3000 where quiet < 20 {
            let calls = service.pending.filter { $0.kind != held }
            for call in calls { service.release(call.id) }
            quiet = calls.isEmpty ? quiet + 1 : 0
            try? await Task.sleep(for: .milliseconds(1))
        }
    }
}
