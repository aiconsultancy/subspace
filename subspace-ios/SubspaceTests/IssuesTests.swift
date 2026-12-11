import XCTest
@testable import Subspace

@MainActor
private final class RecordingIssueOpener: IssueURLOpening {
    var opened: [URL] = []
    func open(_ url: URL) { opened.append(url) }
}

private final class DelayedListService: IssuesService, @unchecked Sendable {
    let base: FakeIssuesService
    init(pageSize: Int = 10) { base = FakeIssuesService.sample(pageSize: pageSize) }
    private let lock = NSLock()
    private var pending: CheckedContinuation<Void, Never>?
    private var excludedProjectID: String?
    private var shouldDelayRead = false
    private var shouldDelayNextList = false
    private var pendingRead: CheckedContinuation<Void, Never>?
    private var listCalls = 0
    private var readCalls = 0
    private var cancelList = false
    var isWaiting: Bool { lock.withLock { pending != nil } }
    func excludeProject(_ id: String) { lock.withLock { excludedProjectID = id } }
    func delayNextList() { lock.withLock { shouldDelayNextList = true } }
    func delayNextRead() { lock.withLock { shouldDelayRead = true } }
    func cancelNextList() { lock.withLock { cancelList = true } }
    var isReadWaiting: Bool { lock.withLock { pendingRead != nil } }
    var listCallCount: Int { lock.withLock { listCalls } }
    var readCallCount: Int { lock.withLock { readCalls } }
    func releaseRead() {
        let continuation = lock.withLock {
            let value = pendingRead
            pendingRead = nil
            return value
        }
        continuation?.resume()
    }

    func release() {
        let continuation = lock.withLock {
            let value = pending
            pending = nil
            return value
        }
        continuation?.resume()
    }

    func catalogue() async throws -> IssueCatalogue {
        let catalogue = try await base.catalogue()
        let excluded = lock.withLock { excludedProjectID }
        return IssueCatalogue(
            projects: catalogue.projects.filter { $0.id != excluded },
            assignees: catalogue.assignees,
            currentUser: catalogue.currentUser
        )
    }

    func listIssues(tab: IssueListTab, filters: IssueFilters) async throws -> IssueListResponse {
        lock.withLock { listCalls += 1 }
        let cancelled = lock.withLock {
            let value = cancelList
            cancelList = false
            return value
        }
        if cancelled { throw CancellationError() }
        let shouldWait = lock.withLock {
            let value = shouldDelayNextList
            shouldDelayNextList = false
            return value
        }
        if shouldWait || filters.searchQuery == "DEMO-13" {
            await withCheckedContinuation { continuation in
                lock.withLock { pending = continuation }
            }
        }
        try Task.checkCancellation()
        let response = try await base.listIssues(tab: tab, filters: filters)
        let excluded = lock.withLock { excludedProjectID }
        guard let excluded else { return response }
        let groups = response.groups.map { group in
            var group = group
            group.rows.removeAll { $0.projectId == excluded }
            return group
        }
        return IssueListResponse(
            groups: groups,
            myIssuesCount: response.myIssuesCount, hiddenSubissuesCount: response.hiddenSubissuesCount
        )
    }
    func loadMoreIssues(_ request: IssuePageRequest) async throws -> IssuePageResponse {
        try await base.loadMoreIssues(request)
    }
    func readIssue(id: String) async throws -> IssueDetail {
        lock.withLock { readCalls += 1 }
        let detail = try await base.readIssue(id: id)
        let delay = lock.withLock {
            let result = shouldDelayRead
            shouldDelayRead = false
            return result
        }
        if delay {
            await withCheckedContinuation { continuation in
                lock.withLock { pendingRead = continuation }
            }
        }
        return detail
    }
    func createIssue(_ request: IssueCreateRequest) async throws -> IssueDetail {
        try await base.createIssue(request)
    }
    func updateIssue(_ request: IssueUpdateRequest) async throws -> IssueDetail {
        try await base.updateIssue(request)
    }
    func addComment(_ request: IssueCommentCreateRequest) async throws -> IssueDetail {
        try await base.addComment(request)
    }
    func updates(projectKeys: [String]) -> AsyncStream<IssueLiveEvent> {
        base.updates(projectKeys: projectKeys)
    }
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
    func testRevocationDuringCreateStopsFurtherSubmissions() async throws {
        let service = FakeIssuesService.sample()
        let list = IssuesListViewModel(service: service)
        await list.load()
        let detail = list.detailViewModel(for: "issue-sub-101")
        await detail.load()
        list.isShowingCreateSheet = true
        let model = IssueCreateViewModel(
            service: service, projects: list.projects,
            onDeviceRevoked: { list.handleDeviceRevoked() }
        )
        model.title = "New issue"
        service.setNextWriteError(.failure(.deviceRevoked))
        let created = await model.submit()
        XCTAssertNil(created)
        XCTAssertFalse(model.canSubmit)
        XCTAssertEqual(list.fullScreenFailure, .deviceRevoked)
        XCTAssertNil(detail.detail)
        XCTAssertNil(list.cachedDetail(for: "issue-sub-101"))
        XCTAssertFalse(list.isShowingCreateSheet)
    }

    func testAccessChangeEvictsForbiddenOpenIssueInVisibleProject() async {
        let service = FakeIssuesService.sample()
        let list = IssuesListViewModel(service: service, tab: .all)
        await list.load()
        let detail = list.detailViewModel(for: "issue-sub-101")
        await detail.load()
        list.selectedIssueID = "issue-sub-101"
        service.setNextReadFailure(.forbidden)
        await list.handleLiveEvent(.accessChanged)
        XCTAssertTrue(list.projects.contains { $0.id == "project-sub" })
        XCTAssertNil(detail.detail)
        XCTAssertNil(list.cachedDetail(for: "issue-sub-101"))
        XCTAssertNil(list.selectedIssueID)
        XCTAssertFalse(list.allLoadedItems.contains { $0.id == "issue-sub-101" })
    }

    func testAccessChangeEvictsMissingCachedIssueInVisibleProject() async {
        let service = FakeIssuesService.sample()
        let list = IssuesListViewModel(service: service, tab: .all)
        await list.load()
        let detail = list.detailViewModel(for: "issue-sub-101")
        await detail.load()
        _ = list.detailViewModel(for: "issue-sub-102")
        service.setNextReadFailure(.notFound)
        await list.handleLiveEvent(.accessChanged)
        XCTAssertTrue(list.projects.contains { $0.id == "project-sub" })
        XCTAssertNil(detail.detail)
        XCTAssertNil(list.cachedDetail(for: "issue-sub-101"))
        XCTAssertFalse(list.allLoadedItems.contains { $0.id == "issue-sub-101" })
    }

