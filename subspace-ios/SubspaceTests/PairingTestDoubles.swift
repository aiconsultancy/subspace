import Foundation
import Security
@testable import Subspace

let pairingTestNow = Date(timeIntervalSince1970: 1_800_000_000)
let pairingTestInvite = "spair1.0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ-_"
let pairingTestOtherInvite = "spair1.ZYXWVUTSRQPONMLKJIHGFEDCBAzyxwvutsrqponmlkjihgfedcba9876543210-_"

func pairingTestLink(
    api: String = "https%3A%2F%2Fapi.example.com",
    invite: String = pairingTestInvite,
    exp: UInt64 = 1_800_000_300,
    version: String = "1",
    extra: String = ""
) -> String {
    "subspace://pair#v=\(version)&api=\(api)&invite=\(invite)&exp=\(exp)\(extra)"
}

func pairingTestMember(_ name: String = "Corin Tarrowmere") -> PairingCallOutcome<PairedMember> {
    .success(PairedMember(userID: "m1", displayName: name), apiDate: pairingTestNow)
}

let pairingTestRedeemed: PairingCallOutcome<Void> = .success((), apiDate: pairingTestNow)

func pairingTestKey(_ reference: String) -> DeviceKeyMaterial {
    DeviceKeyMaterial(keyReference: reference, certificate: "certificate-\(reference)", storedInSecureEnclave: false)
}

func pairingTestConfirmed(
    api: String = "https://api.example.com",
    keyReference: String = "confirmed-key"
) -> ConfirmedPairingIdentity {
    ConfirmedPairingIdentity(
        api: api,
        caFingerprint: nil,
        deviceKey: pairingTestKey(keyReference),
        tokenProfile: DeviceTokenProfile(audience: api),
        member: PairedMember(userID: "u1", displayName: "Corin Tarrowmere"),
        pairedAt: pairingTestNow
    )
}

func pairingTestPendingRecord(
    keyReference: String = "pending-key",
    rawLink: String = pairingTestLink()
) -> PendingPairingRecord {
    PendingPairingRecord(
        identity: PendingPairingIdentity(
            api: "https://api.example.com",
            caFingerprint: nil,
            expiresAtUnixSeconds: 1_800_000_300,
            deviceKey: pairingTestKey(keyReference),
            tokenProfile: DeviceTokenProfile(audience: "https://api.example.com"),
            deviceLabel: "iPhone (Test Phone)",
            inviteRefusedAsUnusable: false,
            redemptionSettled: false
        ),
        rawLink: rawLink
    )
}

final class TestWallClock: WallClock, @unchecked Sendable {
    private let lock = NSLock()
    private var current: Date

    init(now: Date) {
        self.current = now
    }

    func now() -> Date {
        lock.withLock { current }
    }

    func advance(by seconds: TimeInterval) {
        lock.withLock { current = current.addingTimeInterval(seconds) }
    }
}

final class TestMonotonicClock: MonotonicClock, @unchecked Sendable {
    private let lock = NSLock()
    private var current: Duration

    init(initial: Duration = .zero) {
        self.current = initial
    }

    func now() -> Duration {
        lock.withLock { current }
    }

    func advance(by duration: Duration) {
        lock.withLock { current += duration }
    }
}

final class TestSleeper: RetrySleeper, @unchecked Sendable {
    private let monotonicClock: TestMonotonicClock
    private let stepOverride: Duration?
    private let onSleep: (@Sendable () -> Void)?

    init(
        monotonicClock: TestMonotonicClock,
        stepOverride: Duration? = nil,
        onSleep: (@Sendable () -> Void)? = nil
    ) {
        self.monotonicClock = monotonicClock
        self.stepOverride = stepOverride
        self.onSleep = onSleep
    }

    func sleep(for duration: Duration) async throws {
        monotonicClock.advance(by: stepOverride ?? duration)
        onSleep?()
    }
}

struct TestPasteboard: PasteboardReading {
    let value: String?
    @MainActor func readString() -> String? { value }
}

/// Counts reads, so a test can check that the clipboard was not touched.
@MainActor
final class CountingPasteboard: PasteboardReading {
    let value: String?
    private(set) var reads = 0

    init(value: String?) {
        self.value = value
    }

    func readString() -> String? {
        reads += 1
        return value
    }
}

struct TestDeviceLabelProvider: DeviceLabelProviding {
    let label: String
    @MainActor func deviceLabel() -> String { label }
}

