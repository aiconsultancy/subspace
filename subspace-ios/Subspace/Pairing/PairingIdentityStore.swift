import Foundation
import Security

/// Pending device identity persisted in device-only Keychain storage before redemption (REQ-04).
struct PendingPairingIdentity: Codable, Equatable, Sendable {
    let api: String
    let caFingerprint: String?
    let expiresAtUnixSeconds: UInt64
    let deviceKey: DeviceKeyMaterial
    let tokenProfile: DeviceTokenProfile
    let deviceLabel: String
    var inviteRefusedAsUnusable: Bool
    var redemptionSettled: Bool
    /// Set once the attempt is over, so no launch ever resumes it.
    var conclusion: PendingConclusion?

    var trustMode: PairingTrustMode {
        PairingTrustMode(caFingerprint: caFingerprint)
    }

    var expiresAt: Date {
        Date(timeIntervalSince1970: TimeInterval(expiresAtUnixSeconds))
    }
}

/// How a pending attempt ended. A revoked attempt's key must still be deleted; a confirmed
/// attempt's key is the confirmed key, and an abandoned one waits for a later pairing (REQ-04).
enum PendingConclusion: String, Codable, Sendable {
    case confirmed
    case abandoned
    case revoked
}

/// The single pending Keychain item: the pending identity and the raw pairing link it redeems.
///
/// Storing both in one item means the identity can never be paired with another link's invite
/// (REQ-04, REQ-12). The raw link never appears in `description` or `dump`.
struct PendingPairingRecord: Codable, Equatable, Sendable, CustomStringConvertible, CustomDebugStringConvertible, CustomReflectable {
    var identity: PendingPairingIdentity
    let rawLink: String

    var description: String {
        "PendingPairingRecord(api: \(identity.api))"
    }

    var debugDescription: String { description }

    var customMirror: Mirror {
        Mirror(self, children: ["identity": identity])
    }
}

/// Confirmed device identity persisted in device-only Keychain storage after `GET /api/v1/me` succeeds.
struct ConfirmedPairingIdentity: Codable, Equatable, Sendable {
    let api: String
    let caFingerprint: String?
    let deviceKey: DeviceKeyMaterial
    let tokenProfile: DeviceTokenProfile
    let member: PairedMember
    let pairedAt: Date

    var trustMode: PairingTrustMode {
        PairingTrustMode(caFingerprint: caFingerprint)
    }
}

enum PairingIdentityStoreError: Error, Equatable, Sendable {
    case keychainStatus(OSStatus)
    case encodingFailed
    case decodingFailed
}

/// Device-only storage abstraction for pending and confirmed pairing identities (REQ-04, REQ-12).
///
/// An in-memory implementation backs simulator unit tests and previews where the unsigned test
/// host cannot persist Keychain items.
protocol PairingIdentityStore: Sendable {
    func loadConfirmedIdentity() throws -> ConfirmedPairingIdentity?
    func saveConfirmedIdentity(_ identity: ConfirmedPairingIdentity) throws
    func deleteConfirmedIdentity() throws

    func loadPendingRecord() throws -> PendingPairingRecord?
    func savePendingRecord(_ record: PendingPairingRecord) throws
    func deletePendingRecord() throws

    func loadAbandonedKeyReferences() throws -> [String]
    func addAbandonedKeyReference(_ reference: String) throws
    func removeAbandonedKeyReference(_ reference: String) throws
    func clearAbandonedKeyReferences() throws

    func wipeAll() throws
}

extension PairingIdentityStore {
    func loadPendingIdentity() throws -> PendingPairingIdentity? {
        try loadPendingRecord()?.identity
    }
}

/// Low-level Keychain item operations abstracted so `KeychainPairingIdentityStore` can be
/// unit-tested with injected write and delete failures.
protocol KeychainItemBacking: Sendable {
    func loadData(service: String, account: String) throws -> Data?
    func saveData(_ data: Data, service: String, account: String) throws
    func deleteItem(service: String, account: String) throws
}

/// Production Keychain backing using device-only protection (`kSecAttrAccessibleWhenUnlockedThisDeviceOnly`).
struct SystemKeychainBacking: KeychainItemBacking {
    func loadData(service: String, account: String) throws -> Data? {
        var query = baseQuery(service: service, account: account)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne

        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        if status == errSecItemNotFound {
            return nil
        }
        guard status == errSecSuccess else {
            throw PairingIdentityStoreError.keychainStatus(status)
        }
        return item as? Data
    }

    func saveData(_ data: Data, service: String, account: String) throws {
        let query = baseQuery(service: service, account: account)
        let attributes: [String: Any] = [
            kSecValueData as String: data,
            kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
        ]

        let updateStatus = SecItemUpdate(query as CFDictionary, attributes as CFDictionary)
        if updateStatus == errSecSuccess {
            return
        }
        if updateStatus != errSecItemNotFound {
            throw PairingIdentityStoreError.keychainStatus(updateStatus)
        }

        var addQuery = query
        addQuery[kSecValueData as String] = data
        addQuery[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        let addStatus = SecItemAdd(addQuery as CFDictionary, nil)
        guard addStatus == errSecSuccess else {
            throw PairingIdentityStoreError.keychainStatus(addStatus)
        }
    }

    func deleteItem(service: String, account: String) throws {
        let status = SecItemDelete(baseQuery(service: service, account: account) as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else {
            throw PairingIdentityStoreError.keychainStatus(status)
        }
    }

    private func baseQuery(service: String, account: String) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
    }
}

/// Keychain-backed store using device-only protection (`kSecAttrAccessibleWhenUnlockedThisDeviceOnly`).
final class KeychainPairingIdentityStore: PairingIdentityStore, @unchecked Sendable {
    private enum Account {
        static let confirmedIdentity = "pairing.confirmed.identity"
        static let pendingRecord = "pairing.pending.identity"
        static let abandonedKeyRefs = "pairing.abandoned.keys"
    }

