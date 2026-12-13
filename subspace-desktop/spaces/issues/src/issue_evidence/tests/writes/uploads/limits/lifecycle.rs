use gpui_kit::{ClipboardItem, Image, ImageFormat, TestAppContext};

use super::{
    ADD, EvidenceFixture, ISSUE, PNG, SUBMIT, assert_one_staged, click, fields, fixture, open,
    paste, settle_board, wait_for_evidence,
};

#[gpui_kit::test]
fn a_cancelled_preparation_keeps_its_budget_until_the_worker_stops(cx: &mut TestAppContext) {
    let (api, _) = fixture(EvidenceFixture::default());
    let (board, cx) = open(&api, cx);
    wait_for_evidence(&board, cx);
    crate::tests::click_detail_control(&board, cx, ADD);
    let image = ClipboardItem::new_image(&Image::from_bytes(ImageFormat::Png, PNG.to_vec()));
    cx.update(|window, cx| {
        board.update(cx, |board, cx| {
            assert!(board.paste_issue_evidence(&image, cx));
            board.dismiss_issue_evidence_dialog(window, cx);
            assert!(board.issue_evidence.writes.preparation_bytes > 0);
            board.open_issue_evidence_editor(None, window, cx);
            assert!(board.paste_issue_evidence(&image, cx));
            let draft = board
                .issue_evidence
                .writes
                .dialog
                .as_ref()
                .unwrap()
                .form
                .draft()
                .unwrap();
            assert_eq!(
                draft.refusal.as_deref(),
                Some("Too many screenshots are waiting. Retry or dismiss some first.")
            );
            assert!(draft.preparing.is_none());
        })
    });
    settle_board(&board, cx, |board| {
        board.issue_evidence.writes.preparation_bytes == 0
    });
    paste(cx);
    assert_one_staged(&board, cx, None);
}

#[gpui_kit::test]
fn an_archive_refusal_explains_why_a_screenshot_was_not_uploaded(cx: &mut TestAppContext) {
    let (api, _) = fixture(EvidenceFixture {
        archive_refused: true,
        ..Default::default()
    });
    let (board, cx) = open(&api, cx);
    wait_for_evidence(&board, cx);
    crate::tests::click_detail_control(&board, cx, ADD);
    fields(&board, cx, "Playback", "Fixture note");
    paste(cx);
    click(cx, SUBMIT);
    settle_board(&board, cx, |board| {
        board
            .issue_evidence_entry("entry-a")
            .is_some_and(|entry| !entry.data.can_edit)
    });
    cx.update(|_, cx| {
        let uploads = &board.read(cx).issue_evidence.writes.uploads;
        assert_eq!(
            uploads.stopped_message(ISSUE, "entry-a").as_deref(),
            Some("Unarchive the issue and project before changing evidence.")
        );
    });
}

#[gpui_kit::test]
fn a_detail_404_releases_failed_uploads_after_evidence_cache_eviction(cx: &mut TestAppContext) {
    let (api, state) = fixture(EvidenceFixture {
        upload_refused: Some(503),
        ..Default::default()
    });
    let (board, cx) = open(&api, cx);
    wait_for_evidence(&board, cx);
    crate::tests::click_detail_control(&board, cx, ADD);
    fields(&board, cx, "Playback", "Fixture note");
    paste(cx);
    click(cx, SUBMIT);
    settle_board(&board, cx, |board| {
        board.issue_evidence.writes.uploads.stopped(ISSUE).count() == 1
    });
    for issue in ["SUB-2", "SUB-3"] {
        board.update(cx, |board, cx| board.open_detail(issue.into(), cx));
        settle_board(&board, cx, |board| {
            board
                .issue_view
                .issue_evidence
                .key
                .as_ref()
                .is_some_and(|key| key.identifier == issue)
        });
        wait_for_evidence(&board, cx);
    }
    cx.update(|_, cx| {
        let state = &board.read(cx).issue_evidence;
        assert!(state.cache.rows(ISSUE).is_none());
        assert_eq!(state.writes.uploads.stopped(ISSUE).count(), 1);
    });
    state.lock().unwrap().detail_missing = true;
    board.update(cx, |board, cx| board.open_detail("SUB-1".into(), cx));
    settle_board(&board, cx, |board| {
        board.issue_view.snapshot.as_ref().is_some_and(|issue| {
            *issue.status() == subspace_api_client::hub::IssueStatus::Unavailable
        })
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
        )
    });
}
