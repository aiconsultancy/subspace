import Foundation

/// The list tabs in Subspace API order, matching `subspace_issues_core::model::Tab`.
public enum IssueListTab: String, CaseIterable, Identifiable, Sendable {
    case myIssues = "my-issues"
    case active = "active"
    case backlog = "backlog"
    case all = "all"

    public var id: String { rawValue }

    public var label: String {
        switch self {
        case .myIssues: "My issues"
        case .active: "Active"
        case .backlog: "Backlog"
        case .all: "All issues"
        }
    }

    public var emptyMessage: String {
        switch self {
        case .myIssues: "No issues assigned to you"
        case .active: "No active issues"
        case .backlog: "No issues in the backlog"
        case .all: "No issues"
        }
    }
}

/// The project scope the list reads, either one project's key or all projects.
public enum IssueProjectScope: Equatable, Hashable, Sendable {
    case allProjects
    case project(String)

    public static let allProjectsKey = "*"

    public var key: String {
        switch self {
        case .allProjects: Self.allProjectsKey
        case .project(let key): key
        }
    }

    public static func fromKey(_ key: String) -> IssueProjectScope {
        if key == allProjectsKey {
            return .allProjects
        }
        return .project(key)
    }

    /// Prefer the only active project, or fall back to all projects.
    public static func defaultProject(for projects: [IssueProject]) -> IssueProjectScope {
        let active = projects.filter { $0.archivedAt == nil }
        if active.count == 1, let only = active.first {
            return .project(only.key)
        }
        return .allProjects
    }

    /// Preserve a saved active project, including while projects are loading.
    public static func chosenProject(
        saved: IssueProjectScope?,
        projects: [IssueProject]
    ) -> IssueProjectScope {
        switch saved {
        case .allProjects:
            return .allProjects
        case .project(let key)
            where projects.isEmpty
                || projects.contains(where: { $0.key == key && $0.archivedAt == nil }):
            return .project(key)
        default:
            return defaultProject(for: projects)
        }
    }
}

/// Workflow state types as grouped and displayed by `subspace-issues-core`.
public enum IssueStateKind: String, CaseIterable, Identifiable, Sendable {
    case triage
    case backlog
    case unstarted
    case started
    case completed
    case canceled
    case duplicate
    case other

    public var id: String { rawValue }

    public static func parse(_ kind: String) -> IssueStateKind {
        switch kind.lowercased() {
        case "triage": .triage
        case "backlog": .backlog
        case "unstarted": .unstarted
        case "started": .started
        case "completed": .completed
        case "canceled", "cancelled": .canceled
        case "duplicate": .duplicate
        default: .other
        }
    }

    /// Done, Cancelled and Duplicate groups start folded and load rows on demand.
    public var isTerminal: Bool {
        switch self {
        case .completed, .canceled, .duplicate: true
        case .triage, .backlog, .unstarted, .started, .other: false
        }
    }

    public var label: String {
        switch self {
        case .triage: "Triage"
        case .backlog: "Backlog"
        case .unstarted: "Todo"
        case .started: "In Progress"
        case .completed: "Done"
        case .canceled: "Cancelled"
        case .duplicate: "Duplicate"
        case .other: "Other"
        }
    }

    public var symbol: String {
        switch self {
        case .triage: "tray"
        case .backlog: "circle.dotted"
        case .unstarted: "circle"
        case .started: "timelapse"
        case .completed: "checkmark.circle.fill"
        case .canceled: "xmark.circle"
        case .duplicate: "doc.on.doc"
        case .other: "questionmark.circle"
        }
    }
}

/// Subspace API issue priorities: 0 is none, 1 is urgent through 4 for low.
public enum IssuePriority: Int, CaseIterable, Identifiable, Sendable {
    case none = 0
    case urgent = 1
    case high = 2
    case medium = 3
    case low = 4

    public var id: Int { rawValue }

    public static func fromValue(_ value: Int) -> IssuePriority {
        IssuePriority(rawValue: value) ?? .none
    }

    public var label: String {
        switch self {
        case .none: "No priority"
        case .urgent: "Urgent"
        case .high: "High"
        case .medium: "Medium"
        case .low: "Low"
        }
    }

    public var symbol: String {
        switch self {
        case .none: "minus"
        case .urgent: "exclamationmark.triangle.fill"
        case .high: "chevron.up.2"
        case .medium: "equal"
        case .low: "chevron.down"
        }
    }
}

