import Foundation
import Observation

/// Dual-clock expiry deadline (task 09): ends at whichever comes first of a monotonic deadline
/// (which keeps running through sleep) and a wall-clock deadline, both set from the time left.
struct PairingExpiryDeadline: Equatable, Sendable {
    let wallDeadline: Date
    let monotonicDeadline: Duration

    init(
        expiresAt: Date,
        referenceNow: Date,
        wallNow: Date,
        monotonicNow: Duration
    ) {
        let remainingSeconds = max(0, expiresAt.timeIntervalSince(referenceNow))
        self.wallDeadline = wallNow.addingTimeInterval(remainingSeconds)
        self.monotonicDeadline = monotonicNow + Self.duration(from: remainingSeconds)
    }

    func remainingSeconds(wallNow: Date, monotonicNow: Duration) -> TimeInterval {
        let wallRemaining = max(0, wallDeadline.timeIntervalSince(wallNow))
        let monotonicRemaining = max(0, Self.seconds(from: monotonicDeadline - monotonicNow))
        return min(wallRemaining, monotonicRemaining)
    }

    func isExpired(wallNow: Date, monotonicNow: Duration) -> Bool {
        remainingSeconds(wallNow: wallNow, monotonicNow: monotonicNow) <= 0
    }

    private static func duration(from seconds: TimeInterval) -> Duration {
        let whole = Int64(seconds.rounded(.towardZero))
        let fractional = seconds - TimeInterval(whole)
        let attoseconds = Int64((fractional * 1_000_000_000_000_000_000).rounded())
        return Duration(secondsComponent: whole, attosecondsComponent: attoseconds)
    }

    private static func seconds(from duration: Duration) -> TimeInterval {
        let components = duration.components
        return TimeInterval(components.seconds) + (TimeInterval(components.attoseconds) / 1e18)
    }
}

/// User-facing banner shown on the pairing screen.
struct PairingNotice: Equatable, Sendable {
    enum Kind: Equatable, Sendable {
        case info
        case error
    }

    let kind: Kind
    let message: String
}

/// Observable state of the pairing lifecycle (REQ-04, REQ-09).
enum PairingState: Equatable, Sendable {
    case unpaired(notice: PairingNotice?)
    case fetchingProfile(api: String, expiryDeadline: PairingExpiryDeadline)
    case confirming(pending: PendingPairingIdentity, statusMessage: String)
    case unresolved(
        pending: PendingPairingIdentity,
        message: String,
        certificateErrorMessage: String?
    )
    case inviteUnusable(message: String)
    case paired(ConfirmedPairingIdentity)
}

/// Testable state machine coordinating pairing, pending-redemption recovery, revocation, and unpair.
@MainActor
@Observable
final class PairingModel {
    static let expirySkewAllowanceSeconds: TimeInterval = 5 * 60
    static let sharedBudgetDuration: Duration = .seconds(15 * 60)
    static let administratorRecoveryText = "If pairing still cannot be confirmed, ask an administrator to confirm that the original invite can no longer be redeemed and that this pending device is not active before trying a new link."

    private let service: any PairingService
    private let store: any PairingIdentityStore
    private let wallClock: any WallClock
    private let monotonicClock: any MonotonicClock
    private let sleeper: any RetrySleeper
    private let pasteboard: any PasteboardReading
    private let deviceLabelProvider: any DeviceLabelProviding

    private(set) var state: PairingState = .unpaired(notice: nil)
    private(set) var transientBanner: PairingNotice?
    private(set) var pendingReplacementLink: ParsedPairingLink?
    private(set) var isUnpairing = false
    private(set) var lastUnpairOutcome: UnpairOutcome?

    private var activeTask: Task<Void, Never>?
    private var isReconciling = false

    var isPaired: Bool {
        if case .paired = state { return true }
        return false
    }

    var confirmedIdentity: ConfirmedPairingIdentity? {
        if case .paired(let identity) = state { return identity }
        return nil
    }

    var pendingIdentity: PendingPairingIdentity? {
        switch state {
        case .confirming(let pending, _), .unresolved(let pending, _, _):
            return pending
        default:
            return nil
        }
    }

