import XCTest
@testable import Subspace

/// Random interleavings of reads, writes, access changes, the session's end and out-of-order
/// answers. A call answers with the access of the epoch it was made in: calls in the current
/// epoch succeed, apart from a create in a hidden project, an occasional stale-version write and
/// an occasional refused list. Calls from an older epoch succeed with old rows or fail with
/// `forbidden`, `notFound` or a network error, in any order.
///
/// - I1: once settled after an access change, nothing from a hidden project is shown.
/// - I2: the account is refused only by a current-epoch refusal.
/// - I3: after the end, the snapshot never changes, no request is sent and no draft is kept.
/// - I4: once settled, no write is still marked in flight.
///
/// Presubmit runs 50 seeds; set `ISSUES_INTERLEAVING_SEEDS` for a longer run.
@MainActor
final class IssuesStoreInterleavingTests: XCTestCase {
    func testTheStoreHoldsEveryInvariantInEveryInterleaving() async throws {
        let seeds = ProcessInfo.processInfo.environment["ISSUES_INTERLEAVING_SEEDS"].flatMap(UInt64.init) ?? 50
        for seed in 0..<seeds {
            let outcome = await Run(seed: seed).run(steps: 40)
            if let violation = outcome.violation {
                return XCTFail("seed \(seed): \(violation)\n  " + outcome.trace.suffix(8).joined(separator: " → "))
            }
        }
    }
}

@MainActor
private final class Run {
    let service = GatedIssuesService()
    let drafts = DraftStore()
    lazy var store = IssuesStore(service: service, drafts: drafts, debounce: .zero)
    var rng: SplitMix64
    var running = 0
    var trace: [String] = []
    var ended: (snapshot: IssuesSnapshot, sent: Int)?
    var ending = false
    var endedWithDrafts = false
    /// Current-epoch refusals released whose landing has not been seen yet.
    var refusalsAllowed = 0
    var wasRefused = false
    let issueIDs = ["issue-sub-101", "issue-sub-102", "issue-sub-103", "issue-flt-204"]
    let accessChoices: [Set<String>] = [[], ["project-flt"], ["project-sub"]]

    init(seed: UInt64) {
        rng = SplitMix64(seed: seed &+ 1)
    }

    func run(steps: Int) async -> (violation: String?, trace: [String]) {
        service.setPassThrough(true)
        await store.select(tab: .all)
        service.setPassThrough(false)
        for index in 0..<steps {
            await step(Int(rng.next() % 100))
            try? await Task.sleep(for: .milliseconds(1))
            let settled = index % 10 == 9 || index == steps - 1
            if settled, !(await settle()) { return ("settle timed out", trace) }
            if let violation = check(settled: settled) {
                _ = await settle()
                return (violation, trace)
            }
        }
        return (nil, trace)
    }

    private func step(_ choice: Int) async {
        let id = issueIDs.randomElement(using: &rng)!
        switch choice {
        case ..<26: releaseOne()
        case ..<32: launch("reload") { await self.store.reload() }
        case ..<36:
            let tab = IssueListTab.allCases.randomElement(using: &rng)!
            launch("tab \(tab)") { await self.store.select(tab: tab) }
        case ..<44:
            guard let group = store.snapshot.groups.randomElement(using: &rng)?.key else { return }
            launch("page \(group)") { await self.store.loadMore(group: group) }
        case ..<50:
            let query = ["DEMO", "SAMPLE", "DEMO-12", ""].randomElement(using: &rng)!
            launch("jump \(query)") { await self.store.quickJump(query) }
        case ..<58: launch("open \(id)") { await self.store.open(id) }
        case ..<64:
            guard let detail = store.snapshot.openDetail else { return }
            drafts.beginEditing(detail)
            drafts.edits[detail.id]?.title = "edit \(choice)"
            // Some saves meet an unresolved conflict and must send nothing.
            if choice.isMultiple(of: 2) { drafts.keepMine(detail.id) }
            launch("save \(detail.id)") { await self.store.save(detail.id) }
        case ..<67:
            // After the end the member can still tap Send; nothing may go out.
            let open = store.snapshot.openIssue?.id ?? id
            drafts.comments[open] = "comment \(choice)"
            launch("comment \(open)") { await self.store.comment(on: open) }
        case ..<70:
            guard let open = store.snapshot.openDetail else { return }
            let person = ([nil] + (store.snapshot.catalogue?.assignees.map(\.userId) ?? [])).randomElement(using: &rng)!
            launch("assign \(open.id) \(person ?? "nobody")") { await self.store.changeAssignee(open.id, to: person) }
        case ..<73:
            guard let open = store.snapshot.openDetail,
                  let state = store.snapshot.catalogue?.projects.first(where: { $0.id == open.fields.projectId })?
                      .states.randomElement(using: &rng)
            else { return }
            launch("state \(open.id) \(state.id)") { await self.store.changeState(open.id, to: state.id) }
        case ..<77:
            let project = ["project-sub", "project-flt"].randomElement(using: &rng)!
            if ended == nil { drafts.newIssue = .init(title: "new \(choice)", description: "") }
            launch("create \(project)") { await self.store.create(in: project) }
        case ..<88:
            let hidden = accessChoices.randomElement(using: &rng)!
            service.changeAccess(hiding: hidden)
            launch("access -\(hidden.sorted())") { await self.store.accessChanged() }
        case ..<90:
            guard ended == nil, !ending else { return }
            ending = true
            // Sometimes a save is queued and the scope swapped just before the end, so the end
            // must stop a write that an older scope started.
            if choice.isMultiple(of: 2), let detail = store.snapshot.openDetail {
                drafts.beginEditing(detail)
                drafts.edits[detail.id]?.title = "last edit \(choice)"
                drafts.keepMine(detail.id)
                launch("save \(detail.id)") { await self.store.save(detail.id) }
                launch("access") { await self.store.accessChanged() }
            }
            launch("END") {
                self.store.end()
                self.endedWithDrafts = !self.drafts.edits.isEmpty || !self.drafts.comments.isEmpty
                    || self.drafts.newIssue != .init()
                self.ended = (self.store.snapshot, self.service.requestCount)
            }
        default: releaseOne()
        }
    }

