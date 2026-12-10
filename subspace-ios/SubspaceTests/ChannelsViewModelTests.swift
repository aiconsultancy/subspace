import XCTest
@testable import Subspace

@MainActor
final class ChannelsViewModelTests: XCTestCase {
    func testSnapshotsAndSendingPreserveConversation() async throws {
        let service = FakeChannelsService()
        let model = ChannelsViewModel(service: service)
        let observation = Task { await model.observe() }
        defer { observation.cancel() }
        await waitUntil { !model.snapshot.networks.isEmpty }

        XCTAssertEqual(model.snapshot.networks.first?.buffers.first?.unread, 3)
        XCTAssertEqual(model.snapshot.networks.first?.buffers.first?.mentions, 1)
        model.selection = "general"
        model.drafts["general"] = "Hello example.com"
        await model.send("general")
        await waitUntil { model.selectedBuffer?.lines.last?.runs.first?.text == "Hello example.com" }

        XCTAssertEqual(model.drafts["general"], nil)
        XCTAssertFalse(model.sending)
        XCTAssertEqual(model.selectedBuffer?.lines.last?.runs.first?.text, "Hello example.com")
    }

    func testOlderLinesAndReactionsRemainInSnapshot() async throws {
        let service = FakeChannelsService()
        let model = ChannelsViewModel(service: service)
        let observation = Task { await model.observe() }
        defer { observation.cancel() }
        await waitUntil { !model.snapshot.networks.isEmpty }
        model.selection = "general"
        await model.loadOlder()
        await waitUntil { model.selectedBuffer?.lines.first?.id == "older-general" }
        XCTAssertEqual(model.selectedBuffer?.lines.first?.id, "older-general")

        let reaction = try XCTUnwrap(model.selectedBuffer?.lines.last?.reactions.first)
        await model.react(reaction, lineID: "welcome")
        await waitUntil { model.selectedBuffer?.lines.last?.reactions.first?.count == 3 }
        XCTAssertEqual(model.selectedBuffer?.lines.last?.reactions.first?.count, 3)
        XCTAssertEqual(model.selectedBuffer?.lines.last?.reactions.first?.selected, true)
    }

    func testFailedSendKeepsDraftAndOffersRetry() async {
        let service = FakeChannelsService()
        service.failSend = true
        let model = ChannelsViewModel(service: service)
        model.selection = "general"
        model.drafts["general"] = "Not sent"

        await model.send("general")

        XCTAssertEqual(model.drafts["general"], "Not sent")
        XCTAssertFalse(model.sending)
        XCTAssertNotNil(model.error)
        XCTAssertEqual(service.snapshot.networks[0].buffers[0].lines.count, 1)
    }

    func testDraftsStayInTheirConversation() async {
        let service = FakeChannelsService()
        let model = ChannelsViewModel(service: service)
        model.selection = "member"
        model.drafts["member"] = "Private message"
        model.selection = "general"

        await model.send("general")

        XCTAssertEqual(service.snapshot.networks[0].buffers[0].lines.count, 1)
        XCTAssertEqual(model.drafts["member"], "Private message")
        XCTAssertNil(model.drafts["general"])
    }

    func testSwitchDuringSendKeepsDestinationAndOtherDraft() async {
        let service = DelayedChannelsService()
        let model = ChannelsViewModel(service: service)
        model.selection = "member"
        model.drafts["member"] = "Private message"
        let send = Task { await model.send("member") }
        await waitUntil { service.pending != nil }
        guard let pending = service.pending else {
            XCTFail("Send did not start")
            send.cancel()
            return
        }
        model.selection = "general"
        XCTAssertNil(model.drafts["general"])
        pending.resume()
        await send.value

        XCTAssertEqual(service.destination, "member")
        XCTAssertEqual(service.text, "Private message")
        XCTAssertNil(model.drafts["member"])
        XCTAssertNil(model.drafts["general"])
    }

    func testEditingDuringSendPreservesNewDraft() async {
        let service = DelayedChannelsService()
        let model = ChannelsViewModel(service: service)
        model.drafts["member"] = "First message"
        let send = Task { await model.send("member") }
        await waitUntil { service.pending != nil }
        guard let pending = service.pending else {
            XCTFail("Send did not start")
            send.cancel()
            return
        }
        model.drafts["member"] = "Next message"
        pending.resume()
        await send.value
        XCTAssertEqual(model.drafts["member"], "Next message")
    }

    func testMarkReadClearsOnlyShownBufferCounts() async {
        var snapshot = FakeChannelsService.example
        snapshot.networks[0].buffers[1].unread = 2
        snapshot.networks[0].buffers[1].mentions = 1
        let service = FakeChannelsService(snapshot: snapshot)
        let model = ChannelsViewModel(service: service)
        await model.markRead("general")
        XCTAssertEqual(service.snapshot.networks[0].buffers[0].unread, 0)
        XCTAssertEqual(service.snapshot.networks[0].buffers[0].mentions, 0)
        XCTAssertEqual(service.snapshot.networks[0].buffers[1].unread, 2)
        XCTAssertEqual(service.snapshot.networks[0].buffers[1].mentions, 1)
    }

    private func waitUntil(_ condition: () -> Bool) async {
        for _ in 0..<100 {
            if condition() { return }
            try? await Task.sleep(for: .milliseconds(10))
        }
    }
}

@MainActor
private final class DelayedChannelsService: ChannelsService {
    var pending: CheckedContinuation<Void, Never>?
    var destination: String?
    var text: String?

    func snapshots() -> AsyncStream<ChannelsSnapshot> { AsyncStream { $0.finish() } }
    func send(_ text: String, to bufferID: String) async throws {
        self.text = text
        destination = bufferID
        await withCheckedContinuation { pending = $0 }
    }
    func markRead(_ bufferID: String) async throws {}
    func react(_ emoji: String, to lineID: String, in bufferID: String) async throws {}
    func join(_ name: String, on networkID: String) async throws {}
    func part(_ bufferID: String) async throws {}
    func loadOlder(in bufferID: String) async throws {}
}
