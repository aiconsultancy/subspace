import XCTest
import SwiftUI
@testable import Subspace

@MainActor
final class ChannelsViewModelTests: XCTestCase {
    private let general = ChannelBufferKey(networkID: "example", kind: .channel, name: "#general").encoded
    private let member = ChannelBufferKey(networkID: "example", kind: .directMessage, name: "Member").encoded
    func testUncolouredLinksInheritTintWhileExplicitColoursRemain() throws {
        let url = try XCTUnwrap(URL(string: "https://example.test"))
        let result = MessageRow.attributedRuns([
            ChannelRun(text: "link", link: url),
            ChannelRun(text: "red", colour: .red, link: url),
            ChannelRun(text: "plain")
        ])
        let runs = Array(result.runs)
        XCTAssertEqual(runs.count, 3)
        XCTAssertEqual(runs[0].link, url)
        XCTAssertNil(runs[0].foregroundColor)
        XCTAssertEqual(runs[1].foregroundColor, .red)
        XCTAssertEqual(runs[2].foregroundColor, .primary)
    }
    func testSnapshotsAndSendingPreserveConversation() async throws {
        let service = FakeChannelsService()
        let model = ChannelsViewModel(service: service)
        let observation = Task { await model.observe() }
        defer { observation.cancel() }
        await waitUntil { !model.snapshot.networks.isEmpty }

        XCTAssertEqual(model.snapshot.networks.first?.buffers.first?.unread, 3)
        XCTAssertEqual(model.snapshot.networks.first?.buffers.first?.mentions, 1)
        model.selection = general
        model.drafts[general] = "Hello example.com"
        await model.send(general)
        await waitUntil { model.selectedBuffer?.lines.last?.runs.first?.text == "Hello example.com" }

        XCTAssertNil(model.drafts[general])
        XCTAssertFalse(model.sendingBuffers.contains(general))
        XCTAssertEqual(model.selectedBuffer?.lines.last?.runs.first?.text, "Hello example.com")
    }

    func testOlderLinesAndReactionsRemainInSnapshot() async throws {
        let service = FakeChannelsService()
        let model = ChannelsViewModel(service: service)
        let observation = Task { await model.observe() }
        defer { observation.cancel() }
        await waitUntil { !model.snapshot.networks.isEmpty }
        model.selection = general
        await model.loadOlder(general)
        await waitUntil { model.selectedBuffer?.lines.first?.id == "older-general" }
        XCTAssertEqual(model.selectedBuffer?.lines.first?.id, "older-general")

        let reaction = try XCTUnwrap(model.selectedBuffer?.lines.last?.reactions.first)
        await model.react(reaction, messageID: "welcome", bufferID: general)
        await waitUntil { model.selectedBuffer?.lines.last?.reactions.first?.count == 3 }
        XCTAssertEqual(model.selectedBuffer?.lines.last?.reactions.first?.count, 3)
        XCTAssertEqual(model.selectedBuffer?.lines.last?.reactions.first?.selected, true)
        let selected = try XCTUnwrap(model.selectedBuffer?.lines.last?.reactions.first)
        await model.react(selected, messageID: "welcome", bufferID: general)
        await waitUntil { model.selectedBuffer?.lines.last?.reactions.first?.count == 2 }
        XCTAssertEqual(model.selectedBuffer?.lines.last?.reactions.first?.selected, false)
        await model.react(selected, messageID: nil, bufferID: general)
        XCTAssertEqual(service.snapshot.networks[0].buffers[0].lines.last?.reactions.first?.count, 2)
    }

    func testFailedSendKeepsDraftAndOffersRetry() async {
        let service = FakeChannelsService()
        service.failSend = true
        let model = ChannelsViewModel(service: service)
        let observation = Task { await model.observe() }
        defer { observation.cancel() }
        await waitUntil { !model.snapshot.networks.isEmpty }
        model.selection = general
        model.drafts[general] = "Not sent"

        await model.send(general)

        XCTAssertEqual(model.drafts[general], "Not sent")
        XCTAssertFalse(model.sendingBuffers.contains(general))
        XCTAssertNotNil(model.error)
        XCTAssertEqual(service.snapshot.networks[0].buffers[0].lines.count, 1)
    }

