import Foundation

public struct IssueCatalogue: Equatable, Sendable {
    public let projects: [IssueProject]
    public let assignees: [IssuePerson]
    public let currentUser: IssuePerson

    public init(projects: [IssueProject], assignees: [IssuePerson], currentUser: IssuePerson) {
        self.projects = projects
        self.assignees = assignees
        self.currentUser = currentUser
    }
}

/// Initial grouped list snapshot returned by `IssuesService.listIssues`.
public struct IssueListResponse: Equatable, Sendable {
    public let groups: [IssueGroup]
    public let myIssuesCount: Int?
    public let hiddenSubissuesCount: Int?

    public init(
        groups: [IssueGroup],
        myIssuesCount: Int? = nil,
        hiddenSubissuesCount: Int? = nil
    ) {
        self.groups = groups
        self.myIssuesCount = myIssuesCount
        self.hiddenSubissuesCount = hiddenSubissuesCount
    }
}

/// Request for the next page (or first unfolded page) of one state group,
/// matching `subspace_api_client::ListQuery::continuation_parameters`.
public struct IssuePageRequest: Equatable, Sendable {
    public let groupKey: String
    public let stateId: String?
    public let stateKind: IssueStateKind
    public let cursor: String?
    public let tab: IssueListTab
    public let filters: IssueFilters

    public init(
        groupKey: String,
        stateId: String? = nil,
        stateKind: IssueStateKind,
        cursor: String? = nil,
        tab: IssueListTab,
        filters: IssueFilters
    ) {
        self.groupKey = groupKey
        self.stateId = stateId
        self.stateKind = stateKind
        self.cursor = cursor
        self.tab = tab
        self.filters = filters
    }
}

/// One page of rows for a state group returned by `IssuesService.loadMoreIssues`.
public struct IssuePageResponse: Equatable, Sendable {
    public let groupKey: String
    public let items: [IssueListItem]
    public let more: IssueMore
    public let nextCursor: String?

    public init(
        groupKey: String,
        items: [IssueListItem],
        more: IssueMore,
        nextCursor: String? = nil
    ) {
        self.groupKey = groupKey
        self.items = items
        self.more = more
        self.nextCursor = nextCursor
    }
}

/// Request to create an issue via `POST /api/v1/issues`.
public struct IssueCreateRequest: Equatable, Sendable {
    public let projectId: String
    public let title: String
    public let description: String?
    public let stateId: String?
    public let assigneeId: String?

    public init(
        projectId: String,
        title: String,
        description: String? = nil,
        stateId: String? = nil,
        assigneeId: String? = nil
    ) {
        self.projectId = projectId
        self.title = title
        self.description = description
        self.stateId = stateId
        self.assigneeId = assigneeId
    }
}

/// Sparse tri-state change for an issue's nullable Markdown description,
/// matching `subspace_api_client::issue_writes::IssueProperty::Description`.
public enum IssueDescriptionChange: Equatable, Sendable {
    case unchanged
    case set(String)
    case clear
}

/// Sparse tri-state change for an issue's nullable assignee,
/// matching `subspace_api_client::issue_writes::IssueProperty::Assignee`.
public enum IssueAssigneeChange: Equatable, Sendable {
    case unchanged
    case assign(String)
    case unassign
}

/// Sparse optimistic-concurrency update via `PATCH /api/v1/issues/{reference}`.
public struct IssueUpdateRequest: Equatable, Sendable {
    public let issueId: String
    public let expectedVersion: Int64
    public let title: String?
    public let descriptionChange: IssueDescriptionChange
    public let stateId: String?
    public let assigneeChange: IssueAssigneeChange

    public init(
        issueId: String,
        expectedVersion: Int64,
        title: String? = nil,
        descriptionChange: IssueDescriptionChange = .unchanged,
        stateId: String? = nil,
        assigneeChange: IssueAssigneeChange = .unchanged
    ) {
        self.issueId = issueId
        self.expectedVersion = expectedVersion
        self.title = title
        self.descriptionChange = descriptionChange
        self.stateId = stateId
        self.assigneeChange = assigneeChange
    }
}

/// Request to post a comment via `POST /api/v1/issues/{reference}/comments`.
///
/// `expectedVersion` is optional: REST comment creation does not require it on the wire,
/// while adapters or fakes that detect concurrent issue modifications may reject stale
/// snapshots so the caller reloads the issue while retaining the unsent comment draft.
public struct IssueCommentCreateRequest: Equatable, Sendable {
    public let issueId: String
    public let body: String
    public let parentCommentId: String?
    public let expectedVersion: Int64?

    public init(
        issueId: String,
        body: String,
        parentCommentId: String? = nil,
        expectedVersion: Int64? = nil
    ) {
        self.issueId = issueId
        self.body = body
        self.parentCommentId = parentCommentId
        self.expectedVersion = expectedVersion
    }
}

/// Domain errors thrown by `IssuesService`.
///
/// Never include credentials, URLs or raw server payloads in error values.
/// When `staleVersion(latest: nil)` is thrown (for example directly from an HTTP 409),
/// view models reload the latest issue through `readIssue(id:)` while preserving drafts.
public enum IssueServiceError: Error, Equatable, Sendable {
    case failure(IssueFailure)
    case staleVersion(latest: IssueDetail? = nil)
    case notFound(String)
    case rejected(message: String)
}

/// Service contract matching the shared Rust core (`subspace-issues-core` and `subspace-api-client`).
/// Adapters must throw `CancellationError` when `Task.isCancelled`.
public protocol IssuesService: Sendable {
    /// Reads visible projects, assignable people and the signed-in member.
    func catalogue() async throws -> IssueCatalogue

    /// Reads grouped issues.
    func listIssues(
        tab: IssueListTab,
        filters: IssueFilters
    ) async throws -> IssueListResponse

    /// Reads the next page (or initial unfolded page of a terminal group) for one state group.
    func loadMoreIssues(_ request: IssuePageRequest) async throws -> IssuePageResponse

    /// Reads full issue details, parent summary, Markdown description and comments.
    func readIssue(id: String) async throws -> IssueDetail

    /// Creates an issue in a project and returns the authoritative saved detail.
    func createIssue(_ request: IssueCreateRequest) async throws -> IssueDetail

    /// Applies a sparse version-checked edit and returns the authoritative saved detail.
    func updateIssue(_ request: IssueUpdateRequest) async throws -> IssueDetail

    /// Posts a comment on an issue and returns the refreshed issue detail including comments.
    func addComment(_ request: IssueCommentCreateRequest) async throws -> IssueDetail

    /// Subscribes to foreground live events from `GET /api/v1/updates` for the given project keys.
    /// Terminating the stream or cancelling the consuming task disconnects the SSE stream.
    /// Adapters must bound buffering and emit `resyncRequired` after an overflow.
    func updates(projectKeys: [String]) -> AsyncStream<IssueLiveEvent>
}
