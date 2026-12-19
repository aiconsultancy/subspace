import Foundation
import Observation

@MainActor
@Observable
final class ChannelsViewModel {
    private let service: any ChannelsService
    private(set) var snapshot = ChannelSnapshot(networks: [])
    private(set) var sendingBuffers: Set<String> = []
    private(set) var loadingOlderBuffers: Set<String> = []
    // Opening a transcript follows the latest line. Only the user scrolling
    // away from the bottom stops following; content growing below the reader
    // does not.
    private(set) var followsLatest = true
    private(set) var transcriptAtBottom = false
    private var pendingConversation: (networkID: String, name: String, kind: ChannelBuffer.Kind)?
    var selection: String? {
        didSet {
            guard selection != oldValue else { return }
            followsLatest = true
            transcriptAtBottom = false
            replyingTo = nil
        }
    }
    var drafts: [String: String] = [:]
    var error: String?
    var replyingTo: ChannelLine?

    init(service: any ChannelsService) {
        self.service = service
    }

    var selectedBuffer: ChannelBuffer? {
        selection.flatMap(buffer)
    }

    private func buffer(_ bufferID: String) -> ChannelBuffer? {
        snapshot.networks.lazy.flatMap(\.buffers).first { $0.id == bufferID }
    }

    func canSend(_ bufferID: String) -> Bool {
        guard let buffer = self.buffer(bufferID),
              let network = snapshot.networks.first(where: { $0.id == buffer.key.networkID }),
              network.status == .connected else { return false }
        return buffer.kind == .directMessage || (buffer.kind == .channel && buffer.joined)
    }

    // The draft whose send may or may not have been delivered, per
    // conversation. The same draft is not offered for sending again, and the
    // notice stays until the next send from that conversation.
    private var uncertainDrafts: [String: String] = [:]

    func sendIsUncertain(_ bufferID: String) -> Bool {
        uncertainDrafts[bufferID] != nil
    }

    func canSubmit(_ bufferID: String) -> Bool {
        let draft = drafts[bufferID, default: ""]
        return canSend(bufferID)
            && !sendingBuffers.contains(bufferID)
            && !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && uncertainDrafts[bufferID] != draft
    }

    func observe() async {
        for await snapshot in service.snapshots() {
            if Task.isCancelled { break }
            let previousLastLine = selectedBuffer?.lines.last?.id
            self.snapshot = snapshot
            selectPendingConversation()
            if selectedBuffer?.lines.last?.id != previousLastLine {
                // New lines may render below the viewport. The transcript
                // reports the bottom marker again once layout has settled.
                transcriptAtBottom = false
            } else {
                markSelectedReadIfVisible()
            }
        }
    }

    func send(_ bufferID: String) async {
        let draft = drafts[bufferID, default: ""]
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard canSubmit(bufferID) else { return }
        sendingBuffers.insert(bufferID)
        uncertainDrafts.removeValue(forKey: bufferID)
        defer { sendingBuffers.remove(bufferID) }
        // A reply target from another conversation is never sent.
        let reply = replyingTo.flatMap { target in
            buffer(bufferID)?.lines.contains { $0.id == target.id } == true ? target : nil
        }
        let outcome: ChannelSendOutcome
        do {
            outcome = try await service.send(text, to: bufferID, replyTo: reply?.messageID)
        } catch {
            outcome = .failed
        }
        switch outcome {
        case .sent:
            if drafts[bufferID] == draft {
                drafts.removeValue(forKey: bufferID)
                if let reply, replyingTo?.id == reply.id { replyingTo = nil }
            }
            error = nil
        case .failed:
            error = "Could not send the message. Try again."
        case .uncertain:
            // It may have been delivered: keep the draft, but never resend it
            // as if it had failed.
            uncertainDrafts[bufferID] = draft
            error = nil
        }
    }