    private let service: String
    private let backing: any KeychainItemBacking
    private let encoder = JSONEncoder()
    private let decoder = JSONDecoder()

    init(
        service: String = Bundle.main.bundleIdentifier ?? "com.example.subspace",
        backing: any KeychainItemBacking = SystemKeychainBacking()
    ) {
        self.service = service
        self.backing = backing
    }

    func loadConfirmedIdentity() throws -> ConfirmedPairingIdentity? {
        try loadJSON(ConfirmedPairingIdentity.self, account: Account.confirmedIdentity)
    }

    func saveConfirmedIdentity(_ identity: ConfirmedPairingIdentity) throws {
        try saveJSON(identity, account: Account.confirmedIdentity)
    }

    func deleteConfirmedIdentity() throws {
        try deleteItem(account: Account.confirmedIdentity)
    }

    func loadPendingRecord() throws -> PendingPairingRecord? {
        try loadJSON(PendingPairingRecord.self, account: Account.pendingRecord)
    }

    func savePendingRecord(_ record: PendingPairingRecord) throws {
        try saveJSON(record, account: Account.pendingRecord)
    }

    func deletePendingRecord() throws {
        try deleteItem(account: Account.pendingRecord)
    }

    func loadAbandonedKeyReferences() throws -> [String] {
        try loadJSON([String].self, account: Account.abandonedKeyRefs) ?? []
    }

    func addAbandonedKeyReference(_ reference: String) throws {
        var existing = try loadAbandonedKeyReferences()
        if !existing.contains(reference) {
            existing.append(reference)
            try saveJSON(existing, account: Account.abandonedKeyRefs)
        }
    }

    func removeAbandonedKeyReference(_ reference: String) throws {
        let existing = try loadAbandonedKeyReferences()
        if existing.contains(reference) {
            try saveJSON(existing.filter { $0 != reference }, account: Account.abandonedKeyRefs)
        }
    }

    func clearAbandonedKeyReferences() throws {
        try deleteItem(account: Account.abandonedKeyRefs)
    }

    func wipeAll() throws {
        var firstError: (any Error)?
        do {
            try deleteConfirmedIdentity()
        } catch {
            firstError = firstError ?? error
        }
        do {
            try deletePendingRecord()
        } catch {
            firstError = firstError ?? error
        }
        do {
            try clearAbandonedKeyReferences()
        } catch {
            firstError = firstError ?? error
        }
        if let firstError {
            throw firstError
        }
    }

    private func loadJSON<T: Decodable>(_ type: T.Type, account: String) throws -> T? {
        guard let data = try loadData(account: account) else { return nil }
        do {
            return try decoder.decode(type, from: data)
        } catch {
            throw PairingIdentityStoreError.decodingFailed
        }
    }

    private func saveJSON<T: Encodable>(_ value: T, account: String) throws {
        let data: Data
        do {
            data = try encoder.encode(value)
        } catch {
            throw PairingIdentityStoreError.encodingFailed
        }
        try saveData(data, account: account)
    }

    private func loadData(account: String) throws -> Data? {
        try backing.loadData(service: service, account: account)
    }

    private func saveData(_ data: Data, account: String) throws {
        try backing.saveData(data, service: service, account: account)
    }

    private func deleteItem(account: String) throws {
        try backing.deleteItem(service: service, account: account)
    }
}

#if DEBUG
/// Thread-safe in-memory identity store for unit tests, previews and simulator smoke tests.
final class InMemoryPairingIdentityStore: PairingIdentityStore, @unchecked Sendable {
    private let lock = NSLock()
    private var confirmedIdentity: ConfirmedPairingIdentity?
    private var pendingRecord: PendingPairingRecord?
    private var abandonedKeyReferences: [String] = []

    init(
        confirmedIdentity: ConfirmedPairingIdentity? = nil,
        pendingRecord: PendingPairingRecord? = nil,
        abandonedKeyReferences: [String] = []
    ) {
        self.confirmedIdentity = confirmedIdentity
        self.pendingRecord = pendingRecord
        self.abandonedKeyReferences = abandonedKeyReferences
    }

    func loadConfirmedIdentity() throws -> ConfirmedPairingIdentity? {
        lock.withLock { confirmedIdentity }
    }

    func saveConfirmedIdentity(_ identity: ConfirmedPairingIdentity) throws {
        lock.withLock { confirmedIdentity = identity }
    }

    func deleteConfirmedIdentity() throws {
        lock.withLock { confirmedIdentity = nil }
    }

    func loadPendingRecord() throws -> PendingPairingRecord? {
        lock.withLock { pendingRecord }
    }

    func savePendingRecord(_ record: PendingPairingRecord) throws {
        lock.withLock { pendingRecord = record }
    }

    func deletePendingRecord() throws {
        lock.withLock { pendingRecord = nil }
    }

    func loadAbandonedKeyReferences() throws -> [String] {
        lock.withLock { abandonedKeyReferences }
    }

    func addAbandonedKeyReference(_ reference: String) throws {
        lock.withLock {
            if !abandonedKeyReferences.contains(reference) {
                abandonedKeyReferences.append(reference)
            }
        }
    }

    func removeAbandonedKeyReference(_ reference: String) throws {
        lock.withLock { abandonedKeyReferences.removeAll { $0 == reference } }
    }

    func clearAbandonedKeyReferences() throws {
        lock.withLock { abandonedKeyReferences = [] }
    }

    func wipeAll() throws {
        lock.withLock {
            confirmedIdentity = nil
            pendingRecord = nil
            abandonedKeyReferences = []
        }
    }
}
#endif
