import Foundation

#if DEBUG
/// Thread-safe fake implementation of `IssuesService` using `example.com` sample data only.
/// Used in unit tests, SwiftUI previews and debug-only UI smoke tests (`-issues-ui-testing`).
public final class FakeIssuesService: IssuesService, @unchecked Sendable {
    private struct LiveObserver {
        let projectKeys: Set<String>
        let continuation: AsyncStream<IssueLiveEvent>.Continuation
    }

    private let lock = NSLock()
    private var projectsStorage: [IssueProject]
    private var peopleStorage: [IssuePerson]
    private var currentUserStorage: IssuePerson
    private var detailsById: [String: IssueDetail]
    private var issueOrder: [String]
    private var pageSize: Int
    private var nextListFailureStorage: IssueFailure?
    private var nextPageFailureStorage: IssueFailure?
    private var nextReadFailureStorage: IssueFailure?
    private var nextWriteErrorStorage: IssueServiceError?
    private var conflictOnNextWriteStorage: String?
    private var createdCount: Int = 110
    private var commentCounter: Int = 20
    private var observers: [UUID: LiveObserver] = [:]

    public init(
        projects: [IssueProject],
        people: [IssuePerson],
        currentUser: IssuePerson,
        issues: [IssueDetail],
        pageSize: Int = 2
    ) {
        self.projectsStorage = projects
        self.peopleStorage = people
        self.currentUserStorage = currentUser
        self.pageSize = max(1, pageSize)
        var map: [String: IssueDetail] = [:]
        var order: [String] = []
        for issue in issues {
            map[issue.id] = issue
            order.append(issue.id)
        }
        self.detailsById = map
        self.issueOrder = order
    }

