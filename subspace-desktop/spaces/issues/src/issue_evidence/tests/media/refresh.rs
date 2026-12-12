use std::sync::atomic::Ordering;

use gpui_kit::TestAppContext;
use subspace_api_client::{hub::IssueStatus, issue_evidence::IssueEvidence};

use crate::tests::{has, label, offline::settle_board, render};

use super::{
    entry, media_fixture, open, preview_png, viewer::wait_for_previews, wait_for_evidence,
};

#[gpui_kit::test]
fn removing_three_pending_previews_frees_slots_and_refuses_late_completions(
    cx: &mut TestAppContext,
) {
    let fixture = media_fixture();
    let (board, cx) = open(&fixture, cx);
    wait_for_evidence(&board, cx);
    wait_for_previews(cx);
    let replacement: IssueEvidence = serde_json::from_value(entry(
        "entry-a",
        "A new replay",
        &["replacement"],
        preview_png().len(),
    ))
    .unwrap();
    cx.update(|window, cx| {
        board.update(cx, |board, cx| {
            board.clear_evidence_previews();
            let old: Vec<_> = ["entry-a", "entry-b"]
                .into_iter()
                .flat_map(|id| board.issue_evidence_images(id).unwrap())
                .map(|image| image.media.clone())
                .collect();
            assert_eq!(old.len(), 3);
            for media in &old {
                board.start_preview_for_test(media.clone(), cx);
                assert_eq!(board.media.preview_state_for_test(media), (true, true));
            }

            let next = replacement.screenshots().next().unwrap();
            let key = board.issue_view.issue_evidence.key.clone().unwrap();
            board.apply_evidence_result(
                &key,
                Ok(
                    subspace_api_client::issue_evidence::IssueEvidenceRead::Entries(vec![
                        replacement,
                    ]),
                ),
                window,
                cx,
            );
            for media in &old {
                assert_eq!(board.media.preview_state_for_test(media), (false, false));
                board.finish_preview_for_test(media, cx);
                assert_eq!(board.media.preview_state_for_test(media), (false, false));
            }
            board.start_preview_for_test(next.clone(), cx);
            assert_eq!(board.media.preview_state_for_test(&next), (true, true));
        })
    });
    settle_board(&board, cx, |board| {
        let image = &board.issue_evidence_images("entry-a").unwrap()[0].media;
        board.media.preview_state_for_test(image) == (false, true)
    });
    render(cx);
    assert_eq!(
        label(cx, "issue-evidence-image-open:replacement").as_deref(),
        Some("Open replacement.png")
    );
}

#[gpui_kit::test]
fn an_unavailable_issue_evicts_its_evidence_rows_and_previews(cx: &mut TestAppContext) {
    let fixture = media_fixture();
    let (board, cx) = open(&fixture, cx);
    wait_for_evidence(&board, cx);
    let screenshot = cx.update(|_, cx| {
        board.read(cx).issue_evidence_images("entry-a").unwrap()[0]
            .media
            .clone()
    });
    settle_board(&board, cx, |board| {
        board.media.preview_state_for_test(&screenshot) == (false, true)
    });
    fixture.switches.issue_error.store(404, Ordering::Release);
    board.update(cx, |board, cx| board.reload_detail(cx));
    settle_board(&board, cx, |board| {
        board
            .issue_view
            .snapshot
            .as_ref()
            .is_some_and(|issue| *issue.status() == IssueStatus::Unavailable)
    });
    render(cx);
    assert!(!has(cx, "issue-evidence"));
    cx.update(|_, cx| {
        let board = board.read(cx);
        assert!(board.issue_evidence.cache.rows("1").is_none());
        assert_eq!(
            board.media.preview_state_for_test(&screenshot),
            (false, false)
        );
    });
}
