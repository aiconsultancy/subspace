mod lifecycle;

use gpui_kit::{Entity, TestAppContext, VisualTestContext};
use serde_json::json;
use subspace_api_client::issue_evidence::{
    MAX_ISSUE_EVIDENCE_IMAGE_BYTES, MAX_ISSUE_EVIDENCE_IMAGES,
};

use super::super::{EDIT, entry, open_with_row};
use super::{
    ADD, EvidenceFixture, ISSUE, PNG, SUBMIT, click, fields, fixture, has, has_count, open, paste,
    pick_paths, picker_paths, settle_board, wait_for_evidence,
};
use crate::{Issues, issue_evidence::EvidenceNotice};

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
fn an_uppercase_issue_id_in_a_list_read_keeps_failed_uploads_and_their_slots(
    cx: &mut TestAppContext,
) {
    let (api, state) = fixture(EvidenceFixture {
        upload_refused: Some(503),
        ..Default::default()
    });
    let (board, cx) = open(&api, cx);
    wait_for_evidence(&board, cx);
    crate::tests::click_detail_control(&board, cx, ADD);
    fields(&board, cx, "Screenshots", "Fixture note");
    paste(cx);
    click(cx, SUBMIT);
    settle_board(&board, cx, |board| {
        board.issue_evidence.writes.uploads.stopped(ISSUE).count() == 1
    });
    wait_for_evidence(&board, cx);

    let uppercase = ISSUE.to_uppercase();
    state.lock().unwrap().row.as_mut().unwrap()["issueId"] = json!(uppercase);
    board.update(cx, |board, cx| board.read_issue_evidence(cx));
    wait_for_evidence(&board, cx);
    cx.update(|_, cx| {
        assert_eq!(
            board
                .read(cx)
                .issue_evidence_entry("entry-a")
                .unwrap()
                .data
                .issue_id,
            uppercase
        );
    });
    assert!(has(cx, "issue-evidence-retry-upload:0"));
    assert!(has(cx, "issue-evidence-dismiss-upload:0"));

    crate::tests::click_detail_control(&board, cx, EDIT);
    let directory = tempfile::tempdir().unwrap();
    pick_paths(
        cx,
        picker_paths(directory.path(), MAX_ISSUE_EVIDENCE_IMAGES, false),
    );
    cx.update(|_, cx| {
        let dialog = board
            .read(cx)
            .issue_evidence
            .writes
            .dialog
            .as_ref()
            .unwrap();
        let draft = dialog.form.draft().unwrap();
        assert_eq!(draft.screenshots.len(), MAX_ISSUE_EVIDENCE_IMAGES - 1);
        assert_eq!(
            draft.refusal.as_deref(),
            Some("Keep at most 12 screenshots per evidence entry.")
        );
    });
}

#[gpui_kit::test]
fn screenshot_budget_includes_paused_uploads_from_another_issue(cx: &mut TestAppContext) {
    let (_api, board, cx) = open_with_row(cx, entry("entry-a", "Saved title", &[], 0));
    let directory = tempfile::tempdir().unwrap();
    let path = large_screenshot(directory.path());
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
                10
            );
            assert!(
                board
                    .issue_evidence
                    .writes
                    .uploads
                    .sending(ISSUE, "entry-a")
            );
        })
    });
    settle_board(&board, cx, |board| {
        board.issue_evidence_count().is_some()
            && board.issue_evidence.writes.uploads.stopped(ISSUE).count() == 11
    });
    wait_for_evidence(&board, cx);
    crate::tests::click_detail_control(&board, cx, ADD);
    pick_paths(cx, vec![path]);
    paste(cx);
    assert_one_staged(
        &board,
        cx,
        Some("Too many screenshots are waiting. Retry or dismiss some first."),
    );
    pick_paths(
        cx,
        picker_paths(directory.path(), MAX_ISSUE_EVIDENCE_IMAGES, false),
    );
    assert_one_staged(
        &board,
        cx,
        Some("Keep at most 12 screenshots per evidence entry."),
    );
}

#[gpui_kit::test]
fn a_missing_issue_releases_failed_uploads_before_intake_on_another_issue(cx: &mut TestAppContext) {
    let (api, state) = fixture(EvidenceFixture {
        upload_refused: Some(503),
        ..Default::default()
    });
    let (board, cx) = open(&api, cx);
    wait_for_evidence(&board, cx);
    crate::tests::click_detail_control(&board, cx, ADD);
    fields(&board, cx, "Screenshots", "Fixture note");
    let directory = tempfile::tempdir().unwrap();
    let path = large_screenshot(directory.path());
    pick_paths(cx, vec![path; MAX_ISSUE_EVIDENCE_IMAGES]);
    click(cx, SUBMIT);
    settle_board(&board, cx, |board| {
        board.issue_evidence.writes.uploads.stopped(ISSUE).count() == MAX_ISSUE_EVIDENCE_IMAGES
    });
    wait_for_evidence(&board, cx);
    assert!(has(cx, "issue-evidence-retry-upload:0"));

    state.lock().unwrap().issue_missing = true;
    board.update(cx, |board, cx| board.read_issue_evidence(cx));
    settle_board(&board, cx, |board| {
        board.issue_view.issue_evidence.notice == EvidenceNotice::Missing
    });
    cx.update(|_, cx| {
        assert_eq!(
            board
                .read(cx)
                .issue_evidence
                .writes
                .uploads
                .count(ISSUE, "entry-a"),
            0
        );
    });
    board.update(cx, |board, cx| board.open_detail("SUB-2".into(), cx));
    settle_board(&board, cx, |board| board.issue_evidence_count().is_some());
    wait_for_evidence(&board, cx);
    crate::tests::click_detail_control(&board, cx, ADD);
    paste(cx);
    assert_one_staged(&board, cx, None);
}

// qual:test_helper
fn assert_one_staged(board: &Entity<Issues>, cx: &mut VisualTestContext, refusal: Option<&str>) {
    cx.update(|_, cx| {
        let dialog = board
            .read(cx)
            .issue_evidence
            .writes
            .dialog
            .as_ref()
            .unwrap();
        let draft = dialog.form.draft().unwrap();
        assert_eq!(draft.screenshots.len(), 1);
        assert_eq!(draft.refusal.as_deref(), refusal);
    });
}

fn large_screenshot(directory: &std::path::Path) -> std::path::PathBuf {
    let limit = MAX_ISSUE_EVIDENCE_IMAGE_BYTES;
    let (png, end) = PNG.split_at(PNG.len() - 12);
    let data_size = u32::try_from(limit - PNG.len() - 12).unwrap();
    let mut image = png.to_vec();
    image.extend(data_size.to_be_bytes());
    let chunk = image.len();
    image.extend(b"prVt");
    image.resize(limit - 4 - end.len(), 0);
    image.extend(crc32fast::hash(&image[chunk..]).to_be_bytes());
    image.extend(end);
    let path = directory.join("large.png");
    std::fs::write(&path, image).unwrap();
    path
}
