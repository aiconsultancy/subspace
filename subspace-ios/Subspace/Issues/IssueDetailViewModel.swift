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
    public private(set) var requiresConflictResolution = false
    public private(set) var conflictingServerTitle: String?
    public private(set) var conflictingServerDescription: String?
    private var editBase: IssueDetail?
    private var accessGeneration = 0
    public var onIssueUpdated: ((IssueDetail) -> Void)?
    var onDeviceRevoked: (() -> Void)?
    var onAccessLost: ((IssueFailure) -> Void)?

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
        let generation = accessGeneration
        status = .loading
        do {
            let loaded = try await service.readIssue(id: issueId)
            guard generation == accessGeneration else { return }
            detail = loaded
            lastReadAt = now
            status = .idle
            if !isEditing {
                syncDraftsFromDetail(loaded)
            }
            onIssueUpdated?(loaded)
        } catch is CancellationError {
            guard generation == accessGeneration else { return }
            status = .idle
        } catch let error as IssueServiceError {
            if routeRevocation(error) { return }
            guard generation == accessGeneration else { return }
            applyReadError(error)
        } catch {
            guard generation == accessGeneration else { return }
            applyReadError(.failure(.unknown))
        }
    }

    public func beginEditing() {
        guard let detail, canEdit else { return }
        syncDraftsFromDetail(detail)
        editBase = detail
        requiresConflictResolution = false
        conflictingServerTitle = nil
        conflictingServerDescription = nil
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
        editBase = nil
        requiresConflictResolution = false
        conflictingServerTitle = nil
        conflictingServerDescription = nil
    }

    public func keepMyConflictingChanges() {
        requiresConflictResolution = false
        conflictingServerTitle = nil
        conflictingServerDescription = nil
        staleVersionNotice = nil
        writeErrorMessage = nil
    }

    public func dismissNotices() {
        staleVersionNotice = nil
        writeErrorMessage = nil
    }

    func invalidateForRevocation() {
        invalidateAccess(failure: .deviceRevoked)
    }

    @discardableResult
    private func routeRevocation(_ error: IssueServiceError) -> Bool {
        guard error == .failure(.deviceRevoked) else { return false }
        if let onDeviceRevoked {
            onDeviceRevoked()
        } else {
            invalidateForRevocation()
        }
        return true
    }

    func invalidatePendingAccess() {
        accessGeneration += 1
        if status == .loading { status = .idle }
    }

    func invalidateAccess(failure: IssueFailure = .forbidden) {
        accessGeneration += 1
        detail = nil
        projects = []
        assignees = []
        draftTitle = ""
        draftDescription = ""
        draftStateId = ""
        draftAssigneeId = nil
        commentDraft = ""
        staleVersionNotice = nil
        writeErrorMessage = nil
        requiresConflictResolution = false
        conflictingServerTitle = nil
        conflictingServerDescription = nil
        editBase = nil
        isEditing = false
        status = .failed(failure)
    }

    /// Saves edits to the issue's title, description, state and assignee.
    /// Never reports success before the service confirms the write.
    /// On a stale-version conflict, reloads the issue while keeping the user's unsent drafts.
    @discardableResult
    public func saveEdits() async -> Bool {
        guard let current = detail, let base = editBase, canEdit else { return false }
        guard !requiresConflictResolution else {
            writeErrorMessage = "Review the updated fields and tap Keep my changes before saving."
            return false
        }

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
            (validatedTitle != base.fields.title) ? validatedTitle : nil

        let currentDescription = base.description ?? ""
        let trimmedDraftDescription = draftDescription.trimmingCharacters(
            in: .whitespacesAndNewlines
        )
        let descriptionChange: IssueDescriptionChange
        if draftDescription == currentDescription {
            descriptionChange = .unchanged
        } else if trimmedDraftDescription.isEmpty {
            descriptionChange = base.description == nil ? .unchanged : .clear
        } else {
            descriptionChange = .set(draftDescription)
        }

        let stateChange: String? =
            (!draftStateId.isEmpty && draftStateId != base.fields.state.id) ? draftStateId : nil

        let assigneeChange: IssueAssigneeChange
        if draftAssigneeId == base.fields.assignee?.userId {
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
            expectedVersion: base.fields.version,
            title: titleChange,
            descriptionChange: descriptionChange,
            stateId: stateChange,
            assigneeChange: assigneeChange
        )
        let submittedTitle = draftTitle
        let submittedDescription = draftDescription
        let submittedState = draftStateId
        let submittedAssignee = draftAssigneeId
        let generation = accessGeneration

        do {
            let updated = try await service.updateIssue(request)
            guard generation == accessGeneration else { return false }
            detail = updated
            let editedDuringSave = draftTitle != submittedTitle
                || draftDescription != submittedDescription
                || draftStateId != submittedState
                || draftAssigneeId != submittedAssignee
            if draftTitle == submittedTitle { draftTitle = updated.fields.title }
            if draftDescription == submittedDescription { draftDescription = updated.description ?? "" }
            if draftStateId == submittedState { draftStateId = updated.fields.state.id }
            if draftAssigneeId == submittedAssignee { draftAssigneeId = updated.fields.assignee?.userId }
            isEditing = editedDuringSave
            editBase = editedDuringSave ? updated : nil
            staleVersionNotice = nil
            onIssueUpdated?(updated)
            return true
        } catch is CancellationError {
            return false
        } catch let error as IssueServiceError {
            if routeRevocation(error) { return false }
            guard generation == accessGeneration else { return false }
            await handleWriteError(error, issueId: current.id, syncNonEditingFields: false)
            return false
        } catch {
            guard generation == accessGeneration else { return false }
            writeErrorMessage = IssueFailure.unknown.screenMessage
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
        let generation = accessGeneration
        do {
            let updated = try await service.updateIssue(request)
            guard generation == accessGeneration else { return false }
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
            if routeRevocation(error) { return false }
            guard generation == accessGeneration else { return false }
            await handleWriteError(error, issueId: current.id, syncNonEditingFields: true)
            return false
        } catch {
            guard generation == accessGeneration else { return false }
            writeErrorMessage = IssueFailure.unknown.screenMessage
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
        let generation = accessGeneration
        do {
            let updated = try await service.updateIssue(request)
            guard generation == accessGeneration else { return false }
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
            if routeRevocation(error) { return false }
            guard generation == accessGeneration else { return false }
            await handleWriteError(error, issueId: current.id, syncNonEditingFields: true)
            return false
        } catch {
            guard generation == accessGeneration else { return false }
            writeErrorMessage = IssueFailure.unknown.screenMessage
            return false
        }
    }

    /// Submits a new comment on the issue.
    /// Clears `commentDraft` only after the service confirms the write.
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
            body: validatedBody
        )
        let submittedDraft = commentDraft
        let generation = accessGeneration
        do {
            let updated = try await service.addComment(request)
            guard generation == accessGeneration else { return false }
            detail = updated
            if !isEditing {
                syncDraftsFromDetail(updated)
            }
            if commentDraft == submittedDraft { commentDraft = "" }
            staleVersionNotice = nil
            onIssueUpdated?(updated)
            return true
        } catch is CancellationError {
            return false
        } catch let error as IssueServiceError {
            if routeRevocation(error) { return false }
            guard generation == accessGeneration else { return false }
            if handleAccessLossIfNeeded(error) { return false }
            if case .failure(let failure) = error {
                writeErrorMessage = failure.screenMessage
            } else {
                writeErrorMessage = "Couldn't send comment. Try again."
            }
            return false
        } catch {
            guard generation == accessGeneration else { return false }
            writeErrorMessage = IssueFailure.unknown.screenMessage
            return false
        }
    }

    /// Applies a live update from `GET /api/v1/updates` without overwriting active unsent drafts.
    public func applyLiveUpdate(_ updated: IssueDetail) {
        guard updated.id == issueId else { return }
        if isEditing, var base = editBase {
            if draftTitle == base.fields.title {
                draftTitle = updated.fields.title
                base.fields.title = updated.fields.title
            }
            if draftDescription == (base.description ?? "") {
                draftDescription = updated.description ?? ""
                base.description = updated.description
            }
            if draftStateId == base.fields.state.id {
                draftStateId = updated.fields.state.id
                base.fields.state = updated.fields.state
            }
            if draftAssigneeId == base.fields.assignee?.userId {
                draftAssigneeId = updated.fields.assignee?.userId
                base.fields.assignee = updated.fields.assignee
            }
            editBase = base
        }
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
        let generation = accessGeneration
        switch error {
        case .staleVersion(let providedLatest):
            let reloaded: IssueDetail?
            if let providedLatest {
                reloaded = providedLatest
            } else {
                do {
                    reloaded = try await service.readIssue(id: issueId)
                } catch let error as IssueServiceError {
                    if routeRevocation(error) { return }
                    guard generation == accessGeneration else { return }
                    if handleAccessLossIfNeeded(error) { return }
                    reloaded = nil
                } catch {
                    reloaded = nil
                }
            }
            guard generation == accessGeneration else { return }
            if let reloaded {
                if isEditing, let base = editBase {
                    reconcileDrafts(base: base, latest: reloaded)
                }
                detail = reloaded
                if syncNonEditingFields && !isEditing {
                    syncDraftsFromDetail(reloaded)
                }
                onIssueUpdated?(reloaded)
            }
            if reloaded != nil {
                staleVersionNotice = requiresConflictResolution
                    ? "The same fields changed elsewhere. Review them before keeping your changes."
                    : "This issue was updated elsewhere. Reloaded the latest version while keeping your unsent text."
            } else {
                staleVersionNotice = "Couldn't reload the latest issue. Your unsent text is still here."
            }
        case .failure(let failure):
            if handleAccessLossIfNeeded(error) { return }
            writeErrorMessage = failure.screenMessage
        case .notFound:
            if handleAccessLossIfNeeded(error) { return }
            writeErrorMessage = "This issue could not be found."
        case .rejected(let message):
            writeErrorMessage = message
        }
    }

    private func handleAccessLossIfNeeded(_ error: IssueServiceError) -> Bool {
        switch error {
        case .failure(.forbidden):
            invalidateAccess(failure: .forbidden)
            onAccessLost?(.forbidden)
            return true
        case .failure(.notFound), .notFound:
            invalidateAccess(failure: .notFound)
            onAccessLost?(.notFound)
            return true
        default:
            return false
        }
    }

    private func syncDraftsFromDetail(_ source: IssueDetail) {
        draftTitle = source.fields.title
        draftDescription = source.description ?? ""
        draftStateId = source.fields.state.id
        draftAssigneeId = source.fields.assignee?.userId
    }

    private func reconcileDrafts(base: IssueDetail, latest: IssueDetail) {
        let titleChanged = draftTitle != base.fields.title
        let descriptionChanged = draftDescription != (base.description ?? "")
        let stateChanged = draftStateId != base.fields.state.id
        let assigneeChanged = draftAssigneeId != base.fields.assignee?.userId
        let titleConflict = titleChanged && latest.fields.title != base.fields.title && draftTitle != latest.fields.title
        let descriptionConflict = descriptionChanged && latest.description != base.description && draftDescription != (latest.description ?? "")
        requiresConflictResolution =
            titleConflict
            || descriptionConflict
            || (stateChanged && latest.fields.state.id != base.fields.state.id && draftStateId != latest.fields.state.id)
            || (assigneeChanged && latest.fields.assignee?.userId != base.fields.assignee?.userId && draftAssigneeId != latest.fields.assignee?.userId)
        conflictingServerTitle = titleConflict ? latest.fields.title : nil
        conflictingServerDescription = descriptionConflict ? (latest.description ?? "") : nil
        if !titleChanged { draftTitle = latest.fields.title }
        if !descriptionChanged { draftDescription = latest.description ?? "" }
        if !stateChanged { draftStateId = latest.fields.state.id }
        if !assigneeChanged { draftAssigneeId = latest.fields.assignee?.userId }
        editBase = latest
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

        if (failure == .network || failure == .offline) && detail != nil {
            status = .failed(.offline)
        } else if failure == .forbidden || failure == .notFound {
            invalidateAccess(failure: failure)
            onAccessLost?(failure)
        } else {
            detail = nil
            status = .failed(failure)
        }
    }
}
