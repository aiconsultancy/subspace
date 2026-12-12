import XCTest
@testable import Issues

/// The trickiest `IssuesTests.swift` scenarios, ported to the single owner. None of these needs
/// a guard at the call site: `IssuesStore.perform` decides for every request.
@MainActor
final class IssuesStoreTests: XCTestCase {
    private var service: GatedIssuesService!
    private var drafts: DraftStore!
    private var store: IssuesStore!
    private var revokedReports = 0

    override func setUp() async throws {
        service = GatedIssuesService(pageSize: 1)
        drafts = DraftStore()
        revokedReports = 0
        store = IssuesStore(service: service, drafts: drafts, debounce: .zero) { [unowned self] in
            self.revokedReports += 1
        }
        try await select(.all)
    }

    // MARK: accessChanged during an in-flight load

    func testAccessChangedDuringInFlightLoadNeverShowsTheOldScopesRows() async throws {
        let old = Task { await store.reload() }
        try await waitFor("list")
        service.changeAccess(hiding: ["project-sub"])
        let change = Task { await store.handle(.accessChanged) }
        let cleared = await eventually { self.store.snapshot.rows.isEmpty }
        XCTAssertTrue(cleared, "access change clears cached rows at once")
        service.release(kind: "list")
        await old.value
        await serve(until: { self.store.snapshot.phase == .ready && !self.store.snapshot.listLoading })
        await change.value
        XCTAssertFalse(store.snapshot.rows.isEmpty)
        XCTAssertFalse(store.snapshot.rows.contains { $0.projectId == "project-sub" })
        XCTAssertEqual(store.snapshot.catalogue?.projects.map(\.id), ["project-flt"])
    }

    /// The open P1 on #248 and the parked follow-up `18e150541`: a superseded request's
    /// `forbidden` tore down the newer session. Here it cannot, for any request kind.
    func testSupersededForbiddenFromAnOldScopeNeverRefusesTheNewOne() async throws {
        for kind in ["list", "page", "search"] {
            try await setUp()
            let started: Task<Void, Never>
            switch kind {
            case "list": started = Task { await store.reload() }
            case "page": started = Task { await store.loadMore(group: try! XCTUnwrap(pagedGroup())) }
            default: started = Task { await store.quickJump("DEMO") }
            }
            try await waitFor(kind)
            let change = Task { await store.handle(.accessChanged) }
            service.release(kind: kind, .fail(.failure(.forbidden)))
            await started.value
            await serve(until: { self.store.snapshot.phase == .ready && !self.store.snapshot.listLoading })
            await change.value
            XCTAssertEqual(store.snapshot.phase, .ready, kind)
            XCTAssertNotNil(store.snapshot.catalogue, kind)
            XCTAssertFalse(store.snapshot.rows.isEmpty, kind)
        }
    }

    func testCurrentScopeForbiddenStillRefusesTheAccount() async throws {
        let paging = Task { await store.loadMore(group: try! XCTUnwrap(pagedGroup())) }
        try await waitFor("page")
        service.release(kind: "page", .fail(.failure(.forbidden)))
        await paging.value
        XCTAssertEqual(store.snapshot.phase, .refused)
        XCTAssertTrue(store.snapshot.rows.isEmpty)
        XCTAssertNil(store.snapshot.catalogue)
    }

    // MARK: A refused write keeps drafts

    func testRefusedWriteKeepsDraftsAndDropsOnlyThatIssue() async throws {
        try await openIssue("issue-sub-101")
        drafts["issue-sub-101"] = .init(title: "Unsent title", description: "Unsent body")
        let save = Task { await store.save("issue-sub-101") }
        try await waitFor("write")
        service.release(kind: "write", .fail(.failure(.forbidden)))
        await save.value
        XCTAssertNil(store.snapshot.openDetail)
        XCTAssertEqual(store.snapshot.openIssue?.status, .unavailable(.forbidden))
        XCTAssertFalse(store.snapshot.rows.contains { $0.id == "issue-sub-101" })
        XCTAssertEqual(store.snapshot.phase, .ready, "an issue-level refusal is not an account refusal")
        XCTAssertEqual(drafts["issue-sub-101"]?.title, "Unsent title")
        XCTAssertEqual(drafts["issue-sub-101"]?.description, "Unsent body")
    }

    func testStaleVersionWithoutPayloadRereadsAndKeepsDrafts() async throws {
        try await openIssue("issue-sub-101")
        drafts["issue-sub-101"] = .init(title: "Mine")
        service.base.simulateServerEdit(issueId: "issue-sub-101", title: "Theirs")
        let save = Task { await store.save("issue-sub-101") }
        try await waitFor("write")
        service.release(kind: "write", .fail(.staleVersion(latest: nil)))
        await save.value
        try await waitFor("read")
        service.release(kind: "read")
        let reread = await eventually { self.store.snapshot.openDetail?.fields.title == "Theirs" }
        XCTAssertTrue(reread)
        XCTAssertNotNil(store.snapshot.openIssue?.notice)
        XCTAssertEqual(drafts["issue-sub-101"]?.title, "Mine")
    }

