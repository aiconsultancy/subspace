import XCTest
@testable import Subspace

@MainActor
final class CoreChannelsServiceTests: XCTestCase {
    private typealias F = ChannelsFixture

    private func make(_ lines: [Int64] = [1, 2, 3]) async -> (CoreChannelsService, FakeChannelsCore) {
        let core = FakeChannelsCore()
        core.state = F.state([F.buffer(7, .channel(name: "#general"), unread: 2, mentions: 1), F.buffer(9, .query(nick: "bea"))])
        core.held = [7: lines.map { F.line($0) }, 9: []]
        let service = CoreChannelsService(client: core)
        await service.apply(F.reload)
        return (service, core)
    }

    private func seqs(_ service: CoreChannelsService, _ id: String = "7") -> [String] {
        service.snapshot.networks.flatMap(\.buffers).first { $0.id == id }?.lines.map(\.id) ?? []
    }

    func testReloadPresentsNetworksAndConversationsByOpaqueID() async throws {
        let (service, core) = await make()
        XCTAssertNotNil(core.observer, "the service registers for changes")
        let network = try XCTUnwrap(service.snapshot.networks.first)
        XCTAssertEqual(network.name, "Aurora")
        XCTAssertEqual(network.status, .connected)
        XCTAssertEqual(network.buffers.map(\.id), ["7", "9"])
        XCTAssertEqual(network.buffers.map(\.kind), [.channel, .directMessage])
        XCTAssertEqual(network.buffers.map(\.name), ["#general", "bea"])
        XCTAssertEqual(network.buffers[0].unread, 2)
        XCTAssertEqual(network.buffers[0].mentions, 1)
        let line = try XCTUnwrap(network.buffers[0].lines.first)
        XCTAssertEqual(line.id, "1")
        XCTAssertEqual(line.messageID, "m1")
        XCTAssertEqual(line.author, "ada")
        XCTAssertEqual(line.runs.map(\.text), ["line 1"])
    }

    func testNewLinesCatchUpAfterTheNewestHeldLineOnceEachInOrder() async {
        let (service, core) = await make()
        core.held[7]?.append(contentsOf: [F.line(4), F.line(5)])
        core.clearCalls()
        await service.apply(F.change(7, newest: 5))
        XCTAssertEqual(core.calls, ["after 7 3"], "no window refetch without a flag")
        XCTAssertEqual(seqs(service), ["1", "2", "3", "4", "5"])
        // A repeated change adds nothing.
        await service.apply(F.change(7, newest: 5))
        XCTAssertEqual(seqs(service), ["1", "2", "3", "4", "5"])
    }

    func testCatchUpPagesThroughAMissedBacklogInOrder() async {
        let (service, core) = await make()
        core.held[7]?.append(contentsOf: (4...253).map { F.line($0) })
        await service.apply(F.change(7, newest: 253))
        XCTAssertEqual(seqs(service), (1...253).map(String.init))
    }

    func testCatchUpPastTheWindowLimitStillShowsTheNewestLine() async {
        let (service, core) = await make()
        core.held[7]?.append(contentsOf: (4...1_990).map { F.line($0) })
        await service.apply(F.change(7, newest: 1_990))
        XCTAssertEqual(seqs(service).count, 1_990)
        // More than a page arrives while the window is close to its limit.
        core.held[7]?.append(contentsOf: (1_991...2_150).map { F.line($0) })
        await service.apply(F.change(7, newest: 2_150))
        let shown = seqs(service)
        XCTAssertEqual(shown.last, "2150")
        XCTAssertEqual(Set(shown).count, shown.count, "each line once")
        XCTAssertLessThanOrEqual(shown.count, CoreChannelsService.maxWindow)
        XCTAssertEqual(shown, shown.sorted { Int($0)! < Int($1)! }, "in order")
    }

    func testResetRefetchesTheWindowInsteadOfCatchingUp() async {
        let (service, core) = await make()
        // History was inserted before the held lines, as a reconnect's backfill does.
        core.held[7] = [F.line(-2), F.line(-1)] + (core.held[7] ?? []) + [F.line(4)]
        core.clearCalls()
        await service.apply(F.change(7, newest: 4, reset: true))
        XCTAssertFalse(core.calls.contains { $0.hasPrefix("after") })
        XCTAssertEqual(seqs(service), ["-2", "-1", "1", "2", "3", "4"])
    }

    func testChangedInPlaceRefetchesTheWindow() async throws {
        let (service, core) = await make()
        var reacted = F.line(2)
        reacted.reactions = [IrcReactionSummary(reaction: "👍", count: 2, mine: true, stopsAgent: false, reactors: [])]
        core.held[7]?[1] = reacted
        core.clearCalls()
        await service.apply(F.change(7, newest: 3, inPlace: true))
        XCTAssertEqual(
            core.calls,
            ["newest 7 200", "before 7 1"],
            "only the affected buffer refetches, without a snapshot call"
        )
        let line = try XCTUnwrap(service.snapshot.networks[0].buffers[0].lines.first { $0.id == "2" })
        XCTAssertEqual(line.reactions, [ChannelReaction(emoji: "👍", count: 2, selected: true)])
    }

