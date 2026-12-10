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
    case cleanupFailed(message: String)
}

enum PairingLinkSource: Equatable, Sendable {
    case inApp
    case external
}

/// Testable state machine coordinating pairing, pending-redemption recovery, revocation, and unpair.
@MainActor
@Observable
final class PairingModel {
    static let expirySkewAllowanceSeconds: TimeInterval = 5 * 60
    static let sharedBudgetDuration: Duration = .seconds(15 * 60)
    static let systemTrustAdvice = "If the deployment uses a private root certificate, install it from your deployment's administrator, never from this failed connection. If you install it by hand, enable it under Settings › General › About › Certificate Trust Settings. A root installed by device management needs no separate trust step."
    static let expiredNotice = PairingNotice(
        kind: .error,
        message: "This pairing link has expired. Request a new link from Desktop and try again."
    )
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
    /// A link waiting for an in-app **Pair** tap: any link delivered from outside the app, and any
    /// link that would replace the paired identity.
    private(set) var linkAwaitingApproval: ParsedPairingLink?
    private(set) var isUnpairing = false

    private enum CleanupScope {
        /// Unpair: every key and record.
        case everything
        /// A concluded or revoked attempt: the pending record and the listed keys only.
        case pendingRecord
    }

    private struct PendingCleanup {
        let scope: CleanupScope
        var references: Set<String>
        let notice: PairingNotice?
        var inviteUnusable = false
        let advice: String
    }

    private var pendingCleanup: PendingCleanup?

    /// The one attempt allowed to change pairing state; reserved before its first `await`.
    private var activeAttempt: UUID?
    private var activeTask: Task<Void, Never>?

    var isAvailable: Bool { service.isAvailable }

    /// Seconds left on the link while its profile is fetched, ending on whichever of the
    /// monotonic and wall-clock deadlines comes first (task 09).
    func linkExpiryRemaining() -> TimeInterval? {
        guard case .fetchingProfile(_, let deadline) = state else { return nil }
        return deadline.remainingSeconds(wallNow: wallClock.now(), monotonicNow: monotonicClock.now())
    }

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

