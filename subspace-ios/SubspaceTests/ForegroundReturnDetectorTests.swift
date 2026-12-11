import SwiftUI
import XCTest
@testable import Subspace

final class ForegroundReturnDetectorTests: XCTestCase {
    func testReportsOnlyAReturnFromTheBackground() {
        var detector = ForegroundReturnDetector()
        XCTAssertEqual([ScenePhase.inactive, .background, .inactive, .active].map { detector.record($0) },
                       [false, false, false, true])
        // Control Centre or a system alert only makes the scene inactive.
        XCTAssertEqual([ScenePhase.inactive, .active].map { detector.record($0) }, [false, false])
        XCTAssertEqual([ScenePhase.background, .active].map { detector.record($0) }, [false, true])
    }
}
