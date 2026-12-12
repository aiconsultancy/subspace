import XCTest
@testable import Issues

/// Random interleavings of user actions, access changes, revocation and out-of-order responses,
/// run against the proposed owner and against today's view models with the same service.
///
/// Server model: a call answers with the access of the epoch it was made in. Calls made in the
/// current epoch always succeed; calls from an older epoch may succeed with stale rows or fail
/// with `forbidden`, `notFound` or a network error, in any order.
///
/// Invariants:
/// - I1 (scope): once settled after an access change, nothing from a hidden project is shown.
/// - I2 (no false refusal): the account is never refused, because no current-epoch call is.
/// - I3 (revocation is final): after revocation the shown state never changes again and no
///   further request is sent.
@MainActor
final class InterleavingTests: XCTestCase {
    nonisolated static let seeds: UInt64 = 300
    nonisolated static let steps = 40

    func testOwnerHoldsEveryInvariantInEveryInterleaving() async throws {
        var report = Report()
        for seed in 0..<Self.seeds {
            report.add(seed, await OwnerRun(seed: seed).run(steps: Self.steps))
        }
        print("OWNER  \(report.summary)")
        XCTAssertEqual(report.failedSeeds, 0, report.summary)
    }

    /// Evidence, not a gate: the same harness against the current `IssuesListViewModel`,
    /// `IssueDetailViewModel` and `IssueCreateViewModel`.
    func testCurrentViewModelsBreakTheInvariants() async throws {
        var report = Report()
        for seed in 0..<Self.seeds {
            report.add(seed, await CurrentRun(seed: seed).run(steps: Self.steps))
        }
        print("CURRENT \(report.summary)")
        XCTAssertGreaterThan(report.failedSeeds, 0, "expected the known #248 races to show")
    }

    func testEndedSessionSendsNothingAndNeverChanges() async throws {
        let service = GatedIssuesService()
        let app = AppSession(debounce: .zero) { _ in service }
        app.identityChanged("alice")
        let old = try XCTUnwrap(app.paired)
        service.setPassThrough(true)
        await old.issues.reload()
        await old.issues.open("issue-sub-101")
        service.setPassThrough(false)
        old.drafts["issue-sub-101"] = .init(title: "Unsent")
        var inFlight: [Task<Void, Never>] = [
            Task { await old.issues.reload() },
            Task { await old.issues.loadMore(group: old.issues.snapshot.groups[0].key) },
            Task { await old.issues.save("issue-sub-101") },
        ]
        _ = await eventually { service.pending.count >= 2 }

        app.identityChanged("bob", reason: nil)
        let ended = old.issues.snapshot
        let sent = service.requestCount
        XCTAssertEqual(ended.phase, .ended(nil))
        XCTAssertTrue(old.drafts.issues.isEmpty)

        inFlight += [
            Task { await old.issues.reload() },
            Task { await old.issues.select(tab: .backlog) },
            Task { await old.issues.search("DEMO") },
            Task { await old.issues.quickJump("DEMO") },
            Task { await old.issues.open("issue-sub-102") },
            Task { await old.issues.save("issue-sub-101") },
            Task { await old.issues.create(in: "project-sub") },
            Task { await old.issues.handle(.accessChanged) },
            Task { await old.issues.handle(.resyncRequired) },
        ]
        for (index, call) in service.pending.enumerated() {
            service.release(call.id, index.isMultiple(of: 2) ? .serve : .fail(.failure(.deviceRevoked)))
        }
        for task in inFlight { await task.value }
        XCTAssertEqual(old.issues.snapshot, ended)
        XCTAssertEqual(service.requestCount, sent)
        XCTAssertNotIdentical(app.paired, old)
    }
}

// MARK: Harness

struct Outcome {
    var violation: String?
    var trace: [String]
}

struct Report {
    var byInvariant: [String: Int] = [:]
    var example: [String: (UInt64, [String])] = [:]
    var failedSeeds = 0

    mutating func add(_ seed: UInt64, _ outcome: Outcome) {
        guard let violation = outcome.violation else { return }
        failedSeeds += 1
        let key = String(violation.prefix(2))
        byInvariant[key, default: 0] += 1
        if example[key] == nil { example[key] = (seed, outcome.trace.suffix(8) + [violation]) }
    }

    var summary: String {
        let counts = byInvariant.sorted { $0.key < $1.key }.map { "\($0.key)=\($0.value)" }.joined(separator: " ")
        let examples = example.sorted { $0.key < $1.key }
            .map { "\n  \($0.key) seed \($0.value.0): " + $0.value.1.joined(separator: " → ") }
            .joined()
        return "failed seeds \(failedSeeds)/\(InterleavingTests.seeds) \(counts)\(examples)"
    }
}