    func testRefusedSendKeepsDraftAndOffersRetry() async {
        let service = FakeChannelsService()
        service.sendOutcome = .failed
        let model = ChannelsViewModel(service: service)
        let observation = Task { await model.observe() }
        defer { observation.cancel() }
        await waitUntil { !model.snapshot.networks.isEmpty }
        model.selection = general
        model.drafts[general] = "Refused"

        await model.send(general)

        XCTAssertEqual(model.drafts[general], "Refused")
        XCTAssertEqual(model.error, "Could not send the message. Try again.")
        XCTAssertFalse(model.sendIsUncertain(general))
        XCTAssertTrue(model.canSubmit(general))
    }

    func testUncertainSendKeepsDraftWithoutOfferingRetry() async {
        let service = FakeChannelsService()
        service.sendOutcome = .uncertain
        let model = ChannelsViewModel(service: service)
        let observation = Task { await model.observe() }
        defer { observation.cancel() }
        await waitUntil { !model.snapshot.networks.isEmpty }
        model.selection = general
        model.drafts[general] = "Maybe sent"

        await model.send(general)

        XCTAssertEqual(model.drafts[general], "Maybe sent")
        XCTAssertNil(model.error)
        XCTAssertTrue(model.sendIsUncertain(general))
        XCTAssertFalse(model.canSubmit(general))
        await model.send(general)
        XCTAssertEqual(service.sendAttempts, 1, "the same draft is not sent again")

        model.drafts[general] = "Maybe sent, edited"
        XCTAssertTrue(model.canSubmit(general))
        XCTAssertTrue(model.sendIsUncertain(general), "the notice stays until the next send")
        service.sendOutcome = .sent
        await model.send(general)
        XCTAssertEqual(service.sendAttempts, 2)
        XCTAssertNil(model.drafts[general])
        XCTAssertFalse(model.sendIsUncertain(general))
    }

    func testUncertainSendStaysInItsConversation() async {
        let service = FakeChannelsService()
        service.sendOutcome = .uncertain
        let model = ChannelsViewModel(service: service)
        let observation = Task { await model.observe() }
        defer { observation.cancel() }
        await waitUntil { !model.snapshot.networks.isEmpty }
        model.drafts[general] = "Maybe sent"
        model.drafts[member] = "Another"

        await model.send(general)

        XCTAssertTrue(model.sendIsUncertain(general))
        XCTAssertFalse(model.sendIsUncertain(member))
        XCTAssertTrue(model.canSubmit(member))
    }

    func testReplyUsesServerMessageIDAndKeepsContextOnFailure() async throws {
        let service = FakeChannelsService()
        let model = ChannelsViewModel(service: service)
        let observation = Task { await model.observe() }
        defer { observation.cancel() }
        await waitUntil { !model.snapshot.networks.isEmpty }
        model.selection = general
        model.replyingTo = try XCTUnwrap(model.selectedBuffer?.lines.first)
        model.drafts[general] = "A reply"
        service.failSend = true
        await model.send(general)
        XCTAssertEqual(model.replyingTo?.messageID, "welcome")
        XCTAssertEqual(model.drafts[general], "A reply")
        service.failSend = false
        await model.send(general)
        await waitUntil { model.selectedBuffer?.lines.last?.replyTo == "welcome" }
        XCTAssertEqual(model.selectedBuffer?.lines.last?.replyTo, "welcome")
        XCTAssertNil(model.replyingTo)
    }

    func testOpenAndJoinSelectConversationAndPartRemovesChannel() async throws {
        let service = FakeChannelsService()
        let model = ChannelsViewModel(service: service)
        let observation = Task { await model.observe() }
        defer { observation.cancel() }
        await waitUntil { !model.snapshot.networks.isEmpty }
        let opened = await model.openQuery("Alex", networkID: "example")
        XCTAssertTrue(opened)
        await waitUntil { model.selectedBuffer?.name == "Alex" }
        XCTAssertEqual(model.selectedBuffer?.kind, .directMessage)
        let joined = await model.join("#new", networkID: "example")
        XCTAssertTrue(joined)
        await waitUntil { model.selectedBuffer?.name == "#new" }
        XCTAssertEqual(model.selectedBuffer?.name, "#new")
        let joinedID = try XCTUnwrap(model.selection)
        await model.part(joinedID)
        XCTAssertNil(model.selection)
    }

