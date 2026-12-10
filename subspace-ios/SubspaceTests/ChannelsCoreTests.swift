import Foundation
import Network
import XCTest
@testable import Subspace

final class ChannelsCoreTests: XCTestCase {
    func testEmbeddedNetworkPathIsRejected() throws {
        let client = try ChannelsClient()
        defer { client.shutdown() }

        let config = IrcNetworkConfig(
            id: "fleet",
            name: "Fleet",
            host: "irc.example.com",
            port: 6697,
            tls: true,
            nickname: "ada",
            altNicks: [],
            username: "ada",
            realname: "Ada",
            sasl: false,
            channels: ["#general"],
            autoConnect: false,
            highlights: [],
            caFingerprint: nil,
            path: .embedded(socksHost: "127.0.0.1", socksPort: 1080)
        )

        XCTAssertThrowsError(try client.configureNetworks(configs: [config], highlights: [])) { error in
            guard let channelsError = error as? ChannelsError else {
                return XCTFail("Unexpected error type: \(error)")
            }
            if case .UnsupportedNetworkPath = channelsError {
                return
            }
            XCTFail("Expected UnsupportedNetworkPath, got \(channelsError)")
        }
    }

    func testSaslWithoutTlsIsRejected() throws {
        let client = try ChannelsClient()
        defer { client.shutdown() }

        let config = IrcNetworkConfig(
            id: "local",
            name: "Local",
            host: "irc.example.com",
            port: 6667,
            tls: false,
            nickname: "ada",
            altNicks: [],
            username: "ada",
            realname: "Ada",
            sasl: true,
            channels: [],
            autoConnect: false,
            highlights: [],
            caFingerprint: nil,
            path: .existingNetwork
        )

        XCTAssertThrowsError(try client.configureNetworks(configs: [config], highlights: [])) { error in
            guard let channelsError = error as? ChannelsError else {
                return XCTFail("Unexpected error type: \(error)")
            }
            if case .SaslRequiresTls = channelsError {
                return
            }
            XCTFail("Expected SaslRequiresTls, got \(channelsError)")
        }
    }

    func testIssuedLoginRedactsPasswordInSwiftRepresentations() {
        let secret = "super-secret-sasl-password"
        let creds = IrcIssuedLogin(nickname: "ada", username: "ada@ios", password: secret)

        let described = String(describing: creds)
        let reflected = String(reflecting: creds)
        var dumped = ""
        dump(creds, to: &dumped)

        for output in [described, reflected, dumped] {
            XCTAssertTrue(output.contains("ada@ios"), output)
            XCTAssertFalse(output.contains(secret), output)
            XCTAssertTrue(output.contains("***"), output)
        }
    }

    func testCredentialProviderIsReleasedOnShutdown() throws {
        let client = try ChannelsClient()
        weak var released: LoginProvider?
        do {
            let provider = LoginProvider()
            released = provider
            client.setCredentialProvider(provider: provider)
        }
        XCTAssertNotNil(released)
        client.shutdown()
        XCTAssertNil(released)
    }

