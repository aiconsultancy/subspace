import Foundation
import Observation

@MainActor
@Observable
public final class IssueDetailViewModel {
    public let issueId: String
    public let service: any IssuesService
    public private(set) var detail: IssueDetail?
    public var projects: [IssueProject]
    public var assignees: [IssuePerson]
    public private(set) var status: IssueListStatus = .idle
    public private(set) var lastReadAt: Date?

    public var isEditing: Bool = false
    public var draftTitle: String = ""
    public var draftDescription: String = ""
    public var draftStateId: String = ""
    public var draftAssigneeId: String?
    public var commentDraft: String = ""

    public private(set) var isSavingEdit: Bool = false
    public private(set) var isSendingComment: Bool = false
    public private(set) var staleVersionNotice: String?
    public private(set) var writeErrorMessage: String?
    public var onIssueUpdated: ((IssueDetail) -> Void)?

    public init(
        issueId: String,
        service: any IssuesService,
        initialDetail: IssueDetail? = nil,
        projects: [IssueProject] = [],
        assignees: [IssuePerson] = [],
        onIssueUpdated: ((IssueDetail) -> Void)? = nil
    ) {
        self.issueId = issueId
        self.service = service
        self.detail = initialDetail
        self.projects = projects
        self.assignees = assignees
        self.onIssueUpdated = onIssueUpdated
        if let initialDetail {
            syncDraftsFromDetail(initialDetail)
        }
    }

    public var offlineFailure: IssueFailure? {
        if detail != nil, case .failed(let failure) = status, failure.keepsContent {
            return failure
        }
        return nil
    }

    public var currentProject: IssueProject? {
        guard let detail else { return nil }
        return projects.first {
            $0.id == detail.fields.projectId || $0.key == detail.fields.projectKey
        }
    }

    public var projectDisplayName: String {
        guard let detail else { return "" }
        if let project = currentProject {
            return "\(project.key) · \(project.name)"
        }
        return detail.fields.projectKey
    }

    /// Server-provided project permissions remain authoritative.
    public var canEdit: Bool {
        currentProject?.isEditable ?? true
    }

    public var availableStates: [IssueWorkflowState] {
        guard let detail else { return [] }
        if let project = currentProject, !project.states.isEmpty {
            return project.states
        }
        return [
            IssueWorkflowState(
                id: detail.fields.state.id,
                projectId: detail.fields.projectId,
                name: detail.fields.state.name,
                kind: detail.fields.state.kind,
                position: 0,
                isDefault: true
            )
        ]
    }

    /// Reflects `draftStateId` while in edit mode without mutating authoritative `detail` before save.
    public var displayedState: IssueStateSummary? {
        guard let detail else { return nil }
        if isEditing,
            let matched = availableStates.first(where: { $0.id == draftStateId })
        {
            return IssueStateSummary(id: matched.id, name: matched.name, kind: matched.kind)
        }
        return detail.fields.state
    }

    /// Reflects `draftAssigneeId` while in edit mode without mutating authoritative `detail` before save.
    public var displayedAssignee: IssuePerson? {
        guard let detail else { return nil }
        if isEditing {
            guard let draftAssigneeId else { return nil }
            if let matched = assignees.first(where: { $0.userId == draftAssigneeId }) {
                return matched
            }
            if detail.fields.assignee?.userId == draftAssigneeId {
                return detail.fields.assignee
            }
            return nil
        }
        return detail.fields.assignee
    }

    public var renderedDescription: AttributedString? {
        guard let description = detail?.description,
            !description.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        else {
            return nil
        }
        return IssueMarkdownRenderer.renderAttributedString(description)
    }

    public func load(now: Date = Date()) async {
        status = .loading
        do {
            let loaded = try await service.readIssue(id: issueId)
            detail = loaded
            lastReadAt = now
            status = .idle
            if !isEditing {
                syncDraftsFromDetail(loaded)
            }
            onIssueUpdated?(loaded)
        } catch is CancellationError {
            if detail != nil {
                status = .idle
            }
        } catch let error as IssueServiceError {
            applyReadError(error)
        } catch {
            applyReadError(.failure(.unexpected(status: nil)))
        }
    }

