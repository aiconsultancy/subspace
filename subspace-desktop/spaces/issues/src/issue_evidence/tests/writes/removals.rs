use gpui_kit::TestAppContext;

use super::{
    SUBMIT, click, entry,
    fixture::{EvidenceFixture, PNG, fixture},
    has_count, open, wait_for_evidence,
};
use crate::{
    issue_evidence::{
        EvidenceNotice,
        dialog::{IssueEvidenceForm, Submission},
    },
    tests::{has, offline::settle_board, render},
};

#[gpui_kit::test]
fn removing_a_screenshot_and_entry_confirms_and_moves_focus(cx: &mut TestAppContext) {
    let row = entry(
        "entry-a",
        "Playback",
        &["screenshot-1", "screenshot-2"],
        PNG.len(),
    );
    let (api, _) = fixture(EvidenceFixture {
        row: Some(row),
        ..Default::default()
    });
    let (board, cx) = open(&api, cx);
    wait_for_evidence(&board, cx);
    crate::tests::click_detail_control(&board, cx, "issue-evidence-remove-image:screenshot-1");
    assert!(has(cx, "issue-evidence-dialog"));
    click(cx, SUBMIT);
    settle_board(&board, cx, |b| {
        b.issue_evidence_images("entry-a")
            .is_some_and(|images| images.len() == 1)
    });
    render(cx);
    assert!(cx.update(|window, cx| {
        board
            .read(cx)
            .issue_evidence_entry("entry-a")
            .unwrap()
            .image_actions["screenshot-2"]
            .is_focused(window)
    }));
    crate::tests::click_detail_control(&board, cx, "issue-evidence-remove:entry-a");
    assert!(has(cx, "issue-evidence-dialog"));
    click(cx, SUBMIT);
    has_count(&board, cx, 0);
    assert!(cx.update(|window, cx| {
        board
            .read(cx)
            .issue_evidence
            .writes
            .add_focus
            .is_focused(window)
    }));
}

#[gpui_kit::test]
fn cancel_does_not_restore_focus_to_a_screenshot_removed_elsewhere(cx: &mut TestAppContext) {
    let (api, state) = fixture(EvidenceFixture {
        row: Some(entry("entry-a", "Playback", &["screenshot-1"], PNG.len())),
        ..Default::default()
    });
    let (board, cx) = open(&api, cx);
    wait_for_evidence(&board, cx);
    crate::tests::click_detail_control(&board, cx, "issue-evidence-remove-image:screenshot-1");
    state.lock().unwrap().row.as_mut().unwrap()["media"] = serde_json::json!([]);
    board.update(cx, |board, cx| board.read_issue_evidence(cx));
    settle_board(&board, cx, |board| {
        board.issue_evidence_images("entry-a").unwrap().is_empty()
    });
    click(cx, "issue-evidence-cancel");
    assert!(cx.update(|window, cx| {
        board
            .read(cx)
            .issue_evidence
            .writes
            .add_focus
            .is_focused(window)
    }));
}

#[gpui_kit::test]
fn removal_from_an_inactive_scope_keeps_the_local_entry(cx: &mut TestAppContext) {
    let (api, board, cx) = super::open_with_row(cx, entry("entry-a", "Keep this evidence", &[], 0));
    cx.update(|window, cx| {
        board.update(cx, |board, cx| {
            board.open_issue_evidence_removal("entry-a", None, window, cx);
            board.submit_issue_evidence(window, cx);
            assert!(matches!(
                board.issue_evidence.writes.dialog.as_ref().unwrap().phase,
                Submission::Saving
            ));
            board.issue_evidence.writes.retire_visit_for_test();
        });
    });
    settle_board(&board, cx, |board| {
        board
            .issue_evidence
            .writes
            .dialog
            .as_ref()
            .is_none_or(|dialog| !matches!(dialog.phase, Submission::Saving))
    });
    cx.update(|_, cx| {
        let board = board.read(cx);
        assert_eq!(board.issue_evidence_count(), Some(1));
        assert!(
            board
                .issue_evidence
                .writes
                .dialog
                .as_ref()
                .is_some_and(|dialog| matches!(dialog.phase, Submission::Ready))
        );
    });
    assert!(
        api.mock
            .requests()
            .iter()
            .all(|request| request.method != "POST")
    );
}

