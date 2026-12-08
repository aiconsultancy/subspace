import Foundation

enum AppSection: String, CaseIterable, Identifiable {
    case channels = "Channels"
    case issues = "Issues"
    case settings = "Settings"

    static let defaultSelection = AppSection.channels

    var id: String { rawValue }
    var title: String { rawValue }
    var symbol: String {
        switch self {
        case .channels: "bubble.left.and.bubble.right"
        case .issues: "checklist"
        case .settings: "gearshape"
        }
    }
}
