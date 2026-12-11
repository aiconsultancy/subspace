import Foundation

enum CoreChannelsServiceError: Error, Equatable {
    case unknownConversation
}

/// The production `ChannelsService`: presents the Rust `ChannelsClient`.
///
/// The core sends coalesced `ChannelsChange` values. This adapter keeps one
/// line window per conversation and refetches it when the core says lines
/// were inserted or changed in place; otherwise it catches up with `after`
/// from the newest line it holds, so each line appears once, in order.
@MainActor
final class CoreChannelsService: ChannelsService {
    /// Lines held for a conversation before the reader asks for more.
    static let initialWindow = 200
    /// Lines added by each "load earlier" and fetched per catch-up page.
    static let page = 100
    /// The core returns at most this many lines per call.
    static let maxCall = 500
    /// The most lines kept for one conversation.
    static let maxWindow = 2_000

    private let client: any ChannelsClientProtocol
    private let forwarder: ChangeForwarder
    private var changes: Task<Void, Never>?
    private var core = ChannelsSnapshot(networks: [], buffers: [])
    private var windows: [UInt64: [IrcTranscriptLine]] = [:]
    private var presented: [UInt64: [ChannelLine]] = [:]
    private var limits: [UInt64: Int] = [:]
    private var observers: [UUID: AsyncStream<ChannelSnapshot>.Continuation] = [:]
    private(set) var snapshot = ChannelSnapshot(networks: [])

    init(client: any ChannelsClientProtocol) {
        self.client = client
        let (signals, signal) = AsyncStream<Void>.makeStream(bufferingPolicy: .bufferingNewest(1))
        forwarder = ChangeForwarder(signal: signal)
        changes = Task { @MainActor [weak self, forwarder] in
            for await _ in signals {
                guard let self, let change = forwarder.take() else { continue }
                self.apply(change)
            }
        }
        // Registering delivers a reload, which fetches the first state.
        client.setObserver(observer: forwarder)
    }

    /// Stops delivery and the core's runtime. The service shows nothing after this.
    func shutdown() {
        client.setObserver(observer: nil)
        client.shutdown()
        changes?.cancel()
        changes = nil
        for observer in observers.values { observer.finish() }
        observers.removeAll()
    }

    func snapshots() -> AsyncStream<ChannelSnapshot> {
        let id = UUID()
        let (stream, continuation) = AsyncStream<ChannelSnapshot>.makeStream(bufferingPolicy: .bufferingNewest(1))
        observers[id] = continuation
        continuation.yield(snapshot)
        continuation.onTermination = { [weak self] _ in
            Task { @MainActor in self?.observers.removeValue(forKey: id) }
        }
        return stream
    }

    // MARK: Changes

    func apply(_ change: ChannelsChange) {
        var known = Set(core.buffers.map(\.id))
        let unknownBuffer = change.buffers.contains { !known.contains($0.bufferId) }
        if change.reload || change.stateChanged || unknownBuffer {
            core = client.snapshot()
            known = Set(core.buffers.map(\.id))
            for id in Set(windows.keys).subtracting(known) { forget(id) }
        }
        if change.reload {
            for buffer in core.buffers { refetch(buffer.id) }
        } else {
            for buffer in core.buffers where windows[buffer.id] == nil { refetch(buffer.id) }
            for buffer in change.buffers where known.contains(buffer.bufferId) {
                if buffer.reset || buffer.changedInPlace {
                    refetch(buffer.bufferId)
                } else {
                    catchUp(buffer.bufferId, to: buffer.newestSeq)
                }
            }
        }
        publish()
    }

    /// Fetches the conversation's window again: its newest lines, then older
    /// pages until it holds as many as the reader has asked for.
    private func refetch(_ id: UInt64) {
        let limit = limits[id, default: Self.initialWindow]
        do {
            var window = try client.lines(buffer: id, anchor: .newest, limit: UInt32(min(limit, Self.maxCall)))
            while window.count < limit, let first = window.first {
                let older = try client.lines(
                    buffer: id, anchor: .before(seq: first.seq),
                    limit: UInt32(min(limit - window.count, Self.maxCall))
                )
                if older.isEmpty { break }
                window.insert(contentsOf: older, at: 0)
            }
            store(window, for: id)
        } catch {
            forget(id)
        }
    }

