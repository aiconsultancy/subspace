//! The way between Markdown and the text that
//! [`super::prepare_markdown_safe`] made of it.

use std::{ops::Range, sync::Arc};

/// A piece of the Markdown that was rewritten, such as an image, and what
/// stands for it, which is empty for an element that is left out.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Rewritten {
    pub(super) source: Range<usize>,
    pub(super) prepared: Range<usize>,
}

/// The rewritten pieces in their order, or `None` where there is no way back.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(super) struct SourceMap(Option<Arc<[Rewritten]>>);

type Side = fn(&Rewritten) -> &Range<usize>;

impl SourceMap {
    pub(super) fn new(rewritten: Vec<Rewritten>) -> Self {
        Self(Some(rewritten.into()))
    }

    /// The Markdown that `prepared` came from. `None` when one of its ends is
    /// inside a rewritten piece, where no place in the Markdown is its own.
    pub(super) fn source(&self, prepared: Range<usize>) -> Option<Range<usize>> {
        let pieces = self.0.as_deref()?;
        let (from, to): (Side, Side) = (|piece| &piece.prepared, |piece| &piece.source);
        let start = start(pieces, prepared.start, from, to).ok()?;
        let end = end(pieces, prepared.end, from, to).ok()?;
        (start < end).then_some(start..end)
    }

    /// What was made of `source`, with the whole of a rewritten piece that it
    /// holds a part of.
    pub(super) fn prepared(&self, source: Range<usize>) -> Option<Range<usize>> {
        let pieces = self.0.as_deref()?;
        let (from, to): (Side, Side) = (|piece| &piece.source, |piece| &piece.prepared);
        let start = start(pieces, source.start, from, to).unwrap_or_else(|piece| to(piece).start);
        let end = end(pieces, source.end, from, to).unwrap_or_else(|piece| to(piece).end);
        (start < end).then_some(start..end)
    }
}

/// Where a range that begins at `offset` begins on the other side: after a
/// piece that is empty there. The piece itself, when `offset` is inside one.
fn start(pieces: &[Rewritten], offset: usize, from: Side, to: Side) -> Result<usize, &Rewritten> {
    let before = pieces.partition_point(|piece| from(piece).end <= offset);
    across(pieces, before, offset, from, to)
}

/// Where a range that ends at `offset` ends on the other side: before a piece
/// that is empty there.
fn end(pieces: &[Rewritten], offset: usize, from: Side, to: Side) -> Result<usize, &Rewritten> {
    let before =
        pieces.partition_point(|piece| from(piece).end <= offset && from(piece).start < offset);
    across(pieces, before, offset, from, to)
}

/// Moves `offset`, with `before` of the pieces before it, to the other side.
fn across(
    pieces: &[Rewritten],
    before: usize,
    offset: usize,
    from: Side,
    to: Side,
) -> Result<usize, &Rewritten> {
    if let Some(piece) = pieces.get(before).filter(|next| from(next).start < offset) {
        return Err(piece);
    }
    let last = before.checked_sub(1).and_then(|last| pieces.get(last));
    Ok(last.map_or(offset, |last| offset - from(last).end + to(last).end))
}

#[cfg(test)]
mod tests {
    use crate::rich::prepare_markdown_safe;

    /// The Markdown behind the first `shown` in what is made of `source`.
    fn behind<'a>(source: &'a str, shown: &str) -> Option<&'a str> {
        let prepared = prepare_markdown_safe(source);
        let start = prepared.as_str().find(shown).expect("the text is shown");
        let range = prepared.map.source(start..start + shown.len())?;
        Some(&source[range])
    }

    /// What is made of the first `part` of `source`.
    fn made_of(source: &str, part: &str) -> Option<String> {
        let prepared = prepare_markdown_safe(source);
        let start = source.find(part).expect("the part is in the Markdown");
        let range = prepared.map.prepared(start..start + part.len())?;
        Some(prepared.as_str()[range].to_owned())
    }

    const IMAGE: &str = "![shot](https://x.example/a.png)";

    #[test]
    fn text_on_both_sides_of_rewritten_pieces_finds_its_way_back() {
        let source =
            format!("One **two**. <script>x</script>Three {IMAGE} four, <b>five</b> é six.");
        for text in ["One **two**. ", "Three ", " four, <b>five</b> é", "é six."] {
            assert_eq!(behind(&source, text), Some(text));
            assert_eq!(made_of(&source, text).as_deref(), Some(text));
        }
    }

    #[test]
    fn a_range_over_a_rewritten_piece_holds_the_markdown_that_was_there() {
        let source = format!("See {IMAGE} first.<script>x</script> Then go.");
        let shown = "See [\\[shot ↗\\]](https://x.example/a.png) first";
        assert_eq!(behind(&source, shown), Some(&*format!("See {IMAGE} first")));
        assert_eq!(
            behind(&source, "first. Then"),
            Some("first.<script>x</script> Then")
        );
        assert_eq!(
            made_of(&source, IMAGE).as_deref(),
            shown.get(4..shown.len() - 6)
        );
    }

    #[test]
    fn an_end_inside_a_rewritten_piece_has_no_place_in_the_markdown() {
        let source = format!("See {IMAGE} first.");
        assert_eq!(behind(&source, "shot"), None);
        assert_eq!(behind(&source, "See [\\[shot"), None);
        assert_eq!(
            behind(&source, "↗\\]](https://x.example/a.png) first"),
            None
        );
    }

    #[test]
    fn a_passage_that_holds_part_of_a_piece_shows_the_whole_of_it() {
        let source = format!("See {IMAGE} first.");
        let link = "[\\[shot ↗\\]](https://x.example/a.png)";
        assert_eq!(made_of(&source, "shot").as_deref(), Some(link));
        assert_eq!(made_of(&source, "See ![shot"), Some(format!("See {link}")));
        assert_eq!(made_of("a <script>x</script> b", "script"), None);
    }

    #[test]
    fn text_that_the_parser_cannot_read_has_no_way_back() {
        let source = "1. ```\n- x\n";
        let prepared = prepare_markdown_safe(source);
        assert_ne!(prepared.as_str(), source);
        assert_eq!(prepared.map.source(0..1), None);
        assert_eq!(prepared.map.prepared(0..1), None);
    }
}
