import SwiftUI

struct ChannelsView: View {
    @State private var model: ChannelsViewModel

    init(service: any ChannelsService) {
        _model = State(initialValue: ChannelsViewModel(service: service))
    }

    var body: some View {
        NavigationSplitView {
            List(selection: $model.selection) {
                ForEach(model.snapshot.networks) { network in
                    Section(network.name) {
                        ForEach(network.buffers) { buffer in
                            NavigationLink(value: buffer.id) {
                                BufferRow(buffer: buffer)
                            }
                        }
                    }
                }
            }
            .navigationTitle("Channels")
        } detail: {
            if let buffer = model.selectedBuffer {
                TranscriptView(buffer: buffer, model: model)
                    .id(buffer.id)
            } else {
                ContentUnavailableView("Choose a conversation", systemImage: "bubble.left.and.bubble.right")
            }
        }
        .task { await model.observe() }
    }
}

private struct BufferRow: View {
    let buffer: ChannelBuffer

    var body: some View {
        HStack {
            Image(systemName: buffer.kind == .channel ? "number" : "person")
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
        .accessibilityLabel("\(buffer.name), \(buffer.unread) unread, \(buffer.mentions) mentions")
    }
}

private struct TranscriptView: View {
    let buffer: ChannelBuffer
    @Bindable var model: ChannelsViewModel
    @State private var visibleLine: String?

    var body: some View {
        VStack(spacing: 0) {
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 16) {
                        if buffer.hasOlder {
                            Button("Load earlier messages") {
                                Task { await model.loadOlder() }
                            }
                            .disabled(model.loadingOlder)
                        }
                        ForEach(buffer.lines) { line in
                            MessageRow(line: line, model: model)
                                .id(line.id)
                        }
                        Color.clear.frame(height: 1).id("transcript-bottom")
                    }
                    .scrollTargetLayout()
                    .padding()
                }
                .scrollPosition(id: $visibleLine, anchor: .top)
                .onAppear {
                    proxy.scrollTo("transcript-bottom", anchor: .bottom)
                    Task { await model.markRead(buffer.id) }
                }
                .onChange(of: visibleLine) { _, line in
                    if line == "transcript-bottom" {
                        Task { await model.markRead(buffer.id) }
                    }
                }
                .overlay(alignment: .bottomTrailing) {
                    Button {
                        proxy.scrollTo("transcript-bottom", anchor: .bottom)
                        Task { await model.markRead(buffer.id) }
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
            if let error = model.error {
                Text(error).font(.footnote).foregroundStyle(.red)
                    .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal)
            }
            HStack(alignment: .bottom) {
                TextField("Message \(buffer.name)", text: Binding(
                    get: { model.drafts[buffer.id, default: ""] },
                    set: { model.drafts[buffer.id] = $0 }
                ), axis: .vertical)
                    .lineLimit(1...5)
                    .textFieldStyle(.roundedBorder)
                    .accessibilityIdentifier("channel-composer")
                Button("Send") { Task { await model.send(buffer.id) } }
                    .keyboardShortcut(.return, modifiers: .command)
                    .disabled(model.sending || model.drafts[buffer.id, default: ""].trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    .accessibilityIdentifier("channel-send")
            }
            .padding()
        }
        .navigationTitle(buffer.name)
        .navigationBarTitleDisplayMode(.inline)
    }
}

private struct MessageRow: View {
    let line: ChannelLine
    let model: ChannelsViewModel

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(line.author).font(.subheadline.weight(.semibold))
            Text(attributedRuns)
                .textSelection(.enabled)
            if line.replyCount > 0 {
                Text("\(line.replyCount) replies").font(.caption).foregroundStyle(.secondary)
            }
            if !line.reactions.isEmpty {
                HStack {
                    ForEach(line.reactions) { reaction in
                        Button {
                            Task { await model.react(reaction, lineID: line.id) }
                        } label: {
                            Text("\(reaction.emoji) \(reaction.count)")
                                .font(.caption)
                                .padding(.horizontal, 8).padding(.vertical, 4)
                                .background(reaction.selected ? Color.accentColor.opacity(0.2) : Color.secondary.opacity(0.12), in: Capsule())
                        }
                        .accessibilityLabel("\(reaction.emoji), \(reaction.count) reactions\(reaction.selected ? ", selected" : "")")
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
            if run.bold || run.mention { part.font = .body.bold() }
            if run.italic { part.inlinePresentationIntent = .emphasized }
            if run.underline { part.underlineStyle = .single }
            if run.strikethrough { part.strikethroughStyle = .single }
            if run.monospace { part.font = .body.monospaced() }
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