    public static func sample(pageSize: Int = 2) -> FakeIssuesService {
        let alex = IssuePerson(
            userId: "user-alex",
            displayName: "alex@example.com",
            kind: "human"
        )
        let sam = IssuePerson(
            userId: "user-sam",
            displayName: "sam@example.com",
            kind: "human"
        )
        let captainAlpha = IssuePerson(
            userId: "agent-alpha",
            displayName: "captain-alpha@example.com",
            kind: "agent",
            actedForDisplayName: "alex@example.com"
        )
        let taylor = IssuePerson(
            userId: "user-taylor",
            displayName: "taylor@example.com",
            kind: "human"
        )

        let subStates: [IssueWorkflowState] = [
            IssueWorkflowState(
                id: "sub-backlog",
                projectId: "project-sub",
                name: "Backlog",
                kind: .backlog,
                position: 0
            ),
            IssueWorkflowState(
                id: "sub-todo",
                projectId: "project-sub",
                name: "Todo",
                kind: .unstarted,
                position: 1,
                isDefault: true
            ),
            IssueWorkflowState(
                id: "sub-started",
                projectId: "project-sub",
                name: "In Progress",
                kind: .started,
                position: 2
            ),
            IssueWorkflowState(
                id: "sub-done",
                projectId: "project-sub",
                name: "Done",
                kind: .completed,
                position: 3
            ),
        ]

        let fltStates: [IssueWorkflowState] = [
            IssueWorkflowState(
                id: "flt-backlog",
                projectId: "project-flt",
                name: "Backlog",
                kind: .backlog,
                position: 0
            ),
            IssueWorkflowState(
                id: "flt-todo",
                projectId: "project-flt",
                name: "Todo",
                kind: .unstarted,
                position: 1,
                isDefault: true
            ),
            IssueWorkflowState(
                id: "flt-started",
                projectId: "project-flt",
                name: "In Progress",
                kind: .started,
                position: 2
            ),
            IssueWorkflowState(
                id: "flt-done",
                projectId: "project-flt",
                name: "Done",
                kind: .completed,
                position: 3
            ),
        ]

        let subProject = IssueProject(
            id: "project-sub",
            key: "DEMO",
            name: "Subspace Mobile",
            defaultStateId: "sub-todo",
            states: subStates
        )
        let fltProject = IssueProject(
            id: "project-flt",
            key: "SAMPLE",
            name: "Fleet Runtime",
            defaultStateId: "flt-todo",
            states: fltStates
        )

        let parentRef = IssueReference(
            id: "issue-sub-75",
            identifier: "DEMO-10",
            title: "Subspace on iPhone and iPad",
            state: IssueStateSummary(id: "sub-started", name: "In Progress", kind: .started)
        )

        let issue101 = IssueDetail(
            fields: IssueListItem(
                id: "issue-sub-101",
                identifier: "DEMO-12",
                projectId: "project-sub",
                projectKey: "DEMO",
                title: "Verify embedded network route recovery",
                summary: "Ensure automatic network mode falls back when direct DNS fails.",
                state: IssueStateSummary(id: "sub-started", name: "In Progress", kind: .started),
                assignee: alex,
                owner: alex,
                priority: .high,
                labels: [
                    IssueLabel(id: "label-network", name: "network"),
                    IssueLabel(id: "label-ios", name: "ios"),
                ],
                parentId: parentRef.id,
                version: 3,
                commentCount: 2
            ),
            description: """
            # Embedded network routing

            When **Automatic** is selected, try the API over ordinary networking with a `3-second` timeout.

            - Fall back to the embedded node only on DNS, connect or timeout errors.
            - Never switch routes on `401` or `403`.

            ```swift
            let timeout: Duration = .seconds(3)
            ```
            """,
            parent: parentRef,
            comments: [
                IssueComment(
                    id: "comment-1",
                    issueId: "issue-sub-101",
                    body: "Verified against the `api.example.com` staging profile.",
                    author: sam,
                    createdAt: "2026-12-09T09:15:00Z"
                ),
                IssueComment(
                    id: "comment-2",
                    issueId: "issue-sub-101",
                    body: "Added simulator coverage for the 3-second timeout window.",
                    author: captainAlpha,
                    createdAt: "2026-12-09T09:42:00Z"
                ),
            ]
        )

        let issue102 = IssueDetail(
            fields: IssueListItem(
                id: "issue-sub-102",
                identifier: "DEMO-13",
                projectId: "project-sub",
                projectKey: "DEMO",
                title: "Preserve unsent issue drafts on version conflict",
                summary: "Reload the server version while keeping the member's draft text.",
                state: IssueStateSummary(id: "sub-started", name: "In Progress", kind: .started),
                assignee: sam,
                owner: alex,
                priority: .urgent,
                labels: [
                    IssueLabel(id: "label-issues", name: "issues"),
                ],
                parentId: parentRef.id,
                version: 2,
                commentCount: 1
            ),
            description: """
            ## Stale version recovery

            When `PATCH /api/v1/issues/{id}` returns a version conflict:
            1. Reload the latest issue fields and comments.
            2. Keep the user's unsent title, description or comment draft intact.
            """,
            parent: parentRef,
            comments: [
                IssueComment(
                    id: "comment-3",
                    issueId: "issue-sub-102",
                    body: "Matching Desktop's conflict recovery behaviour in `subspace-issues-core`.",
                    author: alex,
                    createdAt: "2026-12-09T08:30:00Z"
                ),
            ]
        )

        let issue104 = IssueDetail(
            fields: IssueListItem(
                id: "issue-sub-104",
                identifier: "DEMO-15",
                projectId: "project-sub",
                projectKey: "DEMO",
                title: "Support Dynamic Type in issue markdown blocks",
                summary: "Scale headings, code blocks and property badges cleanly.",
                state: IssueStateSummary(id: "sub-started", name: "In Progress", kind: .started),
                assignee: alex,
                owner: alex,
                priority: .medium,
                labels: [
                    IssueLabel(id: "label-a11y", name: "accessibility"),
                ],
                parentId: parentRef.id,
                version: 1,
                commentCount: 0
            ),
            description: "Ensure all Markdown blocks and badges adapt to accessibility text sizes.",
            parent: parentRef,
            comments: []
        )

        let issue103 = IssueDetail(
            fields: IssueListItem(
                id: "issue-sub-103",
                identifier: "DEMO-14",
                projectId: "project-sub",
                projectKey: "DEMO",
                title: "Add iPad keyboard shortcuts for split view",
                summary: "Support Command-1, Command-2, Command-K, Command-N and Command-Return.",
                state: IssueStateSummary(id: "sub-todo", name: "Todo", kind: .unstarted),
                assignee: alex,
                owner: alex,
                priority: .medium,
                labels: [
                    IssueLabel(id: "label-ipad", name: "ipad"),
                ],
                parentId: parentRef.id,
                version: 1,
                commentCount: 0
            ),
            description: "Wire REQ-10 keyboard shortcuts for external keyboards on iPad.",
            parent: parentRef,
            comments: []
        )

        let issue204 = IssueDetail(
            fields: IssueListItem(
                id: "issue-flt-204",
                identifier: "SAMPLE-20",
                projectId: "project-flt",
                projectKey: "SAMPLE",
                title: "Reconcile IRC chathistory cursor after reconnect",
                summary: "Deduplicate messages fetched from draft/chathistory.",
                state: IssueStateSummary(id: "flt-backlog", name: "Backlog", kind: .backlog),
                assignee: captainAlpha,
                owner: taylor,
                priority: .medium,
                labels: [
                    IssueLabel(id: "label-irc", name: "irc"),
                ],
                version: 1,
                commentCount: 0
            ),
            description: "Fetch missed messages from `irc.example.com` in order without duplicates.",
            comments: []
        )

        let issue98 = IssueDetail(
            fields: IssueListItem(
                id: "issue-sub-98",
                identifier: "DEMO-11",
                projectId: "project-sub",
                projectKey: "DEMO",
                title: "Parse pairing link fragment fields",
                summary: "Validate v=1, HTTPS origins and 5-minute clock drift window.",
                state: IssueStateSummary(id: "sub-done", name: "Done", kind: .completed),
                assignee: alex,
                owner: alex,
                priority: .low,
                labels: [
                    IssueLabel(id: "label-pairing", name: "pairing"),
                ],
                version: 4,
                commentCount: 0
            ),
            description: "Shared Rust parser validates pairing link fields before network contact.",
            comments: []
        )

        return FakeIssuesService(
            projects: [subProject, fltProject],
            people: [alex, sam, captainAlpha, taylor],
            currentUser: alex,
            issues: [issue101, issue102, issue104, issue103, issue204, issue98],
            pageSize: pageSize
        )
    }