    /// Appends the lines after the newest held one. A held anchor that the
    /// core no longer has means the window moved, so it is fetched again.
    private func catchUp(_ id: UInt64, to newest: Int64?) {
        guard var window = windows[id], let last = window.last?.seq else {
            refetch(id)
            return
        }
        guard newest != last else { return }
        var seen = Set(window.map(\.seq))
        var anchor = last
        do {
            while true {
                let page = try client.lines(buffer: id, anchor: .after(seq: anchor), limit: UInt32(Self.page))
                for line in page where seen.insert(line.seq).inserted { window.append(line) }
                guard page.count == Self.page, let next = page.last?.seq else { break }
                anchor = next
                if window.count > Self.maxWindow {
                    // Stopping here would leave out the newest lines;
                    // fetch the window from the newest line backwards.
                    refetch(id)
                    return
                }
            }
        } catch {
            refetch(id)
            return
        }
        store(window, for: id)
    }

    private func store(_ window: [IrcTranscriptLine], for id: UInt64) {
        let window = Array(window.suffix(Self.maxWindow))
        windows[id] = window
        limits[id] = max(limits[id, default: Self.initialWindow], window.count)
        presented[id] = window.map(ChannelLine.init(core:))
    }

    private func forget(_ id: UInt64) {
        windows.removeValue(forKey: id)
        presented.removeValue(forKey: id)
        limits.removeValue(forKey: id)
    }

    private func publish() {
        let next = ChannelSnapshot(networks: core.networks.map { network in
            ChannelNetwork(
                id: network.id,
                name: network.name,
                buffers: core.buffers.filter { $0.key.networkId == network.id }.map { state in
                    ChannelBuffer(core: state, lines: presented[state.id] ?? [], networkName: network.name)
                },
                status: ChannelConnectionStatus(core: network.status)
            )
        })
        guard next != snapshot else { return }
        snapshot = next
        for observer in observers.values { observer.yield(next) }
    }

    // MARK: Actions

    private func buffer(_ bufferID: String) throws -> UInt64 {
        guard let id = UInt64(bufferID), core.buffers.contains(where: { $0.id == id }) else {
            throw CoreChannelsServiceError.unknownConversation
        }
        return id
    }

    func send(_ text: String, to bufferID: String, replyTo: String?) async throws -> ChannelSendOutcome {
        let id = try buffer(bufferID)
        switch try await client.sendMessage(buffer: id, text: text, replyTo: replyTo) {
        case .sent: return .sent
        case .failed: return .failed
        case .uncertain: return .uncertain
        }
    }

    func addReaction(_ emoji: String, messageID: String, in bufferID: String) async throws {
        try client.react(buffer: try buffer(bufferID), msgid: messageID, reaction: emoji)
    }

    func removeReaction(_ emoji: String, messageID: String, in bufferID: String) async throws {
        try client.unreact(buffer: try buffer(bufferID), msgid: messageID, reaction: emoji)
    }

    func join(_ name: String, on networkID: String) async throws {
        try client.joinChannel(networkId: networkID, channel: name, key: nil)
    }

    func openQuery(_ nick: String, on networkID: String) async throws {
        try client.openQuery(networkId: networkID, nick: nick)
    }

    func part(_ bufferID: String) async throws {
        try client.partChannel(buffer: try buffer(bufferID), reason: "")
    }

    /// Shows older lines the core already holds; when it holds none, asks
    /// the server's history, whose arrival refetches the larger window.
    func loadOlder(in bufferID: String) async throws {
        let id = try buffer(bufferID)
        let held = windows[id]?.count ?? 0
        limits[id] = min(max(limits[id, default: Self.initialWindow], held) + Self.page, Self.maxWindow)
        refetch(id)
        if windows[id]?.count ?? 0 <= held {
            try client.loadHistory(buffer: id, limit: UInt16(Self.page))
        }
        publish()
    }

    func markRead(_ bufferID: String) async throws {
        try client.markRead(buffer: try buffer(bufferID))
    }
}

