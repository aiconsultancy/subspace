import Foundation
import Observation

/// Everything the Issues screens render. Only `IssuesStore` makes a new one.
struct IssuesSnapshot: Equatable, Sendable {
    enum Phase: Equatable, Sendable {
        case loading
        case ready
        /// A read failed for a reason other than access; rows read earlier stay.
        case failed(IssueFailure)
        /// The API refused the account. Nothing is kept; `reload()` may try again.
        case refused
        /// The paired session is over. Final: the store sends no further request.
        case ended
    }

    enum DetailStatus: Equatable, Sendable {
        case loading
        case loaded
        case failed(IssueFailure)
        /// This issue is no longer readable, and its detail is gone.
        case unavailable(IssueFailure)
    }

    struct OpenIssue: Equatable, Sendable {
        fileprivate(set) var id: String
        fileprivate(set) var status: DetailStatus
    }

    struct QuickJump: Equatable, Sendable {
        fileprivate(set) var query: String
        fileprivate(set) var matches: [IssueListItem]?
    }

    fileprivate(set) var phase: Phase = .loading
    fileprivate(set) var tab: IssueListTab = .active
    fileprivate(set) var filters = IssueFilters()
    fileprivate(set) var catalogue: IssueCatalogue?
    fileprivate(set) var groups: [IssueGroup] = []
    fileprivate(set) var listLoading = false
    fileprivate(set) var details: [String: IssueDetail] = [:]
    fileprivate(set) var openIssue: OpenIssue?
    fileprivate(set) var quickJump: QuickJump?

    var rows: [IssueListItem] { groups.flatMap(\.rows) }
    var openDetail: IssueDetail? { openIssue.flatMap { details[$0.id] } }
}

/// The one owner of Issues state for one paired identity.
///
/// Every service call goes through `perform`, and `settle` alone decides whether its result
/// still applies and what an error means. An access change replaces the `Scope`, so nothing an
/// older scope asked for can land; `end()` drops the scope for good. No other code catches an
/// error or compares request tokens.
@MainActor
@Observable
final class IssuesStore {
    private(set) var snapshot = IssuesSnapshot()

    @ObservationIgnored private let service: any IssuesService
    @ObservationIgnored private let debounce: Duration
    /// Only asks for the identity check: whether to end the session is decided there.
    @ObservationIgnored private let onRevoked: @MainActor () -> Void
    @ObservationIgnored private var scope: Scope? = Scope()

    init(
        service: any IssuesService,
        debounce: Duration = .milliseconds(250),
        onRevoked: @escaping @MainActor () -> Void = {}
    ) {
        self.service = service
        self.debounce = debounce
        self.onRevoked = onRevoked
    }

    // MARK: Reads

    func reload(debounced: Bool = false) async {
        await startReload(debounced: debounced)?.value
    }

    private func startReload(debounced: Bool = false) -> Task<Void, Never>? {
        guard scope != nil else { return nil }
        mutate { $0.listLoading = true }
        let tab = snapshot.tab
        let filters = snapshot.filters
        return start(.list, .account, debounce: debounced ? debounce : nil) { service in
            let catalogue = try await service.catalogue()
            var filters = filters
            if case .project(let key) = filters.projectScope, !catalogue.projects.contains(where: { $0.key == key }) {
                filters.projectScope = .allProjects
            }
            let list = try await service.listIssues(tab: tab, filters: filters)
            return ListRead(catalogue: catalogue, filters: filters, list: list)
        } apply: { state, read in
            state.catalogue = read.catalogue
            state.filters = read.filters
            state.groups = read.list.groups
            state.listLoading = false
            state.phase = .ready
            // Rows from before an access change stay until this list replaces them; details and
            // Quick Jump matches go with their project.
            let allowed = Set(read.catalogue.projects.map(\.id))
            for detail in state.details.values where !allowed.contains(detail.fields.projectId) {
                state.forget(detail.id, because: .forbidden)
            }
            state.quickJump?.matches?.removeAll { !allowed.contains($0.projectId) }
        } otherwise: { state, failure in
            state.listLoading = false
            state.phase = .failed(failure)
            // A page this reload superseded never landed.
            for index in state.groups.indices where state.groups[index].more == .loading {
                state.groups[index].more = .failed
            }
        }
    }

    func select(tab: IssueListTab) async {
        guard scope != nil, snapshot.tab != tab else { return }
        mutate { $0.tab = tab }
        await reload()
    }

    func search(_ text: String) async {
        guard scope != nil, snapshot.filters.searchQuery != text else { return }
        mutate { $0.filters.searchQuery = text }
        await reload(debounced: true)
    }

