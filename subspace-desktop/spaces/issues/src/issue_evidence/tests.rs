mod lifecycle;
mod links;
mod media;
mod writes;

use std::sync::{
    Arc,
    atomic::{AtomicU16, Ordering},
};

use gpui_kit::{Entity, TestAppContext, VisualTestContext, test::TestWindowExt as _};
use serde_json::{Value, json};

use crate::{
    Issues,
    tests::{
        has, label,
        offline::{Offline, attach_hub, board_with_hub, offline_with, settle_board, wait_for},
        render,
    },
};

const PATH: &str = "/api/v1/issues/1/evidence";
const ENTRY: &str = "issue-evidence-entry:entry-a";
const COUNT: &str = "issue-property:Evidence";
const AUTHOR: &str = "Aster Fixture";
const ERROR_TEXT: &str = "plain-menu-Name(\"issue-evidence-error\")";

fn author() -> Value {
    json!({"userId":"fixture-aster","displayName":AUTHOR,"isFormerMember":false,"kind":"human"})
}

fn entry(id: &str, title: &str, images: &[&str], size: usize) -> Value {
    let media: Vec<_> = images
        .iter()
        .map(|image| {
            json!({
                "id":image, "fileName":format!("{image}.png"), "contentType":"image/png",
                "sizeBytes":size, "sha256":"fixture", "url":format!("{PATH}/{id}/images/{image}")
            })
        })
        .collect();
    json!({
        "id":id, "issueId":"1", "title":title, "note":"**Cold-cache** replay passed.", "media":media,
        "pullRequestUrl":"https://example.com/fixture/charts/pull/42",
        "commitSha":"a1b2c3d4e5f6789012345678901234567890abcd",
        "createdBy":author(), "updatedBy":null, "relayedCrew":null, "source":"rest",
        "createdAt":"2026-11-28T12:00:00Z", "updatedAt":"2026-11-28T12:00:00Z",
        "version":1,"mediaRevision":images.len(),"canEdit":true
    })
}

fn page(items: Vec<Value>) -> Value {
    json!({"items":items,"nextCursor":null})
}

fn open<'a>(
    fixture: &Offline,
    cx: &'a mut TestAppContext,
) -> (Entity<Issues>, &'a mut VisualTestContext) {
    let (board, cx) = board_with_hub(fixture, cx);
    board.update(cx, |board, cx| board.open_detail("SUB-1".into(), cx));
    settle_board(&board, cx, |board| {
        board.issue_view.issue_evidence.key.is_some()
    });
    (board, cx)
}

fn wait_for_evidence(board: &Entity<Issues>, cx: &mut VisualTestContext) {
    settle_board(board, cx, |board| !board.evidence_pending());
    render(cx);
}

fn change_scope(board: &Entity<Issues>, cx: &mut VisualTestContext) {
    board.update(cx, |board, cx| {
        board.hub.as_ref().unwrap().announce_scope_for_test();
        board.poll_hub(cx);
    });
}

fn controlled(state: &Arc<AtomicU16>) -> Offline {
    let state = Arc::clone(state);
    offline_with(move |request| {
        if request.path.split('?').next() != Some(PATH) {
            return None;
        }
        let status = state.load(Ordering::Acquire);
        let data = match status {
            1 => page(vec![entry("entry-a", "First read", &[], 0)]),
            2 => page(vec![entry("entry-a", "Changed read", &[], 0)]),
            _ => page(vec![]),
        };
        Some((status.max(200), data.to_string()))
    })
}

// Draw before polling the queued background read on GPUI's test executor.
fn begin_read(board: &Entity<Issues>, cx: &mut VisualTestContext) {
    cx.update(|window, cx| {
        board.update(cx, |board, cx| board.read_issue_evidence(cx));
        assert!(board.read(cx).evidence_pending());
        window.render_frame(cx);
    });
}

/// Opens an issue and draws it while its evidence is read. That read waits for
/// GPUI's test executor, which does not run here, so it is still out however
/// early the hub has the issue.
fn begin_visit(board: &Entity<Issues>, issue: &str, cx: &mut VisualTestContext) {
    cx.update(|window, cx| {
        board.update(cx, |board, cx| {
            board.open_detail(format!("SUB-{issue}"), cx);
            let hub = board.hub.clone().unwrap();
            wait_for(|| super::read_key(&hub.snapshot()).is_some_and(|key| key.issue == issue));
            board.poll_hub(cx);
            assert!(board.evidence_pending());
        });
        window.render_frame(cx);
    });
}

