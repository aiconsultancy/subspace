use gpui_kit::TestAppContext;
use subspace_api_client::hub::IssueStatus;

use super::fixture::{EvidenceFixture, ISSUE, fixture};
use super::{ADD, EDIT, SUBMIT, click, entry, fields, has_count, open, wait_for_evidence};
use crate::{
    issue_evidence::dialog::Submission,
    tests::{click_detail_control, has, label, offline::settle_board, press, render},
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
    click(cx, "issue-evidence-cancel");
    cx.update(|window, cx| {
        assert!(
            board
                .read(cx)
                .issue_evidence
                .writes
                .add_focus
                .is_focused(window)
        );
    });
}

#[gpui_kit::test]
fn a_lost_add_reply_keeps_the_draft_and_checks_evidence(cx: &mut TestAppContext) {
    let response = EvidenceFixture {
        drop_add_reply: true,
        ..Default::default()
    };
    assert_eq!(uncertain_add_requests(cx, response), 1);
}

#[gpui_kit::test]
fn a_malformed_created_reply_keeps_the_draft_and_checks_evidence(cx: &mut TestAppContext) {
    let response = EvidenceFixture {
        malformed_add_reply: true,
        ..Default::default()
    };
    assert_eq!(uncertain_add_requests(cx, response), 1);
}

// qual:test_helper
fn uncertain_add_requests(cx: &mut TestAppContext, response: EvidenceFixture) -> usize {
    let (api, _) = fixture(response);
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
    api.mock
        .requests()
        .iter()
        .filter(|request| request.method == "POST")
        .count()
}

#[gpui_kit::test]
fn an_offline_conflict_reloads_the_issue_and_keeps_the_draft(cx: &mut TestAppContext) {
    const RELOAD: &str = "issue-evidence-reload-version";
    let (api, state) = fixture(EvidenceFixture {
        row: Some(entry("entry-a", "Saved title", &[], 0)),
        conflict: true,
        ..Default::default()
    });
    let (board, cx) = open(&api, cx);
    wait_for_evidence(&board, cx);
    click_detail_control(&board, cx, EDIT);
    fields(&board, cx, "My changed title", "Keep this note.");
    state.lock().unwrap().read_failed = true;
    click(cx, SUBMIT);
    assert_eq!(label(cx, RELOAD).as_deref(), Some("Retry refresh"));

    state.lock().unwrap().issue_offline = true;
    board.update(cx, |board, cx| board.reload_detail(cx));
    settle_board(&board, cx, |board| board.issue_evidence_offline());
    wait_for_evidence(&board, cx);
    assert_eq!(label(cx, RELOAD).as_deref(), Some("Reload issue"));
    let before = api.mock.requests().len();
    {
        let mut state = state.lock().unwrap();
        state.issue_offline = false;
        state.read_failed = false;
    }
    click(cx, RELOAD);
    settle_board(&board, cx, |board| {
        board
            .issue_view
            .snapshot
            .as_ref()
            .is_some_and(|issue| *issue.status() == IssueStatus::Loaded)
            && board
                .issue_evidence_entry("entry-a")
                .is_some_and(|row| row.data.version == 2)
    });
    wait_for_evidence(&board, cx);
    cx.update(|_, cx| {
        let dialog = board
            .read(cx)
            .issue_evidence
            .writes
            .dialog
            .as_ref()
            .unwrap();
        assert!(!dialog.blocked());
        let draft = dialog.form.draft().unwrap();
        assert_eq!(draft.title.read(cx).value().as_ref(), "My changed title");
        assert_eq!(draft.note.read(cx).value().as_ref(), "Keep this note.");
    });
    assert!(
        api.mock.requests()[before..]
            .iter()
            .any(|r| r.path == "/api/v1/issues/SUB-1")
    );
    click(cx, SUBMIT);
    has_count(&board, cx, 1);
}

#[gpui_kit::test]
fn an_uppercase_issue_id_in_a_save_reply_updates_the_cached_row(cx: &mut TestAppContext) {
    let (api, state) = fixture(EvidenceFixture {
        uppercase_add_reply: true,
        ..Default::default()
    });
    let (board, cx) = open(&api, cx);
    wait_for_evidence(&board, cx);
    click_detail_control(&board, cx, ADD);
    fields(&board, cx, "Playback", "Fixture note");
    state.lock().unwrap().read_failed = true;
    click(cx, SUBMIT);
    wait_for_evidence(&board, cx);
    cx.update(|_, cx| {
        let board = board.read(cx);
        assert_eq!(
            board.issue_evidence_entry("entry-a").unwrap().data.issue_id,
            ISSUE.to_uppercase()
        );
        assert_eq!(board.issue_evidence.cache.write_sequence(ISSUE), 1);
    });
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
