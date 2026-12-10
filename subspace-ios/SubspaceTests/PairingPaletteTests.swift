import UIKit
import XCTest
@testable import Subspace

final class PairingPaletteTests: XCTestCase {
    func testCardsStandOutFromTheBackgroundInBothAppearances() {
        for style in [UIUserInterfaceStyle.light, .dark] {
            let ratio = contrast(of: PairingPalette.cardBackgroundColor, style: style)
            XCTAssertGreaterThanOrEqual(ratio, style == .dark ? 1.4 : 1.05, "card in \(style.rawValue)")
        }
    }

    func testNoticesKeepTheirTintVisibleInBothAppearances() {
        for kind in [PairingNotice.Kind.error, .info] {
            for style in [UIUserInterfaceStyle.light, .dark] {
                let ratio = contrast(of: PairingPalette.noticeBackgroundColor(kind), style: style)
                XCTAssertGreaterThanOrEqual(ratio, style == .dark ? 1.4 : 1.05, "\(kind) notice in \(style.rawValue)")
            }
        }
    }

    // MARK: - Helpers

    /// WCAG contrast of `color`, composited over the system background, against that background.
    private func contrast(of color: UIColor, style: UIUserInterfaceStyle) -> Double {
        let traits = UITraitCollection(userInterfaceStyle: style)
        let background = rgba(UIColor.systemBackground.resolvedColor(with: traits))
        let surface = rgba(color.resolvedColor(with: traits))
        let composited = (0..<3).map { surface[$0] * surface[3] + background[$0] * (1 - surface[3]) }
        let lighter = max(luminance(composited), luminance(Array(background.prefix(3))))
        let darker = min(luminance(composited), luminance(Array(background.prefix(3))))
        return (lighter + 0.05) / (darker + 0.05)
    }

    private func rgba(_ color: UIColor) -> [Double] {
        var red: CGFloat = 0, green: CGFloat = 0, blue: CGFloat = 0, alpha: CGFloat = 0
        color.getRed(&red, green: &green, blue: &blue, alpha: &alpha)
        return [red, green, blue, alpha].map(Double.init)
    }

    private func luminance(_ rgb: [Double]) -> Double {
        let linear = rgb.map { $0 <= 0.039_28 ? $0 / 12.92 : pow(($0 + 0.055) / 1.055, 2.4) }
        return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2]
    }
}