    func testConnectsJoinsAndObservesFormattedMessageAndReaction() async throws {
        let server = try FakeIrcServer()
        defer { server.stop() }

        let client = try ChannelsClient()
        defer { client.shutdown() }

        let channelKey = IrcBufferKey(networkId: "local", target: .channel(name: "#general"))
        let changed = expectation(description: "Observer reports changed buffers")
        let observer = RecordingObserver { change in
            !change.buffers.isEmpty
        } onMatch: {
            changed.fulfill()
        }
        client.setObserver(observer: observer)

        let config = IrcNetworkConfig(
            id: "local",
            name: "Local",
            host: "127.0.0.1",
            port: server.port,
            tls: false,
            nickname: "ada",
            altNicks: [],
            username: "ada",
            realname: "Ada",
            sasl: false,
            channels: ["#general"],
            autoConnect: true,
            highlights: [],
            caFingerprint: nil,
            path: .existingNetwork
        )
        try client.configureNetworks(configs: [config], highlights: [])

        await fulfillment(of: [changed], timeout: 5.0)

        let channel = try await waitForBuffer(client, target: .channel(name: "#general"))
        let lines = try await waitForLines(client, buffer: channel.id) { lines in
            lines.contains { $0.msgid == "msg-1" && !$0.reactions.isEmpty }
        }
        let line = try XCTUnwrap(lines.first(where: { $0.msgid == "msg-1" }))
        XCTAssertEqual(line.plainText, "Hello @ada bold")
        XCTAssertTrue(line.runs.contains(where: { $0.text == "bold" && $0.bold }))
        XCTAssertEqual(line.reactions.first?.reaction, "👍")
        XCTAssertEqual(line.reactions.first?.count, 1)

        let older = try client.lines(
            buffer: channel.id,
            anchor: .before(seq: line.seq),
            limit: 50
        )
        XCTAssertTrue(older.allSatisfy { $0.seq < line.seq })
        let newer = try client.lines(buffer: channel.id, anchor: .after(seq: line.seq), limit: 50)
        XCTAssertTrue(newer.allSatisfy { $0.seq > line.seq })
        XCTAssertTrue(try client.lines(buffer: channel.id, anchor: .newest, limit: 0).isEmpty)

        let snapshot = client.snapshot()
        let state = try XCTUnwrap(snapshot.buffers.first(where: { $0.id == channel.id }))
        XCTAssertEqual(state.key, channelKey)
        XCTAssertTrue(state.joined)
        XCTAssertEqual(state.unreadCount, 1)
        XCTAssertEqual(state.mentionCount, 1)
        XCTAssertEqual(state.newestSeq, line.seq)

        let outcome = try await client.sendMessage(
            buffer: channel.id,
            text: "hi from ios",
            replyTo: nil
        )
        XCTAssertEqual(outcome, .sent)
        XCTAssertTrue(server.waitForLine("PRIVMSG #general :hi from ios", timeout: 5.0))
    }

    func testRegisteringAnObserverAsksItToReload() async {
        let client = try? ChannelsClient()
        defer { client?.shutdown() }

        let reloaded = expectation(description: "Observer starts from current state")
        let observer = RecordingObserver { change in change.reload } onMatch: {
            reloaded.fulfill()
        }
        client?.setObserver(observer: observer)
        await fulfillment(of: [reloaded], timeout: 5.0)
    }

    func testDroppingClientWithoutShutdownClosesConnection() async throws {
        let server = try FakeIrcServer()
        defer { server.stop() }

        var client: ChannelsClient? = try ChannelsClient()
        let config = IrcNetworkConfig(
            id: "local",
            name: "Local",
            host: "127.0.0.1",
            port: server.port,
            tls: false,
            nickname: "ada",
            altNicks: [],
            username: "ada",
            realname: "Ada",
            sasl: false,
            channels: [],
            autoConnect: true,
            highlights: [],
            caFingerprint: nil,
            path: .existingNetwork
        )
        try client?.configureNetworks(configs: [config], highlights: [])

        let connected = try await waitForSnapshot(client!) { snapshot in
            snapshot.networks.contains { net in
                guard net.id == "local", case .connected = net.status else { return false }
                return true
            }
        }
        XCTAssertTrue(connected)

        // Release the last reference without calling `shutdown()`.
        client = nil

        XCTAssertTrue(server.waitForDisconnect(timeout: 5.0))
    }

    func testShutdownFromOnChangeOnDeliveryThreadStopsWithoutCrash() async throws {
        let server = try FakeIrcServer()
        defer { server.stop() }

        let client = try ChannelsClient()
        let shutDown = expectation(description: "Observer calls shutdown from onChange")
        let observer = RecordingObserver { [weak client] change in
            guard !change.reload, let client else { return false }
            return client.snapshot().networks.contains { net in
                guard net.id == "local", case .connected = net.status else { return false }
                return true
            }
        } onMatch: { [weak client] in
            client?.shutdown()
            shutDown.fulfill()
        }
        client.setObserver(observer: observer)

        let config = IrcNetworkConfig(
            id: "local",
            name: "Local",
            host: "127.0.0.1",
            port: server.port,
            tls: false,
            nickname: "ada",
            altNicks: [],
            username: "ada",
            realname: "Ada",
            sasl: false,
            channels: [],
            autoConnect: true,
            highlights: [],
            caFingerprint: nil,
            path: .existingNetwork
        )
        try client.configureNetworks(configs: [config], highlights: [])
        await fulfillment(of: [shutDown], timeout: 5.0)

        XCTAssertTrue(server.waitForDisconnect(timeout: 5.0))
        do {
            _ = try await client.sendMessage(
                buffer: 1,
                text: "ping",
                replyTo: nil
            )
            XCTFail("Expected RuntimeStopped")
        } catch {
            guard let channelsError = error as? ChannelsError,
                  case .RuntimeStopped = channelsError
            else {
                return XCTFail("Expected RuntimeStopped, got \(error)")
            }
        }
    }
}

