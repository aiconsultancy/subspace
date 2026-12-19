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
    nonisolated static let initialWindow = 200
    /// Lines added by each "load earlier" and fetched per catch-up page.
    nonisolated static let page = 100
    /// The core returns at most this many lines per call.
    nonisolated static let maxCall = 500
    /// The most lines kept for one conversation.
    nonisolated static let maxWindow = 2_000

    private let client: any ChannelsClientProtocol
    private let worker: CoreChannelsWorker
    private let forwarder: ChangeForwarder
    private var changes: Task<Void, Never>?
    private var observers: [UUID: AsyncStream<ChannelSnapshot>.Continuation] = [:]
    private var publishedGeneration: UInt64 = 0
    private var stopped = false
    private(set) var snapshot = ChannelSnapshot(networks: [])

    init(client: any ChannelsClientProtocol) {
        self.client = client
        let worker = CoreChannelsWorker(client: client)
        self.worker = worker
        let (signals, signal) = AsyncStream<Void>.makeStream(bufferingPolicy: .bufferingNewest(1))
        forwarder = ChangeForwarder(signal: signal)
        changes = Task.detached { [weak self, forwarder, worker] in
            for await _ in signals {
                guard let change = forwarder.take() else { continue }
                let next = await worker.apply(change)
                if let next {
                    await self?.publish(next.snapshot, generation: next.generation)
                }
            }
        }
        // Registering delivers a reload, which fetches the first state.
        client.setObserver(observer: forwarder)
    }

    /// Stops delivery and the core's runtime. The service shows nothing after this.
    func shutdown() {
        stopped = true
        publishedGeneration = .max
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

    func apply(_ change: ChannelsChange) async {
        if let next = await worker.apply(change) {
            publish(next.snapshot, generation: next.generation)
        }
    }

    private func publish(_ next: ChannelSnapshot, generation: UInt64) {
        guard !stopped, generation >= publishedGeneration else { return }
        publishedGeneration = generation
        snapshot = next
        for observer in observers.values { observer.yield(next) }
    }

    // MARK: Actions

    func send(_ text: String, to bufferID: String, replyTo: String?) async throws -> ChannelSendOutcome {
        let id = try await worker.bufferID(for: bufferID)
        switch try await client.sendMessage(buffer: id, text: text, replyTo: replyTo) {
        case .sent: return .sent
        case .failed: return .failed
        case .uncertain: return .uncertain
        }
    }

    func addReaction(_ emoji: String, messageID: String, in bufferID: String) async throws {
        try await worker.addReaction(emoji, messageID: messageID, in: bufferID)
    }

    func removeReaction(_ emoji: String, messageID: String, in bufferID: String) async throws {
        try await worker.removeReaction(emoji, messageID: messageID, in: bufferID)
    }

    func join(_ name: String, on networkID: String) async throws {
        try await worker.join(name, on: networkID)
    }

    func openQuery(_ nick: String, on networkID: String) async throws {
        try await worker.openQuery(nick, on: networkID)
    }

    func part(_ bufferID: String) async throws {
        try await worker.part(bufferID)
    }

    /// Shows older lines the core already holds; when it holds none, asks
    /// the server's history, whose arrival refetches the larger window.
    func loadOlder(in bufferID: String) async throws {
        if let next = try await worker.loadOlder(in: bufferID) {
            publish(next.snapshot, generation: next.generation)
        }
    }

    func markRead(_ bufferID: String, throughSeq: Int64?) async throws {
        let visibleSeq = throughSeq ?? snapshot.networks
            .flatMap(\.buffers)
            .first { $0.id == bufferID }?
            .lines.compactMap { Int64($0.id) }
            .max()
        guard let visibleSeq else { return }
        try await worker.markRead(bufferID, visibleSeq: visibleSeq)
    }
}

