//! Option selection on a proposal. Only the existing review path can save it.

mod selection;

use gpui_kit::component::{Disableable as _, h_flex, v_flex};
use gpui_kit::{AnyElement, Context, IntoElement as _, ParentElement as _, Styled as _, div};
pub(crate) use selection::Selection;
use subspace_api_client::decision_writes::DecisionReview;
use subspace_api_client::documents::DocumentLink;
use subspace_api_client::model::{
    DecisionChoices, DecisionDetail, DecisionOption, DecisionOptionNotes, DesignApproval,
};
use subspace_framework::dashboard::action::{Intent, action_button, main_action};
use subspace_framework::dashboard::fields;
use subspace_framework::dashboard::row_menu::MenuChat;
use subspace_framework::dashboard::{Tokens, rich};
use subspace_framework::lucide::IconName;

use crate::Decisions;

pub(super) fn status_label(detail: &DecisionDetail) -> &'static str {
    if detail.selected_option_id.as_deref() == Some("request-changes")
        && detail
            .choices
            .as_ref()
            .is_some_and(|choices| choices.approval().is_some())
    {
        "Changes requested"
    } else {
        crate::words::status(detail.status)
    }
}

pub(super) fn render(
    board: &Decisions,
    detail: &DecisionDetail,
    tokens: &Tokens,
    cx: &mut Context<Decisions>,
) -> Option<AnyElement> {
    let choices = detail.choices.as_ref()?;
    if let Some(approval) = choices.approval() {
        return Some(document_approval(board, detail, approval, tokens, cx));
    }
    let selection = board
        .option_selection
        .as_ref()
        .filter(|choice| choice.decision == detail.id && choice.version == detail.version);
    let can_answer = board.review_item().is_some();
    let picked = detail.selected_option_id.as_deref().or_else(|| {
        can_answer
            .then_some(selection)
            .flatten()
            .map(|choice| choice.option.as_str())
    });
    let radios = selection::radio_group(choices, detail, picked, tokens, cx).disabled(!can_answer);
    let actions = can_answer
        .then(|| answer_buttons(choices, detail, picked, selection, cx))
        .flatten();
    Some(
        v_flex()
            .gap_2()
            .child(div().text_color(tokens.fg_strong).child("Options"))
            .child(radios)
            .children(selection.and_then(|selected| {
                let option = detail.option(&selected.option)?;
                let mode = option.notes?;
                let input = selected.drafts.get(&selected.option)?;
                let label = match mode {
                    DecisionOptionNotes::Required => "Notes (required)",
                    DecisionOptionNotes::Optional => "Notes (optional)",
                };
                can_answer.then(|| fields::form_field(label, fields::textarea(input, label)))
            }))
            .children(actions)
            .children(
                detail
                    .selected_option()
                    .map(|option| format!("Selected option · {}", option.label)),
            )
            .into_any_element(),
    )
}

pub(super) fn design_snapshot(
    detail: &DecisionDetail,
    tokens: &Tokens,
    cx: &Context<Decisions>,
) -> Option<AnyElement> {
    let approval = detail.choices.as_ref()?.approval()?;
    Some(approval_card(approval, None, tokens, cx))
}

fn document_approval(
    board: &Decisions,
    detail: &DecisionDetail,
    approval: (&DesignApproval, bool),
    tokens: &Tokens,
    cx: &mut Context<Decisions>,
) -> AnyElement {
    let (option_id, label) = if approval.1 {
        ("approve-design", "Approve design")
    } else {
        ("approve-document", "Approve document")
    };
    let actions = detail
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
        });
    v_flex()
        .gap_2()
        .child(approval_card(
            approval,
            actions.map(|row| row.into_any_element()),
            tokens,
            cx,
        ))
        .children(detail.approval_progress.as_ref().map(|progress| {
            let needed = if progress.mode == "all" {
                progress.approvers.len()
            } else {
                1
            };
            div().text_color(tokens.muted).child(format!(
                "{} of {} required approvals",
                progress.approved_by.len(),
                needed,
            ))
        }))
        .into_any_element()
}

