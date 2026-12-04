use gpui_kit::component::{h_flex, v_flex};
use gpui_kit::{AnyElement, Context, IntoElement, ParentElement as _, Styled as _, div};
use subspace_api_client::decision_writes::DecisionReview;
use subspace_api_client::model::{DecisionDetail, DesignApproval};
use subspace_framework::dashboard::Tokens;
use subspace_framework::dashboard::action::{Intent, action_button, main_action};
use subspace_framework::lucide::IconName;

use super::approval_card;
use crate::Decisions;

pub(super) fn document_approval(
    board: &Decisions,
    detail: &DecisionDetail,
    approval: (&DesignApproval, bool),
    tokens: &Tokens,
    cx: &mut Context<Decisions>,
) -> AnyElement {
    let actions = document_approval_actions(board, detail, approval.1, cx);
    let progress = detail.approval_progress.as_ref().map(|progress| {
        approval_progress_label(
            progress.approved_by.len(),
            progress.approvers.len(),
            progress.mode.as_str(),
            tokens,
        )
    });
    v_flex()
        .gap_2()
        .child(approval_card(
            approval,
            actions.map(|row| row.into_any_element()),
            tokens,
            cx,
        ))
        .children(progress)
        .into_any_element()
}

fn document_approval_actions(
    board: &Decisions,
    detail: &DecisionDetail,
    design: bool,
    cx: &Context<Decisions>,
) -> Option<impl IntoElement> {
    let (option_id, label) = if design {
        ("approve-design", "Approve design")
    } else {
        ("approve-document", "Approve document")
    };
    detail
        .version
        .filter(|_| board.review_item().is_some())
        .map(|version| {
            let approve_id = detail.id.clone();
            let revise_id = detail.id.clone();
            h_flex()
                .flex_wrap()
                .gap_2()
                .child(
                    main_action("decision-approve-design", IconName::Check, label).on_click(
                        cx.listener(move |board, _, window, cx| {
                            let review = DecisionReview::Choose {
                                id: option_id.to_owned(),
                                label: label.to_owned(),
                            };
                            board.review_displayed(&approve_id, version, review, window, cx);
                        }),
                    ),
                )
                .child(
                    action_button(
                        "decision-request-changes",
                        Intent::Neutral,
                        Some(IconName::Pencil),
                        "Request changes",
                    )
                    .on_click(cx.listener(move |board, _, window, cx| {
                        board.review_displayed(
                            &revise_id,
                            version,
                            DecisionReview::RequestChanges(String::new()),
                            window,
                            cx,
                        );
                    })),
                )
        })
}

fn approval_progress_label(
    approved: usize,
    approvers: usize,
    mode: &str,
    tokens: &Tokens,
) -> impl IntoElement {
    let needed = if mode == "all" { approvers } else { 1 };
    div()
        .text_color(tokens.muted)
        .child(format!("{approved} of {needed} required approvals"))
}
