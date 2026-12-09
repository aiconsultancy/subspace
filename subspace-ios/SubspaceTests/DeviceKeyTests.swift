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
    func testSoftwareKeySignsCertificateThroughRust() async throws {
        let certificate = try await deviceCertificate(signer: SoftwareSigner())
        XCTAssertTrue(certificate.hasPrefix("-----BEGIN CERTIFICATE-----"))
        XCTAssertTrue(certificate.contains("-----END CERTIFICATE-----"))
    }

    func testCancellationDoesNotWaitForSigning() async throws {
        let started = expectation(description: "signing started")
        let finished = expectation(description: "cancelled call returned")
        let signer = BlockingSigner(started: started)
        defer { signer.release.signal() }
        let task = Task {
            do {
                _ = try await deviceCertificate(signer: signer)
                XCTFail("A cancelled operation must not return a certificate")
            } catch {
                XCTAssertTrue(error is CancellationError)
            }
            finished.fulfill()
        }
        await fulfillment(of: [started], timeout: 5)
        task.cancel()
        await fulfillment(of: [finished], timeout: 2)
    }
}

private final class BlockingSigner: DeviceKeySigner, @unchecked Sendable {
    private let key = P256.Signing.PrivateKey()
    private let started: XCTestExpectation
    let release = DispatchSemaphore(value: 0)

    init(started: XCTestExpectation) {
        self.started = started
    }

    func publicKey() throws -> Data {
        key.publicKey.x963Representation
    }

    func sign(message: Data) throws -> Data {
        started.fulfill()
        release.wait()
        return try key.signature(for: message).rawRepresentation
    }
}
