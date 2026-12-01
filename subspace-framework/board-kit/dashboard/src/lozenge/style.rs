//! How a lozenge is drawn: its pill, and the chosen lozenge's legible
//! accent marking.

use gpui_kit::prelude::FluentBuilder;
use gpui_kit::{BoxShadow, Hsla, InteractiveElement, Rgba, Styled, px};

use crate::contrast::composite;
use crate::toggle::track::legible_at;
use crate::tokens::{JoinedLozenge, Tokens};

/// The fill of a chosen lozenge: the accent, faint, as on the current
/// Space's tab in the app's top bar (`glass::accent_material`).
const CHOSEN_FILL: f32 = 0.12;
/// WCAG 1.4.11 non-text contrast for the chosen lozenge's outline.
const OUTLINE_CONTRAST: f64 = 3.0;
/// WCAG 1.4.3 contrast for the chosen lozenge's label.
const LABEL_CONTRAST: f64 = 4.5;
/// The keyboard focus ring's width, inside the 1 px outline.
const FOCUS_RING_PX: f32 = 2.;
/// A quiet sheen so tint doesn't compete with the selected segment.
const JOINED_SHEEN_MAX: f32 = 0.18;
const HALF_HEIGHT: f32 = 0.5;
const DIVIDER_WIDTH_PX: f32 = 1.;

pub(super) fn joined_glass(tokens: &Tokens, strength: f32) -> Hsla {
    tokens.glass.opacity(JOINED_SHEEN_MAX * strength)
}

/// How a chosen lozenge is marked, as the current Space is in the top bar:
/// an accent outline, an accent-tinted fill and accent text and glyph. The
/// theme's accent is used as it is where it keeps 3:1 (outline) and 4.5:1
/// (label) on the surfaces a lozenge sits on; otherwise it moves towards the
/// theme's text colour until it does, as switch tracks do.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct Chosen {
    pub(crate) outline: Hsla,
    pub(crate) fill: Hsla,
    pub(crate) label: Hsla,
}

/// The surfaces a lozenge sits on, each over the window background: a
/// navigator strip, the window, a pane and a dialog or panel.
pub(crate) fn surfaces(tokens: &Tokens) -> [Rgba; 4] {
    let base: Rgba = tokens.bg.into();
    [tokens.sidebar, tokens.bg, tokens.pane, tokens.surface]
        .map(|surface| composite(surface.into(), base))
}

pub(crate) fn chosen_colours(tokens: &Tokens) -> Chosen {
    let surfaces = surfaces(tokens);
    let fill = tokens.accent.opacity(CHOSEN_FILL);
    let filled = surfaces.map(|surface| composite(fill.into(), surface));
    // An unchosen lozenge's outline, beside which the chosen one must read.
    let outlined = surfaces.map(|surface| composite(tokens.line.into(), surface));
    let backgrounds: Vec<Rgba> = surfaces
        .iter()
        .chain(&filled)
        .chain(&outlined)
        .copied()
        .collect();
    Chosen {
        outline: legible_at(tokens.accent, tokens.fg, &backgrounds, OUTLINE_CONTRAST),
        fill,
        label: legible_at(tokens.accent, tokens.fg, &filled, LABEL_CONTRAST),
    }
}

/// The pill a lozenge is drawn in: a rounded `line` outline, or the chosen
/// marking ([`Chosen`]). The keyboard focus adds a 2 px ring in the strong
/// text colour inside the outline, so a focused lozenge keeps its outline
/// and reads as focused whether it is chosen or not. Navigator rows at the
/// top of a Space share it.
pub(crate) fn pill_style<E: Styled + InteractiveElement + FluentBuilder>(
    pill: E,
    chosen: Option<Chosen>,
    ring: bool,
    disabled: bool,
    tokens: &Tokens,
) -> E {
    pill.flex_shrink_0()
        .gap_1()
        .items_center()
        .h(tokens.row_height)
        .px(tokens.pad_x)
        .rounded_full()
        .border_1()
        .border_color(chosen.map_or(tokens.line, |chosen| chosen.outline))
        .when_some(chosen, |pill, chosen| pill.bg(chosen.fill))
        .when(ring, |pill| {
            pill.shadow(vec![
                BoxShadow::new(px(0.), px(0.), tokens.fg_strong)
                    .spread_radius(px(FOCUS_RING_PX))
                    .inset(),
            ])
        })
        .when(chosen.is_none() && !disabled, |pill| {
            pill.cursor_pointer().hover(|style| style.bg(tokens.hair))
        })
}

/// Adjacent segments share one divider, owned by the chosen segment if present.
/// Move padding with the divider to keep the labels in place.
pub(super) fn join<E: Styled + FluentBuilder>(
    segment: E,
    index: usize,
    count: usize,
    selected: Option<usize>,
    material: JoinedLozenge,
) -> E {
    let last = index + 1 == count;
    let owns_next_divider = !last && selected == Some(index);
    let yields_left_divider = index
        .checked_sub(1)
        .is_some_and(|prev| selected == Some(prev));
    let padding_shift = px(DIVIDER_WIDTH_PX).min(material.padding);
    let radius = material.radius.min(material.height * HALF_HEIGHT);
    segment
        .h(material.height)
        .px(material.padding)
        .rounded_none()
        .when(index == 0, |segment| segment.rounded_l(radius))
        .when(last, |segment| segment.rounded_r(radius))
        .when(!last && !owns_next_divider, |segment| segment.border_r_0())
        .when(owns_next_divider, |segment| {
            segment.pr(material.padding - padding_shift)
        })
        .when(yields_left_divider, |segment| {
            segment.border_l_0().pl(material.padding + padding_shift)
        })
}

#[cfg(test)]
mod tests {
    use gpui_kit::{Styled as _, div, px};

    use super::{join, joined_glass};
    use crate::Tokens;

    #[test]
    fn a_chosen_middle_segment_draws_both_of_its_dividers() {
        let material = Tokens::one_dark().controls.joined_lozenge;
        let mut before = join(div().border_1(), 0, 3, Some(1), material);
        let mut chosen = join(div().border_1(), 1, 3, Some(1), material);
        let mut after = join(div().border_1(), 2, 3, Some(1), material);

        assert_eq!(before.style().border_widths.right, Some(px(0.).into()));
        assert_eq!(chosen.style().border_widths.left, Some(px(1.).into()));
        assert_eq!(
            chosen.style().border_widths.right,
            Some(px(1.).into()),
            "the chosen outline supplies the right divider",
        );
        assert_eq!(after.style().border_widths.left, Some(px(0.).into()));
    }

    #[test]
    fn a_joined_segment_caps_its_outer_radius_and_squares_its_join() {
        let mut material = Tokens::one_dark().controls.joined_lozenge;
        material.height = px(20.);
        material.radius = px(18.);
        let mut first = join(div().border_1(), 0, 2, None, material);
        let corners = &first.style().corner_radii;
        assert_eq!(corners.top_left, Some(px(10.).into()));
        assert_eq!(corners.bottom_left, Some(px(10.).into()));
        assert_eq!(corners.top_right, Some(px(0.).into()));
        assert_eq!(corners.bottom_right, Some(px(0.).into()));
    }

    #[test]
    fn joined_glass_goes_from_clear_to_a_quiet_tint() {
        let tokens = Tokens::one_dark();
        let tinted = joined_glass(&tokens, 1.);
        assert_eq!(joined_glass(&tokens, 0.).a, 0.);
        assert!(tinted.a > 0. && tinted.a < tokens.glass.a);
    }
}
