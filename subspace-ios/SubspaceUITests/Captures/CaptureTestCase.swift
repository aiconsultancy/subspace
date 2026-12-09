import UIKit
import UniformTypeIdentifiers
import XCTest

class CaptureTestCase: XCTestCase {
    override func setUpWithError() throws {
        try super.setUpWithError()
        let isCapture = ProcessInfo.processInfo.environment["SUBSPACE_CAPTURE"] == "1"
        try XCTSkipUnless(isCapture, "Capture tests run only via `make capture`")
        continueAfterFailure = false
        if UIDevice.current.userInterfaceIdiom == .pad {
            XCUIDevice.shared.orientation = .landscapeLeft
        } else {
            XCUIDevice.shared.orientation = .portrait
        }
    }

    func shot(_ name: String) {
        let image = XCUIScreen.main.screenshot().image
        let format = UIGraphicsImageRendererFormat()
        format.scale = image.scale
        let normalized: UIImage
        if UIDevice.current.userInterfaceIdiom == .pad && image.size.width < image.size.height {
            let targetSize = CGSize(width: image.size.height, height: image.size.width)
            normalized = UIGraphicsImageRenderer(size: targetSize, format: format).image { context in
                context.cgContext.translateBy(x: 0, y: targetSize.height)
                context.cgContext.rotate(by: -.pi / 2)
                image.draw(in: CGRect(origin: .zero, size: image.size))
            }
        } else {
            normalized = image
        }
        if let data = normalized.pngData() {
            let attachment = XCTAttachment(data: data, uniformTypeIdentifier: UTType.png.identifier)
            attachment.name = name
            attachment.lifetime = .keepAlways
            add(attachment)
        } else {
            let attachment = XCTAttachment(image: normalized)
            attachment.name = name
            attachment.lifetime = .keepAlways
            add(attachment)
        }
    }
}
