#if DEBUG
import Foundation

@MainActor
final class FakeChannelsService: ChannelsService {
    enum Failure: Error { case send }

    private(set) var snapshot: ChannelsSnapshot
    var failSend = false
    private var observers: [UUID: AsyncStream<ChannelsSnapshot>.Continuation] = [:]

    init(snapshot: ChannelsSnapshot = FakeChannelsService.example) {
        self.snapshot = snapshot
    }

    func snapshots() -> AsyncStream<ChannelsSnapshot> {
        let id = UUID()
        let (stream, continuation) = AsyncStream<ChannelsSnapshot>.makeStream()
        observers[id] = continuation
        continuation.yield(snapshot)
        continuation.onTermination = { [weak self] _ in
            Task { @MainActor in self?.observers.removeValue(forKey: id) }
        }
        return stream
    }

    func publish(_ snapshot: ChannelsSnapshot) {
        self.snapshot = snapshot
        for observer in observers.values { observer.yield(snapshot) }
    }

    func send(_ text: String, to bufferID: String) async throws {
        if failSend { throw Failure.send }
        update(bufferID) { buffer in
            buffer.lines.append(ChannelLine(id: UUID().uuidString, author: "You", runs: [ChannelRun(text: text)]))
        }
    }

    func markRead(_ bufferID: String) async throws {
        update(bufferID) { buffer in
            buffer.unread = 0
            buffer.mentions = 0
        }
    }

    func react(_ emoji: String, to lineID: String, in bufferID: String) async throws {
        update(bufferID) { buffer in
            guard let index = buffer.lines.firstIndex(where: { $0.id == lineID }) else { return }
            if let reaction = buffer.lines[index].reactions.firstIndex(where: { $0.emoji == emoji }) {
                let selected = buffer.lines[index].reactions[reaction].selected
                buffer.lines[index].reactions[reaction].selected = !selected
                buffer.lines[index].reactions[reaction].count += selected ? -1 : 1
                if buffer.lines[index].reactions[reaction].count == 0 {
                    buffer.lines[index].reactions.remove(at: reaction)
                }
            } else {
                buffer.lines[index].reactions.append(ChannelReaction(emoji: emoji, count: 1, selected: true))
            }
        }
    }

    func join(_ name: String, on networkID: String) async throws {
        guard let index = snapshot.networks.firstIndex(where: { $0.id == networkID }) else { return }
        var next = snapshot
        next.networks[index].buffers.append(ChannelBuffer(
            id: UUID().uuidString, name: name, kind: .channel,
            unread: 0, mentions: 0, lines: [], hasOlder: false
        ))
        publish(next)
    }

    func part(_ bufferID: String) async throws {
        var next = snapshot
        for index in next.networks.indices {
            next.networks[index].buffers.removeAll { $0.id == bufferID }
        }
        publish(next)
    }

    func loadOlder(in bufferID: String) async throws {
        update(bufferID) { buffer in
            guard buffer.hasOlder else { return }
            buffer.lines.insert(ChannelLine(
                id: "older-\(bufferID)", author: "Member",
                runs: [ChannelRun(text: "Earlier conversation")]
            ), at: 0)
            buffer.hasOlder = false
        }
    }

    private func update(_ bufferID: String, _ change: (inout ChannelBuffer) -> Void) {
        var next = snapshot
        for network in next.networks.indices {
            guard let buffer = next.networks[network].buffers.firstIndex(where: { $0.id == bufferID }) else { continue }
            change(&next.networks[network].buffers[buffer])
            publish(next)
            return
        }
    }

    static let example = ChannelsSnapshot(networks: [
        ChannelNetwork(id: "example", name: "example.test", buffers: [
            ChannelBuffer(id: "general", name: "#general", kind: .channel, unread: 3, mentions: 1, lines: [
                ChannelLine(id: "welcome", author: "Member", runs: [
                    ChannelRun(text: "Welcome to "),
                    ChannelRun(text: "#general", colour: .blue, bold: true),
                    ChannelRun(text: ". See "),
                    ChannelRun(text: "example.test", link: URL(string: "https://example.test")),
                    ChannelRun(text: " for details.")
                ], reactions: [ChannelReaction(emoji: "👍", count: 2, selected: false)])
            ], hasOlder: true),
            ChannelBuffer(id: "member", name: "Member", kind: .directMessage, unread: 0, mentions: 0, lines: [
                ChannelLine(id: "hello", author: "Member", runs: [ChannelRun(text: "Hello from the example team.")])
            ], hasOlder: false)
        ])
    ])
}
#endif
