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
        /// A write's result for the member: a refusal, a validation message or a conflict.
        fileprivate(set) var notice: String?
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
    /// When the list last loaded.
    fileprivate(set) var lastReadAt: Date?
    fileprivate(set) var details: [String: IssueDetail] = [:]
    /// Issue IDs in least-recently-used to most-recently-used order for bounded cache eviction.
    fileprivate(set) var detailOrder: [String] = []
    fileprivate(set) var openIssue: OpenIssue?
    fileprivate(set) var quickJump: QuickJump?
    fileprivate(set) var saving: Set<String> = []
    fileprivate(set) var commenting: Set<String> = []
    fileprivate(set) var isCreating = false
    fileprivate(set) var createError: String?
    /// The issue the last confirmed create made, whichever scope asked and whether or not the
    /// list can show it.
    struct CreatedIssue: Equatable, Sendable {
        let id: String
        let identifier: String
        let projectId: String
    }

    fileprivate(set) var created: CreatedIssue?
    /// The row version each issue was last reread for, so a detail older than its row is reread
    /// once and then shown.
    fileprivate(set) var rereads: [String: Int64] = [:]

    var rows: [IssueListItem] { groups.flatMap(\.rows) }
    var openDetail: IssueDetail? { openIssue.flatMap { details[$0.id] } }
}

/// The one owner of Issues state for one paired identity.
///
/// Every service call goes through `start`, and `settle` alone decides whether its result
/// still applies and what an error means. An access change replaces the `Scope`, so nothing an
/// older scope asked for can land; `end()` drops the scope for good. No other code catches an
/// error or compares request tokens.
@MainActor
@Observable
final class IssuesStore {
    /// Default upper bound on cached `IssueDetail` values kept in memory.
    static let defaultMaxCachedDetails = 64

    private(set) var snapshot = IssuesSnapshot()

    @ObservationIgnored private let service: any IssuesService
    /// The unsent text the detail, editor and create screens bind to.
    @ObservationIgnored let drafts: DraftStore
    /// Store-owned Markdown block cache cleared and generation-fenced on refusal or teardown.
    @ObservationIgnored let markdownCache = IssueMarkdownCache()
    @ObservationIgnored private let debounce: Duration
    @ObservationIgnored private let maxCachedDetails: Int
    /// Only asks for the identity check: whether to end the session is decided there.
    @ObservationIgnored private let onRevoked: @MainActor () -> Void
    @ObservationIgnored private let sleep: @Sendable (Duration) async throws -> Void
    @ObservationIgnored private var scope: Scope? = Scope()
    @ObservationIgnored private var isForeground = false
    @ObservationIgnored private var wasAway = false
    /// Every write still running, whichever scope started it: an access change lets writes run
    /// on in a scope it has left, and only the end cancels them.
    @ObservationIgnored private var writes: [Int: Task<Void, Never>] = [:]
    @ObservationIgnored private var nextWrite = 0
    /// Higher live versions seen while a write for a closed issue was in flight, so a stale
    /// write response cannot repopulate the cache before the list reload lands.
    @ObservationIgnored private var invalidatedWriteVersions: [String: Int64] = [:]
    /// Group keys the user manually paged since the latest list load, so background
    /// pagination reconciliation yields ownership of those groups.
    @ObservationIgnored private var manualPageGroups: Set<String> = []
    /// Intended expanded/paged state preserved across superseding same-scope
    /// live reloads while background pagination reconciliation is in flight.
    @ObservationIgnored private var activeReconciliationPlans: [String: PaginationPlan] = [:]

    init(
        service: any IssuesService,
        drafts: DraftStore,
        debounce: Duration = .milliseconds(250),
        maxCachedDetails: Int = defaultMaxCachedDetails,
        onRevoked: @escaping @MainActor () -> Void = {},
        sleep: @escaping @Sendable (Duration) async throws -> Void = { try await Task.sleep(for: $0) }
    ) {
        self.service = service
        self.drafts = drafts
        self.debounce = debounce
        self.maxCachedDetails = max(1, maxCachedDetails)
        self.onRevoked = onRevoked
        self.sleep = sleep
    }

    // MARK: Reads

    func reload(debounced: Bool = false) async {
        await startReload(debounced: debounced)?.value
    }

    private struct PaginationPlan: Sendable {
        let wasExpanded: Bool
        let targetCount: Int
    }

