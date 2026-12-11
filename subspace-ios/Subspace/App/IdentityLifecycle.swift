import SwiftUI

/// Routes the moments that check the confirmed identity (REQ-09): launch, a return to the
/// foreground and a restored storage read. Channels starts from the stored identity before the
/// check, and follows every check's result at once, so a wipe stops it even while the scene is
/// in the background.
@MainActor
struct IdentityLifecycle {
    let pairingModel: PairingModel
    let liveChannels: LiveChannels?

    init(pairingModel: PairingModel, liveChannels: LiveChannels?) {
        self.pairingModel = pairingModel
        self.liveChannels = liveChannels
        pairingModel.onIdentityCheckFinished = { [weak pairingModel] in
            guard let pairingModel else { return }
            liveChannels?.update(identity: pairingModel.confirmedIdentity)
        }
    }

    func launch() async {
        syncChannels()
        await pairingModel.restoreOnLaunch()
    }

    /// Follows the confirmed identity, starting Channels for it or stopping it once it is gone.
    func syncChannels() {
        liveChannels?.update(identity: pairingModel.confirmedIdentity)
    }

    /// Channels follows the phase at once. A return to the foreground also runs the identity
    /// check, which may still wipe the identity and stop Channels when it answers.
    @discardableResult
    func scenePhaseChanged(_ phase: ScenePhase, returnedToForeground: Bool) -> Task<Void, Never>? {
        liveChannels?.scenePhaseChanged(phase)
        guard returnedToForeground else { return nil }
        return Task { await pairingModel.checkConfirmedIdentity() }
    }
}
