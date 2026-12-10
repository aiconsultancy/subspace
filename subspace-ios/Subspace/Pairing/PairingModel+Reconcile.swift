import Foundation

/// The redemption and confirmation loop of a pending pairing (REQ-04).
extension PairingModel {
    func reconcilePendingRecord(_ record: PendingPairingRecord, token: UUID) async {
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
                case .success, .definiteRefusal, .unauthorisedWithCheckedToken, .inviteUnusable, .deviceRevoked:
                    // REQ-04: a definite answer settles the invite but not the device. Only
                    // pairing-invite-unusable can later unlock a new link; any other definite
                    // answer (such as 400 or 409) continues by confirming within the budget.
                    // The redemption is not signed by the device key, so even device-revoked
                    // says nothing about this key: only a signed /me revocation discards it.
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

                case .certificateError(let certError):
                    enterCertificateFailure(certError, pending: pending)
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
    func concludePendingRecord(
        _ record: PendingPairingRecord,
        conclusion: PendingConclusion,
        notice: PairingNotice?,
        inviteUnusable: Bool,
        token: UUID
    ) async {
        let keyReference = record.identity.deviceKey.keyReference
        markPendingRecord(keyReference, concluded: conclusion, token: token)
        await runCleanup(
            PendingCleanup(
                scope: .pendingRecord,
                references: [],
                notice: notice,
                inviteUnusable: inviteUnusable,
                advice: Self.concludedCleanupAdvice,
                pendingKeyReference: keyReference
            ),
            token: token
        )
    }

    /// Lists the pending key as abandoned, then concludes and deletes the record.
    func abandon(_ record: PendingPairingRecord, token: UUID) async {
        do {
            try store.addAbandonedKeyReference(record.identity.deviceKey.keyReference)
        } catch {
            state = .unresolved(
                pending: record.identity,
                message: "This device could not update secure storage, so the pending pairing was kept. Try again.",
                certificateErrorMessage: nil
            )
            return
        }
        await concludePendingRecord(
            record,
            conclusion: .abandoned,
            notice: PairingNotice(kind: .info, message: "The pending pairing was abandoned. You can now use a new pairing link."),
            inviteUnusable: false,
            token: token
        )
    }

    static let concludedCleanupAdvice = "Pairing has finished, but its pending record could not be removed from secure storage."

    /// An attempt is over once it is marked so, or once its key is the confirmed key or listed as
    /// abandoned, which covers a marker that could not be saved.
    func isConcluded(_ record: PendingPairingRecord) -> Bool {
        if record.identity.conclusion != nil {
            return true
        }
        let reference = record.identity.deviceKey.keyReference
        if let confirmed = try? store.loadConfirmedIdentity(), confirmed.deviceKey.keyReference == reference {
            return true
        }
        return ((try? store.loadAbandonedKeyReferences()) ?? []).contains(reference)
    }

    enum ConfirmStepResult {
        case done
        case continueRetrying
    }

    func performConfirmStep(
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
            // An unreadable identity is not absent: never save over it, or its key is orphaned.
            let previousConfirmed: ConfirmedPairingIdentity?
            do {
                previousConfirmed = try store.loadConfirmedIdentity()
            } catch {
                state = .unresolved(
                    pending: pending,
                    message: "Pairing was confirmed, but this device could not read its current identity from secure storage. Check again to retry.",
                    certificateErrorMessage: nil
                )
                return .done
            }
            let replacedKey = previousConfirmed.map(\.deviceKey.keyReference)
                .flatMap { $0 == confirmed.deviceKey.keyReference ? nil : $0 }
            // Saving the new identity removes the replaced key's only record: list it first.
            if let replacedKey {
                do {
                    try store.addAbandonedKeyReference(replacedKey)
                } catch {
                    state = .unresolved(
                        pending: pending,
                        message: "Pairing was confirmed, but this device could not update secure storage. Check again to retry.",
                        certificateErrorMessage: nil
                    )
                    return .done
                }
            }
            // The confirmed identity must be saved before the pending record or any older key goes.
            do {
                try store.saveConfirmedIdentity(confirmed)
            } catch {
                if let replacedKey {
                    try? store.removeAbandonedKeyReference(replacedKey)
                }
                state = .unresolved(
                    pending: pending,
                    message: "Pairing was confirmed, but this device's identity could not be saved to secure storage. Check again to retry.",
                    certificateErrorMessage: nil
                )
                return .done
            }
            // REQ-04: delete abandoned pending keys and the replaced key only once a later
            // pairing is confirmed. Each key stays listed until its own deletion succeeds.
            let obsolete = (try? store.loadAbandonedKeyReferences()) ?? []
            for reference in Set(obsolete) where reference != confirmed.deviceKey.keyReference {
                if (try? await service.deleteDeviceKey(reference: reference)) != nil {
                    try? store.removeAbandonedKeyReference(reference)
                }
            }

            await concludePendingRecord(
                PendingPairingRecord(identity: pending, rawLink: link.rawLink),
                conclusion: .confirmed,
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
                conclusion: .abandoned,
                notice: PairingNotice(
                    kind: .error,
                    message: "This invite can no longer be used. Request a new pairing link from Desktop and try again."
                ),
                inviteUnusable: true,
                token: token
            )
            return .done

        case .certificateError(let certError):
            enterCertificateFailure(certError, pending: pending)
            return .done

        case .definiteRefusal, .inviteUnusable, .unknown, .unauthorisedWithCheckedToken:
            // A plain 401, any other refusal or a transport failure never unlocks a new link.
            return .continueRetrying
        }
    }

    /// REQ-02: a certificate failure stops the attempt before any credential is sent and keeps
    /// the pending identity.
    func enterCertificateFailure(_ error: PairingCertificateError, pending: PendingPairingIdentity) {
        let message = error.userMessage(for: pending.trustMode)
        state = .unresolved(pending: pending, message: message, certificateErrorMessage: message)
    }

    func enterUnresolved(pending: PendingPairingIdentity) {
        state = .unresolved(
            pending: pending,
            message: "Could not confirm pairing yet. Your pending device identity has been kept safely.",
            certificateErrorMessage: nil
        )
    }

    func sleepWithinBudget(attempt: Int, deadline: Duration) async -> Bool {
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
}