/// Paging state for rows past the loaded slice in a state group.
public enum IssueMore: Equatable, Sendable {
    case none
    case available
    case unread
    case loading
    case failed
}

/// Why a list or issue read failed, matching `subspace_issues_core::list_parts::Failure`.
/// Carries no response bodies, URLs or credentials.
public enum IssueFailure: Equatable, Sendable {
    case edge
    case forbidden
    case organisation
    case unexpected(status: Int?)
    case network
    case offline
    case unknown
    case deviceRevoked
    case missingRoot
    case rootMismatch
    case notFound

    /// Only losing connectivity keeps rows read earlier in the session under the Offline banner.
    public var keepsContent: Bool {
        self == .offline
    }

    /// Account-level failures hide list controls that cannot help.
    public var isAccountLevel: Bool {
        switch self {
        case .edge, .forbidden, .organisation, .deviceRevoked: true
        case .unexpected, .network, .offline, .unknown, .missingRoot, .rootMismatch, .notFound: false
        }
    }

    public var screenTitle: String {
        switch self {
        case .edge: "Sign-in required"
        case .forbidden: "Access denied"
        case .organisation: "Choose an organisation"
        case .unexpected: "Couldn't load issues"
        case .network, .offline: "Offline"
        case .unknown: "Couldn't load issues"
        case .deviceRevoked: "Device revoked"
        case .missingRoot, .rootMismatch: "Certificate problem"
        case .notFound: "Issue not found"
        }
    }

    public var screenMessage: String {
        switch self {
        case .edge:
            "Check your device pairing in Settings, then try again."
        case .forbidden:
            "Subspace API refused access. Try again after access is restored."
        case .organisation:
            "Choose the organisation to work in, then try again."
        case .unexpected:
            "Subspace API couldn't be read. Try again."
        case .network, .offline:
            "Couldn't reach Subspace API. Check your network mode and try again."
        case .unknown:
            "Something went wrong. Try again."
        case .deviceRevoked:
            "This device has been revoked. Pair it again."
        case .missingRoot:
            "Ask your administrator to configure the server to send its root certificate. A new link will not help."
        case .rootMismatch:
            "The server's certificate is not valid. Ask your administrator to check the server chain or pin."
        case .notFound:
            "This issue no longer exists or is not available."
        }
    }

    public func offlineBannerMessage(updatedText: String) -> String {
        "Couldn't reach Subspace API. Try again. Showing issues as last read, \(updatedText)."
    }
}

/// Current read status of an issue list or detail screen.
public enum IssueListStatus: Equatable, Sendable {
    case idle
    case loading
    case failed(IssueFailure)
}

/// Toolbar and search filter choices matching `subspace_issues_core::filters::Filters`.
public struct IssueFilters: Equatable, Sendable {
    public var assignedToMe: Bool
    public var projectScope: IssueProjectScope
    public var stateKind: IssueStateKind?
    public var priority: IssuePriority?
    public var searchQuery: String
    public var includeArchived: Bool

    public init(
        assignedToMe: Bool = false,
        projectScope: IssueProjectScope = .allProjects,
        stateKind: IssueStateKind? = nil,
        priority: IssuePriority? = nil,
        searchQuery: String = "",
        includeArchived: Bool = false
    ) {
        self.assignedToMe = assignedToMe
        self.projectScope = projectScope
        self.stateKind = stateKind
        self.priority = priority
        self.searchQuery = searchQuery
        self.includeArchived = includeArchived
    }

    public var isActive: Bool {
        assignedToMe
            || projectScope != .allProjects
            || stateKind != nil
            || priority != nil
            || !searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            || includeArchived
    }

    public mutating func clearStatus() {
        stateKind = nil
    }

    public mutating func reset() {
        assignedToMe = false
        projectScope = .allProjects
        stateKind = nil
        priority = nil
        searchQuery = ""
        includeArchived = false
    }
}

/// A member or agent credited on an issue or comment, matching `subspace_api_client::model::Person`.
public struct IssuePerson: Equatable, Identifiable, Hashable, Sendable {
    public let userId: String
    public let displayName: String
    public let isFormerMember: Bool
    public let kind: String
    public let actedForDisplayName: String?

    public var id: String { userId }

