//! IRC presentation rules: stable nick tones, the core's mIRC colours
//! mapped to theme tones (never raw colours), and how each line reads.

use std::ops::Range;

use subspace_client_irc::LineKind;
use subspace_framework::dashboard::Tone;
use subspace_irc_core::styled::{Colour, RunStyle, Styled, styled, with_refs};

use crate::markup::Mentions;
use crate::state::Entry;

/// Nick tones, picked by a stable hash so a nick keeps its colour.
const NICK_TONES: [Tone; 7] = [
    Tone::Red,
    Tone::Orange,
    Tone::Yellow,
    Tone::Green,
    Tone::Cyan,
    Tone::Blue,
    Tone::Magenta,
];
const FNV_OFFSET: u64 = 0xcbf2_9ce4_8422_2325;
const FNV_PRIME: u64 = 0x0000_0100_0000_01b3;

/// The tone of `nick`, the same for every case of it.
pub(crate) fn nick_tone(nick: &str) -> Tone {
    let hash = nick.to_lowercase().bytes().fold(FNV_OFFSET, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(FNV_PRIME)
    });
    let index = usize::try_from(hash % NICK_TONES.len() as u64).unwrap_or_default();
    NICK_TONES[index]
}

/// The theme tone for what an mIRC colour stands for. The strong colour
/// follows the text colour, so it stays readable in light and dark themes.
// qual:allow(dry, boilerplate) reason: "The core names what an mIRC colour means and the dashboard names theme tones; this is where the two meet."
pub(crate) fn tone(colour: Colour) -> Tone {
    match colour {
        Colour::Strong => Tone::Strong,
        Colour::Blue => Tone::Blue,
        Colour::Green => Tone::Green,
        Colour::Red => Tone::Red,
        Colour::Orange => Tone::Orange,
        Colour::Magenta => Tone::Magenta,
        Colour::Yellow => Tone::Yellow,
        Colour::Cyan => Tone::Cyan,
        Colour::Muted => Tone::Muted,
    }
}

/// How one transcript line reads: its text with the sender, the tone of
/// unstyled text and whether the whole line is italic (`/me`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct LineView {
    pub styled: Styled,
    pub base: Tone,
    pub italic: bool,
}

/// A sender's name tone: their stable tone, or the strong text tone for us.
pub(crate) fn sender_tone(nick: &str, own: bool) -> Tone {
    if own { Tone::Strong } else { nick_tone(nick) }
}

/// The sender's run on a compact line: bold. Its name tone is not drawn, as
/// a text view has no text colour for a run, and a tint would read as an
/// mIRC colour.
const SENDER: RunStyle = RunStyle {
    bold: true,
    italic: false,
    underline: false,
    strikethrough: false,
    monospace: false,
    colour: None,
    link: false,
    reference: false,
    unavailable: false,
    focused: false,
};

pub(crate) fn line_view(entry: &Entry) -> LineView {
    let line = &entry.line;
    let from = line.from.as_deref().unwrap_or_default();
    let body = styled(&line.text);
    let (prefix, base, italic) = match line.kind {
        LineKind::Privmsg => (vec![(from, Some(SENDER)), (" ", None)], Tone::Fg, false),
        LineKind::Action => (
            vec![("* ", None), (from, Some(SENDER)), (" ", None)],
            Tone::Fg,
            true,
        ),
        LineKind::Notice => (
            vec![("-", None), (from, Some(SENDER)), ("- ", None)],
            Tone::Muted,
            false,
        ),
        LineKind::Error => (Vec::new(), Tone::Red, false),
        LineKind::Info => (Vec::new(), Tone::Muted, false),
        _ if from.is_empty() => (Vec::new(), Tone::Muted, false),
        _ => (vec![(from, None), (" ", None)], Tone::Muted, false),
    };
    LineView {
        styled: prefixed(&prefix, body),
        base,
        italic,
    }
}

/// The base tone and italic flag of a message row's body.
pub(crate) fn message_tone(entry: &Entry) -> (Tone, bool) {
    match entry.line.kind {
        LineKind::Action => (Tone::Fg, true),
        LineKind::Notice => (Tone::Muted, false),
        _ => (Tone::Fg, false),
    }
}

/// A message row's body under its sender's name: the text without the
/// sender, italic for `/me`, muted for a notice, with references marked.
pub(crate) fn message_view(entry: &Entry, mentions: &Mentions) -> LineView {
    let (base, italic) = message_tone(entry);
    LineView {
        styled: with_refs(&entry.line.text, mentions),
        base,
        italic,
    }
}

/// `body` after the plain or styled `prefix` parts, with its ranges moved.
fn prefixed(prefix: &[(&str, Option<RunStyle>)], body: Styled) -> Styled {
    let mut out = Styled::default();
    for (text, style) in prefix {
        let start = out.text.len();
        out.text.push_str(text);
        if let Some(style) = style.filter(|_| !text.is_empty()) {
            out.runs.push((start..out.text.len(), style));
        }
    }
    let offset = out.text.len();
    let shift = |range: &Range<usize>| range.start + offset..range.end + offset;
    out.text.push_str(&body.text);
    out.runs.extend(
        body.runs
            .iter()
            .map(|(range, style)| (shift(range), *style)),
    );
    out.links.extend(
        body.links
            .iter()
            .map(|(range, url)| (shift(range), url.clone())),
    );
    out.refs.extend(
        body.refs
            .iter()
            .map(|(range, found)| (shift(range), found.clone())),
    );
    out
}

#[cfg(test)]
mod tests;
