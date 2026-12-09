//! Text rules with no UI, shared by the dashboard and UI-free clients: the
//! link policy's safe URL and Markdown escaping.

/// The URL when it is absolute and `http`, `https` or `mailto`; else `None`.
pub fn safe_url(raw: &str) -> Option<String> {
    let url = url::Url::parse(raw.trim()).ok()?;
    matches!(url.scheme(), "http" | "https" | "mailto").then(|| url.to_string())
}

/// Backslash-escapes every ASCII punctuation character, which CommonMark
/// allows for all of them, so nothing in `value` is read as markup.
pub fn escape_markdown(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for character in value.chars() {
        if character.is_ascii_punctuation() {
            out.push('\\');
        }
        out.push(character);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::{escape_markdown, safe_url};

    #[test]
    fn only_web_and_mail_links_pass() {
        assert_eq!(
            safe_url(" https://dev.azure.com/x?a=1 ").as_deref(),
            Some("https://dev.azure.com/x?a=1")
        );
        assert!(safe_url("http://example.com").is_some());
        assert!(safe_url("mailto:user@example.com").is_some());
        for bad in [
            "javascript:alert(1)",
            "JavaScript:alert(1)",
            "data:text/html,<script>",
            "file:///etc/passwd",
            "/relative/path",
            "vbscript:x",
            "",
        ] {
            assert_eq!(safe_url(bad), None, "{bad}");
        }
    }

    #[test]
    fn a_plain_value_keeps_its_punctuation() {
        assert_eq!(escape_markdown("Open"), "Open");
        assert_eq!(escape_markdown("src/main.rs:12"), "src\\/main\\.rs\\:12");
        assert_eq!(escape_markdown("*release*"), "\\*release\\*");
        assert_eq!(escape_markdown("a_b \\ c"), "a\\_b \\\\ c");
        assert_eq!(escape_markdown(""), "");
    }
}
