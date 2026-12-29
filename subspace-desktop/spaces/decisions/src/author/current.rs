//! What a refused save shows: why it was refused, the current record, and
//! Use current version when the dialog may carry on over it.

use gpui_kit::component::{h_flex, v_flex};
use gpui_kit::{AnyElement, Context, IntoElement as _, ParentElement as _, Styled as _, div};
use subspace_api_client::model::DecisionDetail;
use subspace_framework::dashboard::Tokens;
use subspace_framework::dashboard::action::{Intent, action_button};
use subspace_framework::dashboard::fields;
use subspace_framework::lucide::IconName;

use super::view::message;
use super::{Editor, Mode};
use crate::Decisions;

pub(super) fn render(
    board: &Decisions,
    editor: &Editor,
    detail: &DecisionDetail,
    tokens: &Tokens,
    cx: &mut Context<Decisions>,
) -> AnyElement {
    let can_edit = board.may_retarget(&editor.mode, detail);
    let review_again = editor.moved_on(detail);
    let intro = refusal_words(&editor.mode, can_edit, review_again);
    let use_version = action_button(
        "decision-use-current",
        Intent::Neutral,
        Some(IconName::RotateCw),
        "Use current version",
    )
    .on_click(cx.listener(|this, _, window, cx| this.use_current(window, cx)));
    let sections = crate::peek::prose(detail)
        .into_iter()
        .map(|(heading, body)| fields::form_field(heading, div().child(body.to_owned())));
    let body = v_flex()
        .gap_2()
        .child(message(tokens, intro))
        .child(div().child(format!(
            "Current revision {} · {}",
            detail.revision_number, detail.title
        )))
        .child(div().child({
            let (label, date) = crate::words::date_fact(detail);
            format!("{label} {date}")
        }))
        .children(
            detail
                .supersedes
                .as_ref()
                .map(|prior| div().child(format!("Replaces {}", prior.title))),
        )
        .children(
            (!detail.tags.is_empty())
                .then(|| div().child(format!("Tags · {}", detail.tags.join(", ")))),
        )
        .children((detail.issues.count > 0).then(|| {
            div().child(format!(
                "Linked issues · {}",
                super::draft::issue_identifiers(detail)
            ))
        }))
        .children(sections)
        .children((can_edit && !review_again).then(|| h_flex().child(use_version)));
    body.into_any_element()
}

/// Why a save was refused and what can happen next, for the dialog's mode.
fn refusal_words(mode: &Mode, can_edit: bool, review_again: bool) -> &'static str {
    let answer = matches!(mode, Mode::Answer { .. });
    match (answer, can_edit, review_again) {
        (true, true, true) => {
            "The answer changed elsewhere. Your reason is still here: copy it, close this dialog and look at the decision again."
        }
        (true, true, false) => {
            "The change was refused because the decision changed. Your answer and reason are still here. Review the current record before continuing."
        }
        (true, false, _) => {
            "This decision's answer can no longer be changed here. You can review the current record and copy your reason."
        }
        (false, true, true) => {
            "The options may have changed. Close this dialog and review the current proposal."
        }
        (false, true, false) => {
            "The save was refused because the decision or its replacement changed. Your draft is still here. Review the current record before continuing."
        }
        (false, false, _) => {
            "This decision is no longer editable. You can review the current record and copy your draft."
        }
    }
}
