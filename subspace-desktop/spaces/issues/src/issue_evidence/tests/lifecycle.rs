use std::sync::{
    Arc,
    atomic::{AtomicU16, Ordering},
};

use gpui_kit::{Task, TestAppContext, test::TestWindowExt as _};
use subspace_api_client::hub::{IssueStatus, ReadError};

use super::{
    COUNT, ENTRY, PATH, begin_read, controlled, entry, label, open, page, wait_for_evidence,
};
use crate::{
    issue_evidence::EvidenceRequest,
    tests::{
        has,
        offline::{offline_with, settle_board, wait_for},
    },
};

#[gpui_kit::test]
fn an_issue_404_leaves_the_supported_endpoint_and_other_rows_available(cx: &mut TestAppContext) {
    let reads = Arc::new(AtomicU16::new(0));
    let answer = reads.clone();
    let fixture = offline_with(move |request| match request.path.split('?').next()? {
        PATH => {
            let title = if answer.fetch_add(1, Ordering::Relaxed) == 0 {
                "First read"
            } else {
                "Read again"
            };
            Some((200, page(vec![entry("entry-a", title, &[], 0)]).to_string()))
        }
        "/api/v1/issues/2/evidence" => Some((404, String::new())),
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
fn a_manual_refresh_fences_the_old_completion_at_the_same_timestamp(cx: &mut TestAppContext) {
    let state = Arc::new(AtomicU16::new(1));
    let fixture = controlled(&state);
    let (board, cx) = open(&fixture, cx);
    wait_for_evidence(&board, cx);
    fixture.switches.hold_issue.store(true, Ordering::Relaxed);
    board.update(cx, |board, cx| {
        let hub = board.hub.clone().unwrap();
        let snapshot = hub.snapshot();
        let key = board.issue_view.issue_evidence.key.clone().unwrap();
        let request = EvidenceRequest {
            key: key.clone(),
            generation: snapshot.generation(),
            epoch: snapshot.scope_epoch(),
        };
        board
            .issue_evidence
            .tasks
            .insert(key.issue.clone(), Task::ready(()));
        board.reload_detail(cx);
        let refreshed = board.issue_view.issue_evidence.key.as_ref().unwrap();
        assert_ne!(refreshed.revision, key.revision);
        assert_eq!(refreshed.updated_at, key.updated_at);
        board.finish_issue_evidence(request, Ok(Some(Vec::new())), cx);
        assert_eq!(board.issue_evidence_count(), Some(1));
        assert!(board.evidence_pending());
    });
    state.store(2, Ordering::Relaxed);
    fixture.switches.hold_issue.store(false, Ordering::Relaxed);
    wait_for_evidence(&board, cx);
    assert_eq!(label(cx, ENTRY).as_deref(), Some("Changed read"));
}

#[gpui_kit::test]
fn three_changed_keys_coalesce_into_one_trailing_read(cx: &mut TestAppContext) {
    let reads = Arc::new(AtomicU16::new(0));
    let answer = reads.clone();
    let fixture = offline_with(move |request| {
        if request.path.split('?').next() != Some(PATH) {
            return None;
        }
        let read = answer.fetch_add(1, Ordering::Relaxed);
        let title = ["Initial", "In flight", "Trailing"][usize::from(read.min(2))];
        Some((200, page(vec![entry("entry-a", title, &[], 0)]).to_string()))
    });
    let (board, cx) = open(&fixture, cx);
    wait_for_evidence(&board, cx);
    begin_read(&board, cx);
    board.update(cx, |board, cx| {
        let hub = board.hub.clone().unwrap();
        for _ in 0..3 {
            let before = hub.snapshot().issue().unwrap().updated_at();
            hub.reload_issue().unwrap();
            wait_for(|| hub.snapshot().issue().unwrap().updated_at() != before);
            board.poll_hub(cx);
            assert!(board.evidence_pending());
        }
    });
    wait_for_evidence(&board, cx);
    assert_eq!(reads.load(Ordering::Relaxed), 3);
    assert_eq!(label(cx, ENTRY).as_deref(), Some("Trailing"));
}

#[gpui_kit::test]
fn an_older_timestamp_can_show_rows_until_the_trailing_read_lands(cx: &mut TestAppContext) {
    let state = Arc::new(AtomicU16::new(1));
    let fixture = controlled(&state);
    let (board, cx) = open(&fixture, cx);
    wait_for_evidence(&board, cx);
    state.store(2, Ordering::Relaxed);
    cx.update(|window, cx| {
        board.update(cx, |board, cx| {
            let snapshot = board.hub.as_ref().unwrap().snapshot();
            let mut key = board.issue_view.issue_evidence.key.clone().unwrap();
            assert!(key.updated_at.take().is_some());
            let request = EvidenceRequest {
                key,
                generation: snapshot.generation(),
                epoch: snapshot.scope_epoch(),
            };
            let entries =
                serde_json::from_value(serde_json::json!([entry("entry-a", "In flight", &[], 0)]))
                    .unwrap();
            board.finish_issue_evidence(request, Ok(Some(entries)), cx);
            assert!(board.evidence_pending());
        });
        window.render_frame(cx);
    });
    assert_eq!(label(cx, ENTRY).as_deref(), Some("In flight"));
    wait_for_evidence(&board, cx);
    assert_eq!(label(cx, ENTRY).as_deref(), Some("Changed read"));
}

#[gpui_kit::test]
fn a_network_error_on_the_issue_starts_no_evidence_read(cx: &mut TestAppContext) {
    let state = Arc::new(AtomicU16::new(1));
    let fixture = controlled(&state);
    let (board, cx) = open(&fixture, cx);
    wait_for_evidence(&board, cx);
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
}