    func testPartLeavesTheGivenChannelOnly() async {
        let service = FakeChannelsService()
        let model = ChannelsViewModel(service: service)
        let observation = Task { await model.observe() }
        defer { observation.cancel() }
        await waitUntil { !model.snapshot.networks.isEmpty }
        model.selection = member
        await model.part(general)
        XCTAssertFalse(service.snapshot.networks[0].buffers.contains { $0.id == general })
        XCTAssertEqual(model.selection, member)
        await model.part(member)
        XCTAssertTrue(service.snapshot.networks[0].buffers.contains { $0.id == member })
    }

    func testChangingConversationClearsReply() async throws {
        let (_, model, observation) = await observedGeneral()
        defer { observation.cancel() }
        model.replyingTo = try XCTUnwrap(model.selectedBuffer?.lines.first)
        model.selection = member
        XCTAssertNil(model.replyingTo)
    }

    func testReplyTargetFromAnotherConversationIsNotSent() async throws {
        let service = RecordingChannelsService()
        let model = ChannelsViewModel(service: service)
        await model.observe()
        model.selection = general
        model.replyingTo = try XCTUnwrap(model.selectedBuffer?.lines.first)
        model.drafts[member] = "Private message"
        let send = Task { await model.send(member) }
        await waitUntil { service.pending[member] != nil }
        service.pending[member]?.resume()
        await send.value
        XCTAssertEqual(service.messages[member], "Private message")
        XCTAssertEqual(service.replies[member], .some(nil))
        XCTAssertEqual(model.replyingTo?.messageID, "welcome")
    }

    func testLoadingOlderIsTrackedPerConversation() async {
        let service = RecordingChannelsService()
        let model = ChannelsViewModel(service: service)
        let first = Task { await model.loadOlder(general) }
        await waitUntil { service.pendingLoads[general] != nil }
        XCTAssertTrue(model.loadingOlderBuffers.contains(general))
        XCTAssertFalse(model.loadingOlderBuffers.contains(member))
        let second = Task { await model.loadOlder(member) }
        await waitUntil { service.pendingLoads[member] != nil }
        service.pendingLoads[general]?.resume()
        service.pendingLoads[member]?.resume()
        await first.value
        await second.value
        XCTAssertTrue(model.loadingOlderBuffers.isEmpty)
    }

    func testReplyParentComesFromDisplayedConversation() {
        let parent = ChannelLine(id: "1", author: "Alex", runs: [], messageID: "parent")
        let reply = ChannelLine(id: "2", author: "Sam", runs: [], messageID: "reply", replyTo: "parent")
        let buffer = ChannelBuffer(key: ChannelBufferKey(networkID: "example", kind: .channel, name: "#other"),
                                   unread: 0, mentions: 0, lines: [parent, reply], historyState: .complete, joined: true)
        XCTAssertEqual(MessageRow.replyParent(of: reply, in: buffer)?.author, "Alex")
        XCTAssertNil(MessageRow.replyParent(of: parent, in: buffer))
        let index = TranscriptView.replyAuthorIndex(in: buffer.lines)
        XCTAssertEqual(index["parent"], "Alex")
        XCTAssertEqual(index["reply"], "Sam")
    }

    func testEditingDuringSendPreservesNewDraft() async {
        let service = RecordingChannelsService()
        let model = ChannelsViewModel(service: service)
        await model.observe()
        model.drafts[member] = "First message"
        let send = Task { await model.send(member) }
        await waitUntil { service.pending[member] != nil }
        guard let pending = service.pending[member] else {
            send.cancel()
            return
        }
        model.drafts[member] = "Next message"
        pending.resume()
        await send.value
        XCTAssertEqual(service.messages[member], "First message")
        XCTAssertEqual(model.drafts[member], "Next message")
    }

    func testNavigationWrapsAndFindsUnread() async {
        let model = ChannelsViewModel(service: FakeChannelsService())
        let observation = Task { await model.observe() }
        defer { observation.cancel() }
        await waitUntil { !model.snapshot.networks.isEmpty }
        model.selection = member
        model.moveSelection(1, unreadOnly: true)
        XCTAssertEqual(model.selection, general)
        model.moveSelection(-1)
        XCTAssertEqual(model.selection, member)
    }

