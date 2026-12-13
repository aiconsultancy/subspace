import Foundation

enum IssueValidationResult {
    case success(String)
    case failure(String)
}

// Ported until the core exposes it (B4)
enum IssueWriteValidation {
    static let maxTitleUTF16Count = 200
    static let maxDescriptionUTF16Count = 50_000
    static let maxCommentUTF16Count = 50_000

    static func validateTitle(_ rawTitle: String) -> IssueValidationResult {
        let trimmed = rawTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty
            || trimmed.contains(where: { $0 == "\n" || $0 == "\r" || $0 == "\0" })
            || trimmed.utf16.count > maxTitleUTF16Count
        {
            return .failure("Enter a title of 1 to 200 characters on a single line.")
        }
        return .success(trimmed)
    }

    static func validateDescription(_ description: String) -> String? {
        if description.contains("\0") || description.utf16.count > maxDescriptionUTF16Count {
            return "Write a description of 50,000 characters or fewer."
        }
        return nil
    }

    static func validateComment(_ rawComment: String) -> IssueValidationResult {
        let normalized = rawComment
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        let trimmed = normalized.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty
            || normalized.contains("\0")
            || normalized.utf16.count > maxCommentUTF16Count
        {
            return .failure("Enter a comment of at most 50,000 characters.")
        }
        return .success(trimmed)
    }
}