    func testCoalescedLiveReadCatchesNewerHint() async throws {
        let service = DelayedListService()
        let model = IssuesListViewModel(service: service, tab: .all)
        await model.load()
        let initial = IssueLiveEvent.issueChanged(IssueChangedEvent(
            projectKey: "DEMO", issueId: "issue-sub-101", identifier: "DEMO-12", version: 3
        ))
        service.delayNextRead()
        let first = Task { await model.handleLiveEvent(initial) }
        for _ in 0..<100 where !service.isReadWaiting { try await Task.sleep(for: .milliseconds(10)) }
        guard service.isReadWaiting else {
            first.cancel()
            return XCTFail("Timed out waiting for the live read")
        }
        service.base.simulateServerEdit(issueId: "issue-sub-101", title: "Newer server title")
        let newer = IssueLiveEvent.issueChanged(IssueChangedEvent(
            projectKey: "DEMO", issueId: "issue-sub-101", identifier: "DEMO-12", version: 4
        ))
        let second = Task { await model.handleLiveEvent(newer) }
        try await Task.sleep(for: .milliseconds(50))
        service.releaseRead()
        await first.value
        await second.value
        XCTAssertEqual(model.cachedDetail(for: "issue-sub-101")?.fields.title, "Newer server title")
    }

    func testRevokedDuringOpenDetailReadClearsListAndDetail() async {
        let service = FakeIssuesService.sample()
        let list = IssuesListViewModel(service: service)
        await list.load()
        let detail = list.detailViewModel(for: "issue-sub-101")
        await detail.load()
        service.setNextReadFailure(.deviceRevoked)
        await detail.load()
        XCTAssertEqual(list.fullScreenFailure, .deviceRevoked)
        XCTAssertNil(detail.detail)
        XCTAssertNil(list.cachedDetail(for: "issue-sub-101"))
    }

    func testConcurrentLiveHintsCoalesceIssueReads() async throws {
        let service = DelayedListService()
        let model = IssuesListViewModel(service: service, tab: .all)
        await model.load()
        let event = IssueLiveEvent.issueChanged(IssueChangedEvent(
            projectKey: "DEMO", issueId: "issue-sub-101", identifier: "DEMO-12", version: 4
        ))
        service.delayNextRead()
        let first = Task { await model.handleLiveEvent(event) }
        for _ in 0..<100 where !service.isReadWaiting { try await Task.sleep(for: .milliseconds(10)) }
        guard service.isReadWaiting else {
            first.cancel()
            return XCTFail("Timed out waiting for the live read")
        }
        let second = Task { await model.handleLiveEvent(event) }
        try await Task.sleep(for: .milliseconds(50))
        XCTAssertEqual(service.readCallCount, 1)
        service.releaseRead()
        await first.value
        await second.value
    }

    func testQuickJumpDebouncesRapidQueries() async throws {
        let service = DelayedListService()
        let model = IssuesListViewModel(service: service, tab: .all)
        await model.load()
        let first = Task { await model.updateQuickJumpQuery("DEMO") }
        for _ in 0..<100 where model.quickJumpQuery != "DEMO" {
            try await Task.sleep(for: .milliseconds(10))
        }
        guard model.quickJumpQuery == "DEMO" else {
            first.cancel()
            return XCTFail("Timed out waiting for the first Quick Jump query")
        }
        await model.updateQuickJumpQuery("DEMO-12")
        await first.value
        XCTAssertEqual(service.listCallCount, 2)
        XCTAssertEqual(model.quickJumpMatches.first?.identifier, "DEMO-12")
    }

    func testSearchDebouncesRapidQueries() async throws {
        let service = DelayedListService()
        let model = IssuesListViewModel(service: service, tab: .all)
        await model.load()
        let first = Task { await model.setSearchQuery("DEMO") }
        for _ in 0..<100 where model.filters.searchQuery != "DEMO" {
            try await Task.sleep(for: .milliseconds(10))
        }
        guard model.filters.searchQuery == "DEMO" else {
            first.cancel()
            return XCTFail("Timed out waiting for the first search")
        }
        await model.setSearchQuery("DEMO-12")
        await first.value
        XCTAssertEqual(service.listCallCount, 2)
        XCTAssertEqual(model.allLoadedItems.map(\.identifier), ["DEMO-12"])
    }

    func testPaginationCannotUseNewQueryWithOldSnapshot() async throws {
        let service = DelayedListService(pageSize: 2)
        let model = IssuesListViewModel(service: service, tab: .all)
        await model.load()
        let group = try XCTUnwrap(model.groups.first(where: { $0.kind == .started }))
        XCTAssertEqual(group.more, .available)
        let task = Task { await model.setSearchQuery("DEMO-13") }
        for _ in 0..<100 where !service.isWaiting { try await Task.sleep(for: .milliseconds(10)) }
        guard service.isWaiting else {
            task.cancel()
            return XCTFail("Timed out waiting for the new list")
        }
        await model.loadNextPage(forGroup: group.key)
        XCTAssertEqual(model.groups.first(where: { $0.key == group.key })?.more, .available)
        service.release()
        await task.value
        XCTAssertEqual(model.allLoadedItems.map(\.identifier), ["DEMO-13"])
    }

    func testAccessChangeDiscardsInFlightWriteResponse() async throws {
        let service = DelayedWriteService()
        let list = IssuesListViewModel(service: service, tab: .all)
        await list.load()
        let detail = list.detailViewModel(for: "issue-sub-101")
        await detail.load()
        detail.beginEditing()
        detail.draftTitle = "Saved before access changed"
        let task = Task { await detail.saveEdits() }
        for _ in 0..<100 where !service.isWaiting { try await Task.sleep(for: .milliseconds(10)) }
        guard service.isWaiting else {
            task.cancel()
            return XCTFail("Timed out waiting for the write")
        }
        service.excludeProject("project-sub")
        await list.handleLiveEvent(.accessChanged)
        service.release()
        _ = await task.value
        XCTAssertNil(detail.detail)
        XCTAssertNil(list.cachedDetail(for: "issue-sub-101"))
    }

    func testCatalogueLoadsEvenWhenIssueListFails() async {
        let service = FakeIssuesService.sample()
        service.setNextListFailure(.network)
        let model = IssuesListViewModel(service: service)
        await model.load()
        XCTAssertFalse(model.projects.isEmpty)
        XCTAssertEqual(model.fullScreenFailure, .network)
    }