/// Holds suspended calls open until the test releases them.
actor TestGate {
    private var waiters: [CheckedContinuation<Void, Never>] = []
    private var arrivals: [CheckedContinuation<Void, Never>] = []
    private var isOpen = false

    func wait() async {
        guard !isOpen else { return }
        await withCheckedContinuation { continuation in
            waiters.append(continuation)
            let pending = arrivals
            arrivals = []
            pending.forEach { $0.resume() }
        }
    }

    func waitForArrival() async {
        guard waiters.isEmpty else { return }
        await withCheckedContinuation { arrivals.append($0) }
    }

    func open() {
        isOpen = true
        let pending = waiters
        waiters = []
        pending.forEach { $0.resume() }
    }
}

final class FakeKeychainBacking: KeychainItemBacking, @unchecked Sendable {
    private let lock = NSLock()
    private var storage: [String: Data] = [:]
    var failOnWriteNumber: Int?
    var failingDeleteAccounts: Set<String> = []
    private(set) var writeCount = 0

    func loadData(service: String, account: String) throws -> Data? {
        lock.withLock { storage[account] }
    }

    /// Stores bytes as they are, for items that cannot be decoded.
    func setRaw(_ data: Data, account: String) {
        lock.withLock { storage[account] = data }
    }

    func hasItem(_ account: String) -> Bool {
        lock.withLock { storage[account] != nil }
    }

    func saveData(_ data: Data, service: String, account: String) throws {
        try lock.withLock {
            writeCount += 1
            if let failOnWriteNumber, writeCount == failOnWriteNumber {
                throw PairingIdentityStoreError.keychainStatus(errSecIO)
            }
            storage[account] = data
        }
    }

    func deleteItem(service: String, account: String) throws {
        try lock.withLock {
            if failingDeleteAccounts.contains(account) {
                throw PairingIdentityStoreError.keychainStatus(errSecIO)
            }
            storage.removeValue(forKey: account)
        }
    }
}

/// In-memory store whose writes and deletions can be made to fail.
final class FailingPairingIdentityStore: PairingIdentityStore, @unchecked Sendable {
    let inner: InMemoryPairingIdentityStore
    var failConfirmedSave = false
    var failConfirmedRead = false
    var failPendingDelete = false
    var failAbandonedAdd = false
    var failAbandonedRead = false
    var failPendingRead = false
    var failPendingSave = false
    var failConfirmedDelete = false

    init(inner: InMemoryPairingIdentityStore = InMemoryPairingIdentityStore()) {
        self.inner = inner
    }

    struct Failure: Error {}

    func loadConfirmedIdentity() throws -> ConfirmedPairingIdentity? {
        if failConfirmedRead { throw Failure() }
        return try inner.loadConfirmedIdentity()
    }

    func saveConfirmedIdentity(_ identity: ConfirmedPairingIdentity) throws {
        if failConfirmedSave { throw Failure() }
        try inner.saveConfirmedIdentity(identity)
    }

    func deleteConfirmedIdentity() throws {
        if failConfirmedDelete { throw Failure() }
        try inner.deleteConfirmedIdentity()
    }
    func loadPendingRecord() throws -> PendingPairingRecord? {
        if failPendingRead { throw Failure() }
        return try inner.loadPendingRecord()
    }
    func savePendingRecord(_ record: PendingPairingRecord) throws {
        if failPendingSave { throw Failure() }
        try inner.savePendingRecord(record)
    }
    func deletePendingRecord() throws {
        if failPendingDelete { throw Failure() }
        try inner.deletePendingRecord()
    }
    func loadAbandonedKeyReferences() throws -> [String] {
        if failAbandonedRead { throw Failure() }
        return try inner.loadAbandonedKeyReferences()
    }
    // Like the Keychain store, adding to or removing from the list reads it first.
    func addAbandonedKeyReference(_ reference: String) throws {
        if failAbandonedAdd || failAbandonedRead { throw Failure() }
        try inner.addAbandonedKeyReference(reference)
    }
    func removeAbandonedKeyReference(_ reference: String) throws {
        if failAbandonedRead { throw Failure() }
        try inner.removeAbandonedKeyReference(reference)
    }
    func clearAbandonedKeyReferences() throws { try inner.clearAbandonedKeyReferences() }

}

@MainActor
func pairingTestModel(
    service: FakePairingService,
    store: any PairingIdentityStore,
    monotonicClock: TestMonotonicClock = TestMonotonicClock(),
    pasteboard: any PasteboardReading = TestPasteboard(value: nil)
) -> PairingModel {
    PairingModel(
        service: service,
        store: store,
        wallClock: TestWallClock(now: pairingTestNow),
        monotonicClock: monotonicClock,
        sleeper: TestSleeper(monotonicClock: monotonicClock),
        pasteboard: pasteboard,
        deviceLabelProvider: TestDeviceLabelProvider(label: "iPhone (Test Phone)")
    )
}

/// Lets exactly one caller through.
actor HeldOnce {
    private var claimed = false

    func claim() -> Bool {
        defer { claimed = true }
        return !claimed
    }
}
