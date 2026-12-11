import CryptoKit
import Foundation
import Security

/// The Keychain owns the private key; Rust sees only public data and signatures.
final class DeviceKey: DeviceKeySigner, @unchecked Sendable {
    private let key: SecKey

    private init(key: SecKey) {
        self.key = key
    }

    /// The Keychain tag of a stored `DeviceKeyMaterial.keyReference`: its UTF-8 bytes. Every
    /// service that signs as a paired identity loads its key with this tag.
    static func tag(forReference reference: String) -> Data {
        Data(reference.utf8)
    }

    /// Creates a new identity under a caller-chosen unique Keychain tag.
    /// Never replace a pending identity whose redemption outcome is unknown.
    static func create(tag: Data) throws -> DeviceKey {
        guard !tag.isEmpty else {
            throw DeviceKeyError.Unavailable
        }
        return try createKey(tag: tag, permanent: true)
    }

    #if DEBUG && targetEnvironment(simulator)
    /// Exercises the production signing path without a signed test host.
    static func ephemeralForTest() throws -> DeviceKey {
        try createKey(tag: nil, permanent: false)
    }
    #endif

    private static func createKey(tag: Data?, permanent: Bool) throws -> DeviceKey {
        var privateAttributes: [String: Any] = [
            kSecAttrIsPermanent as String: permanent,
        ]
        if let tag {
            privateAttributes[kSecAttrApplicationTag as String] = tag
        }
        #if !targetEnvironment(simulator)
        guard let access = SecAccessControlCreateWithFlags(
            nil, kSecAttrAccessibleWhenUnlockedThisDeviceOnly, .privateKeyUsage, nil
        ) else {
            throw DeviceKeyError.Unavailable
        }
        privateAttributes[kSecAttrAccessControl as String] = access
        #else
        if permanent {
            privateAttributes[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        }
        #endif
        var attributes: [String: Any] = [
            kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
            kSecAttrKeySizeInBits as String: 256,
            kSecPrivateKeyAttrs as String: privateAttributes,
        ]
        #if !targetEnvironment(simulator)
        attributes[kSecAttrTokenID as String] = kSecAttrTokenIDSecureEnclave
        #endif
        guard let key = SecKeyCreateRandomKey(attributes as CFDictionary, nil) else {
            throw DeviceKeyError.Unavailable
        }
        return DeviceKey(key: key)
    }

    static func load(tag: Data) throws -> DeviceKey {
        let query: [String: Any] = [
            kSecClass as String: kSecClassKey,
            kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
            kSecAttrApplicationTag as String: tag,
            kSecReturnRef as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var item: CFTypeRef?
        guard !tag.isEmpty, SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess,
              let item, CFGetTypeID(item) == SecKeyGetTypeID() else {
            throw DeviceKeyError.Unavailable
        }
        return DeviceKey(key: item as! SecKey)
    }

    /// Deletes the key under `tag`. A key that no longer exists counts as deleted.
    static func delete(tag: Data) throws {
        guard !tag.isEmpty else {
            throw DeviceKeyError.Unavailable
        }
        let query: [String: Any] = [
            kSecClass as String: kSecClassKey,
            kSecAttrKeyType as String: kSecAttrKeyTypeECSECPrimeRandom,
            kSecAttrApplicationTag as String: tag,
        ]
        let status = SecItemDelete(query as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else {
            throw DeviceKeyError.Unavailable
        }
    }

    func publicKey() throws -> Data {
        guard let publicKey = SecKeyCopyPublicKey(key),
              let bytes = SecKeyCopyExternalRepresentation(publicKey, nil) as Data? else {
            throw DeviceKeyError.Unavailable
        }
        return bytes
    }

    func sign(message: Data) throws -> Data {
        guard let der = SecKeyCreateSignature(
            key, .ecdsaSignatureMessageX962SHA256, message as CFData, nil
        ) as Data?,
              let signature = try? P256.Signing.ECDSASignature(derRepresentation: der) else {
            throw DeviceKeyError.Unavailable
        }
        return signature.rawRepresentation
    }
}
