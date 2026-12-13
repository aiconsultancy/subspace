import XCTest
@testable import Subspace

/// Live updates belong to the store: one subscription per access scope while the app is in the
/// foreground, following that scope's projects. No view task owns them.
@MainActor
final class IssuesStoreLiveTests: XCTestCase {
    private var service: GatedIssuesService!
    private var store: IssuesStore!

    override func setUp() async throws {
        service = GatedIssuesService()
        store = IssuesStore(service: service, drafts: DraftStore(), debounce: .zero)
        service.setPassThrough(true)
        await store.select(tab: .all)
        await store.open("issue-sub-101")
        service.setPassThrough(false)
        store.setForeground(true)
        await eventually { !self.service.openSubscriptions.isEmpty }
    }

    private var keys: [String] {
        (store.snapshot.catalogue?.projects.map(\.key) ?? []).sorted()
    }

    func testTheScopesSubscriptionFollowsItsProjectsAcrossAnAccessChange() async throws {
        XCTAssertEqual(service.openSubscriptions, [keys])
        let shown = store.snapshot.rows
        service.changeAccess(hiding: ["project-sub"])

        service.send(.accessChanged)
        try await waitFor("list")
        XCTAssertEqual(store.snapshot.rows, shown, "rows stay until the reload lands")
        XCTAssertTrue(service.openSubscriptions.isEmpty, "the old scope's subscription ends with it")
        await serve(until: { !self.service.openSubscriptions.isEmpty })

        XCTAssertFalse(store.snapshot.rows.contains { $0.projectId == "project-sub" })
        XCTAssertEqual(service.openSubscriptions, [["SAMPLE"]], "one subscription, for the new scope's projects")
    }

    func testAResyncReloadsTheListAndTheOpenIssueOverTheSameSubscription() async throws {
        service.send(.resyncRequired)
        try await waitFor("list")
        await eventually { self.service.pending.contains { $0.kind == "read" } }
        XCTAssertTrue(service.pending.contains { $0.kind == "read" })
        await serve(until: { !self.store.snapshot.listLoading })

        XCTAssertEqual(service.allSubscriptions.count, 1, "an unchanged scope keeps its subscription")
    }

    func testAnIssueChangeRereadsAShownIssueOnlyWhenItIsNewer() async throws {
        let cached = try XCTUnwrap(store.snapshot.details["issue-sub-101"])
        service.send(.issueChanged(change(cached, version: cached.fields.version)))
        try await Task.sleep(for: .milliseconds(50))
        XCTAssertTrue(service.pending.isEmpty, "nothing newer to read")

        service.base.simulateServerEdit(issueId: "issue-sub-101", title: "Changed elsewhere")
        service.send(.issueChanged(change(cached, version: cached.fields.version + 1)))
        try await waitFor("read")
        service.release(kind: "read")
        await eventually { self.store.snapshot.openDetail?.fields.title == "Changed elsewhere" }

        XCTAssertEqual(store.snapshot.openDetail?.fields.title, "Changed elsewhere")
        XCTAssertEqual(store.snapshot.rows.first { $0.id == "issue-sub-101" }?.title, "Changed elsewhere")
    }

    /// Cancelling a task that awaits the store's reload, as a view's task might, leaves the reload
    /// running: the store owns it.
    func testCancellingATaskAwaitingTheReloadNeverStopsIt() async throws {
        let caller = Task { await store.reload() }
        try await waitFor("list")
        caller.cancel()
        service.release(kind: "list")
        await finish(caller)

        XCTAssertEqual(store.snapshot.phase, .ready)
        XCTAssertFalse(store.snapshot.listLoading)
    }

    func testAStreamTheServerEndsIsFollowedByACatchUpAndANewSubscription() async throws {
        service.finishStreams()
        try await waitFor("list")
        await serve(until: { !self.service.openSubscriptions.isEmpty })

        XCTAssertEqual(service.allSubscriptions.count, 2)
        XCTAssertEqual(service.openSubscriptions, [keys])
    }

    func testAnEventThatArrivesAfterTheSubscriptionStoppedIsDropped() async throws {
        // Let the subscription wait for its next event, so the send hands it straight over.
        try await Task.sleep(for: .milliseconds(20))
        let lists = service.calls("catalogue")
        service.send(.resyncRequired)
        store.setForeground(false)
        try await Task.sleep(for: .milliseconds(50))

        XCTAssertEqual(service.calls("catalogue"), lists, "the stopped subscription's event changed nothing")
    }

