import SwiftUI

struct ChannelsView: View {
    @State private var model: ChannelsViewModel
    @State private var action: NetworkAction?
    @State private var actionText = ""
    @FocusState private var composerFocused: Bool
    private let urlOpener: any ChannelURLOpener
    #if DEBUG
    private let fake: FakeChannelsService?
    #endif

    private struct NetworkAction: Identifiable {
        enum Kind { case join, query }
        let networkID: String
        let kind: Kind
        var id: String { networkID }
        var title: String { kind == .join ? "Join channel" : "New direct message" }
    }

    init(service: any ChannelsService, urlOpener: any ChannelURLOpener = SystemChannelURLOpener()) {
        _model = State(initialValue: ChannelsViewModel(service: service))
        self.urlOpener = urlOpener
        #if DEBUG
        self.fake = service as? FakeChannelsService
        #endif
    }

    var body: some View {
        NavigationSplitView {
            List(selection: $model.selection) {
                ForEach(model.snapshot.networks) { network in
                    Section {
                        ForEach(network.buffers) { buffer in
                            NavigationLink(value: buffer.id) {
                                BufferRow(buffer: buffer)
                            }
                        }
                    } header: {
                        HStack {
                            Text(network.name)
                            Spacer()
                            Menu {
                                Button("Join channel") { action = NetworkAction(networkID: network.id, kind: .join) }
                                Button("New direct message") { action = NetworkAction(networkID: network.id, kind: .query) }
                            } label: {
                                Image(systemName: "plus.circle")
                            }
                            .accessibilityLabel("Add conversation on \(network.name)")
                        }
                    }
                }
            }
            .navigationTitle("Channels")
        } detail: {
            if let buffer = model.selectedBuffer {
                TranscriptView(buffer: buffer, model: model, composerFocused: $composerFocused, injectIncoming: {
                    #if DEBUG
                    fake?.injectLine(in: buffer.id)
                    #endif
                })
                    .id(buffer.id)
            } else {
                ContentUnavailableView("Choose a conversation", systemImage: "bubble.left.and.bubble.right")
            }
        }
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                Menu("Navigate", systemImage: "keyboard") {
                    Button("Next channel") { model.moveSelection(1) }
                        .keyboardShortcut(.downArrow, modifiers: [.command, .option])
                    Button("Previous channel") { model.moveSelection(-1) }
                        .keyboardShortcut(.upArrow, modifiers: [.command, .option])
                    Button("Next unread") { model.moveSelection(1, unreadOnly: true) }
                        .keyboardShortcut("u", modifiers: [.command, .shift])
                    Button("Focus composer") { composerFocused = true }
                        .keyboardShortcut("m", modifiers: [.command, .shift])
                }
            }
        }
        .onChange(of: model.selection) { _, _ in model.replyingTo = nil }
        .onChange(of: model.error) { _, error in
            if let error { UIAccessibility.post(notification: .announcement, argument: error) }
        }
        .environment(\.openURL, OpenURLAction { url in
            guard ["http", "https"].contains(url.scheme?.lowercased() ?? "") else { return .discarded }
            urlOpener.open(url)
            return .handled
        })
        .alert(action?.title ?? "", isPresented: Binding(
            get: { action != nil },
            set: { if !$0 { action = nil; actionText = "" } }
        ), presenting: action) { action in
            TextField(action.kind == .join ? "#channel" : "Nickname", text: $actionText)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
            Button(action.title) {
                let text = actionText
                Task {
                    if action.kind == .join {
                        _ = await model.join(text, networkID: action.networkID)
                    } else {
                        _ = await model.openQuery(text, networkID: action.networkID)
                    }
                }
            }
            Button("Cancel", role: .cancel) {}
        }
        .task { await model.observe() }
    }
}

private struct BufferRow: View {
    let buffer: ChannelBuffer

    var body: some View {
        HStack {
            Image(systemName: buffer.kind == .channel ? "number" : buffer.kind == .server ? "server.rack" : "person")
                .foregroundStyle(.secondary)
            Text(buffer.name)
            Spacer()
            if buffer.unread > 0 {
                Text("\(buffer.unread)")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.secondary)
            }
            if buffer.mentions > 0 {
                Text("@\(buffer.mentions)")
                    .font(.caption.weight(.semibold))
                    .padding(.horizontal, 8).padding(.vertical, 3)
                    .background(.tint, in: Capsule())
                    .foregroundStyle(.white)
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(buffer.kind == .channel ? "Channel" : buffer.kind == .server ? "Server" : "Direct message") \(buffer.name), \(buffer.unread) unread, \(buffer.mentions) \(buffer.mentions == 1 ? "mention" : "mentions")")
    }
}

private struct TranscriptView: View {
    let buffer: ChannelBuffer
    @Bindable var model: ChannelsViewModel
    var composerFocused: FocusState<Bool>.Binding
    let injectIncoming: () -> Void
    @State private var visibleLine: String?
    @State private var nearBottom = true
    @State private var bottomVisible = false

