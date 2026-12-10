import SwiftUI

/// Adaptive pairing screen for iPhone (compact) and iPad (regular) implementing REQ-04 and REQ-02.
struct PairingView: View {
    @Bindable var model: PairingModel
    /// Set while a replacement is pending, so the member can return to the paired shell.
    var onReturnToApp: (() -> Void)?
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    @State private var isShowingScanner = false
    @State private var isShowingPasteSheet = false
    @State private var isConfirmingAbandon = false
    @State private var isConfirmingRemoval = false

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 24) {
                    if let banner = model.transientBanner {
                        noticeCard(banner)
                    }

                    contentForState
                }
                .frame(maxWidth: sizeClass == .regular ? 540 : .infinity)
                .padding(.horizontal, sizeClass == .regular ? 32 : 20)
                .padding(.vertical, sizeClass == .regular ? 40 : 24)
                .frame(maxWidth: .infinity)
            }
            .navigationTitle("Pair device")
            .toolbar {
                if let onReturnToApp {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Back to app", action: onReturnToApp)
                            .accessibilityIdentifier("pairing.returnToAppButton")
                    }
                }
            }
            .confirmationDialog(
                "Use a new pairing link?",
                isPresented: $isConfirmingAbandon,
                titleVisibility: .visible
            ) {
                Button("An administrator confirmed it", role: .destructive) {
                    Task {
                        await model.abandonAfterAdministratorConfirmation()
                    }
                }
                .accessibilityIdentifier("pairing.confirmAbandonButton")
                Button("Cancel", role: .cancel) {}
            } message: {
                Text("Only continue once an administrator has confirmed that the original invite can no longer be redeemed and that this pending device is not active. The pending key is kept until a later pairing is confirmed.")
            }
            .confirmationDialog(
                "Remove pairing data?",
                isPresented: $isConfirmingRemoval,
                titleVisibility: .visible
            ) {
                Button("Remove pairing data", role: .destructive) {
                    Task {
                        await model.removePairingData()
                    }
                }
                .accessibilityIdentifier("pairing.confirmRemoveDataButton")
                Button("Cancel", role: .cancel) {}
            } message: {
                Text("This removes this device's pairing, including any pairing that is still confirming. You will need a new pairing link. Revoke this device from Desktop if it was paired.")
            }
            .sheet(isPresented: $isShowingScanner) {
                PairingQRScannerView { scannedPayload in
                    Task {
                        await model.openLink(scannedPayload)
                    }
                }
            }
            .sheet(isPresented: $isShowingPasteSheet) {
                PastePairingLinkSheet(
                    onPasteFromClipboard: {
                        isShowingPasteSheet = false
                        Task {
                            await model.pasteLinkFromClipboard()
                        }
                    },
                    onSubmitLink: { link in
                        isShowingPasteSheet = false
                        Task {
                            await model.openLink(link)
                        }
                    }
                )
            }
        }
    }

    @ViewBuilder
    private var contentForState: some View {
        if let link = model.linkAwaitingApproval, !model.isPaired {
            approvalCard(link: link)
        } else {
            stateContent
        }
    }

    @ViewBuilder
    private var stateContent: some View {
        switch model.state {
        case .unpaired(let notice):
            unpairedView(notice: notice)

        case .inviteUnusable(let message):
            unpairedView(notice: PairingNotice(kind: .error, message: message))

        case .fetchingProfile(let api, _):
            fetchingProfileCard(api: api)

        case .confirming(let pending, let statusMessage):
            confirmingCard(pending: pending, statusMessage: statusMessage)

        case .unresolved(let pending, let message, let certificateErrorMessage):
            unresolvedCard(
                pending: pending,
                message: message,
                certificateErrorMessage: certificateErrorMessage
            )

        case .paired(let identity):
            pairedSummaryCard(identity: identity)

        case .cleanupFailed(let message):
            cleanupCard(message: message)

        case .storageError(let message):
            storageErrorCard(message: message)
        }
    }

    @ViewBuilder
    private func unpairedView(notice: PairingNotice?) -> some View {
        VStack(spacing: 20) {
            Image(systemName: "qrcode.viewfinder")
                .font(.system(size: 52))
                .foregroundStyle(.tint)
                .accessibilityHidden(true)

            VStack(spacing: 8) {
                Text("Pair with Subspace")
                    .font(.title2.bold())
                    .accessibilityAddTraits(.isHeader)
                    .multilineTextAlignment(.center)

                Text("On your desktop, choose Pair a phone or tablet, then scan the QR code or paste the pairing link.")
                    .font(.body)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
            }

            if let notice {
                noticeCard(notice)
            }

            actionButtons
        }
    }

    @ViewBuilder
    private var actionButtons: some View {
        // Side by side only on a regular width at non-accessibility text sizes.
        let layout = sizeClass == .regular && !dynamicTypeSize.isAccessibilitySize
            ? AnyLayout(HStackLayout(spacing: 12))
            : AnyLayout(VStackLayout(spacing: 12))

        layout {
            Button {
                isShowingScanner = true
            } label: {
                Label("Scan QR code", systemImage: "qrcode.viewfinder")
                    .frame(maxWidth: .infinity)
            }
            .buttonStyle(.borderedProminent)
            .controlSize(.large)
            .accessibilityIdentifier("pairing.scanQRButton")

            Button {
                isShowingPasteSheet = true
            } label: {
                Label("Paste link", systemImage: "doc.on.clipboard")
                    .frame(maxWidth: .infinity)
            }
            .buttonStyle(.bordered)
            .controlSize(.large)
            .accessibilityIdentifier("pairing.pasteLinkButton")
        }
    }

    private func approvalCard(link: ParsedPairingLink) -> some View {
        VStack(spacing: 16) {
            Image(systemName: "link")
                .font(.system(size: 40))
                .foregroundStyle(.tint)
                .accessibilityHidden(true)

            Text("Pair with \(link.displayOrigin)?")
                .font(.title3.bold())
                .accessibilityAddTraits(.isHeader)
                .multilineTextAlignment(.center)
                .accessibilityIdentifier("pairing.approvalHost")

            Text(
                model.approvalReplacesIdentity
                    ? "Pairing replaces this device's current identity once the new pairing is confirmed."
                    : "Only pair with a deployment you recognise. This link was opened from outside the app."
            )
                .font(.body)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)

            Button {
                model.approveLink(link)
            } label: {
                Text("Pair")
                    .frame(maxWidth: .infinity)
            }
            .buttonStyle(.borderedProminent)
            .controlSize(.large)
            .accessibilityIdentifier("pairing.approveLinkButton")

            Button("Cancel", role: .cancel) {
                model.dismissLinkApproval()
            }
            .accessibilityIdentifier("pairing.dismissLinkButton")
        }
        .padding(24)
        .frame(maxWidth: .infinity)
        .background(PairingPalette.cardBackground, in: RoundedRectangle(cornerRadius: 16))
    }

    private func fetchingProfileCard(api: String) -> some View {
        VStack(spacing: 16) {
            ProgressView()
                .controlSize(.large)
            Text("Connecting to deployment")
                .font(.headline)
                .accessibilityAddTraits(.isHeader)
            Text("Reading pairing profile from \(api)…")
                .font(.body)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .accessibilityIdentifier("pairing.statusText")

            TimelineView(.periodic(from: .now, by: 1)) { _ in
                if let remaining = model.linkExpiryRemaining() {
                    Text(expiryText(remaining: remaining))
                        .font(.footnote.monospacedDigit())
                        .foregroundStyle(.secondary)
                        .accessibilityIdentifier("pairing.expiryText")
                }
            }

            Button("Cancel", role: .cancel) {
                model.cancel()
            }
            .accessibilityIdentifier("pairing.cancelButton")
        }
        .padding(24)
        .frame(maxWidth: .infinity)
        .background(PairingPalette.cardBackground, in: RoundedRectangle(cornerRadius: 16))
    }

    private func expiryText(remaining: TimeInterval) -> String {
        guard remaining > 0 else { return "This link has expired." }
        let formatted = Duration.seconds(PairingExpiryDeadline.countdownSeconds(remaining))
            .formatted(.time(pattern: .minuteSecond))
        return "Link expires in \(formatted)"
    }

    private func confirmingCard(pending: PendingPairingIdentity, statusMessage: String) -> some View {
        VStack(spacing: 16) {
            ProgressView()
                .controlSize(.large)

            Text("Still confirming pairing")
                .font(.title3.bold())
                .accessibilityAddTraits(.isHeader)

            Text(statusMessage)
                .font(.body)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .accessibilityIdentifier("pairing.statusText")

            Text("Your pending device identity for \(pending.api) is stored securely and will survive app restarts.")
                .font(.footnote)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)

            Button("Stop", role: .cancel) {
                model.cancel()
            }
            .accessibilityIdentifier("pairing.stopButton")
        }
        .padding(24)
        .frame(maxWidth: .infinity)
        .background(PairingPalette.cardBackground, in: RoundedRectangle(cornerRadius: 16))
    }

    private func unresolvedCard(
        pending: PendingPairingIdentity,
        message: String,
        certificateErrorMessage: String?
    ) -> some View {
        VStack(spacing: 16) {
            Image(systemName: certificateErrorMessage != nil ? "lock.trianglebadge.exclamationmark" : "exclamationmark.triangle")
                .font(.system(size: 40))
                .foregroundStyle(.orange)
                .accessibilityHidden(true)

            Text("Could not confirm pairing")
                .font(.title3.bold())
                .accessibilityAddTraits(.isHeader)

            Text(message)
                .font(.body)
                .multilineTextAlignment(.center)
                .accessibilityIdentifier("pairing.statusText")

            Text(PairingModel.administratorRecoveryText)
                .font(.footnote)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .accessibilityIdentifier("pairing.adminRecoveryText")

            Text("Deployment: \(pending.api)")
                .font(.caption)
                .foregroundStyle(.secondary)

            Button {
                Task {
                    await model.checkAgain()
                }
            } label: {
                Label("Check again", systemImage: "arrow.clockwise")
                    .frame(maxWidth: .infinity)
            }
            .buttonStyle(.borderedProminent)
            .controlSize(.large)
            .accessibilityIdentifier("pairing.checkAgainButton")

            Button {
                isConfirmingAbandon = true
            } label: {
                Text("An administrator confirmed: use a new link")
                    .frame(maxWidth: .infinity)
            }
            .buttonStyle(.bordered)
            .controlSize(.large)
            .accessibilityIdentifier("pairing.abandonButton")
        }
        .padding(24)
        .frame(maxWidth: .infinity)
        .background(PairingPalette.cardBackground, in: RoundedRectangle(cornerRadius: 16))
    }

    private func cleanupCard(message: String) -> some View {
        VStack(spacing: 16) {
            Image(systemName: "exclamationmark.triangle")
                .font(.system(size: 40))
                .foregroundStyle(.orange)
                .accessibilityHidden(true)

            Text("Could not finish removing pairing data")
                .font(.title3.bold())
                .accessibilityAddTraits(.isHeader)
                .multilineTextAlignment(.center)

            Text(message)
                .font(.body)
                .multilineTextAlignment(.center)
                .accessibilityIdentifier("pairing.statusText")

            Button {
                Task {
                    await model.retryCleanup()
                }
            } label: {
                Label("Try again", systemImage: "arrow.clockwise")
                    .frame(maxWidth: .infinity)
            }
            .buttonStyle(.borderedProminent)
            .controlSize(.large)
            .accessibilityIdentifier("pairing.retryCleanupButton")

            removeDataButton
        }
        .padding(24)
        .frame(maxWidth: .infinity)
        .background(PairingPalette.cardBackground, in: RoundedRectangle(cornerRadius: 16))
    }

    private func storageErrorCard(message: String) -> some View {
        VStack(spacing: 16) {
            Image(systemName: "externaldrive.badge.exclamationmark")
                .font(.system(size: 40))
                .foregroundStyle(.orange)
                .accessibilityHidden(true)

            Text("Could not read secure storage")
                .font(.title3.bold())
                .accessibilityAddTraits(.isHeader)
                .multilineTextAlignment(.center)

            Text(message)
                .font(.body)
                .multilineTextAlignment(.center)
                .accessibilityIdentifier("pairing.statusText")

            Button {
                Task {
                    await model.retryStorage()
                }
            } label: {
                Label("Try again", systemImage: "arrow.clockwise")
                    .frame(maxWidth: .infinity)
            }
            .buttonStyle(.borderedProminent)
            .controlSize(.large)
            .accessibilityIdentifier("pairing.retryStorageButton")

            removeDataButton
        }
        .padding(24)
        .frame(maxWidth: .infinity)
        .background(PairingPalette.cardBackground, in: RoundedRectangle(cornerRadius: 16))
    }

    private var removeDataButton: some View {
        Button(role: .destructive) {
            isConfirmingRemoval = true
        } label: {
            Text("Remove pairing data")
                .frame(maxWidth: .infinity)
        }
        .buttonStyle(.bordered)
        .controlSize(.large)
        .disabled(model.isUnpairing)
        .accessibilityIdentifier("pairing.removeDataButton")
    }

    private func pairedSummaryCard(identity: ConfirmedPairingIdentity) -> some View {
        VStack(spacing: 12) {
            Image(systemName: "checkmark.circle.fill")
                .font(.system(size: 48))
                .foregroundStyle(.green)
                .accessibilityHidden(true)

            Text("Paired as \(identity.member.displayName)")
                .font(.title3.bold())
                .accessibilityAddTraits(.isHeader)
                .accessibilityIdentifier("pairing.memberName")

            Text(identity.api)
                .font(.subheadline)
                .foregroundStyle(.secondary)
        }
        .padding(24)
        .frame(maxWidth: .infinity)
        .background(PairingPalette.cardBackground, in: RoundedRectangle(cornerRadius: 16))
    }

    private func noticeCard(_ notice: PairingNotice) -> some View {
        HStack(alignment: .top, spacing: 12) {
            Image(systemName: notice.kind == .error ? "exclamationmark.circle.fill" : "info.circle.fill")
                .foregroundStyle(notice.kind == .error ? .red : .blue)
                .accessibilityHidden(true)

            Text(notice.message)
                .font(.subheadline)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(14)
        .background(
            PairingPalette.noticeBackground(notice.kind),
            in: RoundedRectangle(cornerRadius: 12)
        )
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("pairing.noticeBanner")
    }
}