    func testBufferKeyRoundTripDoesNotCollideWithDelimiters() {
        let key = ChannelBufferKey(networkID: "example:one", kind: .directMessage, name: "name:other")
        XCTAssertEqual(ChannelBufferKey(encoded: key.encoded), key)
        XCTAssertNil(ChannelBufferKey(encoded: "not base64"))
    }

    func testSnapshotStreamKeepsNewestState() async {
        let service = FakeChannelsService()
        var iterator = service.snapshots().makeAsyncIterator()
        var next = service.snapshot
        next.networks[0].buffers[0].unread = 7
        service.publish(next)
        next.networks[0].buffers[0].unread = 9
        service.publish(next)
        let received = await iterator.next()
        XCTAssertEqual(received?.networks[0].buffers[0].unread, 9)
    }

    func testDisconnectedOrUnjoinedChannelKeepsDraft() async {
        let service = FakeChannelsService()
        let model = ChannelsViewModel(service: service)
        let observation = Task { await model.observe() }
        defer { observation.cancel() }
        await waitUntil { !model.snapshot.networks.isEmpty }
        model.selection = general
        var snapshot = service.snapshot
        snapshot.networks[0].status = .disconnected
        service.publish(snapshot)
        await waitUntil { !model.canSend(general) }
        model.drafts[general] = "Keep me"
        await model.send(general)
        XCTAssertEqual(model.drafts[general], "Keep me")
        XCTAssertEqual(service.snapshot.networks[0].buffers[0].lines.count, 1)
        snapshot.networks[0].status = .connected
        snapshot.networks[0].buffers[0].joined = false
        service.publish(snapshot)
        await waitUntil { model.snapshot.networks[0].status == .connected }
        XCTAssertFalse(model.canSend(general))
    }

    func testDraftsStayInTheirConversationWhileBothSend() async {
        let service = RecordingChannelsService()
        let model = ChannelsViewModel(service: service)
        let observation = Task { await model.observe() }
        defer { observation.cancel() }
        await waitUntil { !model.snapshot.networks.isEmpty }
        model.drafts[general] = "Channel message"
        model.drafts[member] = "Private message"
        let first = Task { await model.send(general) }
        await waitUntil { service.pending[general] != nil }
        let second = Task { await model.send(member) }
        await waitUntil { service.pending[member] != nil }
        guard let firstPending = service.pending[general],
              let secondPending = service.pending[member] else {
            service.pending[general]?.resume()
            service.pending[member]?.resume()
            return
        }
        XCTAssertEqual(service.messages[general], "Channel message")
        XCTAssertEqual(service.messages[member], "Private message")
        XCTAssertTrue(model.sendingBuffers.contains(general))
        XCTAssertTrue(model.sendingBuffers.contains(member))
        firstPending.resume()
        secondPending.resume()
        await first.value
        await second.value
        XCTAssertNil(model.drafts[general])
        XCTAssertNil(model.drafts[member])
    }

    func testMarkReadTargetsDisplayedBuffer() async {
        let service = RecordingChannelsService()
        let model = ChannelsViewModel(service: service)
        model.selection = member
        await model.markRead(general)
        XCTAssertEqual(service.readBuffers, [general])
    }

    func testVisibleBottomPassesBottomRenderedLineSeqToMarkRead() async {
        var custom = FakeChannelsService.example
        custom.networks[0].buffers[0].lines = [
            ChannelLine(id: "43", author: "Member", runs: [ChannelRun(text: "Backfilled earlier")]),
            ChannelLine(id: "42", author: "Member", runs: [ChannelRun(text: "Rendered latest")]),
        ]
        let service = RecordingChannelsService(initialSnapshot: custom)
        let model = ChannelsViewModel(service: service)
        let observation = Task { await model.observe() }
        defer { observation.cancel() }
        await waitUntil { !model.snapshot.networks.isEmpty }
        model.selection = general
        await waitUntil { model.selectedBuffer?.lines.last?.id == "42" }
        model.transcriptBottomChanged(true, byUser: false)
        await waitUntil { service.readBuffers.contains(self.general) }
        XCTAssertEqual(service.readThroughSeqs[general] ?? nil, 42)
    }

