//! Shared rendering details for navigator rows.

use gpui_kit::component::{Icon, Sizable as _, h_flex};
use gpui_kit::{
    AnyElement, Div, Hsla, IntoElement as _, ParentElement as _, Pixels, Styled as _, px,
};
use subspace_lucide::{IconName, SvgIcon};

use super::NavRow;
use crate::tokens::Tokens;

/// The gap between a row's parts.
pub(super) const ROW_GAP_PX: f32 = 8.;

impl NavRow {
    /// Strong for the selected row or a parent row, muted for a quiet one.
    pub(super) fn text_colour(&self, tokens: &Tokens) -> Hsla {
        if self.selected || self.strong {
            tokens.fg_strong
        } else if self.quiet {
            tokens.muted
        } else {
            tokens.fg
        }
    }
}

/// The element before the label: the row's own, or its glyph, muted.
pub(super) fn leading_mark(
    leading: Option<AnyElement>,
    icon: Option<SvgIcon>,
    tokens: &Tokens,
) -> Option<AnyElement> {
    leading.or_else(|| {
        icon.map(|icon| {
            Icon::from(icon)
                .xsmall()
                .flex_shrink_0()
                .text_color(tokens.muted)
                .into_any_element()
        })
    })
}

/// A parent row's chevron. Its slot and the gap after it are one level of
/// indentation, so the rows under it start at the parent's glyph.
pub(super) fn chevron(expanded: bool, tokens: &Tokens) -> Div {
    let glyph = if expanded {
        IconName::ChevronDown
    } else {
        IconName::ChevronRight
    };
    h_flex()
        .w((tokens.indent - px(ROW_GAP_PX)).max(Pixels::ZERO))
        .flex_shrink_0()
        .justify_center()
        .child(Icon::from(glyph).xsmall().text_color(tokens.muted))
}
