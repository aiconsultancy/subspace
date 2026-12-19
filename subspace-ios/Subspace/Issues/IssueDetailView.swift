import SwiftUI

/// One issue from the store's snapshot. Edits and comments are drafts in `DraftStore`, read
/// through `IssuesStore.edit(for:)`, so they survive Split View resizing and conflicts.
struct IssueDetailView: View {
    private enum FocusedField: Hashable {
        case title
        case description
        case comment
    }

    let id: String
    let store: IssuesStore
    @FocusState private var focusedField: FocusedField?

    private var snapshot: IssuesSnapshot { store.snapshot }
    private var detail: IssueDetail? { snapshot.details[id] }
    private var status: IssuesSnapshot.DetailStatus? { snapshot.openIssue?.id == id ? snapshot.openIssue?.status : nil }
    private var draftEdit: DraftStore.Edit? { store.edit(for: id) }
    /// The edit the screen shows: none while the project does not allow editing.
    private var edit: DraftStore.Edit? { isEditing ? draftEdit : nil }
    private var isEditing: Bool { control == .editing }

    enum EditorControl: Equatable {
        case edit
        case editing
        /// A draft exists but the project no longer allows edits: offer only to discard it.
        case discardOnly
        case none
    }

    static func editorControl(hasEdit: Bool, canEdit: Bool) -> EditorControl {
        switch (hasEdit, canEdit) {
        case (true, true): .editing
        case (true, false): .discardOnly
        case (false, true): .edit
        case (false, false): .none
        }
    }

    private var control: EditorControl {
        Self.editorControl(hasEdit: draftEdit != nil, canEdit: detail.map(snapshot.canEdit) ?? false)
    }

    private var commandReturnTargetsEditSave: Bool {
        isEditing && focusedField != .comment
    }

    var body: some View {
        Group {
            if let detail, !isUnavailable {
                detailScrollView(detail)
            } else if let failure = shownFailure {
                ContentUnavailableView {
                    Label(failure.screenTitle, systemImage: "exclamationmark.triangle")
                } description: {
                    Text(failure.screenMessage)
                } actions: {
                    Button("Try again") {
                        Task { await store.open(id) }
                    }
                    .buttonStyle(.borderedProminent)
                }
            } else {
                ProgressView("Loading issue…")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .navigationTitle(detail?.fields.identifier ?? "Issue")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                switch control {
                case .editing, .discardOnly:
                    Button("Cancel") {
                        store.drafts.cancelEditing(id)
                    }
                case .edit:
                    if let detail {
                        Button("Edit") {
                            store.drafts.beginEditing(detail)
                        }
                        .accessibilityIdentifier("issueDetail.editButton")
                    }
                case .none:
                    EmptyView()
                }
            }
        }
        .environment(\.issueMarkdownCache, store.markdownCache)
        .task(id: id) {
            await store.open(id)
        }
    }

    private var isUnavailable: Bool {
        if case .unavailable = status { return true }
        return false
    }

    private var shownFailure: IssueFailure? {
        switch status {
        case .failed(let failure), .unavailable(let failure): failure
        default: nil
        }
    }

    private func editField(_ field: WritableKeyPath<DraftStore.Edit, String>) -> Binding<String> {
        Binding(
            get: { store.edit(for: id)?[keyPath: field] ?? "" },
            set: { store.drafts.edits[id]?[keyPath: field] = $0 }
        )
    }

    private var commentDraft: Binding<String> {
        Binding(
            get: { store.drafts.comments[id] ?? "" },
            set: { store.drafts.comments[id] = $0.isEmpty ? nil : $0 }
        )
    }

    private func detailScrollView(_ detail: IssueDetail) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                if case .failed(let failure) = status, failure == .offline || failure == .network {
                    IssueOfflineBanner(failure: .offline, lastReadAt: snapshot.lastReadAt) {
                        Task { await store.open(id) }
                    }
                }

                if let notice = snapshot.openIssue?.id == id ? snapshot.openIssue?.notice : nil {
                    noticeBanner(text: notice, isWarning: true)
                        .accessibilityIdentifier("issueDetail.noticeBanner")
                }

                if let conflict = edit?.conflict {
                    VStack(alignment: .leading, spacing: 6) {
                        if let serverTitle = conflict.title {
                            Text("Server title: \(serverTitle)")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                                .accessibilityIdentifier("issueDetail.serverTitleConflict")
                        }
                        if let serverDescription = conflict.description {
                            Text("Server description: \(serverDescription.isEmpty ? "Empty" : serverDescription)")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                                .accessibilityIdentifier("issueDetail.serverDescriptionConflict")
                        }
                        Button("Keep my changes") {
                            store.drafts.keepMine(id)
                        }
                    }
                }