#[gpui_kit::test]
fn properties_show_the_count_after_the_first_successful_read(cx: &mut TestAppContext) {
    let state = Arc::new(AtomicU16::new(503));
    let fixture = controlled(&state);
    let (board, cx) = open(&fixture, cx);
    wait_for_evidence(&board, cx);
    assert!(!has(cx, "issue-evidence"));
    assert!(!has(cx, "issue-evidence-retry"));
    state.store(200, Ordering::Release);
    begin_reload(&board, cx);
    assert!(!has(cx, ERROR_TEXT));
    assert!(!has(cx, COUNT));
    wait_for_evidence(&board, cx);
    assert!(has(cx, "issue-evidence-add"));
    assert_eq!(label(cx, COUNT).as_deref(), Some("Evidence: 0 items"));

    state.store(500, Ordering::Release);
    reload(&board, cx);
    assert!(has(cx, "issue-evidence-retry"));
    assert_eq!(label(cx, COUNT).as_deref(), Some("Evidence: 0 items"));

    begin_visit(&board, "2", cx);
    assert_eq!(label(cx, COUNT).as_deref(), Some("Evidence: Loading…"));
    wait_for_evidence(&board, cx);
    assert_eq!(label(cx, COUNT).as_deref(), Some("Evidence: 0 items"));
}

fn begin_reload(board: &Entity<Issues>, cx: &mut VisualTestContext) {
    cx.update(|window, cx| {
        board.update(cx, |board, cx| board.reload_detail(cx));
        window.render_frame(cx);
    });
}

fn reload(board: &Entity<Issues>, cx: &mut VisualTestContext) {
    begin_reload(board, cx);
    wait_for_evidence(board, cx);
}

#[gpui_kit::test]
fn an_unsupported_endpoint_is_retried_only_after_the_scope_changes(cx: &mut TestAppContext) {
    let state = Arc::new(AtomicU16::new(404));
    let fixture = controlled(&state);
    let (board, cx) = open(&fixture, cx);
    wait_for_evidence(&board, cx);
    assert!(!has(cx, "issue-evidence"));
    assert!(!has(cx, COUNT));
    let reads = || {
        fixture
            .mock
            .requests()
            .iter()
            .filter(|request| request.path.contains("/evidence"))
            .count()
    };
    assert_eq!(reads(), 1);
    state.store(1, Ordering::Release);
    reload(&board, cx);
    settle_board(&board, cx, |board| {
        board
            .issue_view
            .snapshot
            .as_ref()
            .is_some_and(|issue| *issue.status() == subspace_api_client::hub::IssueStatus::Loaded)
    });
    assert_eq!(reads(), 1);
    assert!(!has(cx, COUNT));

    change_scope(&board, cx);
    wait_for_evidence(&board, cx);
    assert_eq!(reads(), 2);
    assert_eq!(label(cx, ENTRY).as_deref(), Some("First read"));
}

#[gpui_kit::test]
fn a_replaced_account_can_read_evidence_after_an_unsupported_endpoint(cx: &mut TestAppContext) {
    let unavailable = controlled(&Arc::new(AtomicU16::new(405)));
    let (board, cx) = open(&unavailable, cx);
    wait_for_evidence(&board, cx);
    assert!(!has(cx, COUNT));

    let supported = controlled(&Arc::new(AtomicU16::new(1)));
    attach_hub(&supported, &board, cx);
    board.update(cx, |board, cx| board.open_detail("SUB-1".into(), cx));
    settle_board(&board, cx, |board| board.issue_evidence_count() == Some(1));
    wait_for_evidence(&board, cx);
    assert_eq!(label(cx, ENTRY).as_deref(), Some("First read"));
}

#[gpui_kit::test]
fn returning_to_an_issue_renders_its_cached_rows_during_the_read(cx: &mut TestAppContext) {
    let state = Arc::new(AtomicU16::new(1));
    let fixture = controlled(&state);
    let (board, cx) = open(&fixture, cx);
    wait_for_evidence(&board, cx);
    assert_eq!(label(cx, ENTRY).as_deref(), Some("First read"));

    board.update(cx, |board, cx| {
        board.close_detail(cx);
        board.open_detail("SUB-2".into(), cx);
    });
    settle_board(&board, cx, |board| board.issue_evidence_count() == Some(0));
    wait_for_evidence(&board, cx);
    assert!(!has(cx, ENTRY));

    state.store(2, Ordering::Release);
    begin_visit(&board, "1", cx);
    assert_eq!(label(cx, ENTRY).as_deref(), Some("First read"));
    wait_for_evidence(&board, cx);
    assert_eq!(label(cx, ENTRY).as_deref(), Some("Changed read"));
}