    @discardableResult
    private func startReload(debounced: Bool = false, preservePagination: Bool = false) -> Task<Void, Never>? {
        guard scope != nil else { return nil }
        mutate { $0.listLoading = true }
        let tab = snapshot.tab
        let filters = snapshot.filters
        let plans: [String: PaginationPlan]
        if preservePagination {
            var merged = activeReconciliationPlans
            for group in snapshot.groups {
                let targetCount = group.more == .loading ? group.rows.count + 1 : group.rows.count
                let current = PaginationPlan(wasExpanded: group.more != .unread, targetCount: targetCount)
                if let prior = merged[group.key] {
                    merged[group.key] = PaginationPlan(
                        wasExpanded: prior.wasExpanded || current.wasExpanded,
                        targetCount: max(prior.targetCount, current.targetCount)
                    )
                } else {
                    merged[group.key] = current
                }
            }
            plans = merged
            activeReconciliationPlans = merged
        } else {
            plans = [:]
            activeReconciliationPlans.removeAll()
        }
        let origin = scope
        let read = scope?.beginListRead()
        return start(.list, .account, debounce: debounced ? debounce : nil) { [weak self] service in
            let catalogue = try await service.catalogue()
            // Listen before the list is read, so no edit falls between the two.
            await self?.listen(to: catalogue, in: origin, read: read)
            var resolvedFilters = filters
            if case .project(let key) = resolvedFilters.projectScope, !catalogue.projects.contains(where: { $0.key == key }) {
                resolvedFilters.projectScope = .allProjects
            }
            let list = try await service.listIssues(tab: tab, filters: resolvedFilters)
            let reconciliationPlans = (preservePagination && resolvedFilters == filters) ? plans : [:]
            return ListRead(
                catalogue: catalogue,
                tab: tab,
                filters: resolvedFilters,
                list: list,
                plans: reconciliationPlans
            )
        } apply: { [weak self] state, read in
            self?.manualPageGroups.removeAll()
            self?.activeReconciliationPlans = read.plans
            state.catalogue = read.catalogue
            state.filters = read.filters
            state.groups = Self.mergeAndDeduplicate(
                incoming: read.list.groups,
                previous: state.rows,
                details: state.details
            )
            state.listLoading = false
            state.lastReadAt = Date()
            state.phase = .ready
            // Rows from before an access change stay until this list replaces them; details and
            // Quick Jump matches go with their project.
            let allowed = Set(read.catalogue.projects.map(\.id))
            for detail in state.details.values where !allowed.contains(detail.fields.projectId) {
                state.forget(detail.id, because: .forbidden)
            }
            state.quickJump?.matches?.removeAll { !allowed.contains($0.projectId) }
        } otherwise: { state, error in
            state.listLoading = false
            state.phase = .failed(error.readFailure)
            // A page this reload superseded never landed.
            for index in state.groups.indices where state.groups[index].more == .loading {
                state.groups[index].more = .failed
            }
        }
    }

    /// Merges fresher same-state rows already held on screen or in the detail
    /// cache into `incoming` and deduplicates across all workflow groups by
    /// issue ID and version.
    private static func mergeAndDeduplicate(
        incoming: [IssueGroup],
        previous: [IssueListItem],
        details: [String: IssueDetail]
    ) -> [IssueGroup] {
        let mergedGroups = incoming.map { group in
            var updated = group
            updated.rows = mergeFreshRows(group.rows, previousRows: previous, details: details)
            return updated
        }
        return deduplicateGroups(mergedGroups)
    }

    /// Substitutes fresher same-state versions already held on screen or in the
    /// detail cache so a delayed list or continuation page never regresses a
    /// confirmed save or newer detail read.
    private static func mergeFreshRows(
        _ incoming: [IssueListItem],
        previousRows: [IssueListItem],
        details: [String: IssueDetail]
    ) -> [IssueListItem] {
        var freshestByID = Dictionary(
            previousRows.map { ($0.id, $0) },
            uniquingKeysWith: { a, b in a.version >= b.version ? a : b }
        )
        for detail in details.values {
            let candidate = detail.fields
            if let existing = freshestByID[candidate.id] {
                if candidate.version > existing.version {
                    freshestByID[candidate.id] = candidate
                }
            } else {
                freshestByID[candidate.id] = candidate
            }
        }
        return incoming.map { row in
            if let newer = freshestByID[row.id],
               newer.version > row.version,
               newer.state.id == row.state.id
            {
                return newer
            }
            return row
        }
    }

    /// Keeps only the highest-version occurrence of each issue across all workflow
    /// groups so an issue moved between states during multi-page reconciliation
    /// never appears in two groups at once.
    private static func deduplicateGroups(_ groups: [IssueGroup]) -> [IssueGroup] {
        var winnerByID: [String: (groupIndex: Int, version: Int64)] = [:]
        for (groupIndex, group) in groups.enumerated() {
            for row in group.rows {
                if let existing = winnerByID[row.id] {
                    if row.version >= existing.version {
                        winnerByID[row.id] = (groupIndex, row.version)
                    }
                } else {
                    winnerByID[row.id] = (groupIndex, row.version)
                }
            }
        }
        return groups.enumerated().map { groupIndex, group in
            var updated = group
            var seenInGroup = Set<String>()
            updated.rows = group.rows.filter { row in
                winnerByID[row.id]?.groupIndex == groupIndex && seenInGroup.insert(row.id).inserted
            }
            return updated
        }
    }

