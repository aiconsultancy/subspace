import SwiftUI

struct RootView: View {
    var channelsService: (any ChannelsService)?
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var selection: AppSection? = AppSection.defaultSelection

    var body: some View {
        #if DEBUG
        if let channelsService {
            ChannelsView(service: channelsService)
            .dynamicTypeSize(
                ProcessInfo.processInfo.arguments.contains("-channels-accessibility-testing")
                    ? .accessibility3 : dynamicTypeSize
            )
        } else {
            navigation
        }
        #else
        navigation
        #endif
    }

    @ViewBuilder private var navigation: some View {
        if sizeClass == .regular {
            NavigationSplitView {
                List(AppSection.allCases, selection: $selection) { section in
                    Label(section.title, systemImage: section.symbol)
                        .tag(section as AppSection?)
                }
                .navigationTitle("Subspace")
            } detail: {
                PlaceholderView(section: selection ?? AppSection.defaultSelection)
            }
        } else {
            TabView(selection: $selection) {
                ForEach(AppSection.allCases) { section in
                    PlaceholderView(section: section)
                        .tabItem { Label(section.title, systemImage: section.symbol) }
                        .tag(section as AppSection?)
                }
            }
        }
    }
}

private struct PlaceholderView: View {
    let section: AppSection
    var body: some View {
        ContentUnavailableView(section.title, systemImage: "link", description: Text("Not paired yet"))
            .navigationTitle(section.title)
            .accessibilityIdentifier("subspace.pane.\(section.rawValue.lowercased())")
    }
}
