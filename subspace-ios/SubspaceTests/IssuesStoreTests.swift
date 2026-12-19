import XCTest
@testable import Subspace

/// The read scenarios that broke the Issues view models, against the single owner. None needs a
/// guard at the call site: `IssuesStore.settle` decides for every request.
@MainActor
final class IssuesStoreTests: XCTestCase {
    private var service: GatedIssuesService!
    private var store: IssuesStore!
    private var revokedReports = 0
    private var requestsAfterSetUp = 0

    override func setUp() async throws {
        service = GatedIssuesService(pageSize: 1)
        revokedReports = 0
        store = IssuesStore(service: service, drafts: DraftStore(), debounce: .zero) { [unowned self] in
            self.revokedReports += 1
        }
        try await select(.all)
        requestsAfterSetUp = service.requestCount
    }

    // MARK: Access changes

    func testAccessChangedKeepsTheRowsUntilTheReloadLandsThenPrunesThem() async throws {
        let shown = store.snapshot.rows
        XCTAssertTrue(shown.contains { $0.projectId == "project-sub" })
        service.changeAccess(hiding: ["project-sub"])

        let change = Task { await store.accessChanged() }
        try await waitFor("list")

        XCTAssertEqual(store.snapshot.rows, shown, "the list does not go blank while it reloads")
        XCTAssertTrue(store.snapshot.listLoading)
        await serve(until: { !self.store.snapshot.listLoading })
        await finish(change)
        XCTAssertFalse(store.snapshot.rows.isEmpty)
        XCTAssertFalse(store.snapshot.rows.contains { $0.projectId == "project-sub" })
        XCTAssertEqual(store.snapshot.catalogue?.projects.map(\.id), ["project-flt"])
    }

    func testTheAccessChangeReloadPrunesACachedDetailAndQuickJumpBeforeTheirRereads() async throws {
        try await passThrough {
            await store.open("issue-sub-101")
            await store.quickJump("DEMO")
        }
        XCTAssertTrue(store.snapshot.quickJump?.matches?.contains { $0.projectId == "project-sub" } == true)
        service.changeAccess(hiding: ["project-sub"])

        let change = Task { await store.accessChanged() }
        try await waitFor("list")
        service.release(kind: "list")
        await eventually { !self.store.snapshot.listLoading }

        XCTAssertEqual(Set(service.pending.map(\.kind)), ["read", "search"], "the rereads are still in flight")
        XCTAssertNil(store.snapshot.details["issue-sub-101"])
        XCTAssertEqual(store.snapshot.openIssue?.status, .unavailable(.forbidden))
        XCTAssertFalse(store.snapshot.quickJump?.matches?.contains { $0.projectId == "project-sub" } ?? true)
        await serve(until: { true })
        await finish(change)
    }

    func testAListFromBeforeAnAccessChangeNeverAppliesWhicheverLandsFirst() async throws {
        for oldFirst in [true, false] {
            try await setUp()
            let old = Task { await store.reload() }
            try await waitFor("list")
            let oldCall = try XCTUnwrap(service.pending.first)
            service.changeAccess(hiding: ["project-sub"])
            let change = Task { await store.accessChanged() }
            await eventually { self.service.pending.count == 2 }

            if oldFirst {
                let before = store.snapshot
                service.release(oldCall.id)
                await finish(old)
                XCTAssertEqual(store.snapshot, before, "the old scope's list lands nowhere")
                await serve(until: { !self.store.snapshot.listLoading })
            } else {
                await serve(until: { !self.store.snapshot.listLoading }, except: oldCall.id)
                let after = store.snapshot
                service.release(oldCall.id)
                await finish(old)
                XCTAssertEqual(store.snapshot, after, "a late old list does not replace the new one")
            }
            await finish(change)
            XCTAssertFalse(store.snapshot.rows.contains { $0.projectId == "project-sub" })
        }
    }

    func testAccessChangedDuringADetailReadDropsTheReadAndTheIssue() async throws {
        let open = Task { await store.open("issue-sub-101") }
        try await waitFor("read")
        let oldRead = try XCTUnwrap(service.pending.first)
        service.changeAccess(hiding: ["project-sub"])
        let change = Task { await store.accessChanged() }
        await eventually { self.service.pending.filter { $0.kind == "read" }.count == 2 }
        let before = store.snapshot

        service.release(oldRead.id)
        await finish(open)
        XCTAssertEqual(store.snapshot, before, "the old scope's read lands nowhere")

        await serve(until: { !self.store.snapshot.listLoading && self.store.snapshot.openIssue?.status != .loading })
        await finish(change)
        XCTAssertNil(store.snapshot.details["issue-sub-101"])
        XCTAssertEqual(store.snapshot.openIssue?.status, .unavailable(.forbidden))
        XCTAssertEqual(store.snapshot.phase, .ready)
    }

