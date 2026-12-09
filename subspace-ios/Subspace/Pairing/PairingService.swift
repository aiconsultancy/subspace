import Foundation
#if canImport(UIKit)
import UIKit
#endif

/// Service boundary for pairing link parsing, key management, and API calls (REQ-04, REQ-09).
protocol PairingService: Sendable {
    func parseLink(_ rawLink: String) throws(PairingLinkParseError) -> ParsedPairingLink

    func fetchTokenProfile(
        api: String,
        trustMode: PairingTrustMode
    ) async -> PairingCallOutcome<DeviceTokenProfile>

    func createOrLoadDeviceKey(existingReference: String?) async throws -> DeviceKeyMaterial

    func deleteDeviceKey(reference: String) async

    func redeemInvite(
        api: String,
        trustMode: PairingTrustMode,
        secrets: OpaquePairingSecrets,
        deviceKey: DeviceKeyMaterial,
        deviceLabel: String
    ) async -> PairingCallOutcome<RedemptionResult>

    func confirmIdentity(
        api: String,
        trustMode: PairingTrustMode,
        deviceKey: DeviceKeyMaterial,
        tokenProfile: DeviceTokenProfile,
        serverDate: Date?
    ) async -> PairingCallOutcome<PairedMember>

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
        let parsed: PairingLink
        do {
            parsed = try parsePairingLink(link: trimmed)
        } catch let error as PairingLinkError {
            throw mapError(error)
        } catch {
            throw .invalidFormat
        }

        let coreSecrets = parsed.secrets()
        let hasKey = coreSecrets.exposeKey() != nil
        let opaqueSecrets = OpaquePairingSecrets(
            inviteProvider: { coreSecrets.exposeInvite() },
            keyProvider: { coreSecrets.exposeKey() }
        )

        return ParsedPairingLink(
            api: parsed.api(),
            expiresAtUnixSeconds: parsed.expiresAt(),
            control: parsed.control(),
            caFingerprint: parsed.caFingerprint(),
            hasHeadscaleKey: hasKey,
            secrets: opaqueSecrets
        )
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

/// Placeholder production service until the Rust API client and Secure Enclave wiring lands.
///
/// Uses the real Rust `parsePairingLink` for link validation; network calls return `.unknown`
/// so no fake success is ever presented as live pairing.
struct UnwiredPairingService: PairingService {
    func parseLink(_ rawLink: String) throws(PairingLinkParseError) -> ParsedPairingLink {
        try CorePairingLinkParser.parse(rawLink)
    }

    func fetchTokenProfile(
        api: String,
        trustMode: PairingTrustMode
    ) async -> PairingCallOutcome<DeviceTokenProfile> {
        .unknown(apiDate: nil)
    }

    func createOrLoadDeviceKey(existingReference: String?) async throws -> DeviceKeyMaterial {
        let reference = existingReference ?? UUID().uuidString
        return DeviceKeyMaterial(
            keyReference: reference,
            certificateDER: Data(),
            fingerprint: String(repeating: "0", count: 64),
            storedInSecureEnclave: false
        )
    }

    func deleteDeviceKey(reference: String) async {}

    func redeemInvite(
        api: String,
        trustMode: PairingTrustMode,
        secrets: OpaquePairingSecrets,
        deviceKey: DeviceKeyMaterial,
        deviceLabel: String
    ) async -> PairingCallOutcome<RedemptionResult> {
        .unknown(apiDate: nil)
    }

    func confirmIdentity(
        api: String,
        trustMode: PairingTrustMode,
        deviceKey: DeviceKeyMaterial,
        tokenProfile: DeviceTokenProfile,
        serverDate: Date?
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
