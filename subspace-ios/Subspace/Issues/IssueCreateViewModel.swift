import Foundation
import Observation

@MainActor
@Observable
public final class IssueCreateViewModel {
    public let service: any IssuesService
    public let projects: [IssueProject]
    public var selectedProjectId: String
    public var title: String = ""
    public var description: String = ""
    public private(set) var isSubmitting: Bool = false
    public private(set) var errorMessage: String?
    private var isRevoked = false
    private var submitTask: Task<IssueDetail, Error>?
    private let onDeviceRevoked: () -> Void
    private let onAccountForbidden: () -> Void

    public init(
        service: any IssuesService,
        projects: [IssueProject],
        defaultProjectScope: IssueProjectScope = .allProjects,
        onDeviceRevoked: @escaping () -> Void = {},
        onAccountForbidden: @escaping () -> Void = {}
    ) {
        let editable = projects.filter(\.isEditable)
        self.service = service
        self.onDeviceRevoked = onDeviceRevoked
        self.onAccountForbidden = onAccountForbidden
        self.projects = editable
        if case .project(let key) = defaultProjectScope,
            let matched = editable.first(where: { $0.key == key })
        {
            self.selectedProjectId = matched.id
        } else {
            self.selectedProjectId = editable.first?.id ?? ""
        }
    }

    public var canSubmit: Bool {
        !isSubmitting
            && !isRevoked
            && !selectedProjectId.isEmpty
            && !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    public func cancel() {
        submitTask?.cancel()
        submitTask = nil
    }

    public func submit() async -> IssueDetail? {
        guard !isRevoked else { return nil }
        guard !selectedProjectId.isEmpty else {
            errorMessage = "Choose an active project."
            return nil
        }

        let validatedTitle: String
        switch IssueWriteValidation.validateTitle(title) {
        case .success(let trimmed):
            validatedTitle = trimmed
        case .failure(let message):
            errorMessage = message
            return nil
        }

        if let descriptionError = IssueWriteValidation.validateDescription(description) {
            errorMessage = descriptionError
            return nil
        }

        isSubmitting = true
        errorMessage = nil
        defer { isSubmitting = false }

        let trimmedDescription = description.trimmingCharacters(in: .whitespacesAndNewlines)
        let request = IssueCreateRequest(
            projectId: selectedProjectId,
            title: validatedTitle,
            description: trimmedDescription.isEmpty ? nil : description
        )

        let task = Task { [service] in
            try await service.createIssue(request)
        }
        submitTask = task
        defer { submitTask = nil }

        do {
            return try await task.value
        } catch is CancellationError {
            return nil
        } catch let error as IssueServiceError {
            switch error {
            case .failure(.deviceRevoked):
                isRevoked = true
                onDeviceRevoked()
            case .failure(.forbidden):
                isRevoked = true
                onAccountForbidden()
            case .failure(let failure):
                errorMessage = failure.screenMessage
            case .rejected(let message):
                errorMessage = message
            case .notFound, .staleVersion:
                errorMessage = "Couldn't create issue. Try again."
            }
            return nil
        } catch {
            errorMessage = "Couldn't create issue. Try again."
            return nil
        }
    }
}
