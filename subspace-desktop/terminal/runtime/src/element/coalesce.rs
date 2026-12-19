//! Coalescing uniform-style ASCII runs across blank gaps before text shaping.

use crate::frame::{CellLook, SpriteSpan, TextRunSpan};

/// Coalesce adjacent ASCII runs with identical glyph styling across plain blank
/// gaps so uniform-style lines shape in one call instead of splitting at every
/// space while preserving exact monospace column alignment, wide characters,
/// sprites, and underline/strikethrough boundaries.
pub(crate) fn coalesce_paint_runs(
    runs: &[TextRunSpan],
    sprites: &[SpriteSpan],
) -> Vec<TextRunSpan> {
    let mut merged: Vec<TextRunSpan> = Vec::with_capacity(runs.len());
    for run in runs {
        if let Some(prev) = merged.last_mut()
            && let Some(gap) = coalesce_gap(prev, run, sprites)
        {
            prev.text.reserve(gap + run.text.len());
            for _ in 0..gap {
                prev.text.push(' ');
            }
            prev.text.push_str(&run.text);
        } else {
            merged.push(run.clone());
        }
    }
    merged
}

fn coalesce_gap(prev: &TextRunSpan, next: &TextRunSpan, sprites: &[SpriteSpan]) -> Option<usize> {
    if !same_glyph_look(prev.look, next.look) {
        return None;
    }
    if !is_ascii_single_width(&prev.text) || !is_ascii_single_width(&next.text) {
        return None;
    }
    let prev_end = usize::from(prev.column) + prev.text.len();
    let next_col = usize::from(next.column);
    let gap = next_col.checked_sub(prev_end)?;
    gap_is_clear(prev.look, prev_end, next_col, sprites).then_some(gap)
}

fn gap_is_clear(look: CellLook, prev_end: usize, next_col: usize, sprites: &[SpriteSpan]) -> bool {
    if prev_end == next_col {
        return true;
    }
    if look.underline || look.strikethrough {
        return false;
    }
    !sprites.iter().any(|sprite| {
        let col = usize::from(sprite.column);
        col >= prev_end && col < next_col
    })
}

fn same_glyph_look(left: CellLook, right: CellLook) -> bool {
    left.foreground == right.foreground
        && left.bold == right.bold
        && left.italic == right.italic
        && left.underline == right.underline
        && left.strikethrough == right.strikethrough
        && left.blink == right.blink
}

fn is_ascii_single_width(text: &str) -> bool {
    text.bytes()
        .all(|byte| byte.is_ascii() && !byte.is_ascii_control())
}

#[cfg(test)]
mod tests {
    use gpui_kit::{Hsla, rgb};

    use crate::element::coalesce::coalesce_paint_runs;
    use crate::frame::{CellLook, SpriteSpan, TextRunSpan};

    fn plain() -> CellLook {
        CellLook::plain(Hsla::from(rgb(0xabb2bf)))
    }

    fn run(column: u16, text: &str, look: CellLook) -> TextRunSpan {
        TextRunSpan {
            column,
            text: text.to_owned(),
            look,
        }
    }

    #[test]
    fn coalesces_uniform_ascii_runs_across_spaces() {
        let look = plain();
        let words = vec![
            run(0, "pub", look),
            run(4, "fn", look),
            run(8, "main()", look),
        ];

        let coalesced = coalesce_paint_runs(&words, &[]);

        assert_eq!(coalesced.len(), 1);
        assert_eq!(coalesced[0].column, 0);
        assert_eq!(coalesced[0].text, "pub fn  main()");
    }

    #[test]
    fn preserves_wide_characters_underlines_and_sprites() {
        let look = plain();
        let wide = vec![run(0, "中", look), run(2, "ok", look)];
        let wide_merged = coalesce_paint_runs(&wide, &[]);
        assert_eq!(wide_merged.len(), 2);
        assert_eq!(wide_merged[1].column, 2);

        let ul_look = CellLook {
            underline: true,
            ..look
        };
        let ul = vec![run(0, "ab", ul_look), run(3, "cd", ul_look)];
        assert_eq!(coalesce_paint_runs(&ul, &[]).len(), 2);

        let around_sprite = vec![run(0, "ab", look), run(3, "cd", look)];
        let sprites = vec![SpriteSpan {
            column: 2,
            glyph: '\u{e0b0}',
            look,
        }];
        assert_eq!(coalesce_paint_runs(&around_sprite, &sprites).len(), 2);
    }
}
