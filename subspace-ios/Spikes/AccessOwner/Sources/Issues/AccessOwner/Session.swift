import Foundation
import Observation

/// Unsent text, keyed by issue. It outlives reloads, access changes and refused writes, and
/// goes only with the paired session (REQ-09) or when the server confirms it was sent.
@MainActor
@Observable
public final class DraftStore {
    public struct IssueDraft: Equatable, Sendable {
        public var title: String?
        public var description: String?

        public init(title: String? = nil, description: String? = nil) {
            self.title = title
            self.description = description
        }
    }

    public private(set) var issues: [String: IssueDraft] = [:]
    public var newIssueTitle = ""

    public init() {}

    public subscript(id: String) -> IssueDraft? {
        get { issues[id] }
        set { issues[id] = newValue }
    }

    /// Clears the fields the server confirmed, keeping anything typed since they were sent.
    func settle(_ id: String, submitted: IssueDraft) {
        guard var draft = issues[id] else { return }
        if draft.title == submitted.title { draft.title = nil }
        if draft.description == submitted.description { draft.description = nil }
        issues[id] = draft.title == nil && draft.description == nil ? nil : draft
    }

    func removeAll() {
        issues.removeAll()
        newIssueTitle = ""
    }
}

/// Everything created for one confirmed identity. Shutting it down stops it as a unit.
@MainActor
public final class PairedSession {
    public let id = UUID()
    public let identity: String
    public let drafts = DraftStore()
    public let issues: IssuesStore

    init(
        identity: String,
        service: any IssuesService,
        debounce: Duration,
        reportRevoked: @escaping @MainActor () -> Void
    ) {
        self.identity = identity
        issues = IssuesStore(service: service, drafts: drafts, debounce: debounce, onRevoked: reportRevoked)
    }

    func shutdown(_ reason: IssueFailure?) {
        issues.end(reason)
        drafts.removeAll()
    }
}

/// The one owner of the paired identity. `RootView` would switch on `state` and give the paired
/// shell `.id(session.id)`, so a replaced session's views and stores are discarded together.
@MainActor
@Observable
public final class AppSession {
    public enum State {
        case unpaired
        case paired(PairedSession)
    }

    public private(set) var state: State = .unpaired
    @ObservationIgnored private let makeService: (String) -> any IssuesService
    @ObservationIgnored private let debounce: Duration

    public init(debounce: Duration = .milliseconds(250), makeService: @escaping (String) -> any IssuesService) {
        self.debounce = debounce
        self.makeService = makeService
    }

    public var paired: PairedSession? {
        if case .paired(let session) = state { return session }
        return nil
    }

    /// The only place the identity changes: pairing, replacement, revocation, unpair.
    public func identityChanged(_ identity: String?, reason: IssueFailure? = nil) {
        if let current = paired {
            guard current.identity != identity else { return }
            current.shutdown(reason)
        }
        guard let identity else {
            state = .unpaired
            return
        }
        state = .paired(PairedSession(
            identity: identity,
            service: makeService(identity),
            debounce: debounce,
            reportRevoked: { [weak self] in
                // In the app this runs the identity check, which decides whether to wipe.
                self?.identityChanged(nil, reason: .deviceRevoked)
            }
        ))
    }
}
