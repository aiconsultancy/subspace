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

                    if let email = identity.member.email, !email.isEmpty {
                        LabeledContent("Email", value: email)
                    }

                    if let organisation = identity.member.organisationName, !organisation.isEmpty {
                        LabeledContent("Organisation", value: organisation)
                    }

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
                    Text("This device is not paired.")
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

#Preview("Paired settings") {
    let identity = ConfirmedPairingIdentity(
        api: "https://api.example.com",
        caFingerprint: nil,
        deviceKey: DeviceKeyMaterial(
            keyReference: "preview-key",
            certificateDER: Data(),
            fingerprint: String(repeating: "a", count: 64),
            storedInSecureEnclave: true
        ),
        tokenProfile: DeviceTokenProfile(audience: "https://api.example.com"),
        member: PairedMember(
            userID: "member-1",
            displayName: "Corin Tarrowmere",
            email: "corin@example.com",
            organisationName: "Example Fleet"
        ),
        pairedAt: Date()
    )
    let store = InMemoryPairingIdentityStore(confirmedIdentity: identity)
    let model = PairingModel(service: FakePairingService(), store: store)
    return NavigationStack {
        SettingsView(pairingModel: model)
    }
}
