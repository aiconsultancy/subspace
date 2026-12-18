//! The page's Answer changes: each change to the decision's answer, newest
//! first, from → to with the reason, who changed it and when.

use gpui_kit::component::{h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::{
    AnyElement, FontWeight, InteractiveElement as _, IntoElement as _, ParentElement as _,
    SharedString, StatefulInteractiveElement as _, Styled as _, TestSupportExt as _, div,
};
use subspace_api_client::model::{
    DecisionAnswer, DecisionAnswerChange, DecisionDetail, DecisionStatus,
};
use subspace_framework::dashboard::row_menu::MenuChat;
use subspace_framework::dashboard::{Tokens, dates, rich};

/// The section, when the answer has changed.
pub(crate) fn render(detail: &DecisionDetail, tokens: &Tokens) -> Option<AnyElement> {
    if detail.answer_changes.is_empty() {
        return None;
    }
    Some(
        v_flex()
            .id("decisions-answer-changes")
            .test_support()
            .aria_label("Answer changes")
            .gap_3()
            .min_w_0()
            .child(
                div()
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(tokens.fg_strong)
                    .child("Answer changes"),
            )
            .children(
                detail
                    .answer_changes
                    .iter()
                    .map(|change| row(change, tokens)),
            )
            .into_any_element(),
    )
}

fn row(change: &DecisionAnswerChange, tokens: &Tokens) -> AnyElement {
    let summary = format!(
        "{} → {}",
        answer_words(&change.from),
        answer_words(&change.to)
    );
    let byline = format!(
        "{} · {}",
        change.changed_by.display_name,
        dates::stamp(&change.changed_at)
    );
    let notes = change
        .to
        .answer_notes
        .as_deref()
        .filter(|notes| !notes.trim().is_empty());
    let id = &change.id;
    v_flex()
        .id(SharedString::from(format!("decisions-answer-change:{id}")))
        .test_support()
        .aria_label(format!("{summary}. {}", change.reason))
        .w_full()
        .min_w_0()
        .gap_1()
        .child(
            div()
                .w_full()
                .min_w_0()
                .text_color(tokens.fg_strong)
                .child(text(
                    format!("decisions-answer-change-summary:{id}"),
                    &summary,
                )),
        )
        .child(div().w_full().min_w_0().child(text(
            format!("decisions-answer-change-reason:{id}"),
            &change.reason,
        )))
        .when_some(notes, |row, notes| row.child(notes_line(id, notes, tokens)))
        .child(
            div()
                .text_size(tokens.secondary_size())
                .text_color(tokens.muted)
                .child(text(format!("decisions-answer-change-by:{id}"), &byline)),
        )
        .into_any_element()
}

/// The new answer's notes, muted under the reason.
fn notes_line(id: &str, notes: &str, tokens: &Tokens) -> AnyElement {
    h_flex()
        .id(SharedString::from(format!(
            "decisions-answer-change-notes:{id}"
        )))
        .test_support()
        .w_full()
        .min_w_0()
        .items_start()
        .gap_1()
        .text_size(tokens.secondary_size())
        .text_color(tokens.muted)
        .child(div().flex_shrink_0().child("Notes:"))
        .child(div().flex_1().min_w_0().child(text(
            format!("decisions-answer-change-notes-text:{id}"),
            notes,
        )))
        .into_any_element()
}

fn text(id: String, value: &str) -> AnyElement {
    rich::plain_text_with(SharedString::from(id), value, MenuChat::Off)
        .w_full()
        .min_w_0()
        .into_any_element()
}

/// An answer in words: "Accepted “Relay first”", "Rejected", "Proposed".
pub(crate) fn answer_words(answer: &DecisionAnswer) -> String {
    let label = answer
        .custom_answer
        .as_deref()
        .filter(|value| !value.trim().is_empty())
        .or(answer.option_label.as_deref());
    match (answer.status, label) {
        (DecisionStatus::Accepted, Some(label)) => format!("Accepted “{label}”"),
        (DecisionStatus::Accepted, None) => "Accepted".to_owned(),
        (DecisionStatus::Rejected, _) => "Rejected".to_owned(),
        _ => "Proposed".to_owned(),
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;
    use subspace_api_client::model::DecisionAnswer;

    use super::answer_words;

    fn answer(status: &str, label: Option<&str>) -> DecisionAnswer {
        serde_json::from_value(json!({"status": status, "optionLabel": label})).unwrap()
    }

    #[test]
    fn history_preserves_custom_answers_without_treating_comments_as_answers() {
        let custom: DecisionAnswer = serde_json::from_value(json!({
            "status":"accepted","customAnswer":"Use both routes","answerNotes":"For this quarter"
        }))
        .unwrap();
        assert_eq!(answer_words(&custom), "Accepted “Use both routes”");
        assert_eq!(
            serde_json::to_value(custom).unwrap()["customAnswer"],
            "Use both routes"
        );
    }

    #[test]
    fn answers_read_as_their_outcome_and_option() {
        assert_eq!(
            answer_words(&answer("accepted", Some("Relay first"))),
            "Accepted “Relay first”"
        );
        assert_eq!(answer_words(&answer("accepted", None)), "Accepted");
        assert_eq!(
            answer_words(&answer("rejected", Some("ignored"))),
            "Rejected"
        );
        assert_eq!(answer_words(&answer("proposed", None)), "Proposed");
    }
}
