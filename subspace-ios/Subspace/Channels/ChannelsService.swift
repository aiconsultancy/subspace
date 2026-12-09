import Foundation

// These are presentation values, not a second IRC implementation. The core
// adapter translates its snapshots into these values before yielding them.
enum ChannelColour: Sendable, Equatable {
    case strong, blue, green, red, orange, magenta, yellow, cyan, muted
}

struct ChannelRun: Sendable, Equatable {
    var text: String
    var colour: ChannelColour?
    var bold = false
    var italic = false
    var underline = false
    var strikethrough = false
    var monospace = false
    var link: URL?
    var mention = false
}

struct ChannelReaction: Identifiable, Sendable, Equatable {
    var emoji: String
    var count: Int
    var selected: Bool
    var id: String { emoji }
}

struct ChannelLine: Identifiable, Sendable, Equatable {
    var id: String
    var author: String
    var runs: [ChannelRun]
    var reactions: [ChannelReaction] = []
    var replyCount = 0
}

struct ChannelBuffer: Identifiable, Sendable, Equatable {
    enum Kind: Sendable, Equatable { case channel, directMessage }
    var id: String
    var name: String
    var kind: Kind
    var unread: Int
    var mentions: Int
    var lines: [ChannelLine]
    var hasOlder: Bool
}

struct ChannelNetwork: Identifiable, Sendable, Equatable {
    var id: String
    var name: String
    var buffers: [ChannelBuffer]
}

struct ChannelsSnapshot: Sendable, Equatable {
    var networks: [ChannelNetwork]
}

@MainActor
protocol ChannelsService: AnyObject {
    // A core callback may arrive on any thread; the adapter must bridge it
    // into this stream. Consumers always apply snapshots on the main actor.
    func snapshots() -> AsyncStream<ChannelsSnapshot>
    func send(_ text: String, to bufferID: String) async throws
    func markRead(_ bufferID: String) async throws
    func react(_ emoji: String, to lineID: String, in bufferID: String) async throws
    func join(_ name: String, on networkID: String) async throws
    func part(_ bufferID: String) async throws
    func loadOlder(in bufferID: String) async throws
}
