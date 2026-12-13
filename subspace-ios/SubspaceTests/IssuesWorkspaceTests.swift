import XCTest
@testable import Subspace

/// The list and Quick Jump as the workspace shows them from the store, and the session that owns
/// them.
@MainActor
final class IssuesWorkspaceTests: XCTestCase {
    private var service: FakeIssuesService!
    private var issues: IssuesWorkspaceModel!
    private var store: IssuesStore { issues.store }

    override func setUp() async throws {
        service = FakeIssuesService.sample(pageSize: 1)
        issues = IssuesWorkspaceModel(service: service, debounce: .zero)
        await store.select(tab: .all)
        if store.snapshot.phase != .ready { await store.reload() }
    }

    func testFiltersNarrowTheListAndAProjectThatIsGoneResetsTheScope() async throws {
        var filters = store.snapshot.filters
        filters.projectScope = .project("SAMPLE")
        await store.setFilters(filters)
        XCTAssertFalse(store.snapshot.rows.isEmpty)
        XCTAssertTrue(store.snapshot.rows.allSatisfy { $0.projectId == "project-flt" })

        filters.projectScope = .project("GONE")
        await store.setFilters(filters)
        XCTAssertEqual(store.snapshot.filters.projectScope, .allProjects)

        filters = store.snapshot.filters
        filters.assignedToMe = true
        filters.stateKind = .started
        await store.setFilters(filters)
        let me = try XCTUnwrap(store.snapshot.catalogue?.currentUser.userId)
        XCTAssertTrue(store.snapshot.rows.allSatisfy { $0.assignee?.userId == me && $0.state.kind == .started })

        filters.reset()
        await store.setFilters(filters)
        XCTAssertFalse(store.snapshot.filters.isActive)
    }

    func testAFoldedGroupLoadsItsFirstPageInPlace() async throws {
        let folded = try XCTUnwrap(store.snapshot.groups.first { $0.more == .unread })
        await store.loadMore(group: folded.key)

        let group = try XCTUnwrap(store.snapshot.groups.first { $0.key == folded.key })
        XCTAssertFalse(group.rows.isEmpty)
        XCTAssertNotEqual(group.more, .unread)
    }

    func testQuickJumpOffersLocalMatchesUntilTheServerAnswersWithAnExactIdentifierFirst() async throws {
        XCTAssertEqual(store.snapshot.quickJumpResults, store.snapshot.rows, "an empty query offers every row")

        await store.quickJump("demo-12")
        XCTAssertEqual(store.snapshot.quickJumpResults.first?.identifier, "DEMO-12")
        XCTAssertTrue(store.snapshot.quickJumpResults.allSatisfy {
            $0.identifier.localizedCaseInsensitiveContains("demo-12") || $0.title.localizedCaseInsensitiveContains("demo-12")
        })
        store.closeQuickJump()
        XCTAssertNil(store.snapshot.quickJump)
    }

    func testAFailedRefreshKeepsTheRowsUnderABannerAndAFailedFirstLoadReplacesTheList() async throws {
        service.setNextListFailure(.network)
        await store.reload()
        XCTAssertEqual(store.snapshot.offlineFailure, .offline)
        XCTAssertNil(store.snapshot.fullScreenFailure)
        XCTAssertFalse(store.snapshot.rows.isEmpty)

        service.setNextListFailure(.unknown)
        await store.reload()
        XCTAssertEqual(store.snapshot.readErrorFailure, .unknown)

        let fresh = IssuesWorkspaceModel(service: service, debounce: .zero)
        service.setNextListFailure(.unknown)
        await fresh.store.reload()
        XCTAssertEqual(fresh.store.snapshot.fullScreenFailure, .unknown)
    }

    func testTheDetailModelIsKeptPerIssueAndEndsWithTheSession() async throws {
        let detail = issues.detailModel(for: "issue-sub-101")
        XCTAssertTrue(issues.detailModel(for: "issue-sub-101") === detail, "resizing keeps the same model")

        issues.end()

        XCTAssertEqual(store.snapshot.phase, .ended)
        XCTAssertFalse(issues.detailModel(for: "issue-sub-101") === detail)
    }

    func testEndingThePairedSessionEndsItsIssues() throws {
        let session = PairedSession(
            id: UUID(), identity: pairingTestConfirmed(), active: true, channels: nil,
            issues: service, reportRevoked: {}
        )
        let issues = try XCTUnwrap(session.issues)

        session.shutdown()

        XCTAssertEqual(issues.store.snapshot.phase, .ended)
    }
}