    func moveSelection(_ offset: Int, unreadOnly: Bool = false) {
        let buffers = snapshot.networks.flatMap(\.buffers)
        guard !buffers.isEmpty else { return }
        let current = buffers.firstIndex { $0.id == selection } ?? (offset > 0 ? -1 : 0)
        for step in 1...buffers.count {
            let index = (current + offset * step % buffers.count + buffers.count) % buffers.count
            if !unreadOnly || buffers[index].unread > 0 || buffers[index].mentions > 0 {
                selection = buffers[index].id
                return
            }
        }
    }

    func join(_ name: String, networkID: String) async -> Bool {
        let name = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty else { return false }
        pendingConversation = (networkID, name, .channel)
        do {
            try await service.join(name, on: networkID)
            selectPendingConversation()
            error = nil
            return true
        } catch {
            pendingConversation = nil
            self.error = "Could not join the channel. Try again."
            return false
        }
    }

    func openQuery(_ nick: String, networkID: String) async -> Bool {
        let nick = nick.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !nick.isEmpty else { return false }
        pendingConversation = (networkID, nick, .directMessage)
        do {
            try await service.openQuery(nick, on: networkID)
            selectPendingConversation()
            error = nil
            return true
        } catch {
            pendingConversation = nil
            self.error = "Could not open the direct message. Try again."
            return false
        }
    }

    private func selectPendingConversation() {
        guard let pending = pendingConversation,
              let network = snapshot.networks.first(where: { $0.id == pending.networkID }),
              let buffer = network.buffers.first(where: {
                  $0.kind == pending.kind && $0.name.caseInsensitiveCompare(pending.name) == .orderedSame
              }) else { return }
        selection = buffer.id
        pendingConversation = nil
    }

    func part(_ bufferID: String) async {
        guard buffer(bufferID)?.kind == .channel else { return }
        do {
            try await service.part(bufferID)
            if selection == bufferID { selection = nil }
            error = nil
        } catch {
            self.error = "Could not leave the channel. Try again."
        }
    }

    func react(_ reaction: ChannelReaction, messageID: String?, bufferID: String) async {
        guard let messageID else { return }
        do {
            if reaction.selected {
                try await service.removeReaction(reaction.emoji, messageID: messageID, in: bufferID)
            } else {
                try await service.addReaction(reaction.emoji, messageID: messageID, in: bufferID)
            }
        } catch {
            self.error = "Could not update the reaction. Try again."
        }
    }

    func loadOlder(_ bufferID: String) async {
        guard !loadingOlderBuffers.contains(bufferID) else { return }
        loadingOlderBuffers.insert(bufferID)
        defer { loadingOlderBuffers.remove(bufferID) }
        do {
            try await service.loadOlder(in: bufferID)
        } catch {
            self.error = "Could not load earlier messages. Try again."
        }
    }

    func transcriptBottomChanged(_ atBottom: Bool, byUser: Bool) {
        transcriptAtBottom = atBottom
        if atBottom {
            followsLatest = true
        } else if byUser {
            followsLatest = false
        }
        markSelectedReadIfVisible()
    }

    // The scroll can be interrupted or land short, so the conversation is
    // read only once the bottom marker reports itself visible.
    func jumpToLatest() {
        followsLatest = true
        markSelectedReadIfVisible()
    }

    private func markSelectedReadIfVisible() {
        guard transcriptAtBottom, followsLatest,
              let buffer = selectedBuffer,
              !buffer.lines.isEmpty,
              buffer.unread > 0 || buffer.mentions > 0 else { return }
        let throughSeq = buffer.lines.compactMap { Int64($0.id) }.max()
        Task { await markRead(buffer.id, throughSeq: throughSeq) }
    }

    func markRead(_ bufferID: String, throughSeq: Int64? = nil) async {
        do {
            try await service.markRead(bufferID, throughSeq: throughSeq)
        } catch {
            self.error = "Could not mark the conversation as read."
        }
    }

    #if DEBUG
    func injectLine(in bufferID: String) {
        (service as? FakeChannelsService)?.injectLine(in: bufferID)
    }
    #endif
}