                headerSection(detail)
                propertiesSection(detail)
                Divider()
                descriptionSection(detail)
                Divider()
                commentsSection(detail)
            }
            .padding(16)
            .frame(maxWidth: 740, alignment: .leading)
        }
        .refreshable {
            await store.open(id)
        }
    }

    private func noticeBanner(text: String, isWarning: Bool) -> some View {
        HStack(alignment: .top, spacing: 10) {
            Image(
                systemName: isWarning
                    ? "arrow.triangle.2.circlepath.circle.fill"
                    : "exclamationmark.circle.fill"
            )
            .foregroundStyle(isWarning ? .orange : .red)
            .accessibilityHidden(true)
            Text(text)
                .font(.subheadline)
            Spacer()
            Button {
                store.dismissNotice(id)
            } label: {
                Image(systemName: "xmark")
                    .font(.caption.weight(.bold))
            }
            .accessibilityLabel("Dismiss notice")
        }
        .padding(12)
        .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 10))
    }

    @ViewBuilder
    private func headerSection(_ detail: IssueDetail) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Text(detail.fields.identifier)
                    .font(.subheadline.monospaced().weight(.semibold))
                    .foregroundStyle(.secondary)
                Text("·")
                    .foregroundStyle(.secondary)
                    .accessibilityHidden(true)
                Text(snapshot.project(of: detail).map { "\($0.key) · \($0.name)" } ?? detail.fields.projectKey)
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .accessibilityIdentifier("issueDetail.project")
            }

            if let parent = detail.parent {
                Label("Parent: \(parent.identifier) · \(parent.title)", systemImage: "arrow.turn.left.up")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .accessibilityIdentifier("issueDetail.parentReference")
            }

            if isEditing {
                TextField("Issue title", text: editField(\.title))
                    .font(.title3.weight(.semibold))
                    .textFieldStyle(.roundedBorder)
                    .focused($focusedField, equals: .title)
                    .accessibilityIdentifier("issueDetail.titleField")
            } else {
                Text(detail.fields.title)
                    .font(.title2.weight(.semibold))
                    .accessibilityIdentifier("issueDetail.title")
                    .accessibilityAddTraits(.isHeader)
            }
        }
    }

    private func propertiesSection(_ detail: IssueDetail) -> some View {
        let canEdit = snapshot.canEdit(detail)
        let states = snapshot.project(of: detail)?.states.nilIfEmpty ?? [IssueWorkflowState(
            id: detail.fields.state.id, projectId: detail.fields.projectId, name: detail.fields.state.name,
            kind: detail.fields.state.kind, position: 0, isDefault: true
        )]
        let assignees = snapshot.catalogue?.assignees ?? []
        let shownState = edit.flatMap { edit in states.first { $0.id == edit.stateId } }
            .map { IssueStateSummary(id: $0.id, name: $0.name, kind: $0.kind) } ?? detail.fields.state
        let shownAssignee: IssuePerson? = if let edit {
            assignees.first { $0.userId == edit.assigneeId }
                ?? (detail.fields.assignee?.userId == edit.assigneeId ? detail.fields.assignee : nil)
        } else {
            detail.fields.assignee
        }

        return VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text("State")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                Spacer()
                if canEdit {
                    Menu {
                        ForEach(states) { state in
                            Button {
                                if isEditing {
                                    store.drafts.edits[id]?.stateId = state.id
                                } else {
                                    Task { await store.changeState(id, to: state.id) }
                                }
                            } label: {
                                Label(state.name, systemImage: state.kind.symbol)
                            }
                        }
                    } label: {
                        Label(shownState.name, systemImage: shownState.kind.symbol)
                            .font(.subheadline.weight(.medium))
                    }
                    .accessibilityIdentifier("issueDetail.statePicker")
                    .accessibilityLabel("State, \(shownState.name)")
                } else {
                    Label(shownState.name, systemImage: shownState.kind.symbol)
                        .font(.subheadline)
                        .accessibilityIdentifier("issueDetail.stateValue")
                }
            }

            HStack {
                Text("Assignee")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                Spacer()
                if canEdit {
                    Menu {
                        Button("Unassigned") {
                            if isEditing {
                                store.drafts.edits[id]?.assigneeId = nil
                            } else {
                                Task { await store.changeAssignee(id, to: nil) }
                            }
                        }
                        ForEach(assignees) { person in
                            Button(person.factLabel) {
                                if isEditing {
                                    store.drafts.edits[id]?.assigneeId = person.userId
                                } else {
                                    Task { await store.changeAssignee(id, to: person.userId) }
                                }
                            }
                        }
                    } label: {
                        Label(
                            shownAssignee?.factLabel ?? "Unassigned",
                            systemImage: "person"
                        )
                        .font(.subheadline.weight(.medium))
                    }
                    .accessibilityIdentifier("issueDetail.assigneePicker")
                    .accessibilityLabel(
                        "Assignee, \(shownAssignee?.factLabel ?? "Unassigned")"
                    )
                } else {
                    Label(
                        shownAssignee?.factLabel ?? "Unassigned",
                        systemImage: "person"
                    )
                    .font(.subheadline)
                    .accessibilityIdentifier("issueDetail.assigneeValue")
                }
            }

            HStack {
                Text("Priority")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                Spacer()
                Label(detail.fields.priority.label, systemImage: detail.fields.priority.symbol)
                    .font(.subheadline)
            }

            HStack(alignment: .top) {
                Text("Labels")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                Spacer()
                if detail.fields.labels.isEmpty {
                    Text("None")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                } else {
                    IssueFlowLayout {
                        ForEach(detail.fields.labels) { label in
                            Text(label.name)
                                .font(.caption.weight(.medium))
                                .padding(.horizontal, 8)
                                .padding(.vertical, 3)
                                .background(Color(.tertiarySystemFill), in: Capsule())
                        }
                    }
                    .accessibilityIdentifier("issueDetail.labels")
                }
            }
        }
        .padding(12)
        .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 10))
    }

    @ViewBuilder
    private func descriptionSection(_ detail: IssueDetail) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Description")
                .font(.headline)
                .accessibilityAddTraits(.isHeader)

            if isEditing {
                TextField(
                    "Markdown description",
                    text: editField(\.description),
                    axis: .vertical
                )
                .lineLimit(4...12)
                .textFieldStyle(.roundedBorder)
                .focused($focusedField, equals: .description)
                .accessibilityIdentifier("issueDetail.descriptionField")

                HStack {
                    Spacer()
                    if commandReturnTargetsEditSave {
                        saveChangesButton
                            .keyboardShortcut(.return, modifiers: .command)
                    } else {
                        saveChangesButton
                    }
                }
            } else if let description = detail.description,
                !description.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            {
                IssueMarkdownView(
                    markdown: description,
                    cacheKey: .init(id: "description:\(detail.id)", revision: 0)
                )
                    .accessibilityIdentifier("issueDetail.markdownDescription")
            } else {
                Text("No description provided.")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            }
        }
    }

    private var saveChangesButton: some View {
        Button("Save changes") {
            focusedField = nil
            Task { await store.save(id) }
        }
        .buttonStyle(.borderedProminent)
        .disabled(snapshot.saving.contains(id) || edit?.conflict != nil)
        .accessibilityIdentifier("issueDetail.saveButton")
    }

    private func commentsSection(_ detail: IssueDetail) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("Comments (\(detail.comments.count))")
                .font(.headline)
                .accessibilityAddTraits(.isHeader)

            if detail.comments.isEmpty {
                Text("No comments yet.")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            } else {
                LazyVStack(alignment: .leading, spacing: 12) {
                    ForEach(detail.comments) { comment in
                        VStack(alignment: .leading, spacing: 6) {
                            HStack {
                                Text(comment.author.attribution)
                                    .font(.caption.weight(.semibold))
                                Spacer()
                                if let date = try? Date(comment.createdAt, strategy: .iso8601) {
                                    Text(date, format: .dateTime.day().month().year().hour().minute())
                                        .font(.caption2)
                                        .foregroundStyle(.secondary)
                                }
                            }
                            IssueMarkdownView(
                                markdown: comment.body,
                                cacheKey: .init(id: "comment:\(comment.id)", revision: comment.version)
                            )
                        }
                        .padding(12)
                        .background(
                            Color(.secondarySystemBackground),
                            in: RoundedRectangle(cornerRadius: 10)
                        )
                        .accessibilityIdentifier("issueDetail.comment.\(comment.id)")
                    }
                }
            }

            HStack(alignment: .bottom, spacing: 8) {
                TextField("Add a comment…", text: commentDraft, axis: .vertical)
                    .lineLimit(1...5)
                    .textFieldStyle(.roundedBorder)
                    .focused($focusedField, equals: .comment)
                    .accessibilityIdentifier("issueDetail.commentField")
                    .accessibilityLabel("Add a comment")

                if commandReturnTargetsEditSave {
                    sendCommentButton
                } else {
                    sendCommentButton
                        .keyboardShortcut(.return, modifiers: .command)
                }
            }
        }
    }

    private var sendCommentButton: some View {
        Button {
            Task { await store.comment(on: id) }
        } label: {
            Label("Send", systemImage: "paperplane.fill")
        }
        .buttonStyle(.borderedProminent)
        .disabled(
            snapshot.commenting.contains(id)
                || commentDraft.wrappedValue.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        )
        .accessibilityIdentifier("issueDetail.sendCommentButton")
    }
}

private extension Array {
    var nilIfEmpty: Self? { isEmpty ? nil : self }
}
