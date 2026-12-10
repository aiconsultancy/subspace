//! A folded group's first page against the hub: a page that came back
//! empty ends its group only for the list it was read for, and only a
//! read the hub queued counts. Every replacement list reads it again.

use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

use gpui_kit::test::TestWindowExt as _;
use gpui_kit::{Entity, TestAppContext, VisualTestContext};
use subspace_framework::dashboard::{Dashboard as _, ListDashboard as _};
use subspace_issues_core::listing::Status;

use super::offline::{
    DONE, Offline, STARTED, board_with_hub, fixture_hub, offline, settle_board, wait_for,
};
use super::{press, render, row_name, row_shown};
use crate::{Issues, lines, link};

#[gpui_kit::test]
fn a_cancelled_first_page_is_read_again_after_an_offline_reload(cx: &mut TestAppContext) {
    let offline = offline();
    offline.switches.hold_pages.store(true, Ordering::Relaxed);
    let (board, cx) = board_with_hub(&offline, cx);
    settle_board(&board, cx, |board| board.listing.content().is_some());
    unfold_done(&board, cx);
    wait_for(|| done_reads(&offline) == 1);
    offline
        .switches
        .offline_lists
        .store(true, Ordering::Relaxed);
    board.update(cx, |board, cx| board.reload_list(cx));
    let more = release_page_after_offline_reload(&board, &offline, cx);
    assert_ne!(
        more,
        subspace_issues_core::listing::More::None,
        "cancellation is not an empty completion"
    );
    settle_board(&board, cx, |board| done_rows(board) == Some(1));
    assert_eq!(done_reads(&offline), 2, "the cancelled page was retried");
}

#[gpui_kit::test]
fn unfolding_during_a_failed_reload_does_not_complete_an_unqueued_page(cx: &mut TestAppContext) {
    let offline = offline();
    let (board, cx) = board_with_hub(&offline, cx);
    settle_board(&board, cx, |board| board.listing.content().is_some());
    offline.switches.hold_lists.store(true, Ordering::Relaxed);
    offline.switches.hold_pages.store(true, Ordering::Relaxed);
    offline
        .switches
        .offline_lists
        .store(true, Ordering::Relaxed);
    board.update(cx, |board, cx| board.reload_list(cx));
    unfold_done(&board, cx);
    board.update(cx, |board, cx| board.poll_hub(cx));
    assert_eq!(done_reads(&offline), 0, "the reload refused a page read");
    offline.switches.hold_lists.store(false, Ordering::Relaxed);
    let more = release_page_after_offline_reload(&board, &offline, cx);
    assert_ne!(
        more,
        subspace_issues_core::listing::More::None,
        "no page completed"
    );
    settle_board(&board, cx, |board| done_rows(board) == Some(1));
    assert_eq!(done_reads(&offline), 1, "the open group can still be read");
}

#[gpui_kit::test]
fn a_failed_reload_still_asks_for_a_cancelled_nested_first_page(cx: &mut TestAppContext) {
    let offline = offline();
    let (board, cx) = board_with_hub(&offline, cx);
    settle_board(&board, cx, |board| board.listing.content().is_some());
    offline.switches.hold_pages.store(true, Ordering::Relaxed);
    board.update(cx, |board, cx| board.toggle_sub_issues(cx));
    settle_board(&board, cx, |_| done_reads(&offline) == 1);
    offline.switches.fail_lists.store(true, Ordering::Relaxed);
    board.update(cx, |board, cx| board.reload_list(cx));
    settle_board(&board, cx, |board| {
        matches!(board.listing.status(), Status::Failed(_)) && board.listing.content().is_none()
    });
    offline.switches.hold_pages.store(false, Ordering::Relaxed);
    // The failed snapshot still carried the hub's groups: the page the
    // reload cancelled is asked for before the failure clears the rows.
    settle_board(&board, cx, |_| done_reads(&offline) == 2);
}

#[gpui_kit::test]
fn show_more_during_a_reload_pages_once_the_list_settles(cx: &mut TestAppContext) {
    let offline = offline();
    let (board, cx) = board_with_hub(&offline, cx);
    settle_board(&board, cx, |board| board.listing.content().is_some());
    offline.switches.hold_lists.store(true, Ordering::Relaxed);
    board.update(cx, |board, cx| board.reload_list(cx));
    board.update(cx, |board, cx| board.read_more(STARTED, cx));
    board.update(cx, |board, cx| board.poll_hub(cx));
    offline.switches.hold_lists.store(false, Ordering::Relaxed);
    settle_board(&board, cx, |board| started_rows(board) == Some(2));
}

