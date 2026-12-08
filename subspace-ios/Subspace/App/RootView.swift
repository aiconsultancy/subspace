import SwiftUI

private enum Destination: String, CaseIterable, Identifiable {
    case channels = "Channels"
    case issues = "Issues"
    case settings = "Settings"
    var id: String { rawValue }
    var symbol: String {
        switch self {
        case .channels: "bubble.left.and.bubble.right"
        case .issues: "checklist"
        case .settings: "gearshape"
        }
    }
}

struct RootView: View {
    @Environment(\.horizontalSizeClass) private var sizeClass
    @State private var selection: Destination? = .channels

    var body: some View {
        if sizeClass == .regular {
            NavigationSplitView {
                List(Destination.allCases, selection: $selection) { destination in
                    Label(destination.rawValue, systemImage: destination.symbol)
                        .tag(destination as Destination?)
                }
                .navigationTitle("Subspace")
            } detail: {
                destinationView(selection ?? .channels)
            }
        } else {
            TabView {
                ForEach(Destination.allCases) { destination in
                    destinationView(destination)
                        .tabItem { Label(destination.rawValue, systemImage: destination.symbol) }
                }
            }
        }
    }

    @ViewBuilder
    private func destinationView(_ destination: Destination) -> some View {
        switch destination {
        case .channels: PlaceholderView(title: "Channels")
        case .issues: PlaceholderView(title: "Issues")
        case .settings: PlaceholderView(title: "Settings")
        }
    }
}

private struct PlaceholderView: View {
    let title: String
    var body: some View {
        ContentUnavailableView(title, systemImage: "link", description: Text("Not paired yet"))
            .navigationTitle(title)
    }
}