private func waitForLines(
    _ client: ChannelsClient,
    buffer: UInt64,
    timeout: TimeInterval = 5.0,
    _ predicate: ([IrcTranscriptLine]) -> Bool
) async throws -> [IrcTranscriptLine] {
    let deadline = Date().addingTimeInterval(timeout)
    while Date() < deadline {
        let lines = try client.lines(buffer: buffer, anchor: .newest, limit: 50)
        if predicate(lines) {
            return lines
        }
        try await Task.sleep(nanoseconds: 50_000_000)
    }
    XCTFail("Timed out waiting for transcript lines")
    return []
}

private func waitForBuffer(
    _ client: ChannelsClient,
    target: IrcTarget,
    timeout: TimeInterval = 5.0
) async throws -> IrcBufferState {
    let deadline = Date().addingTimeInterval(timeout)
    while Date() < deadline {
        if let buffer = client.snapshot().buffers.first(where: { $0.key.target == target }) {
            return buffer
        }
        try await Task.sleep(nanoseconds: 50_000_000)
    }
    XCTFail("Timed out waiting for buffer \(target)")
    throw ChannelsError.BufferNotFound
}

private func waitForSnapshot(
    _ client: ChannelsClient,
    timeout: TimeInterval = 5.0,
    _ predicate: (ChannelsSnapshot) -> Bool
) async throws -> Bool {
    let deadline = Date().addingTimeInterval(timeout)
    while Date() < deadline {
        if predicate(client.snapshot()) {
            return true
        }
        try await Task.sleep(nanoseconds: 50_000_000)
    }
    return false
}

private final class RecordingObserver: ChannelsObserver, @unchecked Sendable {
    private let lock = NSLock()
    private let predicate: (ChannelsChange) -> Bool
    private let onMatch: () -> Void
    private var matched = false

    init(predicate: @escaping (ChannelsChange) -> Bool, onMatch: @escaping () -> Void) {
        self.predicate = predicate
        self.onMatch = onMatch
    }

    func onChange(change: ChannelsChange) {
        lock.lock()
        let shouldFulfill = !matched && predicate(change)
        if shouldFulfill {
            matched = true
        }
        lock.unlock()
        if shouldFulfill {
            onMatch()
        }
    }
}

private final class LoginProvider: IrcCredentialProvider, @unchecked Sendable {
    func issueLogin(networkId: String) throws -> IrcIssuedLogin {
        throw IrcCredentialError.Unavailable
    }

    func loginRefused(networkId: String) {}
}

private final class FakeIrcServer: @unchecked Sendable {
    private let listener: NWListener
    private let queue = DispatchQueue(label: "fake-irc-server")
    private let lock = NSLock()
    private var connection: NWConnection?
    private var buffer = Data()
    private var receivedLines: [String] = []
    private var lineWaiter: DispatchSemaphore?
    private var disconnected = false
    private var disconnectWaiter: DispatchSemaphore?
    private var welcomed = false
    private var joined = false

    private(set) var port: UInt16 = 0

    init() throws {
        let params = NWParameters.tcp
        listener = try NWListener(using: params, on: .any)
        let ready = DispatchSemaphore(value: 0)
        listener.stateUpdateHandler = { state in
            switch state {
            case .ready, .failed, .cancelled:
                ready.signal()
            default:
                break
            }
        }
        listener.newConnectionHandler = { [weak self] conn in
            self?.accept(conn)
        }
        listener.start(queue: queue)
        guard ready.wait(timeout: .now() + 10) == .success else {
            listener.cancel()
            throw NSError(domain: "FakeIrcServer", code: 2)
        }
        guard case .ready = listener.state else {
            listener.cancel()
            throw NSError(domain: "FakeIrcServer", code: 3)
        }
        guard let boundPort = listener.port?.rawValue else {
            throw NSError(domain: "FakeIrcServer", code: 1)
        }
        port = boundPort
    }