#[gpui_kit::test]
fn a_failed_read_keeps_its_error_visible_until_a_refresh_succeeds(cx: &mut TestAppContext) {
    let state = Arc::new(AtomicU16::new(1));
    let fixture = controlled(&state);
    let (board, cx) = open(&fixture, cx);
    wait_for_evidence(&board, cx);
    state.store(503, Ordering::Release);
    reload(&board, cx);
    assert!(has(cx, ERROR_TEXT));

    begin_reload(&board, cx);
    assert!(has(cx, ERROR_TEXT));
    wait_for_evidence(&board, cx);
    assert!(has(cx, ERROR_TEXT));

    state.store(1, Ordering::Release);
    begin_reload(&board, cx);
    assert!(has(cx, ERROR_TEXT));
    wait_for_evidence(&board, cx);
    assert!(!has(cx, ERROR_TEXT));
    assert_eq!(label(cx, ENTRY).as_deref(), Some("First read"));
}

#[gpui_kit::test]
fn a_refresh_keeps_the_rows_through_pending_equal_changed_and_failed_reads(
    cx: &mut TestAppContext,
) {
    let state = Arc::new(AtomicU16::new(1));
    let fixture = controlled(&state);
    let (board, cx) = open(&fixture, cx);
    wait_for_evidence(&board, cx);
    assert_eq!(label(cx, ENTRY).as_deref(), Some("First read"));
    begin_read(&board, cx);
    assert_eq!(label(cx, ENTRY).as_deref(), Some("First read"));
    assert_eq!(label(cx, COUNT).as_deref(), Some("Evidence: 1 item"));
    wait_for_evidence(&board, cx);
    assert_eq!(label(cx, ENTRY).as_deref(), Some("First read"));

    state.store(2, Ordering::Release);
    reload(&board, cx);
    assert_eq!(label(cx, ENTRY).as_deref(), Some("Changed read"));
    state.store(503, Ordering::Release);
    reload(&board, cx);
    assert_eq!(label(cx, ENTRY).as_deref(), Some("Changed read"));
    assert!(has(cx, "issue-evidence-retry"));
    state.store(2, Ordering::Release);
    cx.update(|window, cx| crate::tests::click_id(window, "issue-evidence-retry", cx));
    wait_for_evidence(&board, cx);
    assert_eq!(label(cx, ENTRY).as_deref(), Some("Changed read"));
    assert!(!has(cx, "issue-evidence-retry"));

    board.update(cx, |board, cx| {
        board.follow_project_access(board.scope_epoch + 1, cx)
    });
    render(cx);
    assert!(!has(cx, ENTRY));
    assert!(!has(cx, COUNT));
}

#[gpui_kit::test]
fn a_pending_issue_read_cannot_populate_a_different_issue(cx: &mut TestAppContext) {
    let state = Arc::new(AtomicU16::new(1));
    let fixture = controlled(&state);
    let (board, cx) = open(&fixture, cx);
    wait_for_evidence(&board, cx);
    begin_read(&board, cx);
    board.update(cx, |board, cx| board.open_detail("SUB-2".into(), cx));
    settle_board(&board, cx, |board| board.issue_evidence_count() == Some(0));
    wait_for_evidence(&board, cx);
    assert!(!has(cx, ENTRY));
    assert_eq!(label(cx, COUNT).as_deref(), Some("Evidence: 0 items"));
}

#[gpui_kit::test]
fn an_issue_from_another_profile_starts_no_evidence_read(cx: &mut TestAppContext) {
    let state = Arc::new(AtomicU16::new(200));
    let fixture = controlled(&state);
    let (board, cx) = open(&fixture, cx);
    wait_for_evidence(&board, cx);
    board.update(cx, |board, cx| {
        board.profile = "another-profile".into();
        let snapshot = board.hub.as_ref().unwrap().snapshot();
        board.follow_issue(&snapshot, cx);
        let read = &board.issue_view.issue_evidence;
        assert!(read.key.is_none());
        assert!(!board.evidence_pending());
    });
}