    /// Reconciles previously expanded/paged groups AFTER the fresh first page has
    /// already been published, keeping the list responsive and cancelling cleanly
    /// whenever a newer list load, scope swap, or manual page request supersedes it.
    private func startReconcilePagination(
        plans: [String: PaginationPlan],
        tab: IssueListTab,
        filters: IssueFilters,
        origin: Scope
    ) {
        guard origin === scope else { return }
        let token = origin.claim(.reconcilePagination)
        let service = service
        let groupKeys = snapshot.groups.map(\.key)
        let task = Task { [weak self] in
            defer {
                if origin.finish(.reconcilePagination, token), origin === self?.scope {
                    self?.activeReconciliationPlans.removeAll()
                }
            }
            let maxPagesPerGroup = 10
            let maxTotalPages = 12
            var totalPagesFetched = 0
            for groupKey in groupKeys {
                guard let self,
                      !Task.isCancelled,
                      origin === self.scope,
                      origin.isCurrent(.reconcilePagination, token),
                      totalPagesFetched < maxTotalPages,
                      !self.manualPageGroups.contains(groupKey),
                      let plan = plans[groupKey]
                else { continue }
                var pagesFetched = 0
                do {
                    if plan.wasExpanded,
                       let group = self.snapshot.groups.first(where: { $0.key == groupKey }),
                       group.more == .unread
                    {
                        let page = try await service.loadMoreIssues(IssuePageRequest(
                            groupKey: group.key,
                            stateId: group.stateId,
                            stateKind: group.kind,
                            cursor: nil,
                            tab: tab,
                            filters: filters
                        ))
                        guard !Task.isCancelled,
                              origin === self.scope,
                              origin.isCurrent(.reconcilePagination, token)
                        else { return }
                        if self.manualPageGroups.contains(groupKey) { continue }
                        self.applyReconciledPage(page, to: groupKey, replaces: true)
                        pagesFetched += 1
                        totalPagesFetched += 1
                    }
                    while pagesFetched < maxPagesPerGroup,
                          totalPagesFetched < maxTotalPages,
                          !Task.isCancelled,
                          origin === self.scope,
                          origin.isCurrent(.reconcilePagination, token),
                          !self.manualPageGroups.contains(groupKey),
                          let group = self.snapshot.groups.first(where: { $0.key == groupKey }),
                          group.rows.count < plan.targetCount,
                          group.more == .available,
                          let cursor = group.nextCursor
                    {
                        let page = try await service.loadMoreIssues(IssuePageRequest(
                            groupKey: group.key,
                            stateId: group.stateId,
                            stateKind: group.kind,
                            cursor: cursor,
                            tab: tab,
                            filters: filters
                        ))
                        guard !Task.isCancelled,
                              origin === self.scope,
                              origin.isCurrent(.reconcilePagination, token)
                        else { return }
                        if self.manualPageGroups.contains(groupKey) { break }
                        self.applyReconciledPage(page, to: groupKey, replaces: false)
                        pagesFetched += 1
                        totalPagesFetched += 1
                    }
                } catch is CancellationError {
                    return
                } catch let error as IssueServiceError where error == .failure(.deviceRevoked) {
                    if self.scope != nil { self.onRevoked() }
                    return
                } catch let error as IssueServiceError where error == .failure(.forbidden) {
                    if origin === self.scope, origin.isCurrent(.reconcilePagination, token) {
                        self.refuse()
                    }
                    return
                } catch {
                    guard !Task.isCancelled,
                          origin === self.scope,
                          origin.isCurrent(.reconcilePagination, token),
                          !self.manualPageGroups.contains(groupKey)
                    else { continue }
                    self.mutate { state in
                        if let index = state.groups.firstIndex(where: { $0.key == groupKey }) {
                            state.groups[index].more = .failed
                        }
                    }
                }
            }
        }
        origin.hold(.reconcilePagination, task)
    }

    private func applyReconciledPage(_ page: IssuePageResponse, to groupKey: String, replaces: Bool) {
        mutate { state in
            Self.applyPage(page, to: groupKey, replaces: replaces, in: &state)
        }
    }

    private static func applyPage(
        _ page: IssuePageResponse,
        to groupKey: String,
        replaces: Bool,
        in state: inout IssuesSnapshot
    ) {
        guard let index = state.groups.firstIndex(where: { $0.key == groupKey }) else { return }
        let mergedItems = mergeFreshRows(page.items, previousRows: state.rows, details: state.details)
        if replaces {
            state.groups[index].rows = mergedItems
        } else {
            for item in mergedItems {
                if let existingIndex = state.groups[index].rows.firstIndex(where: { $0.id == item.id }) {
                    if item.version > state.groups[index].rows[existingIndex].version {
                        state.groups[index].rows[existingIndex] = item
                    }
                } else {
                    state.groups[index].rows.append(item)
                }
            }
        }
        state.groups[index].more = page.more
        state.groups[index].nextCursor = page.nextCursor
        state.groups = deduplicateGroups(state.groups)
    }

    func select(tab: IssueListTab) async {
        guard scope != nil, snapshot.tab != tab else { return }
        mutate { $0.tab = tab }
        await reload()
    }

    func search(_ text: String) async {
        var filters = snapshot.filters
        filters.searchQuery = text
        await setFilters(filters)
    }

    /// Applies new filters. A change to the search text waits for the debounce.
    func setFilters(_ filters: IssueFilters) async {
        guard scope != nil, snapshot.filters != filters else { return }
        let debounced = filters.searchQuery != snapshot.filters.searchQuery
        mutate { $0.filters = filters }
        await reload(debounced: debounced)
    }

    func loadMore(group key: String) async {
        guard scope != nil, !snapshot.listLoading,
              let index = snapshot.groups.firstIndex(where: { $0.key == key }),
              [.available, .unread, .failed].contains(snapshot.groups[index].more)
        else { return }
        let group = snapshot.groups[index]
        let replaces = group.more == .unread
        manualPageGroups.insert(key)
        mutate { $0.groups[index].more = .loading }
        let request = IssuePageRequest(
            groupKey: key, stateId: group.stateId, stateKind: group.kind,
            cursor: group.nextCursor, tab: snapshot.tab, filters: snapshot.filters
        )
        await start(.page(key), .account) { service in
            try await service.loadMoreIssues(request)
        } apply: { state, page in
            Self.applyPage(page, to: key, replaces: replaces, in: &state)
        } otherwise: { state, _ in
            if let index = state.groups.firstIndex(where: { $0.key == key }) {
                state.groups[index].more = .failed
            }
        }?.value
    }