    public var activeLiveObserverCount: Int {
        lock.withLock { observers.count }
    }

    public func setNextListFailure(_ failure: IssueFailure?) {
        lock.withLock {
            nextListFailureStorage = failure
        }
    }

    public func setNextPageFailure(_ failure: IssueFailure?) {
        lock.withLock {
            nextPageFailureStorage = failure
        }
    }

    public func setNextReadFailure(_ failure: IssueFailure?) {
        lock.withLock {
            nextReadFailureStorage = failure
        }
    }

    public func setNextWriteError(_ error: IssueServiceError?) {
        lock.withLock {
            nextWriteErrorStorage = error
        }
    }

    /// Makes the next update meet another client's edit of the title, made just before it lands:
    /// the update fails with a stale version that carries the newer issue.
    public func simulateConflictOnNextWrite(title: String) {
        lock.withLock {
            conflictOnNextWriteStorage = title
        }
    }

    /// Simulates a concurrent edit on another client and broadcasts an `issueChanged` live event.
    @discardableResult
    public func simulateServerEdit(
        issueId: String,
        title: String? = nil,
        description: String? = nil,
        state: IssueStateSummary? = nil,
        assignee: IssuePerson?? = nil
    ) -> IssueDetail? {
        let updated: IssueDetail? = lock.withLock {
            guard var detail = detailsById[issueId] else { return nil }
            if let title {
                detail.fields.title = title
            }
            if let description {
                detail.description = description
            }
            if let state {
                detail.fields.state = state
            }
            if let assignee {
                detail.fields.assignee = assignee
            }
            detail.fields.version += 1
            detailsById[issueId] = detail
            return detail
        }
        if let updated {
            broadcastIssueChanged(updated, action: "updated")
        }
        return updated
    }

    /// Simulates a comment posted from another client and broadcasts an `issueChanged` live event.
    @discardableResult
    public func simulateServerComment(
        issueId: String,
        body: String,
        author: IssuePerson? = nil
    ) -> IssueDetail? {
        let updated: IssueDetail? = lock.withLock {
            guard var detail = detailsById[issueId] else { return nil }
            commentCounter += 1
            let comment = IssueComment(
                id: "comment-\(commentCounter)",
                issueId: issueId,
                body: body,
                version: 1,
                author: author ?? currentUserStorage,
                createdAt: "2026-12-09T11:30:00Z"
            )
            detail.comments.append(comment)
            detail.fields.commentCount = detail.comments.count
            detail.fields.version += 1
            detailsById[issueId] = detail
            return detail
        }
        if let updated {
            broadcastIssueChanged(updated, action: "commented")
        }
        return updated
    }