    func testVisibleBottomMarksSelectedConversationRead() async {
        let (service, model, observation) = await observedGeneral()
        defer { observation.cancel() }
        XCTAssertTrue(model.followsLatest)
        model.transcriptBottomChanged(true, byUser: false)
        await waitUntil { service.snapshot.networks[0].buffers[0].unread == 0 }
        XCTAssertEqual(service.snapshot.networks[0].buffers[0].mentions, 0)
    }

    func testNewLineAtBottomIsReadOnlyAfterLayoutShowsIt() async throws {
        let (service, model, observation) = await observedGeneral()
        defer { observation.cancel() }
        model.transcriptBottomChanged(true, byUser: false)
        await waitUntil { service.snapshot.networks[0].buffers[0].unread == 0 }
        service.injectLine(in: general)
        await waitUntil { model.selectedBuffer?.lines.last?.id == "incoming-1" }
        try await Task.sleep(for: .milliseconds(50))
        XCTAssertEqual(service.snapshot.networks[0].buffers[0].unread, 1, "The new line may have rendered below the viewport")
        XCTAssertFalse(model.transcriptAtBottom)
        XCTAssertTrue(model.followsLatest)

        model.transcriptBottomChanged(true, byUser: false)
        await waitUntil { service.snapshot.networks[0].buffers[0].unread == 0 }
    }

    func testCountChangeWithoutNewLinesAtBottomIsMarkedRead() async {
        let (service, model, observation) = await observedGeneral()
        defer { observation.cancel() }
        model.transcriptBottomChanged(true, byUser: false)
        await waitUntil { service.snapshot.networks[0].buffers[0].unread == 0 }
        var snapshot = service.snapshot
        snapshot.networks[0].buffers[0].unread = 1
        service.publish(snapshot)
        await waitUntil { service.snapshot.networks[0].buffers[0].unread == 0 }
        XCTAssertTrue(model.transcriptAtBottom)
    }

    func testScrollingUpStopsFollowingAndLeavesNewLinesUnread() async throws {
        let (service, model, observation) = await observedGeneral()
        defer { observation.cancel() }
        model.transcriptBottomChanged(true, byUser: false)
        await waitUntil { service.snapshot.networks[0].buffers[0].unread == 0 }
        model.transcriptBottomChanged(false, byUser: true)
        XCTAssertFalse(model.followsLatest)
        service.injectLine(in: general)
        service.injectLine(in: general)
        await waitUntil { model.selectedBuffer?.unread == 2 }
        try await Task.sleep(for: .milliseconds(50))
        XCTAssertEqual(service.snapshot.networks[0].buffers[0].unread, 2)

        model.jumpToLatest()
        XCTAssertTrue(model.followsLatest)
        try await Task.sleep(for: .milliseconds(50))
        XCTAssertEqual(service.snapshot.networks[0].buffers[0].unread, 2, "Jumping must wait until the bottom is visible")
        model.transcriptBottomChanged(true, byUser: false)
        await waitUntil { service.snapshot.networks[0].buffers[0].unread == 0 }
    }

    func testInterruptedJumpLeavesLinesUnread() async throws {
        let (service, model, observation) = await observedGeneral()
        defer { observation.cancel() }
        model.transcriptBottomChanged(true, byUser: false)
        await waitUntil { service.snapshot.networks[0].buffers[0].unread == 0 }
        model.transcriptBottomChanged(false, byUser: true)
        service.injectLine(in: general)
        await waitUntil { model.selectedBuffer?.unread == 1 }
        model.jumpToLatest()
        model.selection = nil
        try await Task.sleep(for: .milliseconds(50))
        XCTAssertEqual(service.snapshot.networks[0].buffers[0].unread, 1)
        XCTAssertEqual(service.snapshot.networks[0].buffers[0].mentions, 1)
    }