#[gpui_kit::test]
fn a_server_404_removes_the_local_entry_even_if_the_refresh_fails(cx: &mut TestAppContext) {
    let (api, _) = fixture(EvidenceFixture {
        row: Some(entry("entry-a", "Already gone", &[], 0)),
        missing_removal: true,
        ..Default::default()
    });
    let (board, cx) = open(&api, cx);
    wait_for_evidence(&board, cx);
    crate::tests::click_detail_control(&board, cx, "issue-evidence-remove:entry-a");
    click(cx, SUBMIT);
    has_count(&board, cx, 0);
    wait_for_evidence(&board, cx);
    assert!(!has(cx, "issue-evidence-entry:entry-a"));
}

#[gpui_kit::test]
fn an_image_404_hides_the_screenshot_until_a_newer_snapshot_arrives(cx: &mut TestAppContext) {
    let (api, state) = fixture(EvidenceFixture {
        row: Some(entry(
            "entry-a",
            "Already gone",
            &["screenshot-1"],
            PNG.len(),
        )),
        missing_image_removal: true,
        ..Default::default()
    });
    let (board, cx) = open(&api, cx);
    wait_for_evidence(&board, cx);
    crate::tests::click_detail_control(&board, cx, "issue-evidence-remove-image:screenshot-1");
    click(cx, SUBMIT);
    settle_board(&board, cx, |board| {
        board.issue_view.issue_evidence.notice == EvidenceNotice::Failed
    });
    assert!(!has(cx, "issue-evidence-dialog"));
    assert!(!has(cx, "issue-evidence-image-open:screenshot-1"));

    // A snapshot at the same revision cannot undo a confirmed removal.
    state.lock().unwrap().read_failed = false;
    board.update(cx, |board, cx| board.read_issue_evidence(cx));
    wait_for_evidence(&board, cx);
    assert!(!has(cx, "issue-evidence-image-open:screenshot-1"));

    {
        let mut state = state.lock().unwrap();
        let row = state.row.as_mut().unwrap();
        row["media"] = serde_json::json!([]);
        row["mediaRevision"] = serde_json::json!(2);
    }
    board.update(cx, |board, cx| board.read_issue_evidence(cx));
    wait_for_evidence(&board, cx);
    cx.update(|_, cx| {
        let row = board.read(cx).issue_evidence_entry("entry-a").unwrap();
        assert_eq!(row.data.media_revision, 2);
        assert!(row.confirmed_absent_images.is_empty());
    });
}

#[gpui_kit::test]
fn a_removal_conflict_shows_the_current_title_and_retries_with_the_current_version(
    cx: &mut TestAppContext,
) {
    let (api, _) = fixture(EvidenceFixture {
        row: Some(entry("entry-a", "Old title", &[], 0)),
        conflict: true,
        ..Default::default()
    });
    let (board, cx) = open(&api, cx);
    wait_for_evidence(&board, cx);
    crate::tests::click_detail_control(&board, cx, "issue-evidence-remove:entry-a");
    click(cx, SUBMIT);
    settle_board(&board, cx, |board| {
        board
            .issue_evidence_entry("entry-a")
            .is_some_and(|entry| entry.data.version == 2)
    });
    render(cx);
    cx.update(|_, cx| {
        let dialog = board.read(cx).issue_evidence.writes.dialog.as_ref().unwrap();
        assert!(matches!(dialog.phase, Submission::Ready));
        assert!(matches!(
            &dialog.form,
            IssueEvidenceForm::RemoveEntry { name, version: 2, .. } if name == "Another person's change"
        ));
    });
    click(cx, SUBMIT);
    has_count(&board, cx, 0);
}

#[gpui_kit::test]
fn removal_focus_skips_a_screenshot_action_hidden_by_the_write_reply(cx: &mut TestAppContext) {
    let (api, state) = fixture(EvidenceFixture {
        row: Some(entry(
            "entry-a",
            "Playback",
            &["screenshot-1", "screenshot-2"],
            PNG.len(),
        )),
        ..Default::default()
    });
    let (board, cx) = open(&api, cx);
    wait_for_evidence(&board, cx);
    crate::tests::click_detail_control(&board, cx, "issue-evidence-remove-image:screenshot-1");
    state.lock().unwrap().row.as_mut().unwrap()["canEdit"] = serde_json::json!(false);
    click(cx, SUBMIT);
    settle_board(&board, cx, |board| !board.issue_evidence_dialog_open());
    render(cx);
    assert!(!has(cx, "issue-evidence-remove-image:screenshot-2"));
    assert!(cx.update(|window, cx| {
        board
            .read(cx)
            .issue_evidence
            .writes
            .add_focus
            .is_focused(window)
    }));
}
