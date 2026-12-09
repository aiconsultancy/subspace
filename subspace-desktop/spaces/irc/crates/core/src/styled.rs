//! Formatted message text as styled runs: mIRC formatting with what each
//! colour means rather than how a theme draws it, links and references.
//! An app maps [`Colour`] to its own palette.

use std::ops::Range;

use subspace_client_irc::format::{self, Span};

mod marks;

pub use marks::{with_focus, with_refs, with_unavailable};

/// Trailing characters that end a sentence rather than a URL.
const URL_TRAILING: &[char] = &['.', ',', ';', ':', '!', '?', ')', ']', '\'', '"', '>'];

/// What an mIRC colour stands for, among the colours every theme has.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Colour {
    /// White, shown as the strongest text colour so it stays readable on
    /// light and dark backgrounds.
    Strong,
    Blue,
    Green,
    Red,
    Orange,
    Magenta,
    Yellow,
    Cyan,
    /// Grey, shown as muted text.
    Muted,
}

/// What an mIRC colour stands for. Black follows the text colour, and the
/// extended colours 16–98 keep the default text colour.
pub fn mirc_colour(code: u8) -> Option<Colour> {
    Some(match code {
        0 => Colour::Strong,
        2 | 12 => Colour::Blue,
        3 | 9 => Colour::Green,
        4 => Colour::Red,
        5 | 7 => Colour::Orange,
        6 | 13 => Colour::Magenta,
        8 => Colour::Yellow,
        10 | 11 => Colour::Cyan,
        14 | 15 => Colour::Muted,
        _ => return None,
    })
}

/// The style of one run of text.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct RunStyle {
    pub bold: bool,
    pub italic: bool,
    pub underline: bool,
    pub strikethrough: bool,
    pub monospace: bool,
    pub colour: Option<Colour>,
    pub link: bool,
    /// A `#channel`, member or issue reference the app opens.
    pub reference: bool,
    /// An issue reference its tracker reports as unavailable.
    pub unavailable: bool,
    /// The link or reference that has keyboard focus.
    pub focused: bool,
}

/// Formatted text: the plain text, styled byte ranges, link targets and
/// references.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Styled {
    pub text: String,
    pub runs: Vec<(Range<usize>, RunStyle)>,
    pub links: Vec<(Range<usize>, String)>,
    pub refs: Vec<(Range<usize>, crate::markup::Ref)>,
}

/// `text` with its mIRC codes as runs, and `http(s)` URLs as links.
pub fn styled(text: &str) -> Styled {
    let mut styled = Styled::default();
    for span in format::parse(text) {
        let start = styled.text.len();
        styled.text.push_str(&span.text);
        let style = run_style(&span);
        if style != RunStyle::default() && !span.text.is_empty() {
            styled.runs.push((start..styled.text.len(), style));
        }
    }
    styled.links = links(&styled.text);
    styled
}

fn run_style(span: &Span) -> RunStyle {
    RunStyle {
        bold: span.bold,
        italic: span.italic,
        underline: span.underline,
        strikethrough: span.strikethrough,
        monospace: span.monospace,
        colour: span.fg.and_then(mirc_colour),
        link: false,
        reference: false,
        unavailable: false,
        focused: false,
    }
}

/// Every `http://` or `https://` URL in `text`, without trailing punctuation.
pub fn links(text: &str) -> Vec<(Range<usize>, String)> {
    let mut found = Vec::new();
    let mut offset = 0;
    for word in text.split_inclusive(char::is_whitespace) {
        let trimmed = word.trim_end();
        let url = trimmed.trim_end_matches(URL_TRAILING);
        let scheme = url.starts_with("https://") || url.starts_with("http://");
        if scheme && url.len() > "https://".len() {
            found.push((offset..offset + url.len(), url.to_owned()));
        }
        offset += word.len();
    }
    found
}

#[cfg(test)]
mod tests;
