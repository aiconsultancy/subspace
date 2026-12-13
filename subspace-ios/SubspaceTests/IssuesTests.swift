import XCTest
@testable import Subspace

@MainActor
private final class RecordingIssueOpener: IssueURLOpening {
    var opened: [URL] = []
    func open(_ url: URL) { opened.append(url) }
}

private final class DelayedWriteService: IssuesService, @unchecked Sendable {
    let base = FakeIssuesService.sample()
    private let lock = NSLock()
    private var pending: CheckedContinuation<Void, Never>?
    private var excludedProjectID: String?
    private var shouldDelayCreate = false
    private var shouldThrowUnexpectedWrite = false
    var isWaiting: Bool { lock.withLock { pending != nil } }
    func excludeProject(_ id: String) { lock.withLock { excludedProjectID = id } }
    func delayNextCreate() { lock.withLock { shouldDelayCreate = true } }
    func failNextWriteWithUnexpectedError() { lock.withLock { shouldThrowUnexpectedWrite = true } }

    func release() {
        let continuation = lock.withLock {
            let value = pending
            pending = nil
            return value
        }
        continuation?.resume()
    }
    private func wait() async {
        await withCheckedContinuation { continuation in
            lock.withLock { pending = continuation }
        }
    }
    func catalogue() async throws -> IssueCatalogue {
        let catalogue = try await base.catalogue()
        let excluded = lock.withLock { excludedProjectID }
        return IssueCatalogue(
            projects: catalogue.projects.filter { $0.id != excluded },
            assignees: catalogue.assignees, currentUser: catalogue.currentUser
        )
    }
    func listIssues(tab: IssueListTab, filters: IssueFilters) async throws -> IssueListResponse {
        let response = try await base.listIssues(tab: tab, filters: filters)
        let excluded = lock.withLock { excludedProjectID }
        let groups = response.groups.map { group in
            var group = group
            group.rows.removeAll { $0.projectId == excluded }
            return group
        }
        return IssueListResponse(groups: groups, myIssuesCount: response.myIssuesCount,
                                 hiddenSubissuesCount: response.hiddenSubissuesCount)
    }
    func loadMoreIssues(_ request: IssuePageRequest) async throws -> IssuePageResponse {
        try await base.loadMoreIssues(request)
    }
    func readIssue(id: String) async throws -> IssueDetail { try await base.readIssue(id: id) }
    func createIssue(_ request: IssueCreateRequest) async throws -> IssueDetail {
        let shouldWait = lock.withLock {
            let value = shouldDelayCreate
            shouldDelayCreate = false
            return value
        }
        if shouldWait {
            await wait()
        }
        try Task.checkCancellation()
        return try await base.createIssue(request)
    }
    func updateIssue(_ request: IssueUpdateRequest) async throws -> IssueDetail {
        let unexpected = lock.withLock {
            let value = shouldThrowUnexpectedWrite
            shouldThrowUnexpectedWrite = false
            return value
        }
        if unexpected {
            await wait()
            throw NSError(domain: "IssuesTests", code: 99)
        }
        let result = try await base.updateIssue(request)
        await wait()
        return result
    }
    func addComment(_ request: IssueCommentCreateRequest) async throws -> IssueDetail {
        let unexpected = lock.withLock {
            let value = shouldThrowUnexpectedWrite
            shouldThrowUnexpectedWrite = false
            return value
        }
        if unexpected {
            await wait()
            throw NSError(domain: "IssuesTests", code: 99)
        }
        let result = try await base.addComment(request)
        await wait()
        return result
    }
    func updates(projectKeys: [String]) -> AsyncStream<IssueLiveEvent> {
        base.updates(projectKeys: projectKeys)
    }
}

