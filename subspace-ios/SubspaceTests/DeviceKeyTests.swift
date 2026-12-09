import CryptoKit
import Security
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

    #if DEBUG && targetEnvironment(simulator)
    func testSecurityKeySignsCertificateThroughRust() async throws {
        let signer = try DeviceKey.ephemeralForTest()
        let pem = try await deviceCertificate(signer: signer)
        let base64 = pem.split(separator: "\n").filter { !$0.hasPrefix("-----") }.joined()
        let der = try XCTUnwrap(Data(base64Encoded: base64))
        let certificate = try XCTUnwrap(SecCertificateCreateWithData(nil, der as CFData))
        let key = try XCTUnwrap(SecCertificateCopyKey(certificate))
        let outer = try derField(der, at: 0)
        let body = try derField(der, at: outer.content)
        let algorithm = try derField(der, at: body.end)
        let signature = try derField(der, at: algorithm.end)
        XCTAssertEqual(der[signature.content], 0)
        XCTAssertEqual(try signer.publicKey(), SecKeyCopyExternalRepresentation(key, nil) as Data?)
        XCTAssertTrue(SecKeyVerifySignature(
            key, .ecdsaSignatureMessageX962SHA256,
            der.subdata(in: outer.content..<body.end) as CFData,
            der.subdata(in: (signature.content + 1)..<signature.end) as CFData,
            nil
        ))
    }
    #endif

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

    func testCancellationWhilePoolIsFullReturnsCancellationError() async {
        let started = expectation(description: "all signing slots busy")
        started.expectedFulfillmentCount = 4
        let signers = (0..<4).map { _ in BlockingSigner(started: started) }
        defer { signers.forEach { $0.release.signal() } }
        let workers = signers.map { signer in
            Task { try? await deviceCertificate(signer: signer) }
        }
        await fulfillment(of: [started], timeout: 5)
        let waiting = expectation(description: "waiter launched")
        let finished = expectation(description: "cancelled waiter returned")
        let waiter = Task {
            waiting.fulfill()
            do {
                _ = try await deviceCertificate(signer: SoftwareSigner())
                XCTFail("A cancelled operation must not return a certificate")
            } catch {
                XCTAssertTrue(error is CancellationError)
            }
            finished.fulfill()
        }
        await fulfillment(of: [waiting], timeout: 2)
        await Task.yield()
        waiter.cancel()
        await fulfillment(of: [finished], timeout: 2)
        signers.forEach { $0.release.signal() }
        for worker in workers {
            _ = await worker.value
        }
    }

    func testUnexpectedCallbackErrorIsRedacted() async {
        do {
            _ = try await deviceCertificate(signer: UnexpectedErrorSigner())
            XCTFail("Expected a redacted error")
        } catch {
            XCTAssertTrue(error is DeviceKeyError)
            XCTAssertFalse(String(reflecting: error).contains("private-callback-detail"))
        }
    }
}

private final class UnexpectedErrorSigner: DeviceKeySigner, @unchecked Sendable {
    struct Failure: Error, CustomStringConvertible {
        let description = "private-callback-detail"
    }

    func publicKey() throws -> Data { throw Failure() }
    func sign(message: Data) throws -> Data { throw Failure() }
}

private func derField(_ data: Data, at start: Int) throws -> (content: Int, end: Int) {
    let first = data[start + 1]
    var content = start + 2
    var length = Int(first)
    if first & 0x80 != 0 {
        let count = Int(first & 0x7f)
        length = 0
        for byte in data[content..<(content + count)] {
            length = (length << 8) | Int(byte)
        }
        content += count
    }
    guard content + length <= data.count else { throw DeviceKeyError.Unavailable }
    return (content, content + length)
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