    func loadMore(group key: String) async {
        guard scope != nil, !snapshot.listLoading,
              let index = snapshot.groups.firstIndex(where: { $0.key == key }),
              [.available, .unread, .failed].contains(snapshot.groups[index].more)
        else { return }
        let group = snapshot.groups[index]
        let replaces = group.more == .unread
        mutate { $0.groups[index].more = .loading }
        let request = IssuePageRequest(
            groupKey: key, stateId: group.stateId, stateKind: group.kind,
            cursor: group.nextCursor, tab: snapshot.tab, filters: snapshot.filters
        )
        await perform(.page(key), .account) { service in
            try await service.loadMoreIssues(request)
        } apply: { state, page in
            guard let index = state.groups.firstIndex(where: { $0.key == key }) else { return }
            if replaces {
                state.groups[index].rows = page.items
            } else {
                let seen = Set(state.groups[index].rows.map(\.id))
                state.groups[index].rows += page.items.filter { !seen.contains($0.id) }
            }
            state.groups[index].more = page.more
            state.groups[index].nextCursor = page.nextCursor
        } otherwise: { state, _ in
            if let index = state.groups.firstIndex(where: { $0.key == key }) {
                state.groups[index].more = .failed
            }
        }
    }

    func quickJump(_ query: String) async {
        await startQuickJump(query)?.value
    }

    private func startQuickJump(_ query: String) -> Task<Void, Never>? {
        guard let scope else { return nil }
        mutate { $0.quickJump = .init(query: query, matches: $0.quickJump?.matches) }
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            scope.cancel(.quickJump)
            mutate { $0.quickJump?.matches = nil }
            return nil
        }
        return start(.quickJump, .account, debounce: debounce) { service in
            try await service.listIssues(tab: .all, filters: IssueFilters(searchQuery: trimmed))
        } apply: { state, response in
            state.quickJump?.matches = response.groups.flatMap(\.rows)
        }
    }

    func closeQuickJump() {
        scope?.cancel(.quickJump)
        mutate { $0.quickJump = nil }
    }

    func open(_ id: String) async {
        guard scope != nil else { return }
        mutate { $0.openIssue = .init(id: id, status: $0.details[id] == nil ? .loading : .loaded) }
        await startRead(id)?.value
    }

    /// Starts a new access scope, so nothing the old one asked for can land. What it showed
    /// stays until the new scope's reads replace it: the list never goes blank.
    func accessChanged() async {
        guard let old = scope else { return }
        old.cancelAll()
        scope = Scope()
        // Started before any suspension, so each belongs to this scope: a later refusal, close or
        // access change cancels it like any other request.
        let work = [
            startReload(),
            snapshot.openIssue.flatMap { startRead($0.id) },
            snapshot.quickJump.flatMap { startQuickJump($0.query) },
        ]
        for task in work { await task?.value }
    }

    /// Ends the store for good: in-flight work is cancelled and every later result is dropped.
    func end() {
        scope?.cancelAll()
        scope = nil
        snapshot = IssuesSnapshot(phase: .ended)
    }

    // MARK: The one gateway

    private enum Level: Equatable {
        case account
        case issue(String)
    }

    private struct ListRead: Sendable {
        let catalogue: IssueCatalogue
        let filters: IssueFilters
        let list: IssueListResponse
    }

    private func perform<Value: Sendable>(
        _ key: RequestKey,
        _ level: Level,
        debounce: Duration? = nil,
        _ call: @escaping @Sendable (any IssuesService) async throws -> Value,
        apply: @escaping @MainActor (inout IssuesSnapshot, Value) -> Void,
        otherwise: @escaping @MainActor (inout IssuesSnapshot, IssueFailure) -> Void = { _, _ in }
    ) async {
        await start(key, level, debounce: debounce, call, apply: apply, otherwise: otherwise)?.value
    }

    /// Claims `key` in the current scope and starts the request, without suspending.
    private func start<Value: Sendable>(
        _ key: RequestKey,
        _ level: Level,
        debounce: Duration? = nil,
        _ call: @escaping @Sendable (any IssuesService) async throws -> Value,
        apply: @escaping @MainActor (inout IssuesSnapshot, Value) -> Void,
        otherwise: @escaping @MainActor (inout IssuesSnapshot, IssueFailure) -> Void = { _, _ in }
    ) -> Task<Void, Never>? {
        guard let scope else { return nil }
        let token = scope.claim(key)
        let service = service
        let task = Task { [weak self] in
            if let debounce { try? await Task.sleep(for: debounce) }
            guard !Task.isCancelled else { return }
            await self?.settle(key, token, scope, level, { try await call(service) }, apply, otherwise)
        }
        scope.hold(key, task)
        return task
    }

    /// Runs one call and decides what its outcome means. The order matters: an ended store
    /// drops everything, a revocation is always reported, and only then does the one staleness
    /// check decide whether the outcome may touch the snapshot at all.
    private func settle<Value: Sendable>(
        _ key: RequestKey,
        _ token: Int,
        _ origin: Scope,
        _ level: Level,
        _ call: () async throws -> Value,
        _ apply: (inout IssuesSnapshot, Value) -> Void,
        _ otherwise: (inout IssuesSnapshot, IssueFailure) -> Void
    ) async {
        let outcome: Result<Value, IssueServiceError>
        do {
            outcome = .success(try await call())
        } catch {
            outcome = .failure(error as? IssueServiceError ?? .failure(.unknown))
        }
        guard scope != nil else { return }
        if case .failure(.failure(.deviceRevoked)) = outcome { onRevoked() }
        guard origin === scope, origin.finish(key, token) else { return }
        switch outcome {
        case .success(let value):
            mutate { apply(&$0, value) }
        case .failure(.failure(.forbidden)) where level == .account:
            refuse()
        case .failure(let error):
            if case .issue(let id) = level, let lost = error.lostAccess {
                mutate { $0.forget(id, because: lost) }
            } else {
                mutate { otherwise(&$0, error.readFailure) }
            }
        }
    }

    // MARK: Helpers

    private func startRead(_ id: String) -> Task<Void, Never>? {
        start(.detail(id), .issue(id)) { service in
            try await service.readIssue(id: id)
        } apply: { state, detail in
            if let cached = state.details[id], cached.fields.version > detail.fields.version { return }
            state.details[id] = detail
            state.replaceRow(detail.fields)
            if state.openIssue?.id == id { state.openIssue?.status = .loaded }
        } otherwise: { state, failure in
            if state.openIssue?.id == id { state.openIssue?.status = .failed(failure) }
        }
    }

    /// The account is refused: a new scope starts and nothing read before is kept.
    private func refuse() {
        scope?.cancelAll()
        scope = Scope()
        snapshot = IssuesSnapshot(phase: .refused, tab: snapshot.tab, filters: snapshot.filters)
    }

    private func mutate(_ change: (inout IssuesSnapshot) -> Void) {
        var next = snapshot
        change(&next)
        snapshot = next
    }
}