    init(
        service: any PairingService,
        store: any PairingIdentityStore,
        wallClock: any WallClock = SystemWallClock(),
        monotonicClock: any MonotonicClock = ContinuousMonotonicClock(),
        sleeper: any RetrySleeper = ContinuousRetrySleeper(),
        pasteboard: any PasteboardReading = SystemPasteboardReader(),
        deviceLabelProvider: any DeviceLabelProviding = SystemDeviceLabelProvider()
    ) {
        self.service = service
        self.store = store
        self.wallClock = wallClock
        self.monotonicClock = monotonicClock
        self.sleeper = sleeper
        self.pasteboard = pasteboard
        self.deviceLabelProvider = deviceLabelProvider

        loadInitialStateSync()
    }

    /// Loads stored state and resumes any pending redemption with a fresh 15-minute budget on launch.
    func restoreOnLaunch() async {
        loadInitialStateSync()
        if case .confirming(let pending, _) = state {
            await reconcilePendingIdentity(pending)
        }
    }

    /// Reads the pasteboard through the injected service and opens the link if present.
    func pasteLinkFromClipboard() async {
        guard let raw = pasteboard.readString()?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty
        else {
            setUnpairedOrBannerNotice(
                PairingNotice(kind: .info, message: "Your clipboard does not contain a pairing link.")
            )
            return
        }
        await openLink(raw)
    }

    /// Opens a `subspace://pair#…` link from the camera, in-app scanner, or Paste link.
    func openLink(_ rawLink: String) async {
        transientBanner = nil

        // While a pending identity is unresolved, a new link never overwrites it (REQ-04).
        if let existingPending = (try? store.loadPendingIdentity()) ?? pendingIdentity {
            transientBanner = PairingNotice(
                kind: .info,
                message: "Pairing is still confirming for \(existingPending.api). A new link cannot replace it until this attempt is resolved."
            )
            return
        }

        let parsed: ParsedPairingLink
        do {
            parsed = try service.parseLink(rawLink)
        } catch {
            setUnpairedOrBannerNotice(PairingNotice(kind: .error, message: error.userMessage))
            return
        }

        // Task 09: links that carry a Headscale key are refused until task 10.
        if parsed.hasHeadscaleKey {
            setUnpairedOrBannerNotice(
                PairingNotice(
                    kind: .error,
                    message: "Links that configure the embedded network are not supported yet. Use a sign-in invite while connected to your private network."
                )
            )
            return
        }

        // REQ-04: refuse an expired link before any request (device clock > 5 minutes past exp).
        let now = wallClock.now()
        if isExpiredPastAllowance(expiresAt: parsed.expiresAt, referenceTime: now) {
            setUnpairedOrBannerNotice(
                PairingNotice(
                    kind: .error,
                    message: "This pairing link has expired. Request a new link from Desktop and try again."
                )
            )
            return
        }

        // Confirm before replacing an existing paired identity.
        if case .paired = state {
            pendingReplacementLink = parsed
            return
        }

        await startPairing(with: parsed)
    }

    /// Confirms replacing the currently paired identity with the pending replacement link.
    func confirmReplaceExistingIdentity() async {
        guard let link = pendingReplacementLink else { return }
        pendingReplacementLink = nil
        await startPairing(with: link)
    }

    func cancelReplaceExistingIdentity() {
        pendingReplacementLink = nil
    }

    /// Starts a fresh 15-minute monotonic budget and resumes reconciling the pending identity (REQ-04).
    func checkAgain() async {
        transientBanner = nil
        guard let pending = (try? store.loadPendingIdentity()) ?? pendingIdentity else {
            return
        }
        await reconcilePendingIdentity(pending)
    }

    /// Wipes identity and local pairing state on a definitive `device-revoked` refusal (REQ-09).
    func handleDeviceRevoked() async {
        activeTask?.cancel()
        activeTask = nil
        pendingReplacementLink = nil
        transientBanner = nil

        await deleteAllStoredKeys()
        try? store.wipeAll()

        state = .unpaired(
            notice: PairingNotice(
                kind: .error,
                message: "This device has been revoked. Pair again with a new invite link to continue."
            )
        )
    }

    /// Asks the API to revoke the device when reachable, then wipes local state either way (REQ-09).
    @discardableResult
    func unpair() async -> UnpairOutcome {
        isUnpairing = true
        defer { isUnpairing = false }

        activeTask?.cancel()
        activeTask = nil
        pendingReplacementLink = nil
        transientBanner = nil

        var outcome: UnpairOutcome = .unreachable
        if let confirmed = (try? store.loadConfirmedIdentity()) ?? confirmedIdentity {
            outcome = await service.unpairDevice(
                api: confirmed.api,
                trustMode: confirmed.trustMode,
                deviceKey: confirmed.deviceKey,
                tokenProfile: confirmed.tokenProfile
            )
        }

        await deleteAllStoredKeys()
        try? store.wipeAll()
        lastUnpairOutcome = outcome

        let message: String
        switch outcome {
        case .revokedOnServer:
            message = "This device has been unpaired."
        case .unreachable:
            message = "This device's data was removed, but the deployment could not be reached. Revoke this device from Desktop when you can."
        }
        state = .unpaired(notice: PairingNotice(kind: .info, message: message))
        return outcome
    }

