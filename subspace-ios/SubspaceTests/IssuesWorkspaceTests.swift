import XCTest
@testable import Subspace

/// The list and Quick Jump as the workspace shows them from the store, and the session that owns
/// them.
@MainActor
final class IssuesWorkspaceTests: XCTestCase {
    private var service: FakeIssuesService!
    private var store: IssuesStore!

    override func setUp() async throws {
        service = FakeIssuesService.sample(pageSize: 1)
        store = IssuesStore(service: service, drafts: DraftStore(), debounce: .zero)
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
        XCTAssertFalse(store.snapshot.rows.isEmpty)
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

        let fresh = IssuesStore(service: service, drafts: DraftStore(), debounce: .zero)
        service.setNextListFailure(.unknown)
        await fresh.reload()
        XCTAssertEqual(fresh.snapshot.fullScreenFailure, .unknown)
    }

    func testQuickJumpNeverOffersTheLastQuerysMatchesForANewOne() async throws {
        let gated = GatedIssuesService()
        let store = IssuesStore(service: gated, drafts: DraftStore(), debounce: .zero)
        gated.setPassThrough(true)
        await store.select(tab: .all)
        await store.quickJump("SAMPLE")
        gated.setPassThrough(false)
        XCTAssertTrue(store.snapshot.quickJumpResults.contains { $0.identifier.hasPrefix("SAMPLE") })

        let next = Task { await store.quickJump("DEMO-12") }
        await eventually { gated.pending.contains { $0.kind == "search" } }

        XCTAssertFalse(store.snapshot.quickJumpResults.contains { $0.identifier.hasPrefix("SAMPLE") })
        XCTAssertEqual(store.snapshot.quickJumpResults.first?.identifier, "DEMO-12", "Return opens the issue asked for")
        gated.release(kind: "search")
        await finish(next)
    }

    func testAConfirmedStateChangeMovesTheRowToItsNewGroup() async throws {
        await store.select(tab: .active)
        let row = try XCTUnwrap(store.snapshot.rows.first { $0.projectId == "project-sub" })
        let done = try XCTUnwrap(store.snapshot.catalogue?.projects.first { $0.id == row.projectId }?
            .states.first { $0.kind == .completed })
        await store.open(row.id)

        await store.changeState(row.id, to: done.id)

        XCTAssertEqual(store.snapshot.openDetail?.fields.state.id, done.id)
        XCTAssertFalse(store.snapshot.rows.contains { $0.id == row.id }, "Done is not in Active")
        XCTAssertTrue(store.snapshot.groups.allSatisfy { group in group.rows.allSatisfy { $0.state.kind == group.kind } })
    }

    func testACreateLeavesTheOpenIssueAlone() async throws {
        await store.open("issue-sub-101")
        store.drafts.newIssue = .init(title: "Made here", description: "")

        await store.create(in: "project-flt")

        XCTAssertEqual(store.snapshot.openIssue?.id, "issue-sub-101", "the split view's selection keeps its issue")
        XCTAssertNotNil(store.snapshot.created)
    }

    func testACreatedIssueOpensWhenItsProjectIsVisibleAndNeverOverAnEndedStore() async throws {
        store.drafts.newIssue = .init(title: "Made here", description: "")
        await store.create(in: "project-flt")
        let created = try XCTUnwrap(store.snapshot.created)
        XCTAssertEqual(IssuesWorkspaceView.outcome(of: created, in: store.snapshot), .open)

        // An access change during the create leaves the new issue out of the cache, not out of sight.
        await store.accessChanged()
        XCTAssertEqual(IssuesWorkspaceView.outcome(of: created, in: store.snapshot), .open)

        let hidden = IssuesSnapshot.CreatedIssue(id: "elsewhere", identifier: "X-1", projectId: "project-gone")
        XCTAssertEqual(IssuesWorkspaceView.outcome(of: hidden, in: store.snapshot), .outOfSight)

        store.end()
        XCTAssertEqual(IssuesWorkspaceView.outcome(of: created, in: store.snapshot), .nothing)
    }

    func testTheSelectionClearsForARevokedDevice() async throws {
        await store.open("issue-sub-101")
        service.setNextReadFailure(.deviceRevoked)
        await store.open("issue-sub-101")

        XCTAssertNil(IssuesWorkspaceView.selection("issue-sub-101", in: store.snapshot))
    }

    func testSheetsCloseWhenTheAccountIsRefusedOrTheStoreEnds() async throws {
        XCTAssertTrue(IssuesWorkspaceView.sheetsMayStayOpen(in: store.snapshot))
        service.setNextListFailure(.forbidden)
        await store.reload()
        XCTAssertFalse(IssuesWorkspaceView.sheetsMayStayOpen(in: store.snapshot))
        store.end()
        XCTAssertFalse(IssuesWorkspaceView.sheetsMayStayOpen(in: store.snapshot))
    }