    func quickJump(_ query: String) async {
        await startQuickJump(query)?.value
    }

    private func startQuickJump(_ query: String) -> Task<Void, Never>? {
        guard let scope else { return nil }
        // Matches for another query never stand in for this one's.
        mutate { $0.quickJump = .init(query: query, matches: $0.quickJump?.query == query ? $0.quickJump?.matches : nil) }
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

    func dismissNotice(_ id: String) {
        mutate { $0.setNotice(id, nil) }
    }

    func closeQuickJump() {
        scope?.cancel(.quickJump)
        mutate { $0.quickJump = nil }
    }

    func open(_ id: String) async {
        guard scope != nil else { return }
        mutate {
            $0.openIssue = .init(id: id, status: $0.details[id] == nil ? .loading : .loaded)
            if $0.details[id] != nil { $0.touchDetail(id) }
        }
        await startRead(id)?.value
    }

    /// Starts a new access scope, so nothing the old one asked for can land. What it showed
    /// stays until the new scope's reads replace it: the list never goes blank.
    func accessChanged() async {
        for task in swapScope() { await task?.value }
    }

    /// Cancels the old scope's reads and its subscription, and starts the new scope's reads,
    /// all without suspending.
    @discardableResult
    private func swapScope() -> [Task<Void, Never>?] {
        guard let old = scope else { return [] }
        old.cancelReads()
        scope = Scope()
        invalidatedWriteVersions.removeAll()
        manualPageGroups.removeAll()
        activeReconciliationPlans.removeAll()
        return refresh()
    }

    // MARK: Live updates

    /// The longest first reconnect delay; each further end in a row doubles it, up to five
    /// minutes, less up to a quarter of jitter.
    static let firstReconnect = Duration.seconds(1)
    /// How long a stream must stay open before its end counts as a fresh start.
    static let stableStream = Duration.seconds(60)
    /// The API refuses a subscription to no projects or to more than this many.
    static let maxLiveProjects = 64

    static func reconnectDelay(after ends: Int) -> Duration {
        let ceiling = min(Double(1 << min(ends, 16)), 300)
        return .seconds(ceiling * Double.random(in: 0.75...1))
    }

    /// The app became active or went to the background; the paired session reports it, whatever
    /// screen shows. While active, the current scope follows its projects' live updates; the
    /// background ends the subscription, and coming back catches up first.
    func setForeground(_ active: Bool) {
        guard let scope, active != isForeground else { return }
        isForeground = active
        guard active else {
            scope.stopLive()
            wasAway = true
            return
        }
        if wasAway, snapshot.hasLoadedContent {
            refresh()
        } else {
            followLive()
        }
        wasAway = false
    }

    /// Subscribes the current scope to its projects' updates: one subscription per scope, made
    /// again only when the scope's projects change.
    /// Follows the projects a list read found, unless a newer read or scope replaced it.
    private func listen(to catalogue: IssueCatalogue, in origin: Scope?, read: Int?) {
        guard let origin, origin === scope, origin.isLatestListRead(read) else { return }
        followLive(catalogue)
    }

    /// Live events ask for one reload of the list, after a wait that later events do not extend.
    /// It never cancels a list read that is running: it waits for that read to land, then reloads
    /// once. Nothing is reloaded before the first list has landed.
    private func requestLiveReload() {
        guard let scope, snapshot.hasLoadedContent, !scope.hasTrailingReload else { return }
        let sleep = sleep
        let wait = debounce
        scope.trailReload(Task { [weak self] in
            if wait > .zero, (try? await sleep(wait)) == nil { return }
            while let running = scope.running(.list), !Task.isCancelled {
                await running.value
                if scope.running(.list) == running { break }
            }
            guard !Task.isCancelled, let self, scope === self.scope else { return }
            scope.trailReload(nil)
            startReload(preservePagination: true)
        })
    }

    private func followLive(_ catalogue: IssueCatalogue? = nil) {
        guard isForeground, let scope, !scope.isWaitingToReconnect, let catalogue = catalogue ?? snapshot.catalogue else {
            return
        }
        let keys = catalogue.projects.map(\.key).sorted()
        // The API refuses these on purpose, so they mean no live updates; catch-ups still run.
        guard (1...Self.maxLiveProjects).contains(keys.count), scope.liveKeys != keys else { return }
        let events = service.updates(projectKeys: keys)
        let live = Task { [weak self] in
            for await event in events {
                // A stopped or replaced subscription's last event changes nothing.
                guard !Task.isCancelled else { return }
                scope.ends = 0
                self?.receive(event, in: scope)
            }
            guard !Task.isCancelled else { return }
            self?.streamEnded(in: scope)
        }
        let sleep = sleep
        let stable = Task { [weak scope] in
            guard (try? await sleep(Self.stableStream)) != nil, !Task.isCancelled else { return }
            scope?.ends = 0
        }
        scope.follow(keys, live: live, stable: stable)
    }

    /// The server closed or refused the stream. The store owns reconnection: after a delay that
    /// grows with each end in a row, it catches up once and subscribes again.
    private func streamEnded(in origin: Scope) {
        guard origin === scope else { return }
        origin.stopLive()
        let delay = Self.reconnectDelay(after: origin.ends)
        origin.ends += 1
        let sleep = sleep
        origin.waitToReconnect(Task { [weak self] in
            guard (try? await sleep(delay)) != nil, !Task.isCancelled, let self, origin === scope else { return }
            origin.waitToReconnect(nil)
            refresh()
            followLive()
        })
    }

    private func receive(_ event: IssueLiveEvent, in origin: Scope) {
        guard origin === scope else { return }
        switch event {
        case .accessChanged:
            swapScope()
        case .resyncRequired:
            refresh()
        case .issueChanged(let change):
            let id = change.issueId
            // A list of one project cannot show another project's issues.
            if case .project(let key) = snapshot.filters.projectScope, change.projectKey != key { return }
            guard max(snapshot.details[id]?.fields.version ?? .min, snapshot.row(id)?.version ?? .min) < change.version
            else { return }
            if snapshot.shows(id) {
                _ = startRead(id)
                // An open issue that is not listed here may have moved into this tab.
                if snapshot.row(id) == nil { requestLiveReload() }
            } else {
                // Cancel any in-flight detail read so a stale response cannot repopulate the cache.
                // Keep cached details that hold unsent edit or comment drafts so offline reopens
                // never hide a member's draft.
                origin.cancel(.detail(id))
                if snapshot.saving.contains(id) || snapshot.commenting.contains(id) {
                    invalidatedWriteVersions[id] = max(invalidatedWriteVersions[id] ?? .min, change.version)
                }
                let keepForDraft = drafts.protectedIssueIDs.contains(id)
                if !keepForDraft, snapshot.details[id] != nil {
                    mutate { $0.evictCachedDetail(id) }
                }
                requestLiveReload()
            }
        }
    }

    /// Reloads the list and rereads the open issue and Quick Jump. Each is started before any
    /// suspension, so it belongs to the current scope: a later refusal, close or access change
    /// cancels it like any other request.
    @discardableResult
    private func refresh() -> [Task<Void, Never>?] {
        [
            startReload(),
            snapshot.openIssue.flatMap { startRead($0.id) },
            snapshot.quickJump.flatMap { startQuickJump($0.query) },
        ]
    }

    /// Ends the store for good: in-flight work is cancelled and every later result is dropped.
    func end() {
        scope?.cancelAll()
        scope = nil
        for write in writes.values { write.cancel() }
        writes.removeAll()
        invalidatedWriteVersions.removeAll()
        manualPageGroups.removeAll()
        activeReconciliationPlans.removeAll()
        snapshot = IssuesSnapshot(phase: .ended)
        drafts.removeAll()
        markdownCache.removeAll()
        IssueMarkdownCache.shared.removeAll()
    }

    // MARK: Writes

    /// The edit to show for an issue, only while the device can read that issue.
    func edit(for id: String) -> DraftStore.Edit? {
        snapshot.details[id] == nil ? nil : drafts.edits[id]
    }

    /// Saves the issue's edit as a sparse update against the version the edit was made on.
    func save(_ id: String) async {
        guard scope != nil, !snapshot.saving.contains(id), let edit = drafts.edits[id] else { return }
        switch edit.submission {
        case .invalid(let message): mutate { $0.setNotice(id, message) }
        case .unchanged: drafts.cancelEditing(id)
        case .request(let request): await update(request, submitted: edit)
        }
    }

    func changeState(_ id: String, to stateId: String) async {
        guard let detail = snapshot.details[id], detail.fields.state.id != stateId else { return }
        await update(IssueUpdateRequest(issueId: id, expectedVersion: detail.fields.version, stateId: stateId))
    }

    func changeAssignee(_ id: String, to assigneeId: String?) async {
        guard let detail = snapshot.details[id], detail.fields.assignee?.userId != assigneeId else { return }
        let change = assigneeId.map(IssueAssigneeChange.assign) ?? .unassign
        await update(IssueUpdateRequest(issueId: id, expectedVersion: detail.fields.version, assigneeChange: change))
    }

    func comment(on id: String) async {
        guard scope != nil, !snapshot.commenting.contains(id), let text = drafts.comments[id] else { return }
        let body: String
        switch IssueWriteValidation.validateComment(text) {
        case .success(let valid): body = valid
        case .failure(let message): return mutate { $0.setNotice(id, message) }
        }
        mutate {
            $0.commenting.insert(id)
            $0.setNotice(id, nil)
        }
        let sent = drafts.sent(id)
        let confirm = Effect<IssueDetail>(confirmed: { [drafts] _ in drafts.confirmComment(id, submitted: text) }) { [drafts] in
            drafts.discard(id, unchangedSince: sent)
        }
        let maxCachedDetails = maxCachedDetails
        let drafts = drafts
        await start(.comment(id), .issue(id), effect: confirm) { service in
            try await service.addComment(IssueCommentCreateRequest(issueId: id, body: body))
        } apply: { [weak self] state, updated in
            let floor = self?.invalidatedWriteVersions[id] ?? .min
            if updated.fields.version >= floor {
                state.store(updated, maxCachedDetails: maxCachedDetails, protectedIDs: drafts.protectedIssueIDs)
            } else if !state.shows(id),
                      !drafts.protectedIssueIDs.contains(id),
                      let cached = state.details[id],
                      cached.fields.version < floor
            {
                state.evictCachedDetail(id)
            }
        } otherwise: { state, error in
            state.setNotice(id, error.writeMessage)
        }?.value
        if !snapshot.saving.contains(id), !snapshot.commenting.contains(id) {
            invalidatedWriteVersions.removeValue(forKey: id)
        }
    }

    /// Creates an issue from the new-issue draft and opens it if its project is visible.
    func create(in projectId: String) async {
        guard scope != nil, !snapshot.isCreating else { return }
        let draft = drafts.newIssue
        let title: String
        switch IssueWriteValidation.validateTitle(draft.title) {
        case .success(let valid): title = valid
        case .failure(let message): return mutate { $0.createError = message }
        }
        if let message = IssueWriteValidation.validateDescription(draft.description) {
            return mutate { $0.createError = message }
        }
        let description = draft.description.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : draft.description
        mutate {
            $0.isCreating = true
            $0.createError = nil
            $0.created = nil
        }
        let confirm = Effect<IssueDetail>(confirmed: { [weak self, drafts] created in
            drafts.confirmNewIssue(draft)
            self?.mutate {
                $0.created = .init(id: created.id, identifier: created.fields.identifier, projectId: created.fields.projectId)
            }
        }) { [drafts] in
            if drafts.newIssue == draft { drafts.newIssue = .init() }
        }
        let maxCachedDetails = maxCachedDetails
        let drafts = drafts
        await start(.create, .project, effect: confirm) { service in
            try await service.createIssue(IssueCreateRequest(projectId: projectId, title: title, description: description))
        } apply: { state, created in
            // The workspace decides whether to select it; the open issue stays the member's.
            state.store(created, maxCachedDetails: maxCachedDetails, protectedIDs: drafts.protectedIssueIDs)
        } otherwise: { state, error in
            state.createError = error.writeMessage
        }?.value
    }

    /// Sends one update. `submitted` is the edit it came from, which the server's answer settles.
    private func update(_ request: IssueUpdateRequest, submitted: DraftStore.Edit? = nil) async {
        let id = request.issueId
        guard scope != nil, !snapshot.saving.contains(id) else { return }
        mutate {
            $0.saving.insert(id)
            $0.setNotice(id, nil)
        }
        let sent = drafts.sent(id)
        let confirm = Effect<IssueDetail>(confirmed: { [drafts] saved in
            if let submitted { drafts.confirm(id, submitted: submitted, saved: saved) }
        }) { [drafts] in
            drafts.discard(id, unchangedSince: sent)
        }
        let maxCachedDetails = maxCachedDetails
        let drafts = drafts
        await start(.update(id), .issue(id), effect: confirm) { service in
            try await service.updateIssue(request)
        } apply: { [weak self] state, saved in
            let floor = self?.invalidatedWriteVersions[id] ?? .min
            if saved.fields.version >= floor {
                state.store(saved, maxCachedDetails: maxCachedDetails, protectedIDs: drafts.protectedIssueIDs)
            } else if !state.shows(id),
                      !drafts.protectedIssueIDs.contains(id),
                      let cached = state.details[id],
                      cached.fields.version < floor
            {
                state.evictCachedDetail(id)
            }
        } otherwise: { [weak self] state, error in
            guard case .staleVersion(let latest) = error else { return state.setNotice(id, error.writeMessage) }
            state.setNotice(id, "This issue was updated elsewhere. Your unsent text is still here.")
            if let latest, latest.fields.version >= (self?.invalidatedWriteVersions[id] ?? .min) {
                state.store(latest, maxCachedDetails: maxCachedDetails, protectedIDs: drafts.protectedIssueIDs)
            }
        }?.value
        if !snapshot.saving.contains(id), !snapshot.commenting.contains(id) {
            invalidatedWriteVersions.removeValue(forKey: id)
        }
        // A confirmed state change can move the row to another group, or out of this tab.
        if let stateId = request.stateId, snapshot.details[id]?.fields.state.id == stateId {
            await reload()
        }
    }

    // MARK: The one gateway

    private enum Level: Equatable {
        case account
        /// A create: a refusal concerns that write, not the account or an issue.
        case project
        case issue(String)
    }

    private struct ListRead: Sendable {
        let catalogue: IssueCatalogue
        let tab: IssueListTab
        let filters: IssueFilters
        let list: IssueListResponse
        let plans: [String: PaginationPlan]
    }

    /// What a write's answer does to the drafts. It belongs to the session, so it runs whichever
    /// scope asked.
    private struct Effect<Value> {
        let confirmed: @MainActor (Value) -> Void
        let refused: @MainActor () -> Void
    }

    /// Every service call starts here. It claims `key` in the current scope and starts the
    /// request without suspending, so the request belongs to that scope from the start.
    @discardableResult
    private func start<Value: Sendable>(
        _ key: RequestKey,
        _ level: Level,
        debounce: Duration? = nil,
        effect: Effect<Value>? = nil,
        _ call: @escaping @Sendable (any IssuesService) async throws -> Value,
        apply: @escaping @MainActor (inout IssuesSnapshot, Value) -> Void,
        otherwise: @escaping @MainActor (inout IssuesSnapshot, IssueServiceError) -> Void = { _, _ in }
    ) -> Task<Void, Never>? {
        guard let scope else { return nil }
        let token = scope.claim(key)
        let service = service
        var write: Int?
        if key.isWrite {
            nextWrite += 1
            write = nextWrite
        }
        let sleep = sleep
        let task = Task { [weak self] in
            if let debounce, debounce > .zero { try? await sleep(debounce) }
            await self?.settle(key, token, scope, level, effect, { try await call(service) }, apply, otherwise)
            if let write { self?.writes[write] = nil }
        }
        scope.hold(key, task)
        if let write { writes[write] = task }
        return task
    }

    /// Runs one call, unless it was cancelled first, and decides what its outcome means. The
    /// order matters: an ended store drops everything; a write is no longer in flight, whichever
    /// scope asked; a revocation is always reported; a write's answer settles its drafts; and
    /// only then does the one staleness check decide whether the outcome may touch the snapshot.
    private func settle<Value: Sendable>(
        _ key: RequestKey,
        _ token: Int,
        _ origin: Scope,
        _ level: Level,
        _ effect: Effect<Value>?,
        _ call: () async throws -> Value,
        _ apply: (inout IssuesSnapshot, Value) -> Void,
        _ otherwise: (inout IssuesSnapshot, IssueServiceError) -> Void
    ) async {
        let outcome: Result<Value, IssueServiceError>
        do {
            // Nothing is sent once the request was cancelled or the store has ended.
            try Task.checkCancellation()
            guard scope != nil else { throw CancellationError() }
            outcome = .success(try await call())
        } catch {
            outcome = .failure(error as? IssueServiceError ?? .failure(.unknown))
        }
        guard scope != nil else { return }
        if key.isWrite { mutate { $0.finishWrite(key) } }
        if case .failure(.failure(.deviceRevoked)) = outcome { onRevoked() }
        switch outcome {
        case .success(let value): effect?.confirmed(value)
        case .failure(let error) where error.lostAccess != nil: effect?.refused()
        case .failure: break
        }
        guard origin === scope, origin.finish(key, token) else {
            // The server applied a write an older scope asked for: reread it here if it is shown.
            if case .success = outcome, key.isWrite, case .issue(let id) = level, snapshot.shows(id) {
                _ = startRead(id)
            }
            return
        }
        switch outcome {
        case .success(let value):
            let row = levelRow(level)
            mutate { apply(&$0, value) }
            // A read that moved its row to another state or assignee regroups the list.
            if key.isRead, let row, let moved = levelRow(level),
               moved.state.id != row.state.id || moved.assignee?.userId != row.assignee?.userId
            {
                requestLiveReload()
            }
            // A new list may bring the scope's projects: follow their updates.
            if key == .list {
                followLive()
                if let read = value as? ListRead, !read.plans.isEmpty {
                    startReconcilePagination(
                        plans: read.plans,
                        tab: read.tab,
                        filters: read.filters,
                        origin: origin
                    )
                }
            }
            // A detail older than its row was not cached: read the issue again, once per row version.
            if case .issue(let id) = level, let version = snapshot.rereadVersion(id) {
                mutate { $0.rereads[id] = version }
                _ = startRead(id)
            }
        case .failure(.failure(.forbidden)) where level == .account:
            refuse()
        case .failure(let error):
            if case .issue(let id) = level, let lost = error.lostAccess {
                mutate { $0.forget(id, because: lost) }
            } else {
                mutate { otherwise(&$0, error) }
                // A conflict without the latest version rereads it; the drafts stay.
                if case .issue(let id) = level, case .staleVersion(nil) = error { _ = startRead(id) }
            }
        }
    }

    // MARK: Helpers

    private func startRead(_ id: String) -> Task<Void, Never>? {
        let maxCachedDetails = maxCachedDetails
        let drafts = drafts
        return start(.detail(id), .issue(id)) { service in
            try await service.readIssue(id: id)
        } apply: { state, detail in
            state.store(detail, maxCachedDetails: maxCachedDetails, protectedIDs: drafts.protectedIssueIDs)
        } otherwise: { state, error in
            if state.openIssue?.id == id { state.openIssue?.status = .failed(error.readFailure) }
        }
    }

    /// The account is refused: a new scope starts and nothing read before is kept.
    private func refuse() {
        scope?.cancelReads()
        scope = Scope()
        invalidatedWriteVersions.removeAll()
        manualPageGroups.removeAll()
        activeReconciliationPlans.removeAll()
        markdownCache.removeAll()
        IssueMarkdownCache.shared.removeAll()
        snapshot = IssuesSnapshot(
            phase: .refused, tab: snapshot.tab, filters: snapshot.filters,
            saving: snapshot.saving, commenting: snapshot.commenting, isCreating: snapshot.isCreating,
            created: snapshot.created
        )
    }

    private func levelRow(_ level: Level) -> IssueListItem? {
        guard case .issue(let id) = level else { return nil }
        return snapshot.row(id)
    }

    private func mutate(_ change: (inout IssuesSnapshot) -> Void) {
        var next = snapshot
        change(&next)
        snapshot = next
        drafts.follow(next.details)
    }
}

/// Keys of in-flight work. A new request replaces an older one under the same key, and a new
/// list replaces the pages of the list it supersedes.
private enum RequestKey: Hashable {
    case list
    case reconcilePagination
    case page(String)
    case quickJump
    case detail(String)
    case update(String)
    case comment(String)
    case create

