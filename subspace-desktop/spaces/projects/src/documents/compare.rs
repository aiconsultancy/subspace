//! Two versions of a document as one text, for an older revision and for a
//! draft whose document someone published meanwhile. What only one version has
//! is marked. The result is Markdown, so the shared rich text draws it.

mod blocks;
mod merged;
pub(super) mod view;
mod written;

use std::time::{Duration, Instant};

use subspace_framework::core::text::escape_markdown;

use merged::Merged;

/// How long a comparison of two parsed texts looks for the smallest change.
/// What it has not reached by then shows as removed and added whole.
const TIME: Duration = Duration::from_secs(1);

/// A version's title and Markdown.
#[derive(Clone, Copy)]
pub(super) struct Version<'a> {
    pub(super) title: &'a str,
    pub(super) content: &'a str,
}

/// Which version has a stretch of the text.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Side {
    Both,
    Old,
    New,
}

#[derive(Debug)]
struct Span {
    side: Side,
    text: String,
}

/// What is the same in two versions and what is not, title first.
pub(super) struct Changes {
    spans: Vec<Span>,
    /// Whether anything differs.
    pub(super) any: bool,
}

impl Changes {
    /// Parses both texts, then looks for changes for up to [`TIME`], so call it
    /// off the app's thread.
    pub(super) fn between(old: Version<'_>, new: Version<'_>) -> Self {
        Self::within(TIME, old, new)
    }

    fn within(time: Duration, old: Version<'_>, new: Version<'_>) -> Self {
        let titles = [old, new].map(|version| format!("# {}", escape_markdown(version.title)));
        let [old_title, new_title] = titles.each_ref().map(|title| blocks::split(title));
        let [old, new] = [old, new].map(|version| blocks::split(version.content));
        let mut merged = Merged::new(Instant::now() + time);
        merged.blocks(&old_title, &new_title);
        merged.blocks(&old, &new);
        Self {
            spans: merged.written.spans,
            any: merged.written.changed,
        }
    }

    /// The text as Markdown. What only the old version has is struck out and
    /// what only the new one has is underlined, each over its own colour,
    /// given as `#rrggbbaa`.
    pub(super) fn markdown(&self, [old, new]: [&str; 2]) -> String {
        let mark = |tag, colour, text: &str| {
            // One backslash at the end would make text of the closing tag.
            let backslashes = text.len() - text.trim_end_matches('\\').len();
            let escape = if backslashes % 2 == 1 { "\\" } else { "" };
            format!("<{tag}><mark color=\"{colour}\">{text}{escape}</mark></{tag}>")
        };
        self.spans
            .iter()
            .map(|span| match span.side {
                Side::Both => span.text.clone(),
                Side::Old => mark("del", old, &span.text),
                Side::New => mark("ins", new, &span.text),
            })
            .collect()
    }
}

#[cfg(test)]
mod tests;
