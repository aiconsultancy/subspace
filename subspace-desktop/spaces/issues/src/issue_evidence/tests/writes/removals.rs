use gpui_kit::TestAppContext;

use super::{
    SUBMIT, click, entry,
    fixture::{EvidenceFixture, PNG, fixture},
    has_count, open, wait_for_evidence,
};
use crate::{
    issue_evidence::dialog::{IssueEvidenceForm, Submission},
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
fn removal_from_an_inactive_scope_keeps_the_local_entry(cx: &mut TestAppContext) {
    let (api, _) = fixture(EvidenceFixture {
        row: Some(entry("entry-a", "Keep this evidence", &[], 0)),
        ..Default::default()
    });
    let (board, cx) = open(&api, cx);
    wait_for_evidence(&board, cx);
    cx.update(|window, cx| {
        board.update(cx, |board, cx| {
            board.open_issue_evidence_removal("entry-a", None, window, cx);
            board.submit_issue_evidence(window, cx);
            assert!(
                board.issue_evidence.writes.dialog.as_ref().unwrap().phase == Submission::Saving
            );
            board.issue_evidence.writes.retire_visit_for_test();
        });
    });
    settle_board(&board, cx, |board| {
        board
            .issue_evidence
            .writes
            .dialog
            .as_ref()
            .is_none_or(|dialog| dialog.phase != Submission::Saving)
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
                .is_some_and(|dialog| dialog.phase == Submission::Ready)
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
        assert!(dialog.phase == Submission::Ready);
        assert!(matches!(
            &dialog.form,
            IssueEvidenceForm::RemoveEntry { name, version: 2, .. } if name == "Another person's change"
        ));
    });
    click(cx, SUBMIT);
    has_count(&board, cx, 0);
}
