import Foundation
import Observation

/// Unsent issue text for one paired session (REQ-09). It outlives reloads, access changes and
/// stale-version conflicts. It goes when the server confirms it or refuses the write, and when
/// the session ends.
@MainActor
@Observable
final class DraftStore {
    /// An edit of one issue, made against `base`: a field equal to the base's value is unchanged.
    struct Edit: Equatable, Sendable {
        fileprivate(set) var base: IssueDetail
        var title: String
        var description: String
        var stateId: String
        var assigneeId: String?
        /// Set when the same field changed here and elsewhere; saving waits for `keepMine`.
        fileprivate(set) var conflict: Conflict?

        init(base: IssueDetail) {
            self.base = base
            title = base.fields.title
            description = base.description ?? ""
            stateId = base.fields.state.id
            assigneeId = base.fields.assignee?.userId
        }
    }

    /// The fields that changed differently here and on the server, with the server's text.
    struct Conflict: Equatable, Sendable {
        var title: String?
        var description: String?
        var state = false
        var assignee = false
    }

    /// An issue's drafts as a write to it was sent.
    struct Sent: Equatable {
        let edit: Edit?
        let comment: String?
    }

    struct NewIssue: Equatable, Sendable {
        var title = ""
        var description = ""
    }

    var edits: [String: Edit] = [:]
    var comments: [String: String] = [:]
    var newIssue = NewIssue()

    func beginEditing(_ detail: IssueDetail) {
        if edits[detail.id] == nil { edits[detail.id] = Edit(base: detail) }
    }

    func cancelEditing(_ id: String) {
        edits[id] = nil
    }

    func keepMine(_ id: String) {
        edits[id]?.conflict = nil
    }

    /// The server saved `submitted`. Fields typed since stay as a new edit of the newer of
    /// `saved` and the version the edit already follows.
    func confirm(_ id: String, submitted: Edit, saved: IssueDetail) {
        guard var edit = edits[id] else { return }
        let saved = saved.fields.version >= edit.base.fields.version ? saved : edit.base
        if edit.title == submitted.title { edit.title = saved.fields.title }
        if edit.description == submitted.description { edit.description = saved.description ?? "" }
        if edit.stateId == submitted.stateId { edit.stateId = saved.fields.state.id }
        if edit.assigneeId == submitted.assigneeId { edit.assigneeId = saved.fields.assignee?.userId }
        edit.base = saved
        edit.conflict = nil
        edits[id] = edit == Edit(base: saved) ? nil : edit
    }

    func confirmComment(_ id: String, submitted: String) {
        if comments[id] == submitted { comments[id] = nil }
    }

    func confirmNewIssue(_ submitted: NewIssue) {
        if newIssue.title == submitted.title { newIssue.title = "" }
        if newIssue.description == submitted.description { newIssue.description = "" }
    }

    func sent(_ id: String) -> Sent {
        Sent(edit: edits[id], comment: comments[id])
    }

    /// The server refused a write to this issue, so the text it was sent with goes. Text typed
    /// since stays.
    func discard(_ id: String, unchangedSince sent: Sent) {
        if edits[id] == sent.edit { edits[id] = nil }
        if comments[id] == sent.comment { comments[id] = nil }
    }

    /// Moves each edit onto a newer cached version, keeping the member's changes and flagging
    /// fields that changed differently on both sides.
    func follow(_ details: [String: IssueDetail]) {
        for (id, edit) in edits {
            guard let latest = details[id], latest.fields.version > edit.base.fields.version else { continue }
            edits[id] = edit.rebased(onto: latest)
        }
    }

    func removeAll() {
        edits.removeAll()
        comments.removeAll()
        newIssue = NewIssue()
    }
}

extension DraftStore.Edit {
    enum Submission: Equatable {
        case invalid(String)
        case unchanged
        case request(IssueUpdateRequest)
    }

    /// The sparse update this edit asks for, sent against the base version.
    var submission: Submission {
        if conflict != nil { return .invalid("Review the updated fields and tap Keep my changes before saving.") }
        let title: String
        switch IssueWriteValidation.validateTitle(self.title) {
        case .success(let valid): title = valid
        case .failure(let message): return .invalid(message)
        }
        if let message = IssueWriteValidation.validateDescription(description) { return .invalid(message) }
        let descriptionChange: IssueDescriptionChange
        if description == (base.description ?? "") {
            descriptionChange = .unchanged
        } else if description.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            descriptionChange = base.description == nil ? .unchanged : .clear
        } else {
            descriptionChange = .set(description)
        }
        let assigneeChange: IssueAssigneeChange = assigneeId == base.fields.assignee?.userId
            ? .unchanged : assigneeId.map(IssueAssigneeChange.assign) ?? .unassign
        let request = IssueUpdateRequest(
            issueId: base.id,
            expectedVersion: base.fields.version,
            title: title == base.fields.title ? nil : title,
            descriptionChange: descriptionChange,
            stateId: stateId.isEmpty || stateId == base.fields.state.id ? nil : stateId,
            assigneeChange: assigneeChange
        )
        let empty = IssueUpdateRequest(issueId: base.id, expectedVersion: base.fields.version)
        return request == empty ? .unchanged : .request(request)
    }

    fileprivate func rebased(onto latest: IssueDetail) -> Self {
        let old = Self(base: base)
        let fresh = Self(base: latest)
        var next = fresh
        next.title = title == old.title ? fresh.title : title
        next.description = description == old.description ? fresh.description : description
        next.stateId = stateId == old.stateId ? fresh.stateId : stateId
        next.assigneeId = assigneeId == old.assigneeId ? fresh.assigneeId : assigneeId
        // A field clashes when both sides changed it differently, and stays in conflict only
        // while the server's value still differs from mine.
        func clash<T: Equatable>(_ mine: T, _ was: T, _ now: T, _ before: Bool) -> Bool {
            mine != now && (before || (mine != was && now != was))
        }
        let found = DraftStore.Conflict(
            title: clash(title, old.title, fresh.title, conflict?.title != nil) ? fresh.title : nil,
            description: clash(description, old.description, fresh.description, conflict?.description != nil)
                ? fresh.description : nil,
            state: clash(stateId, old.stateId, fresh.stateId, conflict?.state == true),
            assignee: clash(assigneeId, old.assigneeId, fresh.assigneeId, conflict?.assignee == true)
        )
        next.conflict = found == DraftStore.Conflict() ? nil : found
        return next
    }
}
