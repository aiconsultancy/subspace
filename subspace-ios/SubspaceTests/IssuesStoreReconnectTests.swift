import XCTest
@testable import Subspace

/// The store owns reconnection: a stream the server ends or refuses is subscribed again after a
/// growing, jittered delay, with one catch-up per attempt.
@MainActor
final class IssuesStoreReconnectTests: XCTestCase {
    private var service: GatedIssuesService!
    private var sleeper: GatedSleeper!
    private var store: IssuesStore!

    override func setUp() async throws {
        service = GatedIssuesService()
        sleeper = GatedSleeper()
        store = makeStore(service)
        service.setPassThrough(true)
        await store.select(tab: .all)
    }

    private func makeStore(_ service: GatedIssuesService) -> IssuesStore {
        let sleeper = sleeper!
        return IssuesStore(service: service, drafts: DraftStore(), debounce: .zero, sleep: { try await sleeper.sleep(for: $0) })
    }

    /// The reconnect delays waiting now, leaving out the timer that marks a stream as stable.
    private var backoffs: [Duration] { sleeper.pending.filter { $0 != IssuesStore.stableStream } }

    func testAStreamThatKeepsEndingAtOnceWaitsLongerEachTimeWithOneCatchUpPerAttempt() async throws {
        service.setEndsStreamsAtOnce(true)
        store.setForeground(true)
        var delays: [Duration] = []
        for attempt in 0..<6 {
            let waiting = await eventually { self.backoffs.count == 1 }
            XCTAssertTrue(waiting, "attempt \(attempt) waits before reconnecting")
            guard let delay = backoffs.first else { return }
            delays.append(delay)
            let catalogues = service.calls("catalogue")
            let subscriptions = service.allSubscriptions.count
            try await Task.sleep(for: .milliseconds(20))
            XCTAssertEqual(service.calls("catalogue"), catalogues, "nothing is sent while it waits")

            sleeper.advance(delay)
            // The catch-up runs in a task of its own, so its read can come after the subscription.
            await eventually {
                self.service.allSubscriptions.count == subscriptions + 1 && self.service.calls("catalogue") > catalogues
            }
            XCTAssertEqual(service.calls("catalogue"), catalogues + 1, "one catch-up per attempt")
        }
        for (earlier, later) in zip(delays, delays.dropFirst()) {
            XCTAssertGreaterThan(later, earlier)
        }
        XCTAssertEqual(service.allSubscriptions.count, 7, "one subscription per attempt, and no more")
    }

    func testAStreamThatStaysOpenResetsTheBackoff() async throws {
        service.setEndsStreamsAtOnce(true)
        store.setForeground(true)
        var last = Duration.zero
        for _ in 0..<3 {
            await eventually { self.backoffs.count == 1 }
            last = try XCTUnwrap(backoffs.first)
            let subscriptions = service.allSubscriptions.count
            sleeper.advance(last)
            await eventually { self.service.allSubscriptions.count == subscriptions + 1 }
        }
        // The third reconnect stays open long enough to count as stable.
        service.setEndsStreamsAtOnce(false)
        await eventually { self.backoffs.count == 1 }
        let subscriptions = service.allSubscriptions.count
        sleeper.advance(try XCTUnwrap(backoffs.first))
        await eventually { self.service.openSubscriptions.count == 1 && self.service.allSubscriptions.count == subscriptions + 1 }
        await eventually { self.sleeper.pending.contains(IssuesStore.stableStream) }
        sleeper.advance(IssuesStore.stableStream)
        try await Task.sleep(for: .milliseconds(20))

        service.finishStreams()
        await eventually { self.backoffs.count == 1 }
        let fresh = try XCTUnwrap(backoffs.first)
        XCTAssertLessThan(fresh, last, "the backoff starts again from its first step")
        XCTAssertLessThanOrEqual(fresh, IssuesStore.firstReconnect)
    }

    func testAStreamThatDeliversAnEventResetsTheBackoff() async throws {
        service.setEndsStreamsAtOnce(true)
        store.setForeground(true)
        await eventually { self.backoffs.count == 1 }
        var subscriptions = service.allSubscriptions.count
        sleeper.advance(try XCTUnwrap(backoffs.first))
        await eventually { self.service.allSubscriptions.count == subscriptions + 1 }
        await eventually { self.backoffs.count == 1 }
        let second = try XCTUnwrap(backoffs.first)

        service.setEndsStreamsAtOnce(false)
        subscriptions = service.allSubscriptions.count
        sleeper.advance(second)
        await eventually { self.service.openSubscriptions.count == 1 && self.service.allSubscriptions.count == subscriptions + 1 }
        service.send(.issueChanged(IssueChangedEvent(projectKey: "DEMO", issueId: "issue-sub-101", identifier: "DEMO-12", version: 0)))
        try await Task.sleep(for: .milliseconds(20))
        service.finishStreams()

        await eventually { self.backoffs.count == 1 }
        XCTAssertLessThanOrEqual(try XCTUnwrap(backoffs.first), IssuesStore.firstReconnect)
    }

    func testNoProjectsOrMoreThan64AreNoLiveUpdatesButTheForegroundStillCatchesUp() async throws {
        let person = IssuePerson(userId: "user-alex", displayName: "alex@example.com")
        let many = (0..<65).map {
            IssueProject(id: "project-\($0)", key: "P\($0)", name: "Project \($0)", defaultStateId: "todo", canEditWork: true)
        }
        for projects in [[], many] {
            let service = GatedIssuesService(base: FakeIssuesService(
                projects: projects, people: [person], currentUser: person, issues: []
            ))
            service.setPassThrough(true)
            let store = makeStore(service)
            await store.reload()
            store.setForeground(true)
            try await Task.sleep(for: .milliseconds(20))
            XCTAssertTrue(service.allSubscriptions.isEmpty, "\(projects.count) projects")

            store.setForeground(false)
            let catalogues = service.calls("catalogue")
            store.setForeground(true)
            await eventually { service.calls("catalogue") == catalogues + 1 }
            XCTAssertEqual(service.calls("catalogue"), catalogues + 1, "the return still catches up")
            XCTAssertTrue(service.allSubscriptions.isEmpty)
            store.end()
        }
    }
}