    func dismissTransientBanner() {
        transientBanner = nil
    }

    // MARK: - Private pairing flow

    private func loadInitialStateSync() {
        if let pending = try? store.loadPendingIdentity() {
            state = .confirming(
                pending: pending,
                statusMessage: "Confirming pairing with \(pending.api)…"
            )
            return
        }
        if let confirmed = try? store.loadConfirmedIdentity() {
            state = .paired(confirmed)
            return
        }
        state = .unpaired(notice: nil)
    }

    private func startPairing(with link: ParsedPairingLink) async {
        let initialDeadline = PairingExpiryDeadline(
            expiresAt: link.expiresAt,
            referenceNow: wallClock.now(),
            wallNow: wallClock.now(),
            monotonicNow: monotonicClock.now()
        )
        state = .fetchingProfile(api: link.api, expiryDeadline: initialDeadline)

        let profileOutcome = await service.fetchTokenProfile(api: link.api, trustMode: link.trustMode)

        switch profileOutcome {
        case .success(let tokenProfile, let apiDate):
            // Update the expiry display deadline using API Date when readable, else device clock.
            let referenceNow = apiDate ?? wallClock.now()
            let updatedDeadline = PairingExpiryDeadline(
                expiresAt: link.expiresAt,
                referenceNow: referenceNow,
                wallNow: wallClock.now(),
                monotonicNow: monotonicClock.now()
            )
            state = .fetchingProfile(api: link.api, expiryDeadline: updatedDeadline)

            // REQ-04: before redeeming, check again against API Date (or device clock if missing).
            if isExpiredPastAllowance(expiresAt: link.expiresAt, referenceTime: referenceNow) {
                restoreOrFailUnpaired(
                    PairingNotice(
                        kind: .error,
                        message: "This pairing link has expired. Request a new link from Desktop and try again."
                    )
                )
                return
            }

            let deviceKey: DeviceKeyMaterial
            do {
                deviceKey = try await service.createOrLoadDeviceKey(existingReference: nil)
            } catch {
                restoreOrFailUnpaired(
                    PairingNotice(
                        kind: .error,
                        message: "Could not create a device key in secure storage."
                    )
                )
                return
            }

            let pending = PendingPairingIdentity(
                api: link.api,
                caFingerprint: link.caFingerprint,
                expiresAtUnixSeconds: link.expiresAtUnixSeconds,
                deviceKey: deviceKey,
                tokenProfile: tokenProfile,
                deviceLabel: deviceLabelProvider.deviceLabel(),
                inviteRefusedAsUnusable: false,
                redemptionSettled: false
            )

            // REQ-04: store the pending identity BEFORE redeeming.
            do {
                try store.savePendingIdentity(pending, inviteSecret: link.secrets)
            } catch {
                await service.deleteDeviceKey(reference: deviceKey.keyReference)
                restoreOrFailUnpaired(
                    PairingNotice(
                        kind: .error,
                        message: "Could not save the pending device identity to secure storage."
                    )
                )
                return
            }

            await reconcilePendingIdentity(pending, initialServerDate: apiDate)

        case .certificateError(let certError):
            // REQ-02: stop before any credential is sent.
            restoreOrFailUnpaired(
                PairingNotice(
                    kind: .error,
                    message: certError.userMessage(for: link.trustMode)
                )
            )

        case .deviceRevoked:
            await handleDeviceRevoked()

        case .inviteUnusable:
            restoreOrFailUnpaired(
                PairingNotice(
                    kind: .error,
                    message: "This invite can no longer be used."
                )
            )

        case .definiteRefusal(let statusCode, _, _):
            let message = statusCode == 404
                ? "This deployment does not support device pairing."
                : "Could not start pairing with the deployment (HTTP \(statusCode))."
            restoreOrFailUnpaired(PairingNotice(kind: .error, message: message))

        case .unknown:
            restoreOrFailUnpaired(
                PairingNotice(
                    kind: .error,
                    message: "Could not reach \(link.api). Check your network connection and try again."
                )
            )
        }
    }