    var isRead: Bool {
        if case .detail = self { return true }
        return false
    }

    var isWrite: Bool {
        switch self {
        case .update, .comment, .create: true
        case .list, .reconcilePagination, .page, .quickJump, .detail: false
        }
    }

    func supersedes(_ other: RequestKey) -> Bool {
        if self == other { return true }
        if case .list = self, case .page = other { return true }
        if case .list = self, case .reconcilePagination = other { return true }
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

    func isCurrent(_ key: RequestKey, _ token: Int) -> Bool {
        tokens[key] == token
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

    /// Cancels the reads. Writes run on, because the server may already be applying them; their
    /// answers settle their drafts and flags from here.
    func cancelReads() {
        for key in Set(tokens.keys).union(tasks.keys) where !key.isWrite {
            cancel(key)
        }
        trailing?.cancel()
        trailing = nil
        stopLive()
    }

    /// The project keys this scope's live subscription follows.
    private(set) var liveKeys: [String]?
    /// Streams that ended in a row without staying open or delivering an event.
    var ends = 0
    private var live: Task<Void, Never>?
    private var stable: Task<Void, Never>?
    private var reconnect: Task<Void, Never>?

    var isWaitingToReconnect: Bool { reconnect != nil }

    /// List reads started in this scope, so a superseded read's catalogue is not followed.
    private var listReads = 0
    private var trailing: Task<Void, Never>?

    func beginListRead() -> Int {
        listReads += 1
        return listReads
    }

    func isLatestListRead(_ read: Int?) -> Bool { read == listReads }

    var hasTrailingReload: Bool { trailing != nil }

    func trailReload(_ task: Task<Void, Never>?) {
        trailing = task
    }

    func running(_ key: RequestKey) -> Task<Void, Never>? { tasks[key] }

    func follow(_ keys: [String], live: Task<Void, Never>, stable: Task<Void, Never>) {
        stopLive()
        liveKeys = keys
        self.live = live
        self.stable = stable
    }

    func waitToReconnect(_ task: Task<Void, Never>?) {
        reconnect = task
    }

    func stopLive() {
        for task in [live, stable, reconnect] { task?.cancel() }
        live = nil
        stable = nil
        reconnect = nil
        liveKeys = nil
    }

    func cancelAll() {
        for task in tasks.values { task.cancel() }
        tasks.removeAll()
        tokens.removeAll()
        trailing?.cancel()
        trailing = nil
        stopLive()
    }
}

private extension IssuesSnapshot {
    /// Drops one issue the API no longer lets this device read.
    mutating func forget(_ id: String, because failure: IssueFailure) {
        evictCachedDetail(id)
        for index in groups.indices {
            groups[index].rows.removeAll { $0.id == id }
        }
        quickJump?.matches?.removeAll { $0.id == id }
        if openIssue?.id == id {
            openIssue = .init(id: id, status: .unavailable(failure))
        }
    }

    mutating func evictCachedDetail(_ id: String) {
        details[id] = nil
        detailOrder.removeAll { $0 == id }
        rereads[id] = nil
    }

    mutating func touchDetail(_ id: String) {
        detailOrder.removeAll { $0 == id }
        detailOrder.append(id)
    }

    /// Caches a detail and shows it in its row and when open, unless the catalogue no longer
    /// shows its project or a newer version is cached or listed.
    mutating func store(_ detail: IssueDetail, maxCachedDetails: Int, protectedIDs: Set<String> = []) {
        if let catalogue, !catalogue.projects.contains(where: { $0.id == detail.fields.projectId }) {
            if openIssue?.id == detail.id { openIssue = .init(id: detail.id, status: .unavailable(.forbidden)) }
            return
        }
        if let cached = details[detail.id], cached.fields.version > detail.fields.version { return }
        // An older detail waits for one reread of the row's version, then shows.
        if let row = row(detail.id), row.version > detail.fields.version, rereads[detail.id] != row.version { return }
        details[detail.id] = detail
        touchDetail(detail.id)
        while details.count > maxCachedDetails {
            guard let evictIndex = detailOrder.firstIndex(where: { $0 != openIssue?.id && !protectedIDs.contains($0) }) else {
                break
            }
            let evicted = detailOrder.remove(at: evictIndex)
            details[evicted] = nil
            rereads[evicted] = nil
        }
        replaceRow(detail.fields)
        if openIssue?.id == detail.id { openIssue?.status = .loaded }
    }

    func row(_ id: String) -> IssueListItem? {
        rows.first { $0.id == id }
    }

    func shows(_ id: String) -> Bool {
        guard let openIssue, openIssue.id == id else { return false }
        if case .unavailable = openIssue.status { return false }
        return true
    }

    /// The row version to reread the open issue for, when its detail is missing or older than
    /// the row and that version has not been reread yet.
    func rereadVersion(_ id: String) -> Int64? {
        guard openIssue?.id == id, let row = row(id), rereads[id] != row.version else { return nil }
        return (details[id]?.fields.version ?? .min) < row.version ? row.version : nil
    }

    mutating func finishWrite(_ key: RequestKey) {
        switch key {
        case .update(let id): saving.remove(id)
        case .comment(let id): commenting.remove(id)
        case .create: isCreating = false
        default: break
        }
    }

    mutating func setNotice(_ id: String, _ notice: String?) {
        if openIssue?.id == id { openIssue?.notice = notice }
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

    var writeMessage: String {
        switch self {
        case .rejected(let message): message
        case .failure(let failure): failure.screenMessage
        case .notFound: "This issue could not be found."
        case .staleVersion: "This issue was updated elsewhere."
        }
    }
}
