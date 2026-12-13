import Foundation

/// What the Issues screens show, derived from the snapshot alone.
extension IssuesSnapshot {
    var hasLoadedContent: Bool { catalogue != nil }

    /// A failure that replaces the list: a refused account, an account-level failure or a first
    /// load that failed.
    var fullScreenFailure: IssueFailure? {
        switch phase {
        case .refused: .forbidden
        case .failed(let failure) where !hasLoadedContent || failure.isAccountLevel: failure
        default: nil
        }
    }

    /// A failed refresh over rows read earlier, which stay under the Offline banner.
    var offlineFailure: IssueFailure? {
        bannerFailure.flatMap { $0.keepsContent ? $0 : nil }
    }

    /// A failed refresh over rows read earlier, shown above them as an error.
    var readErrorFailure: IssueFailure? {
        bannerFailure.flatMap { $0.keepsContent ? nil : $0 }
    }

    var editableProjects: [IssueProject] {
        catalogue?.projects.filter(\.isEditable) ?? []
    }

    var emptyStateMessage: String {
        if filters.assignedToMe && tab != .myIssues {
            return IssueListTab.myIssues.emptyMessage
        }
        if !filters.searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return "No matching issues"
        }
        return tab.emptyMessage
    }

    /// Quick Jump's rows: the server's matches once they land, the matching rows and cached
    /// issues until then, and every row for an empty query. An exact identifier comes first.
    var quickJumpResults: [IssueListItem] {
        let query = (quickJump?.query ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !query.isEmpty else { return rows }
        var seen = Set<String>()
        let candidates = quickJump?.matches ?? (rows + details.values.map(\.fields)).filter {
            seen.insert($0.id).inserted
                && ($0.identifier.localizedCaseInsensitiveContains(query) || $0.title.localizedCaseInsensitiveContains(query))
        }
        guard let exact = candidates.first(where: { $0.identifier.caseInsensitiveCompare(query) == .orderedSame }) else {
            return candidates
        }
        return [exact] + candidates.filter { $0.id != exact.id }
    }

    var hasEnded: Bool { phase == .ended }

    func project(of detail: IssueDetail) -> IssueProject? {
        catalogue?.projects.first { $0.id == detail.fields.projectId }
    }

    /// Whether the member may edit the issue; nothing is editable until the catalogue says so.
    func canEdit(_ detail: IssueDetail) -> Bool {
        project(of: detail)?.isEditable ?? false
    }

    /// The issue a confirmed create made, when the list can show it.
    var createdIssueToOpen: String? {
        created.flatMap { details[$0.id] == nil ? nil : $0.id }
    }

    private var bannerFailure: IssueFailure? {
        guard hasLoadedContent, case .failed(let failure) = phase, !failure.isAccountLevel else { return nil }
        return failure == .network ? .offline : failure
    }
}
