import SwiftUI

/// Settings: the paired member and device with Unpair (REQ-04, REQ-09), then the network mode
/// and tailnet (REQ-05).
struct SettingsView: View {
    @Bindable var pairingModel: PairingModel
    let networkService: NetworkServiceProtocol
    @State private var isConfirmingUnpair = false
    @State private var confirmingLeave = false

    var body: some View {
        Form {
            if let identity = pairingModel.confirmedIdentity {
                Section("Account") {
                    LabeledContent("Member", value: identity.member.displayName)
                        .accessibilityIdentifier("settings.memberName")

                    LabeledContent("Deployment", value: identity.api)
                        .accessibilityIdentifier("settings.deploymentAPI")
                }

                Section("Device") {
                    LabeledContent("Trust", value: trustDescription(identity.trustMode))
                    LabeledContent(
                        "Key storage",
                        value: identity.deviceKey.storedInSecureEnclave ? "Secure Enclave" : "Device Keychain"
                    )
                }

                Section {
                    Button(role: .destructive) {
                        isConfirmingUnpair = true
                    } label: {
                        if pairingModel.isUnpairing {
                            HStack(spacing: 8) {
                                ProgressView()
                                Text("Unpairing…")
                            }
                        } else {
                            Text("Unpair")
                        }
                    }
                    .disabled(pairingModel.isUnpairing)
                    .accessibilityIdentifier("settings.unpairButton")
                } footer: {
                    Text("Unpairing asks the deployment to revoke this device when reachable, then removes local data either way. Your other devices keep working.")
                }
            } else {
                Section {
                    Text(
                        pairingModel.isAvailable
                            ? "This device is not paired."
                            : "Pairing is not available in this build yet."
                    )
                    .foregroundStyle(.secondary)
                }
            }

            Section {
                ForEach(NetworkMode.allCases) { mode in
                    modeRow(for: mode)
                }
            } header: {
                Text("Network mode")
            } footer: {
                VStack(alignment: .leading) {
                    Text("This setting takes effect once the app connects.")
                    if !networkService.isTailnetMember {
                        Text("Embedded mode becomes available once the device has joined the tailnet.")
                    }
                }
            }

            Section("Active route") {
                LabeledContent("Effective mode") {
                    Text(networkService.effectiveMode.title)
                        .foregroundStyle(.secondary)
                        .accessibilityIdentifier("effective-network-mode")
                }
            }

            Section {
                LabeledContent("Embedded node") {
                    Text(networkService.nodeState.label)
                        .foregroundStyle(.secondary)
                        .accessibilityIdentifier("embedded-node-status")
                }

                if networkService.isTailnetMember {
                    Button(role: .destructive) {
                        confirmingLeave = true
                    } label: {
                        Text("Leave tailnet")
                    }
                    .disabled(networkService.isLeaving)
                    .accessibilityIdentifier("leave-tailnet-button")
                }
            } header: {
                Text("Tailnet")
            } footer: {
                if let error = networkService.lastError {
                    Text(error)
                        .foregroundStyle(.red)
                }
            }
        }
        .navigationTitle("Settings")
        .confirmationDialog(
            "Unpair this device?",
            isPresented: $isConfirmingUnpair,
            titleVisibility: .visible
        ) {
            Button("Unpair", role: .destructive) {
                Task {
                    await pairingModel.unpair()
                }
            }
            .accessibilityIdentifier("settings.confirmUnpairButton")

            Button("Cancel", role: .cancel) {}
        } message: {
            Text("This device's identity and local data will be removed. If the deployment cannot be reached, revoke this device from Desktop afterwards.")
        }
        .alert("Leave tailnet?", isPresented: $confirmingLeave) {
            Button("Cancel", role: .cancel) {}
            Button("Leave tailnet", role: .destructive) {
                Task {
                    await networkService.leaveTailnet()
                }
            }
        } message: {
            Text("""
                This device will stop using the embedded network. Rejoining needs a new pre-auth key, \
                and a deployment that can only be reached through the tailnet will become unreachable.
                """)
        }
        .task {
            await networkService.refresh()
        }
        .onChange(of: networkService.lastError) { _, message in
            if let message {
                AccessibilityNotification.Announcement(message).post()
            }
        }
    }

    @ViewBuilder
    private func modeRow(for mode: NetworkMode) -> some View {
        let isSelected = networkService.requestedMode == mode
        let isDisabled = networkService.isLeaving || (mode == .embedded && !networkService.isTailnetMember)

        Button {
            Task {
                await networkService.selectMode(mode)
            }
        } label: {
            HStack(alignment: .top, spacing: 12) {
                VStack(alignment: .leading, spacing: 4) {
                    Text(mode.title)
                        .foregroundStyle(isDisabled ? .secondary : .primary)
                    Text(mode.explanation)
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                }
                Spacer(minLength: 8)
                if isSelected {
                    Image(systemName: "checkmark")
                        .foregroundStyle(Color.accentColor)
                        .accessibilityHidden(true)
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(isDisabled)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(isSelected ? .isSelected : [])
        .accessibilityIdentifier("network-mode-\(mode.rawValue)")
    }

    private func trustDescription(_ trustMode: PairingTrustMode) -> String {
        switch trustMode {
        case .systemTrust:
            return "System trust"
        case .pinnedRoot:
            return "Pinned private root"
        }
    }
}

#if DEBUG
#Preview("Paired settings") {
    let identity = ConfirmedPairingIdentity(
        api: "https://api.example.com",
        caFingerprint: nil,
        deviceKey: DeviceKeyMaterial(
            keyReference: "preview-key",
            certificate: "preview-certificate",
            storedInSecureEnclave: true
        ),
        tokenProfile: DeviceTokenProfile(audience: "https://api.example.com"),
        member: PairedMember(userID: "member-1", displayName: "Corin Tarrowmere"),
        pairedAt: Date()
    )
    let store = InMemoryPairingIdentityStore(confirmedIdentity: identity)
    let model = PairingModel(service: FakePairingService(), store: store)
    return NavigationStack {
        SettingsView(pairingModel: model, networkService: NetworkController())
    }
}
#endif
