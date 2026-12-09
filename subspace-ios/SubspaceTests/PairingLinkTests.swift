import XCTest
@testable import Subspace

final class PairingLinkTests: XCTestCase {
    func testSharedPairingLinkVectors() throws {
        let fixture = try XCTUnwrap(
            Bundle(for: PairingLinkTests.self).url(forResource: "pairing_link_vectors", withExtension: "json")
        )
        let data = try Data(contentsOf: fixture)
        let vectors = try XCTUnwrap(
            JSONSerialization.jsonObject(with: data) as? [String: Any]
        )
        let valid = try XCTUnwrap(vectors["valid"] as? [[String: Any]])
        let firstValid = try XCTUnwrap(valid.first)
        let validLink = try XCTUnwrap(firstValid["link"] as? String)
        let parsed = try parsePairingLink(link: validLink)
        XCTAssertEqual(parsed.api, firstValid["api"] as? String)
        XCTAssertEqual(parsed.expiresAt, firstValid["expiresAt"] as? UInt64)

        let invalid = try XCTUnwrap(vectors["invalid"] as? [[String: Any]])
        let firstInvalid = try XCTUnwrap(invalid.first)
        XCTAssertThrowsError(
            try parsePairingLink(link: try XCTUnwrap(firstInvalid["link"] as? String))
        )
    }
}
