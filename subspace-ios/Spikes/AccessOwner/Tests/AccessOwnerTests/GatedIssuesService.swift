import Foundation
@testable import Issues

/// A service whose every call waits until the test releases it, so a test can choose the order
/// in which responses land. The server side has access epochs: a call answers with the access
/// of the epoch it was made in, which is how a slow response from before an access change
/// carries rows the device may no longer see.
final class GatedIssuesService: IssuesService, @unchecked Sendable {
    enum Decision: Sendable {
        case serve
        case fail(IssueServiceError)
    }

    struct Call: Sendable {
        let id: Int
        let kind: String
        let epoch: Int
    }

    let base: FakeIssuesService
    private let lock = NSLock()
    private var waiting: [Int: (call: Call, resume: CheckedContinuation<Decision, Never>)] = [:]
    private var nextID = 0
    private var hiddenByEpoch: [Set<String>] = [[]]
    private var requests = 0
    private var passThrough = false

    init(pageSize: Int = 1) {
        base = FakeIssuesService.sample(pageSize: pageSize)
    }

    var pending: [Call] { lock.withLock { waiting.values.map(\.call).sorted { $0.id < $1.id } } }
    var requestCount: Int { lock.withLock { requests } }
    var epoch: Int { lock.withLock { hiddenByEpoch.count - 1 } }
    var hidden: Set<String> { lock.withLock { hiddenByEpoch.last ?? [] } }

    /// Lets calls through without waiting, for set-up.
    func setPassThrough(_ value: Bool) { lock.withLock { passThrough = value } }

    /// Starts a new server access epoch in which `projects` are not visible.
    func changeAccess(hiding projects: Set<String>) {
        lock.withLock { hiddenByEpoch.append(projects) }
    }

    func release(_ id: Int, _ decision: Decision = .serve) {
        let entry = lock.withLock { waiting.removeValue(forKey: id) }
        entry?.resume.resume(returning: decision)
    }

    func release(kind: String, _ decision: Decision = .serve) {
        for call in pending where call.kind == kind {
            release(call.id, decision)
        }
    }

    private func gate(_ kind: String) async throws -> Set<String> {
        // Adapter contract: a cancelled caller sends nothing.
        try Task.checkCancellation()
        let (call, hidden, through) = lock.withLock { () -> (Call, Set<String>, Bool) in
            requests += 1
            nextID += 1
            let epoch = hiddenByEpoch.count - 1
            return (Call(id: nextID, kind: kind, epoch: epoch), hiddenByEpoch[epoch], passThrough)
        }
        if through { return hidden }
        let decision = await withCheckedContinuation { continuation in
            lock.withLock { waiting[call.id] = (call, continuation) }
        }
        if case .fail(let error) = decision { throw error }
        return hidden
    }

    private func visible(_ rows: [IssueListItem], _ hidden: Set<String>) -> [IssueListItem] {
        rows.filter { !hidden.contains($0.projectId) }
    }

    func catalogue() async throws -> IssueCatalogue {
        let hidden = try await gate("catalogue")
        let catalogue = try await base.catalogue()
        return IssueCatalogue(
            projects: catalogue.projects.filter { !hidden.contains($0.id) },
            assignees: catalogue.assignees,
            currentUser: catalogue.currentUser
        )
    }

    func listIssues(tab: IssueListTab, filters: IssueFilters) async throws -> IssueListResponse {
        let hidden = try await gate(filters.searchQuery.isEmpty ? "list" : "search")
        let response = try await base.listIssues(tab: tab, filters: filters)
        let groups = response.groups.map { group in
            var group = group
            group.rows = visible(group.rows, hidden)
            return group
        }
        return IssueListResponse(groups: groups, myIssuesCount: response.myIssuesCount)
    }

    func loadMoreIssues(_ request: IssuePageRequest) async throws -> IssuePageResponse {
        let hidden = try await gate("page")
        let page = try await base.loadMoreIssues(request)
        return IssuePageResponse(
            groupKey: page.groupKey, items: visible(page.items, hidden), more: page.more, nextCursor: page.nextCursor
        )
    }

    func readIssue(id: String) async throws -> IssueDetail {
        let hidden = try await gate("read")
        let detail = try await base.readIssue(id: id)
        if hidden.contains(detail.fields.projectId) { throw IssueServiceError.failure(.forbidden) }
        return detail
    }

    func createIssue(_ request: IssueCreateRequest) async throws -> IssueDetail {
        let hidden = try await gate("create")
        if hidden.contains(request.projectId) { throw IssueServiceError.failure(.forbidden) }
        return try await base.createIssue(request)
    }

    func updateIssue(_ request: IssueUpdateRequest) async throws -> IssueDetail {
        let hidden = try await gate("write")
        let current = try await base.readIssue(id: request.issueId)
        if hidden.contains(current.fields.projectId) { throw IssueServiceError.failure(.forbidden) }
        return try await base.updateIssue(request)
    }

    func addComment(_ request: IssueCommentCreateRequest) async throws -> IssueDetail {
        _ = try await gate("comment")
        return try await base.addComment(request)
    }

    func updates(projectKeys: [String]) -> AsyncStream<IssueLiveEvent> {
        base.updates(projectKeys: projectKeys)
    }
}

/// Waits, yielding the main actor, until `condition` holds.
@MainActor
func eventually(
    _ condition: @MainActor () -> Bool,
    file: StaticString = #filePath,
    line: UInt = #line
) async -> Bool {
    for _ in 0..<2000 {
        if condition() { return true }
        try? await Task.sleep(for: .milliseconds(1))
    }
    return condition()
}

/// Deterministic generator for the interleaving runs.
struct SplitMix64: RandomNumberGenerator {
    private var state: UInt64
    init(seed: UInt64) { state = seed }
    mutating func next() -> UInt64 {
        state &+= 0x9E37_79B9_7F4A_7C15
        var z = state
        z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
        z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
        return z ^ (z >> 31)
    }
}
