import Foundation
@testable import Subspace

/// A service whose every call waits until the test releases it, so a test can choose the order
/// in which responses land. The server has access epochs: a call answers with the access of the
/// epoch it was made in, which is how a slow response from before an access change carries rows
/// the device may no longer see.
final class GatedIssuesService: IssuesService, @unchecked Sendable {
    enum Decision: Sendable {
        case serve
        case fail(IssueServiceError)
        /// The caller was cancelled while it waited.
        case cancelled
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
    private var checksCancellation = true
    private var sentUpdates: [IssueUpdateRequest] = []
    private var readLag: Int64 = 0
    private var streams: [Int: (keys: [String], continuation: AsyncStream<IssueLiveEvent>.Continuation)] = [:]
    private var subscriptions: [[String]] = []
    private var kinds: [String] = []
    private var observesCancellation = false

    private var endsStreamsAtOnce = false
    private var nextCommentResponse: IssueDetail?
    private var snapshotPagesBeforeGate = false

    init(pageSize: Int = 1) {
        base = FakeIssuesService.sample(pageSize: pageSize)
    }

    init(base: FakeIssuesService) {
        self.base = base
    }

    /// Makes every new subscription end as soon as it opens, as a refused stream does.
    func setEndsStreamsAtOnce(_ value: Bool) { lock.withLock { endsStreamsAtOnce = value } }

    var pending: [Call] { lock.withLock { waiting.values.map(\.call).sorted { $0.id < $1.id } } }
    var requestCount: Int { lock.withLock { requests } }
    /// Every update sent, in order.
    var updates: [IssueUpdateRequest] { lock.withLock { sentUpdates } }
    var epoch: Int { lock.withLock { hiddenByEpoch.count - 1 } }
    var hidden: Set<String> { lock.withLock { hiddenByEpoch[hiddenByEpoch.count - 1] } }

    /// Lets calls through without waiting, for set-up.
    func setPassThrough(_ value: Bool) { lock.withLock { passThrough = value } }

    /// Whether a cancelled caller is refused at entry, as the adapter contract asks. Turning it
    /// off shows what the store's own guards do.
    func setChecksCancellation(_ value: Bool) { lock.withLock { checksCancellation = value } }

    /// Whether a waiting call gives up when its caller is cancelled, as a real adapter's does.
    /// Off by default, so tests can show what the store does with an answer it cancelled.
    func setObservesCancellation(_ value: Bool) { lock.withLock { observesCancellation = value } }

    /// Makes every read answer this many versions behind the list, as an inconsistent server would.
    func setReadLag(_ versions: Int64) { lock.withLock { readLag = versions } }

    /// Starts a new server access epoch in which `projects` are not visible.
    func changeAccess(hiding projects: Set<String>) {
        lock.withLock { hiddenByEpoch.append(projects) }
    }

    func release(_ id: Int, _ decision: Decision = .serve) {
        let entry = lock.withLock { waiting.removeValue(forKey: id) }
        entry?.resume.resume(returning: decision)
    }

    private func abandon(_ id: Int) {
        if lock.withLock({ observesCancellation }) { release(id, .cancelled) }
    }

    func release(kind: String, _ decision: Decision = .serve) {
        for call in pending where call.kind == kind {
            release(call.id, decision)
        }
    }

