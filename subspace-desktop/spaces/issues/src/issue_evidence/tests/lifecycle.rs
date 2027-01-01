use std::sync::{
    Arc,
    atomic::{AtomicBool, AtomicU16, Ordering},
};

use gpui_kit::{Task, TestAppContext};
use subspace_api_client::{
    hub::{IssueStatus, ReadError},
    issue_evidence::IssueEvidenceRead,
};

use super::{COUNT, ENTRY, PATH, controlled, entry, label, open, page, wait_for_evidence};
use crate::{
    Issues,
    issue_evidence::{EvidenceRequest, PendingRead},
    tests::{
        has,
        offline::{
            board_with_hub, detail, offline_with, offline_with_headers, settle_board, wait_for,
        },
    },
};

// Register a read whose completion the test delivers explicitly.
pub(super) fn hold_read(board: &mut Issues) -> EvidenceRequest {
    let key = board.issue_view.issue_evidence.key.clone().unwrap();
    let snapshot = board.hub.as_ref().unwrap().snapshot();
    let request = EvidenceRequest::new(key, &snapshot, &board.issue_evidence.cache);
    board.issue_evidence.pending = Some(PendingRead {
        request: request.clone(),
        _task: Task::ready(()),
    });
    request
}

#[gpui_kit::test]
fn an_issue_404_leaves_the_supported_endpoint_and_other_rows_available(cx: &mut TestAppContext) {
    let reads = Arc::new(AtomicU16::new(0));
    let answer = reads.clone();
    let fixture = offline_with_headers(move |request| match request.path.split('?').next()? {
        PATH => {
            let title = if answer.fetch_add(1, Ordering::Relaxed) == 0 {
                "First read"
            } else {
                "Read again"
            };
            Some((
                200,
                Vec::new(),
                page(vec![entry("entry-a", title, &[], 0)]).to_string(),
            ))
        }
        "/api/v1/issues/2/evidence" => Some(missing_issue()),
        _ => None,
    });
    let (board, cx) = open(&fixture, cx);
    wait_for_evidence(&board, cx);
    assert_eq!(label(cx, ENTRY).as_deref(), Some("First read"));

    board.update(cx, |board, cx| board.open_detail("SUB-2".into(), cx));
    settle_board(&board, cx, |board| {
        board.issue_view.issue_evidence.key.is_some()
    });
    wait_for_evidence(&board, cx);
    assert!(!has(cx, "issue-evidence"));
    assert!(!has(cx, COUNT));

    board.update(cx, |board, cx| board.open_detail("SUB-1".into(), cx));
    settle_board(&board, cx, |board| board.issue_evidence_count().is_some());
    wait_for_evidence(&board, cx);
    assert_eq!(label(cx, ENTRY).as_deref(), Some("Read again"));
    assert_eq!(reads.load(Ordering::Relaxed), 2);
}

#[gpui_kit::test]
fn an_unavailable_issue_that_was_opened_by_its_old_key_evicts_its_evidence(
    cx: &mut TestAppContext,
) {
    let gone = Arc::new(AtomicBool::new(false));
    let missing = gone.clone();
    let fixture = offline_with(move |request| match request.path.split('?').next()? {
        "/api/v1/issues/OLD-7" if missing.load(Ordering::Relaxed) => Some((404, "{}".into())),
        "/api/v1/issues/OLD-7" => Some((200, detail("1").to_string())),
        PATH => Some((
            200,
            page(vec![entry("entry-a", "Replay", &[], 0)]).to_string(),
        )),
        _ => None,
    });
    let (board, cx) = board_with_hub(&fixture, cx);
    board.update(cx, |board, cx| board.open_detail("OLD-7".into(), cx));
    settle_board(&board, cx, |board| {
        board.issue_evidence.cache.rows("1").is_some()
    });
    gone.store(true, Ordering::Relaxed);
    board.update(cx, |board, cx| board.reload_detail(cx));
    settle_board(&board, cx, |board| {
        let issue = board.issue_view.snapshot.as_ref().unwrap();
        *issue.status() == IssueStatus::Unavailable
    });
    cx.update(|_, cx| assert!(board.read(cx).issue_evidence.cache.rows("1").is_none()));
}

#[gpui_kit::test]
fn a_problem_404_on_the_first_read_means_the_issue_is_missing(cx: &mut TestAppContext) {
    let reads = Arc::new(AtomicU16::new(0));
    let attempts = reads.clone();
    let fixture = offline_with_headers(move |request| {
        if request.path.split('?').next() != Some(PATH) {
            return None;
        }
        let first = attempts.fetch_add(1, Ordering::Relaxed) == 0;
        Some(if first {
            missing_issue()
        } else {
            (
                200,
                Vec::new(),
                page(vec![entry("entry-a", "Evidence found", &[], 0)]).to_string(),
            )
        })
    });
    let (board, cx) = open(&fixture, cx);
    wait_for_evidence(&board, cx);
    assert!(!has(cx, "issue-evidence"));
    assert!(!has(cx, COUNT));
    cx.update(|_, cx| {
        assert!(matches!(
            board.read(cx).issue_evidence.cache.endpoint,
            super::super::Endpoint::Supported
        ))
    });
    super::reload(&board, cx);
    assert_eq!(label(cx, ENTRY).as_deref(), Some("Evidence found"));
}

