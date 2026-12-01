use gpui_kit::component::h_flex;
use gpui_kit::{
    AnyElement, InteractiveElement as _, IntoElement, ParentElement as _, SharedString,
    Styled as _, TestSupportExt as _, div,
};
use subspace_api_client::model::Label;
use subspace_framework::dashboard::{Glyph, Tokens, rich, truncated};

/// The labels, wrapping onto more lines. A label longer than the panel is
/// cut with an ellipsis, and its whole name is in the tooltip.
pub(super) fn render(labels: &[Label], tokens: &Tokens) -> AnyElement {
    h_flex()
        .id("issue-property-labels")
        .test_support()
        .flex_1()
        .min_w_0()
        .flex_wrap()
        .gap_x_2()
        .gap_y_1()
        .children(labels.iter().map(|label| {
            let colour = crate::view::lanes::label_rgb(&label.color)
                .map_or(tokens.muted, |rgb| tokens.glyph(&Glyph::rgb("●", rgb)));
            h_flex()
                .id(SharedString::from(format!("issue-label:{}", label.id)))
                .test_support()
                .min_w_0()
                .max_w_full()
                .overflow_hidden()
                .gap_1()
                .child(div().flex_shrink_0().size_2().rounded_full().bg(colour))
                .child(div().min_w_0().overflow_hidden().child(truncated::styled(
                    SharedString::from(format!("issue-label-name:{}", label.id)),
                    label.name.clone(),
                    rich::plain_text(format!("issue-label-text:{}", label.id), &label.name),
                )))
        }))
        .into_any_element()
}