    public func refresh(now: Date = Date()) async {
        await load(now: now)
    }

    public func beginEditing() {
        guard let detail, canEdit else { return }
        syncDraftsFromDetail(detail)
        staleVersionNotice = nil
        writeErrorMessage = nil
        isEditing = true
    }

    public func cancelEditing() {
        if let detail {
            syncDraftsFromDetail(detail)
        }
        staleVersionNotice = nil
        writeErrorMessage = nil
        isEditing = false
    }

    public func dismissNotices() {
        staleVersionNotice = nil
        writeErrorMessage = nil
    }

    /// Saves edits to the issue's title, description, state and assignee.
    /// Never reports success before the service confirms the write.
    /// On a stale-version conflict, reloads the issue while keeping the user's unsent drafts.
    @discardableResult
    public func saveEdits() async -> Bool {
        guard let current = detail, canEdit else { return false }

        let validatedTitle: String
        switch IssueWriteValidation.validateTitle(draftTitle) {
        case .success(let title):
            validatedTitle = title
        case .failure(let message):
            writeErrorMessage = message
            return false
        }

        if let descriptionError = IssueWriteValidation.validateDescription(draftDescription) {
            writeErrorMessage = descriptionError
            return false
        }

        let titleChange: String? =
            (validatedTitle != current.fields.title) ? validatedTitle : nil

        let currentDescription = current.description ?? ""
        let trimmedDraftDescription = draftDescription.trimmingCharacters(
            in: .whitespacesAndNewlines
        )
        let descriptionChange: IssueDescriptionChange
        if draftDescription == currentDescription {
            descriptionChange = .unchanged
        } else if trimmedDraftDescription.isEmpty {
            descriptionChange = current.description == nil ? .unchanged : .clear
        } else {
            descriptionChange = .set(draftDescription)
        }

        let stateChange: String? =
            (!draftStateId.isEmpty && draftStateId != current.fields.state.id) ? draftStateId : nil

        let assigneeChange: IssueAssigneeChange
        if draftAssigneeId == current.fields.assignee?.userId {
            assigneeChange = .unchanged
        } else if let newAssigneeId = draftAssigneeId {
            assigneeChange = .assign(newAssigneeId)
        } else {
            assigneeChange = .unassign
        }

        if titleChange == nil
            && descriptionChange == .unchanged
            && stateChange == nil
            && assigneeChange == .unchanged
        {
            isEditing = false
            staleVersionNotice = nil
            writeErrorMessage = nil
            return true
        }

        isSavingEdit = true
        writeErrorMessage = nil
        defer { isSavingEdit = false }

        let request = IssueUpdateRequest(
            issueId: current.id,
            expectedVersion: current.fields.version,
            title: titleChange,
            descriptionChange: descriptionChange,
            stateId: stateChange,
            assigneeChange: assigneeChange
        )

        do {
            let updated = try await service.updateIssue(request)
            detail = updated
            syncDraftsFromDetail(updated)
            isEditing = false
            staleVersionNotice = nil
            onIssueUpdated?(updated)
            return true
        } catch is CancellationError {
            return false
        } catch let error as IssueServiceError {
            await handleWriteError(error, issueId: current.id, syncNonEditingFields: false)
            return false
        } catch {
            writeErrorMessage = IssueFailure.unexpected(status: nil).screenMessage
            return false
        }
    }

    @discardableResult
    public func changeState(to stateId: String) async -> Bool {
        guard let current = detail, canEdit, current.fields.state.id != stateId else {
            return false
        }
        writeErrorMessage = nil
        let request = IssueUpdateRequest(
            issueId: current.id,
            expectedVersion: current.fields.version,
            stateId: stateId
        )
        do {
            let updated = try await service.updateIssue(request)
            detail = updated
            if !isEditing {
                draftStateId = updated.fields.state.id
            }
            staleVersionNotice = nil
            onIssueUpdated?(updated)
            return true
        } catch is CancellationError {
            return false
        } catch let error as IssueServiceError {
            await handleWriteError(error, issueId: current.id, syncNonEditingFields: true)
            return false
        } catch {
            writeErrorMessage = IssueFailure.unexpected(status: nil).screenMessage
            return false
        }
    }