    /// The rereads an access change starts belong to its scope from the moment it starts them.
    func testWorkAnAccessChangeStartsCannotOutliveALaterClose() async throws {
        try await passThrough { await store.quickJump("DEMO") }

        // Main-actor jobs run in order: the close runs right after the access change first
        // suspends, before anything it handed to other tasks.
        let change = Task { await store.accessChanged() }
        let close = Task { store.closeQuickJump() }
        await finish(close)
        await serve(until: { !self.store.snapshot.listLoading })
        await finish(change)

        XCTAssertNil(store.snapshot.quickJump)
    }

    func testARefusalDuringAnAccessChangeDropsItsRereads() async throws {
        try await passThrough { await store.open("issue-sub-101") }
        let change = Task { await store.accessChanged() }
        try await waitFor("list")
        XCTAssertTrue(service.pending.contains { $0.kind == "read" })

        service.release(kind: "list", .fail(.failure(.forbidden)))
        await eventually { self.store.snapshot.phase == .refused }
        service.release(kind: "read")
        await finish(change)

        XCTAssertEqual(store.snapshot.phase, .refused)
        XCTAssertTrue(store.snapshot.details.isEmpty)
        XCTAssertNil(store.snapshot.openIssue)
    }

    // MARK: Staleness and refusal

    func testASupersededListNeverApplies() async throws {
        let backlog = Task { await store.select(tab: .backlog) }
        try await waitFor("list")
        let active = Task { await store.select(tab: .active) }
        await eventually {
            self.service.release(kind: "catalogue")
            return self.service.pending.filter { $0.kind == "list" }.count == 2
        }
        let calls = service.pending.filter { $0.kind == "list" }

        service.release(calls[1].id)
        await finish(active)
        service.release(calls[0].id)
        await finish(backlog)

        let expected = try await service.base.listIssues(tab: .active, filters: IssueFilters())
        XCTAssertEqual(store.snapshot.tab, .active)
        XCTAssertEqual(store.snapshot.groups, expected.groups)
    }

    func testAPageSupersededByAFailedReloadCanBeRetried() async throws {
        let key = try XCTUnwrap(pagedGroup())
        let paging = Task { await store.loadMore(group: key) }
        try await waitFor("page")
        let reload = Task { await store.reload() }
        try await waitFor("list")
        service.release(kind: "list", .fail(.failure(.network)))
        service.release(kind: "page")
        await finish(reload)
        await finish(paging)

        XCTAssertEqual(store.snapshot.phase, .failed(.network))
        XCTAssertEqual(store.snapshot.groups.first { $0.key == key }?.more, .failed)
    }

    func testAnOlderReadNeverReplacesANewerRow() async throws {
        let open = Task { await store.open("issue-sub-101") }
        try await waitFor("read")
        service.base.simulateServerEdit(issueId: "issue-sub-101", title: "Newer title")
        try await passThrough { await store.reload() }
        let newer = try XCTUnwrap(store.snapshot.rows.first { $0.id == "issue-sub-101" })

        service.release(kind: "read")
        await finish(open)

        XCTAssertEqual(store.snapshot.rows.first { $0.id == "issue-sub-101" }, newer)
    }

    func testAnOlderReadAfterANewerListIsNotCachedButReread() async throws {
        let open = Task { await store.open("issue-sub-101") }
        try await waitFor("read")
        service.base.simulateServerEdit(issueId: "issue-sub-101", title: "Newer title")
        try await passThrough { await store.reload() }

        service.release(kind: "read")
        await finish(open)
        XCTAssertNil(store.snapshot.details["issue-sub-101"], "the older detail is not cached")

        try await waitFor("read")
        service.release(kind: "read")
        await eventually { self.store.snapshot.openDetail != nil }
        XCTAssertEqual(store.snapshot.openDetail?.fields.title, "Newer title")
    }