@MainActor
class Run {
    let service = GatedIssuesService()
    var rng: SplitMix64
    var running = 0
    var trace: [String] = []
    var revoked = false
    let issueIDs = ["issue-sub-101", "issue-sub-102", "issue-sub-103", "issue-flt-204"]
    let accessChoices: [Set<String>] = [[], ["project-flt"], ["project-sub"]]

    init(seed: UInt64) {
        rng = SplitMix64(seed: seed &+ 1)
    }

    func launch(_ label: String, _ work: @escaping @MainActor () async -> Void) {
        trace.append(label)
        running += 1
        Task {
            await work()
            self.running -= 1
        }
    }

    func decide(_ call: GatedIssuesService.Call) -> GatedIssuesService.Decision {
        if call.epoch == service.epoch { return .serve }
        let choices: [GatedIssuesService.Decision] = [
            .serve, .fail(.failure(.forbidden)), .fail(.failure(.notFound)), .fail(.failure(.network)),
        ]
        return choices.randomElement(using: &rng)!
    }

    func releaseOne() {
        guard let call = service.pending.randomElement(using: &rng) else { return }
        let decision = decide(call)
        trace.append("answer \(call.kind)@\(call.epoch) \(decision)")
        service.release(call.id, decision)
    }

    func pause() async {
        try? await Task.sleep(for: .milliseconds(1))
    }

    func settle() async -> Bool {
        for _ in 0..<3000 {
            await pause()
            if !service.pending.isEmpty {
                releaseOne()
            } else if running == 0 {
                return true
            }
        }
        return false
    }

    func setUpData() async {}
    func step(_ choice: Int) async {}
    func check(settled: Bool) -> String? { nil }

    func run(steps: Int) async -> Outcome {
        service.setPassThrough(true)
        await setUpData()
        service.setPassThrough(false)
        for index in 0..<steps {
            await step(Int(rng.next() % 100))
            await pause()
            let settled = index % 10 == 9 || index == steps - 1
            if settled, !(await settle()) { return Outcome(violation: "settle timed out", trace: trace) }
            if let violation = check(settled: settled) {
                _ = await settle()
                return Outcome(violation: violation, trace: trace)
            }
        }
        return Outcome(violation: nil, trace: trace)
    }
}

@MainActor
final class OwnerRun: Run {
    lazy var app = AppSession(debounce: .zero) { _ in self.service }
    var session: PairedSession!
    var endedSnapshot: IssuesSnapshot?
    var sentAtEnd = 0
    var store: IssuesStore { session.issues }

    override func setUpData() async {
        app.identityChanged("alice")
        session = app.paired
        await store.select(tab: .all)
    }

    override func step(_ choice: Int) async {
        let id = issueIDs.randomElement(using: &rng)!
        switch choice {
        case ..<30: releaseOne()
        case ..<36: launch("reload") { await self.store.reload() }
        case ..<40:
            let tab = IssueListTab.allCases.randomElement(using: &rng)!
            launch("tab \(tab)") { await self.store.select(tab: tab) }
        case ..<50:
            guard let group = store.snapshot.groups.randomElement(using: &rng)?.key else { return }
            launch("page \(group)") { await self.store.loadMore(group: group) }
        case ..<56:
            let query = ["DEMO", "SAMPLE", "DEMO-12", ""].randomElement(using: &rng)!
            launch("jump \(query)") { await self.store.quickJump(query) }
        case ..<66: launch("open \(id)") { await self.store.open(id) }
        case ..<74:
            guard let open = store.snapshot.openIssue?.id else { return }
            session.drafts[open] = .init(title: "edit \(choice)")
            launch("save \(open)") { await self.store.save(open) }
        case ..<78:
            guard !service.hidden.contains("project-sub") else { return }
            session.drafts.newIssueTitle = "new \(choice)"
            launch("create") { await self.store.create(in: "project-sub") }
        case ..<88:
            let hidden = accessChoices.randomElement(using: &rng)!
            service.changeAccess(hiding: hidden)
            launch("access -\(hidden.sorted())") { await self.store.handle(.accessChanged) }
        case ..<90:
            guard !revoked else { return }
            revoked = true
            trace.append("REVOKE")
            app.identityChanged(nil, reason: .deviceRevoked)
            endedSnapshot = store.snapshot
            sentAtEnd = service.requestCount
        default: releaseOne()
        }
    }