    public func emitAccessChanged() {
        let continuations = lock.withLock {
            Array(observers.values.map(\.continuation))
        }
        for continuation in continuations {
            yield(.accessChanged, to: continuation)
        }
    }

    public func updates(projectKeys: [String]) -> AsyncStream<IssueLiveEvent> {
        let id = UUID()
        let filterSet = Set(projectKeys)
        let (stream, continuation) = AsyncStream<IssueLiveEvent>.makeStream(
            bufferingPolicy: .bufferingNewest(256)
        )
        lock.withLock {
            observers[id] = LiveObserver(projectKeys: filterSet, continuation: continuation)
        }
        continuation.onTermination = { [weak self] _ in
            guard let self else { return }
            self.lock.withLock {
                _ = self.observers.removeValue(forKey: id)
            }
        }
        return stream
    }

    public func catalogue() async throws -> IssueCatalogue {
        lock.withLock {
            IssueCatalogue(projects: projectsStorage, assignees: peopleStorage, currentUser: currentUserStorage)
        }
    }

    public func listIssues(
        tab: IssueListTab,
        filters: IssueFilters
    ) async throws -> IssueListResponse {
        let failure = lock.withLock { () -> IssueFailure? in
            let current = nextListFailureStorage
            nextListFailureStorage = nil
            return current
        }
        if let failure {
            throw IssueServiceError.failure(failure)
        }

        return lock.withLock {
            let matching = filteredItemsLocked(tab: tab, filters: filters)
            let groups = buildGroupsLocked(from: matching, filters: filters)
            let myCount = issueOrder.compactMap { detailsById[$0]?.fields }
                .filter { $0.assignee?.userId == currentUserStorage.userId && !$0.state.kind.isTerminal }
                .count
            return IssueListResponse(
                groups: groups,
                myIssuesCount: myCount,
                hiddenSubissuesCount: nil
            )
        }
    }

    public func loadMoreIssues(_ request: IssuePageRequest) async throws -> IssuePageResponse {
        let failure = lock.withLock { () -> IssueFailure? in
            let current = nextPageFailureStorage
            nextPageFailureStorage = nil
            return current
        }
        if let failure {
            throw IssueServiceError.failure(failure)
        }

        return lock.withLock {
            let matching = filteredItemsLocked(tab: request.tab, filters: request.filters)
                .filter { item in
                    if let stateId = request.stateId {
                        return item.state.id == stateId
                    }
                    return item.state.kind == request.stateKind
                }
            let startOffset = request.cursor.flatMap(Int.init) ?? 0
            let safeStart = min(max(0, startOffset), matching.count)
            let endOffset = min(safeStart + pageSize, matching.count)
            let slice = Array(matching[safeStart..<endOffset])
            let hasMore = endOffset < matching.count
            return IssuePageResponse(
                groupKey: request.groupKey,
                items: slice,
                more: hasMore ? .available : .none,
                nextCursor: hasMore ? String(endOffset) : nil
            )
        }
    }

    public func readIssue(id: String) async throws -> IssueDetail {
        let failure = lock.withLock { () -> IssueFailure? in
            let current = nextReadFailureStorage
            nextReadFailureStorage = nil
            return current
        }
        if let failure {
            throw IssueServiceError.failure(failure)
        }

        let detail = lock.withLock { detailsById[id] }
        guard let detail else {
            throw IssueServiceError.notFound(id)
        }
        return detail
    }

