//! The request-status row and its thread action.

use std::rc::Rc;

use gpui_kit::component::marker::Marker;
use gpui_kit::{
    AnyElement, InteractiveElement as _, IntoElement as _, ParentElement as _, Role, SharedString,
    StatefulInteractiveElement as _, Styled as _, TestSupportExt as _, div,
};
use subspace_framework::dashboard::Tokens;

use crate::transcript::replies::{ThreadLink, replies_text};

/// The line's frame around `marker`: a status region named `spoken`, or,
/// with a thread `link`, a button that opens the thread, ending with its
/// reply count when it has replies.
pub(super) fn frame(
    id: &str,
    spoken: String,
    marker: Marker,
    (link, tokens): (Option<&ThreadLink>, &Tokens),
) -> AnyElement {
    let frame = div()
        .id(SharedString::from(id.to_owned()))
        .test_support()
        .py_1();
    let Some(link) = link else {
        return frame
            .role(Role::Status)
            .aria_label(spoken)
            .child(marker)
            .into_any_element();
    };
    let count = (link.count > 0).then(|| replies_text(link.count));
    let open = Rc::clone(&link.open);
    let button = frame
        .role(Role::Button)
        .aria_label(linked_spoken(&spoken, count.as_deref()))
        .cursor_pointer()
        .on_click(move |_, window, cx| open(window, cx))
        .child(marker.children(count.map(|count| {
            div()
                .id(SharedString::from(format!("{id}:replies")))
                .test_support()
                .text_color(tokens.muted)
                .child(format!("· {count} ›"))
        })));
    // The line is also a status beside the button, not inside it, so its
    // stage and clock are announced however nested roles are flattened.
    // It takes no room: the button draws the line.
    let live = div()
        .id(SharedString::from(format!("{id}:live")))
        .test_support()
        .role(Role::Status)
        .aria_label(spoken)
        .size_0()
        .overflow_hidden();
    div().child(button).child(live).into_any_element()
}

/// A linked line's accessible name: the line, its reply count when it has
/// replies, and what choosing it does.
fn linked_spoken(spoken: &str, count: Option<&str>) -> String {
    match count {
        Some(count) => format!("{spoken} · {count}. Opens the thread"),
        None => format!("{spoken}. Opens the thread"),
    }
}
