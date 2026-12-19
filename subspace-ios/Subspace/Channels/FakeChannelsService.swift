#if DEBUG
import Foundation

@MainActor
final class FakeChannelsService: ChannelsService {
    enum Failure: Error { case send }

    private(set) var snapshot: ChannelSnapshot
    var failSend = false
    var sendOutcome = ChannelSendOutcome.sent
    private(set) var sendAttempts = 0
    private var observers: [UUID: AsyncStream<ChannelSnapshot>.Continuation] = [:]

    init(snapshot: ChannelSnapshot = FakeChannelsService.example) {
        self.snapshot = snapshot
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

    func publish(_ snapshot: ChannelSnapshot) {
        self.snapshot = snapshot
        for observer in observers.values { observer.yield(snapshot) }
    }

    func send(_ text: String, to bufferID: String, replyTo: String?) async throws -> ChannelSendOutcome {
        sendAttempts += 1
        if failSend { throw Failure.send }
        guard sendOutcome == .sent else { return sendOutcome }
        update(bufferID) { buffer in
            let id = UUID().uuidString
            buffer.lines.append(ChannelLine(id: id, author: "You", runs: [ChannelRun(text: text)], messageID: id, replyTo: replyTo))
        }
        return .sent
    }

    func addReaction(_ emoji: String, messageID: String, in bufferID: String) async throws {
        updateReaction(emoji, messageID: messageID, bufferID: bufferID, selected: true)
    }

    func removeReaction(_ emoji: String, messageID: String, in bufferID: String) async throws {
        updateReaction(emoji, messageID: messageID, bufferID: bufferID, selected: false)
    }

    private func updateReaction(_ emoji: String, messageID: String, bufferID: String, selected: Bool) {
        update(bufferID) { buffer in
            guard let index = buffer.lines.firstIndex(where: { $0.messageID == messageID }) else { return }
            if let reaction = buffer.lines[index].reactions.firstIndex(where: { $0.emoji == emoji }) {
                guard buffer.lines[index].reactions[reaction].selected != selected else { return }
                buffer.lines[index].reactions[reaction].selected = selected
                buffer.lines[index].reactions[reaction].count += selected ? 1 : -1
                if buffer.lines[index].reactions[reaction].count == 0 {
                    buffer.lines[index].reactions.remove(at: reaction)
                }
            } else if selected {
                buffer.lines[index].reactions.append(ChannelReaction(emoji: emoji, count: 1, selected: true))
            }
        }
    }

    func join(_ name: String, on networkID: String) async throws {
        guard let index = snapshot.networks.firstIndex(where: { $0.id == networkID }) else { return }
        var next = snapshot
        next.networks[index].buffers.append(ChannelBuffer(
            key: ChannelBufferKey(networkID: networkID, kind: .channel, name: name),
            unread: 0, mentions: 0, lines: [], historyState: .complete, joined: true
        ))
        publish(next)
    }

    func openQuery(_ nick: String, on networkID: String) async throws {
        guard let index = snapshot.networks.firstIndex(where: { $0.id == networkID }) else { return }
        guard !snapshot.networks[index].buffers.contains(where: { $0.kind == .directMessage && $0.name.caseInsensitiveCompare(nick) == .orderedSame }) else { return }
        var next = snapshot
        next.networks[index].buffers.append(ChannelBuffer(
            key: ChannelBufferKey(networkID: networkID, kind: .directMessage, name: nick),
            unread: 0, mentions: 0, lines: [], historyState: .complete, joined: true
        ))
        publish(next)
    }

    func part(_ bufferID: String) async throws {
        guard ChannelBufferKey(encoded: bufferID)?.kind == .channel else { return }
        var next = snapshot
        for index in next.networks.indices {
            next.networks[index].buffers.removeAll { $0.id == bufferID }
        }
        publish(next)
    }

    func loadOlder(in bufferID: String) async throws {
        update(bufferID) { buffer in
            guard buffer.historyState == .idle else { return }
            buffer.lines.insert(ChannelLine(
                id: "older-general", author: "Member",
                runs: [ChannelRun(text: "Earlier conversation")]
            ), at: 0)
            buffer.historyState = .complete
        }
    }

    func markRead(_ bufferID: String, throughSeq: Int64?) async throws {
        update(bufferID) { buffer in
            if let throughSeq,
               let latest = buffer.lines.compactMap({ Int64($0.id) }).max(),
               latest > throughSeq
            {
                return
            }
            buffer.unread = 0
            buffer.mentions = 0
        }
    }

    #if DEBUG
    func injectLine(in bufferID: String) {
        update(bufferID) { buffer in
            let number = buffer.lines.filter { $0.id.hasPrefix("incoming-") }.count + 1
            buffer.lines.append(ChannelLine(
                id: "incoming-\(number)", author: "Member",
                runs: [ChannelRun(text: "Incoming message \(number)")], messageID: "incoming-\(number)"
            ))
            buffer.unread += 1
            buffer.mentions += 1
        }
    }

    static var scrollExample: ChannelSnapshot {
        var snapshot = example
        snapshot.networks[0].buffers[0].lines = (1...60).map { number in
            ChannelLine(id: "history-\(number)", author: "Member",
                        runs: [ChannelRun(text: "History message \(number)")], messageID: "history-\(number)")
        }
        return snapshot
    }
    #endif

    private func update(_ bufferID: String, _ change: (inout ChannelBuffer) -> Void) {
        var next = snapshot
        for network in next.networks.indices {
            guard let buffer = next.networks[network].buffers.firstIndex(where: { $0.id == bufferID }) else { continue }
            change(&next.networks[network].buffers[buffer])
            publish(next)
            return
        }
    }

    static let example = ChannelSnapshot(networks: [
        ChannelNetwork(id: "example", name: "example.test", buffers: [
            ChannelBuffer(key: ChannelBufferKey(networkID: "example", kind: .channel, name: "#general"), unread: 3, mentions: 1, lines: [
                ChannelLine(id: "welcome", author: "Member", runs: [
                    ChannelRun(text: "Welcome to "),
                    ChannelRun(text: "#general", colour: .blue, bold: true),
                    ChannelRun(text: ". See "),
                    ChannelRun(text: "example.test", link: URL(string: "https://example.test")),
                    ChannelRun(text: " for details.")
                ], reactions: [ChannelReaction(emoji: "👍", count: 2, selected: false)], messageID: "welcome")
            ], historyState: .idle, joined: true),
            ChannelBuffer(key: ChannelBufferKey(networkID: "example", kind: .directMessage, name: "Member"), unread: 0, mentions: 0, lines: [
                ChannelLine(id: "hello", author: "Member", runs: [ChannelRun(text: "Hello from the example team.")])
            ], historyState: .complete, joined: true)
        ], status: .connected)
    ])
}
#endif
