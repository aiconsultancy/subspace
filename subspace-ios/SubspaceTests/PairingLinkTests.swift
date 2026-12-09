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
        let now = try XCTUnwrap(vectors["now"] as? UInt64)
        for vector in valid {
            let name = try XCTUnwrap(vector["name"] as? String)
            let link = try XCTUnwrap(vector["link"] as? String)
            let parsed = try parsePairingLink(link: link)
            XCTAssertEqual(parsed.api(), try XCTUnwrap(vector["api"] as? String), name)
            XCTAssertEqual(parsed.control(), vector["control"] as? String, name)
            XCTAssertEqual(parsed.caFingerprint(), vector["ca"] as? String, name)
            XCTAssertEqual(parsed.expiresAt(), try XCTUnwrap(vector["expiresAt"] as? UInt64), name)
            let expectedInvite = try XCTUnwrap(fragmentField("invite", from: link), name)
            let secrets = parsed.secrets()
            XCTAssertEqual(secrets.exposeInvite(), expectedInvite, name)
            XCTAssertEqual(secrets.exposeKey(), vector["key"] as? String, name)
            XCTAssertEqual(parsed.isExpired(now: now), try XCTUnwrap(vector["expired"] as? Bool), name)
            XCTAssertEqual(parsed.isPlausible(now: now), try XCTUnwrap(vector["plausible"] as? Bool), name)
        }

        let invalid = try XCTUnwrap(vectors["invalid"] as? [[String: Any]])
        for vector in invalid {
            let name = try XCTUnwrap(vector["name"] as? String)
            let expected = try XCTUnwrap(vector["error"] as? String)
            let link = try XCTUnwrap(vector["link"] as? String)
            XCTAssertThrowsError(try parsePairingLink(link: link), name) { error in
                guard let error = error as? PairingLinkError else {
                    return XCTFail("Unexpected error type: \(name)")
                }
                let (variant, field) = errorDetails(error)
                XCTAssertEqual(variant, expected, name)
                XCTAssertEqual(field, vector["field"] as? String, name)
            }
        }
    }
}

private func fragmentField(_ name: String, from link: String) -> String? {
    guard let fragment = link.split(separator: "#", maxSplits: 1).dropFirst().first else {
        return nil
    }
    var components = URLComponents()
    components.percentEncodedQuery = String(fragment)
    return components.queryItems?.first(where: { $0.name == name })?.value
}

private func errorDetails(_ error: PairingLinkError) -> (String, String?) {
    switch error {
    case .NotPairingLink: return ("NotPairingLink", nil)
    case .TooLarge: return ("TooLarge", nil)
    case .MalformedField: return ("MalformedField", nil)
    case .EmptyField: return ("EmptyField", nil)
    case .InvalidEncoding: return ("InvalidEncoding", nil)
    case .UnknownVersion: return ("UnknownVersion", nil)
    case .MissingField(let field): return ("MissingField", field)
    case .DuplicateField(let field): return ("DuplicateField", field)
    case .UnknownField: return ("UnknownField", nil)
    case .InvalidApi: return ("InvalidApi", nil)
    case .InsecureApi: return ("InsecureApi", nil)
    case .InvalidInvite: return ("InvalidInvite", nil)
    case .InvalidExpiry: return ("InvalidExpiry", nil)
    case .InvalidControl: return ("InvalidControl", nil)
    case .InsecureControl: return ("InsecureControl", nil)
    case .KeyWithoutControl: return ("KeyWithoutControl", nil)
    case .InvalidKey: return ("InvalidKey", nil)
    case .InvalidFingerprint: return ("InvalidFingerprint", nil)
    }
}
