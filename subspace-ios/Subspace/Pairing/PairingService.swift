import Foundation
#if canImport(UIKit)
import UIKit
#endif

/// Service boundary for pairing link parsing, key management and the core's single-attempt
/// pairing calls (REQ-04, REQ-09). The model owns retries, the budget and the lifecycle.
protocol PairingService: Sendable {
    /// False while the service is not wired to the core: the app then hides pairing entirely.
    var isAvailable: Bool { get }

    func parseLink(_ rawLink: String) throws(PairingLinkParseError) -> ParsedPairingLink

    func fetchTokenProfile(link: ParsedPairingLink) async -> PairingCallOutcome<DeviceTokenProfile>

    func createDeviceKey() async throws -> DeviceKeyMaterial

    /// Throws when the Keychain did not confirm the deletion. A key that no longer exists counts
    /// as deleted, since a cleanup retry may delete the same key again.
    func deleteDeviceKey(reference: String) async throws

    func redeemInvite(
        link: ParsedPairingLink,
        deviceKey: DeviceKeyMaterial,
        deviceLabel: String
    ) async -> PairingCallOutcome<Void>

    func confirmIdentity(
        link: ParsedPairingLink,
        deviceKey: DeviceKeyMaterial,
        tokenProfile: DeviceTokenProfile
    ) async -> PairingCallOutcome<PairedMember>

    func unpairDevice(
        api: String,
        trustMode: PairingTrustMode,
        deviceKey: DeviceKeyMaterial,
        tokenProfile: DeviceTokenProfile
    ) async -> UnpairOutcome
}

extension PairingService {
    var isAvailable: Bool { true }
}

/// Bridges the shared Rust `parsePairingLink` UniFFI function into Swift pairing types.
enum CorePairingLinkParser {
    static func parse(_ rawLink: String) throws(PairingLinkParseError) -> ParsedPairingLink {
        let trimmed = rawLink.trimmingCharacters(in: .whitespacesAndNewlines)
        do {
            return ParsedPairingLink(core: try parsePairingLink(link: trimmed), rawLink: trimmed)
        } catch let error as PairingLinkError {
            throw mapError(error)
        } catch {
            throw .invalidFormat
        }
    }

    private static func mapError(_ error: PairingLinkError) -> PairingLinkParseError {
        switch error {
        case .NotPairingLink:
            return .notPairingLink
        case .TooLarge:
            return .tooLarge
        case .UnknownVersion:
            return .unknownVersion
        case .InsecureApi:
            return .insecureAPI
        case .InsecureControl:
            return .insecureControl
        case .MissingField(let field):
            return .missingField(field)
        case .MalformedField, .EmptyField, .InvalidEncoding, .DuplicateField,
             .UnknownField, .InvalidApi, .InvalidInvite, .InvalidExpiry,
             .InvalidControl, .KeyWithoutControl, .InvalidKey, .InvalidFingerprint:
            return .invalidFormat
        }
    }
}

/// Placeholder production service until the core pairing client and device key are wired.
///
/// Uses the real Rust `parsePairingLink`; nothing else works, so the app gates pairing off
/// while this service is in use.
struct UnwiredPairingService: PairingService {
    struct Unavailable: Error {}

    var isAvailable: Bool { false }

    func parseLink(_ rawLink: String) throws(PairingLinkParseError) -> ParsedPairingLink {
        try CorePairingLinkParser.parse(rawLink)
    }

    func fetchTokenProfile(link: ParsedPairingLink) async -> PairingCallOutcome<DeviceTokenProfile> {
        .unknown(apiDate: nil)
    }

    func createDeviceKey() async throws -> DeviceKeyMaterial {
        throw Unavailable()
    }

    func deleteDeviceKey(reference: String) async throws {}

    func redeemInvite(
        link: ParsedPairingLink,
        deviceKey: DeviceKeyMaterial,
        deviceLabel: String
    ) async -> PairingCallOutcome<Void> {
        .unknown(apiDate: nil)
    }

    func confirmIdentity(
        link: ParsedPairingLink,
        deviceKey: DeviceKeyMaterial,
        tokenProfile: DeviceTokenProfile
    ) async -> PairingCallOutcome<PairedMember> {
        .unknown(apiDate: nil)
    }

    func unpairDevice(
        api: String,
        trustMode: PairingTrustMode,
        deviceKey: DeviceKeyMaterial,
        tokenProfile: DeviceTokenProfile
    ) async -> UnpairOutcome {
        .unreachable
    }
}

/// System pasteboard reader used by the live app.
struct SystemPasteboardReader: PasteboardReading {
    @MainActor
    func readString() -> String? {
        #if canImport(UIKit)
        UIPasteboard.general.string
        #else
        nil
        #endif
    }
}

/// Produces `<device model> (<device name>)` on iOS (REQ-04).
struct SystemDeviceLabelProvider: DeviceLabelProviding {
    @MainActor
    func deviceLabel() -> String {
        #if canImport(UIKit)
        let device = UIDevice.current
        let model = device.model.trimmingCharacters(in: .whitespacesAndNewlines)
        let name = device.name.trimmingCharacters(in: .whitespacesAndNewlines)
        if name.isEmpty {
            return model.isEmpty ? "iOS Device" : model
        }
        if model.isEmpty {
            return name
        }
        return "\(model) (\(name))"
        #else
        return "iPhone (Subspace)"
        #endif
    }
}
