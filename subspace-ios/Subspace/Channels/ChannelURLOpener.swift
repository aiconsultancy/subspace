import UIKit

@MainActor
protocol ChannelURLOpener {
    func open(_ url: URL)
}

struct SystemChannelURLOpener: ChannelURLOpener {
    func open(_ url: URL) {
        UIApplication.shared.open(url)
    }
}
