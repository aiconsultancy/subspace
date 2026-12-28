//! Change answer on an accepted or rejected decision.

use std::sync::{Arc, Mutex};

use gpui_kit::{Entity, TestAppContext, VisualTestContext};
use subspace_api_client::decision_writes::{AnswerTarget, DecisionWriteError};
use subspace_api_client::model::{
    DecisionChoices, DecisionDetail, DecisionOption, DecisionOptionNotes, DecisionStatus,
};

use super::super::Phase;
use super::super::answer::answer_choices;
use super::{Job, Mode, Problem};
use crate::load::Leased;
use crate::tests::{click, has, label, mount_no_frame, redraw, render};
use crate::{Decisions, fixtures};

fn option(id: &str, notes: Option<DecisionOptionNotes>) -> DecisionOption {
    DecisionOption {
        id: id.into(),
        label: format!("Option {id}"),
        description: None,
        notes,
    }
}

fn with_options(mut detail: DecisionDetail, selected: Option<&str>) -> DecisionDetail {
    detail.choices = Some(DecisionChoices {
        options: vec![
            option("a", None),
            option("b", Some(DecisionOptionNotes::Required)),
        ],
        recommended_option_id: "a".into(),
        design_approval: None,
        document_approval: None,
    });
    detail.selected_option_id = selected.map(str::to_owned);
    detail
}

pub(super) fn keys(detail: &DecisionDetail) -> Vec<String> {
    answer_choices(detail)
        .into_iter()
        .map(|choice| choice.key)
        .collect()
}

#[test]
fn the_current_answer_is_never_offered() {
    let accepted = fixtures::detail("d2").unwrap();
    assert_eq!(accepted.status, DecisionStatus::Accepted);
    assert_eq!(keys(&accepted), ["reject", "reopen"]);
    let mut rejected = fixtures::detail("d2").unwrap();
    rejected.item.status = DecisionStatus::Rejected;
    assert_eq!(keys(&rejected), ["accept", "reopen"]);
    let chose_a = with_options(fixtures::detail("d2").unwrap(), Some("a"));
    assert_eq!(keys(&chose_a), ["accept:b", "reject", "reopen"]);
    let choices = answer_choices(&chose_a);
    assert_eq!(choices[0].label, "Accept “Option b”");
    assert_eq!(choices[0].notes, Some(DecisionOptionNotes::Required));
    let rejected_options = with_options(rejected, None);
    assert_eq!(keys(&rejected_options), ["accept:a", "accept:b", "reopen"]);
}

/// Decision d2, accepted, open as the page with Change answer allowed;
/// later reads come back at version 2.
fn open_changeable(board: &Entity<Decisions>, cx: &mut VisualTestContext) {
    board.update(cx, |board, _| {
        let read = board.reader.detail.clone();
        board.reader.detail = Arc::new(move |id, lease| match read(id, lease) {
            Leased::Read(lease, Ok(mut detail)) => {
                detail.item.can_change_answer = Some(true);
                Leased::Read(lease, Ok(detail))
            }
            other => other,
        });
    });
    board.update(cx, |board, cx| board.open_decision("d2", cx));
    render(cx);
    board.update(cx, |board, _| {
        let read = board.reader.detail.clone();
        board.reader.detail = Arc::new(move |id, lease| match read(id, lease) {
            Leased::Read(lease, Ok(mut detail)) => {
                detail.item.version = Some(2);
                detail.item.revision_number = 2;
                Leased::Read(lease, Ok(detail))
            }
            other => other,
        });
    });
}

pub(super) fn choose(
    board: &Entity<Decisions>,
    key: &str,
    reason: &str,
    cx: &mut VisualTestContext,
) {
    let key = key.to_owned();
    cx.update(|window, cx| {
        board.update(cx, |board, cx| {
            let Some(Mode::Answer { form, .. }) = board.author.as_ref().map(|editor| &editor.mode)
            else {
                panic!("expected Change answer");
            };
            form.picker
                .select
                .update(cx, |select, cx| select.set_selected_value(&key, window, cx));
            form.reason
                .update(cx, |field, cx| field.set_value(reason, window, cx));
        });
    });
    cx.run_until_parked();
}

#[gpui_kit::test]
fn change_answer_is_offered_only_when_the_api_allows_it(cx: &mut TestAppContext) {
    let (board, cx) = mount_no_frame(cx);
    board.update(cx, |board, cx| board.open_decision("d2", cx));
    render(cx);
    assert!(
        !has(cx, "decision-change-answer"),
        "canChangeAnswer is absent"
    );
    open_changeable(&board, cx);
    assert!(has(cx, "decision-change-answer"));
    assert_eq!(
        label(cx, "decision-change-answer").as_deref(),
        Some("Change the decision's answer")
    );
}

