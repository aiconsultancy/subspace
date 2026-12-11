import Foundation

/// Routes the moments that check the confirmed identity (REQ-09): launch, a return to the
/// foreground and a restored storage read. Channels starts from the stored identity before the
/// check, so a stalled API cannot hold it back.
@MainActor
struct IdentityLifecycle {
    let pairingModel: PairingModel
    let liveChannels: LiveChannels?

    func launch() async {
        syncChannels()
        await pairingModel.restoreOnLaunch()
    }

    /// Follows the confirmed identity, starting Channels for it or stopping it once it is gone.
    func syncChannels() {
        liveChannels?.update(identity: pairingModel.confirmedIdentity)
    }

    @discardableResult
    func foregroundReturned() -> Task<Void, Never> {
        Task { await pairingModel.checkConfirmedIdentity() }
    }
}
