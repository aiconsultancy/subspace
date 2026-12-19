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
    // `id` is the core's local sequence identity. Only `messageID` is valid
    // as an IRC reply or reaction target.
    var id: String
    var author: String
    var runs: [ChannelRun]
    var reactions: [ChannelReaction] = []
    var messageID: String?
    var replyTo: String?
}

// The ID has three dot-separated base64 UTF-8 fields: network ID, target kind,
// and target name. Base64 never contains a dot, so decoding is unambiguous.
struct ChannelBufferKey: Hashable, Sendable {
    enum Kind: String, Sendable { case server, channel, directMessage }
    var networkID: String
    var kind: Kind
    var name: String

    var encoded: String {
        [networkID, kind.rawValue, name]
            .map { Data($0.utf8).base64EncodedString() }
            .joined(separator: ".")
    }

    init(networkID: String, kind: Kind, name: String) {
        self.networkID = networkID
        self.kind = kind
        self.name = name
    }

    init?(encoded: String) {
        let fields = encoded.split(separator: ".", omittingEmptySubsequences: false)
        guard fields.count == 3 else { return nil }
        let parts = fields.compactMap { Data(base64Encoded: String($0)).flatMap { String(data: $0, encoding: .utf8) } }
        guard parts.count == 3, let kind = Kind(rawValue: parts[1]) else { return nil }
        self.init(networkID: parts[0], kind: kind, name: parts[2])
    }
}

enum ChannelHistoryState: Sendable, Equatable { case idle, loading, complete }
enum ChannelConnectionStatus: Sendable, Equatable { case disconnected, connecting, registering, connected, reconnecting, failed }

// How a send ended. `uncertain` means the connection failed before the result
// was known: the message may have been delivered, so it must not be retried
// as if it had failed.
enum ChannelSendOutcome: Sendable, Equatable { case sent, failed, uncertain }

struct ChannelBuffer: Identifiable, Sendable, Equatable {
    typealias Kind = ChannelBufferKey.Kind
    // The core's opaque buffer identity, which survives a display-name
    // change. Fakes without one use the encoded key.
    var id: String
    var key: ChannelBufferKey
    var name: String { key.name }
    var kind: Kind { key.kind }
    var unread: Int
    var mentions: Int
    var lines: [ChannelLine]
    var historyState: ChannelHistoryState
    var joined: Bool

    init(
        id: String? = nil, key: ChannelBufferKey, unread: Int, mentions: Int,
        lines: [ChannelLine], historyState: ChannelHistoryState, joined: Bool
    ) {
        self.id = id ?? key.encoded
        self.key = key
        self.unread = unread
        self.mentions = mentions
        self.lines = lines
        self.historyState = historyState
        self.joined = joined
    }
}

struct ChannelNetwork: Identifiable, Sendable, Equatable {
    var id: String
    var name: String
    var buffers: [ChannelBuffer]
    var status: ChannelConnectionStatus
}

struct ChannelSnapshot: Sendable, Equatable {
    var networks: [ChannelNetwork]
}

@MainActor
protocol ChannelsService: AnyObject {
    // A core callback may arrive on any thread; the adapter must bridge it
    // into this stream. Consumers always apply snapshots on the main actor.
    // The consumer needs the latest complete state, not an event backlog.
    // Adapters and fakes use bufferingNewest(1).
    func snapshots() -> AsyncStream<ChannelSnapshot>
    func send(_ text: String, to bufferID: String, replyTo: String?) async throws -> ChannelSendOutcome
    func addReaction(_ emoji: String, messageID: String, in bufferID: String) async throws
    func removeReaction(_ emoji: String, messageID: String, in bufferID: String) async throws
    func join(_ name: String, on networkID: String) async throws
    func openQuery(_ nick: String, on networkID: String) async throws
    func part(_ bufferID: String) async throws
    func loadOlder(in bufferID: String) async throws
    func markRead(_ bufferID: String, throughSeq: Int64?) async throws
}

extension ChannelsService {
    func markRead(_ bufferID: String) async throws {
        try await markRead(bufferID, throughSeq: nil)
    }
}
