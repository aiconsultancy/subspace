import XCTest
@testable import Subspace

final class PairingLinkTests: XCTestCase {
    func testPairingSecretsAreOpaqueInSwiftRepresentations() throws {
        let invite = "spair1.0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ-_"
        let key = "hskey-abc+/="
        let parsed = try parsePairingLink(
            link: "subspace://pair#v=1&api=https%3A%2F%2Fexample.com&invite=\(invite)&exp=1800000600&control=https%3A%2F%2Fheadscale.example.com&key=hskey-abc%2B%2F%3D"
        )

        XCTAssertEqual(parsed.secrets().exposeInvite(), invite)
        XCTAssertEqual(parsed.secrets().exposeKey(), key)
        let descriptions = [
            String(describing: parsed),
            String(reflecting: parsed),
        ]
        var dumped = ""
        dump(parsed, to: &dumped)
        descriptions.forEach { description in
            XCTAssertFalse(description.contains(invite))
            XCTAssertFalse(description.contains(key))
        }
        XCTAssertFalse(dumped.contains(invite))
        XCTAssertFalse(dumped.contains(key))
    }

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
        XCTAssertEqual(parsed.api(), firstValid["api"] as? String)
        XCTAssertEqual(parsed.expiresAt(), firstValid["expiresAt"] as? UInt64)

        let invalid = try XCTUnwrap(vectors["invalid"] as? [[String: Any]])
        let firstInvalid = try XCTUnwrap(invalid.first)
        XCTAssertThrowsError(
            try parsePairingLink(link: try XCTUnwrap(firstInvalid["link"] as? String))
        )
    }
}
