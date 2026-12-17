//! Align the scrolling reading column and the persistent review controls.
use gpui_kit::component::{h_flex, v_flex};
use gpui_kit::{
    AnyElement, InteractiveElement as _, IntoElement, ParentElement as _,
    StatefulInteractiveElement as _, Styled as _, TestSupportExt as _, px,
};
use subspace_framework::dashboard::{Tokens, truncated, workspace};

pub(super) fn column(
    body: Vec<AnyElement>,
    actions: Option<AnyElement>,
    scroll: &gpui_kit::ScrollHandle,
    tokens: &Tokens,
) -> AnyElement {
    let column = || {
        v_flex()
            .w_full()
            .min_w_0()
            .max_w(px(workspace::READING_WIDTH_PX))
            .px(workspace::text_edge(tokens))
    };
    let reading = v_flex()
        .id("decisions-page")
        .test_support()
        .w_full()
        .flex_1()
        .min_h_0()
        .overflow_y_scroll()
        .track_scroll(scroll)
        .child(
            h_flex()
                .w_full()
                .justify_center()
                .child(column().py_4().gap_6().children(body)),
        );
    v_flex()
        .size_full()
        .min_h_0()
        .child(reading)
        .children(actions.map(|buttons| {
            h_flex()
                .flex_shrink_0()
                .w_full()
                .justify_center()
                .child(column().py_2().child(buttons))
        }))
        .into_any_element()
}

/// Keep the exact choice or document revision visible beside its buttons.
pub(super) fn actions(target: String, buttons: impl IntoElement) -> AnyElement {
    v_flex()
        .gap_1()
        .child(truncated::text("decision-answer-target", target))
        .child(buttons)
        .into_any_element()
}
