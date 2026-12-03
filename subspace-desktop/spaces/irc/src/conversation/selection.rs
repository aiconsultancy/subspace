//! The transcript's viewport and the text source for recycled rows.

use std::{collections::HashSet, ops::RangeInclusive};

use gpui_kit::base::{TextSelection, TextSelectionScopeId};
use gpui_kit::{App, FocusHandle, IntoElement, Styled as _, WeakEntity, canvas};

use super::Conversation;
use crate::transcript;

pub(super) fn viewport(
    scope: TextSelectionScopeId,
    view: WeakEntity<Conversation>,
    focus: FocusHandle,
) -> impl IntoElement {
    canvas(
        |_, _, _| (),
        move |bounds, (), window, cx| {
            TextSelection::register_virtual_pane(
                scope,
                bounds,
                focus,
                move |range, painted, cx| copy_offscreen_rows(&view, range, painted, cx),
                window,
                cx,
            );
        },
    )
    .absolute()
    .top_0()
    .left_0()
    .size_full()
}

fn copy_offscreen_rows(
    view: &WeakEntity<Conversation>,
    range: RangeInclusive<u64>,
    painted: &HashSet<u64>,
    cx: &App,
) -> Vec<(u64, String)> {
    view.read_with(cx, |view, cx| {
        let rows: Vec<_> = view
            .scroll
            .selection_rows(range)
            .filter(|(order, _)| !painted.contains(order))
            .collect();
        transcript::copy_rows(view, &rows, cx)
    })
    .unwrap_or_default()
}
