//! Keyboard traversal of visible page rows, skipping unloaded branches.
use super::Line;
use crate::Projects;
use gpui_kit::{Context, Div, InteractiveElement as _, Stateful};
use subspace_framework::dashboard::{SelectFirst, SelectLast, SelectNext, SelectPrevious};

/// The rows that the list keys go to from the one `at`: the page before it,
/// the one after it and the last.
pub(super) fn beside(lines: &[Line], at: usize) -> [usize; 3] {
    let page = |line: &Line| matches!(line, Line::Page(_));
    let before = lines.iter().take(at).rposition(page);
    let after = lines.iter().skip(at + 1).position(page);
    let last = lines.iter().rposition(page);
    [
        before.unwrap_or(at),
        after.map_or(at, |beyond| at + 1 + beyond),
        last.unwrap_or(at),
    ]
}

/// The list keys, from a row and everything in it.
pub(super) fn list_keys(
    row: Stateful<Div>,
    [before, after, last]: [usize; 3],
    cx: &Context<Projects>,
) -> Stateful<Div> {
    row.on_action(cx.listener(move |this, _: &SelectNext, window, cx| {
        this.focus_page(after, window, cx);
    }))
    .on_action(cx.listener(move |this, _: &SelectPrevious, window, cx| {
        this.focus_page(before, window, cx);
    }))
    .on_action(cx.listener(|this, _: &SelectFirst, window, cx| this.focus_page(0, window, cx)))
    .on_action(cx.listener(move |this, _: &SelectLast, window, cx| {
        this.focus_page(last, window, cx);
    }))
}
