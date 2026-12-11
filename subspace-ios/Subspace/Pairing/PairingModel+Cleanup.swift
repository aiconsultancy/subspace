import Foundation

/// Pending revocation, Unpair and the verified cleanup behind them (REQ-09).
extension PairingModel {
    enum CleanupScope {
        /// Unpair: every key and record.
        case everything
        /// A concluded or revoked attempt: the pending record and the listed keys only.
        case pendingRecord
    }

    struct PendingCleanup {
        let scope: CleanupScope
        var references: Set<String>
        let notice: PairingNotice?
        var inviteUnusable = false
        let advice: String
        /// For `.pendingRecord`: the key of the record this cleanup may delete. A newer attempt's
        /// record, with another key, is never touched.
        var pendingKeyReference: String?
    }

    /// Marks the stored pending record concluded and scrubs its raw link, but only while the
    /// attempt is current and the stored record is still the one for `keyReference`.
    func markPendingRecord(_ keyReference: String, concluded conclusion: PendingConclusion, token: UUID?) {
        if let token, !isCurrent(token) {
            return
        }
        guard var record = try? store.loadPendingRecord(),
              record.identity.deviceKey.keyReference == keyReference
        else {
            return
        }
        record.identity.conclusion = conclusion
        record.rawLink = ""
        try? store.savePendingRecord(record)
    }

    /// Deletes the pending record only if it is still the one for `keyReference`.
    private func deletePendingRecord(matching keyReference: String?) throws {
        guard let stored = try store.loadPendingRecord(),
              stored.identity.deviceKey.keyReference == keyReference
        else {
            return
        }
        try store.deletePendingRecord()
    }

    /// A revocation while confirming concerns only the pending key (REQ-09). It never touches the
    /// confirmed identity, whose key is a different one, even when that identity cannot be read.
    func handlePendingRevoked(_ pending: PendingPairingIdentity, token: UUID) async {
        linkAwaitingApproval = nil
        transientBanner = nil
        let message: String
        if let confirmed = try? store.loadConfirmedIdentity() {
            message = "The deployment refused the new pairing because that device was revoked. This device stays paired with \(confirmed.api)."
        } else {
            message = "This device has been revoked. Pair again with a new invite link to continue."
        }
        // Mark the attempt revoked first, so a launch removes the record instead of resuming it.
        markPendingRecord(pending.deviceKey.keyReference, concluded: .revoked, token: token)
        await runCleanup(
            PendingCleanup(
                scope: .pendingRecord,
                references: [pending.deviceKey.keyReference],
                notice: PairingNotice(kind: .error, message: message),
                advice: "The deployment revoked the device being paired.",
                pendingKeyReference: pending.deviceKey.keyReference
            ),
            token: token
        )
    }

    static let revokedNotice = PairingNotice(
        kind: .error,
        message: "This device has been revoked. Pair again with a new invite link to continue."
    )

    /// Asks the API with a signed `GET /api/v1/me` whether the confirmed identity still stands
    /// (REQ-09). Only its device-revoked answer removes the identity, its keys and any pending
    /// attempt; a 401, a certificate or network failure, or anything else keeps them all. Runs on
    /// launch, on a return to the foreground and after a storage retry, and whenever a service
    /// hears of a revocation; no caller wipes by itself. Requests made while a check runs share it,
    /// and one follow-up check covers those that arrived meanwhile.
    func checkConfirmedIdentity() async {
        if let running = identityCheck {
            identityCheckRequestedAgain = true
            await running.value
            return
        }
        let check = Task { [self] in
            repeat {
                identityCheckRequestedAgain = false
                await runIdentityCheck()
            } while identityCheckRequestedAgain
            identityCheck = nil
            onIdentityCheckFinished?()
        }
        identityCheck = check
        await check.value
    }

