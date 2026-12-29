//! Document and design approvals: the proposal's buttons review under the
//! displayed rule; an answered approval moves only between approved and
//! changes requested, with what needs to change, and under no stale rule.

use std::sync::{Arc, Mutex};

use gpui_kit::{Entity, TestAppContext, VisualTestContext};
use subspace_api_client::decision_writes::{
    AnswerChange, AnswerChangeError, AnswerTarget, DecisionWriteError,
};
use subspace_api_client::model::{DecisionChoices, DecisionDetail, DecisionStatus, DesignApproval};

use super::super::Phase;
use super::super::answer::answer_choices;
use super::answer::{choose, keys};
use super::{Job, Mode, Problem};
use crate::load::Leased;
use crate::tests::{click, has, mount_no_frame, redraw, render};
use crate::{Decisions, fixtures};

#[gpui_kit::test]
fn document_approval_buttons_use_the_displayed_rule(cx: &mut TestAppContext) {
    let (board, cx) = mount_no_frame(cx);
    board.update(cx, |board, cx| board.open_decision("d1", cx));
    cx.run_until_parked();
    board.update(cx, |board, _| {
        let mut detail = fixtures::detail("d1").unwrap();
        detail.item.has_choices = true;
        detail.item.approval_progress = Some(
            serde_json::from_value(serde_json::json!({
                "mode": "all",
                "approvers": ["first", "second"],
                "approvedBy": [],
                "ruleVersion": "current-rule",
            }))
            .unwrap(),
        );
        detail.choices = Some(DecisionChoices {
            options: vec![],
            recommended_option_id: "approve-document".into(),
            design_approval: None,
            document_approval: Some(DesignApproval {
                issue_id: "issue".into(),
                document_id: "doc".into(),
                document_revision: 1,
                document_reference: Some("WARP-DOC-1".into()),
                revision_notes: None,
            }),
        });
        board.page.as_mut().unwrap().state = crate::page::PageState::Loaded(Box::new(detail));
    });
    for action in ["decision-approve-design", "decision-request-changes"] {
        redraw(cx);
        click(cx, action);
        board.update(cx, |board, _| {
            let Some(Mode::Review { target, .. }) =
                board.author.as_ref().map(|editor| &editor.mode)
            else {
                panic!("expected the document approval dialog for {action}");
            };
            assert!(target.document_approval);
            assert_eq!(target.rule_version.as_deref(), Some("current-rule"));
            board.author = None;
        });
    }
}

fn approval_target() -> DesignApproval {
    DesignApproval {
        issue_id: "issue".into(),
        document_id: "doc".into(),
        document_revision: 3,
        document_reference: Some("ACME-DOC-1".into()),
        revision_notes: None,
    }
}

/// Decision d2 answered as a document approval, or a design approval when
/// `design`, under the rule it was first answered by.
fn answered(status: DecisionStatus, design: bool) -> DecisionDetail {
    let mut detail = fixtures::detail("d2").unwrap();
    detail.item.status = status;
    detail.item.can_change_answer = Some(true);
    detail.item.has_choices = true;
    detail.item.approval_progress = Some(
        serde_json::from_value(serde_json::json!({
            "mode": "all", "approvers": ["first"], "approvedBy": ["first"],
            "ruleVersion": "first-answer-rule",
        }))
        .unwrap(),
    );
    detail.choices = Some(DecisionChoices {
        options: vec![],
        recommended_option_id: "approve-document".into(),
        design_approval: design.then(approval_target),
        document_approval: (!design).then(approval_target),
    });
    detail
}

#[test]
fn an_answered_approval_moves_only_between_approved_and_changes_requested() {
    let approved = answered(DecisionStatus::Accepted, false);
    assert_eq!(keys(&approved), ["request-changes", "reopen"]);
    let changes = answered(DecisionStatus::Rejected, false);
    assert_eq!(keys(&changes), ["accept:approve-document", "reopen"]);
    assert_eq!(answer_choices(&changes)[0].label, "Approve document");
    let design = answered(DecisionStatus::Rejected, true);
    assert_eq!(keys(&design), ["accept:approve-design", "reopen"]);
    assert_eq!(answer_choices(&design)[0].label, "Approve design");
}

