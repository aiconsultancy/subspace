import SwiftUI

public struct IssueDetailView: View {
    private enum FocusedField: Hashable {
        case title
        case description
        case comment
    }

    @Bindable private var viewModel: IssueDetailViewModel
    @FocusState private var focusedField: FocusedField?

    public init(viewModel: IssueDetailViewModel) {
        self.viewModel = viewModel
    }

    private var commandReturnTargetsEditSave: Bool {
        viewModel.isEditing && focusedField != .comment
    }

    public var body: some View {
        Group {
            if let detail = viewModel.detail {
                detailScrollView(detail)
            } else if case .failed(let failure) = viewModel.status {
                ContentUnavailableView {
                    Label(failure.screenTitle, systemImage: "exclamationmark.triangle")
                } description: {
                    Text(failure.screenMessage)
                } actions: {
                    Button("Try again") {
                        Task { await viewModel.load() }
                    }
                    .buttonStyle(.borderedProminent)
                }
            } else {
                ProgressView("Loading issue…")
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .navigationTitle(viewModel.detail?.fields.identifier ?? "Issue")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if viewModel.detail != nil && viewModel.canEdit {
                ToolbarItem(placement: .topBarTrailing) {
                    if viewModel.isEditing {
                        Button("Cancel") {
                            viewModel.cancelEditing()
                        }
                    } else {
                        Button("Edit") {
                            viewModel.beginEditing()
                        }
                        .accessibilityIdentifier("issueDetail.editButton")
                    }
                }
            }
        }
        .task(id: viewModel.issueId) {
            if viewModel.status == .idle {
                await viewModel.load()
            }
        }
    }

    private func detailScrollView(_ detail: IssueDetail) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                if let offlineFailure = viewModel.offlineFailure {
                    IssueOfflineBanner(
                        failure: offlineFailure,
                        lastReadAt: viewModel.lastReadAt
                    ) {
                        Task { await viewModel.load() }
                    }
                }

                if let notice = viewModel.staleVersionNotice {
                    noticeBanner(text: notice, isWarning: true)
                        .accessibilityIdentifier("issueDetail.staleVersionBanner")
                }

                if viewModel.requiresConflictResolution {
                    VStack(alignment: .leading, spacing: 6) {
                        if let serverTitle = viewModel.conflictingServerTitle {
                            Text("Server title: \(serverTitle)")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                                .accessibilityIdentifier("issueDetail.serverTitleConflict")
                        }
                        if let serverDescription = viewModel.conflictingServerDescription {
                            Text("Server description: \(serverDescription.isEmpty ? "Empty" : serverDescription)")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                                .accessibilityIdentifier("issueDetail.serverDescriptionConflict")
                        }
                        Button("Keep my changes") {
                            viewModel.keepMyConflictingChanges()
                        }
                    }
                }

                if let errorMessage = viewModel.writeErrorMessage {
                    noticeBanner(text: errorMessage, isWarning: false)
                        .accessibilityIdentifier("issueDetail.writeErrorBanner")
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
            await viewModel.load()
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
                viewModel.dismissNotices()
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
                Text(viewModel.projectDisplayName)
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

            if viewModel.isEditing {
                TextField("Issue title", text: $viewModel.draftTitle)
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
        let shownState = viewModel.displayedState ?? detail.fields.state
        let shownAssignee = viewModel.displayedAssignee

        return VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text("State")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                Spacer()
                if viewModel.canEdit {
                    Menu {
                        ForEach(viewModel.availableStates) { state in
                            Button {
                                if viewModel.isEditing {
                                    viewModel.draftStateId = state.id
                                } else {
                                    Task { await viewModel.changeState(to: state.id) }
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
                if viewModel.canEdit {
                    Menu {
                        Button("Unassigned") {
                            if viewModel.isEditing {
                                viewModel.draftAssigneeId = nil
                            } else {
                                Task { await viewModel.changeAssignee(to: nil) }
                            }
                        }
                        ForEach(viewModel.assignees) { person in
                            Button(person.factLabel) {
                                if viewModel.isEditing {
                                    viewModel.draftAssigneeId = person.userId
                                } else {
                                    Task { await viewModel.changeAssignee(to: person.userId) }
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

            if viewModel.isEditing {
                TextField(
                    "Markdown description",
                    text: $viewModel.draftDescription,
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
                IssueMarkdownView(markdown: description)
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
            Task { await viewModel.saveEdits() }
        }
        .buttonStyle(.borderedProminent)
        .disabled(viewModel.isSavingEdit || viewModel.requiresConflictResolution)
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
                        IssueMarkdownView(markdown: comment.body)
                    }
                    .padding(12)
                    .background(
                        Color(.secondarySystemBackground),
                        in: RoundedRectangle(cornerRadius: 10)
                    )
                    .accessibilityIdentifier("issueDetail.comment.\(comment.id)")
                }
            }

            HStack(alignment: .bottom, spacing: 8) {
                TextField("Add a comment…", text: $viewModel.commentDraft, axis: .vertical)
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
            Task { await viewModel.submitComment() }
        } label: {
            Label("Send", systemImage: "paperplane.fill")
        }
        .buttonStyle(.borderedProminent)
        .disabled(
            viewModel.isSendingComment
                || viewModel.commentDraft
                    .trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        )
        .accessibilityIdentifier("issueDetail.sendCommentButton")
    }
}