    func testAReadThatStaysOlderThanItsRowIsRereadOnceThenShown() async throws {
        service.setReadLag(1)
        service.setPassThrough(true)
        await store.open("issue-sub-101")
        await eventually { self.store.snapshot.openIssue?.status != .loading }
        try await Task.sleep(for: .milliseconds(50))
        service.setPassThrough(false)

        XCTAssertEqual(store.snapshot.openIssue?.status, .loaded, "it does not spin")
        XCTAssertEqual(service.requestCount, requestsAfterSetUp + 2, "one read and one reread")
    }

    /// The open P1 on #248: a superseded request's `forbidden` tore down the newer session.
    func testAForbiddenFromAnOldScopeNeverRefusesTheNewOne() async throws {
        for kind in ["list", "page", "search"] {
            try await setUp()
            let started: Task<Void, Never>
            switch kind {
            case "list": started = Task { await store.reload() }
            case "page": started = Task { await store.loadMore(group: try! XCTUnwrap(pagedGroup())) }
            default: started = Task { await store.quickJump("DEMO") }
            }
            try await waitFor(kind)
            let change = Task { await store.accessChanged() }
            service.release(kind: kind, .fail(.failure(.forbidden)))
            await finish(started)
            await serve(until: { !self.store.snapshot.listLoading })
            await finish(change)

            XCTAssertEqual(store.snapshot.phase, .ready, kind)
            XCTAssertNotNil(store.snapshot.catalogue, kind)
            XCTAssertFalse(store.snapshot.rows.isEmpty, kind)
        }
    }

    func testACurrentAccountForbiddenRefusesTheAccount() async throws {
        let paging = Task { await store.loadMore(group: try! XCTUnwrap(pagedGroup())) }
        try await waitFor("page")
        service.release(kind: "page", .fail(.failure(.forbidden)))
        await finish(paging)

        XCTAssertEqual(store.snapshot.phase, .refused)
        XCTAssertTrue(store.snapshot.rows.isEmpty)
        XCTAssertNil(store.snapshot.catalogue)
    }

    func testAnIssueLevelRefusalDropsOnlyThatIssue() async throws {
        let open = Task { await store.open("issue-sub-101") }
        try await waitFor("read")
        service.release(kind: "read", .fail(.failure(.forbidden)))
        await finish(open)

        XCTAssertEqual(store.snapshot.openIssue?.status, .unavailable(.forbidden))
        XCTAssertFalse(store.snapshot.rows.contains { $0.id == "issue-sub-101" })
        XCTAssertTrue(store.snapshot.rows.contains { $0.projectId == "project-sub" })
        XCTAssertEqual(store.snapshot.phase, .ready, "an issue-level refusal is not an account refusal")
    }

    // MARK: Revocation and ending

    func testARevokedAnswerReportsWithoutEndingTheStore() async throws {
        let paging = Task { await store.loadMore(group: try! XCTUnwrap(pagedGroup())) }
        try await waitFor("page")
        service.release(kind: "page", .fail(.failure(.deviceRevoked)))
        await finish(paging)

        XCTAssertEqual(revokedReports, 1)
        XCTAssertEqual(store.snapshot.phase, .ready, "only the session's identity check may end it")
        XCTAssertFalse(store.snapshot.rows.isEmpty)
    }

    func testAnEndedStoreSendsNothingAndNeverChanges() async throws {
        for decision in [GatedIssuesService.Decision.serve, .fail(.failure(.forbidden)), .fail(.failure(.deviceRevoked))] {
            try await setUp()
            let paging = Task { await store.loadMore(group: try! XCTUnwrap(pagedGroup())) }
            try await waitFor("page")
            store.end()
            let ended = store.snapshot
            service.release(kind: "page", decision)
            await finish(paging)

            XCTAssertEqual(store.snapshot, ended)
            XCTAssertEqual(ended.phase, .ended)
            XCTAssertEqual(revokedReports, 0)
        }
    }

    /// The service here does not refuse cancelled callers, so only the store's own guard keeps
    /// the debounced calls from being sent.
    func testEndingDuringADebouncedSearchAndQuickJumpSendsNothing() async throws {
        store = IssuesStore(service: service, drafts: DraftStore(), debounce: .milliseconds(100))
        try await select(.active)
        service.setChecksCancellation(false)
        let before = service.requestCount
        let search = Task { await store.search("DEMO-12") }
        let jump = Task { await store.quickJump("DEMO") }
        await Task.yield()
        store.end()
        await finish(search)
        await finish(jump)
        try await Task.sleep(for: .milliseconds(200))

        XCTAssertEqual(service.requestCount, before)
        XCTAssertEqual(store.snapshot.phase, .ended)
        await store.reload()
        await store.open("issue-sub-101")
        XCTAssertEqual(service.requestCount, before)
    }

