//! Keep the person's own feedback available after a request ends.
use super::Projects;
use gpui_kit::{
    ClipboardItem, Context, Div, ParentElement as _, Styled as _,
    component::{h_flex, v_flex},
};
use subspace_framework::dashboard::action::{Intent, action_button};

pub(super) fn retained_input(panel: &super::Panel, cx: &Context<Projects>) -> Option<Div> {
    if let Some((number, feedback)) = &panel.recovery {
        return Some(unsent(*number, feedback.clone(), None, cx));
    }
    let response = panel.stale_response()?;
    Some(unsent(
        response.number,
        response.feedback.clone(),
        Some(response.quote.clone()),
        cx,
    ))
}

/// Keep a refused reply available to copy, never to send to a different draft.
fn unsent(
    number: u32,
    feedback: gpui_kit::Entity<super::InputState>,
    quote: Option<gpui_kit::Entity<super::TextareaState>>,
    cx: &Context<Projects>,
) -> Div {
    v_flex()
        .gap_2()
        .child(format!(
            "Review changed. You have unsent feedback on draft {number}."
        ))
        .child(
            h_flex()
                .flex_wrap()
                .gap_2()
                .child(
                    action_button(
                        "document-review-copy",
                        Intent::Neutral,
                        None,
                        "Copy feedback",
                    )
                    .on_click(cx.listener(move |_, _, _, cx| {
                        let quote = quote
                            .as_ref()
                            .map(|q| q.read(cx).value())
                            .unwrap_or_default();
                        let feedback = feedback.read(cx).value();
                        let text = if quote.is_empty() {
                            feedback.to_string()
                        } else {
                            format!("“{quote}”\n\n{feedback}")
                        };
                        cx.write_to_clipboard(ClipboardItem::new_string(text));
                    })),
                )
                .child(
                    action_button(
                        "document-review-discard",
                        Intent::Quiet,
                        None,
                        "Discard feedback",
                    )
                    .on_click(cx.listener(|this, _, window, cx| this.toggle_response(window, cx))),
                ),
        )
}