        if isAvailable {
            loadInitialStateSync()
        }
    }

    /// True while an attempt, an unpair, a pairing in flight or an unfinished cleanup owns the state.
    var isBusy: Bool {
        if activeAttempt != nil || isUnpairing {
            return true
        }
        switch state {
        case .fetchingProfile, .confirming, .cleanupFailed:
            return true
        default:
            return false
        }
    }

    /// Loads stored state and resumes any pending redemption with a fresh 15-minute budget on launch.
    func restoreOnLaunch() async {
        guard isAvailable, activeAttempt == nil, !isUnpairing, pendingCleanup == nil else { return }
        loadInitialStateSync()
        if case .confirming = state, let record = try? store.loadPendingRecord() {
            await startAttempt { model, token in
                await model.reconcilePendingRecord(record, token: token)
            }.value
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

    /// Opens a `subspace://pair#…` link from the camera (`.external`), the in-app scanner or
    /// Paste link (`.inApp`).
    func openLink(_ rawLink: String, source: PairingLinkSource = .inApp) async {
        guard isAvailable else { return }
        transientBanner = nil

        if pendingCleanup != nil {
            transientBanner = PairingNotice(
                kind: .info,
                message: "Finish removing this device's old pairing data before opening a new link."
            )
            return
        }
        // While a pending identity is unresolved, a new link never overwrites it (REQ-04).
        if let existingPending = (try? store.loadPendingIdentity()) ?? pendingIdentity {
            transientBanner = PairingNotice(
                kind: .info,
                message: "Pairing is still confirming for \(existingPending.api). A new link cannot replace it until this attempt is resolved."
            )
            return
        }
        if isBusy {
            transientBanner = PairingNotice(
                kind: .info,
                message: "Pairing is already in progress. Wait for it to finish before opening another link."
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
            setUnpairedOrBannerNotice(Self.expiredNotice)
            return
        }

        // A link from outside the app, or one that would replace the paired identity, shows its
        // destination and waits for the member to tap Pair or Replace.
        if replacesStoredIdentity || source == .external {
            linkAwaitingApproval = parsed
            return
        }

        await startAttempt { model, token in
            await model.startPairing(with: parsed, token: token)
        }.value
    }

    /// Starts pairing with a link the member approved. The view passes the link it showed, so the
    /// approval never depends on state that dismissing the prompt may already have cleared.
    @discardableResult
    func approveLink(_ link: ParsedPairingLink) -> Task<Void, Never>? {
        linkAwaitingApproval = nil
        transientBanner = nil
        guard !isBusy, (try? store.loadPendingIdentity()) == nil else {
            transientBanner = PairingNotice(
                kind: .info,
                message: "Pairing is already in progress. Wait for it to finish before opening another link."
            )
            return nil
        }
        return startAttempt { model, token in
            await model.startPairing(with: link, token: token)
        }
    }

    /// Whether pairing now would replace a confirmed identity in the store. Decided by the store,
    /// not the screen; an unreadable record counts as present so it is never replaced silently.
    var replacesStoredIdentity: Bool {
        do {
            return try store.loadConfirmedIdentity() != nil
        } catch {
            return true
        }
    }

    func dismissLinkApproval() {
        linkAwaitingApproval = nil
    }

    /// Starts a fresh 15-minute monotonic budget and resumes reconciling the pending identity (REQ-04).
    func checkAgain() async {
        transientBanner = nil
        guard activeAttempt == nil, !isUnpairing, pendingCleanup == nil else { return }
        guard let record = try? store.loadPendingRecord(), !isConcluded(record) else {
            // The attempt ended while stopped; show what the store now holds.
            if case .unresolved = state {
                restoreOrFailUnpaired(nil)
            }
            return
        }
        await startAttempt { model, token in
            await model.reconcilePendingRecord(record, token: token)
        }.value
    }

    /// A revocation while confirming concerns only the pending key (REQ-09). It never touches the
    /// confirmed identity, whose key is a different one, even when that identity cannot be read.
    private func handlePendingRevoked(_ pending: PendingPairingIdentity, token: UUID) async {
        linkAwaitingApproval = nil
        transientBanner = nil
        let message: String
        if let confirmed = try? store.loadConfirmedIdentity() {
            message = "The deployment refused the new pairing because that device was revoked. This device stays paired with \(confirmed.api)."
        } else {
            message = "This device has been revoked. Pair again with a new invite link to continue."
        }
        await runCleanup(
            PendingCleanup(
                scope: .pendingRecord,
                references: [pending.deviceKey.keyReference],
                notice: PairingNotice(kind: .error, message: message),
                advice: "The deployment revoked the device being paired."
            ),
            token: token
        )
    }

    /// Asks the API to revoke the device when reachable, then wipes local state either way (REQ-09).
    @discardableResult
    func unpair() async -> UnpairOutcome {
        isUnpairing = true
        defer { isUnpairing = false }

        stopActiveAttempt()
        linkAwaitingApproval = nil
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

        let message: String
        let advice: String
        switch outcome {
        case .revokedOnServer:
            message = "This device has been unpaired."
            advice = "The deployment revoked this device."
        case .unreachable:
            message = "This device's data was removed, but the deployment could not be reached. Revoke this device from Desktop when you can."
            advice = "The deployment could not be reached. Revoke this device from Desktop when you can."
        }
        await runCleanup(
            PendingCleanup(
                scope: .everything,
                references: [],
                notice: PairingNotice(kind: .info, message: message),
                advice: advice
            )
        )
        return outcome
    }

    /// Retries removing the keys and records that a revocation or Unpair could not remove.
    func retryCleanup() async {
        guard let cleanup = pendingCleanup, !isUnpairing else { return }
        isUnpairing = true
        defer { isUnpairing = false }
        await runCleanup(cleanup)
    }

    /// Deletes the cleanup's keys and records and checks that each deletion succeeded (REQ-09).
    /// Anything left behind keeps a retryable cleanup state instead of claiming success.
    /// An attempt's cleanup passes its token: once the attempt is stopped, the storage work still
    /// finishes but the state belongs to whoever stopped it.
    private func runCleanup(_ cleanup: PendingCleanup, token: UUID? = nil) async {
        var references = cleanup.references
        var recordsReadable = true
        if cleanup.scope == .everything {
            // A record whose keys cannot be read is kept, so no key loses its only reference.
            do {
                if let confirmed = try store.loadConfirmedIdentity() {
                    references.insert(confirmed.deviceKey.keyReference)
                }
                if let pending = try store.loadPendingIdentity() {
                    references.insert(pending.deviceKey.keyReference)
                }
                references.formUnion(try store.loadAbandonedKeyReferences())
            } catch {
                recordsReadable = false
            }
        }

        var remaining = Set<String>()
        for reference in references {
            do {
                try await service.deleteDeviceKey(reference: reference)
            } catch {
                remaining.insert(reference)
            }
        }
        var recordsRemoved = false
        if recordsReadable {
            do {
                switch cleanup.scope {
                case .everything:
                    try store.wipeAll()
                case .pendingRecord:
                    try store.deletePendingRecord()
                }
                recordsRemoved = true
            } catch {
                recordsRemoved = false
            }
        }

        if let token, !isCurrent(token) {
            return
        }
        if remaining.isEmpty && recordsRemoved {
            pendingCleanup = nil
            restoreOrFailUnpaired(cleanup.notice, inviteUnusable: cleanup.inviteUnusable)
        } else {
            var retry = cleanup
            retry.references = remaining
            pendingCleanup = retry
            state = .cleanupFailed(
                message: "\(cleanup.advice) Some of this device's pairing data could not be removed. Try again."
            )
        }
    }

    /// Stops the attempt in flight. A stored pending identity is kept for **Check again**.
    func cancel() {
        guard activeAttempt != nil else { return }
        stopActiveAttempt()
        if let pending = try? store.loadPendingIdentity() {
            state = .unresolved(
                pending: pending,
                message: "Stopped confirming pairing. Your pending device identity has been kept safely.",
                certificateErrorMessage: nil
            )
        } else {
            restoreOrFailUnpaired(nil)
        }
    }

    // MARK: - Attempts

    /// Reserves the attempt synchronously and runs it in a task that `cancel()` and Unpair stop.
    @discardableResult
    private func startAttempt(
        _ body: @escaping @MainActor (PairingModel, UUID) async -> Void
    ) -> Task<Void, Never> {
        let token = UUID()
        activeAttempt = token
        let task = Task { @MainActor [weak self] in
            guard let self else { return }
            await body(self, token)
            if self.activeAttempt == token {
                self.activeAttempt = nil
                self.activeTask = nil
            }
        }
        activeTask = task
        return task
    }

    private func isCurrent(_ token: UUID) -> Bool {
        activeAttempt == token && !Task.isCancelled
    }

    private func stopActiveAttempt() {
        activeTask?.cancel()
        activeTask = nil
        activeAttempt = nil
    }

    // MARK: - Private pairing flow

    private func loadInitialStateSync() {
        if let record = try? store.loadPendingRecord() {
            guard isConcluded(record) else {
                state = .confirming(
                    pending: record.identity,
                    statusMessage: "Confirming pairing with \(record.identity.api)…"
                )
                return
            }
            // A concluded attempt is never resumed: finish removing its record instead.
            do {
                try store.deletePendingRecord()
            } catch {
                pendingCleanup = PendingCleanup(
                    scope: .pendingRecord,
                    references: [],
                    notice: nil,
                    advice: Self.concludedCleanupAdvice
                )
                state = .cleanupFailed(
                    message: "\(Self.concludedCleanupAdvice) Some of this device's pairing data could not be removed. Try again."
                )
                return
            }
        }
        if let confirmed = try? store.loadConfirmedIdentity() {
            state = .paired(confirmed)
            return
        }
        state = .unpaired(notice: nil)
    }

    private func startPairing(with link: ParsedPairingLink, token: UUID) async {
        // REQ-04: the link may have waited for approval, so check the device clock again at the
        // first request boundary.
        guard !isExpiredPastAllowance(expiresAt: link.expiresAt, referenceTime: wallClock.now()) else {
            restoreOrFailUnpaired(Self.expiredNotice)
            return
        }
        let initialDeadline = PairingExpiryDeadline(
            expiresAt: link.expiresAt,
            referenceNow: wallClock.now(),
            wallNow: wallClock.now(),
            monotonicNow: monotonicClock.now()
        )
        state = .fetchingProfile(api: link.api, expiryDeadline: initialDeadline)

        let profileOutcome = await service.fetchTokenProfile(link: link)
        guard isCurrent(token) else { return }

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
                restoreOrFailUnpaired(Self.expiredNotice)
                return
            }

            let deviceKey: DeviceKeyMaterial
            do {
                deviceKey = try await service.createDeviceKey()
            } catch {
                guard isCurrent(token) else { return }
                restoreOrFailUnpaired(
                    PairingNotice(
                        kind: .error,
                        message: "Could not create a device key in secure storage."
                    )
                )
                return
            }
            guard isCurrent(token) else {
                try? await service.deleteDeviceKey(reference: deviceKey.keyReference)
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

            // REQ-04: store the pending identity and its link in one item BEFORE redeeming.
            let record = PendingPairingRecord(identity: pending, rawLink: link.rawLink)
            do {
                try store.savePendingRecord(record)
            } catch {
                try? await service.deleteDeviceKey(reference: deviceKey.keyReference)
                guard isCurrent(token) else { return }
                restoreOrFailUnpaired(
                    PairingNotice(
                        kind: .error,
                        message: "Could not save the pending device identity to secure storage."
                    )
                )
                return
            }

            await reconcilePendingRecord(record, token: token)

        case .certificateError(let certError):
            // REQ-02: stop before any credential is sent.
            restoreOrFailUnpaired(
                PairingNotice(
                    kind: .error,
                    message: certError.userMessage(for: link.trustMode)
                )
            )

        case .deviceRevoked, .unauthorisedWithCheckedToken:
            // The profile call is unsigned, so it says nothing about this device: never wipe.
            restoreOrFailUnpaired(
                PairingNotice(kind: .error, message: "The deployment refused to start pairing.")
            )

        case .inviteUnusable:
            restoreOrFailUnpaired(
                PairingNotice(
                    kind: .error,
                    message: "This invite can no longer be used."
                )
            )

        case .definiteRefusal(let statusCode, _):
            let message = statusCode == 404
                ? "This deployment does not support device pairing."
                : "Could not start pairing with the deployment (HTTP \(statusCode))."
            restoreOrFailUnpaired(PairingNotice(kind: .error, message: message))

        case .unknown:
            // REQ-02: without a pin the core cannot tell an untrusted chain from a network
            // failure, so the first request's failure carries the install-and-trust advice.
            var message = "Could not reach \(link.host). Check your network connection and try again."
            if case .systemTrust = link.trustMode {
                message += " " + Self.systemTrustAdvice
            }
            restoreOrFailUnpaired(PairingNotice(kind: .error, message: message))
        }
    }

    private func reconcilePendingRecord(_ record: PendingPairingRecord, token: UUID) async {
        var pending = record.identity
        // The loop redeems and confirms only with the link stored in its own pending record.
        guard let link = try? service.parseLink(record.rawLink) else {
            enterUnresolved(pending: pending)
            return
        }
        // REQ-04: redemption retries and confirmation share one budget on a clock that ignores
        // wall-clock changes, checked before every request.
        let budgetDeadline = monotonicClock.now() + Self.sharedBudgetDuration
        var retryAttempt = 0

        state = .confirming(
            pending: pending,
            statusMessage: "Confirming pairing with \(pending.api)…"
        )

        while isCurrent(token) {
            if !pending.redemptionSettled {
                guard monotonicClock.now() < budgetDeadline else {
                    enterUnresolved(pending: pending)
                    return
                }
                let redeemOutcome = await service.redeemInvite(
                    link: link,
                    deviceKey: pending.deviceKey,
                    deviceLabel: pending.deviceLabel
                )
                guard isCurrent(token) else { return }

                switch redeemOutcome {
                case .success, .definiteRefusal, .unauthorisedWithCheckedToken, .inviteUnusable:
                    // REQ-04: a definite answer settles the invite but not the device. Only
                    // pairing-invite-unusable can later unlock a new link; any other definite
                    // answer (such as 400 or 409) continues by confirming within the budget.
                    pending.redemptionSettled = true
                    if case .inviteUnusable = redeemOutcome {
                        pending.inviteRefusedAsUnusable = true
                    }
                    try? store.savePendingRecord(PendingPairingRecord(identity: pending, rawLink: record.rawLink))
                    state = .confirming(
                        pending: pending,
                        statusMessage: pending.inviteRefusedAsUnusable
                            ? "Checking whether this device was already paired…"
                            : "Confirming device identity with \(pending.api)…"
                    )

                case .deviceRevoked:
                    await handlePendingRevoked(pending, token: token)
                    return

                case .certificateError(let certError):
                    let message = certError.userMessage(for: pending.trustMode)
                    state = .unresolved(
                        pending: pending,
                        message: message,
                        certificateErrorMessage: message
                    )
                    return

                case .unknown:
                    // The response may have been lost after the API committed: check with a
                    // freshly signed GET /api/v1/me, then retry the same invite and key.
                    break
                }
            }

            guard monotonicClock.now() < budgetDeadline else {
                enterUnresolved(pending: pending)
                return
            }
            if case .done = await performConfirmStep(pending: pending, link: link, token: token) {
                return
            }

            guard await sleepWithinBudget(attempt: retryAttempt, deadline: budgetDeadline) else {
                if isCurrent(token) {
                    enterUnresolved(pending: pending)
                }
                return
            }
            retryAttempt += 1
        }
    }

    /// Marks a confirmed or abandoned attempt concluded, so no launch resumes it, then deletes its
    /// record (and with it the raw invite). A failed deletion keeps a retryable cleanup state.
    private func concludePendingRecord(
        _ record: PendingPairingRecord,
        notice: PairingNotice?,
        inviteUnusable: Bool,
        token: UUID
    ) async {
        var concluded = record
        concluded.identity.concluded = true
        try? store.savePendingRecord(concluded)
        await runCleanup(
            PendingCleanup(
                scope: .pendingRecord,
                references: [],
                notice: notice,
                inviteUnusable: inviteUnusable,
                advice: Self.concludedCleanupAdvice
            ),
            token: token
        )
    }

    private static let concludedCleanupAdvice = "Pairing has finished, but its pending record could not be removed from secure storage."

    /// An attempt is over once it is marked so, or once its key is the confirmed key or listed as
    /// abandoned, which covers a marker that could not be saved.
    private func isConcluded(_ record: PendingPairingRecord) -> Bool {
        if record.identity.concluded {
            return true
        }
        let reference = record.identity.deviceKey.keyReference
        if let confirmed = try? store.loadConfirmedIdentity(), confirmed.deviceKey.keyReference == reference {
            return true
        }
        return ((try? store.loadAbandonedKeyReferences()) ?? []).contains(reference)
    }

    private enum ConfirmStepResult {
        case done
        case continueRetrying
    }

    private func performConfirmStep(
        pending: PendingPairingIdentity,
        link: ParsedPairingLink,
        token: UUID
    ) async -> ConfirmStepResult {
        let confirmOutcome = await service.confirmIdentity(
            link: link,
            deviceKey: pending.deviceKey,
            tokenProfile: pending.tokenProfile
        )
        guard isCurrent(token) else { return .done }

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
            // The confirmed identity must be saved before the pending record or any older key goes.
            do {
                try store.saveConfirmedIdentity(confirmed)
            } catch {
                state = .unresolved(
                    pending: pending,
                    message: "Pairing was confirmed, but this device's identity could not be saved to secure storage. Check again to retry.",
                    certificateErrorMessage: nil
                )
                return .done
            }
            // REQ-04: delete abandoned pending keys and the replaced key only once a later
            // pairing is confirmed. A key that cannot be deleted stays listed for the next try.
            var obsolete = (try? store.loadAbandonedKeyReferences()) ?? []
            if let previous = previousConfirmed {
                obsolete.append(previous.deviceKey.keyReference)
            }
            try? store.clearAbandonedKeyReferences()
            for reference in Set(obsolete) where reference != confirmed.deviceKey.keyReference {
                do {
                    try await service.deleteDeviceKey(reference: reference)
                } catch {
                    try? store.addAbandonedKeyReference(reference)
                }
            }

            await concludePendingRecord(
                PendingPairingRecord(identity: pending, rawLink: link.rawLink),
                notice: nil,
                inviteUnusable: false,
                token: token
            )
            return .done

        case .deviceRevoked:
            await handlePendingRevoked(pending, token: token)
            return .done

        case .unauthorisedWithCheckedToken where pending.inviteRefusedAsUnusable:
            // REQ-04: only pairing-invite-unusable followed by a 401 to a token checked against the
            // audience and the API clock unlocks a new link. Keep the abandoned key until a later
            // pairing is confirmed; the record goes only once the key is listed for deletion.
            do {
                try store.addAbandonedKeyReference(pending.deviceKey.keyReference)
            } catch {
                state = .unresolved(
                    pending: pending,
                    message: "This invite can no longer be used, but this device could not update secure storage. Check again to retry.",
                    certificateErrorMessage: nil
                )
                return .done
            }
            // A replacement that fails returns to the identity still stored on this device.
            await concludePendingRecord(
                PendingPairingRecord(identity: pending, rawLink: link.rawLink),
                notice: PairingNotice(
                    kind: .error,
                    message: "This invite can no longer be used. Request a new pairing link from Desktop and try again."
                ),
                inviteUnusable: true,
                token: token
            )
            return .done

        case .certificateError(let certError):
            let message = certError.userMessage(for: pending.trustMode)
            state = .unresolved(
                pending: pending,
                message: message,
                certificateErrorMessage: message
            )
            return .done

        case .definiteRefusal, .inviteUnusable, .unknown, .unauthorisedWithCheckedToken:
            // A plain 401, any other refusal or a transport failure never unlocks a new link.
            return .continueRetrying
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

    /// Shows the stored confirmed identity with the notice as a banner, or the unpaired screen.
    private func restoreOrFailUnpaired(_ notice: PairingNotice?, inviteUnusable: Bool = false) {
        if let confirmed = try? store.loadConfirmedIdentity() {
            state = .paired(confirmed)
            transientBanner = notice
        } else if inviteUnusable, let notice {
            state = .inviteUnusable(message: notice.message)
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
}
