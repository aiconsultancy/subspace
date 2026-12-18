import SwiftUI

struct ChannelsView: View {
    @State private var model: ChannelsViewModel
    @State private var action: NetworkAction?
    @State private var actionText = ""
    @FocusState private var composerFocused: Bool
    private let urlOpener: any ChannelURLOpener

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
                    model.injectLine(in: buffer.id)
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
    // While the reader is scrolled up, the position tracks the top visible
    // line, so lines appended below leave the view in place.
    @State private var position = ScrollPosition(edge: .bottom)
    @State private var phase: ScrollPhase = .idle
    @State private var tracker = ScrollTracker()
    private static let uncertainSend =
        "Delivery is uncertain because the connection dropped. Check the conversation before sending this again."

    private struct Metrics: Equatable {
        var bottomVisible = false
        var offset: CGFloat = 0
        var contentHeight: CGFloat = 0
        var containerHeight: CGFloat = 0
    }

    // Loading earlier lines holds the line that was first on screen where it
    // was until the reader scrolls or a new line arrives. Estimated heights of
    // unloaded rows make content height deltas inexact, so this follows the
    // line's own frame.
    private struct LineAnchor {
        var lineID: String
        var minY: CGFloat
        var lastLineID: String?
    }

    // Scroll metrics change every frame; a plain reference keeps them out of
    // view updates.
    private final class ScrollTracker {
        var metrics = Metrics()
        var lineMinY: [String: CGFloat] = [:]
        var anchor: LineAnchor?
    }

    private var userScrolling: Bool {
        phase == .tracking || phase == .interacting || phase == .decelerating
    }

    var body: some View {
        let replyAuthors = replyAuthorIndex(for: buffer.lines)
        VStack(spacing: 0) {
            ScrollView {
                VStack(spacing: 0) {
                    LazyVStack(alignment: .leading, spacing: 16) {
                        if buffer.historyState != .complete {
                            Button("Load earlier messages") {
                                if let first = buffer.lines.first, let minY = tracker.lineMinY[first.id] {
                                    tracker.anchor = LineAnchor(lineID: first.id, minY: minY, lastLineID: buffer.lines.last?.id)
                                }
                                Task { await model.loadOlder(buffer.id) }
                            }
                            .disabled(model.loadingOlderBuffers.contains(buffer.id) || buffer.historyState == .loading)
                        }
                        ForEach(buffer.lines) { line in
                            MessageRow(
                                line: line,
                                bufferID: buffer.id,
                                replyParentAuthor: line.replyTo.flatMap { replyAuthors[$0] },
                                model: model
                            )
                                .onGeometryChange(for: CGFloat.self) { $0.frame(in: .scrollView).minY } action: { minY in
                                    lineMoved(line.id, to: minY)
                                }
                        }
                    }
                    .scrollTargetLayout()
                    .padding([.horizontal, .top])
                    // The bottom marker stays outside the lazy stack, which
                    // would otherwise drop it without reporting it hidden.
                    Color.clear.frame(height: 16)
                        .onScrollVisibilityChange { visible in
                            model.transcriptBottomChanged(visible, byUser: userScrolling)
                            followLatest()
                        }
                }
            }
            .scrollPosition($position)
            .defaultScrollAnchor(.bottom, for: .initialOffset)
            .onScrollPhaseChange { _, newPhase in
                phase = newPhase
                if userScrolling { tracker.anchor = nil }
                if newPhase == .idle { followLatest() }
            }
            .onScrollGeometryChange(for: Metrics.self) { geometry in
                Metrics(
                    bottomVisible: geometry.contentSize.height - geometry.visibleRect.maxY <= 8,
                    offset: geometry.contentOffset.y + geometry.contentInsets.top,
                    contentHeight: geometry.contentSize.height,
                    containerHeight: geometry.containerSize.height
                )
            } action: { old, new in
                tracker.metrics = new
                // New lines and size changes reach the model only after this
                // layout, so it reads the bottom marker's settled position.
                let resized = new.contentHeight != old.contentHeight || new.containerHeight != old.containerHeight
                if resized || new.bottomVisible != old.bottomVisible {
                    model.transcriptBottomChanged(new.bottomVisible, byUser: !resized && userScrolling)
                }
                if resized { followLatest() }
            }
            .overlay(alignment: .bottomTrailing) {
                Button {
                    tracker.anchor = nil
                    model.jumpToLatest()
                    withAnimation { position.scrollTo(edge: .bottom) }
                } label: {
                    Image(systemName: "arrow.down")
                        .padding(10)
                        .background(.regularMaterial, in: Circle())
                }
                .accessibilityLabel("Jump to latest message")
                .padding()
            }
            Divider()
            #if DEBUG
            if ProcessInfo.processInfo.arguments.contains("-channels-scroll-testing") {
                HStack {
                    Text("Unread \(buffer.unread), mentions \(buffer.mentions)")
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
            if model.sendIsUncertain(buffer.id) {
                Label(Self.uncertainSend, systemImage: "exclamationmark.triangle")
                    .font(.footnote).foregroundStyle(.orange)
                    .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal)
                    .accessibilityIdentifier("channel-send-uncertain")
                    .onAppear { UIAccessibility.post(notification: .announcement, argument: Self.uncertainSend) }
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
                    .disabled(!model.canSubmit(buffer.id))
                    .accessibilityIdentifier("channel-send")
            }
            .padding()
        }
        .navigationTitle(buffer.name)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if buffer.kind == .channel {
                ToolbarItem(placement: .secondaryAction) {
                    Button("Leave channel", role: .destructive) { Task { await model.part(buffer.id) } }
                }
            }
        }
    }

