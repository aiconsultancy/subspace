import XCTest

/// Acceptance scenarios for network mode selection (A-05).
///
/// Skipped until the network mode PR (task 10) merges to `main`.
final class NetworkAcceptanceTests: AcceptanceTestCase {
    func testA05AutomaticMode401ReportsSignInFailureWithoutStartingEmbeddedNode() throws {
        launchFixtureApp()
        throw XCTSkip("Awaiting network mode (task 10) to merge; wire its fakes into FixtureEnvironment.")
    }
}