    private func runIdentityCheck() async {
        guard case .paired(let identity) = state, !isBusy, pendingCleanup == nil else {
            return
        }
        guard case .deviceRevoked = await service.checkIdentity(identity) else { return }
        // Anything that started while the check waited owns the state; the next check decides.
        guard case .paired(identity) = state, !isBusy, pendingCleanup == nil else {
            return
        }
        isUnpairing = true
        defer { isUnpairing = false }
        linkAwaitingApproval = nil
        transientBanner = nil
        if let record = try? store.loadPendingRecord() {
            markPendingRecord(record.identity.deviceKey.keyReference, concluded: .revoked, token: nil)
        }
        await runCleanup(
            PendingCleanup(
                scope: .everything,
                references: [],
                notice: Self.revokedNotice,
                advice: "The deployment revoked this device."
            )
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
        // Conclude any pending attempt first: a launch then removes its record instead of resuming
        // it, and the raw invite is gone even if the cleanup below fails.
        if let record = try? store.loadPendingRecord() {
            markPendingRecord(record.identity.deviceKey.keyReference, concluded: .revoked, token: nil)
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
    func runCleanup(_ cleanup: PendingCleanup, token: UUID? = nil) async {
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

        // A key may lose its last durable reference only once it is deleted: list every key,
        // then delete the records, then the keys, and unlist each key only after its deletion.
        var remaining = Set<String>()
        var listed = Set<String>()
        if recordsReadable {
            for reference in references {
                do {
                    try store.addAbandonedKeyReference(reference)
                    listed.insert(reference)
                } catch {
                    remaining.insert(reference)
                }
            }
        } else {
            // A record that cannot be read is kept, so the keys it may refer to are kept too.
            remaining.formUnion(references)
        }

        var recordsRemoved = false
        if recordsReadable && remaining.isEmpty {
            do {
                switch cleanup.scope {
                case .everything:
                    try store.deleteConfirmedIdentity()
                    try store.deletePendingRecord()
                case .pendingRecord:
                    try deletePendingRecord(matching: cleanup.pendingKeyReference)
                }
                recordsRemoved = true
            } catch {
                recordsRemoved = false
            }
        }

        if recordsRemoved {
            for reference in listed {
                do {
                    try await service.deleteDeviceKey(reference: reference)
                    try? store.removeAbandonedKeyReference(reference)
                } catch {
                    remaining.insert(reference)
                }
            }
        } else {
            // A record remains, so every key it may name stays; retry all of them.
            remaining.formUnion(listed)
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
            enterCleanupFailed(retry)
        }
    }

    /// The confirmed way out of a storage error or a stuck cleanup: lists every key it can still
    /// read as abandoned, deletes the stored records even when they cannot be decoded, then
    /// deletes every collected key. A key named only by an undecodable item cannot be found.
    func removeStoredPairingData() async {
        isUnpairing = true
        defer { isUnpairing = false }
        linkAwaitingApproval = nil
        transientBanner = nil

        // Only undecodable data counts as absent. Any other read failure may be transient and
        // the item intact, so nothing is removed.
        var references = pendingCleanup?.references ?? []
        let abandoned: [String]?
        do {
            if let confirmed = try readForRemoval(store.loadConfirmedIdentity) {
                references.insert(confirmed.deviceKey.keyReference)
            }
            if let pending = try readForRemoval(store.loadPendingIdentity) {
                references.insert(pending.deviceKey.keyReference)
            }
            abandoned = try readForRemoval { try store.loadAbandonedKeyReferences() }
        } catch {
            if pendingCleanup == nil {
                enterStorageError()
            } else {
                transientBanner = PairingNotice(kind: .error, message: Self.storageErrorMessage)
            }
            return
        }
        if let abandoned {
            references.formUnion(abandoned)
        } else {
            // An undecodable list names no key that can be found; replace it with a fresh one.
            try? store.clearAbandonedKeyReferences()
        }
        var unlisted = Set<String>()
        for reference in references {
            do {
                try store.addAbandonedKeyReference(reference)
            } catch {
                unlisted.insert(reference)
            }
        }
        do {
            try store.deleteConfirmedIdentity()
            try store.deletePendingRecord()
        } catch {
            enterCleanupFailed(
                PendingCleanup(
                    scope: .everything,
                    references: references,
                    notice: Self.removedNotice,
                    advice: "This device's pairing data could not be removed."
                )
            )
            return
        }
        pendingCleanup = nil
        // With the records gone, a key that could not be listed has no durable reference left:
        // delete it now. One that cannot be deleted either stays in the cleanup for Try again.
        var retained = references.subtracting(unlisted)
        for reference in unlisted {
            do {
                try await service.deleteDeviceKey(reference: reference)
            } catch {
                retained.insert(reference)
            }
        }
        // isUnpairing stays set (the defer clears it), so nothing else starts while this waits.
        await runCleanup(
            PendingCleanup(
                scope: .everything,
                references: retained,
                notice: Self.removedNotice,
                advice: "This device's pairing data was removed, but some device keys remain."
            )
        )
    }

    /// Reads an item for removal: undecodable data is nil, any other failure is thrown.
    private func readForRemoval<Value>(_ read: () throws -> Value?) throws -> Value? {
        do {
            return try read()
        } catch PairingIdentityStoreError.decodingFailed {
            return nil
        }
    }

    static let removedNotice = PairingNotice(
        kind: .info,
        message: "This device's pairing data was removed. Pair again with a new link."
    )

    func enterCleanupFailed(_ cleanup: PendingCleanup) {
        pendingCleanup = cleanup
        state = .cleanupFailed(
            message: "\(cleanup.advice) Some of this device's pairing data could not be removed. Try again."
        )
    }
}
