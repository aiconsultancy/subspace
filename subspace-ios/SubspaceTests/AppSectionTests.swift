import XCTest
@testable import Subspace

final class PlaceholderTests: XCTestCase {
    func testSectionsHaveExpectedTitlesAndDefaultSelection() {
        XCTAssertEqual(AppSection.allCases, [.channels, .issues, .settings])
        XCTAssertEqual(AppSection.allCases.map(\.title), ["Channels", "Issues", "Settings"])
        XCTAssertEqual(AppSection.defaultSelection, .channels)
    }
}
