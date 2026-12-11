//! The Inbox list's keys. `j`, `k`, the arrows, Enter and Esc are the
//! shared list keys; Shift with a move grows the selection, `x` adds the
//! focused row to it and `u` marks the selection read or unread.

use gpui_kit::{
    Action, App, Context, Div, InteractiveElement as _, KeyBinding, Stateful, Window, actions,
};
use subspace_framework::dashboard::{Activate, CloseDetail, SelectNext, SelectPrevious, view_keys};

use crate::Issues;

actions!(
    issues_inbox,
    [ExtendNext, ExtendPrevious, ToggleCheck, ToggleRead]
);

/// The key context of the Inbox list.
pub(crate) const CONTEXT: &str = "IssuesInbox";

pub(crate) fn bind(cx: &mut App) {
    let context = view_keys(CONTEXT);
    let context = Some(context.as_str());
    cx.bind_keys([
        KeyBinding::new("shift-j", ExtendNext, context),
        KeyBinding::new("shift-down", ExtendNext, context),
        KeyBinding::new("shift-k", ExtendPrevious, context),
        KeyBinding::new("shift-up", ExtendPrevious, context),
        KeyBinding::new("x", ToggleCheck, context),
        KeyBinding::new("u", ToggleRead, context),
    ]);
}

pub(crate) fn handlers(list: Stateful<Div>, cx: &mut Context<Issues>) -> Stateful<Div> {
    list.on_action(step::<SelectNext>(true, false, cx))
        .on_action(step::<SelectPrevious>(false, false, cx))
        .on_action(step::<ExtendNext>(true, true, cx))
        .on_action(step::<ExtendPrevious>(false, true, cx))
        .on_action(cx.listener(|this, _: &Activate, _, cx| this.open_inbox_focus(cx)))
        .on_action(cx.listener(|this, _: &ToggleCheck, _, cx| this.check_inbox_focus(cx)))
        .on_action(cx.listener(|this, _: &ToggleRead, _, cx| this.toggle_inbox_read(cx)))
        .on_action(cx.listener(|this, _: &CloseDetail, _, cx| {
            if !this.escape_inbox(cx) {
                cx.propagate();
            }
        }))
}

/// A list key that moves the selection, `forward` or back, and with
/// `extend` grows it.
fn step<A: Action>(
    forward: bool,
    extend: bool,
    cx: &mut Context<Issues>,
) -> impl Fn(&A, &mut Window, &mut App) + 'static {
    cx.listener(move |this, _: &A, window, cx| this.step_inbox(forward, extend, window, cx))
}