    func testGrowthBelowKeepsFollowingAndReadsWhenBottomReturns() async throws {
        let (service, model, observation) = await observedGeneral()
        defer { observation.cancel() }
        model.transcriptBottomChanged(true, byUser: false)
        await waitUntil { service.snapshot.networks[0].buffers[0].unread == 0 }
        model.transcriptBottomChanged(false, byUser: false)
        XCTAssertTrue(model.followsLatest)
        service.injectLine(in: general)
        await waitUntil { model.selectedBuffer?.unread == 1 }
        try await Task.sleep(for: .milliseconds(50))
        XCTAssertEqual(service.snapshot.networks[0].buffers[0].unread, 1)
        model.transcriptBottomChanged(true, byUser: false)
        await waitUntil { service.snapshot.networks[0].buffers[0].unread == 0 }
    }

    func testReachingBottomByScrollingFollowsAgain() async {
        let (_, model, observation) = await observedGeneral()
        defer { observation.cancel() }
        model.transcriptBottomChanged(false, byUser: true)
        XCTAssertFalse(model.followsLatest)
        model.transcriptBottomChanged(true, byUser: true)
        XCTAssertTrue(model.followsLatest)
        XCTAssertTrue(model.transcriptAtBottom)
    }

    func testOpeningAnotherConversationFollowsLatest() async {
        let (_, model, observation) = await observedGeneral()
        defer { observation.cancel() }
        model.transcriptBottomChanged(true, byUser: false)
        model.transcriptBottomChanged(false, byUser: true)
        model.selection = member
        XCTAssertTrue(model.followsLatest)
        XCTAssertFalse(model.transcriptAtBottom)
    }

    func testReadConversationIsNotMarkedAgain() async throws {
        let service = RecordingChannelsService()
        let model = ChannelsViewModel(service: service)
        await model.observe()
        model.selection = member
        model.transcriptBottomChanged(true, byUser: false)
        model.jumpToLatest()
        try await Task.sleep(for: .milliseconds(50))
        XCTAssertEqual(service.readBuffers, [])
    }

    private func observedGeneral() async -> (FakeChannelsService, ChannelsViewModel, Task<Void, Never>) {
        let service = FakeChannelsService()
        let model = ChannelsViewModel(service: service)
        let observation = Task { await model.observe() }
        await waitUntil { !model.snapshot.networks.isEmpty }
        model.selection = general
        return (service, model, observation)
    }

    private func waitUntil(_ condition: () -> Bool) async {
        for _ in 0..<100 {
            if condition() { return }
            try? await Task.sleep(for: .milliseconds(10))
        }
        XCTFail("Timed out waiting for Channels state")
    }
}

@MainActor
private final class RecordingChannelsService: ChannelsService {
    let initialSnapshot: ChannelSnapshot
    var messages: [String: String] = [:]
    var pending: [String: CheckedContinuation<Void, Never>] = [:]
    var replies: [String: String?] = [:]
    var pendingLoads: [String: CheckedContinuation<Void, Never>] = [:]
    var readBuffers: [String] = []
    var readThroughSeqs: [String: Int64?] = [:]

    init(initialSnapshot: ChannelSnapshot = FakeChannelsService.example) {
        self.initialSnapshot = initialSnapshot
    }

    func snapshots() -> AsyncStream<ChannelSnapshot> {
        AsyncStream { continuation in
            continuation.yield(initialSnapshot)
            continuation.finish()
        }
    }
    func send(_ text: String, to bufferID: String, replyTo: String?) async throws -> ChannelSendOutcome {
        messages[bufferID] = text
        replies[bufferID] = .some(replyTo)
        await withCheckedContinuation { pending[bufferID] = $0 }
        return .sent
    }
    func markRead(_ bufferID: String, throughSeq: Int64?) async throws {
        readBuffers.append(bufferID)
        readThroughSeqs[bufferID] = throughSeq
    }
    func addReaction(_ emoji: String, messageID: String, in bufferID: String) async throws {}
    func removeReaction(_ emoji: String, messageID: String, in bufferID: String) async throws {}
    func join(_ name: String, on networkID: String) async throws {}
    func openQuery(_ nick: String, on networkID: String) async throws {}
    func part(_ bufferID: String) async throws {}
    func loadOlder(in bufferID: String) async throws {
        await withCheckedContinuation { pendingLoads[bufferID] = $0 }
    }
}