@MainActor
final class IssuesTests: XCTestCase {
    func testTypingDuringEditSavePreservesNewDraft() async throws {
        let service = DelayedWriteService()
        let model = IssueDetailViewModel(issueId: "issue-sub-101", service: service)
        await model.load()
        model.beginEditing()
        model.draftTitle = "Submitted title"
        let task = Task { await model.saveEdits() }
        for _ in 0..<100 where !service.isWaiting { try await Task.sleep(for: .milliseconds(10)) }
        guard service.isWaiting else {
            task.cancel()
            return XCTFail("Timed out waiting for edit write")
        }
        model.draftTitle = "Later title"
        service.release()
        let saved = await task.value
        XCTAssertTrue(saved)
        XCTAssertTrue(model.isEditing)
        XCTAssertEqual(model.draftTitle, "Later title")
    }

    func testTypingDuringCommentSendPreservesNewDraft() async throws {
        let service = DelayedWriteService()
        let model = IssueDetailViewModel(issueId: "issue-sub-101", service: service)
        await model.load()
        model.commentDraft = "First comment"
        let task = Task { await model.submitComment() }
        for _ in 0..<100 where !service.isWaiting { try await Task.sleep(for: .milliseconds(10)) }
        guard service.isWaiting else {
            task.cancel()
            return XCTFail("Timed out waiting for comment write")
        }
        model.commentDraft = "Next comment"
        service.release()
        let sent = await task.value
        XCTAssertTrue(sent)
        XCTAssertEqual(model.commentDraft, "Next comment")
    }

    func testStaleWriteReloadFailureReportsFailureAndKeepsDraft() async {
        let service = FakeIssuesService.sample()
        let model = IssueDetailViewModel(issueId: "issue-sub-101", service: service)
        await model.load()
        model.beginEditing()
        model.draftTitle = "Unsent title"
        service.setNextWriteError(.staleVersion(latest: nil))
        service.setNextReadFailure(.network)
        let saved = await model.saveEdits()
        XCTAssertFalse(saved)
        XCTAssertEqual(model.draftTitle, "Unsent title")
        XCTAssertTrue(model.staleVersionNotice?.contains("Couldn't reload") == true)
    }

    func testTitleOnlyEditDoesNotRevertConcurrentStateOnRetry() async {
        let service = FakeIssuesService.sample()
        let model = IssueDetailViewModel(issueId: "issue-sub-101", service: service)
        await model.load()
        model.beginEditing()
        model.draftTitle = "A local title"
        let remote = service.simulateServerEdit(
            issueId: "issue-sub-101",
            state: IssueStateSummary(id: "sub-done", name: "Done", kind: .completed)
        )!
        model.applyLiveUpdate(remote)
        XCTAssertEqual(model.draftStateId, "sub-done", "Untouched state follows the live server value")
        let first = await model.saveEdits()
        XCTAssertFalse(first, "The first write must use the edit base version")
        let retry = await model.saveEdits()
        XCTAssertTrue(retry)
        let saved = try? await service.readIssue(id: "issue-sub-101")
        XCTAssertEqual(saved?.fields.title, "A local title")
        XCTAssertEqual(saved?.fields.state.id, "sub-done")
    }

    func testConcurrentEditToSameFieldNeedsExplicitResolution() async {
        let service = FakeIssuesService.sample()
        let model = IssueDetailViewModel(issueId: "issue-sub-101", service: service)
        await model.load()
        model.beginEditing()
        model.draftTitle = "My title"
        let remote = service.simulateServerEdit(issueId: "issue-sub-101", title: "Their title")!
        model.applyLiveUpdate(remote)
        let first = await model.saveEdits()
        XCTAssertFalse(first)
        let retry = await model.saveEdits()
        XCTAssertFalse(retry, "A conflicting field needs explicit resolution")
        XCTAssertEqual(model.draftTitle, "My title")
        let saved = try? await service.readIssue(id: "issue-sub-101")
        XCTAssertEqual(saved?.fields.title, "Their title")
        model.keepMyConflictingChanges()
        let resolved = await model.saveEdits()
        XCTAssertTrue(resolved)
        let resolvedIssue = try? await service.readIssue(id: "issue-sub-101")
        XCTAssertEqual(resolvedIssue?.fields.title, "My title")
    }