    func testAccessChangedDuringWriteDropsTheResponseButClearsTheConfirmedDraft() async throws {
        try await openIssue("issue-sub-101")
        drafts["issue-sub-101"] = .init(title: "Saved before access changed")
        let save = Task { await store.save("issue-sub-101") }
        try await waitFor("write")
        service.changeAccess(hiding: ["project-sub"])
        let change = Task { await store.handle(.accessChanged) }
        service.release(kind: "write")
        await save.value
        await serve(until: { self.store.snapshot.phase == .ready && self.store.snapshot.openIssue?.status != .loading })
        await change.value
        XCTAssertNil(store.snapshot.openDetail, "the write landed in the old scope only")
        XCTAssertEqual(store.snapshot.openIssue?.status, .unavailable(.forbidden))
        XCTAssertNil(drafts["issue-sub-101"], "the server confirmed the text, so it is no longer unsent")
    }

    func testAccessChangedDuringDetailReadDropsTheRead() async throws {
        let open = Task { await store.open("issue-sub-101") }
        try await waitFor("read")
        service.changeAccess(hiding: ["project-sub"])
        let change = Task { await store.handle(.accessChanged) }
        service.release(kind: "read")
        await open.value
        await serve(until: { self.store.snapshot.phase == .ready && self.store.snapshot.openIssue?.status != .loading })
        await change.value
        XCTAssertNil(store.snapshot.details["issue-sub-101"])
        XCTAssertEqual(store.snapshot.openIssue?.status, .unavailable(.forbidden))
    }

    // MARK: Revocation during paging, Quick Jump and create

    func testRevocationAnsweredDuringPagingEndsTheStore() async throws {
        let paging = Task { await store.loadMore(group: try! XCTUnwrap(pagedGroup())) }
        try await waitFor("page")
        service.release(kind: "page", .fail(.failure(.deviceRevoked)))
        await paging.value
        XCTAssertEqual(store.snapshot.phase, .ended(.deviceRevoked))
        XCTAssertEqual(revokedReports, 1)
    }

    /// Port of the parked `testRevocationDuringInFlightPageLoadKeepsDeviceRevokedStatus`.
    func testPageAnsweringAfterRevocationChangesNothing() async throws {
        for decision in [GatedIssuesService.Decision.serve, .fail(.failure(.forbidden))] {
            try await setUp()
            let paging = Task { await store.loadMore(group: try! XCTUnwrap(pagedGroup())) }
            try await waitFor("page")
            store.end(.deviceRevoked)
            let ended = store.snapshot
            service.release(kind: "page", decision)
            await paging.value
            XCTAssertEqual(store.snapshot, ended)
        }
    }

    /// Port of `testHandleDeviceRevokedCancelsPendingSearchWithoutAPICall`, with real debounce.
    func testRevocationDuringDebouncedSearchAndQuickJumpSendsNothing() async throws {
        store = IssuesStore(service: service, drafts: drafts, debounce: .milliseconds(100))
        try await select(.active)
        let before = service.requestCount
        let search = Task { await store.search("DEMO-12") }
        let jump = Task { await store.quickJump("DEMO") }
        await Task.yield()
        store.end(.deviceRevoked)
        await search.value
        await jump.value
        try await Task.sleep(for: .milliseconds(200))
        XCTAssertEqual(service.requestCount, before)
        XCTAssertEqual(store.snapshot.phase, .ended(.deviceRevoked))
        XCTAssertNil(store.snapshot.quickJump)
    }

    func testRevocationDuringCreateDropsTheCreatedIssue() async throws {
        let session = AppSession(debounce: .zero) { _ in self.service }
        session.identityChanged("alice")
        let paired = try XCTUnwrap(session.paired)
        service.setPassThrough(true)
        await paired.issues.reload()
        service.setPassThrough(false)
        paired.drafts.newIssueTitle = "In-flight create"
        let create = Task { await paired.issues.create(in: "project-sub") }
        try await waitFor("create")
        session.identityChanged(nil, reason: .deviceRevoked)
        let ended = paired.issues.snapshot
        service.release(kind: "create")
        await create.value
        XCTAssertEqual(paired.issues.snapshot, ended)
        XCTAssertEqual(ended.phase, .ended(.deviceRevoked))
        XCTAssertTrue(paired.drafts.newIssueTitle.isEmpty, "revocation clears drafts (REQ-09)")
    }

    // MARK: Helpers

    private func select(_ tab: IssueListTab) async throws {
        service.setPassThrough(true)
        await store.select(tab: tab)
        if store.snapshot.tab == tab, store.snapshot.phase != .ready { await store.reload() }
        service.setPassThrough(false)
        XCTAssertEqual(store.snapshot.phase, .ready)
    }

    private func openIssue(_ id: String) async throws {
        service.setPassThrough(true)
        await store.open(id)
        service.setPassThrough(false)
        XCTAssertNotNil(store.snapshot.openDetail)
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
}