fn design_revision(design: &DesignApproval, cx: &Context<Decisions>) -> AnyElement {
    let target = design
        .document_reference
        .as_deref()
        .unwrap_or(&design.document_id);
    let label = format!("{target} · Revision {}", design.document_revision);
    let Some(link) = DocumentLink::parse(&format!("{target}/{}", design.document_revision)) else {
        return div().child(label).into_any_element();
    };
    let open = crate::open_issue::document_action(cx);
    rich::rich_text_prepared(
        "decision-design-revision",
        format!("[{label}]({})", link.url()),
        move |url, window, cx| {
            DocumentLink::from_url(url).is_some_and(|link| {
                open(&link, window, cx);
                true
            })
        },
    )
    .chat(MenuChat::Off)
    .into_any_element()
}

fn approval_card(
    approval: (&DesignApproval, bool),
    actions: Option<AnyElement>,
    tokens: &Tokens,
    cx: &Context<Decisions>,
) -> AnyElement {
    let (document, design) = approval;
    let title = if design {
        "Design approval"
    } else {
        "Document approval"
    };
    v_flex()
        .gap_2()
        .child(div().text_color(tokens.fg_strong).child(title))
        .child(design_revision(document, cx))
        .children(actions)
        .children(document.revision_notes.as_ref().map(|notes| {
            v_flex()
                .gap_1()
                .child(
                    div()
                        .text_color(tokens.fg_strong)
                        .child("Changes requested"),
                )
                .child(notes.clone())
        }))
        .into_any_element()
}

fn answer_buttons(
    choices: &DecisionChoices,
    detail: &DecisionDetail,
    picked: Option<&str>,
    selection: Option<&Selection>,
    cx: &mut Context<Decisions>,
) -> Option<AnyElement> {
    let version = detail.version?;
    let approval_id = detail.id.clone();
    let rejection_id = detail.id.clone();
    let rejection = selection
        .filter(|_| detail.can_withdraw.is_some())
        .and_then(|choice| choice.drafts.get(&choice.option))
        .map(|field| DecisionReview::RejectWithComment(field.read(cx).value().to_string()))
        .unwrap_or(DecisionReview::Reject);
    let alternate = picked
        .filter(|id| *id != choices.recommended_option_id)
        .and_then(|id| detail.option(id));
    let recommended = detail.option(&choices.recommended_option_id)?;
    let (label, option) = alternate.map_or(("Approve recommendation", recommended), |option| {
        ("Confirm choice", option)
    });
    let (review, disabled) = option_review(option, selection, cx);
    Some(
        h_flex()
            .flex_wrap()
            .gap_2()
            .child(
                main_action("decision-confirm-option", IconName::Check, label)
                    .disabled(disabled)
                    .on_click(cx.listener(move |board, _, window, cx| {
                        board.review_displayed(&approval_id, version, review.clone(), window, cx)
                    })),
            )
            .child(
                action_button(
                    "decision-reject-options",
                    Intent::Neutral,
                    Some(IconName::X),
                    "Reject",
                )
                .on_click(cx.listener(move |board, _, window, cx| {
                    board.review_displayed(&rejection_id, version, rejection.clone(), window, cx)
                })),
            )
            .into_any_element(),
    )
}

fn option_review(
    option: &DecisionOption,
    selection: Option<&Selection>,
    cx: &Context<Decisions>,
) -> (DecisionReview, bool) {
    let draft = selection
        .and_then(|selected| selected.drafts.get(&option.id))
        .map(|input| input.read(cx).value())
        .unwrap_or_default();
    let disabled = option
        .notes
        .is_some_and(|mode| DecisionReview::answer_notes(&draft, mode).is_err());
    let review = match option.notes {
        Some(mode) => DecisionReview::ChooseWithNotes {
            id: option.id.clone(),
            label: option.label.clone(),
            mode,
            notes: draft.to_string(),
        },
        None => DecisionReview::Choose {
            id: option.id.clone(),
            label: option.label.clone(),
        },
    };
    (review, disabled)
}

pub(super) fn recorded_notes(detail: &DecisionDetail, tokens: &Tokens) -> Option<AnyElement> {
    let (label, notes) = if let Some(reason) = detail.withdrawal_reason.as_ref() {
        ("Reason for withdrawal", reason)
    } else {
        ("Comment", detail.answer_notes.as_ref()?)
    };
    Some(
        v_flex()
            .gap_1()
            .child(div().text_color(tokens.fg_strong).child(label))
            .children(
                notes
                    .lines()
                    .map(|line| div().child(if line.is_empty() { " " } else { line }.to_owned())),
            )
            .into_any_element(),
    )
}