    func testSnapshotAndWindowReadsNeverRunOnMainThread() async {
        let (service, core) = await make()
        XCTAssertTrue(core.calls.contains("snapshot"))
        XCTAssertTrue(core.calls.contains("newest 7 200"))
        XCTAssertTrue(
            core.mainThreadCalls.isEmpty,
            "FFI snapshot and line reads must run off MainActor, saw: \(core.mainThreadCalls)"
        )
        core.clearCalls()
        core.held[7]?.append(F.line(4))
        await service.apply(F.change(7, newest: 4))
        XCTAssertTrue(core.mainThreadCalls.isEmpty)
    }

    func testALostAnchorRefetchesTheWindow() async {
        let (service, core) = await make()
        core.held[7]?.append(F.line(4))
        core.missingAnchors = [3]
        await service.apply(F.change(7, newest: 4))
        XCTAssertEqual(seqs(service), ["1", "2", "3", "4"])
    }

    func testReconnectKeepsEveryLineOnceWithoutLossOrRepeats() async {
        let (service, core) = await make()
        core.state = F.state(core.state.buffers, status: .reconnecting(attempt: 1, delaySecs: 1, error: "offline"))
        await service.apply(ChannelsChange(reload: false, stateChanged: true, buffers: []))
        XCTAssertEqual(service.snapshot.networks[0].status, .reconnecting)
        // The server replays the lines missed, some the app already holds.
        core.held[7]? += [F.line(4), F.line(5)]
        core.state = F.state(core.state.buffers)
        await service.apply(ChannelsChange(
            reload: false, stateChanged: true,
            buffers: [IrcBufferChange(bufferId: 7, newestSeq: 5, reset: false, changedInPlace: false)]
        ))
        XCTAssertEqual(service.snapshot.networks[0].status, .connected)
        XCTAssertEqual(seqs(service), ["1", "2", "3", "4", "5"])
    }

    func testAConversationGoneFromTheStateIsDropped() async {
        let (service, core) = await make()
        core.state = F.state([core.state.buffers[1]])
        await service.apply(ChannelsChange(reload: false, stateChanged: true, buffers: []))
        XCTAssertEqual(service.snapshot.networks[0].buffers.map(\.id), ["9"])
    }

    func testLoadOlderShowsHeldLinesFirstThenAsksTheServer() async throws {
        let (service, core) = await make(Array(1...250))
        XCTAssertEqual(seqs(service).count, CoreChannelsService.initialWindow)
        core.clearCalls()
        try await service.loadOlder(in: "7")
        XCTAssertEqual(seqs(service), (1...250).map(String.init))
        XCTAssertFalse(core.calls.contains("history 7"))
        try await service.loadOlder(in: "7")
        XCTAssertTrue(core.calls.contains("history 7"), "nothing older is held, so the server is asked")
    }

    func testSendOutcomesMapAndUseTheOpaqueID() async throws {
        let (service, core) = await make()
        let sent = try await service.send("hello", to: "7", replyTo: "m1")
        XCTAssertEqual(sent, .sent)
        XCTAssertTrue(core.calls.contains("send 7 hello m1"))
        core.sendOutcome = .failed(reason: "refused")
        let failed = try await service.send("hello", to: "7", replyTo: nil)
        XCTAssertEqual(failed, .failed)
        core.sendOutcome = .uncertain
        let uncertain = try await service.send("hello", to: "7", replyTo: nil)
        XCTAssertEqual(uncertain, .uncertain)
        do {
            _ = try await service.send("hello", to: "8", replyTo: nil)
            XCTFail("an unknown conversation must throw")
        } catch {}
    }

    func testActionsReachTheCoreWithTheBufferID() async throws {
        let (service, core) = await make()
        core.clearCalls()
        try await service.addReaction("👍", messageID: "m1", in: "7")
        try await service.removeReaction("👍", messageID: "m1", in: "7")
        try await service.join("#ops", on: F.network)
        try await service.openQuery("cy", on: F.network)
        try await service.markRead("7")
        try await service.part("7")
        XCTAssertEqual(core.calls, [
            "react 7 m1 👍", "unreact 7 m1 👍", "join \(F.network) #ops", "query \(F.network) cy", "read 7", "part 7",
        ])
    }

