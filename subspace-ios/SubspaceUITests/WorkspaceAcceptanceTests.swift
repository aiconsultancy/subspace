import XCTest

/// Acceptance scenarios for Issues, Channels, and iPad keyboard shortcuts (A-06, A-07, A-08, A-12).
///
/// Skipped until the Issues (task 11), Channels (task 12) and iPad (task 13) PRs merge to `main`.
final class WorkspaceAcceptanceTests: XCTestCase {
    func testA06IssuesCommentCreateAndStateChange() throws {
        throw XCTSkip("Awaiting Issues UI (task 11) to merge.")
    }

    func testA07StaleIssueEditReloadsAndPreservesUnsentText() throws {
        throw XCTSkip("Awaiting Issues UI (task 11) to merge.")
    }

    func testA08FleetChannelSendMessage() throws {
        throw XCTSkip("Awaiting Channels UI (task 12) to merge.")
    }

    func testA12iPadKeyboardShortcutsJumpAndSend() throws {
        throw XCTSkip("Awaiting iPad layout and shortcuts (task 13), with Issues (task 11) and Channels (task 12).")
    }
}
