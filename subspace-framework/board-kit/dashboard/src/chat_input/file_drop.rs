//! An opt-in file drop surface for the compact message input.

use gpui_kit::base::TestTextExt as _;
use gpui_kit::component::{Icon, Sizable as _, h_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    AnyElement, App, DragMoveEvent, ExternalPaths, InteractiveElement as _, IntoElement,
    ParentElement as _, PlatformInput, Styled as _, TestSupportExt as _, Window, div,
};

use crate::{Tokens, panel::IconName};

const PROMPT: &str = "Drop files to attach";
const DROP_FILL: f32 = 0.96;

/// Wrap an editor with a drop target and show a cue over precisely that target.
/// A disabled target keeps the same layout without accepting files.
// qual:api
pub fn target(
    editor: impl IntoElement,
    enabled: bool,
    on_files: impl Fn(&ExternalPaths, &mut Window, &mut App) + 'static,
    cx: &App,
) -> AnyElement {
    let tokens = Tokens::current(cx);
    div()
        .id("message-file-drop")
        .test_support()
        .relative()
        .w_full()
        .min_w_0()
        .child(editor)
        .when(enabled, |surface| {
            surface
                .on_drag_move(file_drag_pointer)
                .on_drop(on_files)
                .child(
                    h_flex()
                        .absolute()
                        .inset_0()
                        .justify_center()
                        .gap_2()
                        .rounded_md()
                        .border_1()
                        .border_dashed()
                        .border_color(tokens.accent)
                        .bg(tokens.surface.opacity(DROP_FILL))
                        .text_color(tokens.accent)
                        .text_size(tokens.secondary_size())
                        .invisible()
                        .drag_over::<ExternalPaths>(|style, _, _, _| style.visible())
                        .child(Icon::from(IconName::Paperclip).small())
                        .child(PROMPT.test_text(PROMPT)),
                )
        })
        .into_any_element()
}

/// File moves can arrive while GPUI is still using keyboard hit-testing.
fn file_drag_pointer(drag: &DragMoveEvent<ExternalPaths>, window: &mut Window, cx: &mut App) {
    if !window.last_input_was_keyboard() || !drag.bounds.contains(&drag.event.position) {
        return;
    }
    let motion = drag.event.clone();
    window.defer(cx, move |window, cx| {
        if window.last_input_was_keyboard() && cx.has_active_drag() {
            window.dispatch_event(PlatformInput::MouseMove(motion), cx);
        }
    });
}
