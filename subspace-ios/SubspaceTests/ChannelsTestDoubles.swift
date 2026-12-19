import Foundation
@testable import Subspace

/// An in-memory `ChannelsClientProtocol`: holds buffers and lines in display
/// order and answers line windows as the core does.
final class FakeChannelsCore: ChannelsClientProtocol, @unchecked Sendable {
    private let lock = NSLock()
    var state = ChannelsSnapshot(networks: [], buffers: [])
    var held: [UInt64: [IrcTranscriptLine]] = [:]
    var sendOutcome = IrcSendOutcome.sent
    /// Anchors whose `after` page fails, as a folded or dropped anchor does.
    var missingAnchors: Set<Int64> = []
    private(set) var calls: [String] = []
    private(set) var mainThreadCalls: [String] = []
    private(set) var observer: (any ChannelsObserver)?
    private(set) var provider: (any IrcCredentialProvider)?
    private(set) var configured: [IrcNetworkConfig] = []

    private func record(_ call: String) {
        let onMain = Thread.isMainThread
        lock.withLock {
            calls.append(call)
            if onMain { mainThreadCalls.append(call) }
        }
    }

    func clearCalls() {
        lock.withLock {
            calls.removeAll()
            mainThreadCalls.removeAll()
        }
    }

    func configureNetworks(configs: [IrcNetworkConfig], highlights: [String]) throws {
        record("configure")
        configured = configs
    }

    func connectNetwork(networkId: String) throws { record("connect \(networkId)") }
    func disconnectNetwork(networkId: String, reason: String) throws { record("disconnect \(networkId)") }
    func joinChannel(networkId: String, channel: String, key: String?) throws { record("join \(networkId) \(channel)") }

    func lines(buffer: UInt64, anchor: IrcLineAnchor, limit: UInt32) throws -> [IrcTranscriptLine] {
        guard let lines = held[buffer] else { throw ChannelsError.BufferNotFound }
        let limit = Int(min(limit, 500))
        switch anchor {
        case .newest:
            record("newest \(buffer) \(limit)")
            return Array(lines.suffix(limit))
        case .before(let seq):
            record("before \(buffer) \(seq)")
            guard let index = lines.firstIndex(where: { $0.seq == seq }) else { throw ChannelsError.AnchorNotFound }
            return Array(lines[max(0, index - limit)..<index])
        case .after(let seq):
            record("after \(buffer) \(seq)")
            guard !missingAnchors.contains(seq), let index = lines.firstIndex(where: { $0.seq == seq }) else {
                throw ChannelsError.AnchorNotFound
            }
            return Array(lines[(index + 1)...].prefix(limit))
        }
    }

    func loadHistory(buffer: UInt64, limit: UInt16) throws { record("history \(buffer)") }
    func markRead(buffer: UInt64) throws { record("read \(buffer)") }
    func markReadThrough(buffer: UInt64, maxSeq: Int64?) throws {
        if let maxSeq, let lines = held[buffer], !lines.isEmpty {
            guard let index = lines.lastIndex(where: { $0.seq == maxSeq }),
                  index == lines.index(before: lines.endIndex)
            else { return }
        }
        record("read \(buffer)")
    }
    func members(buffer: UInt64) throws -> [IrcMember] {
        record("members \(buffer)")
        return []
    }
    func openQuery(networkId: String, nick: String) throws { record("query \(networkId) \(nick)") }
    func partChannel(buffer: UInt64, reason: String) throws { record("part \(buffer)") }
    func react(buffer: UInt64, msgid: String, reaction: String) throws { record("react \(buffer) \(msgid) \(reaction)") }
    func unreact(buffer: UInt64, msgid: String, reaction: String) throws { record("unreact \(buffer) \(msgid) \(reaction)") }

    func sendMessage(buffer: UInt64, text: String, replyTo: String?) async throws -> IrcSendOutcome {
        record("send \(buffer) \(text) \(replyTo ?? "-")")
        return sendOutcome
    }

    func setCredentialProvider(provider: (any IrcCredentialProvider)?) { self.provider = provider }
    func setObserver(observer: (any ChannelsObserver)?) { self.observer = observer }
    func shutdown() { record("shutdown") }
    func snapshot() -> ChannelsSnapshot {
        record("snapshot")
        return state
    }
}

enum ChannelsFixture {
    static let network = "@account.fleet"

    static func line(_ seq: Int64, _ text: String? = nil, from: String = "ada") -> IrcTranscriptLine {
        IrcTranscriptLine(
            seq: seq, msgid: "m\(seq)", replyTo: nil, timestampEpochSecs: seq, kind: .privmsg,
            from: from, account: from, highlight: false, own: false, unread: false,
            plainText: text ?? "line \(seq)",
            runs: [IrcStyledRun(
                text: text ?? "line \(seq)", bold: false, italic: false, underline: false,
                strikethrough: false, monospace: false, colour: nil, linkUrl: nil, reference: nil
            )],
            reactions: []
        )
    }

    static func buffer(_ id: UInt64, _ target: IrcTarget, unread: UInt64 = 0, mentions: UInt64 = 0) -> IrcBufferState {
        IrcBufferState(
            id: id, key: IrcBufferKey(networkId: network, target: target), topic: nil, joined: true,
            unreadCount: unread, mentionCount: mentions, newestSeq: nil, historyState: .idle
        )
    }

    static func state(_ buffers: [IrcBufferState], status: IrcConnectionStatus = .connected(nick: "ada")) -> ChannelsSnapshot {
        ChannelsSnapshot(
            networks: [IrcNetworkState(
                id: network, name: "Aurora", nick: "ada", status: status, reactionsSupported: true, caps: []
            )],
            buffers: buffers
        )
    }

    static func change(_ id: UInt64, newest: Int64?, reset: Bool = false, inPlace: Bool = false) -> ChannelsChange {
        ChannelsChange(
            reload: false, stateChanged: false,
            buffers: [IrcBufferChange(bufferId: id, newestSeq: newest, reset: reset, changedInPlace: inPlace)]
        )
    }

    static let reload = ChannelsChange(reload: true, stateChanged: true, buffers: [])
}
