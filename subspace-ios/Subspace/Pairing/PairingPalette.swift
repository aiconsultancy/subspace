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
}
