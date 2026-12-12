import Foundation

/// macOS stand-in for the app's iOS-only renderer; the spike never renders Markdown.
enum IssueMarkdownRenderer {
    static func renderAttributedString(_ source: String) -> AttributedString {
        AttributedString(source)
    }
}