#[gpui_kit::test]
fn a_reopen_needs_a_reason_and_a_conflict_keeps_it(cx: &mut TestAppContext) {
    let (board, cx) = mount_no_frame(cx);
    open_changeable(&board, cx);
    let sent = Arc::new(Mutex::new(Vec::new()));
    let seen = sent.clone();
    board.update(cx, |board, _| {
        board.test_writer = Some(Arc::new(move |job| {
            let Job::Answer { target, change } = job else {
                panic!("expected an answer change");
            };
            assert_eq!(change.target(), &AnswerTarget::Reopen);
            seen.lock().unwrap().push(target.version);
            if target.version == 1 {
                return Err(Problem::Write(DecisionWriteError::Conflict));
            }
            let mut detail = fixtures::detail("d2").unwrap();
            detail.item.status = DecisionStatus::Proposed;
            Ok(detail)
        }));
    });
    click(cx, "decision-change-answer");
    assert_eq!(
        label(cx, "decision-author-dialog").as_deref(),
        Some("Change answer")
    );
    choose(&board, "reopen", "   ", cx);
    click(cx, "decision-author-submit");
    assert!(sent.lock().unwrap().is_empty(), "no reason, nothing sent");
    assert!(cx.update(|_, cx| {
        matches!(
            board.read(cx).author.as_ref().map(|editor| &editor.phase),
            Some(Phase::Failed(Problem::Answer(_)))
        )
    }));
    choose(&board, "reopen", "The relay test failed.", cx);
    click(cx, "decision-author-submit");
    assert_eq!(*sent.lock().unwrap(), [1]);
    assert!(has(cx, "decision-use-current"), "the current record shows");
    let kept = cx.update(|_, cx| {
        let Some(Mode::Answer { form, .. }) =
            board.read(cx).author.as_ref().map(|editor| &editor.mode)
        else {
            panic!("expected Change answer");
        };
        form.reason.read(cx).value().to_string()
    });
    assert_eq!(kept, "The relay test failed.");
    click(cx, "decision-use-current");
    click(cx, "decision-author-submit");
    assert_eq!(*sent.lock().unwrap(), [1, 2]);
    assert!(!has(cx, "decision-author-dialog"));
}

#[gpui_kit::test]
fn the_page_lists_answer_changes_newest_first(cx: &mut TestAppContext) {
    let (board, cx) = mount_no_frame(cx);
    board.update(cx, |board, cx| board.open_decision("d2", cx));
    render(cx);
    assert!(
        !has(cx, "decisions-answer-changes"),
        "no changes, no section"
    );
    board.update(cx, |board, _| {
        let mut detail = fixtures::detail("d2").unwrap();
        detail.answer_changes = serde_json::from_value(serde_json::json!([
            {"id": "change-2", "reason": "The relay test passed.",
             "from": {"status": "rejected"}, "to": {"status": "accepted", "answerNotes": "Ship it."},
             "changedBy": {"userId": "u-1", "displayName": "Sam", "available": true, "kind": "human"},
             "changedAt": "2026-12-03T10:00:00Z"},
            {"id": "change-1", "reason": "The relay test failed.",
             "from": {"status": "accepted"}, "to": {"status": "proposed"},
             "changedBy": {"userId": "u-2", "displayName": "Alex", "available": true, "kind": "human"},
             "changedAt": "2026-12-02T10:00:00Z"}
        ]))
        .unwrap();
        board.page.as_mut().unwrap().state = crate::page::PageState::Loaded(Box::new(detail));
    });
    redraw(cx);
    assert!(has(cx, "decisions-answer-changes"));
    assert_eq!(
        label(cx, "decisions-answer-change:change-2").as_deref(),
        Some("Rejected → Accepted. The relay test passed.")
    );
    assert!(has(cx, "decisions-answer-change-notes:change-2"));
    assert_eq!(
        label(cx, "decisions-answer-change:change-1").as_deref(),
        Some("Accepted → Proposed. The relay test failed.")
    );
}

#[gpui_kit::test]
fn the_answer_bar_only_appears_for_an_actionable_current_proposal(cx: &mut TestAppContext) {
    let (board, cx) = mount_no_frame(cx);
    board.update(cx, |board, cx| board.open_decision("d1", cx));
    cx.run_until_parked();
    board.update(cx, |board, cx| {
        let mut detail = with_options(fixtures::detail("d1").unwrap(), None);
        detail.item.version = Some(2);
        detail.item.has_choices = true;
        detail.item.can_answer = Some(true);
        board.page.as_mut().unwrap().state = crate::page::PageState::Loaded(Box::new(detail));
        cx.notify();
    });
    render(cx);
    assert!(has(cx, "decision-confirm-option"));
    assert!(has(cx, "decision-custom-answer"));
    assert!(has(cx, "decision-reject-options"));
    board.update(cx, |board, cx| {
        board.page.as_mut().unwrap().state = crate::page::PageState::Loading;
        cx.notify();
    });
    render(cx);
    assert!(!has(cx, "decision-confirm-option"));
    assert!(!has(cx, "decision-custom-answer"));
    assert!(!has(cx, "decision-reject-options"));
}
