import SwiftUI

public struct IssueCreateSheet: View {
    @Environment(\.dismiss) private var dismiss
    @State private var viewModel: IssueCreateViewModel
    @FocusState private var isTitleFocused: Bool
    private let onAppearViewModel: (IssueCreateViewModel) -> Void
    private let onCreated: (IssueDetail) -> Void

    public init(
        service: any IssuesService,
        projects: [IssueProject],
        defaultProjectScope: IssueProjectScope = .allProjects,
        onAppearViewModel: @escaping (IssueCreateViewModel) -> Void = { _ in },
        onDeviceRevoked: @escaping () -> Void = {},
        onAccountForbidden: @escaping () -> Void = {},
        onCreated: @escaping (IssueDetail) -> Void
    ) {
        _viewModel = State(
            initialValue: IssueCreateViewModel(
                service: service,
                projects: projects,
                defaultProjectScope: defaultProjectScope,
                onDeviceRevoked: onDeviceRevoked,
                onAccountForbidden: onAccountForbidden
            )
        )
        self.onAppearViewModel = onAppearViewModel
        self.onCreated = onCreated
    }

    public var body: some View {
        NavigationStack {
            Form {
                if let errorMessage = viewModel.errorMessage {
                    Section {
                        Text(errorMessage)
                            .foregroundStyle(.red)
                    }
                }
                Section("Project") {
                    Picker("Project", selection: $viewModel.selectedProjectId) {
                        ForEach(viewModel.projects) { project in
                            Text("\(project.key) · \(project.name)").tag(project.id)
                        }
                    }
                }
                Section("Issue") {
                    TextField("Title", text: $viewModel.title)
                        .focused($isTitleFocused)
                        .accessibilityIdentifier("issueCreate.titleField")
                    TextField(
                        "Markdown description",
                        text: $viewModel.description,
                        axis: .vertical
                    )
                    .lineLimit(4...10)
                    .accessibilityIdentifier("issueCreate.descriptionField")
                }
            }
            .navigationTitle("New issue")
            .navigationBarTitleDisplayMode(.inline)
            .onAppear {
                isTitleFocused = true
                onAppearViewModel(viewModel)
            }
            .onDisappear {
                viewModel.cancel()
            }
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") {
                        dismiss()
                    }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Create") {
                        Task {
                            if let created = await viewModel.submit() {
                                onCreated(created)
                                dismiss()
                            }
                        }
                    }
                    .disabled(!viewModel.canSubmit)
                    .keyboardShortcut(.return, modifiers: .command)
                    .accessibilityIdentifier("issueCreate.submitButton")
                }
            }
        }
    }
}

public struct IssueQuickJumpSheet: View {
    @Environment(\.dismiss) private var dismiss
    @Bindable var viewModel: IssuesListViewModel
    @FocusState private var isQueryFocused: Bool
    let onSelect: (IssueListItem) -> Void

    public init(
        viewModel: IssuesListViewModel,
        onSelect: @escaping (IssueListItem) -> Void
    ) {
        self.viewModel = viewModel
        self.onSelect = onSelect
    }

    public var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                HStack(spacing: 8) {
                    Image(systemName: "magnifyingglass")
                        .foregroundStyle(.secondary)
                        .accessibilityHidden(true)
                    TextField(
                        "Issue ID or title",
                        text: Binding(
                            get: { viewModel.quickJumpQuery },
                            set: { query in
                                Task { await viewModel.updateQuickJumpQuery(query) }
                            }
                        )
                    )
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .submitLabel(.go)
                    .focused($isQueryFocused)
                    .onSubmit {
                        if let topMatch = viewModel.quickJumpMatches.first {
                            onSelect(topMatch)
                            dismiss()
                        }
                    }
                    .accessibilityIdentifier("issues.quickJumpField")
                }
                .padding(10)
                .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 10))
                .padding(.horizontal, 16)
                .padding(.vertical, 10)

                Divider()

                if viewModel.quickJumpMatches.isEmpty {
                    ContentUnavailableView(
                        "No matching issues",
                        systemImage: "magnifyingglass",
                        description: Text("Try searching by identifier such as DEMO-12 or title keywords.")
                    )
                } else {
                    List(viewModel.quickJumpMatches) { item in
                        Button {
                            onSelect(item)
                            dismiss()
                        } label: {
                            IssueRowView(item: item)
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("issues.quickJump.row.\(item.identifier)")
                    }
                    .listStyle(.plain)
                }
            }
            .navigationTitle("Jump to issue")
            .navigationBarTitleDisplayMode(.inline)
            .onAppear {
                isQueryFocused = true
            }
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close") {
                        dismiss()
                    }
                }
            }
        }
    }
}

#if DEBUG
#Preview("Issues workspace") {
    IssuesWorkspaceView(service: FakeIssuesService.sample())
}
#endif