    func testAnAccessChangeSwapsTheScopeBeforeTheNextEvent() async throws {
        try await Task.sleep(for: .milliseconds(20))
        let lists = service.calls("catalogue")
        service.send(.accessChanged)
        service.send(.resyncRequired)
        try await waitFor("list")
        try await Task.sleep(for: .milliseconds(50))

        XCTAssertEqual(service.calls("catalogue"), lists + 1, "the resync belonged to the old scope's subscription")
        await serve(until: { !self.store.snapshot.listLoading })
    }

    func testThePairedSessionDrivesTheSubscriptionWithNoViewMounted() async throws {
        let service = GatedIssuesService()
        service.setPassThrough(true)
        let session = PairedSession(
            id: UUID(), identity: pairingTestConfirmed(), active: true, channels: nil, issues: service, reportRevoked: {}
        )
        let store = try XCTUnwrap(session.issues)
        await store.reload()
        await eventually { service.openSubscriptions.count == 1 }
        XCTAssertEqual(service.openSubscriptions.count, 1, "the session's active state reaches the store")

        session.scenePhaseChanged(.inactive)
        try await Task.sleep(for: .milliseconds(20))
        XCTAssertEqual(service.openSubscriptions.count, 1, "Control Centre changes nothing")

        session.scenePhaseChanged(.background)
        await eventually { service.openSubscriptions.isEmpty }
        XCTAssertTrue(service.openSubscriptions.isEmpty)

        let lists = service.calls("list")
        session.scenePhaseChanged(.active)
        await eventually { service.openSubscriptions.count == 1 }
        XCTAssertEqual(service.calls("list"), lists + 1, "the return catches up")
        session.shutdown()
    }

    func testTheBackgroundEndsTheSubscriptionAndTheForegroundCatchesUp() async throws {
        store.setForeground(false)
        await eventually { self.service.openSubscriptions.isEmpty }
        XCTAssertTrue(service.openSubscriptions.isEmpty)

        service.base.simulateServerEdit(issueId: "issue-sub-101", title: "Changed while away")
        store.setForeground(true)
        try await waitFor("list")
        await serve(until: { !self.service.openSubscriptions.isEmpty && self.store.snapshot.openDetail?.fields.title == "Changed while away" })

        XCTAssertEqual(store.snapshot.openDetail?.fields.title, "Changed while away")
        XCTAssertEqual(service.openSubscriptions, [keys])
    }

    func testEndingTheStoreEndsItsSubscription() async throws {
        service.send(.resyncRequired)
        try await waitFor("list")
        await serve(until: { !self.store.snapshot.listLoading })

        store.end()
        await eventually { self.service.openSubscriptions.isEmpty }

        XCTAssertTrue(service.openSubscriptions.isEmpty)
        service.send(.resyncRequired)
        try await Task.sleep(for: .milliseconds(50))
        XCTAssertTrue(service.pending.isEmpty)
    }

    // MARK: Helpers

    private func change(_ detail: IssueDetail, version: Int64) -> IssueChangedEvent {
        IssueChangedEvent(
            projectKey: detail.fields.projectKey, issueId: detail.id, identifier: detail.fields.identifier,
            parentIdentifier: nil, version: version, action: "updated"
        )
    }

    private func waitFor(_ kind: String, file: StaticString = #filePath, line: UInt = #line) async throws {
        let arrived = await eventually {
            self.service.release(kind: "catalogue")
            return self.service.pending.contains { $0.kind == kind }
        }
        XCTAssertTrue(arrived, "no \(kind) call arrived", file: file, line: line)
    }

    private func serve(until done: @escaping @MainActor () -> Bool, file: StaticString = #filePath, line: UInt = #line) async {
        var quiet = 0
        for _ in 0..<3000 {
            let calls = service.pending
            for call in calls { service.release(call.id) }
            quiet = calls.isEmpty && done() ? quiet + 1 : 0
            if quiet == 20 { return }
            try? await Task.sleep(for: .milliseconds(1))
        }
        XCTFail("did not settle", file: file, line: line)
    }
}