    override func check(settled: Bool) -> String? {
        let snapshot = store.snapshot
        if let endedSnapshot {
            if snapshot != endedSnapshot { return "I3 state changed after revocation" }
            if service.requestCount != sentAtEnd { return "I3 request sent after revocation" }
            if !session.drafts.issues.isEmpty { return "I3 drafts survived revocation" }
            return nil
        }
        if snapshot.phase == .refused { return "I2 account refused by a stale response" }
        if settled {
            let hidden = service.hidden
            let shown = snapshot.rows.map(\.projectId)
                + snapshot.details.values.map(\.fields.projectId)
                + (snapshot.quickJump?.matches ?? []).map(\.projectId)
            if let leaked = shown.first(where: hidden.contains) { return "I1 \(leaked) shown after access change" }
        }
        return nil
    }
}

@MainActor
final class CurrentRun: Run {
    var list: IssuesListViewModel!
    var details: [String: IssueDetailViewModel] = [:]
    var sentAtRevoke = 0

    override func setUpData() async {
        list = IssuesListViewModel(service: service, tab: .all)
        await list.load()
    }

    override func step(_ choice: Int) async {
        // Today's UI shows only the revoked screen afterwards, so only responses keep arriving.
        if revoked {
            releaseOne()
            return
        }
        let id = issueIDs.randomElement(using: &rng)!
        switch choice {
        case ..<30: releaseOne()
        case ..<36: launch("reload") { await self.list.load() }
        case ..<40:
            let tab = IssueListTab.allCases.randomElement(using: &rng)!
            launch("tab \(tab)") { await self.list.selectTab(tab) }
        case ..<50:
            guard let group = list.groups.randomElement(using: &rng) else { return }
            let key = group.key
            if group.more == .unread {
                launch("page \(key)") { await self.list.loadFirstPage(forGroup: key) }
            } else {
                launch("page \(key)") { await self.list.loadNextPage(forGroup: key) }
            }
        case ..<56: releaseOne()  // Quick Jump has a fixed 250 ms debounce; paging covers its path.
        case ..<66:
            let detail = list.detailViewModel(for: id)
            details[id] = detail
            launch("open \(id)") { await detail.load() }
        case ..<74:
            guard let (open, detail) = details.randomElement(using: &rng), detail.detail != nil else { return }
            detail.beginEditing()
            detail.draftTitle = "edit \(choice)"
            launch("save \(open)") { _ = await detail.saveEdits() }
        case ..<78:
            guard !service.hidden.contains("project-sub") else { return }
            let list = self.list!
            let generation = list.accessGeneration
            let create = IssueCreateViewModel(
                service: service, projects: list.editableProjects,
                onDeviceRevoked: { list.handleDeviceRevoked() },
                onAccountForbidden: { list.handleAccountForbidden() }
            )
            guard create.projects.contains(where: { $0.id == "project-sub" }) else { return }
            create.selectedProjectId = "project-sub"
            create.title = "new \(choice)"
            list.registerCreateViewModel(create)
            launch("create") {
                if let created = await create.submit() { list.handleCreatedIssue(created, generation: generation) }
            }
        case ..<88:
            let hidden = accessChoices.randomElement(using: &rng)!
            service.changeAccess(hiding: hidden)
            launch("access -\(hidden.sorted())") { await self.list.handleLiveEvent(.accessChanged) }
        case ..<90:
            revoked = true
            trace.append("REVOKE")
            list.handleDeviceRevoked()
            sentAtRevoke = service.requestCount
        default: releaseOne()
        }
    }

    override func check(settled: Bool) -> String? {
        if revoked {
            if list.status != .failed(.deviceRevoked) { return "I3 status left deviceRevoked: \(list.status)" }
            if !list.groups.isEmpty { return "I3 rows shown after revocation" }
            if details.values.contains(where: { $0.detail != nil }) { return "I3 detail shown after revocation" }
            if service.requestCount != sentAtRevoke { return "I3 request sent after revocation" }
            return nil
        }
        if list.status == .failed(.forbidden) { return "I2 account refused by a stale response" }
        if settled {
            let hidden = service.hidden
            let shown = list.allLoadedItems.map(\.projectId)
                + issueIDs.compactMap { self.list.cachedDetail(for: $0)?.fields.projectId }
                + details.values.compactMap { $0.detail?.fields.projectId }
            if let leaked = shown.first(where: hidden.contains) { return "I1 \(leaked) shown after access change" }
        }
        return nil
    }
}