/// Shown in the paired shell while a replacement pairing is pending or the pairing data needs
/// attention (REQ-04).
struct PendingPairingBanner: View {
    let message: String
    /// What **View** opens, for VoiceOver.
    let viewLabel: String
    let onView: () -> Void

    var body: some View {
        HStack(alignment: .center, spacing: 12) {
            Image(systemName: "hourglass")
                .foregroundStyle(.orange)
                .accessibilityHidden(true)

            Text(message)
                .font(.subheadline)
                .frame(maxWidth: .infinity, alignment: .leading)

            Button(action: onView) {
                Text("View")
                    .frame(minWidth: 44, minHeight: 44)
                    .contentShape(Rectangle())
            }
            .accessibilityLabel(viewLabel)
            .accessibilityIdentifier("pairing.viewPendingButton")
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 4)
        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 12))
    }
}

/// A pairing notice for the paired shell, such as a replacement that failed (REQ-04).
struct PairingNoticeBanner: View {
    let notice: PairingNotice
    let onDismiss: () -> Void

    var body: some View {
        HStack(alignment: .center, spacing: 12) {
            Image(systemName: notice.kind == .error ? "exclamationmark.circle.fill" : "info.circle.fill")
                .foregroundStyle(notice.kind == .error ? .red : .blue)
                .accessibilityHidden(true)

            Text(notice.message)
                .font(.subheadline)
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityIdentifier("pairing.shellBanner")

            Button(action: onDismiss) {
                Image(systemName: "xmark")
                    .frame(minWidth: 44, minHeight: 44)
                    .contentShape(Rectangle())
            }
            .accessibilityLabel("Dismiss")
            .accessibilityIdentifier("pairing.dismissBannerButton")
        }
        .padding(14)
        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 12))
    }
}

