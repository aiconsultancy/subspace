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

    var trustMode: PairingTrustMode {
        if let caFingerprint {
            return .pinnedRoot(fingerprint: caFingerprint)
        }
        return .systemTrust
    }

    var expiresAt: Date {
        Date(timeIntervalSince1970: TimeInterval(expiresAtUnixSeconds))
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
        if let caFingerprint {
            return .pinnedRoot(fingerprint: caFingerprint)
        }
        return .systemTrust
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

    func loadPendingIdentity() throws -> PendingPairingIdentity?
    func savePendingIdentity(
        _ identity: PendingPairingIdentity,
        inviteSecret: OpaquePairingSecrets?
    ) throws
    func loadPendingInviteSecret() throws -> OpaquePairingSecrets?
    func deletePendingInviteSecret() throws
    func deletePendingIdentity() throws

    func loadAbandonedKeyReferences() throws -> [String]
    func addAbandonedKeyReference(_ reference: String) throws
    func clearAbandonedKeyReferences() throws

    func wipeAll() throws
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

    /// Atomic pending record binding the pending identity (including key reference and certificate)
    /// and its invite secret in a single Keychain item (REQ-04, REQ-12).
    private struct StoredPendingRecord: Codable, CustomStringConvertible, CustomDebugStringConvertible, CustomReflectable {
        let identity: PendingPairingIdentity
        let invite: String?

        var description: String {
            "StoredPendingRecord(api: \(identity.api), hasInvite: \(invite != nil))"
        }

        var debugDescription: String { description }

        var customMirror: Mirror {
            Mirror(self, children: ["identity": identity, "hasInvite": invite != nil])
        }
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

    func loadPendingIdentity() throws -> PendingPairingIdentity? {
        try loadJSON(StoredPendingRecord.self, account: Account.pendingRecord)?.identity
    }

    func savePendingIdentity(
        _ identity: PendingPairingIdentity,
        inviteSecret: OpaquePairingSecrets?
    ) throws {
        let record = StoredPendingRecord(
            identity: identity,
            invite: inviteSecret?.exposeInvite()
        )
        try saveJSON(record, account: Account.pendingRecord)
    }

    func loadPendingInviteSecret() throws -> OpaquePairingSecrets? {
        guard let record = try loadJSON(StoredPendingRecord.self, account: Account.pendingRecord),
              let invite = record.invite,
              !invite.isEmpty
        else {
            return nil
        }
        return OpaquePairingSecrets(invite: invite, headscaleKey: nil)
    }

    func deletePendingInviteSecret() throws {
        guard let record = try loadJSON(StoredPendingRecord.self, account: Account.pendingRecord),
              record.invite != nil
        else {
            return
        }
        try saveJSON(StoredPendingRecord(identity: record.identity, invite: nil), account: Account.pendingRecord)
    }

    func deletePendingIdentity() throws {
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
            try deletePendingIdentity()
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

/// Thread-safe in-memory identity store for unit tests, previews, and simulator smoke tests.
final class InMemoryPairingIdentityStore: PairingIdentityStore, @unchecked Sendable {
    private let lock = NSLock()
    private var confirmedIdentity: ConfirmedPairingIdentity?
    private var pendingRecord: (identity: PendingPairingIdentity, invite: OpaquePairingSecrets?)?
    private var abandonedKeyReferences: [String] = []

    init(
        confirmedIdentity: ConfirmedPairingIdentity? = nil,
        pendingIdentity: PendingPairingIdentity? = nil,
        pendingInviteSecret: OpaquePairingSecrets? = nil,
        abandonedKeyReferences: [String] = []
    ) {
        self.confirmedIdentity = confirmedIdentity
        self.pendingRecord = pendingIdentity.map { ($0, pendingInviteSecret) }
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

    func loadPendingIdentity() throws -> PendingPairingIdentity? {
        lock.withLock { pendingRecord?.identity }
    }

    func savePendingIdentity(
        _ identity: PendingPairingIdentity,
        inviteSecret: OpaquePairingSecrets?
    ) throws {
        lock.withLock {
            pendingRecord = (identity, inviteSecret)
        }
    }

    func loadPendingInviteSecret() throws -> OpaquePairingSecrets? {
        lock.withLock { pendingRecord?.invite }
    }

    func deletePendingInviteSecret() throws {
        lock.withLock {
            if let current = pendingRecord {
                pendingRecord = (current.identity, nil)
            }
        }
    }

    func deletePendingIdentity() throws {
        lock.withLock {
            pendingRecord = nil
        }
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
