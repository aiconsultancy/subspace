mod words;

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

/// Why selected text cannot be quoted.
#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
pub enum PassageError {
    #[error("This can't be quoted.")]
    Unplaced,
    #[error("This is too long to quote.")]
    TooLong,
    #[error("This can't be told apart from the same text elsewhere.")]
    Repeated,
}

/// The most that the service takes, in UTF-16 code units.
const MAX_QUOTE: usize = 10_000;
/// As [`MAX_QUOTE`], for the text on each side.
const MAX_CONTEXT: usize = 200;

fn selected_parts(
    content: &str,
    range: Range<usize>,
) -> Result<(String, String, String), PassageError> {
    let selected = content.get(range.clone()).unwrap_or_default();
    let quote = selected.trim();
    if quote.is_empty() {
        return Err(PassageError::Unplaced);
    }
    let start = range.start + (selected.len() - selected.trim_start().len());
    let after = normalized(&content[start + quote.len()..]);
    let before = normalized(&content[..start]);
    let quote = normalized(quote);
    if quote.encode_utf16().count() > MAX_QUOTE {
        return Err(PassageError::TooLong);
    }
    Ok((before, quote, after))
}

fn preceding(before: &str) -> &str {
    let len = context(before.chars().rev());
    &before[before.len() - len..]
}

impl DocumentPassage {
    /// The passage in `range` of a revision's Markdown, without the space at
    /// its ends, and with the text around it that tells it apart.
    pub fn select(
        revision_number: u32,
        content: &str,
        range: Range<usize>,
    ) -> Result<Self, PassageError> {
        let (before, quote, after) = selected_parts(content, range)?;
        let near = preceding(&before);
        let next = &after[..context(after.chars())];
        let text = [&before, &quote, &after].map(String::as_str).concat();
        unique_match(&text, &[near, &quote, next].concat()).ok_or(PassageError::Repeated)?;
        Ok(Self::new(revision_number, &quote, near, next))
    }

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

/// How many bytes of `text` the service takes as context.
fn context(text: impl Iterator<Item = char>) -> usize {
    let mut units = 0;
    text.take_while(|character| {
        units += character.len_utf16();
        units <= MAX_CONTEXT
    })
    .map(char::len_utf8)
    .sum()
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