    func testCancelledInitialListLoadReturnsToIdle() async {
        let service = DelayedListService()
        service.cancelNextList()
        let model = IssuesListViewModel(service: service)
        await model.load()
        XCTAssertEqual(model.status, .idle)
        XCTAssertFalse(model.hasLoadedContent)
    }

    func testAccessChangeDiscardsInFlightDetailRead() async throws {
        let service = DelayedListService()
        let model = IssuesListViewModel(service: service, tab: .all)
        await model.load()
        let detail = model.detailViewModel(for: "issue-sub-101")
        service.delayNextRead()
        let task = Task { await detail.load() }
        for _ in 0..<100 where !service.isReadWaiting {
            try await Task.sleep(for: .milliseconds(10))
        }
        guard service.isReadWaiting else {
            task.cancel()
            return XCTFail("Timed out waiting for the issue read")
        }
        service.excludeProject("project-sub")
        await model.handleLiveEvent(.accessChanged)
        service.releaseRead()
        await task.value
        XCTAssertNil(detail.detail)
        XCTAssertNil(model.cachedDetail(for: "issue-sub-101"))
    }

    func testAccessChangeEvictsOpenAndCachedDetailsFromLostProject() async {
        let service = DelayedListService()
        let model = IssuesListViewModel(service: service, tab: .all)
        await model.load()
        let detail = model.detailViewModel(for: "issue-sub-101")
        await detail.load()
        model.selectedIssueID = "issue-sub-101"
        XCTAssertNotNil(model.cachedDetail(for: "issue-sub-101"))
        service.excludeProject("project-sub")
        await model.handleLiveEvent(.accessChanged)
        XCTAssertNil(model.cachedDetail(for: "issue-sub-101"))
        XCTAssertNil(detail.detail)
        XCTAssertNil(model.selectedIssueID)
        model.openQuickJump()
        await model.updateQuickJumpQuery("DEMO-12")
        XCTAssertFalse(model.quickJumpMatches.contains { $0.id == "issue-sub-101" })
    }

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

    func testUnknownRefreshPreservesOpenDraft() async {
        let service = FakeIssuesService.sample()
        let list = IssuesListViewModel(service: service)
        await list.load()
        let detail = list.detailViewModel(for: "issue-sub-101")
        await detail.load()
        detail.commentDraft = "Keep this draft"
        service.setNextListFailure(.unknown)
        await list.load()
        XCTAssertTrue(list.detailViewModel(for: "issue-sub-101") === detail)
        XCTAssertEqual(list.detailViewModel(for: "issue-sub-101").commentDraft, "Keep this draft")
        XCTAssertFalse(list.groups.isEmpty)
    }

    func testSwitchingIssuesRestoresEditAndCommentDrafts() async {
        let service = FakeIssuesService.sample()
        let list = IssuesListViewModel(service: service)
        await list.load()
        let first = list.detailViewModel(for: "issue-sub-101")
        await first.load()
        first.beginEditing()
        first.draftTitle = "Unsent title"
        first.commentDraft = "Unsent comment"
        let second = list.detailViewModel(for: "issue-sub-102")
        await second.load()
        let restored = list.detailViewModel(for: "issue-sub-101")
        XCTAssertTrue(restored.isEditing)
        XCTAssertEqual(restored.draftTitle, "Unsent title")
        XCTAssertEqual(restored.commentDraft, "Unsent comment")
    }