    func testTheCreateSheetKeepsAProjectItCanCreateIn() async throws {
        let editable = store.snapshot.editableProjects
        let first = try XCTUnwrap(editable.first)
        XCTAssertEqual(IssueCreateSheet.project(first.id, among: editable), first.id)
        XCTAssertEqual(IssueCreateSheet.project("project-gone", among: editable), first.id)
        XCTAssertEqual(IssueCreateSheet.project("project-gone", among: []), "")
    }

    func testAReadOnlyProjectStillLetsTheMemberDiscardAnEdit() {
        XCTAssertEqual(IssueDetailView.editorControl(hasEdit: false, canEdit: true), .edit)
        XCTAssertEqual(IssueDetailView.editorControl(hasEdit: true, canEdit: true), .editing)
        XCTAssertEqual(IssueDetailView.editorControl(hasEdit: true, canEdit: false), .discardOnly)
        XCTAssertEqual(IssueDetailView.editorControl(hasEdit: false, canEdit: false), .none)
    }

    func testTheSelectionClearsWhenTheIssueOrTheAccountIsLostOrTheStoreEnds() async throws {
        await store.open("issue-sub-101")
        XCTAssertEqual(IssuesWorkspaceView.selection("issue-sub-101", in: store.snapshot), "issue-sub-101")

        service.setNextReadFailure(.forbidden)
        await store.open("issue-sub-101")
        XCTAssertNil(IssuesWorkspaceView.selection("issue-sub-101", in: store.snapshot), "an issue lost to access")

        store.end()
        XCTAssertTrue(store.snapshot.hasEnded)
        XCTAssertNil(IssuesWorkspaceView.selection("issue-sub-102", in: store.snapshot))
    }

    func testANoticeCanBeDismissedAndAReadOnlyProjectOffersNoEditing() async throws {
        let drafts = DraftStore()
        let store = IssuesStore(service: service, drafts: drafts, debounce: .zero)
        await store.select(tab: .all)
        await store.open("issue-sub-101")
        let detail = try XCTUnwrap(store.snapshot.openDetail)
        XCTAssertTrue(store.snapshot.canEdit(detail))
        drafts.beginEditing(detail)
        drafts.edits[detail.id]?.title = ""
        await store.save(detail.id)
        XCTAssertNotNil(store.snapshot.openIssue?.notice)
        store.dismissNotice(detail.id)
        XCTAssertNil(store.snapshot.openIssue?.notice)

        let readOnly = IssueProject(id: "project-ro", key: "RO", name: "Read Only", defaultStateId: "ro-todo", canEditWork: false)
        let person = IssuePerson(userId: "user-alex", displayName: "alex@example.com")
        let issue = IssueDetail(fields: IssueListItem(
            id: "issue-ro-1", identifier: "RO-1", projectId: "project-ro", projectKey: "RO", title: "Read-only issue",
            state: IssueStateSummary(id: "ro-todo", name: "Todo", kind: .unstarted)
        ))
        let roStore = IssuesStore(
            service: FakeIssuesService(projects: [readOnly], people: [person], currentUser: person, issues: [issue]),
            drafts: DraftStore(), debounce: .zero
        )
        await roStore.reload()
        await roStore.open(issue.id)
        XCTAssertFalse(roStore.snapshot.canEdit(try XCTUnwrap(roStore.snapshot.openDetail)))
        XCTAssertTrue(roStore.snapshot.editableProjects.isEmpty)
        XCTAssertFalse(IssuesStore(service: service, drafts: DraftStore()).snapshot.canEdit(detail), "nothing is editable before the catalogue loads")
    }

    func testAConflictTheFixtureSimulatesNeedsResolutionBeforeSaving() async throws {
        let drafts = DraftStore()
        let store = IssuesStore(service: service, drafts: drafts, debounce: .zero)
        await store.select(tab: .all)
        await store.open("issue-sub-101")
        drafts.beginEditing(try XCTUnwrap(store.snapshot.openDetail))
        drafts.edits["issue-sub-101"]?.title = "Mine"
        service.simulateConflictOnNextWrite(title: "Title changed elsewhere")

        await store.save("issue-sub-101")

        XCTAssertEqual(store.edit(for: "issue-sub-101")?.conflict?.title, "Title changed elsewhere")
        XCTAssertEqual(store.edit(for: "issue-sub-101")?.title, "Mine")
    }

    func testEndingThePairedSessionEndsItsIssues() throws {
        let session = PairedSession(
            id: UUID(), identity: pairingTestConfirmed(), active: true, channels: nil,
            issues: service, reportRevoked: {}
        )
        let issues = try XCTUnwrap(session.issues)

        session.shutdown()

        XCTAssertEqual(issues.snapshot.phase, .ended)
    }
}
