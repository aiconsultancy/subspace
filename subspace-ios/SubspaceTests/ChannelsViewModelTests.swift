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
        model.draft = "Hello example.com"
        await model.send()
        await waitUntil { model.selectedBuffer?.lines.last?.runs.first?.text == "Hello example.com" }

        XCTAssertEqual(model.draft, "")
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
        model.draft = "Not sent"

        await model.send()

        XCTAssertEqual(model.draft, "Not sent")
        XCTAssertFalse(model.sending)
        XCTAssertNotNil(model.error)
        XCTAssertEqual(service.snapshot.networks[0].buffers[0].lines.count, 1)
    }

    private func waitUntil(_ condition: () -> Bool) async {
        for _ in 0..<100 {
            if condition() { return }
            try? await Task.sleep(for: .milliseconds(10))
        }
    }
}
