import SwiftUI

/// Creates an issue from the session's new-issue draft, which outlives the sheet.
struct IssueCreateSheet: View {
    @Environment(\.dismiss) private var dismiss
    let store: IssuesStore
    @State private var selectedProjectId: String
    @FocusState private var isTitleFocused: Bool
    private let onCreated: (IssuesSnapshot.CreatedIssue) -> Void

    init(
        store: IssuesStore,
        defaultProjectScope: IssueProjectScope = .allProjects,
        onCreated: @escaping (IssuesSnapshot.CreatedIssue) -> Void
    ) {
        self.store = store
        self.onCreated = onCreated
        let editable = store.snapshot.editableProjects
        let scoped: IssueProject? = if case .project(let key) = defaultProjectScope {
            editable.first { $0.key == key }
        } else {
            nil
        }
        _selectedProjectId = State(initialValue: (scoped ?? editable.first)?.id ?? "")
    }

    /// The project to create in: the one chosen while it stays editable, else the first that is.
    static func project(_ selected: String, among editable: [IssueProject]) -> String {
        editable.contains { $0.id == selected } ? selected : editable.first?.id ?? ""
    }

    private var draft: Binding<DraftStore.NewIssue> {
        Binding(get: { store.drafts.newIssue }, set: { store.drafts.newIssue = $0 })
    }

    private var canSubmit: Bool {
        !store.snapshot.isCreating && !selectedProjectId.isEmpty
            && !draft.wrappedValue.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    var body: some View {
        NavigationStack {
            Form {
                if let errorMessage = store.snapshot.createError {
                    Section {
                        Text(errorMessage)
                            .foregroundStyle(.red)
                    }
                }
                Section("Project") {
                    Picker("Project", selection: $selectedProjectId) {
                        ForEach(store.snapshot.editableProjects) { project in
                            Text("\(project.key) · \(project.name)").tag(project.id)
                        }
                    }
                }
                Section("Issue") {
                    TextField("Title", text: draft.title)
                        .focused($isTitleFocused)
                        .accessibilityIdentifier("issueCreate.titleField")
                    TextField("Markdown description", text: draft.description, axis: .vertical)
                        .lineLimit(4...10)
                        .accessibilityIdentifier("issueCreate.descriptionField")
                }
            }
            .navigationTitle("New issue")
            .navigationBarTitleDisplayMode(.inline)
            .onAppear {
                isTitleFocused = true
            }
            .onChange(of: store.snapshot.editableProjects) { _, editable in
                selectedProjectId = Self.project(selectedProjectId, among: editable)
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
                            await store.create(in: selectedProjectId)
                            let snapshot = store.snapshot
                            if let created = snapshot.created, snapshot.createError == nil {
                                onCreated(created)
                                dismiss()
                            }
                        }
                    }
                    .disabled(!canSubmit)
                    .keyboardShortcut(.return, modifiers: .command)
                    .accessibilityIdentifier("issueCreate.submitButton")
                }
            }
        }
    }
}

struct IssueQuickJumpSheet: View {
    @Environment(\.dismiss) private var dismiss
    let store: IssuesStore
    @FocusState private var isQueryFocused: Bool
    let onSelect: (IssueListItem) -> Void

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                HStack(spacing: 8) {
                    Image(systemName: "magnifyingglass")
                        .foregroundStyle(.secondary)
                        .accessibilityHidden(true)
                    TextField(
                        "Issue ID or title",
                        text: Binding(
                            get: { store.snapshot.quickJump?.query ?? "" },
                            set: { query in
                                Task { await store.quickJump(query) }
                            }
                        )
                    )
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .submitLabel(.go)
                    .focused($isQueryFocused)
                    .onSubmit {
                        if let topMatch = store.snapshot.quickJumpResults.first {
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

                if store.snapshot.quickJumpResults.isEmpty {
                    ContentUnavailableView(
                        "No matching issues",
                        systemImage: "magnifyingglass",
                        description: Text("Try searching by identifier such as DEMO-12 or title keywords.")
                    )
                } else {
                    List(store.snapshot.quickJumpResults) { item in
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
    IssuesWorkspaceView(store: IssuesStore(service: FakeIssuesService.sample(), drafts: DraftStore()))
}
#endif
