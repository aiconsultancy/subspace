import SwiftUI

private struct LiveUpdatesTaskKey: Equatable {
    let isForeground: Bool
    let hasLoaded: Bool
    let projectKeys: [String]
}

/// Adaptive Issues screen for iPhone (compact stack) and iPad (split list and detail pane).
public struct IssuesWorkspaceView: View {
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Environment(\.scenePhase) private var scenePhase
    @State private var viewModel: IssuesListViewModel
    @State private var compactPath: [String] = []
    @State private var needsForegroundCatchUp: Bool = false
    @State private var isSplitLayout = false
    private let urlOpener: (any IssueURLOpening)?

    public init(
        service: any IssuesService,
        urlOpener: (any IssueURLOpening)? = nil,
        onDeviceRevokedSignal: @escaping () -> Void = {}
    ) {
        _viewModel = State(initialValue: IssuesListViewModel(
            service: service, onDeviceRevokedSignal: onDeviceRevokedSignal
        ))
        self.urlOpener = urlOpener
    }

    public init(viewModel: IssuesListViewModel, urlOpener: (any IssueURLOpening)? = nil) {
        _viewModel = State(initialValue: viewModel)
        self.urlOpener = urlOpener
    }

    private var liveTaskKey: LiveUpdatesTaskKey {
        LiveUpdatesTaskKey(
            isForeground: scenePhase == .active,
            hasLoaded: viewModel.hasLoadedContent,
            projectKeys: viewModel.projects.map(\.key).sorted()
        )
    }

    public var body: some View {
        GeometryReader { proxy in
            let useSplit = sizeClass == .regular && proxy.size.width >= 580
            Group {
                if useSplit {
                    regularSplitBody
                } else {
                    compactStackBody
                }
            }
            .onChange(of: useSplit, initial: true) { _, isSplit in
                isSplitLayout = isSplit
                if isSplit {
                    if viewModel.selectedIssueID == nil, let lastID = compactPath.last {
                        viewModel.selectedIssueID = lastID
                    }
                } else {
                    compactPath = Self.compactPathForSplitTransition(
                        selectedIssueID: viewModel.selectedIssueID
                    )
                }
            }
            .onChange(of: viewModel.selectedIssueID) { _, newValue in
                let nextPath = Self.compactPathAfterSelectionChange(newValue, currentPath: compactPath)
                if nextPath != compactPath {
                    compactPath = nextPath
                }
            }
        }
        .background {
            if shouldShowControls {
                shortcutTriggerButtons
            }
        }
        .sheet(isPresented: $viewModel.isShowingCreateSheet) {
            let createGeneration = viewModel.accessGeneration
            IssueCreateSheet(
                service: viewModel.service,
                projects: viewModel.editableProjects,
                defaultProjectScope: viewModel.filters.projectScope,
                onAppearViewModel: { viewModel.registerCreateViewModel($0) },
                onDeviceRevoked: { viewModel.handleDeviceRevoked() },
                onAccountForbidden: { viewModel.handleAccountForbidden() }
            ) { created in
                if viewModel.handleCreatedIssue(created, generation: createGeneration) {
                    selectIssue(id: created.id)
                }
            }
        }
        .sheet(isPresented: $viewModel.isShowingQuickJump) {
            IssueQuickJumpSheet(viewModel: viewModel) { chosen in
                viewModel.selectQuickJumpIssue(chosen)
                selectIssue(id: chosen.id)
            }
        }
        .task {
            if !viewModel.hasLoadedContent && viewModel.status == .idle {
                await viewModel.load()
            }
        }
        .onChange(of: scenePhase) { oldPhase, newPhase in
            if oldPhase == .background && newPhase != .active {
                needsForegroundCatchUp = true
            } else if newPhase == .background {
                needsForegroundCatchUp = true
            } else if newPhase == .active && needsForegroundCatchUp && viewModel.hasLoadedContent {
                needsForegroundCatchUp = false
                Task { await viewModel.load() }
            }
        }
        .task(id: liveTaskKey) {
            guard liveTaskKey.isForeground && liveTaskKey.hasLoaded else { return }
            await viewModel.observeLiveUpdates()
        }
        .environment(\.issueURLOpener, urlOpener)
    }