    public func createIssue(_ request: IssueCreateRequest) async throws -> IssueDetail {
        if let error = takeNextWriteErrorLocked() {
            throw error
        }

        let detail: IssueDetail = try lock.withLock {
            guard let project = projectsStorage.first(where: { $0.id == request.projectId }) else {
                throw IssueServiceError.notFound(request.projectId)
            }
            guard project.isEditable else {
                throw IssueServiceError.failure(.forbidden)
            }
            createdCount += 1
            let number = createdCount
            let identifier = "\(project.key)-\(number)"
            let id = "issue-\(project.key.lowercased())-\(number)"
            let workflowState = project.states.first(where: { $0.id == request.stateId })
                ?? project.states.first(where: { $0.id == project.defaultStateId })
                ?? IssueWorkflowState(
                    id: project.defaultStateId,
                    projectId: project.id,
                    name: "Todo",
                    kind: .unstarted,
                    position: 1,
                    isDefault: true
                )
            let stateSummary = IssueStateSummary(
                id: workflowState.id,
                name: workflowState.name,
                kind: workflowState.kind
            )
            let assignee = request.assigneeId.flatMap { id in
                peopleStorage.first(where: { $0.userId == id })
            }
            let item = IssueListItem(
                id: id,
                identifier: identifier,
                projectId: project.id,
                projectKey: project.key,
                title: request.title,
                summary: request.description,
                state: stateSummary,
                assignee: assignee,
                owner: currentUserStorage,
                priority: .none,
                labels: [],
                version: 1,
                commentCount: 0
            )
            let created = IssueDetail(
                fields: item,
                description: request.description,
                parent: nil,
                comments: []
            )
            detailsById[id] = created
            issueOrder.insert(id, at: 0)
            return created
        }
        broadcastIssueChanged(detail, action: "created")
        return detail
    }

    public func updateIssue(_ request: IssueUpdateRequest) async throws -> IssueDetail {
        if let error = takeNextWriteErrorLocked() {
            throw error
        }
        if let title = lock.withLock({ () -> String? in
            defer { conflictOnNextWriteStorage = nil }
            return conflictOnNextWriteStorage
        }) {
            throw IssueServiceError.staleVersion(latest: simulateServerEdit(issueId: request.issueId, title: title))
        }

        let updated: IssueDetail = try lock.withLock {
            guard var detail = detailsById[request.issueId] else {
                throw IssueServiceError.notFound(request.issueId)
            }
            if let project = projectsStorage.first(where: { $0.id == detail.fields.projectId }),
                !project.isEditable
            {
                throw IssueServiceError.failure(.forbidden)
            }
            guard detail.fields.version == request.expectedVersion else {
                throw IssueServiceError.staleVersion(latest: detail)
            }
            if let title = request.title {
                detail.fields.title = title
            }
            switch request.descriptionChange {
            case .unchanged:
                break
            case .set(let description):
                detail.description = description
            case .clear:
                detail.description = nil
            }
            if let stateId = request.stateId {
                let allStates = projectsStorage.flatMap(\.states)
                if let matched = allStates.first(where: { $0.id == stateId }) {
                    detail.fields.state = IssueStateSummary(
                        id: matched.id,
                        name: matched.name,
                        kind: matched.kind
                    )
                }
            }
            switch request.assigneeChange {
            case .unchanged:
                break
            case .assign(let userId):
                detail.fields.assignee = peopleStorage.first(where: { $0.userId == userId })
            case .unassign:
                detail.fields.assignee = nil
            }
            detail.fields.version += 1
            detailsById[request.issueId] = detail
            return detail
        }
        broadcastIssueChanged(updated, action: "updated")
        return updated
    }

    public func addComment(_ request: IssueCommentCreateRequest) async throws -> IssueDetail {
        if let error = takeNextWriteErrorLocked() {
            throw error
        }

        let updated: IssueDetail = try lock.withLock {
            guard var detail = detailsById[request.issueId] else {
                throw IssueServiceError.notFound(request.issueId)
            }
            commentCounter += 1
            let comment = IssueComment(
                id: "comment-\(commentCounter)",
                issueId: request.issueId,
                parentCommentId: request.parentCommentId,
                body: request.body,
                version: 1,
                author: currentUserStorage,
                createdAt: "2026-12-09T11:00:00Z"
            )
            detail.comments.append(comment)
            detail.fields.commentCount = detail.comments.count
            detail.fields.version += 1
            detailsById[request.issueId] = detail
            return detail
        }
        broadcastIssueChanged(updated, action: "commented")
        return updated
    }

    private func broadcastIssueChanged(_ detail: IssueDetail, action: String) {
        let event = IssueLiveEvent.issueChanged(
            IssueChangedEvent(
                projectKey: detail.fields.projectKey,
                issueId: detail.id,
                identifier: detail.fields.identifier,
                version: detail.fields.version,
                action: action
            )
        )
        let matchingContinuations: [AsyncStream<IssueLiveEvent>.Continuation] = lock.withLock {
            observers.values.compactMap { observer in
                if observer.projectKeys.isEmpty || observer.projectKeys.contains(detail.fields.projectKey) {
                    return observer.continuation
                }
                return nil
            }
        }
        for continuation in matchingContinuations {
            yield(event, to: continuation)
        }
    }