    func testDismissingConflictNoticeStillAllowsResolutionAndSave() async {
        let service = FakeIssuesService.sample()
        let model = IssueDetailViewModel(issueId: "issue-sub-101", service: service)
        await model.load()
        model.beginEditing()
        model.draftTitle = "My title"
        let remote = service.simulateServerEdit(issueId: "issue-sub-101", title: "Their title")!
        model.applyLiveUpdate(remote)

        let first = await model.saveEdits()
        XCTAssertFalse(first)
        XCTAssertTrue(model.requiresConflictResolution)
        XCTAssertEqual(model.conflictingServerTitle, "Their title")
        XCTAssertNil(model.conflictingServerDescription)
        XCTAssertNotNil(model.staleVersionNotice)

        model.dismissNotices()
        XCTAssertNil(model.staleVersionNotice)
        XCTAssertTrue(model.requiresConflictResolution)

        let blocked = await model.saveEdits()
        XCTAssertFalse(blocked)
        XCTAssertNotNil(model.writeErrorMessage, "Saving before resolving a conflict must surface a visible error")

        model.keepMyConflictingChanges()
        XCTAssertFalse(model.requiresConflictResolution)
        XCTAssertNil(model.writeErrorMessage)

        let resolved = await model.saveEdits()
        XCTAssertTrue(resolved)
        let saved = try? await service.readIssue(id: "issue-sub-101")
        XCTAssertEqual(saved?.fields.title, "My title")
    }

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

    func testDetailViewModelReadsMarkdownDisplaysStagedDraftsAndHandlesComments() async throws {
        let service = FakeIssuesService.sample()
        let listResponse = try await service.catalogue()
        var lastUpdated: IssueDetail?
        let detailVM = IssueDetailViewModel(
            issueId: "issue-sub-101",
            service: service,
            projects: listResponse.projects,
            assignees: listResponse.assignees,
            onIssueUpdated: { updated in
                lastUpdated = updated
            }
        )

        await detailVM.load()
        guard let detail = detailVM.detail else {
            return XCTFail("Expected issue detail to load")
        }
        XCTAssertEqual(detail.fields.identifier, "DEMO-12")
        XCTAssertEqual(detailVM.projectDisplayName, "DEMO · Subspace Mobile")
        XCTAssertEqual(detail.parent?.identifier, "DEMO-10")
        XCTAssertEqual(detail.comments.count, 2)
        XCTAssertTrue(detailVM.canEdit)

        let rendered = detailVM.renderedDescription
        let renderedText = rendered.map { String($0.characters) } ?? ""
        XCTAssertTrue(renderedText.contains("Embedded network routing"))
        XCTAssertTrue(renderedText.contains("3-second"))

        // While editing, displayedState and displayedAssignee reflect staged drafts without mutating detail
        detailVM.beginEditing()
        detailVM.draftStateId = "sub-todo"
        detailVM.draftAssigneeId = "user-sam"
        XCTAssertEqual(detailVM.displayedState?.name, "Todo")
        XCTAssertEqual(detailVM.displayedAssignee?.displayName, "sam@example.com")
        XCTAssertEqual(detailVM.detail?.fields.state.name, "In Progress")
        detailVM.cancelEditing()
        XCTAssertEqual(detailVM.displayedState?.name, "In Progress")

        // Inline state change
        let stateChanged = await detailVM.changeState(to: "sub-done")
        XCTAssertTrue(stateChanged)
        XCTAssertEqual(detailVM.detail?.fields.state.name, "Done")
        XCTAssertEqual(lastUpdated?.fields.state.name, "Done")

        // Add comment
        detailVM.commentDraft = "Confirmed on iPad Split View."
        let commented = await detailVM.submitComment()
        XCTAssertTrue(commented)
        XCTAssertEqual(detailVM.commentDraft, "")
        XCTAssertEqual(detailVM.detail?.comments.count, 3)
        XCTAssertEqual(detailVM.detail?.comments.last?.body, "Confirmed on iPad Split View.")
    }