    private var regularSplitBody: some View {
        HStack(spacing: 0) {
            NavigationStack {
                listColumn(isSplitMode: true)
            }
            .frame(minWidth: 270, idealWidth: 350, maxWidth: 400)

            Divider()

            NavigationStack {
                if let selectedID = viewModel.selectedIssueID {
                    IssueDetailView(viewModel: viewModel.detailViewModel(for: selectedID))
                        .id(selectedID)
                } else {
                    ContentUnavailableView(
                        "Select an issue",
                        systemImage: "checklist",
                        description: Text("Choose an issue from the list or press ⌘K to jump to one.")
                    )
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
    }

    private var compactStackBody: some View {
        NavigationStack(path: $compactPath) {
            listColumn(isSplitMode: false)
                .navigationDestination(for: String.self) { issueID in
                    IssueDetailView(viewModel: viewModel.detailViewModel(for: issueID))
                }
        }
        .onChange(of: compactPath) { _, newPath in
            let nextSelection = Self.selectionAfterCompactPathChange(
                newPath,
                currentSelection: viewModel.selectedIssueID
            )
            if nextSelection != viewModel.selectedIssueID {
                viewModel.selectedIssueID = nextSelection
            }
        }
    }

    static func compactPathForSplitTransition(selectedIssueID: String?) -> [String] {
        selectedIssueID.map { [$0] } ?? []
    }

    static func compactPathAfterSelectionChange(_ selectedIssueID: String?, currentPath: [String]) -> [String] {
        selectedIssueID == nil ? [] : currentPath
    }

    static func selectionAfterCompactPathChange(_ compactPath: [String], currentSelection: String?) -> String? {
        compactPath.isEmpty ? nil : currentSelection
    }

    private func listColumn(isSplitMode: Bool) -> some View {
        VStack(spacing: 0) {
            if shouldShowControls {
                filterBar
                Divider()
            }
            if let offlineFailure = viewModel.offlineFailure {
                IssueOfflineBanner(
                    failure: offlineFailure,
                    lastReadAt: viewModel.lastReadAt
                ) {
                    Task { await viewModel.load() }
                }
            } else if let readErrorFailure = viewModel.readErrorFailure {
                IssueReadErrorBanner(failure: readErrorFailure) {
                    Task { await viewModel.load() }
                }
            }
            listContent(isSplitMode: isSplitMode)
        }
        .navigationTitle("Issues")
        .searchable(
            text: Binding(
                get: { viewModel.filters.searchQuery },
                set: { query in
                    Task { await viewModel.setSearchQuery(query) }
                }
            ),
            prompt: "Search issues by ID or text"
        )
        .toolbar {
            if shouldShowControls {
                ToolbarItemGroup(placement: .topBarTrailing) {
                    Button {
                        viewModel.openQuickJump()
                    } label: {
                        Label("Jump to issue", systemImage: "arrow.right.square")
                    }
                    .accessibilityIdentifier("issues.quickJumpButton")
                    .accessibilityLabel("Jump to issue")

                    Button {
                        viewModel.isShowingCreateSheet = true
                    } label: {
                        Label("New issue", systemImage: "plus")
                    }
                    .disabled(viewModel.editableProjects.isEmpty && viewModel.hasLoadedContent)
                    .accessibilityIdentifier("issues.newIssueButton")
                    .accessibilityLabel("New issue")
                }
            }
        }
    }

    private var shouldShowControls: Bool {
        if let failure = viewModel.fullScreenFailure, failure.isAccountLevel {
            return false
        }
        return true
    }

    private var filterBar: some View {
        VStack(alignment: .leading, spacing: 8) {
            Picker(
                "Issue tab",
                selection: Binding(
                    get: { viewModel.tab },
                    set: { newTab in
                        Task { await viewModel.selectTab(newTab) }
                    }
                )
            ) {
                ForEach(IssueListTab.allCases) { item in
                    Text(item.label).tag(item)
                }
            }
            .pickerStyle(.segmented)
            .accessibilityLabel("Issue view tab")

            IssueFlowLayout(horizontalSpacing: 8, verticalSpacing: 8) {
                    Button {
                        let next = !viewModel.filters.assignedToMe
                        Task { await viewModel.setAssignedToMe(next) }
                    } label: {
                        Label("Assigned to me", systemImage: "person.crop.circle")
                            .font(.subheadline.weight(.medium))
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                            .background(
                                viewModel.filters.assignedToMe
                                    ? Color.accentColor.opacity(0.18)
                                    : Color(.secondarySystemBackground),
                                in: Capsule()
                            )
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("issues.filter.assignedToMe")
                    .accessibilityLabel("Assigned to me")
                    .accessibilityValue(viewModel.filters.assignedToMe ? "On" : "Off")
                    .accessibilityAddTraits(viewModel.filters.assignedToMe ? .isSelected : [])

                    Menu {
                        Button("All projects") {
                            Task { await viewModel.selectProjectScope(.allProjects) }
                        }
                        ForEach(viewModel.projects.filter { $0.archivedAt == nil }) { project in
                            Button("\(project.key) · \(project.name)") {
                                Task { await viewModel.selectProjectScope(.project(project.key)) }
                            }
                        }
                    } label: {
                        FilterChipLabel(
                            title: projectFilterLabel,
                            symbol: "folder",
                            isActive: viewModel.filters.projectScope != .allProjects
                        )
                    }
                    .accessibilityIdentifier("issues.filter.project")
                    .accessibilityLabel("Project filter, \(projectFilterLabel)")

                    Menu {
                        Button("All states") {
                            Task { await viewModel.selectStateKind(nil) }
                        }
                        ForEach(
                            [
                                IssueStateKind.triage,
                                .started,
                                .unstarted,
                                .backlog,
                                .completed,
                                .canceled,
                                .duplicate,
                            ]
                        ) { kind in
                            Button {
                                Task { await viewModel.selectStateKind(kind) }
                            } label: {
                                Label(kind.label, systemImage: kind.symbol)
                            }
                        }
                    } label: {
                        FilterChipLabel(
                            title: stateFilterLabel,
                            symbol: "circle.dotted",
                            isActive: viewModel.filters.stateKind != nil
                        )
                    }
                    .accessibilityIdentifier("issues.filter.state")
                    .accessibilityLabel("State filter, \(stateFilterLabel)")

                    if viewModel.filters.isActive {
                        Button("Clear filters") {
                            Task { await viewModel.clearFilters() }
                        }
                        .font(.subheadline)
                        .accessibilityIdentifier("issues.filter.clear")
                    }
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
    }

    private var projectFilterLabel: String {
        switch viewModel.filters.projectScope {
        case .allProjects: "All projects"
        case .project(let key): "Project: \(key)"
        }
    }

    private var stateFilterLabel: String {
        if let kind = viewModel.filters.stateKind {
            return "State: \(kind.label)"
        }
        return "All states"
    }

    @ViewBuilder
    private func listContent(isSplitMode: Bool) -> some View {
        if let failure = viewModel.fullScreenFailure {
            ContentUnavailableView {
                Label(failure.screenTitle, systemImage: "exclamationmark.triangle")
            } description: {
                Text(failure.screenMessage)
            } actions: {
                Button("Try again") {
                    Task { await viewModel.load() }
                }
                .buttonStyle(.borderedProminent)
                .accessibilityIdentifier("issues.retryButton")
            }
        } else if viewModel.status == .loading && !viewModel.hasLoadedContent {
            ProgressView("Loading issues…")
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else if viewModel.groups.isEmpty {
            ScrollView {
                ContentUnavailableView(
                    viewModel.emptyStateMessage,
                    systemImage: "checklist",
                    description: Text("Adjust your filters or pull to refresh.")
                )
            }
            .refreshable {
                await viewModel.load()
            }
        } else {
            List {
                ForEach(viewModel.groups) { group in
                    Section {
                        ForEach(group.rows) { item in
                            Button {
                                selectIssue(id: item.id, isSplitMode: isSplitMode)
                            } label: {
                                IssueRowView(
                                    item: item,
                                    isSelected: isSplitMode && viewModel.selectedIssueID == item.id
                                )
                            }
                            .buttonStyle(.plain)
                            .accessibilityIdentifier("issues.row.\(item.identifier)")
                        }
                        groupPaginationRow(for: group)
                    } header: {
                        HStack {
                            Label(group.name, systemImage: group.kind.symbol)
                            Spacer()
                            if let total = group.total {
                                Text("\(total)")
                                    .font(.caption.monospacedDigit())
                                    .foregroundStyle(.secondary)
                            }
                        }
                        .accessibilityElement(children: .combine)
                        .accessibilityLabel(
                            "\(group.name), \(group.total ?? group.rows.count) \((group.total ?? group.rows.count) == 1 ? "issue" : "issues")"
                        )
                    }
                }
            }
            .listStyle(.insetGrouped)
            .refreshable {
                await viewModel.load()
            }
        }
    }

    @ViewBuilder
    private func groupPaginationRow(for group: IssueGroup) -> some View {
        switch group.more {
        case .none:
            EmptyView()
        case .unread:
            Button {
                Task { await viewModel.loadFirstPage(forGroup: group.key) }
            } label: {
                Label(
                    "Show \(group.total ?? 0) \(group.name.lowercased()) \(group.total == 1 ? "issue" : "issues")",
                    systemImage: "chevron.down"
                )
                .font(.subheadline)
            }
            .accessibilityIdentifier("issues.group.expand.\(group.key)")
        case .available:
            Button {
                Task { await viewModel.loadNextPage(forGroup: group.key) }
            } label: {
                Label("Load more \(group.name.lowercased()) issues", systemImage: "ellipsis")
                    .font(.subheadline)
            }
            .accessibilityIdentifier("issues.group.loadMore.\(group.key)")
        case .loading:
            HStack(spacing: 8) {
                ProgressView()
                Text("Loading more…")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            }
        case .failed:
            HStack {
                Text("Couldn't load more")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                Spacer()
                Button("Retry") {
                    Task { await viewModel.loadNextPage(forGroup: group.key) }
                }
                .font(.subheadline.weight(.semibold))
                .accessibilityIdentifier("issues.group.retry.\(group.key)")
            }
        }
    }

    private var shortcutTriggerButtons: some View {
        ZStack {
            Button("Jump to issue") {
                viewModel.openQuickJump()
            }
            .keyboardShortcut("k", modifiers: .command)

            if !viewModel.editableProjects.isEmpty || !viewModel.hasLoadedContent {
                Button("New issue") {
                    viewModel.isShowingCreateSheet = true
                }
                .keyboardShortcut("n", modifiers: .command)
            }
        }
        .frame(width: 0, height: 0)
        .opacity(0)
        .accessibilityHidden(true)
    }

    private func selectIssue(id: String, isSplitMode: Bool? = nil) {
        viewModel.selectedIssueID = id
        let useSplit = isSplitMode ?? isSplitLayout
        if !useSplit {
            compactPath = [id]
        }
    }
}

private struct FilterChipLabel: View {
    let title: String
    let symbol: String
    let isActive: Bool

    var body: some View {
        Label(title, systemImage: symbol)
            .font(.subheadline.weight(.medium))
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(
                isActive ? Color.accentColor.opacity(0.18) : Color(.secondarySystemBackground),
                in: Capsule()
            )
    }
}

/// Wrapping horizontal layout so label pills wrap cleanly under Dynamic Type.
struct IssueFlowLayout: Layout {
    var horizontalSpacing: CGFloat = 6
    var verticalSpacing: CGFloat = 6

    func sizeThatFits(
        proposal: ProposedViewSize,
        subviews: Subviews,
        cache: inout ()
    ) -> CGSize {
        let maxWidth = proposal.width ?? .infinity
        var currentX: CGFloat = 0
        var currentY: CGFloat = 0
        var lineHeight: CGFloat = 0
        var usedWidth: CGFloat = 0

        for subview in subviews {
            let size = subview.sizeThatFits(.unspecified)
            if currentX > 0 && currentX + size.width > maxWidth {
                currentX = 0
                currentY += lineHeight + verticalSpacing
                lineHeight = 0
            }
            lineHeight = max(lineHeight, size.height)
            currentX += size.width
            usedWidth = max(usedWidth, currentX)
            currentX += horizontalSpacing
        }
        return CGSize(width: usedWidth, height: currentY + lineHeight)
    }

    func placeSubviews(
        in bounds: CGRect,
        proposal: ProposedViewSize,
        subviews: Subviews,
        cache: inout ()
    ) {
        var currentX = bounds.minX
        var currentY = bounds.minY
        var lineHeight: CGFloat = 0

        for subview in subviews {
            let size = subview.sizeThatFits(.unspecified)
            if currentX > bounds.minX && currentX + size.width > bounds.maxX {
                currentX = bounds.minX
                currentY += lineHeight + verticalSpacing
                lineHeight = 0
            }
            subview.place(
                at: CGPoint(x: currentX, y: currentY),
                proposal: ProposedViewSize(size)
            )
            lineHeight = max(lineHeight, size.height)
            currentX += size.width + horizontalSpacing
        }
    }
}

public struct IssueOfflineBanner: View {
    public let failure: IssueFailure
    public let lastReadAt: Date?
    public let onRetry: () -> Void

    public init(failure: IssueFailure, lastReadAt: Date?, onRetry: @escaping () -> Void) {
        self.failure = failure
        self.lastReadAt = lastReadAt
        self.onRetry = onRetry
    }

    public var body: some View {
        let updatedText = lastReadAt.map {
            IssueSearchGrouping.updatedRelativeText(from: $0, to: Date())
        } ?? "updated just now"

        HStack(alignment: .center, spacing: 10) {
            Image(systemName: "wifi.slash")
                .foregroundStyle(.orange)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(failure.screenTitle)
                    .font(.subheadline.weight(.semibold))
                Text(failure.offlineBannerMessage(updatedText: updatedText))
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            Spacer()
            Button("Try again", action: onRetry)
                .buttonStyle(.bordered)
                .controlSize(.small)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(Color(.secondarySystemBackground))
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("issues.offlineBanner")
    }
}

public struct IssueReadErrorBanner: View {
    public let failure: IssueFailure
    public let onRetry: () -> Void

    public init(failure: IssueFailure, onRetry: @escaping () -> Void) {
        self.failure = failure
        self.onRetry = onRetry
    }

    public var body: some View {
        HStack(alignment: .center, spacing: 10) {
            Image(systemName: "exclamationmark.triangle.fill")
                .foregroundStyle(.orange)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(failure.screenTitle)
                    .font(.subheadline.weight(.semibold))
                Text(failure.screenMessage)
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            Spacer()
            Button("Try again", action: onRetry)
                .buttonStyle(.bordered)
                .controlSize(.small)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(Color(.secondarySystemBackground))
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("issues.readErrorBanner")
    }
}

public struct IssueRowView: View {
    public let item: IssueListItem
    public let isSelected: Bool

    public init(item: IssueListItem, isSelected: Bool = false) {
        self.item = item
        self.isSelected = isSelected
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Image(systemName: item.state.kind.symbol)
                    .foregroundStyle(.secondary)
                    .accessibilityHidden(true)
                Text(item.identifier)
                    .font(.caption.monospaced().weight(.semibold))
                    .foregroundStyle(.secondary)
                Spacer()
                if item.priority != .none {
                    Label(item.priority.label, systemImage: item.priority.symbol)
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
            }

            Text(item.title)
                .font(.body.weight(.medium))
                .foregroundStyle(.primary)
                .multilineTextAlignment(.leading)

            ViewThatFits(in: .horizontal) {
                metadataHStack
                metadataVStack
            }
        }
        .padding(.vertical, 4)
        .padding(.horizontal, isSelected ? 6 : 0)
        .background(
            isSelected ? Color.accentColor.opacity(0.12) : Color.clear,
            in: RoundedRectangle(cornerRadius: 8)
        )
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
        .accessibilityLabel(accessibilitySummary)
        .accessibilityAddTraits(isSelected ? .isSelected : [])
    }

    private var metadataHStack: some View {
        HStack(spacing: 8) {
            Text(item.state.name)
                .font(.caption)
                .foregroundStyle(.secondary)
            if let assignee = item.assignee {
                Label(assignee.attribution, systemImage: "person")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            ForEach(item.labels) { label in
                Text(label.name)
                    .font(.caption2.weight(.medium))
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(Color(.tertiarySystemFill), in: Capsule())
            }
        }
    }

    private var metadataVStack: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(item.state.name)
                .font(.caption)
                .foregroundStyle(.secondary)
            if let assignee = item.assignee {
                Label(assignee.attribution, systemImage: "person")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            if !item.labels.isEmpty {
                IssueFlowLayout {
                    ForEach(item.labels) { label in
                        Text(label.name)
                            .font(.caption2.weight(.medium))
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(Color(.tertiarySystemFill), in: Capsule())
                    }
                }
            }
        }
    }

    private var accessibilitySummary: String {
        var parts = [
            "\(item.identifier), \(item.title)",
            "State: \(item.state.name)",
            "Priority: \(item.priority.label)",
        ]
        if let assignee = item.assignee {
            parts.append("Assigned to \(assignee.attribution)")
        } else {
            parts.append("Unassigned")
        }
        if !item.labels.isEmpty {
            parts.append("Labels: \(item.labels.map(\.name).joined(separator: ", "))")
        }
        return parts.joined(separator: ". ")
    }
}
