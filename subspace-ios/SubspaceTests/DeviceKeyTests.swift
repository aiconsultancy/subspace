import CryptoKit
import XCTest
@testable import Subspace

private final class SoftwareSigner: DeviceKeySigner, @unchecked Sendable {
    private let key = P256.Signing.PrivateKey()

    func publicKey() throws -> Data {
        key.publicKey.x963Representation
    }

    func sign(message: Data) throws -> Data {
        try key.signature(for: message).rawRepresentation
    }
}

final class DeviceKeyTests: XCTestCase {
    func testSoftwareKeySignsCertificateThroughRust() throws {
        let certificate = try createDeviceCertificate(signer: SoftwareSigner())
        XCTAssertTrue(certificate.hasPrefix("-----BEGIN CERTIFICATE-----"))
        XCTAssertTrue(certificate.contains("-----END CERTIFICATE-----"))
    }
}
