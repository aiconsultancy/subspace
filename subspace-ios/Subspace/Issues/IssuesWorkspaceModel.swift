import Foundation

/// Issues for one paired session: the store the list and Quick Jump read, and the view models
/// the detail and create screens still use until they read the store too. It holds the service,
/// so no view does.
@MainActor
final class IssuesWorkspaceModel {
    let store: IssuesStore
    private let service: any IssuesService
    private let reportRevoked: @MainActor () -> Void
    private var details: [String: IssueDetailViewModel] = [:]
    private weak var creating: IssueCreateViewModel?

    init(
        service: any IssuesService,
        debounce: Duration = .milliseconds(250),
        reportRevoked: @escaping @MainActor () -> Void = {}
    ) {
        self.service = service
        self.reportRevoked = reportRevoked
        store = IssuesStore(service: service, drafts: DraftStore(), debounce: debounce, onRevoked: reportRevoked)
    }

    /// The detail view model for an issue, kept so that resizing Split View or Stage Manager
    /// keeps its unsent text. Its confirmed changes and refusals reach the list by a reread.
    func detailModel(for id: String) -> IssueDetailViewModel {
        let catalogue = store.snapshot.catalogue
        if let existing = details[id] {
            existing.projects = catalogue?.projects ?? []
            existing.assignees = catalogue?.assignees ?? []
            return existing
        }
        let model = IssueDetailViewModel(
            issueId: id,
            service: service,
            initialDetail: store.snapshot.details[id],
            projects: catalogue?.projects ?? [],
            assignees: catalogue?.assignees ?? []
        )
        model.onIssueUpdated = { [weak self] updated in
            guard let store = self?.store,
                  updated.fields.version > (store.snapshot.rows.first { $0.id == id }?.version ?? .max)
            else { return }
            Task { await store.open(id) }
        }
        model.onAccessLost = { [weak self] _ in
            self?.details[id] = nil
            guard let store = self?.store else { return }
            Task { await store.open(id) }
        }
        model.onDeviceRevoked = reportRevoked
        details[id] = model
        return model
    }

    func makeCreateModel(defaultProjectScope: IssueProjectScope) -> IssueCreateViewModel {
        let model = IssueCreateViewModel(
            service: service,
            projects: store.snapshot.editableProjects,
            defaultProjectScope: defaultProjectScope,
            onDeviceRevoked: reportRevoked,
            onAccountForbidden: { [store] in Task { await store.reload() } }
        )
        creating = model
        return model
    }

    /// The paired session is over: nothing made for it sends another request.
    func end() {
        store.end()
        creating?.cancel()
        for model in details.values { model.invalidateForRevocation() }
        details.removeAll()
    }
}
