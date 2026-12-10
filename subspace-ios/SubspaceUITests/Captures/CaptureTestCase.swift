import UIKit
import UniformTypeIdentifiers
import XCTest

@MainActor
class CaptureTestCase: XCTestCase {
    override func setUpWithError() throws {
        try super.setUpWithError()
        let isCapture = ProcessInfo.processInfo.environment["SUBSPACE_CAPTURE"] == "1"
        try XCTSkipUnless(isCapture, "Capture tests run only via `make capture`")
        continueAfterFailure = false
    }

    func shot(_ name: String, app: XCUIApplication) {
        XCTAssertTrue(app.descendants(matching: .any)["subspace.fixture-mode"].waitForExistence(timeout: 5))
        let environment = ProcessInfo.processInfo.environment
        let device = environment["SUBSPACE_CAPTURE_DEVICE"]
        XCTAssertTrue(device == "ipad" || device == "iphone", "Capture device must be specified")
        guard let requested = Self.orientation(named: environment["SUBSPACE_CAPTURE_ORIENTATION"]) else {
            XCTFail("Capture orientation must be portrait, landscapeLeft or landscapeRight")
            return
        }
        XCUIDevice.shared.orientation = requested
        XCTAssertEqual(XCUIDevice.shared.orientation, requested)
        if requested != .portrait {
            XCTAssertTrue(app.windows.firstMatch.waitForExistence(timeout: 5))
            let landscape = expectation(for: NSPredicate { _, _ in
                let frame = app.windows.firstMatch.frame
                return frame.width > frame.height
            }, evaluatedWith: app)
            wait(for: [landscape], timeout: 10)
        }
        let report = XCTAttachment(string: Self.name(of: XCUIDevice.shared.orientation))
        report.name = "capture-orientation"
        report.lifetime = .keepAlways
        add(report)
        let attachment = XCTAttachment(data: XCUIScreen.main.screenshot().pngRepresentation,
                                       uniformTypeIdentifier: UTType.png.identifier)
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    private static func orientation(named name: String?) -> UIDeviceOrientation? {
        switch name {
        case "portrait": .portrait
        case "landscapeLeft": .landscapeLeft
        case "landscapeRight": .landscapeRight
        default: nil
        }
    }

    private static func name(of orientation: UIDeviceOrientation) -> String {
        switch orientation {
        case .portrait: "portrait"
        case .landscapeLeft: "landscapeLeft"
        case .landscapeRight: "landscapeRight"
        default: "unknown"
        }
    }

    override func tearDownWithError() throws {
        // XCTest runs tearDown on the main thread; this states that isolation for the UI calls.
        MainActor.assumeIsolated {
            XCUIDevice.shared.orientation = .portrait
        }
        try super.tearDownWithError()
    }
}
