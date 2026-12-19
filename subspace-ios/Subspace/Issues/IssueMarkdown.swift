import Foundation
import SwiftUI

@MainActor
public protocol IssueURLOpening: Sendable {
    func open(_ url: URL)
}

private struct IssueURLOpenerKey: EnvironmentKey {
    static let defaultValue: (any IssueURLOpening)? = nil
}

private struct IssueMarkdownCacheKey: EnvironmentKey {
    static let defaultValue = IssueMarkdownCache.shared
}

extension EnvironmentValues {
    var issueURLOpener: (any IssueURLOpening)? {
        get { self[IssueURLOpenerKey.self] }
        set { self[IssueURLOpenerKey.self] = newValue }
    }

    var issueMarkdownCache: IssueMarkdownCache {
        get { self[IssueMarkdownCacheKey.self] }
        set { self[IssueMarkdownCacheKey.self] = newValue }
    }
}

/// Bounded, thread-safe LRU cache of parsed Markdown blocks keyed by item ID and revision.
public final class IssueMarkdownCache: @unchecked Sendable {
    public struct Key: Hashable, Sendable {
        public let id: String
        public let revision: Int64

        public init(id: String, revision: Int64) {
            self.id = id
            self.revision = revision
        }
    }

    private struct Entry {
        let source: String
        let blocks: [IssueMarkdownBlock]
    }

    public static let defaultMaxEntries = 512
    public static let shared = IssueMarkdownCache()

    private let lock = NSLock()
    private let maxEntries: Int
    private var entries: [Key: Entry] = [:]
    private var order: [Key] = []
    private var generation: UInt64 = 0

    public init(maxEntries: Int = defaultMaxEntries) {
        self.maxEntries = max(1, maxEntries)
    }

    public var count: Int {
        lock.withLock { entries.count }
    }

    public func currentGeneration() -> UInt64 {
        lock.withLock { generation }
    }

    public func blocks(for key: Key, markdown: String) -> [IssueMarkdownBlock]? {
        lock.withLock {
            guard let entry = entries[key], entry.source == markdown else { return nil }
            touchLocked(key)
            return entry.blocks
        }
    }

    public func store(
        _ blocks: [IssueMarkdownBlock],
        for key: Key,
        markdown: String,
        expectedGeneration: UInt64? = nil
    ) {
        lock.withLock {
            if let expectedGeneration, expectedGeneration != generation { return }
            entries[key] = Entry(source: markdown, blocks: blocks)
            touchLocked(key)
            while entries.count > maxEntries, let evicted = order.first {
                order.removeFirst()
                entries[evicted] = nil
            }
        }
    }

    public func removeAll() {
        lock.withLock {
            generation &+= 1
            entries.removeAll()
            order.removeAll()
        }
    }

    private func touchLocked(_ key: Key) {
        order.removeAll { $0 == key }
        order.append(key)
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
///
/// Looks up parsed blocks in `issueMarkdownCache` by `(id, revision)` on hit,
/// and parses off `@MainActor` on miss so long comment lists never block scrolling.
public struct IssueMarkdownView: View {
    private struct ParseTaskID: Equatable {
        let key: IssueMarkdownCache.Key
        let markdown: String
    }

    private struct ParsedBlocks {
        let taskID: ParseTaskID
        let blocks: [IssueMarkdownBlock]
    }

    public let markdown: String
    public let cacheKey: IssueMarkdownCache.Key?
    @Environment(\.issueURLOpener) private var urlOpener
    @Environment(\.issueMarkdownCache) private var markdownCache
    @State private var parsed: ParsedBlocks?

    public init(markdown: String, cacheKey: IssueMarkdownCache.Key? = nil) {
        self.markdown = markdown
        self.cacheKey = cacheKey
    }

    private var effectiveKey: IssueMarkdownCache.Key {
        cacheKey ?? IssueMarkdownCache.Key(id: "inline:\(markdown.hashValue)", revision: 0)
    }

    public var body: some View {
        let key = effectiveKey
        let taskID = ParseTaskID(key: key, markdown: markdown)
        let blocks = (parsed?.taskID == taskID ? parsed?.blocks : nil)
            ?? markdownCache.blocks(for: key, markdown: markdown)
            ?? (parsed?.taskID.key == key ? parsed?.blocks : nil)
        Group {
            if let blocks {
                VStack(alignment: .leading, spacing: 10) {
                    ForEach(Array(blocks.enumerated()), id: \.offset) { _, block in
                        blockView(block)
                    }
                }
            } else {
                Text(markdown)
                    .font(.body)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .environment(\.openURL, OpenURLAction { url in
            IssueLinkPolicy.open(url, using: urlOpener) ? .handled : .discarded
        })
        .task(id: taskID) {
            if let cached = markdownCache.blocks(for: key, markdown: markdown) {
                parsed = ParsedBlocks(taskID: taskID, blocks: cached)
                return
            }
            let source = markdown
            let cache = markdownCache
            let generation = cache.currentGeneration()
            let rendered = await Task.detached(priority: .userInitiated) {
                IssueMarkdownRenderer.parseBlocks(source)
            }.value
            guard !Task.isCancelled else { return }
            cache.store(rendered, for: key, markdown: source, expectedGeneration: generation)
            parsed = ParsedBlocks(taskID: taskID, blocks: rendered)
        }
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