    func testDetailViewModelPreservesUnsentDraftsOnStaleVersionConflictIncludingNilPayload() async {
        let service = FakeIssuesService.sample()
        let detailVM = IssueDetailViewModel(issueId: "issue-sub-102", service: service)
        await detailVM.load()

        detailVM.beginEditing()
        detailVM.draftTitle = "Unsent local title edit"
        detailVM.draftDescription = "Unsent local markdown body"

        // Simulate Desktop updating the issue on the server first (A-07), and throw staleVersion(latest: nil)
        // as a direct HTTP 409 adapter does when it has not yet re-fetched IssueDetail.
        service.simulateServerEdit(
            issueId: "issue-sub-102",
            title: "Server updated title",
            description: "Server updated description"
        )
        service.setNextWriteError(.staleVersion(latest: nil))

        let savedFirstAttempt = await detailVM.saveEdits()
        XCTAssertFalse(savedFirstAttempt)
        XCTAssertTrue(detailVM.isEditing)
        XCTAssertNotNil(detailVM.staleVersionNotice)
        // Server detail was reloaded without replacing the local drafts.
        XCTAssertEqual(detailVM.detail?.fields.title, "Server updated title")
        // Unsent local drafts were preserved
        XCTAssertEqual(detailVM.draftTitle, "Unsent local title edit")
        XCTAssertEqual(detailVM.draftDescription, "Unsent local markdown body")

        // Keeping the conflicting local edits requires an explicit decision.
        detailVM.keepMyConflictingChanges()
        // Saving again succeeds against the reloaded version.
        let savedSecondAttempt = await detailVM.saveEdits()
        XCTAssertTrue(savedSecondAttempt)
        XCTAssertFalse(detailVM.isEditing)
        XCTAssertNil(detailVM.staleVersionNotice)
        XCTAssertEqual(detailVM.detail?.fields.title, "Unsent local title edit")
        XCTAssertEqual(detailVM.detail?.description, "Unsent local markdown body")
    }

    func testCommentSubmissionIsNotVersionChecked() async {
        let service = FakeIssuesService.sample()
        let detailVM = IssueDetailViewModel(issueId: "issue-sub-102", service: service)
        await detailVM.load()

        detailVM.commentDraft = "My unsent comment text"
        service.simulateServerEdit(issueId: "issue-sub-102", title: "Concurrent server change")

        let sent = await detailVM.submitComment()
        XCTAssertTrue(sent)
        XCTAssertEqual(detailVM.commentDraft, "")
        XCTAssertEqual(detailVM.detail?.comments.last?.body, "My unsent comment text")
    }