    @discardableResult
    public func changeAssignee(to assigneeId: String?) async -> Bool {
        guard let current = detail, canEdit, current.fields.assignee?.userId != assigneeId else {
            return false
        }
        writeErrorMessage = nil
        let change: IssueAssigneeChange = assigneeId.map(IssueAssigneeChange.assign) ?? .unassign
        let request = IssueUpdateRequest(
            issueId: current.id,
            expectedVersion: current.fields.version,
            assigneeChange: change
        )
        do {
            let updated = try await service.updateIssue(request)
            detail = updated
            if !isEditing {
                draftAssigneeId = updated.fields.assignee?.userId
            }
            staleVersionNotice = nil
            onIssueUpdated?(updated)
            return true
        } catch is CancellationError {
            return false
        } catch let error as IssueServiceError {
            await handleWriteError(error, issueId: current.id, syncNonEditingFields: true)
            return false
        } catch {
            writeErrorMessage = IssueFailure.unexpected(status: nil).screenMessage
            return false
        }
    }

    /// Submits a new comment on the issue.
    /// Clears `commentDraft` only after the service confirms the write.
    /// On a stale-version conflict, reloads the issue while preserving `commentDraft`.
    @discardableResult
    public func submitComment() async -> Bool {
        guard let current = detail else { return false }
        let validatedBody: String
        switch IssueWriteValidation.validateComment(commentDraft) {
        case .success(let body):
            validatedBody = body
        case .failure(let message):
            if !commentDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                writeErrorMessage = message
            }
            return false
        }

        isSendingComment = true
        writeErrorMessage = nil
        defer { isSendingComment = false }

        let request = IssueCommentCreateRequest(
            issueId: current.id,
            body: validatedBody,
            expectedVersion: current.fields.version
        )
        do {
            let updated = try await service.addComment(request)
            detail = updated
            if !isEditing {
                syncDraftsFromDetail(updated)
            }
            commentDraft = ""
            staleVersionNotice = nil
            onIssueUpdated?(updated)
            return true
        } catch is CancellationError {
            return false
        } catch let error as IssueServiceError {
            await handleWriteError(error, issueId: current.id, syncNonEditingFields: true)
            return false
        } catch {
            writeErrorMessage = IssueFailure.unexpected(status: nil).screenMessage
            return false
        }
    }

    /// Applies a live update from `GET /api/v1/updates` without overwriting active unsent drafts.
    public func applyLiveUpdate(_ updated: IssueDetail) {
        guard updated.id == issueId else { return }
        detail = updated
        if !isEditing {
            syncDraftsFromDetail(updated)
        }
    }

    private func handleWriteError(
        _ error: IssueServiceError,
        issueId: String,
        syncNonEditingFields: Bool
    ) async {
        switch error {
        case .staleVersion(let providedLatest):
            let reloaded: IssueDetail?
            if let providedLatest {
                reloaded = providedLatest
            } else {
                reloaded = try? await service.readIssue(id: issueId)
            }
            if let reloaded {
                detail = reloaded
                if syncNonEditingFields && !isEditing {
                    syncDraftsFromDetail(reloaded)
                }
                onIssueUpdated?(reloaded)
            }
            staleVersionNotice =
                "This issue was updated elsewhere. Reloaded the latest version while keeping your unsent text."
        case .failure(let failure):
            writeErrorMessage = failure.screenMessage
        case .notFound:
            writeErrorMessage = "This issue could not be found."
        case .rejected(let message):
            writeErrorMessage = message
        }
    }

    private func syncDraftsFromDetail(_ source: IssueDetail) {
        draftTitle = source.fields.title
        draftDescription = source.description ?? ""
        draftStateId = source.fields.state.id
        draftAssigneeId = source.fields.assignee?.userId
    }

    private func applyReadError(_ error: IssueServiceError) {
        let failure: IssueFailure
        switch error {
        case .failure(let inner):
            failure = inner
        case .notFound:
            failure = .notFound
        case .staleVersion, .rejected:
            failure = .unexpected(status: nil)
        }

        if (failure == .network || failure == .offline) && detail != nil {
            status = .failed(.offline)
        } else {
            detail = nil
            status = .failed(failure)
        }
    }
}
