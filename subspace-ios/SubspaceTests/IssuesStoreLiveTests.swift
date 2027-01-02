import XCTest
@testable import Subspace

/// Live updates belong to the store: one subscription per access scope while the app is in the
/// foreground, following that scope's projects. No view task owns them.
@MainActor
final class IssuesStoreLiveTests: XCTestCase {
    private var service: GatedIssuesService!
    private var store: IssuesStore!

    override func setUp() async throws {
        service = GatedIssuesService(pageSize: 20)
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
        XCTAssertEqual(service.openSubscriptions, [["SAMPLE"]], "the old scope's subscription ends with it")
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
        // The store subscribes before it reads the list.
        await eventually { service.openSubscriptions.count == 1 && service.calls("list") > lists }
        XCTAssertEqual(service.openSubscriptions.count, 1)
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

    /// Subscribing only after the list landed left a window in which an edit was missed.
    func testAnAccessChangeSubscribesBeforeItReadsTheList() async throws {
        service.changeAccess(hiding: ["project-sub"])
        service.send(.accessChanged)
        try await waitFor("list")

        XCTAssertEqual(service.openSubscriptions, [["SAMPLE"]], "the new scope listens while its list is read")
        await serve(until: { !self.store.snapshot.listLoading })
        XCTAssertEqual(service.openSubscriptions, [["SAMPLE"]])
    }

    func testTheFirstLoadSubscribesBeforeItReadsTheList() async throws {
        let service = GatedIssuesService()
        let store = IssuesStore(service: service, drafts: DraftStore(), debounce: .zero)
        store.setForeground(true)
        let load = Task { await store.reload() }
        let arrived = await eventually {
            service.release(kind: "catalogue")
            return service.pending.contains { $0.kind == "list" }
        }
        XCTAssertTrue(arrived)

        XCTAssertEqual(service.openSubscriptions, [["DEMO", "SAMPLE"]])
        service.release(kind: "list")
        await finish(load)
        XCTAssertEqual(service.allSubscriptions.count, 1, "the landed list keeps the same subscription")
        store.end()
    }

    func testAnIssueThatChangedStateElsewhereIsRegrouped() async throws {
        let row = try XCTUnwrap(store.snapshot.rows.first { $0.id == "issue-sub-101" })
        let done = try XCTUnwrap(store.snapshot.catalogue?.projects.first { $0.id == row.projectId }?
            .states.first { $0.kind == .completed && $0.kind != row.state.kind })
        let moved = try XCTUnwrap(service.base.simulateServerEdit(
            issueId: row.id, state: IssueStateSummary(id: done.id, name: done.name, kind: done.kind)
        ))
        let catalogues = service.calls("catalogue")

        service.send(.issueChanged(change(moved, version: moved.fields.version)))
        await serve(until: { self.service.calls("catalogue") > catalogues && !self.store.snapshot.listLoading })

        XCTAssertTrue(store.snapshot.groups.allSatisfy { group in group.rows.allSatisfy { $0.state.kind == group.kind } })
        XCTAssertNotEqual(store.snapshot.groups.first { $0.rows.contains { $0.id == row.id } }?.kind, row.state.kind)
    }

    func testAnIssueCreatedElsewhereAppearsInTheList() async throws {
        let created = try await service.base.createIssue(IssueCreateRequest(projectId: "project-flt", title: "Made elsewhere"))
        XCTAssertFalse(store.snapshot.rows.contains { $0.id == created.id })

        service.send(.issueChanged(change(created, version: created.fields.version)))
        await serve(until: { self.store.snapshot.rows.contains { $0.id == created.id } })

        XCTAssertTrue(store.snapshot.rows.contains { $0.id == created.id })
    }

    func testBurstOfIssueChangesForClosedIssuesCoalescesWithoutDetailReadFanOut() async throws {
        let sleeper = GatedSleeper()
        let wait = Duration.milliseconds(250)
        let localService = GatedIssuesService(pageSize: 20)
        let localStore = IssuesStore(
            service: localService,
            drafts: DraftStore(),
            debounce: wait,
            sleep: { try await sleeper.sleep(for: $0) }
        )
        localService.setPassThrough(true)
        await localStore.select(tab: .all)
        let others = localStore.snapshot.rows.filter { $0.id != "issue-sub-101" }.prefix(3)
        XCTAssertEqual(others.count, 3)
        await localStore.open(others[0].id)
        await localStore.open("issue-sub-101")
        localService.setPassThrough(false)
        localStore.setForeground(true)
        await eventually { !localService.openSubscriptions.isEmpty }
        XCTAssertNotNil(localStore.snapshot.details[others[0].id])

        let readsBefore = localService.calls("read")
        let cataloguesBefore = localService.calls("catalogue")
        for row in others {
            localService.send(.issueChanged(IssueChangedEvent(
                projectKey: row.projectKey,
                issueId: row.id,
                identifier: row.identifier,
                parentIdentifier: nil,
                version: row.version + 1,
                action: "updated"
            )))
        }
        await eventually { sleeper.pending.contains(wait) }
        XCTAssertNil(
            localStore.snapshot.details[others[0].id],
            "stale cached detail for a closed issue is evicted instead of fanned out"
        )
        XCTAssertEqual(
            localService.calls("read"),
            readsBefore,
            "closed issues must not fan out full detail reads"
        )
        localService.setPassThrough(true)
        sleeper.advance(wait)
        await eventually {
            localService.calls("catalogue") == cataloguesBefore + 1 && !localStore.snapshot.listLoading
        }
        XCTAssertEqual(
            localService.calls("catalogue"),
            cataloguesBefore + 1,
            "burst of closed-issue changes coalesces into one list reload"
        )
        localStore.end()
    }

    func testLiveReloadPreservesLoadedPagesAndExpandedTerminalGroups() async throws {
        let pagedService = GatedIssuesService(pageSize: 1)
        let pagedStore = IssuesStore(service: pagedService, drafts: DraftStore(), debounce: .zero)
        pagedService.setPassThrough(true)
        await pagedStore.select(tab: .all)
        let pagedGroup = try XCTUnwrap(pagedStore.snapshot.groups.first { $0.more == .available })
        await pagedStore.loadMore(group: pagedGroup.key)
        let countAfterPage = try XCTUnwrap(pagedStore.snapshot.groups.first { $0.key == pagedGroup.key }?.rows.count)
        XCTAssertGreaterThan(countAfterPage, 1)

        let terminal = try XCTUnwrap(pagedStore.snapshot.groups.first { $0.more == .unread })
        await pagedStore.loadMore(group: terminal.key)
        let expandedTerminal = try XCTUnwrap(pagedStore.snapshot.groups.first { $0.key == terminal.key })
        XCTAssertNotEqual(expandedTerminal.more, .unread)
        let terminalRowsBefore = expandedTerminal.rows.count
        XCTAssertGreaterThan(terminalRowsBefore, 0)

        pagedStore.setForeground(true)
        await eventually { !pagedService.openSubscriptions.isEmpty }
        let target = try XCTUnwrap(pagedStore.snapshot.rows.first)
        let edited = try XCTUnwrap(pagedService.base.simulateServerEdit(issueId: target.id, title: "Updated live"))
        pagedService.send(.issueChanged(change(edited, version: edited.fields.version)))
        await eventually {
            let groupCount = pagedStore.snapshot.groups.first { $0.key == pagedGroup.key }?.rows.count ?? 0
            let terminalMore = pagedStore.snapshot.groups.first { $0.key == terminal.key }?.more
            return pagedStore.snapshot.rows.contains { $0.id == target.id && $0.title == "Updated live" }
                && !pagedStore.snapshot.listLoading
                && groupCount >= countAfterPage
                && terminalMore != .unread
        }

        let reloadedGroup = try XCTUnwrap(pagedStore.snapshot.groups.first { $0.key == pagedGroup.key })
        XCTAssertGreaterThanOrEqual(
            reloadedGroup.rows.count,
            countAfterPage,
            "live reload must preserve already-loaded continuation pages"
        )
        let reloadedTerminal = try XCTUnwrap(pagedStore.snapshot.groups.first { $0.key == terminal.key })
        XCTAssertNotEqual(
            reloadedTerminal.more,
            .unread,
            "live reload must keep previously expanded terminal groups expanded"
        )
        XCTAssertGreaterThanOrEqual(
            reloadedTerminal.rows.count,
            terminalRowsBefore,
            "live reload must retain expanded terminal group rows"
        )
        pagedStore.end()
    }

    func testClosedIssueLiveInvalidationCancelsInFlightReadAndProtectsDrafts() async throws {
        let other = try XCTUnwrap(store.snapshot.rows.first { $0.id != "issue-sub-101" })
        // Open other, leave its read pending, then switch back to issue-sub-101.
        let pendingOpen = Task { await store.open(other.id) }
        try await waitFor("read")
        let pendingRead = try XCTUnwrap(service.pending.first { $0.kind == "read" })
        service.setPassThrough(true)
        await store.open("issue-sub-101")
        service.setPassThrough(false)

        // Newer live event for other cancels the in-flight detail read and queues a list reload.
        service.send(.issueChanged(IssueChangedEvent(
            projectKey: other.projectKey,
            issueId: other.id,
            identifier: other.identifier,
            parentIdentifier: nil,
            version: other.version + 1,
            action: "updated"
        )))
        // Wait until receive(.issueChanged) has processed and started the trailing reload before
        // releasing the stale detail response, proving cancellation drops it.
        try await waitFor("list")
        service.release(pendingRead.id)
        await finish(pendingOpen)
        XCTAssertNil(
            store.snapshot.details[other.id],
            "stale in-flight detail read must not repopulate cache after live invalidation"
        )
        await serve(until: { !self.store.snapshot.listLoading })

        // Now load other cleanly, begin an unsent edit draft, and verify live invalidation keeps it cached.
        service.setPassThrough(true)
        let detail = try await service.base.readIssue(id: other.id)
        service.base.simulateServerEdit(issueId: other.id, title: "Fresh")
        await store.open(other.id)
        let loaded = try XCTUnwrap(store.snapshot.details[other.id])
        store.drafts.beginEditing(loaded)
        store.drafts.edits[other.id]?.title = "My unsent offline draft"
        await store.open("issue-sub-101")
        service.setPassThrough(false)

        service.send(.issueChanged(change(detail, version: loaded.fields.version + 1)))
        try await waitFor("list")
        await serve(until: { !self.store.snapshot.listLoading })
        XCTAssertNotNil(
            store.snapshot.details[other.id],
            "cached detail with an unsent edit draft must remain available offline"
        )
        XCTAssertEqual(store.edit(for: other.id)?.title, "My unsent offline draft")

        // An unsent comment draft also protects a closed issue's cached detail from live eviction.
        store.drafts.cancelEditing(other.id)
        store.drafts.comments[other.id] = "My unsent offline comment"
        service.send(.issueChanged(change(detail, version: loaded.fields.version + 2)))
        try await waitFor("list")
        await serve(until: { !self.store.snapshot.listLoading })
        XCTAssertNotNil(
            store.snapshot.details[other.id],
            "cached detail with an unsent comment draft must remain available offline"
        )
    }

    func testLiveReloadKeepsFreshListWhenOneGroupContinuationFails() async throws {
        let pagedService = GatedIssuesService(pageSize: 1)
        let pagedStore = IssuesStore(
            service: pagedService,
            drafts: DraftStore(),
            debounce: .zero,
            sleep: { _ in }
        )
        pagedService.setPassThrough(true)
        await pagedStore.select(tab: .all)

        let pagedGroup = try XCTUnwrap(pagedStore.snapshot.groups.first { $0.more == .available })
        await pagedStore.loadMore(group: pagedGroup.key)
        XCTAssertGreaterThan(
            pagedStore.snapshot.groups.first { $0.key == pagedGroup.key }?.rows.count ?? 0,
            1
        )

        pagedStore.setForeground(true)
        await eventually { !pagedService.openSubscriptions.isEmpty }

        // Fail continuation page requests while allowing catalogue + listIssues to succeed.
        let target = try XCTUnwrap(pagedStore.snapshot.rows.first)
        let edited = try XCTUnwrap(pagedService.base.simulateServerEdit(issueId: target.id, title: "Updated live"))
        pagedService.setPassThrough(false)
        pagedService.send(.issueChanged(change(edited, version: edited.fields.version)))
        let sawPage = await eventually {
            pagedService.release(kind: "catalogue")
            pagedService.release(kind: "list")
            return pagedService.pending.contains { $0.kind == "page" }
        }
        XCTAssertTrue(sawPage, "live reload should attempt to refetch loaded continuation pages")
        for pendingPage in pagedService.pending where pendingPage.kind == "page" {
            pagedService.release(pendingPage.id, .fail(.failure(.offline)))
        }
        await eventually {
            pagedStore.snapshot.groups.first { $0.key == pagedGroup.key }?.more == .failed
        }

        XCTAssertEqual(pagedStore.snapshot.phase, .ready, "one failed continuation must not discard a fresh list")
        XCTAssertTrue(
            pagedStore.snapshot.rows.contains { $0.id == target.id && $0.title == "Updated live" }
        )
        let groupAfter = try XCTUnwrap(pagedStore.snapshot.groups.first { $0.key == pagedGroup.key })
        XCTAssertEqual(groupAfter.more, .failed, "only the failed group should become retryable")
        pagedStore.end()
    }

    func testLiveReloadRefusesAccountWhenGroupContinuationReturnsForbidden() async throws {
        let pagedService = GatedIssuesService(pageSize: 1)
        let pagedStore = IssuesStore(
            service: pagedService,
            drafts: DraftStore(),
            debounce: .zero,
            sleep: { _ in }
        )
        pagedService.setPassThrough(true)
        await pagedStore.select(tab: .all)

        let pagedGroup = try XCTUnwrap(pagedStore.snapshot.groups.first { $0.more == .available })
        await pagedStore.loadMore(group: pagedGroup.key)
        let cachedRow = try XCTUnwrap(pagedStore.snapshot.rows.first)
        let closedRow = try XCTUnwrap(pagedStore.snapshot.rows.first { $0.id != cachedRow.id })
        await pagedStore.open(cachedRow.id)
        XCTAssertNotNil(pagedStore.snapshot.details[cachedRow.id])

        pagedStore.setForeground(true)
        await eventually { !pagedService.openSubscriptions.isEmpty }

        // Edit a DIFFERENT closed issue so receive(.issueChanged) schedules a list reload
        // (and reconciles continuations) while cachedRow stays open and cached.
        let edited = try XCTUnwrap(pagedService.base.simulateServerEdit(issueId: closedRow.id, title: "Refused live"))
        pagedService.setPassThrough(false)
        pagedService.send(.issueChanged(change(edited, version: edited.fields.version)))
        let sawPage = await eventually {
            pagedService.release(kind: "catalogue")
            pagedService.release(kind: "list")
            return pagedService.pending.contains { $0.kind == "page" }
        }
        XCTAssertTrue(sawPage)
        for pendingPage in pagedService.pending where pendingPage.kind == "page" {
            pagedService.release(pendingPage.id, .fail(.failure(.forbidden)))
        }
        await eventually { pagedStore.snapshot.phase == .refused }

        XCTAssertEqual(pagedStore.snapshot.phase, .refused, "forbidden continuation must refuse the account")
        XCTAssertTrue(pagedStore.snapshot.details.isEmpty, "account refusal must clear cached details")
        XCTAssertTrue(pagedStore.snapshot.groups.isEmpty, "account refusal must clear cached groups")
        pagedStore.end()
    }

    func testDelayedWriteDoesNotRepopulateClosedIssueInvalidatedByLiveEvent() async throws {
        let target = try XCTUnwrap(store.snapshot.rows.first { $0.id != "issue-sub-101" })
        service.setPassThrough(true)
        await store.open(target.id)
        let loaded = try XCTUnwrap(store.snapshot.details[target.id])
        let newAssignee = loaded.fields.assignee == nil ? "member-2" : nil

        // Gate the write request, switch away so target is closed, then deliver a higher-version live event.
        service.setPassThrough(false)
        let writeTask = Task { await self.store.changeAssignee(target.id, to: newAssignee) }
        try await waitFor("write")
        let writeCallID = try XCTUnwrap(service.pending.first { $0.kind == "write" }?.id)

        service.setPassThrough(true)
        await store.open("issue-sub-101")
        service.setPassThrough(false)
        service.send(.issueChanged(change(loaded, version: loaded.fields.version + 2)))
        try await waitFor("list")
        XCTAssertNil(store.snapshot.details[target.id], "live invalidation must evict closed detail")

        // Release the delayed write (returns version + 1 < live version + 2) before the list reload lands.
        service.release(writeCallID)
        await writeTask.value
        XCTAssertNil(
            store.snapshot.details[target.id],
            "stale write response must not repopulate a closed detail invalidated by a higher live version"
        )

        await serve(until: { !self.store.snapshot.listLoading })
    }

    func testConfirmedCommentClearsProtectedStaleClosedDetailAfterLiveInvalidation() async throws {
        let target = try XCTUnwrap(store.snapshot.rows.first { $0.id != "issue-sub-101" })
        service.setPassThrough(true)
        await store.open(target.id)
        let loaded = try XCTUnwrap(store.snapshot.details[target.id])
        store.drafts.comments[target.id] = "Closing note"

        service.setPassThrough(false)
        let commentTask = Task { await self.store.comment(on: target.id) }
        try await waitFor("comment")
        let commentCallID = try XCTUnwrap(service.pending.first { $0.kind == "comment" }?.id)

        // Switch away and receive a newer live event while the comment draft still protects target.
        service.setPassThrough(true)
        await store.open("issue-sub-101")
        service.setPassThrough(false)
        service.send(.issueChanged(change(loaded, version: loaded.fields.version + 2)))
        try await waitFor("list")
        XCTAssertNotNil(
            store.snapshot.details[target.id],
            "unsent comment draft must keep closed detail cached until the comment settles"
        )

        // Once the comment confirms and clears the draft, the stale cached detail must be evicted.
        service.release(commentCallID)
        await commentTask.value
        XCTAssertNil(store.drafts.comments[target.id])
        XCTAssertNil(
            store.snapshot.details[target.id],
            "settling the last draft on a live-invalidated closed issue must evict its stale detail"
        )

        await serve(until: { !self.store.snapshot.listLoading })
    }

    func testPaginatedLiveReloadPreservesNewerOpenIssueRowUpdate() async throws {
        let pagedService = GatedIssuesService(pageSize: 1)
        let pagedStore = IssuesStore(
            service: pagedService,
            drafts: DraftStore(),
            debounce: .zero,
            sleep: { _ in }
        )
        pagedService.setPassThrough(true)
        await pagedStore.select(tab: .all)
        let pagedGroup = try XCTUnwrap(pagedStore.snapshot.groups.first { $0.more == .available })
        await pagedStore.loadMore(group: pagedGroup.key)
        let loadedRows = try XCTUnwrap(pagedStore.snapshot.groups.first { $0.key == pagedGroup.key }?.rows)
        XCTAssertGreaterThanOrEqual(loadedRows.count, 2)
        // Open the page-2 issue so publishing page 1 temporarily drops its row while its detail stays cached.
        let pageOneRow = loadedRows[0]
        let pageTwoRow = loadedRows[1]
        await pagedStore.open(pageTwoRow.id)

        pagedStore.setForeground(true)
        await eventually { !pagedService.openSubscriptions.isEmpty }

        // Trigger a paginated live reload via pageOneRow and pause after page 1 publishes (while page 2 is held
        // with its pre-save v1 snapshot already captured).
        let closedEdit = try XCTUnwrap(pagedService.base.simulateServerEdit(issueId: pageOneRow.id, title: "Closed edit"))
        pagedService.setSnapshotPagesBeforeGate(true)
        pagedService.setPassThrough(false)
        pagedService.send(.issueChanged(change(closedEdit, version: closedEdit.fields.version)))
        let sawPage = await eventually {
            pagedService.release(kind: "catalogue")
            pagedService.release(kind: "list")
            return pagedService.pending.contains { $0.kind == "page" }
        }
        XCTAssertTrue(sawPage)
        // Page 2 is currently absent from the list while reconciliation is in flight.
        XCTAssertNil(pagedStore.snapshot.rows.first { $0.id == pageTwoRow.id })
        let pendingPageIDs = pagedService.pending.filter { $0.kind == "page" }.map(\.id)

        // While the older page-2 response is in flight, confirm a title save on the open page-2 detail
        // (caches v+1 in details while no list row exists to replace yet).
        let openDetail = try XCTUnwrap(pagedStore.snapshot.details[pageTwoRow.id])
        pagedStore.drafts.beginEditing(openDetail)
        pagedStore.drafts.edits[pageTwoRow.id]?.title = "Newer page two title"
        let saveTask = Task { await pagedStore.save(pageTwoRow.id) }
        let sawWrite = await eventually { pagedService.pending.contains { $0.kind == "write" } }
        XCTAssertTrue(sawWrite)
        pagedService.release(kind: "write")
        await saveTask.value
        let savedVersion = try XCTUnwrap(pagedStore.snapshot.details[pageTwoRow.id]?.fields.version)
        XCTAssertGreaterThan(savedVersion, pageTwoRow.version)
        XCTAssertEqual(pagedStore.snapshot.details[pageTwoRow.id]?.fields.title, "Newer page two title")

        // Release the delayed page-2 response (carrying the older v1 row); it must merge the fresher cached detail.
        for id in pendingPageIDs { pagedService.release(id) }
        await eventually {
            pagedService.release(kind: "page")
            return pagedService.pending.isEmpty
                && (pagedStore.snapshot.groups.first { $0.key == pagedGroup.key }?.rows.count ?? 0) >= 2
        }
        let mergedRow = try XCTUnwrap(pagedStore.snapshot.rows.first { $0.id == pageTwoRow.id })
        XCTAssertEqual(
            mergedRow.title,
            "Newer page two title",
            "delayed continuation page must preserve a newer cached detail version"
        )
        XCTAssertEqual(mergedRow.version, savedVersion)
        pagedStore.end()
    }

    func testSecondLiveReloadDuringReconciliationPreservesExpandedGroupsAndPages() async throws {
        let pagedService = GatedIssuesService(pageSize: 1)
        let pagedStore = IssuesStore(
            service: pagedService,
            drafts: DraftStore(),
            debounce: .zero,
            sleep: { _ in }
        )
        pagedService.setPassThrough(true)
        await pagedStore.select(tab: .all)

        let pagedGroup = try XCTUnwrap(pagedStore.snapshot.groups.first { $0.more == .available })
        await pagedStore.loadMore(group: pagedGroup.key)
        let terminal = try XCTUnwrap(pagedStore.snapshot.groups.first { $0.more == .unread })
        await pagedStore.loadMore(group: terminal.key)
        let targetRow = try XCTUnwrap(pagedStore.snapshot.groups.first { $0.key == pagedGroup.key }?.rows.first)

        pagedStore.setForeground(true)
        await eventually { !pagedService.openSubscriptions.isEmpty }

        // Reload #1 publishes page 1 and starts background reconciliation, which we hold on its first page fetch.
        let edit1 = try XCTUnwrap(pagedService.base.simulateServerEdit(issueId: targetRow.id, title: "Reload 1"))
        pagedService.setPassThrough(false)
        pagedService.send(.issueChanged(change(edit1, version: edit1.fields.version)))
        let heldFirstReconciliation = await eventually {
            pagedService.release(kind: "catalogue")
            pagedService.release(kind: "list")
            return !pagedStore.snapshot.listLoading && pagedService.pending.contains { $0.kind == "page" }
        }
        XCTAssertTrue(heldFirstReconciliation)

        // Reload #2 arrives while reconciliation #1 is still blocked, cancelling reconciliation #1.
        let edit2 = try XCTUnwrap(pagedService.base.simulateServerEdit(issueId: targetRow.id, title: "Reload 2"))
        pagedService.send(.issueChanged(change(edit2, version: edit2.fields.version)))
        let startedSecondReload = await eventually { pagedService.pending.contains { $0.kind == "catalogue" } }
        XCTAssertTrue(startedSecondReload)

        // Let reload #2 and its pagination reconciliation run to completion.
        pagedService.setPassThrough(true)
        for pending in pagedService.pending { pagedService.release(pending.id) }
        let restored = await eventually {
            let pagedCount = pagedStore.snapshot.groups.first { $0.key == pagedGroup.key }?.rows.count ?? 0
            let terminalGroup = pagedStore.snapshot.groups.first { $0.key == terminal.key }
            return pagedStore.snapshot.rows.first { $0.id == targetRow.id }?.title == "Reload 2"
                && pagedCount >= 2
                && terminalGroup?.more != .unread
                && !(terminalGroup?.rows.isEmpty ?? true)
        }
        XCTAssertTrue(
            restored,
            "a second live reload during reconciliation must preserve both loaded continuation pages and expanded terminal groups"
        )
        pagedStore.end()
    }

    func testManualLoadMoreDuringReconciliationPreservesRestoredDepth() async throws {
        let pagedService = GatedIssuesService(pageSize: 1)
        let pagedStore = IssuesStore(
            service: pagedService,
            drafts: DraftStore(),
            debounce: .zero,
            sleep: { _ in }
        )
        pagedService.setPassThrough(true)
        await pagedStore.select(tab: .all)

        let pagedGroup = try XCTUnwrap(pagedStore.snapshot.groups.first { $0.more == .available })
        // Load all available pages in the group (at least 2 rows; load up to 3 if present).
        var loadedDepth = 1
        while loadedDepth < 3,
              pagedStore.snapshot.groups.first(where: { $0.key == pagedGroup.key })?.more == .available
        {
            await pagedStore.loadMore(group: pagedGroup.key)
            loadedDepth = pagedStore.snapshot.groups.first { $0.key == pagedGroup.key }?.rows.count ?? loadedDepth
        }
        XCTAssertGreaterThanOrEqual(loadedDepth, 2)
        let targetRow = try XCTUnwrap(pagedStore.snapshot.groups.first { $0.key == pagedGroup.key }?.rows.first)

        pagedStore.setForeground(true)
        await eventually { !pagedService.openSubscriptions.isEmpty }

        // Start a live reload and hold background reconciliation on its first continuation page.
        let edit = try XCTUnwrap(pagedService.base.simulateServerEdit(issueId: targetRow.id, title: "Live refresh"))
        pagedService.setPassThrough(false)
        pagedService.send(.issueChanged(change(edit, version: edit.fields.version)))
        let heldPage = await eventually {
            pagedService.release(kind: "catalogue")
            pagedService.release(kind: "list")
            return !pagedStore.snapshot.listLoading && pagedService.pending.contains { $0.kind == "page" }
        }
        XCTAssertTrue(heldPage)

        // Tap "Load more" manually while background reconciliation is blocked; release everything afterwards.
        let manualTask = Task { await pagedStore.loadMore(group: pagedGroup.key) }
        pagedService.setPassThrough(true)
        for pending in pagedService.pending { pagedService.release(pending.id) }
        await manualTask.value

        let finalCount = pagedStore.snapshot.groups.first { $0.key == pagedGroup.key }?.rows.count ?? 0
        XCTAssertGreaterThanOrEqual(
            finalCount,
            loadedDepth,
            "tapping Load more during reconciliation must preserve the previously loaded page depth"
        )
        pagedStore.end()
    }

    func testDelayedPageDoesNotReinsertReassignedIssueIntoAssignedToMeList() async throws {
        let pagedService = GatedIssuesService(pageSize: 1)
        let pagedStore = IssuesStore(
            service: pagedService,
            drafts: DraftStore(),
            debounce: .zero,
            sleep: { _ in }
        )
        pagedService.setPassThrough(true)
        // Use the My issues tab (assigned-to-me filter) with at least two rows in one group.
        await pagedStore.select(tab: .all)
        var assignedFilter = pagedStore.snapshot.filters
        assignedFilter.assignedToMe = true
        await pagedStore.setFilters(assignedFilter)

        let group = try XCTUnwrap(pagedStore.snapshot.groups.first { $0.more == .available })
        await pagedStore.loadMore(group: group.key)
        let rows = try XCTUnwrap(pagedStore.snapshot.groups.first { $0.key == group.key }?.rows)
        XCTAssertGreaterThanOrEqual(rows.count, 2)
        let pageOneRow = rows[0]
        let pageTwoRow = rows[1]
        await pagedStore.open(pageTwoRow.id)

        pagedStore.setForeground(true)
        await eventually { !pagedService.openSubscriptions.isEmpty }

        // Capture page 2 while pageTwoRow is still assigned to the current user, then unassign it before page 2 lands.
        let edit = try XCTUnwrap(pagedService.base.simulateServerEdit(issueId: pageOneRow.id, title: "Assigned refresh"))
        pagedService.setSnapshotPagesBeforeGate(true)
        pagedService.setPassThrough(false)
        pagedService.send(.issueChanged(change(edit, version: edit.fields.version)))
        let sawPage = await eventually {
            pagedService.release(kind: "catalogue")
            pagedService.release(kind: "list")
            return pagedService.pending.contains { $0.kind == "page" }
        }
        XCTAssertTrue(sawPage)
        let pendingPageIDs = pagedService.pending.filter { $0.kind == "page" }.map(\.id)

        let reassignTask = Task { await pagedStore.changeAssignee(pageTwoRow.id, to: nil) }
        let sawWrite = await eventually { pagedService.pending.contains { $0.kind == "write" } }
        XCTAssertTrue(sawWrite)
        pagedService.release(kind: "write")
        await reassignTask.value
        XCTAssertNil(pagedStore.snapshot.details[pageTwoRow.id]?.fields.assignee)

        // Release the delayed page-2 response captured before reassignment and wait for
        // the resulting revalidation reload to start and finish before asserting absence.
        let listCallsBefore = pagedService.calls("list")
        for id in pendingPageIDs { pagedService.release(id) }
        let revalidated = await eventually {
            pagedService.release(kind: "catalogue")
            pagedService.release(kind: "list")
            pagedService.release(kind: "page")
            return pagedService.calls("list") > listCallsBefore
                && pagedService.pending.isEmpty
                && !pagedStore.snapshot.listLoading
        }
        XCTAssertTrue(revalidated, "delayed page with reassigned issue must apply and trigger list revalidation")
        XCTAssertNil(
            pagedStore.snapshot.rows.first { $0.id == pageTwoRow.id },
            "delayed page must not insert a reassigned issue into an assigned-to-me list"
        )
        pagedStore.end()
    }

    func testSecondLiveRefreshDuringManualLoadMorePreservesRestoredDepth() async throws {
        let pagedService = GatedIssuesService(pageSize: 1)
        let pagedStore = IssuesStore(
            service: pagedService,
            drafts: DraftStore(),
            debounce: .zero,
            sleep: { _ in }
        )
        pagedService.setPassThrough(true)
        await pagedStore.select(tab: .all)

        let pagedGroup = try XCTUnwrap(pagedStore.snapshot.groups.first { $0.more == .available })
        var loadedDepth = 1
        while loadedDepth < 3,
              pagedStore.snapshot.groups.first(where: { $0.key == pagedGroup.key })?.more == .available
        {
            await pagedStore.loadMore(group: pagedGroup.key)
            loadedDepth = pagedStore.snapshot.groups.first { $0.key == pagedGroup.key }?.rows.count ?? loadedDepth
        }
        XCTAssertGreaterThanOrEqual(loadedDepth, 3)
        let targetRow = try XCTUnwrap(pagedStore.snapshot.groups.first { $0.key == pagedGroup.key }?.rows.first)

        pagedStore.setForeground(true)
        await eventually { !pagedService.openSubscriptions.isEmpty }

        // Reload #1 starts and holds background reconciliation on page 2.
        let edit1 = try XCTUnwrap(pagedService.base.simulateServerEdit(issueId: targetRow.id, title: "Refresh 1"))
        pagedService.setPassThrough(false)
        pagedService.send(.issueChanged(change(edit1, version: edit1.fields.version)))
        let heldReconcile = await eventually {
            pagedService.release(kind: "catalogue")
            pagedService.release(kind: "list")
            return !pagedStore.snapshot.listLoading && pagedService.pending.contains { $0.kind == "page" }
        }
        XCTAssertTrue(heldReconcile)
        let reconcilePageID = try XCTUnwrap(pagedService.pending.first { $0.kind == "page" }?.id)

        // User taps Load more while reconciliation is in flight; hold the manual page request too.
        let manualTask = Task { await pagedStore.loadMore(group: pagedGroup.key) }
        let sawManualPage = await eventually {
            pagedService.pending.filter { $0.kind == "page" }.count == 2
        }
        XCTAssertTrue(sawManualPage)
        let manualPageID = try XCTUnwrap(
            pagedService.pending.first { $0.kind == "page" && $0.id != reconcilePageID }?.id
        )

        // Let background reconciliation exit while the manual request is STILL pending.
        pagedService.release(reconcilePageID)
        let reconcileExited = await eventually {
            !pagedService.pending.contains { $0.id == reconcilePageID }
                && pagedService.pending.contains { $0.id == manualPageID }
        }
        XCTAssertTrue(reconcileExited)
        try await Task.sleep(for: .milliseconds(25))

        // Reload #2 arrives while manual page 2 is still held; restored depth must stay >= 3.
        let edit2 = try XCTUnwrap(pagedService.base.simulateServerEdit(issueId: targetRow.id, title: "Refresh 2"))
        pagedService.send(.issueChanged(change(edit2, version: edit2.fields.version)))
        let sawSecondReload = await eventually { pagedService.pending.contains { $0.kind == "catalogue" } }
        XCTAssertTrue(sawSecondReload)

        pagedService.setPassThrough(true)
        for pending in pagedService.pending { pagedService.release(pending.id) }
        await manualTask.value

        let restored = await eventually {
            let count = pagedStore.snapshot.groups.first { $0.key == pagedGroup.key }?.rows.count ?? 0
            return pagedStore.snapshot.rows.first { $0.id == targetRow.id }?.title == "Refresh 2"
                && count >= loadedDepth
        }
        XCTAssertTrue(
            restored,
            "a second live refresh after reconciliation exits during a held manual Load more must preserve full restored depth"
        )
        pagedStore.end()
    }

    func testDelayedPageDoesNotReinsertDescriptionEditedIssueUnderSearch() async throws {
        let pagedService = GatedIssuesService(pageSize: 1)
        _ = pagedService.base.simulateServerEdit(
            issueId: "issue-sub-101",
            description: "Description carries search-token-xyz only."
        )
        _ = pagedService.base.simulateServerEdit(
            issueId: "issue-sub-102",
            description: "Second description carries search-token-xyz only."
        )
        let pagedStore = IssuesStore(
            service: pagedService,
            drafts: DraftStore(),
            debounce: .zero,
            sleep: { _ in }
        )
        pagedService.setPassThrough(true)
        await pagedStore.select(tab: .all)
        await pagedStore.search("search-token-xyz")

        let group = try XCTUnwrap(pagedStore.snapshot.groups.first { $0.more == .available })
        await pagedStore.loadMore(group: group.key)
        let rows = try XCTUnwrap(pagedStore.snapshot.groups.first { $0.key == group.key }?.rows)
        XCTAssertGreaterThanOrEqual(rows.count, 2)
        let pageOneRow = rows[0]
        let pageTwoRow = rows[1]
        await pagedStore.open(pageTwoRow.id)

        pagedStore.setForeground(true)
        await eventually { !pagedService.openSubscriptions.isEmpty }

        // Hold delayed page 2 captured before pageTwoRow's description drops the search token.
        let edit = try XCTUnwrap(
            pagedService.base.simulateServerEdit(
                issueId: pageOneRow.id,
                description: "Updated description still carries search-token-xyz."
            )
        )
        pagedService.setSnapshotPagesBeforeGate(true)
        pagedService.setPassThrough(false)
        pagedService.send(.issueChanged(change(edit, version: edit.fields.version)))
        let sawPage = await eventually {
            pagedService.release(kind: "catalogue")
            pagedService.release(kind: "search")
            return pagedService.pending.contains { $0.kind == "page" }
        }
        XCTAssertTrue(sawPage)
        let pendingPageIDs = pagedService.pending.filter { $0.kind == "page" }.map(\.id)

        // Save a description-only edit (title unchanged!) removing the search token.
        let openDetail = try XCTUnwrap(pagedStore.snapshot.details[pageTwoRow.id])
        pagedStore.drafts.beginEditing(openDetail)
        pagedStore.drafts.edits[pageTwoRow.id]?.description = "Token removed from description."
        let saveTask = Task { await pagedStore.save(pageTwoRow.id) }
        let sawWrite = await eventually { pagedService.pending.contains { $0.kind == "write" } }
        XCTAssertTrue(sawWrite)
        pagedService.release(kind: "write")
        await saveTask.value

        // Release the delayed page-2 response and verify it triggers search revalidation and does NOT reinsert pageTwoRow.
        let searchCallsBefore = pagedService.calls("search")
        for id in pendingPageIDs { pagedService.release(id) }
        let revalidated = await eventually {
            pagedService.release(kind: "catalogue")
            pagedService.release(kind: "search")
            pagedService.release(kind: "page")
            return pagedService.calls("search") > searchCallsBefore
                && pagedService.pending.isEmpty
                && !pagedStore.snapshot.listLoading
        }
        XCTAssertTrue(revalidated, "delayed page with description-edited issue under search must trigger revalidation")
        XCTAssertNil(
            pagedStore.snapshot.rows.first { $0.id == pageTwoRow.id },
            "delayed page must not reinsert an issue whose description no longer matches the active search"
        )
        pagedStore.end()
    }

    func testStaleWriteDoesNotEvictFreshlyReopenedClosedDetail() async throws {
        let target = try XCTUnwrap(store.snapshot.rows.first { $0.id != "issue-sub-101" })
        service.setPassThrough(true)
        await store.open(target.id)
        let loaded = try XCTUnwrap(store.snapshot.details[target.id])
        store.drafts.comments[target.id] = "Delayed comment"
        service.setNextCommentResponse(loaded)

        // Gate the comment write (will return stale version v), switch away, deliver live event
        // (v+1), reopen target to cache fresh v+1 detail, switch away, then settle the old write.
        service.setPassThrough(false)
        let commentTask = Task { await self.store.comment(on: target.id) }
        try await waitFor("comment")
        let commentCallID = try XCTUnwrap(service.pending.first { $0.kind == "comment" }?.id)

        service.setPassThrough(true)
        await store.open("issue-sub-101")
        service.setPassThrough(false)
        let freshEdit = try XCTUnwrap(service.base.simulateServerEdit(issueId: target.id, title: "Fresh v+1"))
        service.send(.issueChanged(change(freshEdit, version: freshEdit.fields.version)))
        try await waitFor("list")

        service.setPassThrough(true)
        await store.open(target.id)
        let reopenedVersion = try XCTUnwrap(store.snapshot.details[target.id]?.fields.version)
        XCTAssertEqual(reopenedVersion, freshEdit.fields.version)
        await store.open("issue-sub-101")
        service.setPassThrough(false)

        service.release(commentCallID)
        await commentTask.value
        XCTAssertEqual(
            store.snapshot.details[target.id]?.fields.version,
            freshEdit.fields.version,
            "stale write response must not evict a newer cached detail fetched after invalidation"
        )
        await serve(until: { !self.store.snapshot.listLoading })
    }

    func testLiveReloadPublishesFirstPageImmediatelyAndDeduplicatesMovedIssue() async throws {
        let pagedService = GatedIssuesService(pageSize: 1)
        let pagedStore = IssuesStore(
            service: pagedService,
            drafts: DraftStore(),
            debounce: .zero,
            sleep: { _ in }
        )
        pagedService.setPassThrough(true)
        await pagedStore.select(tab: .all)

        let pagedGroup = try XCTUnwrap(pagedStore.snapshot.groups.first { $0.more == .available })
        await pagedStore.loadMore(group: pagedGroup.key)
        let terminal = try XCTUnwrap(pagedStore.snapshot.groups.first { $0.more == .unread })
        await pagedStore.loadMore(group: terminal.key)
        let terminalState = try XCTUnwrap(
            pagedStore.snapshot.groups.first { $0.key == terminal.key }?.rows.first?.state
        )

        pagedStore.setForeground(true)
        await eventually { !pagedService.openSubscriptions.isEmpty }

        // Trigger a live reload via a closed issue; release catalogue + list while holding pages.
        let movedRow = try XCTUnwrap(pagedStore.snapshot.groups.first { $0.key == pagedGroup.key }?.rows.first)
        let edited = try XCTUnwrap(pagedService.base.simulateServerEdit(issueId: movedRow.id, title: "First page fresh"))
        pagedService.setPassThrough(false)
        pagedService.send(.issueChanged(change(edited, version: edited.fields.version)))

        let sawPage = await eventually {
            pagedService.release(kind: "catalogue")
            pagedService.release(kind: "list")
            return pagedService.pending.contains { $0.kind == "page" }
        }
        XCTAssertTrue(sawPage)
        // Fresh first page must already be published with listLoading == false while continuations wait.
        XCTAssertFalse(pagedStore.snapshot.listLoading, "first page must publish before continuations finish")
        XCTAssertTrue(
            pagedStore.snapshot.rows.contains { $0.id == movedRow.id && $0.title == "First page fresh" },
            "fresh first page rows must appear immediately"
        )

        // Move movedRow into the terminal group before its continuation page executes.
        _ = pagedService.base.simulateServerEdit(issueId: movedRow.id, state: terminalState)
        pagedService.setPassThrough(true)
        for pending in pagedService.pending { pagedService.release(pending.id) }
        await eventually {
            pagedService.pending.isEmpty
                && pagedStore.snapshot.groups.first { $0.key == terminal.key }?.more != .unread
        }
        // If movedRow sits on a later page of the terminal group, manual loadMore must also
        // work immediately and deduplicate across workflow groups.
        while pagedStore.snapshot.groups.first(where: { $0.key == terminal.key })?.rows.contains(where: { $0.id == movedRow.id }) != true,
              pagedStore.snapshot.groups.first(where: { $0.key == terminal.key })?.more == .available
        {
            await pagedStore.loadMore(group: terminal.key)
        }
        XCTAssertTrue(
            pagedStore.snapshot.groups.first { $0.key == terminal.key }?.rows.contains { $0.id == movedRow.id } == true,
            "moved issue must appear in its destination terminal group"
        )

        let occurrences = pagedStore.snapshot.rows.filter { $0.id == movedRow.id }
        XCTAssertEqual(
            occurrences.count,
            1,
            "an issue that moved between groups during pagination must not appear in two groups"
        )
        XCTAssertEqual(occurrences.first?.state.id, terminalState.id)
        pagedStore.end()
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