    // Lazy rows replace estimated heights as they appear, so one scroll to the
    // end can land short. Following re-pins until the end stays visible.
    private func followLatest() {
        guard activeAnchor() == nil, model.followsLatest, !model.transcriptAtBottom, !userScrolling else { return }
        position.scrollTo(edge: .bottom)
    }

    private func activeAnchor() -> LineAnchor? {
        if let anchor = tracker.anchor, anchor.lastLineID != model.selectedBuffer?.lines.last?.id {
            tracker.anchor = nil
        }
        return tracker.anchor
    }

    private func replyAuthorIndex(for lines: [ChannelLine]) -> [String: String] {
        guard lines.contains(where: { $0.replyTo != nil }) else { return [:] }
        var index: [String: String] = [:]
        index.reserveCapacity(lines.count)
        for line in lines {
            if let messageID = line.messageID, index[messageID] == nil {
                index[messageID] = line.author
            }
        }
        return index
    }

    private func lineMoved(_ lineID: String, to minY: CGFloat) {
        tracker.lineMinY[lineID] = minY
        guard let anchor = activeAnchor(), anchor.lineID == lineID, phase == .idle else { return }
        if abs(minY - anchor.minY) > 0.5 {
            position.scrollTo(y: tracker.metrics.offset + minY - anchor.minY)
        }
    }
}

struct MessageRow: View {
    let line: ChannelLine
    let bufferID: String
    let replyParentAuthor: String?
    let model: ChannelsViewModel

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(line.author).font(.subheadline.weight(.semibold))
            Text(Self.attributedRuns(line.runs))
                .textSelection(.enabled)
            if line.replyTo != nil {
                Text(replyParentAuthor.map { "Reply to \($0)" } ?? "Reply to an earlier message")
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

    static func replyParent(of line: ChannelLine, in buffer: ChannelBuffer) -> ChannelLine? {
        guard let parentID = line.replyTo else { return nil }
        return buffer.lines.first { $0.messageID == parentID }
    }

    static func attributedRuns(_ runs: [ChannelRun]) -> AttributedString {
        var result = AttributedString()
        for run in runs {
            var part = AttributedString(run.text)
            let link = run.link.flatMap { ["http", "https"].contains($0.scheme?.lowercased() ?? "") ? $0 : nil }
            if run.mention {
                part.foregroundColor = .accentColor
            } else if run.colour != nil || link == nil {
                part.foregroundColor = colour(run.colour)
            }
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
            part.link = link
            result.append(part)
        }
        return result
    }

    private static func colour(_ colour: ChannelColour?) -> Color {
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