/// Receives the core's callbacks on its delivery thread and merges them,
/// so the main actor applies the latest union of changes once.
final class ChangeForwarder: ChannelsObserver, @unchecked Sendable {
    private let lock = NSLock()
    private var pending: ChannelsChange?
    private let signal: AsyncStream<Void>.Continuation

    init(signal: AsyncStream<Void>.Continuation) {
        self.signal = signal
    }

    func onChange(change: ChannelsChange) {
        lock.withLock { pending = pending.map { $0.merged(with: change) } ?? change }
        signal.yield()
    }

    func take() -> ChannelsChange? {
        lock.withLock {
            defer { pending = nil }
            return pending
        }
    }
}

extension ChannelsChange {
    /// The union of two changes, as the core coalesces them: the newest
    /// line identity per buffer and every flag that either set.
    func merged(with later: ChannelsChange) -> ChannelsChange {
        if reload || later.reload {
            return ChannelsChange(reload: true, stateChanged: true, buffers: [])
        }
        var merged = buffers
        for change in later.buffers {
            guard let index = merged.firstIndex(where: { $0.bufferId == change.bufferId }) else {
                merged.append(change)
                continue
            }
            let earlier = merged[index]
            merged[index] = IrcBufferChange(
                bufferId: change.bufferId,
                newestSeq: [earlier.newestSeq, change.newestSeq].compactMap { $0 }.max(),
                reset: earlier.reset || change.reset,
                changedInPlace: earlier.changedInPlace || change.changedInPlace
            )
        }
        return ChannelsChange(reload: false, stateChanged: stateChanged || later.stateChanged, buffers: merged)
    }
}

// MARK: Presentation mapping

extension ChannelBuffer {
    init(core state: IrcBufferState, lines: [ChannelLine], networkName: String) {
        let kind: Kind
        let name: String
        switch state.key.target {
        case .server:
            kind = .server
            name = networkName
        case .channel(let channel):
            kind = .channel
            name = channel
        case .query(let nick):
            kind = .directMessage
            name = nick
        }
        self.init(
            id: String(state.id),
            key: ChannelBufferKey(networkID: state.key.networkId, kind: kind, name: name),
            unread: Int(clamping: state.unreadCount),
            mentions: Int(clamping: state.mentionCount),
            lines: lines,
            historyState: ChannelHistoryState(core: state.historyState),
            joined: state.joined
        )
    }
}

extension ChannelHistoryState {
    init(core: IrcHistoryState) {
        switch core {
        case .idle: self = .idle
        case .loading: self = .loading
        case .complete: self = .complete
        }
    }
}

extension ChannelConnectionStatus {
    init(core: IrcConnectionStatus) {
        switch core {
        case .disconnected: self = .disconnected
        case .connecting: self = .connecting
        case .registering: self = .registering
        case .connected: self = .connected
        case .reconnecting, .signInRefused: self = .reconnecting
        case .failed: self = .failed
        }
    }
}

extension ChannelLine {
    init(core line: IrcTranscriptLine) {
        self.init(
            id: String(line.seq),
            author: line.from ?? "",
            runs: line.runs.map(ChannelRun.init(core:)),
            reactions: line.reactions.map {
                ChannelReaction(emoji: $0.reaction, count: Int(clamping: $0.count), selected: $0.mine)
            },
            messageID: line.msgid,
            replyTo: line.replyTo
        )
    }
}

extension ChannelRun {
    init(core run: IrcStyledRun) {
        var link = run.linkUrl
        var mention = false
        switch run.reference {
        case .document(_, _, let url), .pullRequest(_, let url):
            link = link ?? url
        case .nick:
            mention = true
        default:
            break
        }
        self.init(
            text: run.text,
            colour: run.colour.map(ChannelColour.init(core:)),
            bold: run.bold,
            italic: run.italic,
            underline: run.underline,
            strikethrough: run.strikethrough,
            monospace: run.monospace,
            link: link.flatMap(URL.init(string:)),
            mention: mention
        )
    }
}

extension ChannelColour {
    init(core: IrcColour) {
        switch core {
        case .strong: self = .strong
        case .blue: self = .blue
        case .green: self = .green
        case .red: self = .red
        case .orange: self = .orange
        case .magenta: self = .magenta
        case .yellow: self = .yellow
        case .cyan: self = .cyan
        case .muted: self = .muted
        }
    }
}
