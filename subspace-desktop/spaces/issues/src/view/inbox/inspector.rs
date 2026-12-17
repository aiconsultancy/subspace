//! The inspector beside the Inbox: the one notification chosen, the
//! several chosen, or a line that says to choose one.

mod comment;
mod footer;
mod several;
mod single;

use gpui_kit::{App, Context, ParentElement as _, Styled as _, div};
use subspace_framework::dashboard::workspace::Inspector;
use subspace_framework::dashboard::{Tokens, feedback};

use crate::Issues;
use crate::docks::Dock;

pub(in crate::view) fn inspector(issues: &Issues, cx: &mut Context<Issues>) -> Inspector {
    let close = cx.listener(|this, _, _, cx| this.toggle_dock(Dock::Inspector, cx));
    let chosen = issues.chosen_inbox_ids();
    let shown = match chosen.as_slice() {
        [] => None,
        [one] => issues
            .inbox
            .notification(one)
            .map(|item| single::single(issues, item, cx)),
        many => Some(several::several(issues, many, cx)),
    };
    shown
        .unwrap_or_else(|| nothing(cx))
        .on_close("Close inspector", close)
}

fn nothing(cx: &App) -> Inspector {
    let tokens = Tokens::current(cx);
    Inspector::new("issues-inbox-inspector", "Notification").child(feedback::empty_line(
        &tokens,
        "issues-inbox-inspector-empty",
        "Select a notification to see it here.",
    ))
}

/// Quiet secondary text, as the record's summary and the item references.
fn muted(text: String, tokens: &Tokens) -> gpui_kit::Div {
    div()
        .min_w_0()
        .text_size(tokens.secondary_size())
        .text_color(tokens.muted)
        .child(text)
}