    func testRevokedDuringLiveReadClearsContent() async {
        let service = FakeIssuesService.sample()
        let list = IssuesListViewModel(service: service)
        await list.load()
        let detail = list.detailViewModel(for: "issue-sub-101")
        await detail.load()
        service.setNextReadFailure(.deviceRevoked)
        await list.handleLiveEvent(.issueChanged(IssueChangedEvent(
            projectKey: "DEMO", issueId: "issue-sub-101", identifier: "DEMO-12", version: 4
        )))
        XCTAssertEqual(list.fullScreenFailure, .deviceRevoked)
        XCTAssertTrue(list.groups.isEmpty)
        XCTAssertNil(list.cachedDetail(for: "issue-sub-101"))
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

    func testQuickJumpDoesNotOfferOldMatchWhileNewQueryLoads() async throws {
        let service = DelayedListService()
        let model = IssuesListViewModel(service: service, tab: .all)
        await model.load()
        await model.updateQuickJumpQuery("DEMO-12")
        let next = Task { await model.updateQuickJumpQuery("DEMO-13") }
        for _ in 0..<100 where !service.isWaiting {
            try await Task.sleep(for: .milliseconds(10))
        }
        guard service.isWaiting else {
            next.cancel()
            return XCTFail("Timed out waiting for the new query")
        }
        XCTAssertFalse(model.quickJumpMatches.contains { $0.identifier == "DEMO-12" })
        service.release()
        await next.value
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

    func testNonOfflineRefreshFailureShowsErrorBannerOverStaleRows() async {
        let service = FakeIssuesService.sample()
        let viewModel = IssuesListViewModel(service: service, tab: .active)
        await viewModel.load()
        XCTAssertTrue(viewModel.hasLoadedContent)
        XCTAssertFalse(viewModel.allLoadedItems.isEmpty)

        for failure in [IssueFailure.unknown, .missingRoot, .rootMismatch, .notFound] {
            service.setNextListFailure(failure)
            await viewModel.load()

            XCTAssertTrue(viewModel.hasLoadedContent)
            XCTAssertFalse(viewModel.allLoadedItems.isEmpty)
            XCTAssertNil(viewModel.offlineFailure)
            XCTAssertNil(viewModel.fullScreenFailure)
            XCTAssertEqual(viewModel.readErrorFailure, failure)
            if failure == .missingRoot || failure == .rootMismatch {
                XCTAssertEqual(failure.screenTitle, "Certificate problem")
                XCTAssertTrue(failure.screenMessage.localizedCaseInsensitiveContains("certificate"))
            }
        }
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

    func testAccessChangedReconciliationRunsAfterNextSuccessfulLoadWhenInitialLoadFails() async {
        let service = DelayedListService()
        let model = IssuesListViewModel(service: service, tab: .all)
        await model.load()

        let fltDetail = model.detailViewModel(for: "issue-flt-204")
        await fltDetail.load()
        model.selectedIssueID = "issue-flt-204"
        XCTAssertNotNil(model.cachedDetail(for: "issue-flt-204"))

        service.excludeProject("project-flt")
        service.base.setNextListFailure(.offline)
        await model.handleLiveEvent(.accessChanged)

        // First load failed, so next successful load must run the pending access reconciliation.
        await model.load()
        XCTAssertNil(model.cachedDetail(for: "issue-flt-204"))
        XCTAssertNil(fltDetail.detail)
        XCTAssertNil(model.selectedIssueID)
    }

    func testLatestFilterWinsWhenEarlierRequestCompletesLast() async throws {
        let service = DelayedListService()
        let model = IssuesListViewModel(service: service, tab: .all)
        let older = Task { await model.setSearchQuery("DEMO-13") }
        for _ in 0..<100 where !service.isWaiting {
            try await Task.sleep(for: .milliseconds(10))
        }
        guard service.isWaiting else {
            older.cancel()
            return XCTFail("Timed out waiting for the older request")
        }
        await model.setSearchQuery("DEMO-12")
        service.release()
        await older.value
        XCTAssertEqual(model.filters.searchQuery, "DEMO-12")
        XCTAssertEqual(model.allLoadedItems.map(\.identifier), ["DEMO-12"])
    }

    func testOverflowReloadsListAndOpenDetail() async throws {
        let service = FakeIssuesService.sample(pageSize: 10)
        let model = IssuesListViewModel(service: service, tab: .all)
        await model.load()
        let detail = model.detailViewModel(for: "issue-sub-101")
        await detail.load()
        let stream = service.updates(projectKeys: [])
        for number in 0..<300 {
            service.simulateServerEdit(issueId: "issue-sub-101", title: "Update \(number)")
        }
        var iterator = stream.makeAsyncIterator()
        var didResync = false
        for _ in 0..<256 {
            guard let event = await iterator.next() else { break }
            if event == .resyncRequired {
                await model.handleLiveEvent(event)
                didResync = true
                break
            }
        }
        XCTAssertTrue(didResync, "Overflow must request a snapshot reload")
        XCTAssertEqual(detail.detail?.fields.title, "Update 299")
        XCTAssertEqual(model.allLoadedItems.first(where: { $0.id == "issue-sub-101" })?.title, "Update 299")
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

    func testTypedReadFailuresRemainDistinct() async {
        let service = FakeIssuesService.sample()
        let list = IssuesListViewModel(service: service)
        for failure in [IssueFailure.unknown, .deviceRevoked, .forbidden, .missingRoot, .rootMismatch] {
            service.setNextListFailure(failure)
            await list.load()
            XCTAssertEqual(list.fullScreenFailure, failure)
        }
        let detail = IssueDetailViewModel(issueId: "missing", service: service)
        await detail.load()
        XCTAssertEqual(detail.status, .failed(.notFound))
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

    func testListViewModelLoadsGroupsAndPagesThroughAvailableAndUnreadGroups() async {
        let service = FakeIssuesService.sample(pageSize: 2)
        let viewModel = IssuesListViewModel(service: service, tab: .all)

        await viewModel.load()
        XCTAssertEqual(viewModel.status, .idle)
        XCTAssertTrue(viewModel.hasLoadedContent)

        guard let startedGroup = viewModel.groups.first(where: { $0.kind == .started }) else {
            return XCTFail("Expected In Progress group")
        }
        XCTAssertNil(startedGroup.stateId)
        XCTAssertEqual(startedGroup.rows.map(\.identifier), ["DEMO-12", "DEMO-13"])
        XCTAssertEqual(startedGroup.more, .available)
        XCTAssertEqual(startedGroup.total, 3)

        // Transient page load failure keeps loaded rows and marks group.more as .failed
        service.setNextPageFailure(.network)
        await viewModel.loadNextPage(forGroup: startedGroup.key)
        let failedGroup = viewModel.groups.first(where: { $0.kind == .started })
        XCTAssertEqual(failedGroup?.rows.map(\.identifier), ["DEMO-12", "DEMO-13"])
        XCTAssertEqual(failedGroup?.more, .failed)

        // Retry next page load succeeds and appends DEMO-15
        await viewModel.loadNextPage(forGroup: startedGroup.key)
        let expandedStartedGroup = viewModel.groups.first(where: { $0.kind == .started })
        XCTAssertEqual(
            expandedStartedGroup?.rows.map(\.identifier),
            ["DEMO-12", "DEMO-13", "DEMO-15"]
        )
        XCTAssertEqual(expandedStartedGroup?.more, IssueMore.none)

        // Terminal Done group starts folded (.unread), fails once, then loads on retry
        guard let doneGroup = viewModel.groups.first(where: { $0.kind == .completed }) else {
            return XCTFail("Expected folded Done group")
        }
        XCTAssertTrue(doneGroup.rows.isEmpty)
        XCTAssertEqual(doneGroup.more, .unread)

        service.setNextPageFailure(.network)
        await viewModel.loadFirstPage(forGroup: doneGroup.key)
        XCTAssertEqual(
            viewModel.groups.first(where: { $0.kind == .completed })?.more,
            .failed
        )

        await viewModel.loadNextPage(forGroup: doneGroup.key)
        let loadedDoneGroup = viewModel.groups.first(where: { $0.kind == .completed })
        XCTAssertEqual(loadedDoneGroup?.rows.map(\.identifier), ["DEMO-11"])
        XCTAssertEqual(loadedDoneGroup?.more, IssueMore.none)
    }

    func testProjectScopedGroupsPreserveWorkflowStateIdsForContinuationPaging() async {
        let service = FakeIssuesService.sample(pageSize: 2)
        let viewModel = IssuesListViewModel(service: service, tab: .all)
        await viewModel.selectProjectScope(.project("DEMO"))

        guard let startedGroup = viewModel.groups.first(where: { $0.kind == .started }) else {
            return XCTFail("Expected project workflow state group")
        }
        XCTAssertEqual(startedGroup.stateId, "sub-started")
        XCTAssertEqual(startedGroup.key, "sub-started")
        XCTAssertEqual(startedGroup.rows.map(\.identifier), ["DEMO-12", "DEMO-13"])
        XCTAssertEqual(startedGroup.more, .available)

        await viewModel.loadNextPage(forGroup: startedGroup.key)
        let expanded = viewModel.groups.first(where: { $0.key == "sub-started" })
        XCTAssertEqual(expanded?.rows.map(\.identifier), ["DEMO-12", "DEMO-13", "DEMO-15"])
        XCTAssertEqual(expanded?.more, IssueMore.none)
    }

    func testListViewModelFiltersByAssignedToMeProjectStateAndQuickJump() async {
        let service = FakeIssuesService.sample(pageSize: 10)
        let viewModel = IssuesListViewModel(service: service, tab: .all)
        await viewModel.load()

        // Assigned to me filter keeps only alex@example.com's issues
        await viewModel.setAssignedToMe(true)
        let assignedIDs = viewModel.allLoadedItems.map(\.identifier)
        XCTAssertTrue(assignedIDs.contains("DEMO-12"))
        XCTAssertTrue(assignedIDs.contains("DEMO-14"))
        XCTAssertFalse(assignedIDs.contains("DEMO-13"))
        XCTAssertFalse(assignedIDs.contains("SAMPLE-20"))

        // Clear filters restores all issues
        await viewModel.clearFilters()
        XCTAssertFalse(viewModel.filters.isActive)
        XCTAssertTrue(viewModel.allLoadedItems.map(\.identifier).contains("SAMPLE-20"))

        // Filter by project SAMPLE
        await viewModel.selectProjectScope(.project("SAMPLE"))
        XCTAssertEqual(viewModel.allLoadedItems.map(\.identifier), ["SAMPLE-20"])

        // Filter by project DEMO and state Todo (.unstarted)
        await viewModel.selectProjectScope(.project("DEMO"))
        await viewModel.selectStateKind(.unstarted)
        XCTAssertEqual(viewModel.allLoadedItems.map(\.identifier), ["DEMO-14"])

        // Exact identifier search isolates that issue
        await viewModel.clearFilters()
        await viewModel.setSearchQuery("DEMO-13")
        XCTAssertEqual(viewModel.groups.count, 1)
        XCTAssertEqual(viewModel.allLoadedItems.map(\.identifier), ["DEMO-13"])

        // Quick jump from Active tab finds folded Done and Backlog issues across scopes
        await viewModel.clearFilters()
        await viewModel.selectTab(.active)
        viewModel.openQuickJump()
        await viewModel.updateQuickJumpQuery("DEMO-11")
        XCTAssertEqual(viewModel.quickJumpMatches.first?.identifier, "DEMO-11")
        await viewModel.updateQuickJumpQuery("SAMPLE-20")
        XCTAssertEqual(viewModel.quickJumpMatches.first?.identifier, "SAMPLE-20")
    }

    func testOfflineKeepsLoadedRowsAndCachedDetailWhileAccountErrorsClearThem() async {
        let service = FakeIssuesService.sample(pageSize: 10)
        let viewModel = IssuesListViewModel(service: service, tab: .active)

        // Initial network failure without prior content shows full-screen Offline state
        service.setNextListFailure(.network)
        await viewModel.load()
        XCTAssertTrue(viewModel.groups.isEmpty)
        XCTAssertNil(viewModel.offlineFailure)
        XCTAssertEqual(viewModel.fullScreenFailure, .network)

        // Load succeeds and user opens DEMO-12, caching its detail and unsaved comment draft
        await viewModel.load()
        let loadedCount = viewModel.allLoadedItems.count
        XCTAssertGreaterThan(loadedCount, 0)
        let detailVM = viewModel.detailViewModel(for: "issue-sub-101")
        await detailVM.load()
        detailVM.commentDraft = "Draft written before losing signal"
        XCTAssertNotNil(viewModel.cachedDetail(for: "issue-sub-101"))

        // Subsequent network failure keeps loaded rows AND retained detail view model draft
        service.setNextListFailure(.network)
        await viewModel.load()
        XCTAssertEqual(viewModel.allLoadedItems.count, loadedCount)
        XCTAssertEqual(viewModel.offlineFailure, .offline)
        XCTAssertNil(viewModel.fullScreenFailure)

        let retainedDetailVM = viewModel.detailViewModel(for: "issue-sub-101")
        XCTAssertEqual(retainedDetailVM.commentDraft, "Draft written before losing signal")
        service.setNextReadFailure(.network)
        await retainedDetailVM.load()
        XCTAssertEqual(retainedDetailVM.detail?.fields.identifier, "DEMO-12")
        XCTAssertEqual(retainedDetailVM.offlineFailure, .offline)

        // Account-level failure (forbidden) clears rows and cached details
        service.setNextListFailure(.forbidden)
        await viewModel.load()
        XCTAssertTrue(viewModel.groups.isEmpty)
        XCTAssertNil(viewModel.cachedDetail(for: "issue-sub-101"))
        XCTAssertNil(viewModel.offlineFailure)
        XCTAssertEqual(viewModel.fullScreenFailure, .forbidden)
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

    func testForegroundLiveUpdatesStreamSyncsListAndOpenDetailAndDisconnectsOnCancel() async {
        let service = FakeIssuesService.sample(pageSize: 10)
        let listVM = IssuesListViewModel(service: service, tab: .active)
        await listVM.load()

        let detailVM = listVM.detailViewModel(for: "issue-sub-101")
        await detailVM.load()
        detailVM.beginEditing()
        detailVM.draftTitle = "Local unsaved title draft"
        detailVM.commentDraft = "Local unsaved comment draft"

        let liveTask = Task {
            await listVM.observeLiveUpdates()
        }
        for _ in 0..<100 where service.activeLiveObserverCount != 1 {
            try? await Task.sleep(for: .milliseconds(10))
        }
        XCTAssertEqual(service.activeLiveObserverCount, 1)

        // Simulate Desktop posting a comment and changing state to Done (terminal, leaving Active tab)
        service.simulateServerComment(
            issueId: "issue-sub-101",
            body: "Live comment from Desktop"
        )
        service.simulateServerEdit(
            issueId: "issue-sub-101",
            state: IssueStateSummary(id: "sub-done", name: "Done", kind: .completed)
        )

        for _ in 0..<20 where detailVM.detail?.comments.count != 3 || detailVM.detail?.fields.state.kind != .completed {
            try? await Task.sleep(for: .milliseconds(10))
        }

        // Open detail received live comment and Done state without overwriting active drafts
        XCTAssertEqual(detailVM.detail?.comments.last?.body, "Live comment from Desktop")
        XCTAssertEqual(detailVM.detail?.fields.state.name, "Done")
        XCTAssertEqual(detailVM.draftTitle, "Local unsaved title draft")
        XCTAssertEqual(detailVM.commentDraft, "Local unsaved comment draft")
        // Active tab list removed DEMO-12 once it moved to terminal Done state
        XCTAssertFalse(listVM.allLoadedItems.map(\.identifier).contains("DEMO-12"))

        // Leaving foreground cancels the task and tears down the stream observer
        liveTask.cancel()
        _ = await liveTask.result
        for _ in 0..<20 where service.activeLiveObserverCount != 0 {
            try? await Task.sleep(for: .milliseconds(10))
        }
        XCTAssertEqual(service.activeLiveObserverCount, 0)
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

    func testAccountLevelForbiddenTearsDownSessionAndIgnoresInFlightDetailLoad() async {
        let service = DelayedListService()
        let viewModel = IssuesListViewModel(service: service, tab: .active)
        await viewModel.load()

        viewModel.selectedIssueID = "issue-sub-101"
        let detailVM = viewModel.detailViewModel(for: "issue-sub-101")
        viewModel.openQuickJump()
        await viewModel.updateQuickJumpQuery("DEMO")
        viewModel.isShowingCreateSheet = true

        service.delayNextRead()
        let detailTask = Task { await detailVM.load() }
        while !service.isReadWaiting {
            await Task.yield()
        }

        service.base.setNextListFailure(.forbidden)
        await viewModel.load()

        XCTAssertNil(viewModel.selectedIssueID)
        XCTAssertTrue(viewModel.projects.isEmpty)
        XCTAssertTrue(viewModel.assignees.isEmpty)
        XCTAssertNil(viewModel.currentUser)
        XCTAssertFalse(viewModel.isShowingCreateSheet)
        XCTAssertFalse(viewModel.isShowingQuickJump)
        XCTAssertEqual(viewModel.status, .failed(.forbidden))
        XCTAssertEqual(detailVM.status, .failed(.forbidden))

        service.releaseRead()
        await detailTask.value

        XCTAssertNil(detailVM.detail)
        XCTAssertNil(viewModel.cachedDetail(for: "issue-sub-101"))
        XCTAssertTrue(viewModel.groups.isEmpty)
        XCTAssertNil(viewModel.selectedIssueID)
        XCTAssertEqual(viewModel.status, .failed(.forbidden))
    }

    func testFilteredProjectRevokedResetsScopeAndEvictsBeforeListIssues() async {
        let service = DelayedListService()
        let viewModel = IssuesListViewModel(service: service, tab: .all)
        await viewModel.selectProjectScope(.project("DEMO"))
        XCTAssertEqual(viewModel.filters.projectScope, .project("DEMO"))
        XCTAssertTrue(viewModel.allLoadedItems.contains { $0.projectKey == "DEMO" })

        viewModel.selectedIssueID = "issue-sub-101"
        let detailVM = viewModel.detailViewModel(for: "issue-sub-101")
        await detailVM.load()
        XCTAssertNotNil(viewModel.cachedDetail(for: "issue-sub-101"))

        service.excludeProject("project-sub")
        service.base.setNextListFailure(.network)
        await viewModel.handleLiveEvent(.accessChanged)

        XCTAssertEqual(viewModel.filters.projectScope, .allProjects)
        XCTAssertFalse(viewModel.allLoadedItems.contains { $0.projectKey == "DEMO" })
        XCTAssertNil(viewModel.cachedDetail(for: "issue-sub-101"))
        XCTAssertNil(viewModel.selectedIssueID)
        XCTAssertNil(detailVM.detail)
        XCTAssertEqual(detailVM.status, .failed(.forbidden))

        await viewModel.load()
        XCTAssertEqual(viewModel.filters.projectScope, .allProjects)
        XCTAssertEqual(viewModel.allLoadedItems.map(\.identifier), ["SAMPLE-20"])
    }

    func testHandleDeviceRevokedCancelsPendingSearchWithoutAPICall() async {
        let service = DelayedListService()
        let viewModel = IssuesListViewModel(service: service, tab: .active)
        await viewModel.load()
        let initialListCalls = service.listCallCount
        let initialReadCalls = service.readCallCount

        let pendingSearch = Task { await viewModel.setSearchQuery("DEMO-12") }
        viewModel.openQuickJump()
        let pendingQuickJump = Task { await viewModel.updateQuickJumpQuery("DEMO") }
        await Task.yield()

        viewModel.handleDeviceRevoked()
        await pendingSearch.value
        await pendingQuickJump.value
        try? await Task.sleep(for: .milliseconds(350))

        XCTAssertEqual(service.listCallCount, initialListCalls)
        XCTAssertEqual(service.readCallCount, initialReadCalls)
        XCTAssertEqual(viewModel.status, .failed(.deviceRevoked))
        XCTAssertFalse(viewModel.isShowingQuickJump)
    }

    func testTransientReadFailureDuringAccessReconciliationRetriesOnNextLoad() async {
        let service = FakeIssuesService.sample()
        let viewModel = IssuesListViewModel(service: service, tab: .active)
        await viewModel.load()

        let detailVM = viewModel.detailViewModel(for: "issue-sub-101")
        await detailVM.load()
        XCTAssertNotNil(viewModel.cachedDetail(for: "issue-sub-101"))

        service.setNextReadFailure(.network)
        await viewModel.handleLiveEvent(.accessChanged)
        XCTAssertNotNil(viewModel.cachedDetail(for: "issue-sub-101"))

        service.setNextReadFailure(.forbidden)
        await viewModel.load()
        XCTAssertNil(viewModel.cachedDetail(for: "issue-sub-101"))
        XCTAssertNil(detailVM.detail)
        XCTAssertEqual(detailVM.status, .failed(.forbidden))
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

    func testAccessChangedReloadReconcilesEvenWhenLiveStreamTaskIsCancelled() async {
        let service = DelayedListService()
        let viewModel = IssuesListViewModel(service: service, tab: .active)
        await viewModel.load()
        let initialProjectKeys = viewModel.projects.map(\.key).sorted()

        let detailVM = viewModel.detailViewModel(for: "issue-sub-101")
        await detailVM.load()
        XCTAssertNotNil(viewModel.cachedDetail(for: "issue-sub-101"))

        let streamTask = Task { await viewModel.observeLiveUpdates() }
        await Task.yield()

        service.excludeProject("project-flt")
        service.delayNextList()
        service.base.setNextReadFailure(.forbidden)
        service.base.emitAccessChanged()

        while !service.isWaiting {
            await Task.yield()
        }
        XCTAssertNotEqual(viewModel.projects.map(\.key).sorted(), initialProjectKeys)

        // Simulate SwiftUI cancelling .task(id: liveTaskKey) when projects changed.
        streamTask.cancel()
        service.release()
        await streamTask.value

        while viewModel.status == .loading {
            await Task.yield()
        }

        XCTAssertNil(viewModel.cachedDetail(for: "issue-sub-101"))
        XCTAssertNil(detailVM.detail)
        XCTAssertEqual(detailVM.status, .failed(.forbidden))
        XCTAssertEqual(viewModel.status, .idle)
    }

    func testRecordUpdatedDetailIgnoresStaleGenerationAfterTeardown() async throws {
        let service = FakeIssuesService.sample()
        let viewModel = IssuesListViewModel(service: service, tab: .active)
        await viewModel.load()
        let createGeneration = viewModel.accessGeneration

        let created = try await service.createIssue(
            IssueCreateRequest(
                projectId: "project-sub",
                title: "In-flight create"
            )
        )

        viewModel.handleDeviceRevoked()
        let recorded = viewModel.recordUpdatedDetail(created, expectedGeneration: createGeneration)

        XCTAssertFalse(recorded)
        XCTAssertTrue(viewModel.allLoadedItems.isEmpty)
        XCTAssertNil(viewModel.cachedDetail(for: created.id))
    }

    func testLiveIssueChangedForbiddenEvictsRowAndCachedDetail() async {
        let service = FakeIssuesService.sample()
        let viewModel = IssuesListViewModel(service: service, tab: .active)
        await viewModel.load()
        XCTAssertTrue(viewModel.allLoadedItems.contains { $0.id == "issue-sub-101" })

        let detailVM = viewModel.detailViewModel(for: "issue-sub-101")
        await detailVM.load()
        XCTAssertNotNil(viewModel.cachedDetail(for: "issue-sub-101"))

        service.setNextReadFailure(.forbidden)
        await viewModel.handleLiveEvent(
            .issueChanged(
                IssueChangedEvent(
                    projectKey: "DEMO",
                    issueId: "issue-sub-101",
                    identifier: "DEMO-12",
                    version: 99
                )
            )
        )

        XCTAssertFalse(viewModel.allLoadedItems.contains { $0.id == "issue-sub-101" })
        XCTAssertNil(viewModel.cachedDetail(for: "issue-sub-101"))
        XCTAssertNil(detailVM.detail)
        XCTAssertEqual(detailVM.status, .failed(.forbidden))
    }

    func testHandleCreatedIssueRejectsRevokedProjectAndTeardownCancelsCreate() async throws {
        let service = DelayedWriteService()
        let viewModel = IssuesListViewModel(service: service, tab: .active)
        await viewModel.load()

        service.excludeProject("project-flt")
        await viewModel.load()
        let currentGeneration = viewModel.accessGeneration
        let revokedProjectIssue = try await service.base.createIssue(
            IssueCreateRequest(projectId: "project-flt", title: "Removed project issue")
        )
        XCTAssertFalse(viewModel.handleCreatedIssue(revokedProjectIssue, generation: currentGeneration))
        XCTAssertNil(viewModel.selectedIssueID)
        XCTAssertNil(viewModel.cachedDetail(for: revokedProjectIssue.id))

        let createVM = IssueCreateViewModel(
            service: service,
            projects: viewModel.editableProjects,
            onDeviceRevoked: { viewModel.handleDeviceRevoked() }
        )
        viewModel.registerCreateViewModel(createVM)
        createVM.title = "In-flight create cancelled on teardown"
        service.delayNextCreate()

        let submitTask = Task { await createVM.submit() }
        while !service.isWaiting {
            await Task.yield()
        }

        viewModel.handleDeviceRevoked()
        service.release()
        let created = await submitTask.value

        XCTAssertNil(created)
        XCTAssertTrue(viewModel.allLoadedItems.isEmpty)
        XCTAssertNil(viewModel.selectedIssueID)
    }

    func testCompactPathClearsWhenSelectionEvictedInSplitViewAndResizedToCompact() async {
        let service = DelayedListService()
        let viewModel = IssuesListViewModel(service: service, tab: .active)
        await viewModel.load()
        viewModel.selectedIssueID = "issue-sub-101"
        let readsBefore = service.readCallCount

        // Evict selection while in split view
        viewModel.handleDeviceRevoked()
        XCTAssertNil(viewModel.selectedIssueID)

        // Transitioning back to compact produces an empty path with zero detail reads
        let compactPath = IssuesWorkspaceView.compactPathForSplitTransition(
            selectedIssueID: viewModel.selectedIssueID
        )
        XCTAssertTrue(compactPath.isEmpty)
        XCTAssertEqual(service.readCallCount, readsBefore)
    }

    func testDetailReadForbiddenOrNotFoundInvalidatesAndEvictsFromList() async {
        let service = FakeIssuesService.sample()
        let viewModel = IssuesListViewModel(service: service, tab: .all)
        await viewModel.load()
        viewModel.selectedIssueID = "issue-sub-101"

        let detailVM = viewModel.detailViewModel(for: "issue-sub-101")
        await detailVM.load()
        detailVM.draftTitle = "Unsent title"
        detailVM.commentDraft = "Unsent comment"

        service.setNextReadFailure(.forbidden)
        await detailVM.load()

        XCTAssertNil(detailVM.detail)
        XCTAssertEqual(detailVM.status, .failed(.forbidden))
        XCTAssertTrue(detailVM.draftTitle.isEmpty)
        XCTAssertTrue(detailVM.commentDraft.isEmpty)
        XCTAssertFalse(viewModel.allLoadedItems.contains { $0.id == "issue-sub-101" })
        XCTAssertNil(viewModel.cachedDetail(for: "issue-sub-101"))
        XCTAssertNil(viewModel.selectedIssueID)

        let secondID = viewModel.allLoadedItems.first?.id ?? "issue-sub-102"
        let detailVM2 = viewModel.detailViewModel(for: secondID)
        await detailVM2.load()
        service.setNextReadFailure(.notFound)
        await detailVM2.load()

        XCTAssertNil(detailVM2.detail)
        XCTAssertEqual(detailVM2.status, .failed(.notFound))
        XCTAssertFalse(viewModel.allLoadedItems.contains { $0.id == secondID })
        XCTAssertNil(viewModel.cachedDetail(for: secondID))
    }

    func testQuickJumpAndPagingForbiddenTearsDownSessionState() async {
        let service = FakeIssuesService.sample(pageSize: 1)
        let viewModel = IssuesListViewModel(service: service, tab: .active)
        await viewModel.load()

        viewModel.openQuickJump()
        service.setNextListFailure(.forbidden)
        await viewModel.updateQuickJumpQuery("DEMO")

        XCTAssertEqual(viewModel.status, .failed(.forbidden))
        XCTAssertTrue(viewModel.groups.isEmpty)
        XCTAssertFalse(viewModel.isShowingQuickJump)
        XCTAssertTrue(viewModel.projects.isEmpty)

        await viewModel.load()
        let pagedGroupKey = viewModel.groups.first(where: { $0.more == .available || $0.more == .unread })?.key
        XCTAssertNotNil(pagedGroupKey)
        if let pagedGroupKey {
            service.setNextPageFailure(.forbidden)
            if viewModel.groups.first(where: { $0.key == pagedGroupKey })?.more == .unread {
                await viewModel.loadFirstPage(forGroup: pagedGroupKey)
            } else {
                await viewModel.loadNextPage(forGroup: pagedGroupKey)
            }
        }

        XCTAssertEqual(viewModel.status, .failed(.forbidden))
        XCTAssertTrue(viewModel.groups.isEmpty)
        XCTAssertTrue(viewModel.projects.isEmpty)
    }

    func testDetailReadForbiddenAfterAccessChangedStillEvictsSurvivingDetail() async {
        let service = FakeIssuesService.sample()
        let viewModel = IssuesListViewModel(service: service, tab: .active)
        await viewModel.load()
        viewModel.selectedIssueID = "issue-sub-101"

        let detailVM = viewModel.detailViewModel(for: "issue-sub-101")
        await detailVM.load()
        XCTAssertNotNil(viewModel.cachedDetail(for: "issue-sub-101"))
        XCTAssertTrue(viewModel.allLoadedItems.contains { $0.id == "issue-sub-101" })

        await viewModel.handleLiveEvent(.accessChanged)

        service.setNextReadFailure(.forbidden)
        await detailVM.load()

        XCTAssertNil(viewModel.cachedDetail(for: "issue-sub-101"))
        XCTAssertFalse(viewModel.allLoadedItems.contains { $0.id == "issue-sub-101" })
        XCTAssertNil(viewModel.selectedIssueID)
        XCTAssertEqual(detailVM.status, .failed(.forbidden))
    }

    func testAccessChangedRebindsCallbacksImmediatelyBeforeReloadCompletes() async {
        let service = FakeIssuesService.sample()
        let viewModel = IssuesListViewModel(service: service, tab: .active)
        await viewModel.load()
        viewModel.selectedIssueID = "issue-sub-101"

        let detailVM = viewModel.detailViewModel(for: "issue-sub-101")
        await detailVM.load()
        XCTAssertNotNil(viewModel.cachedDetail(for: "issue-sub-101"))

        service.setNextListFailure(.network)
        await viewModel.handleLiveEvent(.accessChanged)

        service.setNextReadFailure(.forbidden)
        await detailVM.load()

        XCTAssertNil(viewModel.cachedDetail(for: "issue-sub-101"))
        XCTAssertFalse(viewModel.allLoadedItems.contains { $0.id == "issue-sub-101" })
        XCTAssertNil(viewModel.selectedIssueID)
        XCTAssertEqual(detailVM.status, .failed(.forbidden))
    }

    func testStaleVersionReloadForbiddenEvictsDetailAndNotifiesList() async {
        let service = FakeIssuesService.sample()
        let viewModel = IssuesListViewModel(service: service, tab: .active)
        await viewModel.load()
        viewModel.selectedIssueID = "issue-sub-101"

        let detailVM = viewModel.detailViewModel(for: "issue-sub-101")
        await detailVM.load()
        detailVM.beginEditing()
        detailVM.draftTitle = "Local edit"

        service.setNextWriteError(.staleVersion(latest: nil))
        service.setNextReadFailure(.forbidden)
        let saved = await detailVM.saveEdits()

        XCTAssertFalse(saved)
        XCTAssertNil(detailVM.detail)
        XCTAssertEqual(detailVM.status, .failed(.forbidden))
        XCTAssertNil(viewModel.cachedDetail(for: "issue-sub-101"))
        XCTAssertFalse(viewModel.allLoadedItems.contains { $0.id == "issue-sub-101" })
        XCTAssertNil(viewModel.selectedIssueID)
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

    func testWriteAndCommentForbiddenEvictDetailAndNotifyList() async {
        let service = FakeIssuesService.sample()
        let viewModel = IssuesListViewModel(service: service, tab: .all)
        await viewModel.load()
        viewModel.selectedIssueID = "issue-sub-101"

        let detailVM = viewModel.detailViewModel(for: "issue-sub-101")
        await detailVM.load()
        detailVM.beginEditing()
        detailVM.draftTitle = "Edited"
        service.setNextWriteError(.failure(.forbidden))
        let saved = await detailVM.saveEdits()

        XCTAssertFalse(saved)
        XCTAssertNil(detailVM.detail)
        XCTAssertEqual(detailVM.status, .failed(.forbidden))
        XCTAssertFalse(viewModel.allLoadedItems.contains { $0.id == "issue-sub-101" })
        XCTAssertNil(viewModel.selectedIssueID)

        let secondID = viewModel.allLoadedItems.first?.id ?? "issue-sub-102"
        viewModel.selectedIssueID = secondID
        let detailVM2 = viewModel.detailViewModel(for: secondID)
        await detailVM2.load()
        detailVM2.commentDraft = "Comment on revoked issue"
        service.setNextWriteError(.failure(.forbidden))
        let commented = await detailVM2.submitComment()

        XCTAssertFalse(commented)
        XCTAssertNil(detailVM2.detail)
        XCTAssertEqual(detailVM2.status, .failed(.forbidden))
        XCTAssertFalse(viewModel.allLoadedItems.contains { $0.id == secondID })
        XCTAssertNil(viewModel.selectedIssueID)
    }

    func testCreateIssueForbiddenTriggersAccountTeardown() async {
        let service = FakeIssuesService.sample()
        let viewModel = IssuesListViewModel(service: service, tab: .active)
        await viewModel.load()
        viewModel.isShowingCreateSheet = true

        let createVM = IssueCreateViewModel(
            service: service,
            projects: viewModel.editableProjects,
            onDeviceRevoked: { viewModel.handleDeviceRevoked() },
            onAccountForbidden: { viewModel.handleAccountForbidden() }
        )
        createVM.title = "Blocked create"
        service.setNextWriteError(.failure(.forbidden))
        let created = await createVM.submit()

        XCTAssertNil(created)
        XCTAssertFalse(viewModel.isShowingCreateSheet)
        XCTAssertTrue(viewModel.groups.isEmpty)
        XCTAssertEqual(viewModel.status, .failed(.forbidden))
    }
}
