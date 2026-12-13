use gpui_kit::TestAppContext;
use std::sync::atomic::Ordering;
use subspace_api_client::issue_evidence::IssueEvidenceRead;

use crate::issue_evidence::tests::{lifecycle::hold_read, writes::fixture::ISSUE};

use super::{
    ADD, EDIT, EvidenceFixture, SUBMIT, Submission, click, click_detail_control, entry, fields,
    fixture, has, open, render, settle_board, wait_for_evidence,
};

#[gpui_kit::test]
fn adding_to_a_deleted_issue_cleans_up_the_current_issue(cx: &mut TestAppContext) {
    let (api, state) = fixture(EvidenceFixture::default());
    let (board, cx) = open(&api, cx);
    wait_for_evidence(&board, cx);
    click_detail_control(&board, cx, ADD);
    fields(&board, cx, "Playback", "Fixture note");
    state.lock().unwrap().issue_missing = true;
    click(cx, SUBMIT);
    settle_board(&board, cx, |board| !board.issue_evidence_dialog_open());
    assert!(!has(cx, ADD));
}

#[gpui_kit::test]
fn a_write_issue_404_retires_a_successful_list_reply_in_flight(cx: &mut TestAppContext) {
    let (_api, state, board, cx) = super::super::open_with_fixture(
        cx,
        EvidenceFixture {
            row: Some(entry("entry-a", "Saved title", &[], 0)),
            ..Default::default()
        },
    );
    click_detail_control(&board, cx, ADD);
    fields(&board, cx, "Playback", "Fixture note");
    let (request, result) = board.update(cx, |board, _| {
        let request = hold_read(board);
        let result = board.hub.as_ref().unwrap().call(|client| {
            client.issue_evidence(ISSUE, || request.current.load(Ordering::Acquire))
        });
        assert!(
            matches!(result, Ok(IssueEvidenceRead::Entries(ref entries)) if entries.len() == 1)
        );
        (request, result)
    });

    state.lock().unwrap().issue_missing = true;
    click(cx, SUBMIT);
    settle_board(&board, cx, |board| !board.issue_evidence_dialog_open());
    board.update(cx, |board, cx| {
        assert!(!request.current.load(Ordering::Acquire));
        assert!(!board.evidence_pending());
        board.finish_issue_evidence(request, result, cx);
        assert!(board.issue_evidence.cache.rows(ISSUE).is_none());
    });
    render(cx);
    assert!(!has(cx, ADD));
}

#[gpui_kit::test]
fn an_evidence_read_404_closes_the_dialog_and_restores_issue_focus(cx: &mut TestAppContext) {
    let (api, state) = fixture(EvidenceFixture::default());
    let (board, cx) = open(&api, cx);
    wait_for_evidence(&board, cx);
    click_detail_control(&board, cx, ADD);
    assert!(has(cx, "issue-evidence-dialog"));
    state.lock().unwrap().issue_missing = true;
    board.update(cx, |board, cx| board.read_issue_evidence(cx));
    settle_board(&board, cx, |board| !board.issue_evidence_dialog_open());
    render(cx);
    assert!(cx.update(|window, cx| board.read(cx).focus.is_focused(window)));
}

#[gpui_kit::test]
fn an_archive_refusal_preserves_the_reason_instead_of_prompting_for_a_version(
    cx: &mut TestAppContext,
) {
    let (api, _) = fixture(EvidenceFixture {
        row: Some(entry("entry-a", "Saved title", &[], 0)),
        archive_refused: true,
        ..Default::default()
    });
    let (board, cx) = open(&api, cx);
    wait_for_evidence(&board, cx);
    click_detail_control(&board, cx, EDIT);
    fields(&board, cx, "Edited title", "Fixture note");
    click(cx, SUBMIT);
    assert_dialog_notice(
        &board,
        cx,
        "Unarchive the issue and project before changing evidence.",
    );
}

#[gpui_kit::test]
fn cancelling_an_unsupported_add_on_an_empty_issue_focuses_the_issue(cx: &mut TestAppContext) {
    let (api, _) = fixture(EvidenceFixture {
        write_refused: Some(405),
        ..Default::default()
    });
    let (board, cx) = open(&api, cx);
    wait_for_evidence(&board, cx);
    click_detail_control(&board, cx, ADD);
    fields(&board, cx, "Playback", "Fixture note");
    click(cx, SUBMIT);
    click(cx, "issue-evidence-cancel");
    cx.update(|window, cx| {
        let board = board.read(cx);
        assert!(!board.has_issue_evidence_section());
        assert!(board.focus.is_focused(window));
    });
}

// qual:test_helper
fn assert_dialog_notice(
    board: &gpui_kit::Entity<crate::Issues>,
    cx: &mut gpui_kit::VisualTestContext,
    notice: &str,
) {
    cx.update(|_, cx| {
        let dialog = board
            .read(cx)
            .issue_evidence
            .writes
            .dialog
            .as_ref()
            .unwrap();
        assert!(matches!(dialog.phase, Submission::Ready));
        assert_eq!(dialog.notice.as_deref(), Some(notice));
    });
}
