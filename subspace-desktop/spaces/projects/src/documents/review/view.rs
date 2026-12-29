use gpui_kit::component::{Disableable as _, h_flex, v_flex};
use gpui_kit::{ClipboardItem, Context, Div, IntoElement, ParentElement as _, Styled as _, div};
use subspace_api_client::documents::reviews::{ReviewAction, Status};
use subspace_framework::dashboard::{
    Tokens,
    action::{Intent, action_button},
    fields::{self, InputRole},
};

use super::{OpenDocument, Projects, Response};
use subspace_api_client::documents::reviews::SharedDraft;

pub(in crate::documents) fn render(
    this: &Projects,
    tab: &OpenDocument,
    tokens: &Tokens,
    cx: &Context<Projects>,
) -> Option<Div> {
    let panel = &tab.review;
    let error = read_error(this, tab, tokens, cx);
    let Some(review) = panel.state.as_ref() else {
        return error;
    };
    let retained = panel.stale_response().map(|response| unsent(response, cx));
    if !review.can_edit {
        return retained.or(error);
    }
    let blocked = this.editing_held() || !tab.review_ready();
    let mut group = v_flex()
        .min_w_0()
        .gap_2()
        .children(error)
        .children(retained);
    let draft = review
        .draft
        .as_ref()
        .filter(|draft| draft.status != Status::Approved);
    if tab.shown_draft().is_some() {
        group = group.child(sharing_hint(draft, tokens));
    }
    let Some(draft) = draft else {
        return Some(
            group.child(
                div()
                    .text_color(tokens.muted)
                    .child("Changes require review."),
            ),
        );
    };
    let stale = draft.base_version != tab.record()?.version;
    group = group.child(summary(tab, draft, stale, blocked, cx));
    if let Some(passage) = &draft.passage {
        group = group.child(
            div()
                .text_color(tokens.muted)
                .child(format!("“{}”", passage.quote)),
        );
    }
    group = group.children(draft.feedback.clone());
    if let Some(comparison) = &panel.comparison {
        group = group.child(comparison.clone());
        if review.can_review && !stale && panel.stale_response().is_none() {
            group = group.child(decisions(
                tab,
                panel.response.as_ref(),
                blocked,
                this.write_task.is_some(),
                cx,
            ));
        }
    }
    Some(group)
}

fn sharing_hint(draft: Option<&SharedDraft>, tokens: &Tokens) -> Div {
    let message = match draft {
        Some(draft) => format!(
            "Sharing a copy replaces draft {} and its review request.",
            draft.number
        ),
        None => "Share a copy of your private draft to request review.".to_owned(),
    };
    div().text_sm().text_color(tokens.muted).child(message)
}

pub(in crate::documents) fn read_error(
    this: &Projects,
    tab: &OpenDocument,
    tokens: &Tokens,
    cx: &Context<Projects>,
) -> Option<Div> {
    let message = tab.review.error.as_ref()?;
    let id = tab.row.id.clone();
    Some(
        h_flex()
            .gap_2()
            .flex_wrap()
            .text_color(tokens.muted)
            .child(format!("Review unavailable. {message}"))
            .child(
                action_button("document-review-retry", Intent::Quiet, None, "Retry")
                    .disabled(tab.review.reading() || this.editing_held())
                    .on_click(cx.listener(move |this, _, _, cx| this.read_review(&id, cx))),
            ),
    )
}

