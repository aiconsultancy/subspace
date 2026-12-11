import SwiftUI

/// Detects a return from the background. iOS passes through `.inactive` on the way back, and a
/// scene that was only inactive (Control Centre, a system alert) has not left the foreground.
struct ForegroundReturnDetector {
    private var wentToBackground = false

    mutating func record(_ phase: ScenePhase) -> Bool {
        switch phase {
        case .background:
            wentToBackground = true
            return false
        case .active:
            defer { wentToBackground = false }
            return wentToBackground
        default:
            return false
        }
    }
}
