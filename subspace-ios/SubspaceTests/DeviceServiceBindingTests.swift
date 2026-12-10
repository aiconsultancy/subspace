import XCTest
@testable import Subspace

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
}
