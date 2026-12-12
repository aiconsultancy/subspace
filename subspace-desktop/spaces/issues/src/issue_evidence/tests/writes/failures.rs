use gpui_kit::TestAppContext;
use subspace_api_client::hub::IssueStatus;

use super::fixture::{EvidenceFixture, ISSUE, fixture};
use super::{ADD, EDIT, SUBMIT, click, entry, fields, has_count, open, wait_for_evidence};
use crate::{
    issue_evidence::dialog::Submission,
    tests::{click_detail_control, has, offline::settle_board, press, render},
};

#[gpui_kit::test]
fn an_unsupported_write_keeps_the_draft_and_hides_write_actions_after_cancel(
    cx: &mut TestAppContext,
) {
    let (api, _) = fixture(EvidenceFixture {
        row: Some(entry("entry-a", "Readable", &[], 0)),
        write_refused: Some(405),
        ..Default::default()
    });
    let (board, cx) = open(&api, cx);
    wait_for_evidence(&board, cx);
    click_detail_control(&board, cx, ADD);
    fields(&board, cx, "Refused", "Fixture note");
    click(cx, SUBMIT);
    cx.update(|_, cx| {
        let dialog = board
            .read(cx)
            .issue_evidence
            .writes
            .dialog
            .as_ref()
            .unwrap();
        assert!(dialog.blocked());
        assert_eq!(
            dialog.notice.as_deref(),
            Some("This server does not accept evidence changes.")
        );
        let draft = dialog.form.draft().unwrap();
        assert_eq!(draft.title.read(cx).value().as_ref(), "Refused");
        assert_eq!(draft.note.read(cx).value().as_ref(), "Fixture note");
    });
    click(cx, "issue-evidence-cancel");
    has_count(&board, cx, 1);
    assert!(has(cx, "issue-evidence-entry:entry-a"));
    assert!(!has(cx, ADD));
    assert!(!has(cx, EDIT));
}

#[gpui_kit::test]
fn an_edit_problem_404_keeps_the_unavailable_dialog_and_refreshes_the_list(
    cx: &mut TestAppContext,
) {
    let (api, _) = fixture(EvidenceFixture {
        row: Some(entry("entry-a", "Gone", &[], 0)),
        missing_edit: true,
        ..Default::default()
    });
    let (board, cx) = open(&api, cx);
    wait_for_evidence(&board, cx);
    click_detail_control(&board, cx, EDIT);
    fields(&board, cx, "Changed", "Fixture note");
    click(cx, SUBMIT);
    settle_board(&board, cx, |board| board.issue_evidence_count() == Some(0));
    cx.update(|_, cx| {
        let dialog = board
            .read(cx)
            .issue_evidence
            .writes
            .dialog
            .as_ref()
            .unwrap();
        assert!(dialog.phase == Submission::Unavailable);
        assert_eq!(
            dialog.notice.as_deref(),
            Some("This evidence entry is no longer available.")
        );
    });
}

#[gpui_kit::test]
fn a_lost_add_reply_keeps_the_draft_and_checks_evidence(cx: &mut TestAppContext) {
    let (api, _) = fixture(EvidenceFixture {
        drop_add_reply: true,
        ..Default::default()
    });
    let (board, cx) = open(&api, cx);
    wait_for_evidence(&board, cx);
    click_detail_control(&board, cx, ADD);
    fields(&board, cx, "Playback", "Fixture note");
    click(cx, SUBMIT);
    settle_board(&board, cx, |board| board.issue_evidence_count() == Some(1));
    cx.update(|_, cx| {
        let dialog = board
            .read(cx)
            .issue_evidence
            .writes
            .dialog
            .as_ref()
            .unwrap();
        assert_eq!(
            dialog.notice.as_deref(),
            Some("The entry may have been saved. Check Evidence before saving again.")
        );
        assert_eq!(
            dialog.form.draft().unwrap().title.read(cx).value().as_ref(),
            "Playback"
        );
    });
    let requests = api.mock.requests();
    assert_eq!(
        requests
            .iter()
            .filter(|request| request.method == "POST")
            .count(),
        1
    );
}

#[gpui_kit::test]
fn opening_a_missing_issue_retires_a_saving_dialog_and_escape_goes_back(cx: &mut TestAppContext) {
    let (api, _) = fixture(EvidenceFixture {
        row: Some(entry("entry-a", "Keep this evidence", &[], 0)),
        ..Default::default()
    });
    let (board, cx) = open(&api, cx);
    wait_for_evidence(&board, cx);
    click_detail_control(&board, cx, ADD);
    fields(&board, cx, "Pending", "Fixture note");
    cx.update(|window, cx| {
        board.update(cx, |board, cx| {
            board.read_issue_evidence(cx);
            let visit = board.issue_evidence_scope().unwrap();
            board.submit_issue_evidence(window, cx);
            assert!(
                board.issue_evidence.writes.dialog.as_ref().unwrap().phase == Submission::Saving
            );
            board.open_detail("SUB-404".into(), cx);
            assert!(!visit.active());
        })
    });
    settle_board(&board, cx, |board| {
        board
            .issue_view
            .snapshot
            .as_ref()
            .is_some_and(|issue| *issue.status() == IssueStatus::Unavailable)
    });
    render(cx);
    assert!(!has(cx, "issue-evidence-dialog"));
    cx.update(|_, cx| {
        let board = board.read(cx);
        assert!(!board.evidence_pending());
        assert_eq!(board.issue_evidence.cache.rows(ISSUE).unwrap().len(), 1);
    });
    press(cx, "escape");
    assert!(!has(cx, "issues-detail-unavailable"));
}