    func stop() {
        lock.lock()
        let conn = connection
        connection = nil
        lock.unlock()
        conn?.cancel()
        listener.cancel()
    }

    func waitForLine(_ expected: String, timeout: TimeInterval) -> Bool {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            lock.lock()
            let found = receivedLines.contains(expected)
            if !found {
                lineWaiter = DispatchSemaphore(value: 0)
            }
            let waiter = lineWaiter
            lock.unlock()
            if found {
                return true
            }
            _ = waiter?.wait(timeout: .now() + 0.1)
        }
        return false
    }

    func waitForDisconnect(timeout: TimeInterval) -> Bool {
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            lock.lock()
            let isDisconnected = disconnected
            if !isDisconnected {
                disconnectWaiter = DispatchSemaphore(value: 0)
            }
            let waiter = disconnectWaiter
            lock.unlock()
            if isDisconnected {
                return true
            }
            _ = waiter?.wait(timeout: .now() + 0.1)
        }
        return false
    }

    private func accept(_ conn: NWConnection) {
        lock.lock()
        connection = conn
        lock.unlock()
        conn.start(queue: queue)
        receiveLoop(conn)
    }

    private func receiveLoop(_ conn: NWConnection) {
        conn.receive(minimumIncompleteLength: 1, maximumLength: 4096) { [weak self] data, _, isComplete, error in
            guard let self else { return }
            if let data, !data.isEmpty {
                self.handleData(data, on: conn)
            }
            if isComplete || error != nil {
                self.lock.lock()
                self.disconnected = true
                let waiter = self.disconnectWaiter
                self.lock.unlock()
                waiter?.signal()
            } else {
                self.receiveLoop(conn)
            }
        }
    }

    private func handleData(_ data: Data, on conn: NWConnection) {
        buffer.append(data)
        while let range = buffer.range(of: Data("\r\n".utf8)) {
            let lineData = buffer.subdata(in: 0..<range.lowerBound)
            buffer.removeSubrange(0..<range.upperBound)
            guard let line = String(data: lineData, encoding: .utf8) else { continue }
            handleLine(line, on: conn)
        }
    }

    private func handleLine(_ line: String, on conn: NWConnection) {
        lock.lock()
        receivedLines.append(line)
        let waiter = lineWaiter
        lock.unlock()
        waiter?.signal()

        if line == "CAP LS 302" {
            send(":irc.test CAP * LS :message-tags echo-message\r\n", on: conn)
        } else if line.hasPrefix("CAP REQ ") {
            let caps = line.dropFirst("CAP REQ :".count)
            send(":irc.test CAP * ACK :\(caps)\r\n", on: conn)
        } else if line == "CAP END" && !welcomed {
            welcomed = true
            send(
                ":irc.test 001 ada :Welcome to irc.test\r\n:irc.test 376 ada :End of MOTD\r\n",
                on: conn
            )
        } else if line.hasPrefix("JOIN #general") && !joined {
            joined = true
            send(
                ":ada!ada@host JOIN #general\r\n"
                    + ":irc.test 353 ada = #general :ada @bob\r\n"
                    + ":irc.test 366 ada #general :End of /NAMES list.\r\n"
                    + "@msgid=msg-1;time=2026-12-09T12:00:00.000Z :bob!bob@host PRIVMSG #general :Hello @ada \u{02}bold\u{02}\r\n"
                    + "@msgid=react-1;+draft/react=👍;+draft/reply=msg-1;time=2026-12-09T12:00:01.000Z :bob!bob@host TAGMSG #general\r\n",
                on: conn
            )
        }
    }

    private func send(_ text: String, on conn: NWConnection) {
        conn.send(content: Data(text.utf8), completion: .contentProcessed { _ in })
    }
}
