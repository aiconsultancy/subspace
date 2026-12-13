use gpui_kit::TestAppContext;

use super::{
    EvidenceFixture, ISSUE, open, settle_board, stage_for_entries, upload_count, wait_for_evidence,
};
use crate::issue_evidence::tests::{entry, writes::fixture::fixture};

#[gpui_kit::test]
fn an_upload_reply_dispatches_the_next_entry_after_a_refresh_removes_its_row(
    cx: &mut TestAppContext,
) {
    let (api, remote) = fixture(EvidenceFixture {
        row: Some(entry("entry-a", "Will be removed", &[], 0)),
        added_row: Some(entry("entry-b", "Next in the queue", &[], 0)),
        ..Default::default()
    });
    let (board, cx) = open(&api, cx);
    wait_for_evidence(&board, cx);
    stage_for_entries(&board, cx, &["entry-a", "entry-b"]);

    let executor = cx.background_executor.clone();
    while upload_count(&api) == 0 {
        assert!(executor.tick(), "the first upload did not send");
    }
    remote.lock().unwrap().row = None;
    refresh_evidence_now(&board, cx);
    board.update(cx, |board, _| {
        assert!(board.issue_evidence_entry("entry-a").is_none());
        assert_eq!(
            board.issue_evidence.writes.uploads.count(ISSUE, "entry-a"),
            0
        );
        assert_eq!(
            board.issue_evidence.writes.uploads.reserved_bytes(),
            2 * crate::issue_evidence::tests::writes::fixture::PNG.len()
        );
        assert_eq!(
            board.issue_evidence.writes.uploads.count(ISSUE, "entry-b"),
            1
        );
    });
    settle_board(&board, cx, |board| {
        board
            .issue_evidence_images("entry-b")
            .is_some_and(|images| images.len() == 1)
    });
    assert_eq!(upload_count(&api), 2);
    cx.update(|_, cx| {
        assert_eq!(
            board
                .read(cx)
                .issue_evidence
                .writes
                .uploads
                .reserved_bytes(),
            0
        )
    });
}

#[gpui_kit::test]
fn a_read_only_write_reply_settles_waiting_screenshots_before_dispatch(cx: &mut TestAppContext) {
    use crate::issue_evidence::tests::writes::{
        EDIT, SUBMIT, fields, open_with_fixture, uploads::paste,
    };
    use crate::tests::{click_detail_control, has, render};

    let (api, remote, board, cx) = open_with_fixture(
        cx,
        EvidenceFixture {
            row: Some(entry("entry-a", "Playback", &[], 0)),
            ..Default::default()
        },
    );
    click_detail_control(&board, cx, EDIT);
    fields(&board, cx, "Updated playback", "Passed.");
    paste(cx);
    {
        let mut state = remote.lock().unwrap();
        state.row.as_mut().unwrap()["canEdit"] = serde_json::json!(false);
        state.read_failed = true;
    }

    cx.update(|window, cx| {
        board.update(cx, |board, cx| {
            let draft = board
                .issue_evidence
                .writes
                .dialog
                .as_mut()
                .unwrap()
                .form
                .draft_mut()
                .unwrap();
            let screenshots = std::mem::take(&mut draft.screenshots);
            board.submit_issue_evidence(window, cx);
            board.queue_issue_evidence_screenshots(ISSUE, "entry-a", screenshots, cx);
            let uploads = &board.issue_evidence.writes.uploads;
            assert_eq!(uploads.count(ISSUE, "entry-a"), 1);
            assert_eq!(uploads.stopped(ISSUE).count(), 0);
            assert!(!uploads.sending(ISSUE, "entry-a"));
        })
    });
    settle_board(&board, cx, |board| !board.issue_evidence_dialog_open());
    render(cx);
    assert!(!has(cx, SUBMIT));
    assert!(has(cx, "issue-evidence-dismiss-upload:0"));
    assert!(!has(cx, "issue-evidence-retry-upload:0"));
    assert_eq!(upload_count(&api), 0);
    cx.update(|_, cx| {
        let uploads = &board.read(cx).issue_evidence.writes.uploads;
        assert_eq!(
            uploads.stopped_message(ISSUE, "entry-a").as_deref(),
            Some("You can no longer change this evidence.")
        );
    });
}

#[gpui_kit::test]
fn a_read_only_refresh_before_the_upload_refusal_keeps_the_reason(cx: &mut TestAppContext) {
    let (api, remote) = fixture(EvidenceFixture {
        row: Some(entry("entry-a", "Will be archived", &[], 0)),
        archive_refused: true,
        ..Default::default()
    });
    let (board, cx) = open(&api, cx);
    wait_for_evidence(&board, cx);
    stage_for_entries(&board, cx, &["entry-a", "entry-a"]);

    let executor = cx.background_executor.clone();
    while upload_count(&api) == 0 {
        assert!(executor.tick(), "the upload did not send");
    }
    remote.lock().unwrap().row.as_mut().unwrap()["canEdit"] = serde_json::json!(false);
    refresh_evidence_now(&board, cx);
    cx.update(|_, cx| {
        let board = board.read(cx);
        assert!(!board.issue_evidence_entry("entry-a").unwrap().data.can_edit);
        assert!(
            board
                .issue_evidence
                .writes
                .uploads
                .sending(ISSUE, "entry-a")
        );
    });
    settle_board(&board, cx, |board| {
        board.issue_evidence.writes.uploads.stopped(ISSUE).count() == 2
    });
    assert_eq!(upload_count(&api), 1);
    board.update(cx, |board, cx| {
        let uploads = &board.issue_evidence.writes.uploads;
        assert_eq!(
            uploads.stopped_message(ISSUE, "entry-a").as_deref(),
            Some("You can no longer change this evidence.")
        );
        let (_, queued, _, _) = uploads.stopped(ISSUE).next().unwrap();
        board.dismiss_issue_evidence_screenshot(queued, cx);
    });
    cx.update(|_, cx| {
        let uploads = &board.read(cx).issue_evidence.writes.uploads;
        assert_eq!(
            uploads.stopped_message(ISSUE, "entry-a").as_deref(),
            Some("Unarchive the issue and project before changing evidence.")
        );
    });
}

// qual:test_helper
fn refresh_evidence_now(
    board: &gpui_kit::Entity<crate::Issues>,
    cx: &mut gpui_kit::VisualTestContext,
) {
    let (key, read) = cx.update(|_, cx| {
        let board = board.read(cx);
        let hub = board.hub.as_ref().unwrap();
        let key = board.issue_view.issue_evidence.key.clone().unwrap();
        let read = hub.call(|client| client.issue_evidence(ISSUE, || true));
        (key, read)
    });
    board.update(cx, |board, cx| board.apply_evidence_result(&key, read, cx));
}
