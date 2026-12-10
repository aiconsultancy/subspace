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

        var remaining = Set<String>()
        if cleanup.scope == .pendingRecord {
            // The pending record is these keys' only other reference: list each key durably
            // before deleting it. A key that cannot be listed is not deleted, and its record kept.
            for reference in references {
                do {
                    try store.addAbandonedKeyReference(reference)
                } catch {
                    remaining.insert(reference)
                    recordsReadable = false
                }
            }
        }

        if !recordsReadable {
            // A record that cannot be read is kept, so the keys it may refer to are kept too.
            remaining.formUnion(references)
        }

        var deleted = Set<String>()
        for reference in references.subtracting(remaining) {
            do {
                try await service.deleteDeviceKey(reference: reference)
                deleted.insert(reference)
            } catch {
                remaining.insert(reference)
            }
        }
        var recordsRemoved = false
        if recordsReadable {
            do {
                switch cleanup.scope {
                case .everything:
                    // A key that survived keeps a durable reference before its record goes, and
                    // a deleted key leaves the list; the list is empty only when nothing remains.
                    for reference in remaining {
                        try store.addAbandonedKeyReference(reference)
                    }
                    try store.deleteConfirmedIdentity()
                    try store.deletePendingRecord()
                    for reference in deleted {
                        try store.removeAbandonedKeyReference(reference)
                    }
                case .pendingRecord:
                    try deletePendingRecord(matching: cleanup.pendingKeyReference)
                }
                recordsRemoved = true
            } catch {
                recordsRemoved = false
            }
        }
        if cleanup.scope == .pendingRecord {
            if recordsRemoved {
                // Only now is the list the keys' last reference; deleted keys leave it.
                for reference in deleted {
                    try? store.removeAbandonedKeyReference(reference)
                }
            } else {
                // The record remains: retry the deleted keys too, so they leave the list with it.
                remaining.formUnion(deleted)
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
            enterCleanupFailed(retry)
        }
    }

    func enterCleanupFailed(_ cleanup: PendingCleanup) {
        pendingCleanup = cleanup
        state = .cleanupFailed(
            message: "\(cleanup.advice) Some of this device's pairing data could not be removed. Try again."
        )
    }
}