    private func reconcilePendingIdentity(
        _ initialPending: PendingPairingIdentity,
        initialServerDate: Date? = nil
    ) async {
        guard !isReconciling else { return }
        isReconciling = true
        defer { isReconciling = false }

        var pending = initialPending
        var latestServerDate = initialServerDate
        let budgetStart = monotonicClock.now()
        let budgetDeadline = budgetStart + Self.sharedBudgetDuration
        var retryAttempt = 0

        state = .confirming(
            pending: pending,
            statusMessage: "Confirming pairing with \(pending.api)…"
        )

        while !Task.isCancelled {
            // Check whether the invite still needs redemption.
            if !pending.redemptionSettled, let inviteSecret = try? store.loadPendingInviteSecret() {
                let redeemOutcome = await service.redeemInvite(
                    api: pending.api,
                    trustMode: pending.trustMode,
                    secrets: inviteSecret,
                    deviceKey: pending.deviceKey,
                    deviceLabel: pending.deviceLabel
                )

                switch redeemOutcome {
                case .success(_, let apiDate):
                    latestServerDate = apiDate ?? latestServerDate
                    pending.redemptionSettled = true
                    try? store.deletePendingInviteSecret()
                    try? store.savePendingIdentity(pending, inviteSecret: nil)
                    state = .confirming(
                        pending: pending,
                        statusMessage: "Confirming device identity with \(pending.api)…"
                    )

                case .inviteUnusable(let apiDate):
                    // REQ-04: pairing-invite-unusable settles the invite, not the device.
                    latestServerDate = apiDate ?? latestServerDate
                    pending.inviteRefusedAsUnusable = true
                    pending.redemptionSettled = true
                    try? store.deletePendingInviteSecret()
                    try? store.savePendingIdentity(pending, inviteSecret: nil)
                    state = .confirming(
                        pending: pending,
                        statusMessage: "Checking whether this device was already paired…"
                    )

                case .definiteRefusal(_, _, let apiDate):
                    // REQ-04: any other definite answer (e.g. 400 or 409) does not discard the
                    // pending key; continue by confirming with GET /api/v1/me within the budget.
                    latestServerDate = apiDate ?? latestServerDate
                    pending.redemptionSettled = true
                    try? store.savePendingIdentity(pending, inviteSecret: nil)
                    state = .confirming(
                        pending: pending,
                        statusMessage: "Confirming device identity with \(pending.api)…"
                    )

                case .deviceRevoked:
                    await handleDeviceRevoked()
                    return

                case .certificateError(let certError):
                    let message = certError.userMessage(for: pending.trustMode)
                    state = .unresolved(
                        pending: pending,
                        message: message,
                        certificateErrorMessage: message
                    )
                    return

                case .unknown(let apiDate):
                    latestServerDate = apiDate ?? latestServerDate
                    // Response may have been lost after commit: check with a freshly signed /me.
                    let checkResult = await performConfirmStep(
                        pending: pending,
                        serverDate: latestServerDate
                    )
                    switch checkResult {
                    case .confirmed, .revoked, .unlockedNewLink, .certificateFailure:
                        return
                    case .continueRetrying(let updatedDate):
                        latestServerDate = updatedDate ?? latestServerDate
                    }

                    if !(await sleepWithinBudget(attempt: retryAttempt, deadline: budgetDeadline)) {
                        enterUnresolved(pending: pending)
                        return
                    }
                    retryAttempt += 1
                    continue
                }
            }

            // Confirm with a freshly signed GET /api/v1/me.
            let confirmResult = await performConfirmStep(
                pending: pending,
                serverDate: latestServerDate
            )
            switch confirmResult {
            case .confirmed, .revoked, .unlockedNewLink, .certificateFailure:
                return
            case .continueRetrying(let updatedDate):
                latestServerDate = updatedDate ?? latestServerDate
            }

            if !(await sleepWithinBudget(attempt: retryAttempt, deadline: budgetDeadline)) {
                enterUnresolved(pending: pending)
                return
            }
            retryAttempt += 1
        }
    }

    private enum ConfirmStepResult {
        case confirmed
        case revoked
        case unlockedNewLink
        case certificateFailure
        case continueRetrying(apiDate: Date?)
    }

