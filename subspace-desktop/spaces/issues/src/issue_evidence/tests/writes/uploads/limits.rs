use gpui_kit::TestAppContext;

use super::super::{EDIT, entry, open_with_row};
use super::{
    ADD, EvidenceFixture, ISSUE, PNG, SUBMIT, click, fields, fixture, has, has_count, open, paste,
    pick_paths, settle_board, wait_for_evidence,
};

#[gpui_kit::test]
fn unsupported_image_uploads_can_be_dismissed_without_a_request(cx: &mut TestAppContext) {
    let (api, _) = fixture(EvidenceFixture {
        upload_refused: Some(501),
        ..Default::default()
    });
    let (board, cx) = open(&api, cx);
    wait_for_evidence(&board, cx);
    crate::tests::click_detail_control(&board, cx, ADD);
    fields(&board, cx, "Screenshot", "Fixture note");
    paste(cx);
    click(cx, SUBMIT);
    has_count(&board, cx, 1);
    wait_for_evidence(&board, cx);
    assert!(!has(cx, ADD));
    assert!(!has(cx, "issue-evidence-retry-upload:0"));
    assert!(has(cx, "issue-evidence-dismiss-upload:0"));
    cx.update(|_, cx| {
        let commands = board.read(cx).issue_evidence_commands();
        assert!(
            commands
                .iter()
                .any(|command| command.label.as_ref() == "Dismiss evidence screenshot upload…")
        );
        assert!(
            !commands
                .iter()
                .any(|command| command.label.as_ref() == "Retry evidence screenshot upload…")
        );
    });
    crate::tests::click_detail_control(&board, cx, "issue-evidence-dismiss-upload:0");
    assert!(!has(cx, "issue-evidence-dismiss-upload:0"));
    assert_eq!(
        api.mock
            .requests()
            .iter()
            .filter(|request| request.method == "POST")
            .count(),
        2
    );
}

#[gpui_kit::test]
fn disabling_writes_leaves_an_upload_in_flight(cx: &mut TestAppContext) {
    let (_api, board, cx) = open_with_row(cx, entry("entry-a", "Saved title", &[], 0));
    crate::tests::click_detail_control(&board, cx, EDIT);
    paste(cx);
    cx.update(|_, cx| {
        board.update(cx, |board, cx| {
            let dialog = board.issue_evidence.writes.dialog.as_mut().unwrap();
            let draft = dialog.form.draft_mut().unwrap();
            let screenshots = std::mem::take(&mut draft.screenshots);
            board.queue_issue_evidence_screenshots(ISSUE, "entry-a", screenshots, cx);
            board.mark_issue_evidence_writes_unavailable();
            assert!(
                board
                    .issue_evidence
                    .writes
                    .uploads
                    .sending(ISSUE, "entry-a")
            );
            assert_eq!(
                board.issue_evidence.writes.uploads.stopped(ISSUE).count(),
                0
            );
        });
    });
    settle_board(&board, cx, |board| {
        board
            .issue_evidence_images("entry-a")
            .is_some_and(|images| images.len() == 1)
    });
}

#[gpui_kit::test]
fn screenshot_budget_includes_paused_uploads_from_another_issue(cx: &mut TestAppContext) {
    const IMAGE_LIMIT: u64 = 10 * 1024 * 1024;
    let (_api, board, cx) = open_with_row(cx, entry("entry-a", "Saved title", &[], 0));
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("large.png");
    std::fs::write(&path, PNG).unwrap();
    std::fs::OpenOptions::new()
        .write(true)
        .open(&path)
        .unwrap()
        .set_len(IMAGE_LIMIT)
        .unwrap();
    crate::tests::click_detail_control(&board, cx, EDIT);
    pick_paths(cx, vec![path.clone(); 11]);
    cx.update(|_, cx| {
        board.update(cx, |board, cx| {
            let dialog = board.issue_evidence.writes.dialog.as_mut().unwrap();
            let draft = dialog.form.draft_mut().unwrap();
            let screenshots = std::mem::take(&mut draft.screenshots);
            assert_eq!(screenshots.len(), 11);
            board.queue_issue_evidence_screenshots(ISSUE, "entry-a", screenshots, cx);
            board.open_detail("SUB-2".into(), cx);
            assert_eq!(
                board.issue_evidence.writes.uploads.stopped(ISSUE).count(),
                11
            );
        })
    });
    settle_board(&board, cx, |board| board.issue_evidence_count().is_some());
    wait_for_evidence(&board, cx);
    crate::tests::click_detail_control(&board, cx, ADD);
    pick_paths(cx, vec![path]);
    paste(cx);
    cx.update(|_, cx| {
        let draft = board
            .read(cx)
            .issue_evidence
            .writes
            .dialog
            .as_ref()
            .unwrap()
            .form
            .draft()
            .unwrap();
        assert_eq!(draft.screenshots.len(), 1);
        assert_eq!(
            draft.refusal.as_deref(),
            Some("Too many screenshots are waiting. Retry or dismiss some first.")
        );
    });
}
