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
        let remainingSeconds = Self.clampedSeconds(expiresAt.timeIntervalSince(referenceNow))
        self.wallDeadline = wallNow.addingTimeInterval(remainingSeconds)
        self.monotonicDeadline = monotonicNow + Self.duration(from: remainingSeconds)
    }

    func remainingSeconds(wallNow: Date, monotonicNow: Duration) -> TimeInterval {
        let wallRemaining = max(0, wallDeadline.timeIntervalSince(wallNow))
        let monotonicRemaining = max(0, Self.seconds(from: monotonicDeadline - monotonicNow))
        return min(wallRemaining, monotonicRemaining)
    }

    /// Whole seconds for a countdown, rounded up; never traps on NaN, infinity or huge values.
    static func countdownSeconds(_ remaining: TimeInterval) -> Int {
        guard !remaining.isNaN, remaining > 0 else { return 0 }
        let rounded = remaining.rounded(.up)
        return rounded >= Double(Int.max) ? Int.max : Int(rounded)
    }

    /// Plausible links expire within days; this bound only keeps every conversion in range.
    private static let maximumSeconds: TimeInterval = 100 * 365 * 24 * 60 * 60

    private static func clampedSeconds(_ seconds: TimeInterval) -> TimeInterval {
        guard !seconds.isNaN else { return 0 }
        return min(max(0, seconds), maximumSeconds)
    }

    func isExpired(wallNow: Date, monotonicNow: Duration) -> Bool {
        remainingSeconds(wallNow: wallNow, monotonicNow: monotonicNow) <= 0
    }

    private static func duration(from seconds: TimeInterval) -> Duration {
        let seconds = clampedSeconds(seconds)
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
    case storageError(message: String)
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
    static let systemTrustAdvice = "Ask your deployment's administrator to check the server certificate chain first. If the deployment uses a private root certificate, install it from your deployment's administrator, never from this failed connection. If you install it by hand, enable it under Settings › General › About › Certificate Trust Settings. A root installed by device management needs no separate trust step."
    /// Fits a device label to the API's `Line(120)`: no control characters, trimmed, non-empty
    /// and at most 120 UTF-16 units, cut on a character boundary.
    static func apiDeviceLabel(_ label: String) -> String {
        let scalars = label.unicodeScalars.map { scalar -> Character in
            scalar.value < 32 || scalar.value == 127 ? " " : Character(scalar)
        }
        let words = String(scalars).split(whereSeparator: \.isWhitespace).joined(separator: " ")
        var fitted = ""
        for character in words {
            guard fitted.utf16.count + String(character).utf16.count <= 120 else { break }
            fitted.append(character)
        }
        let trimmed = fitted.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? "iOS Device" : trimmed
    }

    static func unixSeconds(_ date: Date) -> UInt64 {
        let seconds = date.timeIntervalSince1970
        guard !seconds.isNaN, seconds > 0 else { return 0 }
        return seconds >= Double(UInt64.max) ? UInt64.max : UInt64(seconds)
    }

    static let busyNotice = PairingNotice(
        kind: .info,
        message: "Pairing is already in progress. Wait for it to finish before opening another link."
    )
    static let expiredNotice = PairingNotice(
        kind: .error,
        message: "This pairing link has expired. Request a new link from Desktop and try again."
    )
    static let administratorRecoveryText = "If pairing still cannot be confirmed, ask an administrator to confirm that the original invite can no longer be redeemed and that this pending device is not active before trying a new link."

    let service: any PairingService
    let store: any PairingIdentityStore
    let wallClock: any WallClock
    let monotonicClock: any MonotonicClock
    let sleeper: any RetrySleeper
    private let pasteboard: any PasteboardReading
    private let deviceLabelProvider: any DeviceLabelProviding

    // Set only by PairingModel and its extensions in this folder.
    var state: PairingState = .unpaired(notice: nil) {
        didSet {
            refreshReplacedIdentity()
            onStateChanged?()
        }
    }
    /// The confirmed identity the shell can still show while pairing is pending or storage needs
    /// attention, read once on entering that state so the shell and **Unpair** stay reachable.
    private(set) var replacedIdentity: ConfirmedPairingIdentity?
    var transientBanner: PairingNotice?
    /// A link waiting for an in-app **Pair** tap: any link delivered from outside the app, and any
    /// link that would replace the paired identity.
    var linkAwaitingApproval: ParsedPairingLink? {
        didSet {
            if linkAwaitingApproval == nil {
                approvalReplacesIdentity = false
            }
        }
    }
    /// Whether approving the waiting link replaces a stored confirmed identity, decided once when
    /// the approval is set so the prompt never reads the Keychain while it renders.
    private(set) var approvalReplacesIdentity = false
    var isUnpairing = false

    var pendingCleanup: PendingCleanup?

    private var hasRestoredOnLaunch = false

    /// The identity check in flight, shared by every request made while it runs.
    var identityCheck: Task<Void, Never>?
    var identityCheckRequestedAgain = false
    /// Runs after every state change, so the app session follows the confirmed identity at once,
    /// a wipe included, rather than when SwiftUI next delivers a change (REQ-09).
    @ObservationIgnored var onStateChanged: (@MainActor () -> Void)?

    /// The one attempt allowed to change pairing state; reserved before its first `await`.
    private var activeAttempt: UUID?
    private var activeTask: Task<Void, Never>?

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
        return replacedIdentity
    }

    /// The notice VoiceOver should announce when it appears: a banner, or the state's message.
    var announcedNotice: String? {
        if let transientBanner {
            return transientBanner.message
        }
        switch state {
        case .unpaired(let notice):
            return notice?.message
        case .inviteUnusable(let message), .cleanupFailed(let message), .storageError(let message):
            return message
        case .unresolved(_, let message, _):
            return message
        case .fetchingProfile, .confirming, .paired:
            return nil
        }
    }

    static let pendingAttentionMessage = "A new pairing for this device is still pending."
    static let storageAttentionMessage = "This device's pairing data needs attention."

    /// What the paired shell's banner says while the shell stays reachable without being paired.
    var shellAttentionMessage: String? {
        guard replacedIdentity != nil, !isPaired else { return nil }
        switch state {
        case .cleanupFailed, .storageError:
            return Self.storageAttentionMessage
        default:
            return Self.pendingAttentionMessage
        }
    }

    private func refreshReplacedIdentity() {
        switch state {
        case .fetchingProfile, .confirming, .unresolved:
            // While pairing is pending, the identity it would replace keeps the paired shell and
            // Unpair reachable; it is read once, as it cannot change until pairing is confirmed.
            if replacedIdentity == nil {
                replacedIdentity = try? store.loadConfirmedIdentity()
            }
        case .cleanupFailed, .storageError:
            // A cleanup can follow a confirmation that saved a new identity, so read the store
            // again on every entry rather than keep the identity shown before.
            replacedIdentity = try? store.loadConfirmedIdentity()
        case .unpaired, .inviteUnusable, .paired:
            replacedIdentity = nil
        }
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

    /// True while an attempt, an unpair, a pairing in flight or an unfinished cleanup owns the state.
    var isBusy: Bool {
        if activeAttempt != nil || isUnpairing {
            return true
        }
        switch state {
        case .fetchingProfile, .confirming, .cleanupFailed, .storageError:
            return true
        default:
            return false
        }
    }

    /// Loads stored state and resumes any pending redemption with a fresh 15-minute budget on launch.
    /// Runs once per process: every scene's launch task calls it, and a second scene must not
    /// reset the state the first one is showing.
    func restoreOnLaunch() async {
        guard !hasRestoredOnLaunch else { return }
        hasRestoredOnLaunch = true
        await restoreStoredState()
        await checkConfirmedIdentity()
    }

    /// Reads the store again after a storage error and resumes from what it now holds, then checks
    /// a restored confirmed identity (REQ-09).
    func retryStorage() async {
        guard case .storageError = state else { return }
        await restoreStoredState()
        await checkConfirmedIdentity()
    }

    private func restoreStoredState() async {
        guard activeAttempt == nil, !isUnpairing, pendingCleanup == nil else { return }
        loadInitialStateSync()
        if case .confirming = state, case .success(let record?) = readPendingRecord() {
            await startAttempt { model, token in
                await model.reconcilePendingRecord(record, token: token)
            }.value
        }
    }

    /// Reads the pasteboard through the injected service and opens the link if present.
    func pasteLinkFromClipboard() async {
        transientBanner = nil
        // Refuse before touching the clipboard, which may prompt the member.
        guard !refusesNewLink() else { return }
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
        transientBanner = nil
        guard !refusesNewLink() else { return }

        let parsed: ParsedPairingLink
        do {
            parsed = try service.parseLink(rawLink)
        } catch {
            setUnpairedOrBannerNotice(PairingNotice(kind: .error, message: error.userMessage))
            return
        }

        // REQ-02: refuse an expiry implausibly far ahead, by the same rule as Desktop.
        guard parsed.core.isPlausible(now: Self.unixSeconds(wallClock.now())) else {
            setUnpairedOrBannerNotice(
                PairingNotice(
                    kind: .error,
                    message: "This pairing link's expiry is too far in the future. Request a new link from Desktop and try again."
                )
            )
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
        let replacesIdentity = storeHoldsIdentity()
        if replacesIdentity || source == .external {
            linkAwaitingApproval = parsed
            approvalReplacesIdentity = replacesIdentity
            return
        }

        // This link supersedes one still waiting for approval.
        linkAwaitingApproval = nil
        await startAttempt { model, token in
            await model.startPairing(with: parsed, token: token)
        }.value
    }

    /// Whether a new link must be refused now; if so, says why. Paste and open share it, so
    /// paste refuses before reading the clipboard.
    private func refusesNewLink() -> Bool {
        if pendingCleanup != nil {
            transientBanner = PairingNotice(
                kind: .info,
                message: "Finish removing this device's old pairing data before opening a new link."
            )
            return true
        }
        // While a pending identity is unresolved, a new link never overwrites it (REQ-04). A record
        // that cannot be read is not absent: refuse rather than risk overwriting it.
        // A failed read enters the storage error, whose message then says why.
        let pendingRead = readPendingRecord()
        if let message = storageErrorMessage {
            transientBanner = PairingNotice(kind: .error, message: message)
            return true
        }
        guard case .success(let storedPending) = pendingRead else { return true }
        if let existingPending = storedPending?.identity ?? pendingIdentity {
            transientBanner = PairingNotice(
                kind: .info,
                message: "Pairing is still confirming for \(existingPending.api). A new link cannot replace it until this attempt is resolved."
            )
            return true
        }
        if isBusy {
            transientBanner = Self.busyNotice
            return true
        }
        return false
    }

    private var storageErrorMessage: String? {
        if case .storageError(let message) = state { return message }
        return nil
    }

    /// Starts pairing with a link the member approved. The view passes the link it showed, so the
    /// approval never depends on state that dismissing the prompt may already have cleared.
    @discardableResult
    func approveLink(_ link: ParsedPairingLink) -> Task<Void, Never>? {
        linkAwaitingApproval = nil
        transientBanner = nil
        guard case .success(let storedPending) = readPendingRecord() else { return nil }
        guard !isBusy, storedPending == nil else {
            transientBanner = Self.busyNotice
            return nil
        }
        return startAttempt { model, token in
            await model.startPairing(with: link, token: token)
        }
    }

    /// Whether pairing now would replace a confirmed identity in the store. Decided by the store,
    /// not the screen; an unreadable record counts as present so it is never replaced silently.
    private func storeHoldsIdentity() -> Bool {
        do {
            return try store.loadConfirmedIdentity() != nil
        } catch {
            return true
        }
    }

    func dismissTransientBanner() {
        transientBanner = nil
    }

    func dismissLinkApproval() {
        linkAwaitingApproval = nil
    }

    /// Starts a fresh 15-minute monotonic budget and resumes reconciling the pending identity (REQ-04).
    func checkAgain() async {
        transientBanner = nil
        guard activeAttempt == nil, !isUnpairing, pendingCleanup == nil else { return }
        guard case .success(let stored) = readPendingRecord() else { return }
        guard let record = stored, !isConcluded(record) else {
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

    /// REQ-04's administrator-confirmed path: once an administrator confirms that the original
    /// invite cannot be redeemed and the pending device is not active, the attempt is abandoned.
    /// Its key stays listed until a later pairing is confirmed; the record and invite go.
    func abandonAfterAdministratorConfirmation() async {
        guard case .unresolved = state, activeAttempt == nil, !isUnpairing, pendingCleanup == nil else { return }
        guard case .success(let stored) = readPendingRecord() else { return }
        guard let record = stored, !isConcluded(record) else {
            // The attempt ended while stopped; show what the store now holds, as Check again does.
            restoreOrFailUnpaired(nil)
            return
        }
        await startAttempt { model, token in
            await model.abandon(record, token: token)
        }.value
    }

    /// From a storage error or a stuck cleanup, removes this device's pairing data after the
    /// member confirms it; see `removeStoredPairingData`.
    func removePairingData() async {
        switch state {
        case .storageError, .cleanupFailed:
            break
        default:
            return
        }
        guard activeAttempt == nil, !isUnpairing else { return }
        await removeStoredPairingData()
    }

    /// Stops the attempt in flight. A stored pending identity is kept for **Check again**.
    func cancel() {
        guard activeAttempt != nil else { return }
        stopActiveAttempt()
        guard case .success(let stored) = readPendingRecord() else { return }
        // A concluded attempt (confirmed, abandoned or revoked) has nothing left to confirm.
        if let stored, !isConcluded(stored) {
            let pending = stored.identity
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

    func isCurrent(_ token: UUID) -> Bool {
        activeAttempt == token && !Task.isCancelled
    }

    func stopActiveAttempt() {
        activeTask?.cancel()
        activeTask = nil
        activeAttempt = nil
    }

    // MARK: - Private pairing flow

    /// The stored pending record, telling absence (`.success(nil)`) from a failed read. A failed
    /// read enters the storage-error state, which blocks new attempts until Try again.
    private func readPendingRecord() -> Result<PendingPairingRecord?, any Error> {
        do {
            return .success(try store.loadPendingRecord())
        } catch {
            enterStorageError()
            return .failure(error)
        }
    }

    /// Blocks every new attempt until the store can be read again (**Try again**).
    func enterStorageError() {
        linkAwaitingApproval = nil
        state = .storageError(message: Self.storageErrorMessage)
    }

    static let storageErrorMessage = "This device could not read its pairing data from secure storage, so it will not start a new pairing that might overwrite it. Try again."

    private func loadInitialStateSync() {
        guard case .success(let storedPending) = readPendingRecord() else { return }
        if let record = storedPending {
            guard isConcluded(record) else {
                state = .confirming(
                    pending: record.identity,
                    statusMessage: "Confirming pairing with \(record.identity.api)…"
                )
                return
            }
            // A concluded attempt is never resumed: finish removing its record instead. A revoked
            // attempt's key is listed for deletion first, so it keeps a reference on disk.
            let revokedKeys: Set<String> = record.identity.conclusion == .revoked
                ? [record.identity.deviceKey.keyReference]
                : []
            do {
                for reference in revokedKeys {
                    try store.addAbandonedKeyReference(reference)
                }
                try store.deletePendingRecord()
            } catch {
                enterCleanupFailed(
                    PendingCleanup(
                        scope: .pendingRecord,
                        references: revokedKeys,
                        notice: nil,
                        advice: Self.concludedCleanupAdvice,
                        pendingKeyReference: record.identity.deviceKey.keyReference
                    )
                )
                return
            }
        }
        restoreOrFailUnpaired(nil)
    }

    /// Deletes a key that no record refers to yet. If the deletion fails, the key is listed as
    /// abandoned so it still has a reference on disk.
    private func discardUnsavedKey(_ reference: String) async {
        do {
            try await service.deleteDeviceKey(reference: reference)
        } catch {
            try? store.addAbandonedKeyReference(reference)
        }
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
                await discardUnsavedKey(deviceKey.keyReference)
                return
            }

            let pending = PendingPairingIdentity(
                api: link.api,
                caFingerprint: link.caFingerprint,
                expiresAtUnixSeconds: link.expiresAtUnixSeconds,
                deviceKey: deviceKey,
                tokenProfile: tokenProfile,
                deviceLabel: Self.apiDeviceLabel(deviceLabelProvider.deviceLabel()),
                inviteRefusedAsUnusable: false,
                redemptionSettled: false
            )

            // REQ-04: store the pending identity and its link in one item BEFORE redeeming.
            let record = PendingPairingRecord(identity: pending, rawLink: link.rawLink)
            do {
                try store.savePendingRecord(record)
            } catch {
                await discardUnsavedKey(deviceKey.keyReference)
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

    private func isExpiredPastAllowance(expiresAt: Date, referenceTime: Date) -> Bool {
        referenceTime.timeIntervalSince(expiresAt) > Self.expirySkewAllowanceSeconds
    }

    /// Shows the stored confirmed identity with the notice as a banner, or the unpaired screen.
    /// An unreadable confirmed identity is not absence: it shows the storage error instead.
    func restoreOrFailUnpaired(_ notice: PairingNotice?, inviteUnusable: Bool = false) {
        let confirmed: ConfirmedPairingIdentity?
        do {
            confirmed = try store.loadConfirmedIdentity()
        } catch {
            enterStorageError()
            return
        }
        if let confirmed {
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
