import Foundation
import Observation

/// Everything the Issues screens render. Only `IssuesStore` makes a new one.
public struct IssuesSnapshot: Equatable, Sendable {
    public enum Phase: Equatable, Sendable {
        case loading
        case ready
        /// A read failed for a reason other than access; rows read earlier stay.
        case failed(IssueFailure)
        /// The API refused the account. Nothing is kept; `reload()` may try again.
        case refused
        /// The paired session is over. Final: the store makes no further request.
        case ended(IssueFailure?)
    }

    public enum DetailStatus: Equatable, Sendable {
        case loading
        case loaded
        case failed(IssueFailure)
        /// This issue is no longer readable; its detail is gone, its drafts are not.
        case unavailable(IssueFailure)
    }

    public struct OpenIssue: Equatable, Sendable {
        public fileprivate(set) var id: String
        public fileprivate(set) var status: DetailStatus
        public fileprivate(set) var notice: String?
        public fileprivate(set) var isSaving = false
    }

    public struct QuickJump: Equatable, Sendable {
        public fileprivate(set) var query: String
        public fileprivate(set) var matches: [IssueListItem]?
    }

    public fileprivate(set) var version = 0
    public fileprivate(set) var phase: Phase = .loading
    public fileprivate(set) var tab: IssueListTab = .active
    public fileprivate(set) var filters = IssueFilters()
    public fileprivate(set) var catalogue: IssueCatalogue?
    public fileprivate(set) var groups: [IssueGroup] = []
    public fileprivate(set) var listLoading = false
    public fileprivate(set) var details: [String: IssueDetail] = [:]
    public fileprivate(set) var openIssue: OpenIssue?
    public fileprivate(set) var quickJump: QuickJump?
    public fileprivate(set) var isCreating = false
    public fileprivate(set) var createError: String?

    public var rows: [IssueListItem] { groups.flatMap(\.rows) }
    public var openDetail: IssueDetail? { openIssue.flatMap { details[$0.id] } }
}

/// The one owner of Issues state for one paired identity.
///
/// Every service call goes through `perform`, which is the only place that decides whether a
/// result still applies and what an error means. Access changes replace the `Scope`; the
/// session's end drops it. No other code compares generations or sorts errors.
@MainActor
@Observable
public final class IssuesStore {
    public private(set) var snapshot = IssuesSnapshot()

    @ObservationIgnored private let service: any IssuesService
    @ObservationIgnored private let drafts: DraftStore
    @ObservationIgnored private let debounce: Duration
    @ObservationIgnored private let onRevoked: @MainActor () -> Void
    @ObservationIgnored private var scope: Scope? = Scope()

    public init(
        service: any IssuesService,
        drafts: DraftStore,
        debounce: Duration = .milliseconds(250),
        onRevoked: @escaping @MainActor () -> Void = {}
    ) {
        self.service = service
        self.drafts = drafts
        self.debounce = debounce
        self.onRevoked = onRevoked
    }

    // MARK: Reads

    public func reload(debounced: Bool = false) async {
        guard scope != nil else { return }
        mutate { $0.listLoading = true }
        let tab = snapshot.tab
        let filters = snapshot.filters
        await perform(.list, .account, debounce: debounced ? debounce : nil) { service in
            let catalogue = try await service.catalogue()
            var filters = filters
            if case .project(let key) = filters.projectScope,
                !catalogue.projects.contains(where: { $0.key == key })
            {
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
            let allowed = Set(read.catalogue.projects.map(\.id))
            let lost = state.details.values.filter { !allowed.contains($0.fields.projectId) }.map(\.id)
            for id in lost { state.forget(id, because: .forbidden) }
        } otherwise: { state, error in
            state.listLoading = false
            state.phase = .failed(error.readFailure)
            return []
        }
    }

    public func select(tab: IssueListTab) async {
        guard scope != nil, snapshot.tab != tab else { return }
        mutate { $0.tab = tab }
        await reload()
    }

    public func search(_ text: String) async {
        guard scope != nil, snapshot.filters.searchQuery != text else { return }
        mutate { $0.filters.searchQuery = text }
        await reload(debounced: true)
    }

    public func loadMore(group key: String) async {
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
            return []
        }
    }

