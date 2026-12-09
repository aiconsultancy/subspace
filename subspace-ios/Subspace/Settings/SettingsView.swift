import SwiftUI

/// Settings screen showing the paired member and device details, plus Unpair (REQ-04, REQ-09).
struct SettingsView: View {
    @Bindable var pairingModel: PairingModel
    @State private var isConfirmingUnpair = false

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
        SettingsView(pairingModel: model)
    }
}
#endif
