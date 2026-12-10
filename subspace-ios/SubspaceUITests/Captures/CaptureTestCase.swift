import UniformTypeIdentifiers
import XCTest

class CaptureTestCase: XCTestCase {
    override func setUpWithError() throws {
        try super.setUpWithError()
        let isCapture = ProcessInfo.processInfo.environment["SUBSPACE_CAPTURE"] == "1"
        try XCTSkipUnless(isCapture, "Capture tests run only via `make capture`")
        continueAfterFailure = false
    }

    func shot(_ name: String, app: XCUIApplication) {
        XCTAssertTrue(app.descendants(matching: .any)["subspace.fixture-mode"].waitForExistence(timeout: 5))
        let device = ProcessInfo.processInfo.environment["SUBSPACE_CAPTURE_DEVICE"]
        XCTAssertTrue(device == "ipad" || device == "iphone", "Capture device must be specified")
        let isPad = device == "ipad"
        XCUIDevice.shared.orientation = isPad ? .landscapeLeft : .portrait
        if isPad {
            XCTAssertEqual(XCUIDevice.shared.orientation, .landscapeLeft)
            XCTAssertTrue(app.windows.firstMatch.waitForExistence(timeout: 5))
            let landscape = expectation(for: NSPredicate { _, _ in
                let frame = app.windows.firstMatch.frame
                return frame.width > frame.height
            }, evaluatedWith: app)
            wait(for: [landscape], timeout: 10)
        }
        let attachment = XCTAttachment(data: XCUIScreen.main.screenshot().pngRepresentation,
                                       uniformTypeIdentifier: UTType.png.identifier)
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    override func tearDown() {
        XCUIDevice.shared.orientation = .portrait
        super.tearDown()
    }
}