    var body: some View {
        VStack(spacing: 0) {
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 16) {
                        if buffer.historyState != .complete {
                            Button("Load earlier messages") {
                                Task { await model.loadOlder(buffer.id) }
                            }
                            .disabled(model.loadingOlder || buffer.historyState == .loading)
                        }
                        ForEach(buffer.lines) { line in
                            MessageRow(line: line, model: model, bufferID: buffer.id)
                                .id(line.id)
                        }
                        Color.clear.frame(height: 1)
                            .id("transcript-bottom")
                            .onScrollVisibilityChange { visible in
                                bottomVisible = visible
                                if visible { Task { await model.markRead(buffer.id) } }
                            }
                    }
                    .scrollTargetLayout()
                    .padding()
                }
                .scrollPosition(id: $visibleLine, anchor: .top)
                .onScrollGeometryChange(for: Bool.self) { geometry in
                    geometry.contentSize.height - geometry.visibleRect.maxY < 80
                } action: { _, value in
                    nearBottom = value
                }
                .onAppear { proxy.scrollTo("transcript-bottom", anchor: .bottom) }
                .onChange(of: buffer.lines.last?.id) { _, _ in
                    if nearBottom { proxy.scrollTo("transcript-bottom", anchor: .bottom) }
                }
                .onChange(of: buffer) { _, updated in
                    if bottomVisible && (updated.unread > 0 || updated.mentions > 0) {
                        Task { await model.markRead(buffer.id) }
                    }
                }
                .overlay(alignment: .bottomTrailing) {
                    Button {
                        proxy.scrollTo("transcript-bottom", anchor: .bottom)
                    } label: {
                        Image(systemName: "arrow.down")
                            .padding(10)
                            .background(.regularMaterial, in: Circle())
                    }
                    .accessibilityLabel("Jump to latest message")
                    .padding()
                }
            }
            Divider()
            #if DEBUG
            if ProcessInfo.processInfo.arguments.contains("-channels-scroll-testing") {
                HStack {
                    Text("Unread \(buffer.unread), mentions \(buffer.mentions)")
                        .accessibilityIdentifier("channel-test-counts")
                    Button("Inject incoming", action: injectIncoming)
                }
            }
            #endif
            if !model.canSend(buffer.id) {
                Text("Messages are unavailable until this conversation is connected.")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal)
            }
            if let reply = model.replyingTo {
                HStack {
                    Text("Replying to \(reply.author)").font(.subheadline)
                    Spacer()
                    Button("Cancel reply") { model.replyingTo = nil }
                }.padding(.horizontal)
            }
            if let error = model.error {
                Text(error).font(.footnote).foregroundStyle(.red)
                    .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal)
                    .accessibilityAddTraits(.isStaticText)
                    .accessibilityLabel("Error: \(error)")
            }
            HStack(alignment: .bottom) {
                TextField("Message \(buffer.name)", text: Binding(
                    get: { model.drafts[buffer.id, default: ""] },
                    set: { model.drafts[buffer.id] = $0 }
                ), axis: .vertical)
                    .lineLimit(1...5)
                    .textFieldStyle(.roundedBorder)
                    .accessibilityIdentifier("channel-composer")
                    .focused(composerFocused)
                    .disabled(!model.canSend(buffer.id))
                Button("Send") { Task { await model.send(buffer.id) } }
                    .keyboardShortcut(.return, modifiers: .command)
                    .disabled(!model.canSend(buffer.id) || model.sendingBuffers.contains(buffer.id) || model.drafts[buffer.id, default: ""].trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    .accessibilityIdentifier("channel-send")
            }
            .padding()
        }
        .navigationTitle(buffer.name)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if buffer.kind == .channel {
                ToolbarItem(placement: .secondaryAction) {
                    Button("Leave channel", role: .destructive) { Task { await model.part() } }
                }
            }
        }
    }
}

private struct MessageRow: View {
    let line: ChannelLine
    let model: ChannelsViewModel
    let bufferID: String

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(line.author).font(.subheadline.weight(.semibold))
            Text(attributedRuns)
                .textSelection(.enabled)
            if let parentID = line.replyTo {
                let parent = model.selectedBuffer?.lines.first { $0.messageID == parentID }
                Text(parent.map { "Reply to \($0.author)" } ?? "Reply to an earlier message")
                    .font(.caption).foregroundStyle(.secondary)
            }
            if line.messageID != nil {
                Button("Reply") { model.replyingTo = line }
                    .font(.caption)
                    .accessibilityLabel("Reply to \(line.author)")
            }
            if !line.reactions.isEmpty {
                HStack {
                    ForEach(line.reactions) { reaction in
                        Button {
                            Task { await model.react(reaction, messageID: line.messageID, bufferID: bufferID) }
                        } label: {
                            Text("\(reaction.emoji) \(reaction.count)")
                                .font(.caption)
                                .padding(.horizontal, 8).padding(.vertical, 4)
                                .background(reaction.selected ? Color.accentColor.opacity(0.2) : Color.secondary.opacity(0.12), in: Capsule())
                        }
                        .accessibilityLabel("\(reaction.emoji), \(reaction.count) reactions\(reaction.selected ? ", selected" : "")")
                        .disabled(line.messageID == nil)
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var attributedRuns: AttributedString {
        var result = AttributedString()
        for run in line.runs {
            var part = AttributedString(run.text)
            part.foregroundColor = run.mention ? .accentColor : colour(run.colour)
            if run.monospace && (run.bold || run.mention) {
                part.font = .body.monospaced().bold()
            } else if run.monospace {
                part.font = .body.monospaced()
            } else if run.bold || run.mention {
                part.font = .body.bold()
            }
            if run.italic { part.inlinePresentationIntent = .emphasized }
            if run.underline { part.underlineStyle = .single }
            if run.strikethrough { part.strikethroughStyle = .single }
            if let url = run.link, ["http", "https"].contains(url.scheme?.lowercased() ?? "") {
                part.link = url
            }
            result.append(part)
        }
        return result
    }

    private func colour(_ colour: ChannelColour?) -> Color {
        switch colour {
        case .strong: .primary
        case .blue: .blue
        case .green: .green
        case .red: .red
        case .orange: .orange
        case .magenta: .pink
        case .yellow: .yellow
        case .cyan: .cyan
        case .muted: .secondary
        case nil: .primary
        }
    }
}

#if DEBUG
#Preview {
    ChannelsView(service: FakeChannelsService())
}
#endif
