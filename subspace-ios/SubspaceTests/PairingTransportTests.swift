import CryptoKit
import XCTest
@testable import Subspace

private final class PairingTestSigner: DeviceKeySigner, @unchecked Sendable {
    private let key = P256.Signing.PrivateKey()

    func publicKey() throws -> Data { key.publicKey.x963Representation }
    func sign(message: Data) throws -> Data { try key.signature(for: message).rawRepresentation }
}

/// Stubbed transport verifies the software key's proof without retaining an invite.
private final class StubPairing: PairingApiProtocol, @unchecked Sendable {
    private let lock = NSLock()
    private var submittedCertificate: String?
    private var token: String?

    func profile(cancellation: Cancellation) async throws -> PairingReply {
        PairingReply(date: "Sat, 10 Oct 2026 10:00:00 GMT", outcome: .profile(audience: "https://api.example.test"))
    }

    func redeem(secrets: PairingSecrets, certificate: String, label: String, cancellation: Cancellation) async throws -> PairingReply {
        guard secrets.exposeInvite().hasPrefix("spair1."), label == "Test phone" else {
            return PairingReply(date: nil, outcome: .refused(status: 400))
        }
        lock.withLock { submittedCertificate = certificate }
        return PairingReply(date: "Sat, 10 Oct 2026 10:00:00 GMT", outcome: .redeemed)
    }

    func confirm(signer: DeviceKeySigner, certificate: String, audience: String, cancellation: Cancellation) async throws -> PairingReply {
        guard lock.withLock({ submittedCertificate == certificate }), audience == "https://api.example.test" else {
            return PairingReply(date: nil, outcome: .refused(status: 401))
        }
        let message = Data("fixture-header.fixture-claims".utf8)
        let raw = try signer.sign(message: message)
        let key = try P256.Signing.PublicKey(x963Representation: signer.publicKey())
        let signature = try P256.Signing.ECDSASignature(rawRepresentation: raw)
        guard key.isValidSignature(signature, for: message) else {
            return PairingReply(date: nil, outcome: .refused(status: 401))
        }
        let encoded = raw.base64EncodedString().replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
        lock.withLock { token = "fixture-header.fixture-claims.\(encoded)" }
        return PairingReply(date: nil, outcome: .confirmed(userId: "person-1", displayName: "Ada"))
    }

    func capturedToken() -> String? { lock.withLock { token } }
}

final class PairingTransportTests: XCTestCase {
    func testSoftwareKeyRedeemsAndConfirmsAgainstStubWithoutExposingSecrets() async throws {
        let invite = "spair1." + String(repeating: "A", count: 64)
        let link = try parsePairingLink(
            link: "subspace://pair#v=1&api=https%3A%2F%2Fapi.example.test&invite=\(invite)&exp=1800000600"
        )
        let api = StubPairing()
        let signer = PairingTestSigner()
        let certificate = try await deviceCertificate(signer: signer)
        let profile = try await pairingProfile(api: api)
        XCTAssertEqual(profile.outcome, .profile(audience: "https://api.example.test"))
        let redeemed = try await pairingRedeem(api: api, secrets: link.secrets(), certificate: certificate, label: "Test phone")
        XCTAssertEqual(redeemed.outcome, .redeemed)
        XCTAssertNotNil(redeemed.date)
        let confirmed = try await pairingConfirm(api: api, signer: signer, certificate: certificate, audience: "https://api.example.test")
        XCTAssertEqual(confirmed.outcome, .confirmed(userId: "person-1", displayName: "Ada"))
        let token = try XCTUnwrap(api.capturedToken())
        let replies: [PairingReply] = [
            profile, redeemed, confirmed,
            PairingReply(date: nil, outcome: .refused(status: 401)),
            PairingReply(date: nil, outcome: .inviteUnusable),
            PairingReply(date: nil, outcome: .deviceRevoked),
            PairingReply(date: nil, outcome: .unknown(reason: .network)),
        ]
        for value in [String(reflecting: link)] + replies.flatMap({ [String(describing: $0), String(reflecting: $0), String(reflecting: $0.outcome)] }) {
            for secret in [invite, token, certificate] {
                XCTAssertFalse(value.contains(secret))
            }
        }
    }
}
