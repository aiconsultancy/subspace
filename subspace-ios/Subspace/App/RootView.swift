import SwiftUI

struct RootView: View {
    var channelsService: (any ChannelsService)?
    @Bindable var pairingModel: PairingModel
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var selection: AppSection? = AppSection.defaultSelection

    var body: some View {
        #if DEBUG
        if let channelsService {
            ChannelsView(service: channelsService)
            .dynamicTypeSize(
                ProcessInfo.processInfo.arguments.contains("-channels-accessibility-testing")
                    ? .accessibility3 : dynamicTypeSize
            )
        } else {
            pairingGate
        }
        #else
        pairingGate
        #endif
    }

    @ViewBuilder private var pairingGate: some View {
        Group {
            if pairingModel.isPaired {
                pairedShell
            } else {
                PairingView(model: pairingModel)
            }
        }
        .alert(
            "Replace paired device?",
            isPresented: Binding(
                get: { pairingModel.pendingReplacementLink != nil },
                set: { isPresented in
                    if !isPresented {
                        pairingModel.cancelReplaceExistingIdentity()
                    }
                }
            )
        ) {
            Button("Replace", role: .destructive) {
                Task {
                    await pairingModel.confirmReplaceExistingIdentity()
                }
            }
            Button("Cancel", role: .cancel) {
                pairingModel.cancelReplaceExistingIdentity()
            }
        } message: {
            if let link = pairingModel.pendingReplacementLink {
                Text("Pairing with \(link.api) will replace your current device identity once the new pairing is confirmed.")
            }
        }
    }

    @ViewBuilder
    private var pairedShell: some View {
        if sizeClass == .regular {
            NavigationSplitView {
                List(AppSection.allCases, selection: $selection) { section in
                    Label(section.title, systemImage: section.symbol)
                        .tag(section as AppSection?)
                }
                .navigationTitle("Subspace")
            } detail: {
                sectionView(for: selection ?? AppSection.defaultSelection)
            }
        } else {
            TabView(selection: $selection) {
                ForEach(AppSection.allCases) { section in
                    NavigationStack {
                        sectionView(for: section)
                    }
                    .tabItem { Label(section.title, systemImage: section.symbol) }
                    .tag(section as AppSection?)
                }
            }
        }
    }

    @ViewBuilder
    private func sectionView(for section: AppSection) -> some View {
        switch section {
        case .channels, .issues:
            PlaceholderView(
                section: section,
                memberName: pairingModel.confirmedIdentity?.member.displayName
            )
        case .settings:
            SettingsView(pairingModel: pairingModel)
        }
    }
}

private struct PlaceholderView: View {
    let section: AppSection
    let memberName: String?

    var body: some View {
        ContentUnavailableView(
            section.title,
            systemImage: section.symbol,
            description: Text(memberName.map { "Signed in as \($0)" } ?? "Not paired yet")
        )
        .navigationTitle(section.title)
        .accessibilityIdentifier("subspace.pane.\(section.rawValue.lowercased())")
    }
}
