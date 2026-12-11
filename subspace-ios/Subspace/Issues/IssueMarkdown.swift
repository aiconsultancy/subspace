import Foundation
import SwiftUI

@MainActor
public protocol IssueURLOpening: Sendable {
    func open(_ url: URL)
}

private struct IssueURLOpenerKey: EnvironmentKey {
    static let defaultValue: (any IssueURLOpening)? = nil
}

extension EnvironmentValues {
    var issueURLOpener: (any IssueURLOpening)? {
        get { self[IssueURLOpenerKey.self] }
        set { self[IssueURLOpenerKey.self] = newValue }
    }
}

@MainActor
enum IssueLinkPolicy {
    static func open(_ url: URL, using opener: (any IssueURLOpening)?) -> Bool {
        guard let scheme = url.scheme?.lowercased(),
            (scheme == "http" || scheme == "https"),
            url.host != nil,
            let opener
        else { return false }
        opener.open(url)
        return true
    }
}

public enum IssueMarkdownBlock: Equatable, Sendable {
    case heading(level: Int, text: AttributedString)
    case paragraph(AttributedString)
    case codeBlock(language: String?, code: String)
    case listItem(bullet: String, text: AttributedString)
    case blockquote(AttributedString)

    public var plainText: String {
        switch self {
        case .heading(_, let text), .paragraph(let text), .blockquote(let text):
            String(text.characters)
        case .codeBlock(_, let code):
            code
        case .listItem(let bullet, let text):
            "\(bullet) \(String(text.characters))"
        }
    }
}

/// Markdown preparation and parsing aligned with `subspace_issues_core::markdown`.
public enum IssueMarkdownRenderer {
    // Ported until the core exposes it (B4)
    /// Escapes raw HTML tag openers outside fenced code blocks and inline code spans so HTML
    /// displays literally, matching `subspace_issues_core::markdown::parse_options`.
    public static func prepareMarkdown(_ source: String) -> String {
        let lines = source.components(separatedBy: .newlines)
        var output: [String] = []
        var inCodeFence = false

        for line in lines {
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if trimmed.hasPrefix("```") {
                inCodeFence.toggle()
                output.append(line)
                continue
            }
            if inCodeFence {
                output.append(line)
            } else {
                output.append(escapeInlineHTMLOutsideCodeSpans(line))
            }
        }
        return output.joined(separator: "\n")
    }

    public static func renderAttributedString(_ source: String) -> AttributedString {
        let blocks = parseBlocks(source)
        var combined = AttributedString()
        for (index, block) in blocks.enumerated() {
            if index > 0 {
                combined.append(AttributedString("\n"))
            }
            switch block {
            case .heading(_, let text), .paragraph(let text), .blockquote(let text):
                combined.append(text)
            case .listItem(let bullet, let text):
                combined.append(AttributedString("\(bullet) "))
                combined.append(text)
            case .codeBlock(_, let code):
                combined.append(AttributedString(code))
            }
        }
        return combined
    }

    public static func parseBlocks(_ source: String) -> [IssueMarkdownBlock] {
        let prepared = prepareMarkdown(source)
        let lines = prepared.components(separatedBy: .newlines)
        var blocks: [IssueMarkdownBlock] = []
        var currentParagraph: [String] = []
        var inCodeFence = false
        var codeFenceLanguage: String?
        var codeFenceLines: [String] = []

        func flushParagraph() {
            guard !currentParagraph.isEmpty else { return }
            let joined = currentParagraph.joined(separator: " ")
            currentParagraph.removeAll()
            blocks.append(.paragraph(inlineAttributedString(joined)))
        }

        for line in lines {
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if trimmed.hasPrefix("```") {
                if inCodeFence {
                    blocks.append(
                        .codeBlock(
                            language: codeFenceLanguage,
                            code: codeFenceLines.joined(separator: "\n")
                        )
                    )
                    codeFenceLines.removeAll()
                    codeFenceLanguage = nil
                    inCodeFence = false
                } else {
                    flushParagraph()
                    let lang = String(trimmed.dropFirst(3)).trimmingCharacters(in: .whitespaces)
                    codeFenceLanguage = lang.isEmpty ? nil : lang
                    inCodeFence = true
                }
                continue
            }

            if inCodeFence {
                codeFenceLines.append(line)
                continue
            }

            if trimmed.isEmpty {
                flushParagraph()
                continue
            }

            if let (level, headingText) = parseHeading(trimmed) {
                flushParagraph()
                blocks.append(.heading(level: level, text: inlineAttributedString(headingText)))
                continue
            }

            if trimmed.hasPrefix("> ") || trimmed == ">" {
                flushParagraph()
                let quote = String(trimmed.dropFirst()).trimmingCharacters(in: .whitespaces)
                blocks.append(.blockquote(inlineAttributedString(quote)))
                continue
            }

            if let (bullet, itemText) = parseListItem(trimmed) {
                flushParagraph()
                blocks.append(.listItem(bullet: bullet, text: inlineAttributedString(itemText)))
                continue
            }

            currentParagraph.append(trimmed)
        }

        if inCodeFence {
            blocks.append(
                .codeBlock(
                    language: codeFenceLanguage,
                    code: codeFenceLines.joined(separator: "\n")
                )
            )
        } else {
            flushParagraph()
        }

        return blocks
    }

