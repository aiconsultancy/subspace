mod limits;
use gpui_kit::{
    ClipboardItem, Entity, Image, ImageFormat, TestAppContext, VisualTestContext,
    component::input::Paste,
};

use super::{
    ADD, SUBMIT, click, fields,
    fixture::{EvidenceFixture, ISSUE, PATH, PNG, fixture},
    has_count, open, wait_for_evidence,
};
use crate::{
    Issues,
    tests::{has, label, offline::settle_board, render},
};

pub(super) fn paste(cx: &mut VisualTestContext) {
    cx.update(|_, cx| {
        cx.write_to_clipboard(ClipboardItem::new_image(&Image::from_bytes(
            ImageFormat::Png,
            PNG.to_vec(),
        )))
    });
    cx.dispatch_action(Paste);
    render(cx);
}

#[gpui_kit::test]
fn an_upload_snapshot_replaces_a_concurrently_removed_screenshot(cx: &mut TestAppContext) {
    let (api, remote) = fixture(EvidenceFixture {
        row: Some(super::entry("entry-a", "Playback", &["removed"], PNG.len())),
        ..Default::default()
    });
    let (board, cx) = open(&api, cx);
    wait_for_evidence(&board, cx);
    crate::tests::click_detail_control(&board, cx, super::EDIT);
    paste(cx);
    {
        let mut state = remote.lock().unwrap();
        let row = state.row.as_mut().unwrap();
        row["media"] = serde_json::json!([]);
        row["mediaRevision"] = serde_json::json!(2);
        // Only the upload reply can tell the cache about the removal.
        state.read_failed = true;
    }

    click(cx, SUBMIT);
    settle_board(&board, cx, |board| {
        board
            .issue_evidence_entry("entry-a")
            .unwrap()
            .data
            .media_revision
            == 3
    });
    cx.update(|_, cx| {
        let screenshots = board.read(cx).issue_evidence_images("entry-a").unwrap();
        assert_eq!(screenshots.len(), 1);
        assert_eq!(screenshots[0].media.file_name, "pasted-image.png");
    });
}

#[gpui_kit::test]
fn picker_refuses_a_document_and_uploads_two_screenshots_to_the_entry(cx: &mut TestAppContext) {
    assert_eq!(pick_screenshot_batch(cx, 2, true), 1);
}

#[gpui_kit::test]
fn twelve_screenshots_refresh_evidence_once_after_upload(cx: &mut TestAppContext) {
    use subspace_api_client::issue_evidence::MAX_ISSUE_EVIDENCE_IMAGES as CAPACITY;

    assert_eq!(pick_screenshot_batch(cx, CAPACITY, false), 1);
}

// qual:test_helper
fn pick_screenshot_batch(cx: &mut TestAppContext, count: usize, include_document: bool) -> usize {
    let (api, state) = fixture(EvidenceFixture::default());
    let (board, cx) = open(&api, cx);
    wait_for_evidence(&board, cx);
    crate::tests::click_detail_control(&board, cx, ADD);
    fields(&board, cx, "Playback captures", "");
    let dir = tempfile::tempdir().unwrap();
    let paths = picker_paths(dir.path(), count, include_document);
    let count_reads = || {
        api.mock
            .requests()
            .iter()
            .filter(|request| {
                request.method == "GET" && request.path.split('?').next() == Some(super::PATH)
            })
            .count()
    };
    let initial_reads = count_reads();
    click(cx, "issue-evidence-pick-screenshots");
    cx.simulate_path_prompt_response(|options| {
        assert!(options.multiple);
        Some(paths)
    });
    cx.run_until_parked();
    render(cx);
    assert_eq!(
        has(cx, "plain-menu-Name(\"issue-evidence-image-refusal\")"),
        include_document
    );
    click(cx, SUBMIT);
    settle_board(&board, cx, |board| {
        board
            .issue_evidence_images("entry-a")
            .is_some_and(|images| images.len() == count)
    });
    wait_for_evidence(&board, cx);
    assert_eq!(
        state.lock().unwrap().row.as_ref().unwrap()["media"]
            .as_array()
            .unwrap()
            .len(),
        count
    );
    for request in api
        .mock
        .requests()
        .iter()
        .filter(|r| r.method == "POST")
        .skip(1)
    {
        assert_eq!(request.path, format!("{PATH}/entry-a/images"));
    }
    count_reads() - initial_reads
}

fn picker_paths(
    dir: &std::path::Path,
    count: usize,
    include_document: bool,
) -> Vec<std::path::PathBuf> {
    let mut paths = Vec::new();
    if include_document {
        let document = dir.join("fixture.txt");
        std::fs::write(&document, b"fixture").unwrap();
        paths.push(document);
    }
    for index in 0..count {
        let path = dir.join(format!("screenshot-{index}.png"));
        std::fs::write(&path, PNG).unwrap();
        paths.push(path);
    }
    paths
}

