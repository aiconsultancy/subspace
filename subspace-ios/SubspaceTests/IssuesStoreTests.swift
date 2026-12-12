import XCTest
@testable import Subspace

/// The read scenarios that broke the Issues view models, against the single owner. None needs a
/// guard at the call site: `IssuesStore.settle` decides for every request.
@MainActor
final class IssuesStoreTests: XCTestCase {
    private var service: GatedIssuesService!
    private var store: IssuesStore!
    private var revokedReports = 0

    override func setUp() async throws {
        service = GatedIssuesService(pageSize: 1)
        revokedReports = 0
        store = IssuesStore(service: service, debounce: .zero) { [unowned self] in
            self.revokedReports += 1
        }
        try await select(.all)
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
        await change.value
        XCTAssertFalse(store.snapshot.rows.isEmpty)
        XCTAssertFalse(store.snapshot.rows.contains { $0.projectId == "project-sub" })
        XCTAssertEqual(store.snapshot.catalogue?.projects.map(\.id), ["project-flt"])
    }

    func testAListFromBeforeAnAccessChangeNeverApplies() async throws {
        let old = Task { await store.reload() }
        try await waitFor("list")
        service.changeAccess(hiding: ["project-sub"])
        let change = Task { await store.accessChanged() }
        await eventually { self.service.pending.count == 2 }
        let before = store.snapshot

        service.release(service.pending[0].id)
        await old.value

        XCTAssertEqual(store.snapshot, before, "the old scope's list lands nowhere")
        await serve(until: { !self.store.snapshot.listLoading })
        await change.value
        XCTAssertFalse(store.snapshot.rows.contains { $0.projectId == "project-sub" })
    }

    func testAccessChangedDuringADetailReadDropsTheReadAndTheIssue() async throws {
        let open = Task { await store.open("issue-sub-101") }
        try await waitFor("read")
        service.changeAccess(hiding: ["project-sub"])
        let change = Task { await store.accessChanged() }
        service.release(kind: "read")
        await open.value
        await serve(until: { !self.store.snapshot.listLoading && self.store.snapshot.openIssue?.status != .loading })
        await change.value

        XCTAssertNil(store.snapshot.details["issue-sub-101"])
        XCTAssertEqual(store.snapshot.openIssue?.status, .unavailable(.forbidden))
        XCTAssertEqual(store.snapshot.phase, .ready)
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
        await active.value
        service.release(calls[0].id)
        await backlog.value

        let expected = try await service.base.listIssues(tab: .active, filters: IssueFilters())
        XCTAssertEqual(store.snapshot.tab, .active)
        XCTAssertEqual(store.snapshot.groups, expected.groups)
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
            await started.value
            await serve(until: { !self.store.snapshot.listLoading })
            await change.value

            XCTAssertEqual(store.snapshot.phase, .ready, kind)
            XCTAssertNotNil(store.snapshot.catalogue, kind)
            XCTAssertFalse(store.snapshot.rows.isEmpty, kind)
        }
    }

    func testACurrentAccountForbiddenRefusesTheAccount() async throws {
        let paging = Task { await store.loadMore(group: try! XCTUnwrap(pagedGroup())) }
        try await waitFor("page")
        service.release(kind: "page", .fail(.failure(.forbidden)))
        await paging.value

        XCTAssertEqual(store.snapshot.phase, .refused)
        XCTAssertTrue(store.snapshot.rows.isEmpty)
        XCTAssertNil(store.snapshot.catalogue)
    }

    func testAnIssueLevelRefusalDropsOnlyThatIssue() async throws {
        let open = Task { await store.open("issue-sub-101") }
        try await waitFor("read")
        service.release(kind: "read", .fail(.failure(.forbidden)))
        await open.value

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
        await paging.value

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
            await paging.value

            XCTAssertEqual(store.snapshot, ended)
            XCTAssertEqual(ended.phase, .ended)
            XCTAssertEqual(revokedReports, 0)
        }
    }

    func testEndingDuringADebouncedSearchAndQuickJumpSendsNothing() async throws {
        store = IssuesStore(service: service, debounce: .milliseconds(100))
        try await select(.active)
        let before = service.requestCount
        let search = Task { await store.search("DEMO-12") }
        let jump = Task { await store.quickJump("DEMO") }
        await Task.yield()
        store.end()
        await search.value
        await jump.value
        try await Task.sleep(for: .milliseconds(200))

        XCTAssertEqual(service.requestCount, before)
        XCTAssertEqual(store.snapshot.phase, .ended)
        await store.reload()
        await store.open("issue-sub-101")
        XCTAssertEqual(service.requestCount, before)
    }

    // MARK: Helpers

    private func select(_ tab: IssueListTab) async throws {
        service.setPassThrough(true)
        await store.select(tab: tab)
        if store.snapshot.phase != .ready { await store.reload() }
        service.setPassThrough(false)
        XCTAssertEqual(store.snapshot.phase, .ready)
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

    private func serve(until done: @escaping @MainActor () -> Bool) async {
        for _ in 0..<2000 {
            for call in service.pending { service.release(call.id) }
            if done(), service.pending.isEmpty { return }
            try? await Task.sleep(for: .milliseconds(1))
        }
        XCTFail("did not settle")
    }

    /// Waits, yielding the main actor, until `condition` holds.
    @discardableResult
    private func eventually(_ condition: @MainActor () -> Bool) async -> Bool {
        for _ in 0..<2000 {
            if condition() { return true }
            try? await Task.sleep(for: .milliseconds(1))
        }
        return condition()
    }
}
