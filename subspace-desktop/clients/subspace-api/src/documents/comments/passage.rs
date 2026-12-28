use std::ops::Range;

use serde::{Deserialize, Serialize};

use crate::writing::normalized;

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct DocumentPassage {
    pub revision_number: u32,
    pub quote: String,
    pub before: String,
    pub after: String,
}

impl std::fmt::Debug for DocumentPassage {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DocumentPassage")
            .field("revision_number", &self.revision_number)
            .finish_non_exhaustive()
    }
}

impl DocumentPassage {
    pub fn new(revision_number: u32, quote: &str, before: &str, after: &str) -> Self {
        Self {
            revision_number,
            quote: quote.into(),
            before: before.into(),
            after: after.into(),
        }
    }

    /// Byte range of the passage in the supplied Markdown, even with CRLF.
    /// Use the saved context first, then a quote that occurs exactly once.
    pub fn locate(&self, content: &str) -> Option<Range<usize>> {
        if self.quote.is_empty() {
            return None;
        }
        let text = normalized(content);
        let context = [&self.before, &self.quote, &self.after];
        let start = unique_match(&text, &context.map(String::as_str).concat())
            .map(|found| found + self.before.len())
            .or_else(|| unique_match(&text, &self.quote))?;
        let end = start + self.quote.len();
        Some(original_offset(content, start)..original_offset(content, end))
    }
}

fn unique_match(text: &str, pattern: &str) -> Option<usize> {
    let first = text.find(pattern)?;
    let skip = pattern.chars().next()?.len_utf8();
    // Start after one character so overlapping matches also count.
    (!text[first + skip..].contains(pattern)).then_some(first)
}

fn original_offset(content: &str, offset: usize) -> usize {
    offset
        + content
            .match_indices("\r\n")
            .enumerate()
            .take_while(|(skipped, (index, _))| index - skipped < offset)
            .count()
}
