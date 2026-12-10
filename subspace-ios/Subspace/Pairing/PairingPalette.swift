import SwiftUI
import UIKit

/// Surface colours for the pairing screens, chosen so each surface stays distinct from the
/// screen background in both light and dark appearance.
enum PairingPalette {
    /// Background of the pairing cards (approval, progress, recovery, storage and cleanup).
    static let cardBackgroundColor = UIColor { traits in
        // On black, the dark secondary background is too close to the screen to read as a card.
        traits.userInterfaceStyle == .dark ? .tertiarySystemBackground : .secondarySystemBackground
    }

    static var cardBackground: Color { Color(uiColor: cardBackgroundColor) }

    /// Tinted background of an error or information notice.
    static func noticeBackgroundColor(_ kind: PairingNotice.Kind) -> UIColor {
        let tint = kind == .error ? UIColor.systemRed : .systemBlue
        // A light wash reads on white; on black the same wash is nearly black, so dark is stronger.
        return UIColor { traits in
            tint.resolvedColor(with: traits)
                .withAlphaComponent(traits.userInterfaceStyle == .dark ? 0.35 : 0.1)
        }
    }

    static func noticeBackground(_ kind: PairingNotice.Kind) -> Color {
        Color(uiColor: noticeBackgroundColor(kind))
    }
}