    private func check(settled: Bool) -> String? {
        let snapshot = store.snapshot
        if let ended {
            if snapshot != ended.snapshot { return "I3 state changed after the end" }
            if service.requestCount != ended.sent { return "I3 request sent after the end" }
            if endedWithDrafts { return "I3 drafts survived the end" }
            return nil
        }
        // Each move into the refused state must be paid for by a current refusal.
        let refused = snapshot.phase == .refused
        if refused, !wasRefused {
            if refusalsAllowed == 0 { return "I2 account refused by a stale answer" }
            refusalsAllowed -= 1
        }
        wasRefused = refused
        guard settled else { return nil }
        // Every answer has landed, so no released refusal is still to come.
        refusalsAllowed = 0
        if !snapshot.saving.isEmpty || !snapshot.commenting.isEmpty || snapshot.isCreating {
            return "I4 a write is still marked in flight"
        }
        let hidden = service.hidden
        let shown = snapshot.rows.map(\.projectId)
            + snapshot.details.values.map(\.fields.projectId)
            + (snapshot.quickJump?.matches ?? []).map(\.projectId)
        return shown.first(where: hidden.contains).map { "I1 \($0) shown after an access change" }
    }

    private func launch(_ label: String, _ work: @escaping @MainActor () async -> Void) {
        trace.append(label)
        running += 1
        Task {
            await work()
            self.running -= 1
        }
    }

    private func releaseOne() {
        guard let call = service.pending.randomElement(using: &rng) else { return }
        let decision: GatedIssuesService.Decision
        if call.epoch == service.epoch {
            let roll = rng.next() % 20
            if call.kind == "write", roll < 3 {
                decision = .fail(.staleVersion(latest: nil))
            } else if call.kind == "list", roll == 0 {
                refusalsAllowed += 1
                decision = .fail(.failure(.forbidden))
            } else {
                decision = .serve
            }
        } else {
            decision = [.serve, .fail(.failure(.forbidden)), .fail(.failure(.notFound)), .fail(.failure(.network))]
                .randomElement(using: &rng)!
        }
        trace.append("answer \(call.kind)@\(call.epoch) \(decision)")
        service.release(call.id, decision)
    }

    private func settle() async -> Bool {
        for _ in 0..<3000 {
            try? await Task.sleep(for: .milliseconds(1))
            if !service.pending.isEmpty {
                releaseOne()
            } else if running == 0 {
                return true
            }
        }
        return false
    }
}

/// A deterministic generator, so a failing seed can be rerun.
private struct SplitMix64: RandomNumberGenerator {
    private var state: UInt64

    init(seed: UInt64) {
        state = seed
    }

    mutating func next() -> UInt64 {
        state &+= 0x9E37_79B9_7F4A_7C15
        var z = state
        z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
        z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
        return z ^ (z >> 31)
    }
}