    func testDetailCacheEvictsLeastRecentlyUsedAndNeverEvictsTheOpenIssue() async throws {
        let localService = GatedIssuesService(pageSize: 20)
        localService.setPassThrough(true)
        let bounded = IssuesStore(service: localService, drafts: DraftStore(), debounce: .zero, maxCachedDetails: 2)
        await bounded.select(tab: .all)
        let ids = bounded.snapshot.rows.prefix(3).map(\.id)
        XCTAssertEqual(ids.count, 3)

        await bounded.open(ids[0])
        await bounded.open(ids[1])
        XCTAssertEqual(Set(bounded.snapshot.details.keys), Set([ids[0], ids[1]]))

        // Re-opening ids[0] refreshes its recency so ids[1] is evicted next.
        await bounded.open(ids[0])
        await bounded.open(ids[2])
        XCTAssertEqual(bounded.snapshot.details.count, 2)
        XCTAssertNotNil(bounded.snapshot.details[ids[0]], "recently visited issue stays cached")
        XCTAssertNotNil(bounded.snapshot.details[ids[2]], "currently open issue stays cached")
        XCTAssertNil(bounded.snapshot.details[ids[1]], "least recently used issue was evicted")

        bounded.end()
        XCTAssertTrue(bounded.snapshot.details.isEmpty)
        XCTAssertTrue(bounded.snapshot.detailOrder.isEmpty)
    }

    // MARK: Helpers

    private func select(_ tab: IssueListTab) async throws {
        try await passThrough {
            await store.select(tab: tab)
            if store.snapshot.phase != .ready { await store.reload() }
        }
        XCTAssertEqual(store.snapshot.phase, .ready)
    }

    private func passThrough(_ work: () async throws -> Void) async rethrows {
        service.setPassThrough(true)
        defer { service.setPassThrough(false) }
        try await work()
    }

    private func pagedGroup() -> String? {
        store.snapshot.groups.first { [.available, .unread].contains($0.more) }?.key
    }

    /// Waits for a call of `kind`, serving the catalogue read that precedes a list read.
    private func waitFor(_ kind: String, file: StaticString = #filePath, line: UInt = #line) async throws {
        let arrived = await eventually {
            self.service.release(kind: "catalogue")
            return self.service.pending.contains { $0.kind == kind }
        }
        XCTAssertTrue(arrived, "no \(kind) call arrived", file: file, line: line)
    }

    /// Serves every call until `done` holds and no call has arrived for 20 ms.
    private func serve(
        until done: @escaping @MainActor () -> Bool,
        except held: Int? = nil,
        file: StaticString = #filePath,
        line: UInt = #line
    ) async {
        var quiet = 0
        for _ in 0..<3000 {
            let calls = service.pending.filter { $0.id != held }
            for call in calls { service.release(call.id) }
            quiet = calls.isEmpty && done() ? quiet + 1 : 0
            if quiet == 20 { return }
            try? await Task.sleep(for: .milliseconds(1))
        }
        XCTFail("did not settle", file: file, line: line)
    }
}

/// Waits, yielding the main actor, until `condition` holds.
@MainActor
@discardableResult
func eventually(_ condition: @MainActor () -> Bool) async -> Bool {
    for _ in 0..<2000 {
        if condition() { return true }
        try? await Task.sleep(for: .milliseconds(1))
    }
    return condition()
}

/// Awaits `task`, failing instead of hanging when it has not finished within `timeout`.
@MainActor
func finish(
    _ task: Task<Void, Never>,
    timeout: Duration = .seconds(5),
    file: StaticString = #filePath,
    line: UInt = #line
) async {
    let done = await withCheckedContinuation { (continuation: CheckedContinuation<Bool, Never>) in
        let once = Once(continuation)
        Task { await task.value; once.resume(true) }
        Task { try? await Task.sleep(for: timeout); once.resume(false) }
    }
    if !done { XCTFail("task did not finish within \(timeout)", file: file, line: line) }
}

private final class Once: @unchecked Sendable {
    private let lock = NSLock()
    private var continuation: CheckedContinuation<Bool, Never>?

    init(_ continuation: CheckedContinuation<Bool, Never>) {
        self.continuation = continuation
    }

    func resume(_ value: Bool) {
        let pending = lock.withLock { () -> CheckedContinuation<Bool, Never>? in
            defer { continuation = nil }
            return continuation
        }
        pending?.resume(returning: value)
    }
}
