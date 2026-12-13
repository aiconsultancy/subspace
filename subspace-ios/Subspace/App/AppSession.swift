import Observation
import SwiftUI

/// Everything made for one confirmed identity. `AppSession` makes it when the identity appears
/// and shuts it down as a unit when the identity goes or is replaced.
@MainActor
final class PairedSession {
    let id: UUID
    let identity: ConfirmedPairingIdentity
    /// Channels over the Rust core; `nil` in fixture mode.
    let channels: LiveChannels?
    /// Issues, when a service for them exists; the live build still shows the placeholder.
    let issues: IssuesStore?

    init(
        id: UUID,
        identity: ConfirmedPairingIdentity,
        active: Bool,
        channels: LiveChannels.Dependencies?,
        issues: (any IssuesService)? = nil,
        reportRevoked: @escaping @MainActor () -> Void
    ) {
        self.id = id
        self.identity = identity
        self.channels = channels.map {
            LiveChannels(identity: identity, active: active, dependencies: $0, reportRevoked: reportRevoked)
        }
        self.issues = issues.map { IssuesStore(service: $0, drafts: DraftStore(), onRevoked: reportRevoked) }
        self.issues?.setForeground(active)
    }

    /// The scene moved. Channels and Issues follow it whatever screen shows: only the background
    /// ends their connections, and only a return to active restores them.
    func scenePhaseChanged(_ phase: ScenePhase) {
        channels?.scenePhaseChanged(phase)
        switch phase {
        case .active: issues?.setForeground(true)
        case .background: issues?.setForeground(false)
        default: break
        }
    }

    func shutdown() {
        channels?.shutdown()
        issues?.end()
    }
}

/// The one owner of the paired identity (REQ-09). It follows `PairingModel`'s confirmed identity
/// on every state change, so a wipe ends the paired session before the model's next `await`.
/// A service that hears of a revocation reports here, and that only runs the identity check:
/// the decision to wipe stays in `PairingModel`.
@MainActor
@Observable
final class AppSession {
    enum State {
        case unpaired
        case paired(PairedSession)
    }

    private(set) var state: State = .unpaired
    let pairingModel: PairingModel
    @ObservationIgnored private let channels: LiveChannels.Dependencies?
    /// Tracked while unpaired too, so a session made after a return to the foreground connects.
    @ObservationIgnored private var active = true

    init(pairingModel: PairingModel, channels: LiveChannels.Dependencies?) {
        self.pairingModel = pairingModel
        self.channels = channels
        pairingModel.onStateChanged = { [weak self] in self?.followIdentity() }
        followIdentity()
    }

    var paired: PairedSession? {
        if case .paired(let session) = state { return session }
        return nil
    }

    /// The launch check runs while the stored identity's session is already running.
    func launch() async {
        await pairingModel.restoreOnLaunch()
    }

    /// Channels follows the phase at once. A return to the foreground also runs the identity
    /// check, which may still end the session when it answers.
    @discardableResult
    func scenePhaseChanged(_ phase: ScenePhase, returnedToForeground: Bool) -> Task<Void, Never>? {
        switch phase {
        case .active: active = true
        case .background: active = false
        default: break
        }
        paired?.scenePhaseChanged(phase)
        guard returnedToForeground else { return nil }
        return Task { await pairingModel.checkConfirmedIdentity() }
    }

    private func followIdentity() {
        let identity = pairingModel.confirmedIdentity
        guard identity != paired?.identity else { return }
        paired?.shutdown()
        guard let identity else {
            state = .unpaired
            return
        }
        let id = UUID()
        state = .paired(PairedSession(id: id, identity: identity, active: active, channels: channels) { [weak self] in
            // A report from an ended session runs nothing.
            guard let self, paired?.id == id else { return }
            Task { await self.pairingModel.checkConfirmedIdentity() }
        })
    }
}
