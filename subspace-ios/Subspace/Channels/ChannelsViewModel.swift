import Foundation
import Observation

@MainActor
@Observable
final class ChannelsViewModel {
    private let service: any ChannelsService
    private(set) var snapshot = ChannelsSnapshot(networks: [])
    private(set) var sending = false
    private(set) var loadingOlder = false
    var selection: String?
    var draft = ""
    var error: String?

    init(service: any ChannelsService) {
        self.service = service
    }

    var selectedBuffer: ChannelBuffer? {
        snapshot.networks.lazy.flatMap(\.buffers).first { $0.id == selection }
    }

    func observe() async {
        for await snapshot in service.snapshots() {
            if Task.isCancelled { break }
            self.snapshot = snapshot
        }
    }

    func send() async {
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, !sending, let bufferID = selection else { return }
        sending = true
        defer { sending = false }
        do {
            try await service.send(text, to: bufferID)
            if selection == bufferID && draft.trimmingCharacters(in: .whitespacesAndNewlines) == text {
                draft = ""
            }
            error = nil
        } catch {
            self.error = "Could not send the message. Try again."
        }
    }

    func react(_ reaction: ChannelReaction, lineID: String) async {
        guard let bufferID = selection else { return }
        do {
            try await service.react(reaction.emoji, to: lineID, in: bufferID)
        } catch {
            self.error = "Could not update the reaction. Try again."
        }
    }

    func loadOlder() async {
        guard let bufferID = selection, !loadingOlder else { return }
        loadingOlder = true
        defer { loadingOlder = false }
        do {
            try await service.loadOlder(in: bufferID)
        } catch {
            self.error = "Could not load earlier messages. Try again."
        }
    }
}