/// The page open on `detail`, which every later read returns unchanged,
/// with Change answer open.
fn change_answer_on(board: &Entity<Decisions>, detail: DecisionDetail, cx: &mut VisualTestContext) {
    board.update(cx, |board, _| {
        let read = board.reader.detail.clone();
        board.reader.detail = Arc::new(move |id, lease| match read(id, lease) {
            Leased::Read(lease, Ok(_)) => Leased::Read(lease, Ok(detail.clone())),
            other => other,
        });
    });
    board.update(cx, |board, cx| board.open_decision("d2", cx));
    render(cx);
    click(cx, "decision-change-answer");
}

type Sent = Arc<Mutex<Vec<(Option<String>, AnswerChange)>>>;

/// Records each answer change with the rule it was sent under, and answers
/// with `outcome`.
fn record(
    board: &Entity<Decisions>,
    outcome: fn() -> Result<DecisionDetail, Problem>,
    cx: &mut VisualTestContext,
) -> Sent {
    let sent = Sent::default();
    let seen = sent.clone();
    board.update(cx, |board, _| {
        board.test_writer = Some(Arc::new(move |job| {
            let Job::Answer { target, change } = job else {
                panic!("expected an answer change");
            };
            seen.lock()
                .unwrap()
                .push((target.rule_version.clone(), change.clone()));
            outcome()
        }));
    });
    sent
}

fn phase_is(
    board: &Entity<Decisions>,
    cx: &mut VisualTestContext,
    expected: fn(&Phase) -> bool,
) -> bool {
    cx.update(|_, cx| {
        board
            .read(cx)
            .author
            .as_ref()
            .is_some_and(|editor| expected(&editor.phase))
    })
}

#[gpui_kit::test]
fn request_changes_needs_what_must_change_and_sends_no_rule(cx: &mut TestAppContext) {
    let (board, cx) = mount_no_frame(cx);
    change_answer_on(&board, answered(DecisionStatus::Accepted, false), cx);
    let sent = record(&board, || Ok(answered(DecisionStatus::Rejected, false)), cx);
    choose(&board, "request-changes", "The margins moved.", cx);
    assert!(has(cx, "decision-author-dialog"));
    click(cx, "decision-author-submit");
    assert!(
        sent.lock().unwrap().is_empty(),
        "no revision notes, nothing sent"
    );
    assert!(phase_is(&board, cx, |phase| matches!(
        phase,
        Phase::Failed(Problem::Answer(AnswerChangeError::RevisionNotes))
    )));
    cx.update(|window, cx| {
        board.update(cx, |board, cx| {
            let Some(Mode::Answer { form, .. }) = board.author.as_ref().map(|editor| &editor.mode)
            else {
                panic!("expected Change answer");
            };
            form.revision.update(cx, |field, cx| {
                field.set_value("Restore the margins.", window, cx)
            });
        });
    });
    click(cx, "decision-author-submit");
    let expected = AnswerChange::new(
        AnswerTarget::RequestChanges,
        "Restore the margins.",
        None,
        "The margins moved.",
    )
    .unwrap();
    assert_eq!(*sent.lock().unwrap(), [(None, expected)]);
    assert!(!has(cx, "decision-author-dialog"));
}

#[gpui_kit::test]
fn a_refused_approval_on_an_unchanged_decision_keeps_the_answer(cx: &mut TestAppContext) {
    let (board, cx) = mount_no_frame(cx);
    change_answer_on(&board, answered(DecisionStatus::Rejected, false), cx);
    let sent = record(
        &board,
        || Err(Problem::Write(DecisionWriteError::Conflict)),
        cx,
    );
    choose(
        &board,
        "accept:approve-document",
        "Revision 3 is right.",
        cx,
    );
    click(cx, "decision-author-submit");
    assert_eq!(sent.lock().unwrap().len(), 1);
    assert!(phase_is(&board, cx, |phase| matches!(
        phase,
        Phase::Failed(Problem::AnswerDeclined)
    )));
    assert!(
        !has(cx, "decision-use-current"),
        "the version was not the problem"
    );
    click(cx, "decision-author-submit");
    assert_eq!(sent.lock().unwrap().len(), 2, "the person may try again");
}