fn summary(
    tab: &OpenDocument,
    draft: &SharedDraft,
    stale: bool,
    blocked: bool,
    cx: &Context<Projects>,
) -> Div {
    let status = match draft.status {
        _ if stale => "Document changed. Share a fresh draft to continue.",
        Status::Draft => "Shared",
        Status::InReview => "In review",
        Status::ChangesRequested => "Changes requested",
        Status::Approved => "Published",
    };
    let number = draft.number;
    let mut actions = h_flex()
        .flex_wrap()
        .gap_2()
        .child(format!("Draft {number} · {status}"))
        .child(
            action_button(
                "document-review-compare",
                Intent::Quiet,
                None,
                if tab.review.comparison.is_some() {
                    "Hide changes"
                } else {
                    "Compare"
                },
            )
            .on_click(cx.listener(|this, _, _, cx| {
                let Some(tab) = this.documents.open.active_mut() else {
                    return;
                };
                if tab.review.comparison.take().is_none() {
                    tab.review.comparison = tab.comparison(cx);
                }
                cx.notify();
            })),
        );
    if draft.status == Status::Draft && !stale {
        actions = actions.child(
            action_button(
                "document-review-request",
                Intent::Primary,
                None,
                "Request review",
            )
            .disabled(blocked)
            .on_click(cx.listener(|this, _, _, cx| this.write_review(ReviewAction::Request, cx))),
        );
    }
    actions
}

fn response_fields(inputs: &Response, blocked: bool) -> Div {
    v_flex()
        .gap_2()
        .child(fields::form_field(
            "Feedback",
            fields::input(
                &inputs.feedback,
                InputRole::Configuration,
                "What needs changing?",
            )
            .disabled(blocked),
        ))
        .child(fields::form_field(
            "Passage (optional)",
            fields::textarea(&inputs.quote, "Passage (optional)").disabled(blocked),
        ))
}

fn copy_markdown(number: u32, cx: &Context<Projects>) -> impl IntoElement {
    action_button(
        "document-review-markdown",
        Intent::Quiet,
        None,
        "Copy draft Markdown",
    )
    .on_click(cx.listener(move |this, _, _, cx| {
        let draft = this
            .documents
            .open
            .active()
            .and_then(|tab| tab.review.state.as_ref())
            .and_then(|state| state.draft.as_ref());
        if let Some(draft) = draft.filter(|draft| draft.number == number) {
            cx.write_to_clipboard(ClipboardItem::new_string(draft.content.clone()));
        }
    }))
}

fn decisions(
    tab: &OpenDocument,
    response: Option<&Response>,
    blocked: bool,
    writing: bool,
    cx: &Context<Projects>,
) -> impl IntoElement {
    let number = tab.review.number();
    let target = tab.row.id.clone();
    let mut group = v_flex().gap_2();
    let mut actions = h_flex().flex_wrap().gap_2();
    if let Some(inputs) = response {
        group = group.child(response_fields(inputs, writing));
        actions = actions.child(copy_markdown(number, cx));
        actions = actions.child(
            action_button(
                "document-review-send",
                Intent::Primary,
                None,
                "Send feedback",
            )
            .disabled(blocked)
            .on_click(cx.listener(|this, _, _, cx| this.send_feedback(cx))),
        );
    } else {
        actions = actions.child(
            action_button(
                "document-review-approve",
                Intent::Primary,
                None,
                format!("Approve and publish draft {number}"),
            )
            .disabled(blocked)
            .on_click(cx.listener(move |this, _, _, cx| {
                if this.documents.open.active().is_some_and(|tab| {
                    tab.row.id == target
                        && tab.review.number() == number
                        && tab.review.comparison.is_some()
                }) {
                    this.write_review(ReviewAction::Approve, cx);
                }
            })),
        );
    }
    group.child(
        actions.child(
            action_button(
                "document-review-feedback",
                Intent::Neutral,
                None,
                if response.is_some() {
                    "Cancel"
                } else {
                    "Request changes…"
                },
            )
            .disabled(blocked)
            .on_click(cx.listener(|this, _, window, cx| this.toggle_response(window, cx))),
        ),
    )
}

/// Keep a refused reply available to copy, never to send to a different draft.
fn unsent(response: &Response, cx: &Context<Projects>) -> Div {
    let feedback = response.feedback.clone();
    let quote = response.quote.clone();
    v_flex()
        .gap_2()
        .child(format!(
            "Review changed. You have unsent feedback on draft {}.",
            response.number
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
                        let quote = quote.read(cx).value();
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
