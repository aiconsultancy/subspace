//! Text bounds shared by records and their search payloads.

/// `text` within `limit` bytes, cut on a character boundary and marked when cut.
pub fn bounded_text(text: String, limit: usize, marker: &str) -> String {
    if text.len() <= limit {
        return text;
    }
    let mut end = limit.saturating_sub(marker.len());
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}{marker}", &text[..end])
}

#[cfg(test)]
mod tests {
    use super::bounded_text;

    #[test]
    fn text_within_the_limit_is_kept_and_long_text_is_cut_on_a_boundary() {
        assert_eq!(bounded_text("short".into(), 5, "!"), "short");
        assert_eq!(bounded_text("ééé".into(), 5, "!"), "éé!");
        assert_eq!(bounded_text(String::new(), 0, "…"), "");
    }
}