/// Runs all synchronous Rust FFI reads, line window management, presentation
/// mapping and snapshot diffing off `@MainActor` so UI frames never block on
/// the core's mutex or UniFFI serialisation.
private actor CoreChannelsWorker {
    private let client: any ChannelsClientProtocol
    private var core = ChannelsSnapshot(networks: [], buffers: [])
    private var presented: [UInt64: [ChannelLine]] = [:]
    private var lastSeq: [UInt64: Int64] = [:]
    private var limits: [UInt64: Int] = [:]
    private var lastSnapshot = ChannelSnapshot(networks: [])
    private var generation: UInt64 = 0

    init(client: any ChannelsClientProtocol) {
        self.client = client
    }

    func apply(_ change: ChannelsChange) -> (generation: UInt64, snapshot: ChannelSnapshot)? {
        var known = Set(core.buffers.map(\.id))
        let unknownBuffer = change.buffers.contains { !known.contains($0.bufferId) }
        if change.reload || change.stateChanged || unknownBuffer {
            core = client.snapshot()
            known = Set(core.buffers.map(\.id))
            for id in Set(presented.keys).subtracting(known) { forget(id) }
        }
        if change.reload {
            for buffer in core.buffers { refetch(buffer.id) }
        } else {
            for buffer in core.buffers where presented[buffer.id] == nil { refetch(buffer.id) }
            for buffer in change.buffers where known.contains(buffer.bufferId) {
                if buffer.reset || buffer.changedInPlace {
                    refetch(buffer.bufferId)
                } else {
                    catchUp(buffer.bufferId, to: buffer.newestSeq)
                }
            }
        }
        return nextSnapshotIfChanged()
    }

    func loadOlder(in bufferID: String) throws -> (generation: UInt64, snapshot: ChannelSnapshot)? {
        let id = try bufferIDValue(for: bufferID)
        let held = presented[id]?.count ?? 0
        limits[id] = min(max(limits[id, default: CoreChannelsService.initialWindow], held) + CoreChannelsService.page, CoreChannelsService.maxWindow)
        refetch(id)
        if presented[id]?.count ?? 0 <= held {
            try client.loadHistory(buffer: id, limit: UInt16(CoreChannelsService.page))
        }
        return nextSnapshotIfChanged()
    }

    func bufferID(for bufferID: String) throws -> UInt64 {
        try bufferIDValue(for: bufferID)
    }

    func addReaction(_ emoji: String, messageID: String, in bufferID: String) throws {
        try client.react(buffer: try bufferIDValue(for: bufferID), msgid: messageID, reaction: emoji)
    }

    func removeReaction(_ emoji: String, messageID: String, in bufferID: String) throws {
        try client.unreact(buffer: try bufferIDValue(for: bufferID), msgid: messageID, reaction: emoji)
    }

    func join(_ name: String, on networkID: String) throws {
        try client.joinChannel(networkId: networkID, channel: name, key: nil)
    }

    func openQuery(_ nick: String, on networkID: String) throws {
        try client.openQuery(networkId: networkID, nick: nick)
    }

    func part(_ bufferID: String) throws {
        try client.partChannel(buffer: try bufferIDValue(for: bufferID), reason: "")
    }

    func markRead(_ bufferID: String, visibleSeq: Int64?) throws {
        let id = try bufferIDValue(for: bufferID)
        if let visibleSeq, let held = lastSeq[id], held > visibleSeq {
            return
        }
        try client.markReadThrough(buffer: id, maxSeq: visibleSeq)
    }

    private func bufferIDValue(for bufferID: String) throws -> UInt64 {
        guard let id = UInt64(bufferID), core.buffers.contains(where: { $0.id == id }) else {
            throw CoreChannelsServiceError.unknownConversation
        }
        return id
    }

    /// Fetches the conversation's window again: its newest lines, then older
    /// pages until it holds as many as the reader has asked for.
    private func refetch(_ id: UInt64) {
        let limit = limits[id, default: CoreChannelsService.initialWindow]
        do {
            var window = try client.lines(buffer: id, anchor: .newest, limit: UInt32(min(limit, CoreChannelsService.maxCall)))
            while window.count < limit, let first = window.first {
                let older = try client.lines(
                    buffer: id, anchor: .before(seq: first.seq),
                    limit: UInt32(min(limit - window.count, CoreChannelsService.maxCall))
                )
                if older.isEmpty { break }
                window.insert(contentsOf: older, at: 0)
            }
            let trimmed = window.suffix(CoreChannelsService.maxWindow)
            store(trimmed.map(ChannelLine.init(core:)), lastSeq: trimmed.last?.seq, for: id)
        } catch {
            forget(id)
        }
    }

    /// Appends the lines after the newest held one. A held anchor that the
    /// core no longer has means the window moved, so it is fetched again.
    private func catchUp(_ id: UInt64, to newest: Int64?) {
        guard var lines = presented[id], let last = lastSeq[id] else {
            refetch(id)
            return
        }
        guard newest != last else { return }
        var seen = Set(lines.compactMap { Int64($0.id) })
        var anchor = last
        do {
            while true {
                let page = try client.lines(buffer: id, anchor: .after(seq: anchor), limit: UInt32(CoreChannelsService.page))
                for line in page where seen.insert(line.seq).inserted {
                    lines.append(ChannelLine(core: line))
                }
                guard page.count == CoreChannelsService.page, let next = page.last?.seq else { break }
                anchor = next
                if lines.count > CoreChannelsService.maxWindow {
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
        let trimmed = Array(lines.suffix(CoreChannelsService.maxWindow))
        store(trimmed, lastSeq: trimmed.last.flatMap { Int64($0.id) }, for: id)
    }

    private func store(_ lines: [ChannelLine], lastSeq newest: Int64?, for id: UInt64) {
        presented[id] = lines
        lastSeq[id] = newest
        limits[id] = max(limits[id, default: CoreChannelsService.initialWindow], lines.count)
    }

    private func forget(_ id: UInt64) {
        presented.removeValue(forKey: id)
        lastSeq.removeValue(forKey: id)
        limits.removeValue(forKey: id)
    }

    private func nextSnapshotIfChanged() -> (generation: UInt64, snapshot: ChannelSnapshot)? {
        let buffersByNetwork = Dictionary(grouping: core.buffers, by: \.key.networkId)
        let next = ChannelSnapshot(networks: core.networks.map { network in
            let states = buffersByNetwork[network.id] ?? []
            return ChannelNetwork(
                id: network.id,
                name: network.name,
                buffers: states.map { state in
                    ChannelBuffer(core: state, lines: presented[state.id] ?? [], networkName: network.name)
                },
                status: ChannelConnectionStatus(core: network.status)
            )
        })
        guard next != lastSnapshot else { return nil }
        lastSnapshot = next
        generation &+= 1
        return (generation, next)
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