#[gpui_kit::test]
fn paste_targets_the_open_dialog_and_retry_keeps_images_out_of_attachments(
    cx: &mut TestAppContext,
) {
    let (api, state) = fixture(EvidenceFixture {
        drop_upload_reply: true,
        ..Default::default()
    });
    let (board, cx) = open(&api, cx);
    wait_for_evidence(&board, cx);
    crate::tests::click_detail_control(&board, cx, ADD);
    fields(&board, cx, "Pasted capture", "");
    paste(cx);
    assert_eq!(
        label(cx, "issue-evidence-discard-draft:0").as_deref(),
        Some("Remove pasted-image.png from the draft")
    );
    click(cx, SUBMIT);
    has_count(&board, cx, 1);
    wait_for_evidence(&board, cx);
    assert_eq!(
        label(cx, "issue-evidence-retry-upload:0").as_deref(),
        Some("Retry upload of pasted-image.png")
    );
    assert_eq!(
        label(cx, "issue-evidence-dismiss-upload:0").as_deref(),
        Some("Dismiss upload of pasted-image.png")
    );
    crate::tests::click_detail_control(&board, cx, "issue-evidence-retry-upload:0");
    settle_board(&board, cx, |board| {
        board
            .issue_evidence_images("entry-a")
            .is_some_and(|images| images.len() == 1)
    });
    render(cx);
    assert_media_separation(&board, cx);
    assert_retried_with_the_original_key(&api);
    cx.update(|_, cx| board.read(cx).issue_view.scroll.scroll_to_bottom());
    click(cx, "issue-comment-start");
    paste(cx);
    settle_board(&board, cx, |b| {
        b.hub
            .as_ref()
            .unwrap()
            .comment_draft(ISSUE, None)
            .is_some_and(|draft| draft.attachments().len() == 1)
    });
    assert_eq!(
        state.lock().unwrap().row.as_ref().unwrap()["media"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert!(
        api.mock
            .requests()
            .iter()
            .all(|r| r.method != "POST" || !r.path.ends_with("/attachments"))
    );
}

// qual:test_helper
fn assert_retried_with_the_original_key(api: &crate::tests::offline::Offline) {
    let requests = api.mock.requests();
    let mut keys = requests
        .iter()
        .filter(|r| r.method == "POST" && r.path.ends_with("/evidence/entry-a/images"))
        .map(|r| super::fixture::multipart_key(r).expect("a stable screenshot request key"));
    let first = keys.next().unwrap();
    assert_eq!(keys.next(), Some(first));
    assert_eq!(keys.next(), None);
}

fn pick_paths(cx: &mut VisualTestContext, paths: Vec<std::path::PathBuf>) {
    click(cx, "issue-evidence-pick-screenshots");
    cx.simulate_path_prompt_response(|_| Some(paths));
    render(cx);
}

fn assert_media_separation(board: &Entity<Issues>, cx: &mut VisualTestContext) {
    assert!(has(cx, "issue-evidence-image-open:screenshot-1"));
    assert!(!has(cx, "image-panel-open:screenshot-1"));
    assert!(!has(cx, "attachment-open-image:screenshot-1"));
    cx.update(|_, cx| {
        let board = board.read(cx);
        let issue = board.issue_view.snapshot.as_ref().unwrap();
        assert!(
            issue
                .images()
                .items()
                .iter()
                .all(|image| image.media.media_id != "screenshot-1")
        );
        assert!(
            issue
                .files()
                .items()
                .iter()
                .all(|file| file.media_id != "screenshot-1")
        );
        assert!(issue.files().uploads().is_empty());
        assert_eq!(board.issue_evidence_images("entry-a").unwrap().len(), 1);
        assert!(
            board
                .hub
                .as_ref()
                .unwrap()
                .comment_draft(ISSUE, None)
                .is_none()
        );
    });
    assert!(has(cx, "attachment-open:fixture-attachment"));
}

#[gpui_kit::test]
fn editing_waits_for_a_screenshot_already_uploading_to_the_entry(cx: &mut TestAppContext) {
    let row = super::entry("entry-a", "Saved title", &[], 0);
    let (api, state) = fixture(EvidenceFixture {
        row: Some(row),
        ..Default::default()
    });
    state.lock().unwrap().row.as_mut().unwrap()["issueId"] =
        serde_json::json!(ISSUE.to_uppercase());
    let (board, cx) = open(&api, cx);
    wait_for_evidence(&board, cx);
    crate::tests::click_detail_control(&board, cx, super::EDIT);
    fields(&board, cx, "Updated title", "Passed.");
    paste(cx);

    cx.update(|window, cx| {
        board.update(cx, |board, cx| {
            let dialog = board.issue_evidence.writes.dialog.as_mut().unwrap();
            let draft = dialog.form.draft_mut().unwrap();
            let screenshots = std::mem::take(&mut draft.screenshots);
            assert_eq!(screenshots.len(), 1);
            board.queue_issue_evidence_screenshots(ISSUE, "entry-a", screenshots, cx);
            board.submit_issue_evidence(window, cx);
            assert_eq!(
                board
                    .issue_evidence
                    .writes
                    .dialog
                    .as_ref()
                    .unwrap()
                    .notice
                    .as_deref(),
                Some("Wait for the current screenshot upload to finish.")
            );
        });
    });
    settle_board(&board, cx, |board| {
        board
            .issue_evidence_images("entry-a")
            .is_some_and(|images| images.len() == 1)
    });
    click(cx, SUBMIT);
    has_count(&board, cx, 1);
    assert!(cx.update(|_, cx| {
        let board = board.read(cx);
        let entry = board.issue_evidence_entry("entry-a").unwrap();
        entry.data.title == "Updated title" && entry.data.media.len() == 1
    }));
}
mod races;
