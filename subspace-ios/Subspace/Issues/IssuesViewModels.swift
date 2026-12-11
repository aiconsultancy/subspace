import Foundation
import Observation

enum IssueValidationResult {
    case success(String)
    case failure(String)
}

// Ported until the core exposes it (B4)
enum IssueWriteValidation {
    static let maxTitleUTF16Count = 200
    static let maxDescriptionUTF16Count = 50_000
    static let maxCommentUTF16Count = 50_000

    static func validateTitle(_ rawTitle: String) -> IssueValidationResult {
        let trimmed = rawTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty
            || trimmed.contains(where: { $0 == "\n" || $0 == "\r" || $0 == "\0" })
            || trimmed.utf16.count > maxTitleUTF16Count
        {
            return .failure("Enter a title of 1 to 200 characters on a single line.")
        }
        return .success(trimmed)
    }

    static func validateDescription(_ description: String) -> String? {
        if description.contains("\0") || description.utf16.count > maxDescriptionUTF16Count {
            return "Write a description of 50,000 characters or fewer."
        }
        return nil
    }

    static func validateComment(_ rawComment: String) -> IssueValidationResult {
        let normalized = rawComment
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        let trimmed = normalized.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty
            || normalized.contains("\0")
            || normalized.utf16.count > maxCommentUTF16Count
        {
            return .failure("Enter a comment of at most 50,000 characters.")
        }
        return .success(trimmed)
    }
}

@MainActor
@Observable
public final class IssuesListViewModel {
    public let service: any IssuesService
    public var tab: IssueListTab
    public var filters: IssueFilters
    public private(set) var groups: [IssueGroup] = []
    public private(set) var projects: [IssueProject] = []
    public private(set) var assignees: [IssuePerson] = []
    public private(set) var currentUser: IssuePerson?
    public private(set) var myIssuesCount: Int?
    public private(set) var hiddenSubissuesCount: Int?
    public private(set) var status: IssueListStatus = .idle
    public private(set) var lastReadAt: Date?
    public private(set) var hasLoadedContent: Bool = false

    public var selectedIssueID: String?
    public var isShowingCreateSheet: Bool = false
    public var isShowingQuickJump: Bool = false
    public var quickJumpQuery: String = ""

    private var quickJumpRemoteMatches: [IssueListItem]?
    private var cachedDetailsById: [String: IssueDetail] = [:]
    private var activeDetailViewModelStorage: IssueDetailViewModel?
    private var detailViewModelsById: [String: IssueDetailViewModel] = [:]
    private var listRevision = 0
    public private(set) var accessGeneration = 0
    private var pendingAccessReconciliation = false
    private var displayedTab: IssueListTab?
    private var displayedFilters: IssueFilters?
    private var searchTask: Task<Void, Never>?
    private var quickJumpTask: Task<Void, Never>?
    private var liveReloadTask: Task<Void, Never>?
    private weak var activeCreateViewModel: IssueCreateViewModel?
    private var liveReads: [String: Task<IssueDetail, Error>] = [:]
    private let onDeviceRevokedSignal: () -> Void

    public init(
        service: any IssuesService,
        tab: IssueListTab = .active,
        filters: IssueFilters = IssueFilters(),
        selectedIssueID: String? = nil,
        onDeviceRevokedSignal: @escaping () -> Void = {}
    ) {
        self.service = service
        self.tab = tab
        self.filters = filters
        self.selectedIssueID = selectedIssueID
        self.onDeviceRevokedSignal = onDeviceRevokedSignal
    }

    /// Returns the offline failure when previously loaded rows are kept under the Offline banner.
    public var offlineFailure: IssueFailure? {
        if hasLoadedContent, case .failed(let failure) = status, failure.keepsContent {
            return failure
        }
        return nil
    }

    /// Returns a non-offline failure when previously loaded rows are kept under an error banner.
    public var readErrorFailure: IssueFailure? {
        if hasLoadedContent, case .failed(let failure) = status, !failure.keepsContent {
            return failure
        }
        return nil
    }