/// Keys of in-flight work. A new request replaces an older one under the same key, and a new
/// list replaces the pages of the list it supersedes.
private enum RequestKey: Hashable {
    case list
    case page(String)
    case quickJump
    case detail(String)

    func supersedes(_ other: RequestKey) -> Bool {
        if self == other { return true }
        if case .list = self, case .page = other { return true }
        return false
    }
}

/// The in-flight work of one access scope.
@MainActor
private final class Scope {
    private var tokens: [RequestKey: Int] = [:]
    private var tasks: [RequestKey: Task<Void, Never>] = [:]
    private var next = 0

    func claim(_ key: RequestKey) -> Int {
        for held in Array(tokens.keys) where key.supersedes(held) {
            cancel(held)
        }
        next += 1
        tokens[key] = next
        return next
    }

    /// Holds the task of the request `claim` has just made; it cannot have run yet.
    func hold(_ key: RequestKey, _ task: Task<Void, Never>) {
        tasks[key] = task
    }

    /// Whether `token` is still the latest request under `key`; if so the slot is released.
    func finish(_ key: RequestKey, _ token: Int) -> Bool {
        guard tokens[key] == token else { return false }
        tokens[key] = nil
        tasks[key] = nil
        return true
    }

    func cancel(_ key: RequestKey) {
        tasks.removeValue(forKey: key)?.cancel()
        tokens[key] = nil
    }

    func cancelAll() {
        for task in tasks.values { task.cancel() }
        tasks.removeAll()
        tokens.removeAll()
    }
}

private extension IssuesSnapshot {
    /// Drops one issue the API no longer lets this device read.
    mutating func forget(_ id: String, because failure: IssueFailure) {
        details[id] = nil
        for index in groups.indices {
            groups[index].rows.removeAll { $0.id == id }
        }
        quickJump?.matches?.removeAll { $0.id == id }
        if openIssue?.id == id {
            openIssue = .init(id: id, status: .unavailable(failure))
        }
    }

    /// Replaces a row with a version that is not older than it.
    mutating func replaceRow(_ item: IssueListItem) {
        for index in groups.indices {
            if let row = groups[index].rows.firstIndex(where: { $0.id == item.id && $0.version <= item.version }) {
                groups[index].rows[row] = item
            }
        }
    }
}

private extension IssueServiceError {
    var readFailure: IssueFailure {
        switch self {
        case .failure(let failure): failure
        case .notFound: .notFound
        case .staleVersion, .rejected: .unknown
        }
    }

    /// The issue-level meaning of a refusal: this one issue is gone, the account is not.
    var lostAccess: IssueFailure? {
        switch self {
        case .failure(.forbidden): .forbidden
        case .failure(.notFound), .notFound: .notFound
        default: nil
        }
    }
}