    public static func inlineAttributedString(_ markdown: String) -> AttributedString {
        let options = AttributedString.MarkdownParsingOptions(
            interpretedSyntax: .inlineOnlyPreservingWhitespace
        )
        if let parsed = try? AttributedString(markdown: markdown, options: options) {
            return parsed
        }
        return AttributedString(markdown)
    }

    private static func parseHeading(_ line: String) -> (Int, String)? {
        var count = 0
        for character in line {
            if character == "#" {
                count += 1
            } else {
                break
            }
        }
        guard (1...6).contains(count) else { return nil }
        let remainder = line.dropFirst(count)
        guard remainder.first == " " else { return nil }
        return (count, remainder.trimmingCharacters(in: .whitespaces))
    }

    private static func parseListItem(_ line: String) -> (String, String)? {
        if line.hasPrefix("- ") || line.hasPrefix("* ") || line.hasPrefix("+ ") {
            return ("•", String(line.dropFirst(2)).trimmingCharacters(in: .whitespaces))
        }
        if let dotIndex = line.firstIndex(of: ".") {
            let prefix = line[..<dotIndex]
            let afterDot = line.index(after: dotIndex)
            if !prefix.isEmpty,
                prefix.allSatisfy(\.isNumber),
                afterDot < line.endIndex,
                line[afterDot] == " "
            {
                let item = line[line.index(after: afterDot)...].trimmingCharacters(in: .whitespaces)
                return ("\(prefix).", item)
            }
        }
        return nil
    }

    private static func escapeInlineHTMLOutsideCodeSpans(_ line: String) -> String {
        var result = ""
        let characters = Array(line)
        var index = 0
        var activeBacktickCount = 0

        while index < characters.count {
            let character = characters[index]
            if character == "`" {
                var run = 1
                while index + run < characters.count && characters[index + run] == "`" {
                    run += 1
                }
                for _ in 0..<run {
                    result.append("`")
                }
                if activeBacktickCount == 0 {
                    activeBacktickCount = run
                } else if activeBacktickCount == run {
                    activeBacktickCount = 0
                }
                index += run
                continue
            }

            if activeBacktickCount == 0 && character == "<" {
                let prevIsBackslash = index > 0 && characters[index - 1] == "\\"
                if !prevIsBackslash {
                    result.append("\\")
                }
            }
            result.append(character)
            index += 1
        }
        return result
    }
}

/// Accessible, Dynamic Type-aware SwiftUI Markdown block renderer.
public struct IssueMarkdownView: View {
    public let markdown: String
    @Environment(\.issueURLOpener) private var urlOpener

    public init(markdown: String) {
        self.markdown = markdown
    }

    public var body: some View {
        let blocks = IssueMarkdownRenderer.parseBlocks(markdown)
        VStack(alignment: .leading, spacing: 10) {
            ForEach(Array(blocks.enumerated()), id: \.offset) { _, block in
                blockView(block)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .environment(\.openURL, OpenURLAction { url in
            IssueLinkPolicy.open(url, using: urlOpener) ? .handled : .discarded
        })
    }

    @ViewBuilder
    private func blockView(_ block: IssueMarkdownBlock) -> some View {
        switch block {
        case .heading(let level, let text):
            Text(text)
                .font(headingFont(for: level))
                .fontWeight(.semibold)
                .accessibilityAddTraits(.isHeader)
        case .paragraph(let text):
            Text(text)
                .font(.body)
        case .listItem(let bullet, let text):
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(bullet)
                    .font(.body.weight(.semibold))
                    .foregroundStyle(.secondary)
                    .accessibilityHidden(true)
                Text(text)
                    .font(.body)
            }
            .accessibilityElement(children: .combine)
        case .blockquote(let text):
            HStack(alignment: .top, spacing: 10) {
                RoundedRectangle(cornerRadius: 2)
                    .fill(.secondary.opacity(0.5))
                    .frame(width: 3)
                    .accessibilityHidden(true)
                Text(text)
                    .font(.body)
                    .foregroundStyle(.secondary)
            }
        case .codeBlock(let language, let code):
            VStack(alignment: .leading, spacing: 4) {
                if let language, !language.isEmpty {
                    Text(language)
                        .font(.caption.monospaced())
                        .foregroundStyle(.secondary)
                }
                ScrollView(.horizontal, showsIndicators: true) {
                    Text(code)
                        .font(.callout.monospaced())
                        .textSelection(.enabled)
                }
            }
            .padding(10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 8))
            .accessibilityElement(children: .combine)
            .accessibilityLabel(
                language.map { "Code block (\($0)), \(code)" } ?? "Code block, \(code)"
            )
        }
    }

    private func headingFont(for level: Int) -> Font {
        switch level {
        case 1: .title2
        case 2: .title3
        default: .headline
        }
    }
}