    private func gate(_ kind: String) async throws -> Set<String> {
        if lock.withLock({ checksCancellation }) { try Task.checkCancellation() }
        let (call, hidden, through) = lock.withLock { () -> (Call, Set<String>, Bool) in
            requests += 1
            kinds.append(kind)
            nextID += 1
            let epoch = hiddenByEpoch.count - 1
            return (Call(id: nextID, kind: kind, epoch: epoch), hiddenByEpoch[epoch], passThrough)
        }
        if through { return hidden }
        let decision = await withTaskCancellationHandler {
            await withCheckedContinuation { continuation in
                lock.withLock { waiting[call.id] = (call, continuation) }
                if Task.isCancelled { abandon(call.id) }
            }
        } onCancel: {
            abandon(call.id)
        }
        switch decision {
        case .serve: return hidden
        case .fail(let error): throw error
        case .cancelled: throw CancellationError()
        }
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

    /// Captures page responses when `loadMoreIssues` is invoked rather than when released,
    /// modelling a delayed server response carrying an older snapshot.
    func setSnapshotPagesBeforeGate(_ value: Bool) { lock.withLock { snapshotPagesBeforeGate = value } }

    func loadMoreIssues(_ request: IssuePageRequest) async throws -> IssuePageResponse {
        let preCaptured = lock.withLock { snapshotPagesBeforeGate }
            ? try await base.loadMoreIssues(request)
            : nil
        let hidden = try await gate("page")
        let page = if let preCaptured { preCaptured } else { try await base.loadMoreIssues(request) }
        return IssuePageResponse(
            groupKey: page.groupKey, items: visible(page.items, hidden), more: page.more, nextCursor: page.nextCursor
        )
    }

    /// Answers with the issue as it was when the call was made.
    func readIssue(id: String) async throws -> IssueDetail {
        var detail = try await base.readIssue(id: id)
        detail.fields.version -= lock.withLock { readLag }
        let hidden = try await gate("read")
        if hidden.contains(detail.fields.projectId) { throw IssueServiceError.failure(.forbidden) }
        return detail
    }

    func createIssue(_ request: IssueCreateRequest) async throws -> IssueDetail {
        let hidden = try await gate("create")
        if hidden.contains(request.projectId) { throw IssueServiceError.failure(.forbidden) }
        return try await base.createIssue(request)
    }

    func updateIssue(_ request: IssueUpdateRequest) async throws -> IssueDetail {
        if lock.withLock({ checksCancellation }) { try Task.checkCancellation() }
        lock.withLock { sentUpdates.append(request) }
        let hidden = try await gate("write")
        let current = try await base.readIssue(id: request.issueId)
        if hidden.contains(current.fields.projectId) { throw IssueServiceError.failure(.forbidden) }
        return try await base.updateIssue(request)
    }

    func setNextCommentResponse(_ detail: IssueDetail?) {
        lock.withLock { nextCommentResponse = detail }
    }

    func addComment(_ request: IssueCommentCreateRequest) async throws -> IssueDetail {
        let hidden = try await gate("comment")
        let current = try await base.readIssue(id: request.issueId)
        if hidden.contains(current.fields.projectId) { throw IssueServiceError.failure(.forbidden) }
        if let fixed = lock.withLock({ () -> IssueDetail? in
            defer { nextCommentResponse = nil }
            return nextCommentResponse
        }) {
            return fixed
        }
        return try await base.addComment(request)
    }

    /// The project keys of each live subscription still open.
    var openSubscriptions: [[String]] { lock.withLock { streams.keys.sorted().compactMap { streams[$0]?.keys } } }
    /// The project keys of every live subscription made, in order.
    var allSubscriptions: [[String]] { lock.withLock { subscriptions } }

    /// How many calls of `kind` were made.
    func calls(_ kind: String) -> Int { lock.withLock { kinds.filter { $0 == kind }.count } }

    /// Ends every open subscription from the server's side, as the API does after a while.
    func finishStreams() {
        for stream in lock.withLock({ Array(streams.values) }) {
            stream.continuation.finish()
        }
    }

    /// Delivers a live event to every open subscription.
    func send(_ event: IssueLiveEvent) {
        for stream in lock.withLock({ Array(streams.values) }) {
            stream.continuation.yield(event)
        }
    }

    func updates(projectKeys: [String]) -> AsyncStream<IssueLiveEvent> {
        AsyncStream { continuation in
            let id = lock.withLock {
                nextID += 1
                streams[nextID] = (projectKeys, continuation)
                subscriptions.append(projectKeys)
                return nextID
            }
            continuation.onTermination = { [weak self] _ in
                guard let self else { return }
                _ = lock.withLock { self.streams.removeValue(forKey: id) }
            }
            if lock.withLock({ endsStreamsAtOnce }) { continuation.finish() }
        }
    }
}

/// A clock for the store's waits that only moves when the test says so.
final class GatedSleeper: @unchecked Sendable {
    private let lock = NSLock()
    private var waiting: [Int: (duration: Duration, resume: CheckedContinuation<Void, any Error>)] = [:]
    private var next = 0
    private var requested: [Duration] = []

    /// Every wait asked for, in order.
    var durations: [Duration] { lock.withLock { requested } }
    var pending: [Duration] { lock.withLock { waiting.keys.sorted().compactMap { waiting[$0]?.duration } } }

    func sleep(for duration: Duration) async throws {
        let id = lock.withLock { () -> Int in
            next += 1
            requested.append(duration)
            return next
        }
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                lock.withLock { waiting[id] = (duration, continuation) }
                if Task.isCancelled { cancel(id) }
            }
        } onCancel: {
            cancel(id)
        }
    }

    /// Lets every pending wait of `duration` finish.
    func advance(_ duration: Duration) {
        let due = lock.withLock { () -> [CheckedContinuation<Void, any Error>] in
            let ids = waiting.filter { $0.value.duration == duration }.map(\.key)
            return ids.compactMap { waiting.removeValue(forKey: $0)?.resume }
        }
        for resume in due { resume.resume() }
    }

    private func cancel(_ id: Int) {
        lock.withLock { waiting.removeValue(forKey: id) }?.resume.resume(throwing: CancellationError())
    }
}
