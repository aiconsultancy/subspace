import CryptoKit
import XCTest
@testable import Subspace

private final class ServiceTestSigner: DeviceKeySigner, @unchecked Sendable {
    private let key = P256.Signing.PrivateKey()

    func publicKey() throws -> Data { key.publicKey.x963Representation }
    func sign(message: Data) throws -> Data { try key.signature(for: message).rawRepresentation }
}

private final class StubDeviceServices: IssuesClientProtocol, @unchecked Sendable {
    func listIssues(filters: CoreIssueFilters, cancellation: Cancellation) async throws -> [CoreIssueGroup] {
        guard filters.assignedToMe, filters.project == "SUB", filters.stateKind == "started" else {
            throw ServiceError.Unknown
        }
        return []
    }

    func issuePage(filters: CoreIssueFilters, groupKey: String, cursor: String?, cancellation: Cancellation) async throws -> CoreIssuePage {
        throw ServiceError.Offline
    }

    func issueDetail(reference: String, cancellation: Cancellation) async throws -> CoreIssueDetail {
        throw ServiceError.DeviceRevoked
    }

    func ircCredential(endpoint: String, cancellation: Cancellation) async throws -> ManagedIrcCredential {
        throw ServiceError.NotFound
    }

    func ircServers(memberId: String, cancellation: Cancellation) async throws -> [CoreIrcServer] {
        throw ServiceError.Offline
    }

    func forgetIrcLogin(endpoint: String) throws {
        throw ServiceError.Unknown
    }

    func retryIrcLogin(endpoint: String) throws {
        throw ServiceError.Unknown
    }
}

final class DeviceServiceBindingTests: XCTestCase {
    func testFiltersAndTypedErrorsThroughCancellationWrappers() async throws {
        let api = StubDeviceServices()
        let filters = CoreIssueFilters(
            tab: .all, project: "SUB", stateKind: "started", assignedToMe: true,
            search: "", includeArchived: false
        )
        let groups = try await loadIssueGroups(api: api, filters: filters)
        XCTAssertTrue(groups.isEmpty)
        do {
            _ = try await loadIssuePage(api: api, filters: filters, groupKey: "started", cursor: "next")
            XCTFail("Expected offline")
        } catch ServiceError.Offline {
            // The caller can keep its last valid data.
        } catch {
            XCTFail("Unexpected error type")
        }
        do {
            _ = try await loadIssueDetail(api: api, reference: "SUB-1")
            XCTFail("Expected revocation")
        } catch ServiceError.DeviceRevoked {
            // A revocation is distinct from a network error.
        } catch {
            XCTFail("Unexpected error type")
        }
        do {
            _ = try await loadIrcCredential(api: api, endpoint: "ircs://irc.example.test:6697")
            XCTFail("Expected an unavailable server")
        } catch ServiceError.NotFound {
            // An unrecognised server is not a device revocation.
        } catch {
            XCTFail("Unexpected error type")
        }
    }

    func testChannelsAccountKeepsTheServiceErrors() async throws {
        let account = DeviceChannelsAccount(issues: StubDeviceServices())
        do {
            _ = try await account.servers(memberID: "u1")
            XCTFail("Expected offline")
        } catch ServiceError.Offline {
            // Channels retries later and keeps the identity.
        }
        do {
            _ = try await account.login(endpoint: "ircs://irc.example.test:6697")
            XCTFail("Expected an unavailable server")
        } catch ServiceError.NotFound {}
    }

    func testSetupNamesEachInvalidPartOfTheIdentity() async throws {
        let signer = ServiceTestSigner()
        let certificate = try await deviceCertificate(signer: signer)
        func attempt(_ origin: String, _ caFingerprint: String?) -> IssuesSetupError? {
            do {
                _ = try IssuesClient(
                    origin: origin, caFingerprint: caFingerprint, signer: signer,
                    certificate: certificate, audience: "https://api.example.com"
                )
                return nil
            } catch {
                return error as? IssuesSetupError
            }
        }
        XCTAssertEqual(attempt("http://example.com", nil), .InsecureOrigin)
        XCTAssertEqual(attempt("https://example.com/api", nil), .InvalidOrigin)
        XCTAssertEqual(attempt("https://user@example.com", nil), .InvalidOrigin)
        XCTAssertEqual(attempt("https://example.com", "not-hex"), .InvalidFingerprint)
        XCTAssertNil(attempt("https://example.com", String(repeating: "A", count: 64)))
    }
}
