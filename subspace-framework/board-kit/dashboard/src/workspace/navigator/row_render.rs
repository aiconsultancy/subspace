//! Shared rendering details for navigator rows.

use gpui_kit::component::{Icon, Sizable as _};
use gpui_kit::{AnyElement, Hsla, IntoElement as _, Styled as _};
use subspace_lucide::SvgIcon;

use super::NavRow;
use crate::tokens::Tokens;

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