    public init(
        userId: String,
        displayName: String,
        isFormerMember: Bool = false,
        kind: String = "human",
        actedForDisplayName: String? = nil
    ) {
        self.userId = userId
        self.displayName = displayName
        self.isFormerMember = isFormerMember
        self.kind = kind
        self.actedForDisplayName = actedForDisplayName
    }

    public var attribution: String {
        if let actedForDisplayName {
            return "\(displayName) (agent, for \(actedForDisplayName))"
        }
        return displayName
    }

    public var factLabel: String {
        let base = isFormerMember ? "\(displayName) (former member)" : displayName
        if let actedForDisplayName {
            return "\(base) (agent, for \(actedForDisplayName))"
        }
        return base
    }
}

public struct IssueLabel: Equatable, Identifiable, Hashable, Sendable {
    public let id: String
    public let name: String
    public let color: String

    public init(id: String, name: String, color: String) {
        self.id = id
        self.name = name
        self.color = color
    }
}

public struct IssueStateSummary: Equatable, Hashable, Sendable {
    public let id: String
    public let name: String
    public let kind: IssueStateKind

    public init(id: String, name: String, kind: IssueStateKind) {
        self.id = id
        self.name = name
        self.kind = kind
    }
}

public struct IssueWorkflowState: Equatable, Identifiable, Hashable, Sendable {
    public let id: String
    public let projectId: String
    public let name: String
    public let kind: IssueStateKind
    public let position: Int
    public let isDefault: Bool

    public init(
        id: String,
        projectId: String,
        name: String,
        kind: IssueStateKind,
        position: Int,
        isDefault: Bool = false
    ) {
        self.id = id
        self.projectId = projectId
        self.name = name
        self.kind = kind
        self.position = position
        self.isDefault = isDefault
    }
}

public struct IssueProject: Equatable, Identifiable, Hashable, Sendable {
    public let id: String
    public let key: String
    public let name: String
    public let defaultStateId: String
    public let archivedAt: String?
    public let canEditWork: Bool
    public let states: [IssueWorkflowState]

    public init(
        id: String,
        key: String,
        name: String,
        defaultStateId: String,
        archivedAt: String? = nil,
        canEditWork: Bool = true,
        states: [IssueWorkflowState] = []
    ) {
        self.id = id
        self.key = key
        self.name = name
        self.defaultStateId = defaultStateId
        self.archivedAt = archivedAt
        self.canEditWork = canEditWork
        self.states = states
    }

    public var isEditable: Bool {
        archivedAt == nil && canEditWork
    }
}

public struct IssueReference: Equatable, Identifiable, Hashable, Sendable {
    public let id: String
    public let identifier: String
    public let title: String
    public let state: IssueStateSummary

    public init(id: String, identifier: String, title: String, state: IssueStateSummary) {
        self.id = id
        self.identifier = identifier
        self.title = title
        self.state = state
    }
}

public struct IssueListItem: Equatable, Identifiable, Hashable, Sendable {
    public let id: String
    public let identifier: String
    public let projectId: String
    public let projectKey: String
    public let kind: String
    public var title: String
    public var summary: String?
    public var state: IssueStateSummary
    public var assignee: IssuePerson?
    public var owner: IssuePerson?
    public var priority: IssuePriority
    public var labels: [IssueLabel]
    public var parentId: String?
    public var updatedAt: String
    public var version: Int64
    public var commentCount: Int

    public init(
        id: String,
        identifier: String,
        projectId: String,
        projectKey: String,
        kind: String = "issue",
        title: String,
        summary: String? = nil,
        state: IssueStateSummary,
        assignee: IssuePerson? = nil,
        owner: IssuePerson? = nil,
        priority: IssuePriority = .none,
        labels: [IssueLabel] = [],
        parentId: String? = nil,
        updatedAt: String = "2026-12-09T10:00:00Z",
        version: Int64 = 1,
        commentCount: Int = 0
    ) {
        self.id = id
        self.identifier = identifier
        self.projectId = projectId
        self.projectKey = projectKey
        self.kind = kind
        self.title = title
        self.summary = summary
        self.state = state
        self.assignee = assignee
        self.owner = owner
        self.priority = priority
        self.labels = labels
        self.parentId = parentId
        self.updatedAt = updatedAt
        self.version = version
        self.commentCount = commentCount
    }
}