    private func yield(
        _ event: IssueLiveEvent,
        to continuation: AsyncStream<IssueLiveEvent>.Continuation
    ) {
        if case .dropped = continuation.yield(event) {
            continuation.yield(.resyncRequired)
        }
    }

    private func takeNextWriteErrorLocked() -> IssueServiceError? {
        lock.withLock {
            let error = nextWriteErrorStorage
            nextWriteErrorStorage = nil
            return error
        }
    }

    private func filteredItemsLocked(tab: IssueListTab, filters: IssueFilters) -> [IssueListItem] {
        let query = filters.searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        return issueOrder.compactMap { detailsById[$0] }.filter { detail in
            let item = detail.fields
            if tab == .myIssues || filters.assignedToMe {
                if item.assignee?.userId != currentUserStorage.userId {
                    return false
                }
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
            if !query.isEmpty {
                let matchesIdentifier = item.identifier.localizedCaseInsensitiveContains(query)
                let matchesTitle = item.title.localizedCaseInsensitiveContains(query)
                let matchesSummary = item.summary?.localizedCaseInsensitiveContains(query) ?? false
                let matchesDescription = detail.description?.localizedCaseInsensitiveContains(query) ?? false
                if !matchesIdentifier && !matchesTitle && !matchesSummary && !matchesDescription {
                    return false
                }
            }
            return true
        }.map(\.fields)
    }

    private func buildGroupsLocked(from items: [IssueListItem], filters: IssueFilters) -> [IssueGroup] {
        let query = filters.searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        var groups: [IssueGroup] = []

        if case .project(let projectKey) = filters.projectScope,
            let project = projectsStorage.first(where: { $0.key == projectKey }),
            !project.states.isEmpty
        {
            let orderedStates = project.states.sorted { lhs, rhs in
                if lhs.kind.isTerminal != rhs.kind.isTerminal {
                    return !lhs.kind.isTerminal
                }
                return lhs.position < rhs.position
            }
            for state in orderedStates {
                let matching = items.filter { $0.state.id == state.id }
                guard !matching.isEmpty else { continue }
                groups.append(
                    makeGroup(
                        index: groups.count,
                        key: state.id,
                        stateId: state.id,
                        name: state.name,
                        kind: state.kind,
                        matching: matching,
                        filters: filters,
                        query: query
                    )
                )
            }
        } else {
            let orderedKinds: [IssueStateKind] = [
                .triage, .started, .unstarted, .backlog, .completed, .canceled, .duplicate, .other,
            ]
            for kind in orderedKinds {
                let matching = items.filter { $0.state.kind == kind }
                guard !matching.isEmpty else { continue }
                groups.append(
                    makeGroup(
                        index: groups.count,
                        key: kind.rawValue,
                        stateId: nil,
                        name: kind.label,
                        kind: kind,
                        matching: matching,
                        filters: filters,
                        query: query
                    )
                )
            }
        }

        IssueSearchGrouping.prepareSearchGroups(&groups, query: query)
        return groups
    }

    // Ported until the core exposes it (B4)
    private func makeGroup(
        index: Int,
        key: String,
        stateId: String?,
        name: String,
        kind: IssueStateKind,
        matching: [IssueListItem],
        filters: IssueFilters,
        query: String
    ) -> IssueGroup {
        if kind.isTerminal && filters.stateKind == nil && query.isEmpty {
            return IssueGroup(
                index: index,
                key: key,
                stateId: stateId,
                name: name,
                kind: kind,
                total: matching.count,
                rows: [],
                more: .unread,
                nextCursor: "0"
            )
        }
        let firstPage = Array(matching.prefix(pageSize))
        let hasMore = matching.count > firstPage.count
        return IssueGroup(
            index: index,
            key: key,
            stateId: stateId,
            name: name,
            kind: kind,
            total: matching.count,
            rows: firstPage,
            more: hasMore ? .available : .none,
            nextCursor: hasMore ? String(firstPage.count) : nil
        )
    }
}
#endif