fn missing_issue() -> (u16, Vec<(String, String)>, String) {
    (
        404,
        vec![("Content-Type".into(), "application/problem+json".into())],
        serde_json::json!({"type":"urn:subspace:problem:issue-not-found", "detail":"Fixture issue is missing."}).to_string(),
    )
}

#[gpui_kit::test]
fn a_manual_refresh_retires_the_old_read_at_the_same_timestamp(cx: &mut TestAppContext) {
    let state = Arc::new(AtomicU16::new(1));
    let fixture = controlled(&state);
    let (board, cx) = open(&fixture, cx);
    wait_for_evidence(&board, cx);
    fixture.switches.hold_issue.store(true, Ordering::Relaxed);
    cx.update(|_, cx| {
        board.update(cx, |board, cx| {
            board.read_issue_evidence(cx);
            let request = board
                .issue_evidence
                .pending
                .as_ref()
                .unwrap()
                .request
                .clone();
            board.reload_detail(cx);
            let refreshed = board.issue_view.issue_evidence.key.as_ref().unwrap();
            assert_ne!(refreshed.revision, request.key.revision);
            assert_eq!(refreshed.updated_at, request.key.updated_at);
            assert!(!request.current.load(Ordering::Acquire));
            assert!(board.evidence_pending());
            board.finish_issue_evidence(request, Ok(IssueEvidenceRead::Entries(Vec::new())), cx);
            assert_eq!(board.issue_evidence_count(), Some(1));
            assert!(board.evidence_pending());
        })
    });
    state.store(2, Ordering::Relaxed);
    fixture.switches.hold_issue.store(false, Ordering::Relaxed);
    wait_for_evidence(&board, cx);
    assert_eq!(label(cx, ENTRY).as_deref(), Some("Changed read"));
}

#[gpui_kit::test]
fn evidence_refresh_finishes_after_the_original_window_closes(cx: &mut TestAppContext) {
    let state = Arc::new(AtomicU16::new(1));
    let fixture = controlled(&state);
    let (board, visual) = open(&fixture, cx);
    wait_for_evidence(&board, visual);

    state.store(2, Ordering::Relaxed);
    visual.update(|window, cx| {
        board.update(cx, |board, cx| {
            board.read_issue_evidence(cx);
            assert!(board.evidence_pending());
        });
        window.remove_window();
    });
    cx.run_until_parked();
    cx.read(|cx| {
        let board = board.read(cx);
        assert!(!board.evidence_pending());
        assert_eq!(
            board.issue_evidence_entry("entry-a").unwrap().data.title,
            "Changed read"
        );
    });
}

#[gpui_kit::test]
fn an_offline_issue_only_offers_the_issue_level_retry(cx: &mut TestAppContext) {
    let state = Arc::new(AtomicU16::new(1));
    let fixture = controlled(&state);
    let (board, cx) = open(&fixture, cx);
    wait_for_evidence(&board, cx);
    state.store(503, Ordering::Release);
    super::reload(&board, cx);
    assert!(has(cx, super::ERROR_TEXT));
    assert!(has(cx, "issue-evidence-retry"));
    assert!(has_evidence_retry_command(&board, cx));
    let reads = || {
        fixture
            .mock
            .requests()
            .iter()
            .filter(|r| r.path.contains("/evidence"))
            .count()
    };
    let before = reads();
    fixture
        .switches
        .offline_issue
        .store(true, Ordering::Relaxed);
    board.update(cx, |board, cx| {
        let hub = board.hub.clone().unwrap();
        hub.reload_issue().unwrap();
        wait_for(|| {
            *hub.snapshot().issue().unwrap().status() == IssueStatus::Error(ReadError::Network)
        });
        board.poll_hub(cx);
        board.read_issue_evidence(cx);
        assert!(!board.evidence_pending());
    });
    wait_for_evidence(&board, cx);
    assert_eq!(reads(), before);
    assert_eq!(label(cx, ENTRY).as_deref(), Some("First read"));
    assert!(!has(cx, "issue-evidence-retry"));
    assert!(!has_evidence_retry_command(&board, cx));
    state.store(2, Ordering::Release);
    fixture
        .switches
        .offline_issue
        .store(false, Ordering::Release);
    cx.update(|window, cx| crate::tests::click_id(window, "issue-offline-retry", cx));
    settle_board(&board, cx, |board| {
        board
            .issue_evidence_entry("entry-a")
            .is_some_and(|row| row.data.title == "Changed read")
    });
    wait_for_evidence(&board, cx);
    assert!(!has(cx, super::ERROR_TEXT));
}

fn has_evidence_retry_command(
    board: &gpui_kit::Entity<crate::Issues>,
    cx: &mut gpui_kit::VisualTestContext,
) -> bool {
    cx.update(|_, cx| {
        board
            .read(cx)
            .palette_commands()
            .iter()
            .any(|command| command.label.as_ref() == "Retry loading evidence")
    })
}
