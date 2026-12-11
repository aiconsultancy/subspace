import Foundation
#if canImport(UIKit)
import UIKit
#endif

/// Service boundary for pairing link parsing, key management and the core's single-attempt
/// pairing calls (REQ-04, REQ-09). The model owns retries, the budget and the lifecycle.
protocol PairingService: Sendable {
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

    /// A signed `GET /api/v1/me` for the confirmed identity. Only its `deviceRevoked` wipes (REQ-09).
    func checkIdentity(_ identity: ConfirmedPairingIdentity) async -> PairingCallOutcome<PairedMember>

    func unpairDevice(
        api: String,
        trustMode: PairingTrustMode,
        deviceKey: DeviceKeyMaterial,
        tokenProfile: DeviceTokenProfile
    ) async -> UnpairOutcome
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
