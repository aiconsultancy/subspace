import XCTest
@testable import Subspace

/// Live events ask for a list reload; they never cancel one that is running. A burst reloads
/// once, after a wait the events do not extend, and the first load always completes.
@MainActor
final class IssuesStoreLiveReloadTests: XCTestCase {
    private let wait = Duration.milliseconds(250)
    private var service: GatedIssuesService!
    private var sleeper: GatedSleeper!
    private var store: IssuesStore!

    override func setUp() async throws {
        service = GatedIssuesService(pageSize: 20)
        sleeper = GatedSleeper()
        let sleeper = sleeper!
        store = IssuesStore(service: service, drafts: DraftStore(), debounce: wait, sleep: { try await sleeper.sleep(for: $0) })
        store.setForeground(true)
    }

    private func load() async {
        service.setPassThrough(true)
        await store.select(tab: .all)
        service.setPassThrough(false)
        await eventually { self.service.openSubscriptions.count == 1 }
    }

    /// An event for an issue the list does not show, as a create elsewhere sends.
    private func unlisted(_ number: Int, project: String = "DEMO") -> IssueLiveEvent {
        .issueChanged(IssueChangedEvent(projectKey: project, issueId: "elsewhere-\(number)", identifier: "\(project)-9\(number)", version: 1))
    }

    private var waits: Int { sleeper.pending.filter { $0 == wait }.count }

    func testABurstOfEventsReloadsOnceAfterAWaitTheyDoNotExtend() async throws {
        await load()
        let catalogues = service.calls("catalogue")
        for number in 0..<5 { service.send(unlisted(number)) }
        await eventually { self.waits == 1 }
        try await Task.sleep(for: .milliseconds(20))
        XCTAssertEqual(waits, 1, "the burst shares one wait")
        XCTAssertEqual(sleeper.durations.filter { $0 == wait }.count, 1, "later events do not restart it")

        sleeper.advance(wait)
        try await waitFor("list")
        service.release(kind: "list")
        await eventually { !self.store.snapshot.listLoading }
        XCTAssertEqual(service.calls("catalogue"), catalogues + 1)
    }

    func testAnEventDuringARunningReloadWaitsForItInsteadOfCancellingIt() async throws {
        await load()
        let reload = Task { await store.reload() }
        try await waitFor("list")
        let running = try XCTUnwrap(service.pending.first { $0.kind == "list" })

        service.send(unlisted(1))
        await eventually { self.waits == 1 }
        sleeper.advance(wait)
        try await Task.sleep(for: .milliseconds(20))
        XCTAssertEqual(service.pending.first { $0.kind == "list" }?.id, running.id, "the running read was not restarted")

        let catalogues = service.calls("catalogue")
        service.release(running.id)
        await finish(reload)
        XCTAssertEqual(store.snapshot.phase, .ready)
        try await waitFor("list")
        XCTAssertEqual(service.calls("catalogue"), catalogues + 1, "one trailing reload once it landed")
        service.release(kind: "list")
    }

    func testTheFirstLoadCompletesUnderASteadyStreamOfEvents() async throws {
        let first = Task { await store.select(tab: .all) }
        try await waitFor("list")
        await eventually { self.service.openSubscriptions.count == 1 }
        let running = try XCTUnwrap(service.pending.first { $0.kind == "list" })

        for number in 0..<5 {
            service.send(unlisted(number))
            try await Task.sleep(for: .milliseconds(5))
            sleeper.advance(wait)
        }
        XCTAssertEqual(service.pending.first { $0.kind == "list" }?.id, running.id)
        XCTAssertEqual(waits, 0, "nothing is reloaded for a list that has not landed")

        service.release(running.id)
        await finish(first)
        XCTAssertEqual(store.snapshot.phase, .ready)
        XCTAssertFalse(store.snapshot.listLoading)
        XCTAssertEqual(service.calls("catalogue"), 1)
    }

    func testAnAccessChangeOrTheEndDropsAWaitingReload() async throws {
        for ending in [false, true] {
            try await setUp()
            await load()
            service.send(unlisted(1))
            await eventually { self.waits == 1 }

            if ending {
                store.end()
            } else {
                service.setPassThrough(true)
                await store.accessChanged()
            }
            let catalogues = service.calls("catalogue")
            await eventually { self.waits == 0 }
            XCTAssertEqual(waits, 0, "the waiting reload was dropped (end: \(ending))")
            sleeper.advance(wait)
            try await Task.sleep(for: .milliseconds(20))
            XCTAssertEqual(service.calls("catalogue"), catalogues)
        }
    }

    func testEventsForAnotherProjectAreIgnoredWhenTheListShowsOne() async throws {
        await load()
        service.setPassThrough(true)
        var filters = store.snapshot.filters
        filters.projectScope = .project("SAMPLE")
        await store.setFilters(filters)
        if !sleeper.pending.isEmpty { sleeper.advance(wait) }
        await eventually { !self.store.snapshot.listLoading }
        let catalogues = service.calls("catalogue")

        service.send(unlisted(1, project: "DEMO"))
        try await Task.sleep(for: .milliseconds(20))

        XCTAssertEqual(waits, 0)
        XCTAssertEqual(service.calls("catalogue"), catalogues)
    }

    func testAnOpenIssueThatIsNotListedRegroupsWhenItChanges() async throws {
        await load()
        service.setPassThrough(true)
        await store.select(tab: .backlog)
        let outside = try await service.base.listIssues(tab: .all, filters: IssueFilters())
            .groups.flatMap(\.rows).first { row in !store.snapshot.rows.contains { $0.id == row.id } }
        let issue = try XCTUnwrap(outside)
        await store.open(issue.id)
        let catalogues = service.calls("catalogue")

        let moved = try XCTUnwrap(service.base.simulateServerEdit(issueId: issue.id, title: "Moved"))
        service.send(.issueChanged(IssueChangedEvent(
            projectKey: moved.fields.projectKey, issueId: moved.id, identifier: moved.fields.identifier, version: moved.fields.version
        )))
        await eventually { self.waits == 1 }
        sleeper.advance(wait)
        await eventually { self.service.calls("catalogue") == catalogues + 1 }

        XCTAssertEqual(service.calls("catalogue"), catalogues + 1, "the list was read again")
    }

    private func waitFor(_ kind: String, file: StaticString = #filePath, line: UInt = #line) async throws {
        let arrived = await eventually {
            self.service.release(kind: "catalogue")
            return self.service.pending.contains { $0.kind == kind }
        }
        XCTAssertTrue(arrived, "no \(kind) call arrived", file: file, line: line)
    }
}
