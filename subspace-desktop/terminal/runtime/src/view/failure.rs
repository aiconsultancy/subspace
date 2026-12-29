//! Inline failure banner shown when a terminal input or runtime error occurs.

use gpui_kit::component::button::Button;
use gpui_kit::component::h_flex;
use gpui_kit::{
    AnyElement, Context, InteractiveElement as _, IntoElement as _, MouseButton,
    ParentElement as _, SharedString, Styled as _, div,
};
use subspace_framework::dashboard::Tokens;

use crate::view::TerminalView;

/// Render the session's current failure notice unless the paste confirmation
/// dialog is already open and displaying it.
pub(crate) fn banner(view: &TerminalView, cx: &mut Context<TerminalView>) -> Option<AnyElement> {
    if view.pending_paste.is_some() {
        return None;
    }
    let message = view.failure()?;
    let tokens = Tokens::current(cx);
    Some(
        h_flex()
            .id("subspace-terminal-failure")
            .absolute()
            .left_2()
            .right_2()
            .bottom_2()
            .occlude()
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .on_mouse_down(MouseButton::Right, |_, _, cx| cx.stop_propagation())
            .items_center()
            .justify_between()
            .gap_2()
            .px_3()
            .py_2()
            .rounded_md()
            .bg(tokens.surface)
            .border_1()
            .border_color(tokens.red)
            .child(
                div()
                    .flex_1()
                    .text_color(tokens.red)
                    .child(SharedString::from(message)),
            )
            .child(
                Button::new("dismiss-terminal-failure")
                    .label("Dismiss")
                    .on_click(cx.listener(|view, _, _window, cx| {
                        view.state.borrow_mut().failure = None;
                        cx.notify();
                    })),
            )
            .into_any_element(),
    )
}
