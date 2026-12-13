import Observation

/// Unsent issue text, keyed by issue. It outlives reloads and access changes. It goes when the
/// server confirms the text, refuses the write, or the paired session ends (REQ-09).
@MainActor
@Observable
final class DraftStore {
    struct IssueDraft: Equatable, Sendable {
        var title: String?
        var description: String?
    }

    private(set) var issues: [String: IssueDraft] = [:]
    var newIssueTitle = ""

    subscript(id: String) -> IssueDraft? {
        get { issues[id] }
        set { issues[id] = newValue }
    }

    /// Clears the fields the server confirmed, keeping anything typed since they were sent.
    func confirm(_ id: String, submitted: IssueDraft) {
        guard var draft = issues[id] else { return }
        if draft.title == submitted.title { draft.title = nil }
        if draft.description == submitted.description { draft.description = nil }
        issues[id] = draft.title == nil && draft.description == nil ? nil : draft
    }

    /// Drops an issue's unsent text after the server refused the write.
    func discard(_ id: String) {
        issues[id] = nil
    }

    func removeAll() {
        issues.removeAll()
        newIssueTitle = ""
    }
}
