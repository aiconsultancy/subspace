import SwiftUI

struct RootView: View {
    let session: AppSession
    var channelsService: (any ChannelsService)?
    @Bindable var pairingModel: PairingModel
    let networkService: NetworkServiceProtocol
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.scenePhase) private var scenePhase
    @State private var selection: AppSection?
    /// While a replacement is pending, whether the pairing screen or the paired shell shows.
    @State private var showsPendingPairing = false
    @State private var foregroundReturn = ForegroundReturnDetector()
    var issuesService: (any IssuesService)?

    init(
        session: AppSession,
        channelsService: (any ChannelsService)? = nil,
        networkService: NetworkServiceProtocol,
        initialSection: AppSection = .defaultSelection,
        issuesService: (any IssuesService)? = nil
    ) {
        self.session = session
        self.channelsService = channelsService
        self._pairingModel = Bindable(session.pairingModel)
        self.networkService = networkService
        self._selection = State(initialValue: initialSection)
        self.issuesService = issuesService
    }

    var body: some View {
        #if DEBUG
        if let channelsService {
            ChannelsView(service: channelsService)
            .dynamicTypeSize(
                ProcessInfo.processInfo.arguments.contains("-channels-accessibility-testing")
                    ? .accessibility3 : dynamicTypeSize
            )
        } else if let service = issuesService {
            IssuesWorkspaceView(service: service)
        } else {
            pairingGate
        }
        #else
        pairingGate
        #endif
    }

    @ViewBuilder private var pairingGate: some View {
        Group {
            // While a replacement is pending, the session is still the replaced identity's.
            if let paired = session.paired, pairingModel.isPaired || !showsPendingPairing {
                pairedShell
                    .id(paired.id)
            } else {
                PairingView(
                    model: pairingModel,
                    onReturnToApp: pairingModel.replacedIdentity == nil ? nil : { showsPendingPairing = false }
                )
            }
        }
        .alert(
            "Replace paired device?",
            isPresented: Binding(
                get: { pairingModel.isPaired && pairingModel.linkAwaitingApproval != nil },
                // The buttons own the outcome; dismissal must not clear the link before they run.
                set: { _ in }
            ),
            presenting: pairingModel.linkAwaitingApproval
        ) { link in
            Button("Replace", role: .destructive) {
                showsPendingPairing = true
                pairingModel.approveLink(link)
            }
            Button("Cancel", role: .cancel) {
                pairingModel.dismissLinkApproval()
            }
        } message: { link in
            Text("Pairing with \(link.displayOrigin) will replace your current device identity once the new pairing is confirmed.")
        }
        .onChange(of: pairingModel.announcedNotice) { _, message in
            if let message {
                AccessibilityNotification.Announcement(message).post()
            }
        }
        .task {
            await networkService.start()
        }
        .onChange(of: scenePhase) { _, phase in
            if foregroundReturn.record(phase) {
                Task {
                    await networkService.handleForeground()
                }
            }
        }
    }

    private var liveChannels: LiveChannels? {
        session.paired?.channels
    }

    @ViewBuilder
    private var pairedShell: some View {
        navigation
            .background {
                ZStack {
                    Button("Channels") { selection = .channels }
                        .keyboardShortcut("1", modifiers: .command)
                    Button("Issues") { selection = .issues }
                        .keyboardShortcut("2", modifiers: .command)
                }
                .frame(width: 0, height: 0)
                .opacity(0)
                .accessibilityHidden(true)
            }
    }

    @ViewBuilder private var navigation: some View {
        if sizeClass == .regular {
            NavigationSplitView {
                List(AppSection.allCases, id: \.self, selection: $selection) { section in
                    Label(section.title, systemImage: section.symbol)
                        .tag(section as AppSection?)
                }
                .navigationTitle("Subspace")
            } detail: {
                sectionView(for: selection ?? AppSection.defaultSelection)
                    .safeAreaInset(edge: .top) { pairingBanner }
            }
        } else {
            TabView(selection: $selection) {
                ForEach(AppSection.allCases) { section in
                    Group {
                        if section == .channels, liveChannels?.service != nil {
                            // Channels brings its own split navigation.
                            sectionView(for: section)
                                .safeAreaInset(edge: .top) { pairingBanner }
                        } else {
                            NavigationStack {
                                sectionView(for: section)
                                    .safeAreaInset(edge: .top) { pairingBanner }
                            }
                        }
                    }
                    .tabItem { Label(section.title, systemImage: section.symbol) }
                    .tag(section as AppSection?)
                }
            }
        }
    }

    /// A pairing notice, such as a failed replacement, shown in the content column.
    @ViewBuilder
    private var pairingBanner: some View {
        if let message = pairingModel.shellAttentionMessage {
            PendingPairingBanner(
                message: message,
                viewLabel: message == PairingModel.pendingAttentionMessage
                    ? "View pending pairing" : "View pairing data"
            ) {
                showsPendingPairing = true
            }
            .padding(.horizontal)
            .padding(.vertical, 8)
        }
        if let notice = pairingModel.transientBanner {
            PairingNoticeBanner(notice: notice) {
                pairingModel.dismissTransientBanner()
            }
            .padding(.horizontal)
            .padding(.vertical, 8)
        }
    }

    @ViewBuilder
    private func sectionView(for section: AppSection) -> some View {
        switch section {
        case .channels:
            if let service = liveChannels?.service {
                ChannelsView(service: service)
                    .id(ObjectIdentifier(service))
            } else {
                placeholder(for: section)
            }
        case .issues:
            placeholder(for: section)
        case .settings:
            SettingsView(pairingModel: pairingModel, networkService: networkService)
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("subspace.pane.settings")
        }
    }

    private func placeholder(for section: AppSection) -> PlaceholderView {
        PlaceholderView(
            section: section,
            memberName: pairingModel.confirmedIdentity?.member.displayName
        )
    }
}

private struct PlaceholderView: View {
    let section: AppSection
    let memberName: String?

    var body: some View {
        ContentUnavailableView(
            section.title,
            systemImage: section.symbol,
            description: Text(description)
        )
        .navigationTitle(section.title)
        .accessibilityIdentifier("subspace.pane.\(section.rawValue.lowercased())")
    }

    private var description: String {
        if let memberName {
            return "Signed in as \(memberName)"
        }
        return "Not paired yet"
    }
}
