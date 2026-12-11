//! The Inbox list's keys. `j`, `k`, the arrows, Enter and Esc are the
//! shared list keys; Shift with a move grows the selection, `x` adds the
//! focused row to it and `u` marks the selection read or unread.

use gpui_kit::{App, Context, Div, InteractiveElement as _, KeyBinding, Stateful, actions};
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
    list.on_action(cx.listener(|this, _: &SelectNext, _, cx| this.step_inbox(true, false, cx)))
        .on_action(cx.listener(|this, _: &SelectPrevious, _, cx| this.step_inbox(false, false, cx)))
        .on_action(cx.listener(|this, _: &ExtendNext, _, cx| this.step_inbox(true, true, cx)))
        .on_action(cx.listener(|this, _: &ExtendPrevious, _, cx| this.step_inbox(false, true, cx)))
        .on_action(cx.listener(|this, _: &Activate, _, cx| this.open_inbox_focus(cx)))
        .on_action(cx.listener(|this, _: &ToggleCheck, _, cx| this.check_inbox_focus(cx)))
        .on_action(cx.listener(|this, _: &ToggleRead, _, cx| this.toggle_inbox_read(cx)))
        .on_action(cx.listener(|this, _: &CloseDetail, _, cx| {
            if !this.escape_inbox(cx) {
                cx.propagate();
            }
        }))
}