    public func quickJump(_ query: String) async {
        guard let scope else { return }
        mutate { $0.quickJump = .init(query: query, matches: nil) }
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            scope.cancel(.quickJump)
            return
        }
        await perform(.quickJump, .account, debounce: debounce) { service in
            try await service.listIssues(tab: .all, filters: IssueFilters(searchQuery: trimmed))
        } apply: { state, response in
            state.quickJump?.matches = response.groups.flatMap(\.rows)
        }
    }

    public func closeQuickJump() {
        scope?.cancel(.quickJump)
        mutate { $0.quickJump = nil }
    }

    public func open(_ id: String) async {
        guard scope != nil else { return }
        mutate { $0.openIssue = .init(id: id, status: $0.details[id] == nil ? .loading : .loaded) }
        await read(id)
    }

    public func handle(_ event: IssueLiveEvent) async {
        guard scope != nil else { return }
        switch event {
        case .accessChanged:
            replaceScope { state in
                state.listLoading = true
                state.quickJump?.matches = nil
                if let open = state.openIssue { state.openIssue = .init(id: open.id, status: .loading) }
            }
            await refreshAll()
        case .resyncRequired:
            await refreshAll()
        case .issueChanged(let change):
            if let cached = snapshot.details[change.issueId], cached.fields.version >= change.version { return }
            await read(change.issueId)
        }
    }

    // MARK: Writes

    /// Sends the issue's title and description drafts. Drafts stay until the server confirms.
    public func save(_ id: String) async {
        guard scope != nil, let base = snapshot.details[id], let draft = drafts[id],
            snapshot.openIssue?.isSaving != true
        else { return }
        let title = draft.title.flatMap { $0 == base.fields.title ? nil : $0 }
        let description: IssueDescriptionChange = draft.description.map {
            $0 == (base.description ?? "") ? .unchanged : .set($0)
        } ?? .unchanged
        guard title != nil || description != .unchanged else { return }
        let request = IssueUpdateRequest(
            issueId: id, expectedVersion: base.fields.version, title: title, descriptionChange: description
        )
        mutate { $0.setSaving(id, true) }
        await perform(.write(id), .issue(id), session: { [drafts] confirmed in
            if confirmed { drafts.settle(id, submitted: draft) }
        }) { service in
            try await service.updateIssue(request)
        } apply: { state, updated in
            state.details[id] = updated
            state.setSaving(id, false)
            state.setNotice(id, nil)
        } otherwise: { state, error in
            state.setSaving(id, false)
            guard case .staleVersion(let latest) = error else {
                state.setNotice(id, error.writeMessage)
                return []
            }
            state.setNotice(id, "This issue was updated elsewhere. Your unsent text is still here.")
            if let latest {
                state.details[id] = latest
                return []
            }
            return [.read(id)]
        }
    }

    /// Creates an issue from the draft title. The draft stays until the server confirms.
    public func create(in projectId: String) async {
        guard scope != nil, !snapshot.isCreating else { return }
        guard case .success(let title) = IssueWriteValidation.validateTitle(drafts.newIssueTitle) else {
            mutate { $0.createError = "Enter a title of 1 to 200 characters on a single line." }
            return
        }
        let submitted = drafts.newIssueTitle
        mutate {
            $0.isCreating = true
            $0.createError = nil
        }
        await perform(.create, .account, session: { [drafts] confirmed in
            if confirmed, drafts.newIssueTitle == submitted { drafts.newIssueTitle = "" }
        }) { service in
            try await service.createIssue(IssueCreateRequest(projectId: projectId, title: title))
        } apply: { state, created in
            state.isCreating = false
            guard state.catalogue?.projects.contains(where: { $0.id == created.fields.projectId }) == true
            else { return }
            state.details[created.id] = created
            state.openIssue = .init(id: created.id, status: .loaded)
        } otherwise: { state, error in
            state.isCreating = false
            state.createError = error.writeMessage
            return []
        }
    }

    // MARK: Ending

    /// Ends the store for good: in-flight work is cancelled and every later result is dropped.
    public func end(_ reason: IssueFailure?) {
        guard let scope else { return }
        scope.cancelAll()
        self.scope = nil
        var ended = IssuesSnapshot()
        ended.phase = .ended(reason)
        ended.version = snapshot.version + 1
        snapshot = ended
    }

    // MARK: The one gateway

    private enum Level {
        case account
        case issue(String)

        var isAccount: Bool {
            if case .account = self { return true }
            return false
        }
    }

    private enum FollowUp {
        case read(String)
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
        session: (@MainActor (Bool) -> Void)? = nil,
        _ call: @escaping @Sendable (any IssuesService) async throws -> Value,
        apply: @escaping @MainActor (inout IssuesSnapshot, Value) -> Void,
        otherwise: @escaping @MainActor (inout IssuesSnapshot, IssueServiceError) -> [FollowUp] = { _, _ in [] }
    ) async {
        guard let scope else { return }
        let token = scope.claim(key)
        let service = self.service
        let task = Task { @MainActor [weak self] in
            if let debounce {
                do { try await Task.sleep(for: debounce) } catch { return }
            }
            guard !Task.isCancelled else { return }
            let outcome: Result<Value, IssueServiceError>
            do {
                outcome = .success(try await call(service))
            } catch let error as IssueServiceError {
                outcome = .failure(error)
            } catch {
                outcome = .failure(.failure(.unknown))
            }
            self?.settle(key, token, scope, level, outcome, session, apply, otherwise)
        }
        scope.hold(key, token, task)
        await task.value
    }

    private func settle<Value>(
        _ key: RequestKey,
        _ token: Int,
        _ origin: Scope,
        _ level: Level,
        _ outcome: Result<Value, IssueServiceError>,
        _ session: (@MainActor (Bool) -> Void)?,
        _ apply: @MainActor (inout IssuesSnapshot, Value) -> Void,
        _ otherwise: @MainActor (inout IssuesSnapshot, IssueServiceError) -> [FollowUp]
    ) {
        guard scope != nil else { return }
        if case .failure(.failure(.deviceRevoked)) = outcome {
            revoke()
            return
        }
        // A write's outcome belongs to the session: confirmed text leaves the drafts even if the
        // access scope has moved on since. Everything else belongs to the scope that asked.
        if case .success = outcome { session?(true) }
        guard origin === scope, origin.finish(key, token) else { return }
        switch outcome {
        case .success(let value):
            mutate { apply(&$0, value) }
        case .failure(.failure(.forbidden)) where level.isAccount:
            replaceScope { $0.phase = .refused }
        case .failure(let error):
            if case .issue(let id) = level, let lost = error.lostAccess {
                mutate { $0.forget(id, because: lost) }
                return
            }
            var followUps: [FollowUp] = []
            mutate { followUps = otherwise(&$0, error) }
            for case .read(let id) in followUps {
                Task { await self.read(id) }
            }
        }
    }

    // MARK: Helpers

    private func read(_ id: String) async {
        await perform(.detail(id), .issue(id)) { service in
            try await service.readIssue(id: id)
        } apply: { state, detail in
            if let cached = state.details[id], cached.fields.version > detail.fields.version { return }
            state.details[id] = detail
            state.replaceRow(detail.fields)
            if state.openIssue?.id == id { state.openIssue?.status = .loaded }
        } otherwise: { state, error in
            if state.openIssue?.id == id { state.openIssue?.status = .failed(error.readFailure) }
            return []
        }
    }

    private func refreshAll() async {
        async let list: Void = reload()
        if let open = snapshot.openIssue?.id {
            await read(open)
        }
        await list
    }

    private func revoke() {
        end(.deviceRevoked)
        onRevoked()
    }

    /// Starts a new access scope: nothing the old one asked for can land.
    private func replaceScope(_ change: (inout IssuesSnapshot) -> Void) {
        scope?.cancelAll()
        scope = Scope()
        mutate { state in
            state.catalogue = nil
            state.groups = []
            state.details = [:]
            state.isCreating = false
            if case .refused = state.phase {} else { state.phase = .loading }
            state.openIssue = state.openIssue.map { .init(id: $0.id, status: .loading) }
            change(&state)
        }
    }

    private func mutate(_ change: (inout IssuesSnapshot) -> Void) {
        var next = snapshot
        change(&next)
        next.version = snapshot.version + 1
        snapshot = next
    }
}

/// Keys of in-flight work. A new request replaces an older one under the same key, and a new
/// list replaces the pages of the list it supersedes.
enum RequestKey: Hashable {
    case list
    case page(String)
    case quickJump
    case detail(String)
    case write(String)
    case create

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

    func hold(_ key: RequestKey, _ token: Int, _ task: Task<Void, Never>) {
        if tokens[key] == token { tasks[key] = task }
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

    mutating func replaceRow(_ item: IssueListItem) {
        for index in groups.indices {
            if let row = groups[index].rows.firstIndex(where: { $0.id == item.id }) {
                groups[index].rows[row] = item
            }
        }
    }

    mutating func setSaving(_ id: String, _ saving: Bool) {
        if openIssue?.id == id { openIssue?.isSaving = saving }
    }

    mutating func setNotice(_ id: String, _ notice: String?) {
        if openIssue?.id == id { openIssue?.notice = notice }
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

    var writeMessage: String {
        switch self {
        case .rejected(let message): message
        case .failure(let failure): failure.screenMessage
        default: "Couldn't save. Try again."
        }
    }
}