#[gpui_kit::test]
fn show_more_the_board_sent_while_the_hub_reloaded_pages_once_it_settles(cx: &mut TestAppContext) {
    let offline = offline();
    let (board, cx) = board_with_hub(&offline, cx);
    settle_board(&board, cx, |board| board.listing.content().is_some());
    let hub = cx.update(|_, cx| link::current(cx).unwrap().hub);
    let query = cx.update(|_, cx| board.read(cx).choice().query());
    offline.switches.hold_lists.store(true, Ordering::Relaxed);
    hub.reload(query).unwrap();
    board.update(cx, |board, cx| board.read_more(STARTED, cx));
    offline.switches.hold_lists.store(false, Ordering::Relaxed);
    settle_board(&board, cx, |board| started_rows(board) == Some(2));
}

#[gpui_kit::test]
fn nested_view_loads_done_children_under_an_open_parent(cx: &mut TestAppContext) {
    let offline = offline();
    offline
        .switches
        .nested_done_child
        .store(true, Ordering::Relaxed);
    let (board, cx) = board_with_hub(&offline, cx);
    settle_board(&board, cx, |board| board.listing.content().is_some());
    assert_eq!(done_reads(&offline), 0);
    board.update(cx, |board, cx| board.toggle_sub_issues(cx));
    settle_board(&board, cx, |board| done_rows(board) == Some(1));
    render(cx);
    assert!(cx.update(|_, cx| board.read(cx).list().is_folded(&lines::group_key(DONE))));
    assert!(row_shown(cx, "issue:3"));
    cx.update(|window, _| {
        let parent = window.find("issues-lead:issue:1").bounds();
        let child = window.find("issues-lead:issue:3").bounds();
        assert!(child.left() > parent.left() && child.top() > parent.top());
    });
    assert!(
        row_name(&board, "issue:3", cx).is_some_and(|label| label.ends_with("sub-issue of SUB-1"))
    );
}

/// Observe the failed Reload before letting its waiting page complete.
fn release_page_after_offline_reload(
    board: &Entity<Issues>,
    offline: &Offline,
    cx: &mut VisualTestContext,
) -> subspace_issues_core::listing::More {
    settle_board(board, cx, |board| board.listing.offline().is_some());
    let more = cx.update(|_, cx| board.read(cx).listing.content().unwrap().groups()[1].more);
    offline.switches.hold_pages.store(false, Ordering::Relaxed);
    more
}

fn done_reads(offline: &Offline) -> usize {
    offline
        .mock
        .requests()
        .iter()
        .filter(|request| request.path.contains(DONE))
        .count()
}

/// The started group's rows, once the board has its content.
fn started_rows(board: &Issues) -> Option<usize> {
    Some(board.listing.content()?.groups().first()?.rows.len())
}

/// The Done group's rows, once the board has its content.
fn done_rows(board: &Issues) -> Option<usize> {
    Some(board.listing.content()?.groups().get(1)?.rows.len())
}

/// Unfolds Done with Enter, as the list does.
fn unfold_done(board: &Entity<Issues>, cx: &mut VisualTestContext) {
    board.update(cx, |board, _| board.list.select(lines::group_key(DONE)));
    press(cx, "enter");
}

fn grouped_reads(offline: &Offline) -> usize {
    let requests = offline.mock.requests();
    requests
        .iter()
        .filter(|request| {
            request.path.contains("issues/groups") && !request.path.contains("limitPerGroup=0")
        })
        .count()
}

/// A completed empty page, whose marker must be forgotten on replacement.
fn done_empty<'a>(
    offline: &Offline,
    cx: &'a mut TestAppContext,
) -> (Entity<Issues>, &'a mut VisualTestContext) {
    offline.switches.empty_pages.store(true, Ordering::Relaxed);
    let (board, cx) = board_with_hub(offline, cx);
    settle_board(&board, cx, |board| board.listing.content().is_some());
    unfold_done(&board, cx);
    settle_board(&board, cx, |board| {
        board.listing.content().unwrap().groups()[1].more
            == subspace_issues_core::listing::More::None
    });
    assert_eq!(cx.update(|_, cx| done_rows(board.read(cx))), Some(0));
    offline.switches.empty_pages.store(false, Ordering::Relaxed);
    (board, cx)
}