/// One grouped state section in the list, matching `subspace_issues_core::list_parts::IssueGroup`
/// and preserving `stateId` for project-scoped `ListQuery::continuation_parameters` paging.
public struct IssueGroup: Equatable, Identifiable, Sendable {
    public var index: Int
    public var key: String
    public var stateId: String?
    public var name: String
    public var kind: IssueStateKind
    public var total: Int?
    public var rows: [IssueListItem]
    public var more: IssueMore
    public var nextCursor: String?

    public var id: String { key }

    public init(
        index: Int,
        key: String,
        stateId: String? = nil,
        name: String,
        kind: IssueStateKind,
        total: Int? = nil,
        rows: [IssueListItem] = [],
        more: IssueMore = .none,
        nextCursor: String? = nil
    ) {
        self.index = index
        self.key = key
        self.stateId = stateId
        self.name = name
        self.kind = kind
        self.total = total
        self.rows = rows
        self.more = more
        self.nextCursor = nextCursor
    }
}

public struct IssueComment: Equatable, Identifiable, Hashable, Sendable {
    public let id: String
    public let issueId: String
    public let parentCommentId: String?
    public let body: String
    public let version: Int64
    public let author: IssuePerson
    public let createdAt: String

    public init(
        id: String,
        issueId: String,
        parentCommentId: String? = nil,
        body: String,
        version: Int64 = 1,
        author: IssuePerson,
        createdAt: String
    ) {
        self.id = id
        self.issueId = issueId
        self.parentCommentId = parentCommentId
        self.body = body
        self.version = version
        self.author = author
        self.createdAt = createdAt
    }
}

public struct IssueDetail: Equatable, Identifiable, Sendable {
    public var fields: IssueListItem
    public var description: String?
    public var parent: IssueReference?
    public var comments: [IssueComment]

    public var id: String { fields.id }

    public init(
        fields: IssueListItem,
        description: String? = nil,
        parent: IssueReference? = nil,
        comments: [IssueComment] = []
    ) {
        self.fields = fields
        self.description = description
        self.parent = parent
        self.comments = comments
    }
}

/// One issue change hint from `GET /api/v1/updates`, matching `subspace_api_client::live::IssueChanged`.
public struct IssueChangedEvent: Equatable, Sendable {
    public let projectKey: String
    public let issueId: String
    public let identifier: String
    public let parentIdentifier: String?
    public let version: Int64
    public let action: String?

    public init(
        projectKey: String,
        issueId: String,
        identifier: String,
        parentIdentifier: String? = nil,
        version: Int64,
        action: String? = nil
    ) {
        self.projectKey = projectKey
        self.issueId = issueId
        self.identifier = identifier
        self.parentIdentifier = parentIdentifier
        self.version = version
        self.action = action
    }
}

/// Live events from `GET /api/v1/updates` while the app is in the foreground.
public enum IssueLiveEvent: Equatable, Sendable {
    case issueChanged(IssueChangedEvent)
    case accessChanged
    /// One or more hints were lost; consumers must reload authoritative snapshots.
    case resyncRequired
}

/// Pure search-group shaping and relative timestamp helpers matching `subspace_issues_core::list_parts`.
public enum IssueSearchGrouping {
    public static func prepareSearchGroups(_ groups: inout [IssueGroup], query: String) {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        groups.removeAll { $0.rows.isEmpty && $0.total == 0 }
        if let (groupIndex, rowIndex) = exactSearchMatch(in: groups, query: trimmed) {
            var matchedGroup = groups[groupIndex]
            let matchedRow = matchedGroup.rows[rowIndex]
            matchedGroup.rows = [matchedRow]
            matchedGroup.total = 1
            matchedGroup.more = .none
            matchedGroup.nextCursor = nil
            groups = [matchedGroup]
        }
    }

    public static func exactSearchMatch(in groups: [IssueGroup], query: String) -> (Int, Int)? {
        for (groupIndex, group) in groups.enumerated() {
            if let rowIndex = group.rows.firstIndex(where: {
                $0.identifier.caseInsensitiveCompare(query) == .orderedSame
            }) {
                return (groupIndex, rowIndex)
            }
        }
        return nil
    }

    public static func updatedRelativeText(from readAt: Date, to now: Date) -> String {
        let seconds = max(0, Int(now.timeIntervalSince(readAt)))
        let minutes = seconds / 60
        if minutes == 0 {
            return "updated just now"
        } else if minutes < 60 {
            return "updated \(minutes) min ago"
        } else {
            return "updated \(minutes / 60) h ago"
        }
    }
}