private struct PastePairingLinkSheet: View {
    let onPasteFromClipboard: () -> Void
    let onSubmitLink: (String) -> Void

    @Environment(\.dismiss) private var dismiss
    @State private var linkText = ""

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("subspace://pair#…", text: $linkText, axis: .vertical)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .keyboardType(.URL)
                        .lineLimit(2...5)
                        .accessibilityIdentifier("pairing.pasteField")

                    Button {
                        linkText = ""
                        onPasteFromClipboard()
                    } label: {
                        Label("Paste from clipboard", systemImage: "doc.on.clipboard")
                    }
                    .accessibilityIdentifier("pairing.pasteFromClipboardButton")
                } header: {
                    Text("Pairing link")
                } footer: {
                    Text("The link is never logged or stored outside device-only Keychain storage.")
                }

                Section {
                    Button {
                        let submitted = linkText
                        linkText = ""
                        onSubmitLink(submitted)
                    } label: {
                        Text("Pair")
                            .frame(maxWidth: .infinity)
                    }
                    .disabled(linkText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    .accessibilityIdentifier("pairing.submitLinkButton")
                }
            }
            .navigationTitle("Paste link")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") {
                        linkText = ""
                        dismiss()
                    }
                }
            }
            .onDisappear {
                linkText = ""
            }
        }
    }
}

#if DEBUG
#Preview("Unpaired") {
    PairingView(
        model: PairingModel(
            service: FakePairingService(),
            store: InMemoryPairingIdentityStore()
        )
    )
}

#Preview("Unresolved") {
    let pending = PendingPairingIdentity(
        api: "https://api.example.com",
        caFingerprint: nil,
        expiresAtUnixSeconds: 1_800_000_600,
        deviceKey: DeviceKeyMaterial(
            keyReference: "preview-key",
            certificate: "preview-certificate",
            storedInSecureEnclave: false
        ),
        tokenProfile: DeviceTokenProfile(audience: "https://api.example.com"),
        deviceLabel: "iPhone (Preview)",
        inviteRefusedAsUnusable: false,
        redemptionSettled: false
    )
    let record = PendingPairingRecord(identity: pending, rawLink: "subspace://pair#preview")
    let store = InMemoryPairingIdentityStore(pendingRecord: record)
    let model = PairingModel(service: FakePairingService(), store: store)
    return PairingView(model: model)
}
#endif