    func testMarkReadSkipsWhenNewerUnseenLineArrived() async throws {
        let (service, core) = await make([1, 2, 3])
        core.clearCalls()
        // Line 4 arrives in the core before the queued markRead reaches it.
        core.held[7]?.append(F.line(4))
        try await service.markRead("7")
        XCTAssertFalse(
            core.calls.contains("read 7"),
            "markRead must not mark unseen lines read when the buffer has advanced"
        )

        // Even after the service publishes line 4, an explicit throughSeq captured when line 3
        // was rendered still prevents marking line 4 read unseen.
        await service.apply(F.change(7, newest: 4))
        core.clearCalls()
        try await service.markRead("7", throughSeq: 3)
        XCTAssertFalse(
            core.calls.contains("read 7"),
            "explicit rendered throughSeq must guard against a publish racing ahead of the task"
        )

        // Earlier backfill inserting a higher seq BEFORE the tail line (even outside
        // the visible window) must NOT block a receipt at the bottom (`throughSeq: 4`).
        core.held[7]?.insert(F.line(5), at: 0)
        core.clearCalls()
        try await service.markRead("7", throughSeq: 4)
        XCTAssertTrue(
            core.calls.contains("read 7"),
            "earlier backfill before the tail line must not block a read receipt at the bottom"
        )

        // When a buffer has no rendered lines, markRead without an explicit seq sends nothing.
        let (emptyService, emptyCore) = await make([])
        emptyCore.clearCalls()
        try await emptyService.markRead("7")
        XCTAssertFalse(
            emptyCore.calls.contains("read 7"),
            "markRead must not send an unbounded receipt when no rendered sequence is known"
        )
    }

    func testShutdownPreventsLaterPublishes() async {
        let (service, core) = await make([1, 2, 3])
        let before = service.snapshot
        service.shutdown()
        core.held[7]?.append(F.line(4))
        await service.apply(F.change(7, newest: 4))
        XCTAssertEqual(service.snapshot, before, "shutdown must prevent later snapshot updates")
    }

    func testObserverCallbacksReachSubscribers() async throws {
        let (service, core) = await make()
        var stream = service.snapshots().makeAsyncIterator()
        _ = await stream.next()
        core.held[7]?.append(F.line(4))
        let observer = try XCTUnwrap(core.observer)
        Task.detached { observer.onChange(change: F.change(7, newest: 4)) }
        let next = await stream.next()
        XCTAssertEqual(next?.networks[0].buffers[0].lines.last?.id, "4")
    }

    func testCoalescedChangesKeepTheNewestLineAndEveryFlag() {
        let first = F.change(7, newest: 3)
        let later = ChannelsChange(reload: false, stateChanged: true, buffers: [
            IrcBufferChange(bufferId: 7, newestSeq: 5, reset: true, changedInPlace: false),
            IrcBufferChange(bufferId: 9, newestSeq: nil, reset: false, changedInPlace: true),
        ])
        let merged = first.merged(with: later)
        XCTAssertTrue(merged.stateChanged)
        XCTAssertEqual(merged.buffers.map(\.bufferId), [7, 9])
        XCTAssertEqual(merged.buffers[0].newestSeq, 5)
        XCTAssertTrue(merged.buffers[0].reset)
        XCTAssertTrue(first.merged(with: F.reload).reload)
    }
}

/// The adapter over a real `ChannelsClient` and the loopback IRC fixture.
@MainActor
final class CoreChannelsServiceIntegrationTests: XCTestCase {
    func testShowsTheServersChannelAndSendsThroughTheCore() async throws {
        let server = try FakeIrcServer()
        defer { server.stop() }
        let client = try ChannelsClient()
        let service = CoreChannelsService(client: client)
        defer { service.shutdown() }
        try client.configureNetworks(configs: [IrcNetworkConfig(
            id: "local", name: "Local", host: "127.0.0.1", port: server.port, tls: false,
            nickname: "ada", altNicks: [], username: "ada", realname: "Ada", sasl: false,
            channels: ["#general"], autoConnect: true, highlights: [], caFingerprint: nil, path: .existingNetwork
        )], highlights: [])

        // Stopping the service ends the stream, so a missing line fails rather than hangs.
        let watchdog = Task { @MainActor in
            try? await Task.sleep(for: .seconds(10))
            service.shutdown()
        }
        defer { watchdog.cancel() }
        var shown: ChannelBuffer?
        for await snapshot in service.snapshots() {
            shown = snapshot.networks.first?.buffers.first {
                $0.name == "#general" && $0.lines.contains { $0.messageID == "msg-1" && !$0.reactions.isEmpty }
            }
            if shown != nil, snapshot.networks.first?.status == .connected { break }
        }
        let channel = try XCTUnwrap(shown)
        XCTAssertEqual(channel.kind, .channel)
        XCTAssertNotNil(UInt64(channel.id), "the conversation is named by the core's opaque ID")
        let line = try XCTUnwrap(channel.lines.first { $0.messageID == "msg-1" })
        XCTAssertEqual(line.author, "bob")
        XCTAssertTrue(line.runs.contains { $0.text == "bold" && $0.bold })
        XCTAssertEqual(line.reactions.first?.emoji, "👍")
        XCTAssertEqual(Set(channel.lines.map(\.id)).count, channel.lines.count, "each line once")

        let outcome = try await service.send("hi from the adapter", to: channel.id, replyTo: nil)
        XCTAssertEqual(outcome, .sent)
        XCTAssertTrue(server.waitForLine("PRIVMSG #general :hi from the adapter", timeout: 5))
    }
}