    /// Returns a full-screen failure when no content is kept.
    public var fullScreenFailure: IssueFailure? {
        if !hasLoadedContent, case .failed(let failure) = status {
            return failure
        }
        return nil
    }

    public var editableProjects: [IssueProject] {
        projects.filter(\.isEditable)
    }

    public var allLoadedItems: [IssueListItem] {
        groups.flatMap(\.rows)
    }

    public var emptyStateMessage: String {
        if filters.assignedToMe && tab != .myIssues {
            return IssueListTab.myIssues.emptyMessage
        }
        if !filters.searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return "No matching issues"
        }
        return tab.emptyMessage
    }

    public var quickJumpMatches: [IssueListItem] {
        let query = quickJumpQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !query.isEmpty else { return allLoadedItems }
        let candidates = quickJumpRemoteMatches ?? localQuickJumpCandidates(for: query)
        return prioritizeExactMatch(in: candidates, query: query)
    }

    /// Vends and retains the detail view model for the currently open issue so resizing Split View
    /// or Stage Manager preserves selection and unsaved drafts, and foreground live updates reach
    /// the open issue immediately.
    public func detailViewModel(for issueId: String) -> IssueDetailViewModel {
        if let existing = detailViewModelsById[issueId] {
            existing.projects = projects
            existing.assignees = assignees
            activeDetailViewModelStorage = existing
            return existing
        }
        let generation = accessGeneration
        let created = IssueDetailViewModel(
            issueId: issueId,
            service: service,
            initialDetail: cachedDetailsById[issueId],
            projects: projects,
            assignees: assignees
        )
        bindCallbacks(created, generation: generation)
        activeDetailViewModelStorage = created
        detailViewModelsById[issueId] = created
        return created
    }

    private func bindCallbacks(_ model: IssueDetailViewModel, generation: Int) {
        let issueId = model.issueId
        model.onIssueUpdated = { [weak self] updated in
            self?.recordUpdatedDetail(updated, expectedGeneration: generation)
        }
        model.onDeviceRevoked = { [weak self] in
            self?.handleDeviceRevoked()
        }
        model.onAccessLost = { [weak self] failure in
            guard self?.accessGeneration == generation else { return }
            self?.evictIssue(issueId, failure: failure)
        }
    }

    public func cachedDetail(for issueId: String) -> IssueDetail? {
        cachedDetailsById[issueId]
    }

    public func load(now: Date = Date()) async {
        listRevision += 1
        let revision = listRevision
        let requestedTab = tab
        var requestedFilters = filters
        status = .loading
        do {
            let catalogue = try await service.catalogue()
            guard revision == listRevision else { return }
            projects = catalogue.projects
            assignees = catalogue.assignees
            currentUser = catalogue.currentUser
            let allowedProjectIDs = Set(catalogue.projects.map(\.id))
            let allowedProjectKeys = Set(catalogue.projects.map(\.key))
            if case .project(let key) = requestedFilters.projectScope,
                !allowedProjectKeys.contains(key)
            {
                requestedFilters.projectScope = .allProjects
                filters.projectScope = .allProjects
            }
            evictDisallowedProjects(allowedProjectIDs: allowedProjectIDs)
            let response = try await service.listIssues(tab: requestedTab, filters: requestedFilters)
            guard revision == listRevision else { return }
            groups = response.groups
            displayedTab = requestedTab
            displayedFilters = requestedFilters
            myIssuesCount = response.myIssuesCount
            hiddenSubissuesCount = response.hiddenSubissuesCount
            lastReadAt = now
            hasLoadedContent = true
            status = .idle
            if let active = activeDetailViewModelStorage {
                active.projects = catalogue.projects
                active.assignees = catalogue.assignees
            }
            await reconcilePendingAccessIfNeeded()
        } catch is CancellationError {
            guard revision == listRevision else { return }
            status = .idle
        } catch let error as IssueServiceError {
            if error == .failure(.deviceRevoked) {
                handleDeviceRevoked()
                return
            }
            guard revision == listRevision else { return }
            applyReadError(error)
        } catch {
            guard revision == listRevision else { return }
            applyReadError(.failure(.unknown))
        }
    }

    public func selectTab(_ newTab: IssueListTab) async {
        guard tab != newTab else { return }
        tab = newTab
        await load()
    }

    public func setAssignedToMe(_ assignedToMe: Bool) async {
        guard filters.assignedToMe != assignedToMe else { return }
        filters.assignedToMe = assignedToMe
        await load()
    }

    public func selectProjectScope(_ scope: IssueProjectScope) async {
        guard filters.projectScope != scope else { return }
        filters.projectScope = scope
        await load()
    }

    public func selectStateKind(_ stateKind: IssueStateKind?) async {
        guard filters.stateKind != stateKind else { return }
        filters.stateKind = stateKind
        await load()
    }

    public func setSearchQuery(_ query: String) async {
        guard filters.searchQuery != query else { return }
        filters.searchQuery = query
        listRevision += 1
        searchTask?.cancel()
        let task = Task {
            do { try await Task.sleep(for: .milliseconds(250)) } catch { return }
            guard !Task.isCancelled else { return }
            await load()
        }
        searchTask = task
        await task.value
    }

    public func clearFilters() async {
        guard filters.isActive else { return }
        filters.reset()
        await load()
    }

    /// Loads the first page of a folded terminal group (when `group.more == .unread`).
    public func loadFirstPage(forGroup groupKey: String) async {
        guard status != .loading, displayedTab == tab, displayedFilters == filters,
            let index = groups.firstIndex(where: { $0.key == groupKey }),
            groups[index].more == .unread
        else {
            return
        }
        let group = groups[index]
        let revision = listRevision
        groups[index].more = .loading
        let request = IssuePageRequest(
            groupKey: group.key,
            stateId: group.stateId,
            stateKind: group.kind,
            cursor: group.nextCursor,
            tab: tab,
            filters: filters
        )
        do {
            let page = try await service.loadMoreIssues(request)
            guard revision == listRevision else { return }
            guard let targetIndex = groups.firstIndex(where: { $0.key == groupKey }) else {
                return
            }
            groups[targetIndex].rows = page.items
            groups[targetIndex].more = page.more
            groups[targetIndex].nextCursor = page.nextCursor
        } catch is CancellationError {
            guard revision == listRevision else { return }
            if let targetIndex = groups.firstIndex(where: { $0.key == groupKey }),
                groups[targetIndex].rows.isEmpty
            {
                groups[targetIndex].more = .unread
            }
        } catch {
            if handleAccountFailureIfNeeded(error) { return }
            guard revision == listRevision else { return }
            if let targetIndex = groups.firstIndex(where: { $0.key == groupKey }) {
                groups[targetIndex].more = .failed
            }
        }
    }

    /// Loads the next page for a group when `group.more` is `.available` or `.failed`.
    public func loadNextPage(forGroup groupKey: String) async {
        guard status != .loading, displayedTab == tab, displayedFilters == filters,
            let index = groups.firstIndex(where: { $0.key == groupKey }),
            groups[index].more == .available || groups[index].more == .failed
        else {
            return
        }
        let group = groups[index]
        let revision = listRevision
        groups[index].more = .loading
        let request = IssuePageRequest(
            groupKey: group.key,
            stateId: group.stateId,
            stateKind: group.kind,
            cursor: group.nextCursor,
            tab: tab,
            filters: filters
        )
        do {
            let page = try await service.loadMoreIssues(request)
            guard revision == listRevision else { return }
            guard let targetIndex = groups.firstIndex(where: { $0.key == groupKey }) else {
                return
            }
            let existingIDs = Set(groups[targetIndex].rows.map(\.id))
            let newItems = page.items.filter { !existingIDs.contains($0.id) }
            groups[targetIndex].rows.append(contentsOf: newItems)
            groups[targetIndex].more = page.more
            groups[targetIndex].nextCursor = page.nextCursor
        } catch is CancellationError {
            guard revision == listRevision else { return }
            if let targetIndex = groups.firstIndex(where: { $0.key == groupKey }) {
                groups[targetIndex].more = group.rows.isEmpty ? .unread : .available
            }
        } catch {
            if handleAccountFailureIfNeeded(error) { return }
            guard revision == listRevision else { return }
            if let targetIndex = groups.firstIndex(where: { $0.key == groupKey }) {
                groups[targetIndex].more = .failed
            }
        }
    }

    /// Subscribes to `GET /api/v1/updates` while the caller's task remains active in the foreground.
    public func observeLiveUpdates() async {
        let projectKeys = projects.map(\.key).sorted()
        let stream = service.updates(projectKeys: projectKeys)
        for await event in stream {
            if Task.isCancelled { break }
            await handleLiveEvent(event)
        }
    }

    /// Handles a single foreground event from `GET /api/v1/updates`.
    public func handleLiveEvent(_ event: IssueLiveEvent) async {
        switch event {
        case .accessChanged:
            accessGeneration += 1
            pendingAccessReconciliation = true
            for task in liveReads.values { task.cancel() }
            liveReads.removeAll()
            quickJumpRemoteMatches = nil
            for model in detailViewModelsById.values {
                model.invalidatePendingAccess()
                bindCallbacks(model, generation: accessGeneration)
            }
            liveReloadTask?.cancel()
            let reloadTask = Task { [weak self] in
                guard let self else { return }
                await self.load()
            }
            liveReloadTask = reloadTask
            await reloadTask.value
        case .resyncRequired:
            liveReloadTask?.cancel()
            let reloadTask = Task { [weak self] in
                guard let self else { return }
                await self.load()
                if let active = self.activeDetailViewModelStorage {
                    await active.load()
                }
            }
            liveReloadTask = reloadTask
            await reloadTask.value
        case .issueChanged(let changed):
            let generation = accessGeneration
            let existing = liveReads[changed.issueId]
            let task = existing ?? Task { try await service.readIssue(id: changed.issueId) }
            if existing == nil { liveReads[changed.issueId] = task }
            defer {
                if existing == nil, generation == accessGeneration {
                    liveReads.removeValue(forKey: changed.issueId)
                }
            }
            do {
                var latest = try await task.value
                if latest.fields.version < changed.version {
                    latest = try await service.readIssue(id: changed.issueId)
                }
                guard generation == accessGeneration else { return }
                if let existing = cachedDetailsById[latest.id],
                    existing.fields.version > latest.fields.version { return }
                recordUpdatedDetail(latest, expectedGeneration: generation)
            } catch IssueServiceError.failure(.deviceRevoked) {
                handleDeviceRevoked()
            } catch .notFound(let missingID) as IssueServiceError {
                guard generation == accessGeneration else { return }
                evictIssue(missingID)
            } catch IssueServiceError.failure(.forbidden), IssueServiceError.failure(.notFound) {
                guard generation == accessGeneration else { return }
                evictIssue(changed.issueId)
            } catch {
                // Transient failure during a background live hint leaves existing content intact.
            }
        }
    }

    public func registerCreateViewModel(_ viewModel: IssueCreateViewModel) {
        activeCreateViewModel = viewModel
    }

    @discardableResult
    public func handleCreatedIssue(_ created: IssueDetail, generation: Int) -> Bool {
        guard generation == accessGeneration,
            projects.contains(where: { $0.id == created.fields.projectId })
        else {
            return false
        }
        guard recordUpdatedDetail(created, expectedGeneration: generation) else {
            return false
        }
        selectedIssueID = created.id
        return true
    }

    /// Applies an authoritative issue update from a detail edit, creation or live update stream.
    @discardableResult
    public func recordUpdatedDetail(
        _ detail: IssueDetail,
        expectedGeneration: Int? = nil
    ) -> Bool {
        if let expectedGeneration, expectedGeneration != accessGeneration {
            return false
        }
        cachedDetailsById[detail.id] = detail
        if let active = activeDetailViewModelStorage, active.issueId == detail.id {
            active.applyLiveUpdate(detail)
        }

        let updatedItem = detail.fields
        let matchesScope = itemMatchesCurrentScope(detail)

        for groupIndex in groups.indices {
            if let rowIndex = groups[groupIndex].rows.firstIndex(where: { $0.id == updatedItem.id }) {
                if !matchesScope {
                    removeRow(at: rowIndex, inGroupAt: groupIndex)
                    return true
                }
                if groupMatches(groups[groupIndex], item: updatedItem) {
                    groups[groupIndex].rows[rowIndex] = updatedItem
                } else {
                    removeRow(at: rowIndex, inGroupAt: groupIndex)
                    insertIntoMatchingGroup(updatedItem)
                }
                return true
            }
        }

        if matchesScope {
            insertIntoMatchingGroup(updatedItem)
        }
        return true
    }

    public func openQuickJump() {
        quickJumpTask?.cancel()
        quickJumpQuery = ""
        quickJumpRemoteMatches = nil
        isShowingQuickJump = true
    }

    public func updateQuickJumpQuery(_ query: String) async {
        quickJumpTask?.cancel()
        quickJumpQuery = query
        quickJumpRemoteMatches = nil
        let generation = accessGeneration
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            quickJumpRemoteMatches = nil
            return
        }
        let task = Task {
            do {
                try await Task.sleep(for: .milliseconds(250))
                let response = try await service.listIssues(
                    tab: .all,
                    filters: IssueFilters(searchQuery: trimmed)
                )
                guard !Task.isCancelled, quickJumpQuery == query, generation == accessGeneration else { return }
                quickJumpRemoteMatches = response.groups.flatMap(\.rows)
        } catch {
            if handleAccountFailureIfNeeded(error) { return }
            if !Task.isCancelled, quickJumpQuery == query, generation == accessGeneration {
                quickJumpRemoteMatches = nil
            }
        }
        }
        quickJumpTask = task
        await task.value
    }

    public func selectQuickJumpIssue(_ item: IssueListItem) {
        selectedIssueID = item.id
        isShowingQuickJump = false
    }

    private func localQuickJumpCandidates(for query: String) -> [IssueListItem] {
        var seen = Set<String>()
        var combined: [IssueListItem] = []
        for item in allLoadedItems + cachedDetailsById.values.map(\.fields) {
            if seen.insert(item.id).inserted {
                combined.append(item)
            }
        }
        return combined.filter {
            $0.identifier.localizedCaseInsensitiveContains(query)
                || $0.title.localizedCaseInsensitiveContains(query)
        }
    }

    private func prioritizeExactMatch(in items: [IssueListItem], query: String) -> [IssueListItem] {
        if let exact = items.first(where: {
            $0.identifier.caseInsensitiveCompare(query) == .orderedSame
        }) {
            let others = items.filter { $0.id != exact.id }
            return [exact] + others
        }
        return items
    }

    private func itemMatchesCurrentScope(_ detail: IssueDetail) -> Bool {
        let item = detail.fields
        if (tab == .myIssues || filters.assignedToMe),
            let currentUserId = currentUser?.userId,
            item.assignee?.userId != currentUserId
        {
            return false
        }
        switch tab {
        case .active:
            if item.state.kind == .backlog || item.state.kind.isTerminal {
                return false
            }
        case .backlog:
            if item.state.kind != .backlog {
                return false
            }
        case .myIssues, .all:
            break
        }
        if case .project(let key) = filters.projectScope, item.projectKey != key {
            return false
        }
        if let stateKind = filters.stateKind, item.state.kind != stateKind {
            return false
        }
        let query = filters.searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        if !query.isEmpty {
            let matchesIdentifier = item.identifier.localizedCaseInsensitiveContains(query)
            let matchesTitle = item.title.localizedCaseInsensitiveContains(query)
            let matchesSummary = item.summary?.localizedCaseInsensitiveContains(query) ?? false
            let matchesDescription =
                detail.description?.localizedCaseInsensitiveContains(query) ?? false
            if !matchesIdentifier && !matchesTitle && !matchesSummary && !matchesDescription {
                return false
            }
        }
        return true
    }

    private func groupMatches(_ group: IssueGroup, item: IssueListItem) -> Bool {
        if let stateId = group.stateId {
            return stateId == item.state.id
        }
        return group.kind == item.state.kind
    }

    private func removeRowFromGroups(issueId: String) {
        for groupIndex in groups.indices {
            if let rowIndex = groups[groupIndex].rows.firstIndex(where: { $0.id == issueId }) {
                removeRow(at: rowIndex, inGroupAt: groupIndex)
                return
            }
        }
    }

    private func evictDisallowedProjects(allowedProjectIDs: Set<String>) {
        for groupIndex in groups.indices.reversed() {
            var removedCount = 0
            groups[groupIndex].rows.removeAll { row in
                let shouldRemove = !allowedProjectIDs.contains(row.projectId)
                if shouldRemove { removedCount += 1 }
                return shouldRemove
            }
            if let currentTotal = groups[groupIndex].total {
                groups[groupIndex].total = max(0, currentTotal - removedCount)
            }
            if groups[groupIndex].rows.isEmpty && groups[groupIndex].more == .none {
                groups.remove(at: groupIndex)
            }
        }
        quickJumpRemoteMatches?.removeAll { !allowedProjectIDs.contains($0.projectId) }
        for (id, model) in detailViewModelsById
        where model.detail.map({ !allowedProjectIDs.contains($0.fields.projectId) }) == true {
            model.invalidateAccess()
            detailViewModelsById.removeValue(forKey: id)
            cachedDetailsById.removeValue(forKey: id)
            if selectedIssueID == id { selectedIssueID = nil }
            if activeDetailViewModelStorage?.issueId == id { activeDetailViewModelStorage = nil }
        }
        for (id, detail) in cachedDetailsById where !allowedProjectIDs.contains(detail.fields.projectId) {
            cachedDetailsById.removeValue(forKey: id)
            detailViewModelsById.removeValue(forKey: id)?.invalidateAccess()
            if selectedIssueID == id { selectedIssueID = nil }
            if activeDetailViewModelStorage?.issueId == id { activeDetailViewModelStorage = nil }
        }
    }

    private func evictIssue(_ issueID: String, failure: IssueFailure = .forbidden) {
        cachedDetailsById.removeValue(forKey: issueID)
        detailViewModelsById.removeValue(forKey: issueID)?.invalidateAccess(failure: failure)
        removeRowFromGroups(issueId: issueID)
        quickJumpRemoteMatches?.removeAll { $0.id == issueID }
        if selectedIssueID == issueID { selectedIssueID = nil }
        if activeDetailViewModelStorage?.issueId == issueID { activeDetailViewModelStorage = nil }
    }

    private func handleAccountFailureIfNeeded(_ error: Error) -> Bool {
        guard let serviceError = error as? IssueServiceError else { return false }
        switch serviceError {
        case .failure(.deviceRevoked):
            handleDeviceRevoked()
            return true
        case .failure(.forbidden):
            teardownAccountAccess(failure: .forbidden)
            return true
        default:
            return false
        }
    }

    private func removeRow(at rowIndex: Int, inGroupAt groupIndex: Int) {
        groups[groupIndex].rows.remove(at: rowIndex)
        if let currentTotal = groups[groupIndex].total, currentTotal > 0 {
            groups[groupIndex].total = currentTotal - 1
        }
        if groups[groupIndex].rows.isEmpty && groups[groupIndex].more == .none {
            groups.remove(at: groupIndex)
        }
    }

    private func insertIntoMatchingGroup(_ item: IssueListItem) {
        if let targetIndex = groups.firstIndex(where: { groupMatches($0, item: item) }) {
            if groups[targetIndex].more == .unread {
                if let currentTotal = groups[targetIndex].total {
                    groups[targetIndex].total = currentTotal + 1
                }
            } else {
                groups[targetIndex].rows.insert(item, at: 0)
                if let currentTotal = groups[targetIndex].total {
                    groups[targetIndex].total = currentTotal + 1
                }
            }
        } else {
            let isProjectScoped: Bool
            if case .project = filters.projectScope {
                isProjectScoped = true
            } else {
                isProjectScoped = false
            }
            let newGroup = IssueGroup(
                index: groups.count,
                key: isProjectScoped ? item.state.id : item.state.kind.rawValue,
                stateId: isProjectScoped ? item.state.id : nil,
                name: isProjectScoped ? item.state.name : item.state.kind.label,
                kind: item.state.kind,
                total: 1,
                rows: [item],
                more: .none
            )
            groups.insert(newGroup, at: 0)
        }
    }

    private func applyReadError(_ error: IssueServiceError) {
        let failure: IssueFailure
        switch error {
        case .failure(let inner):
            failure = inner
        case .notFound:
            failure = .notFound
        case .staleVersion, .rejected:
            failure = .unknown
        }

        if hasLoadedContent && !failure.isAccountLevel {
            status = .failed((failure == .network || failure == .offline) ? .offline : failure)
        } else if failure.isAccountLevel {
            teardownAccountAccess(failure: failure)
        } else {
            groups = []
            cachedDetailsById.removeAll()
            activeDetailViewModelStorage = nil
            detailViewModelsById.removeAll()
            hasLoadedContent = false
            status = .failed(failure)
        }
    }

    private func reconcilePendingAccessIfNeeded() async {
        guard pendingAccessReconciliation, status == .idle else { return }
        let generation = accessGeneration
        pendingAccessReconciliation = false
        let allowed = Set(projects.map(\.id))
        for (id, model) in detailViewModelsById
        where model.detail.map({ allowed.contains($0.fields.projectId) }) != true {
            model.invalidateAccess()
            detailViewModelsById.removeValue(forKey: id)
            cachedDetailsById.removeValue(forKey: id)
            if selectedIssueID == id { selectedIssueID = nil }
            if activeDetailViewModelStorage?.issueId == id { activeDetailViewModelStorage = nil }
        }
        for (id, detail) in cachedDetailsById where !allowed.contains(detail.fields.projectId) {
            cachedDetailsById.removeValue(forKey: id)
            detailViewModelsById.removeValue(forKey: id)?.invalidateAccess()
            if selectedIssueID == id { selectedIssueID = nil }
            if activeDetailViewModelStorage?.issueId == id { activeDetailViewModelStorage = nil }
        }
        for model in detailViewModelsById.values {
            bindCallbacks(model, generation: generation)
        }
        for issueID in Set(cachedDetailsById.keys).union(detailViewModelsById.keys) {
            do {
                let latest = try await service.readIssue(id: issueID)
                guard generation == accessGeneration else { return }
                recordUpdatedDetail(latest, expectedGeneration: generation)
                if let model = detailViewModelsById[issueID],
                    model !== activeDetailViewModelStorage {
                    model.applyLiveUpdate(latest)
                }
            } catch IssueServiceError.failure(.deviceRevoked) {
                handleDeviceRevoked()
                return
            } catch let error as IssueServiceError {
                guard generation == accessGeneration else { return }
                switch error {
                case .failure(.forbidden), .failure(.notFound), .notFound:
                    evictIssue(issueID)
                default:
                    pendingAccessReconciliation = true
                }
            } catch {
                guard generation == accessGeneration else { return }
                pendingAccessReconciliation = true
            }
        }
    }

    private func teardownAccountAccess(failure: IssueFailure) {
        accessGeneration += 1
        pendingAccessReconciliation = false
        listRevision += 1
        searchTask?.cancel()
        searchTask = nil
        quickJumpTask?.cancel()
        quickJumpTask = nil
        liveReloadTask?.cancel()
        liveReloadTask = nil
        activeCreateViewModel?.cancel()
        activeCreateViewModel = nil
        for task in liveReads.values { task.cancel() }
        liveReads.removeAll()
        groups = []
        projects = []
        assignees = []
        currentUser = nil
        quickJumpRemoteMatches = nil
        cachedDetailsById.removeAll()
        for model in detailViewModelsById.values { model.invalidateAccess(failure: failure) }
        detailViewModelsById.removeAll()
        activeDetailViewModelStorage = nil
        selectedIssueID = nil
        isShowingCreateSheet = false
        isShowingQuickJump = false
        hasLoadedContent = false
        status = .failed(failure)
    }

    /// Clears the Issues state shown for this account and tells the identity check (REQ-09).
    func handleDeviceRevoked() {
        teardownAccountAccess(failure: .deviceRevoked)
        onDeviceRevokedSignal()
    }

    func handleAccountForbidden() {
        teardownAccountAccess(failure: .forbidden)
    }
}
