import Foundation

extension IssuesStore {
    /// Merges fresher filter-compatible rows already held on screen or in the
    /// detail cache into `incoming` (building the freshness index once per
    /// response) and deduplicates across all workflow groups by issue ID and version.
    static func mergeAndDeduplicate(
        incoming: [IssueGroup],
        previous: [IssueListItem],
        details: [String: IssueDetail],
        tab: IssueListTab,
        filters: IssueFilters
    ) -> (groups: [IssueGroup], needsRevalidation: Bool) {
        let index = freshnessIndex(previousRows: previous, details: details)
        var needsRevalidation = false
        let mergedGroups = incoming.map { group in
            var updated = group
            let result = mergeFreshRows(group.rows, index: index, tab: tab, filters: filters)
            updated.rows = result.rows
            if result.needsRevalidation { needsRevalidation = true }
            return updated
        }
        return (deduplicateGroups(mergedGroups), needsRevalidation)
    }

    static func applyPage(
        _ page: IssuePageResponse,
        to groupKey: String,
        replaces: Bool,
        keepLoadingIfBelow: Int? = nil,
        groups: [IssueGroup],
        previousRows: [IssueListItem],
        details: [String: IssueDetail],
        tab: IssueListTab,
        filters: IssueFilters
    ) -> (groups: [IssueGroup], needsRevalidation: Bool) {
        var updated = groups
        guard let index = updated.firstIndex(where: { $0.key == groupKey }) else {
            return (updated, false)
        }
        let freshness = freshnessIndex(previousRows: previousRows, details: details)
        let merged = mergeFreshRows(page.items, index: freshness, tab: tab, filters: filters)
        if replaces {
            updated[index].rows = merged.rows
        } else {
            for item in merged.rows {
                if let existingIndex = updated[index].rows.firstIndex(where: { $0.id == item.id }) {
                    if item.version > updated[index].rows[existingIndex].version {
                        updated[index].rows[existingIndex] = item
                    }
                } else {
                    updated[index].rows.append(item)
                }
            }
        }
        let deduped = deduplicateGroups(updated)
        var finalGroups = deduped
        if let finalIndex = finalGroups.firstIndex(where: { $0.key == groupKey }) {
            let keepLoading = keepLoadingIfBelow.map { finalGroups[finalIndex].rows.count < $0 } ?? false
            finalGroups[finalIndex].more = (keepLoading && page.more == .available) ? .loading : page.more
            finalGroups[finalIndex].nextCursor = page.nextCursor
        }
        return (finalGroups, merged.needsRevalidation)
    }

    private static func freshnessIndex(
        previousRows: [IssueListItem],
        details: [String: IssueDetail]
    ) -> [String: IssueListItem] {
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
        return freshestByID
    }

    private static func preservesFilterMembership(
        _ newer: IssueListItem,
        comparedTo old: IssueListItem,
        tab: IssueListTab,
        filters: IssueFilters
    ) -> Bool {
        guard newer.state.id == old.state.id, newer.projectId == old.projectId else {
            return false
        }
        if (tab == .myIssues || filters.assignedToMe), newer.assignee?.userId != old.assignee?.userId {
            return false
        }
        if !filters.searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            // Search matches identifier, title, summary, and description (which
            // IssueListItem does not carry), so any newer version under an active
            // search cannot be proved to still match and must revalidate.
            return false
        }
        return true
    }

    /// Substitutes fresher filter-compatible versions already held on screen or
    /// in the detail cache, omitting stale rows whose newer version changed a
    /// filter-relevant field and requesting list revalidation instead.
    private static func mergeFreshRows(
        _ incoming: [IssueListItem],
        index: [String: IssueListItem],
        tab: IssueListTab,
        filters: IssueFilters
    ) -> (rows: [IssueListItem], needsRevalidation: Bool) {
        var rows: [IssueListItem] = []
        rows.reserveCapacity(incoming.count)
        var needsRevalidation = false
        for row in incoming {
            if let newer = index[row.id], newer.version > row.version {
                if preservesFilterMembership(newer, comparedTo: row, tab: tab, filters: filters) {
                    rows.append(newer)
                } else {
                    needsRevalidation = true
                }
            } else {
                rows.append(row)
            }
        }
        return (rows, needsRevalidation)
    }

    /// Keeps only the highest-version occurrence of each issue across all workflow
    /// groups so an issue moved between states during multi-page reconciliation
    /// never appears in two groups at once.
    static func deduplicateGroups(_ groups: [IssueGroup]) -> [IssueGroup] {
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
}