#[gpui_kit::test]
fn returning_to_a_replaced_list_reads_dones_first_page_again(cx: &mut TestAppContext) {
    let offline = offline();
    let (board, cx) = done_empty(&offline, cx);
    cx.update(|window, cx| board.update(cx, |board, cx| board.deactivate(window, cx)));
    let hub = cx.update(|_, cx| link::current(cx).unwrap().hub);
    let installation = hub.snapshot().list_id();
    let reads = done_reads(&offline);
    // No timestamp is stale too, including on systems whose clock cannot
    // represent an instant a minute ago.
    hub.set_list_updated_at_for_test(Instant::now().checked_sub(Duration::from_secs(61)));
    offline.switches.hold_lists.store(true, Ordering::Relaxed);
    cx.update(|window, cx| board.update(cx, |board, cx| board.activate(window, cx)));
    assert!(
        hub.snapshot().list_loading(),
        "the unchanged query took the stale path"
    );
    assert!(hub.snapshot().list().is_some(), "no cleared-list interval");
    offline.switches.hold_lists.store(false, Ordering::Relaxed);
    wait_for(|| hub.snapshot().list_id() != installation);
    settle_board(&board, cx, |board| done_rows(board) == Some(1));
    assert_eq!(done_reads(&offline), reads + 1);
}

#[gpui_kit::test]
fn replacing_the_hub_forgets_empty_pages_even_when_list_ids_match(cx: &mut TestAppContext) {
    let first = offline();
    let (board, cx) = done_empty(&first, cx);
    let old = cx.update(|_, cx| link::current(cx).unwrap().hub);
    let second = offline();
    let (hub, address) = fixture_hub(&second);
    let query = cx.update(|_, cx| board.read(cx).choice().query());
    hub.activate(query).unwrap();
    wait_for(|| hub.snapshot().list().is_some());
    assert_eq!(hub.snapshot().list_id(), old.snapshot().list_id());
    assert_eq!(hub.snapshot().generation(), old.snapshot().generation());
    second.switches.hold_pages.store(true, Ordering::Relaxed);
    cx.update(|_, cx| link::install(cx, hub, Some(address)));
    cx.run_until_parked();
    wait_for(|| done_reads(&second) == 1);
    second.switches.hold_pages.store(false, Ordering::Relaxed);
    let deadline = Instant::now() + Duration::from_secs(10);
    while cx.update(|_, cx| done_rows(board.read(cx))) != Some(1) {
        assert!(
            Instant::now() < deadline,
            "the new responder didn't refresh the board"
        );
        cx.executor().advance_clock(Duration::from_millis(100));
        cx.run_until_parked();
        std::thread::sleep(Duration::from_millis(5));
    }
    assert_eq!(
        done_reads(&second),
        1,
        "the new hub's Done page is independent"
    );
}

#[gpui_kit::test]
fn cursor_recovery_reads_dones_first_page_again(cx: &mut TestAppContext) {
    let offline = offline();
    let (board, cx) = done_empty(&offline, cx);
    let lists = grouped_reads(&offline);
    let pages = done_reads(&offline);
    let hub = cx.update(|_, cx| link::current(cx).unwrap().hub);
    let installation = hub.snapshot().list_id();
    offline
        .switches
        .refuse_cursors
        .store(true, Ordering::Relaxed);
    board.update(cx, |board, cx| board.read_more("state-started", cx));
    settle_board(&board, cx, |board| {
        hub.snapshot().list_id() != installation
            && done_reads(&offline) > pages
            && done_rows(board) == Some(1)
    });
    assert_eq!(
        grouped_reads(&offline),
        lists + 1,
        "a real replacement list"
    );
    assert_eq!(
        done_reads(&offline),
        pages + 1,
        "Done was read after recovery"
    );
}

#[gpui_kit::test]
fn reload_reads_a_once_empty_group_again(cx: &mut TestAppContext) {
    let offline = offline();
    let (board, cx) = done_empty(&offline, cx);
    offline.switches.hold_lists.store(true, Ordering::Relaxed);
    board.update(cx, |board, cx| board.reload_list(cx));
    board.update(cx, |board, cx| board.poll_hub(cx));
    offline.switches.hold_lists.store(false, Ordering::Relaxed);
    settle_board(&board, cx, |board| done_rows(board) == Some(1));
    cx.update(|_, cx| assert!(!board.read(cx).busy(cx)));
}

#[gpui_kit::test]
fn a_nested_empty_first_page_is_not_asked_again_on_the_next_snapshot(cx: &mut TestAppContext) {
    let offline = offline();
    offline.switches.empty_pages.store(true, Ordering::Relaxed);
    let (board, cx) = board_with_hub(&offline, cx);
    settle_board(&board, cx, |board| board.listing.content().is_some());
    board.update(cx, |board, cx| board.toggle_sub_issues(cx));
    settle_board(&board, cx, |board| {
        board.listing.content().is_some_and(|content| {
            content.groups()[1].more == subspace_issues_core::listing::More::None
        })
    });
    assert_eq!(
        done_reads(&offline),
        1,
        "the empty first page was asked for once"
    );
}