    func testReadOnlyProjectDisablesEditingAndMarkdownPreservesBlockquotesAndRawHTML() async throws {
        let readOnlyProject = IssueProject(
            id: "project-ro",
            key: "RO",
            name: "Read Only",
            defaultStateId: "ro-todo",
            canEditWork: false
        )
        let person = IssuePerson(userId: "user-alex", displayName: "alex@example.com")
        let roIssue = IssueDetail(
            fields: IssueListItem(
                id: "issue-ro-1",
                identifier: "RO-1",
                projectId: "project-ro",
                projectKey: "RO",
                title: "Read-only issue",
                state: IssueStateSummary(id: "ro-todo", name: "Todo", kind: .unstarted)
            )
        )
        let roService = FakeIssuesService(
            projects: [readOnlyProject],
            people: [person],
            currentUser: person,
            issues: [roIssue]
        )
        let roDetailVM = IssueDetailViewModel(
            issueId: "issue-ro-1",
            service: roService,
            projects: [readOnlyProject]
        )
        await roDetailVM.load()
        XCTAssertFalse(roDetailVM.canEdit)
        roDetailVM.beginEditing()
        XCTAssertFalse(roDetailVM.isEditing)

        let createVM = IssueCreateViewModel(
            service: roService,
            projects: [readOnlyProject]
        )
        XCTAssertFalse(createVM.canSubmit)

        let service = FakeIssuesService.sample()
        let listRes = try await service.catalogue()
        let writableCreateVM = IssueCreateViewModel(
            service: service,
            projects: listRes.projects,
            defaultProjectScope: .project("DEMO")
        )
        writableCreateVM.title = "Validate SOCKS5 proxy handoff"
        writableCreateVM.description = "Check `<script>` and <raw> tags."

        let created = await writableCreateVM.submit()
        XCTAssertNotNil(created)
        XCTAssertEqual(created?.fields.projectKey, "DEMO")
        XCTAssertEqual(created?.fields.title, "Validate SOCKS5 proxy handoff")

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

    func testInvalidateAccessClearsConflictFieldsNoticesAndMetadata() async throws {
        let service = FakeIssuesService.sample()
        let catalogue = try await service.catalogue()
        let detailVM = IssueDetailViewModel(
            issueId: "issue-sub-101",
            service: service,
            projects: catalogue.projects,
            assignees: catalogue.assignees
        )
        await detailVM.load()
        detailVM.beginEditing()
        detailVM.draftTitle = "Local title"
        detailVM.draftDescription = "Local description"

        let remote = service.simulateServerEdit(
            issueId: "issue-sub-101",
            title: "Remote title",
            description: "Remote description"
        )
        service.setNextWriteError(.staleVersion(latest: remote))
        let saved = await detailVM.saveEdits()
        XCTAssertFalse(saved)
        _ = await detailVM.saveEdits()

        XCTAssertTrue(detailVM.requiresConflictResolution)
        XCTAssertEqual(detailVM.conflictingServerTitle, "Remote title")
        XCTAssertEqual(detailVM.conflictingServerDescription, "Remote description")
        XCTAssertNotNil(detailVM.staleVersionNotice)
        XCTAssertNotNil(detailVM.writeErrorMessage)
        XCTAssertFalse(detailVM.projects.isEmpty)
        XCTAssertFalse(detailVM.assignees.isEmpty)

        detailVM.invalidateAccess(failure: .forbidden)

        XCTAssertNil(detailVM.conflictingServerTitle)
        XCTAssertNil(detailVM.conflictingServerDescription)
        XCTAssertFalse(detailVM.requiresConflictResolution)
        XCTAssertNil(detailVM.staleVersionNotice)
        XCTAssertNil(detailVM.writeErrorMessage)
        XCTAssertTrue(detailVM.projects.isEmpty)
        XCTAssertTrue(detailVM.assignees.isEmpty)
        XCTAssertNil(detailVM.detail)
        XCTAssertEqual(detailVM.status, .failed(.forbidden))
    }

    func testDetailGenericWriteCatchIgnoresStaleGenerationAfterInvalidation() async {
        let service = DelayedWriteService()
        let detailVM = IssueDetailViewModel(issueId: "issue-sub-101", service: service)
        await detailVM.load()
        detailVM.beginEditing()
        detailVM.draftTitle = "Updated title"

        service.failNextWriteWithUnexpectedError()
        let saveTask = Task { await detailVM.saveEdits() }
        while !service.isWaiting { await Task.yield() }
        detailVM.invalidateAccess(failure: .forbidden)
        service.release()
        let saved = await saveTask.value

        XCTAssertFalse(saved)
        XCTAssertNil(detailVM.writeErrorMessage)
        XCTAssertEqual(detailVM.status, .failed(.forbidden))

        let commentVM = IssueDetailViewModel(issueId: "issue-sub-101", service: service)
        await commentVM.load()
        commentVM.commentDraft = "Pending comment"
        service.failNextWriteWithUnexpectedError()
        let commentTask = Task { await commentVM.submitComment() }
        while !service.isWaiting { await Task.yield() }
        commentVM.invalidateAccess(failure: .forbidden)
        service.release()
        let sent = await commentTask.value

        XCTAssertFalse(sent)
        XCTAssertNil(commentVM.writeErrorMessage)
        XCTAssertEqual(commentVM.status, .failed(.forbidden))
    }

}