    private func performConfirmStep(
        pending: PendingPairingIdentity,
        serverDate: Date?
    ) async -> ConfirmStepResult {
        let confirmOutcome = await service.confirmIdentity(
            api: pending.api,
            trustMode: pending.trustMode,
            deviceKey: pending.deviceKey,
            tokenProfile: pending.tokenProfile,
            serverDate: serverDate
        )

        switch confirmOutcome {
        case .success(let member, _):
            let confirmed = ConfirmedPairingIdentity(
                api: pending.api,
                caFingerprint: pending.caFingerprint,
                deviceKey: pending.deviceKey,
                tokenProfile: pending.tokenProfile,
                member: member,
                pairedAt: wallClock.now()
            )
            let previousConfirmed = try? store.loadConfirmedIdentity()
            try? store.saveConfirmedIdentity(confirmed)
            try? store.deletePendingIdentity()

            // REQ-04: delete any previously abandoned pending keys only once a later pairing is confirmed.
            if let abandonedRefs = try? store.loadAbandonedKeyReferences() {
                for reference in abandonedRefs where reference != confirmed.deviceKey.keyReference {
                    await service.deleteDeviceKey(reference: reference)
                }
                try? store.clearAbandonedKeyReferences()
            }
            if let previous = previousConfirmed,
               previous.deviceKey.keyReference != confirmed.deviceKey.keyReference
            {
                await service.deleteDeviceKey(reference: previous.deviceKey.keyReference)
            }

            state = .paired(confirmed)
            return .confirmed

        case .deviceRevoked:
            await handleDeviceRevoked()
            return .revoked

        case .definiteRefusal(let statusCode, _, let apiDate):
            if statusCode == 401 && pending.inviteRefusedAsUnusable {
                // REQ-04: invite refused as unusable AND fresh /me returned 401 -> unlock new link.
                // Keep the abandoned pending key until a later pairing is confirmed.
                try? store.addAbandonedKeyReference(pending.deviceKey.keyReference)
                try? store.deletePendingIdentity()
                state = .inviteUnusable(
                    message: "This invite can no longer be used. Request a new pairing link from Desktop and try again."
                )
                return .unlockedNewLink
            }
            // A /me 401 alone (without inviteUnusable) or other refusal never unlocks a replacement link.
            return .continueRetrying(apiDate: apiDate)

        case .certificateError(let certError):
            let message = certError.userMessage(for: pending.trustMode)
            state = .unresolved(
                pending: pending,
                message: message,
                certificateErrorMessage: message
            )
            return .certificateFailure

        case .inviteUnusable(let apiDate):
            return .continueRetrying(apiDate: apiDate)

        case .unknown(let apiDate):
            return .continueRetrying(apiDate: apiDate)
        }
    }

    private func enterUnresolved(pending: PendingPairingIdentity) {
        state = .unresolved(
            pending: pending,
            message: "Could not confirm pairing yet. Your pending device identity has been kept safely.",
            certificateErrorMessage: nil
        )
    }

    private func sleepWithinBudget(attempt: Int, deadline: Duration) async -> Bool {
        let now = monotonicClock.now()
        guard now < deadline else { return false }

        let remaining = deadline - now
        let backoffSeconds = min(15, 1 << min(attempt, 4))
        let requested = Duration.seconds(backoffSeconds)
        let delay = requested < remaining ? requested : remaining

        do {
            try await sleeper.sleep(for: delay)
        } catch {
            return false
        }
        return monotonicClock.now() < deadline
    }

    private func isExpiredPastAllowance(expiresAt: Date, referenceTime: Date) -> Bool {
        referenceTime.timeIntervalSince(expiresAt) > Self.expirySkewAllowanceSeconds
    }

    private func restoreOrFailUnpaired(_ notice: PairingNotice) {
        if let confirmed = try? store.loadConfirmedIdentity() {
            state = .paired(confirmed)
            transientBanner = notice
        } else {
            state = .unpaired(notice: notice)
        }
    }

    private func setUnpairedOrBannerNotice(_ notice: PairingNotice) {
        if case .paired = state {
            transientBanner = notice
        } else {
            state = .unpaired(notice: notice)
        }
    }

    private func deleteAllStoredKeys() async {
        var references = Set<String>()
        if let confirmed = try? store.loadConfirmedIdentity() {
            references.insert(confirmed.deviceKey.keyReference)
        }
        if let pending = try? store.loadPendingIdentity() {
            references.insert(pending.deviceKey.keyReference)
        }
        if let abandoned = try? store.loadAbandonedKeyReferences() {
            references.formUnion(abandoned)
        }
        for reference in references {
            await service.deleteDeviceKey(reference: reference)
        }
    }
}
