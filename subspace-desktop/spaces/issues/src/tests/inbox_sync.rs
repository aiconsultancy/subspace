//! The Inbox keeping up with the service: a badge before Issues shows and
//! after a new sign-in, a refresh or a NETT stream's end that keeps every
//! loaded page, records read again after a failure, a right-click that does
//! not read a row, and Mark N read with an Undo that puts rows back only
//! into the list they left.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::Instant;

use gpui_kit::test::TestWindowExt as _;
use gpui_kit::{Entity, TestAppContext, VisualTestContext};
use serde_json::{Value, json};
use subspace_framework::dashboard::{Dashboard as _, Toast};

use super::inbox::{DECISION_COMMENT, answer, fixture, notification, opened, posted, toasts};
use super::offline::{Offline, board_with_hub, fixture_hub, offline_with, settle_board};
use super::{press, render};
use crate::Issues;
use crate::inbox::Target;

fn requested(offline: &Offline, method: &str, route: &str) -> usize {
    let requests = offline.mock.requests();
    let matching = requests.iter().filter(|request| {
        request.method == method && request.path.split('?').next() == Some(route)
    });
    matching.count()
}

fn listed(offline: &Offline) -> usize {
    requested(offline, "GET", "/api/v1/notifications")
}

fn reply(value: &Value) -> Option<(u16, String)> {
    Some((200, value.to_string()))
}

/// Runs the Inbox's own watch, as its timer does, while Issues has not shown.
fn settle_watch(
    board: &Entity<Issues>,
    cx: &mut VisualTestContext,
    done: impl Fn(&Issues) -> bool,
) {
    let deadline = Instant::now() + std::time::Duration::from_secs(10);
    loop {
        cx.run_until_parked();
        board.update(cx, |board, cx| board.watch_inbox(cx));
        if cx.update(|_, cx| done(board.read(cx))) {
            return;
        }
        assert!(Instant::now() < deadline, "the Inbox's watch didn't settle");
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
}

fn counted(offline: &Offline) -> usize {
    requested(offline, "GET", "/api/v1/notifications/unread-counts")
}

#[gpui_kit::test]
fn the_badge_counts_before_issues_shows_and_starts_again_for_a_new_hub(cx: &mut TestAppContext) {
    let offline = fixture();
    let (board, cx) = super::mount(cx);
    cx.executor().allow_parking();
    let install = |cx: &mut VisualTestContext| {
        let (hub, address) = fixture_hub(&offline);
        cx.update(|_, cx| crate::link::install(cx, hub, Some(address)));
    };
    install(cx);
    settle_watch(&board, cx, |board| board.inbox.counts.is_some());
    let badge = cx.update(|_, cx| board.read(cx).badge(cx));
    assert_eq!(badge.as_deref(), Some("2"), "Issues has not shown");
    let before = counted(&offline);
    // Another account's hub, as after a sign-in while Issues is hidden.
    install(cx);
    board.update(cx, |board, cx| board.watch_inbox(cx));
    cx.update(|_, cx| assert!(board.read(cx).inbox.counts.is_none(), "the old count goes"));
    settle_watch(&board, cx, |board| board.inbox.counts.is_some());
    assert!(counted(&offline) > before, "the new hub's counts are read");
}

/// Thirty notifications, newest first, which the service lists at most ten
/// at a time, so a read of more follows its cursors.
fn paged() -> Offline {
    offline_with(|request| {
        let (route, query) = request.path.split_once('?').unwrap_or((&request.path, ""));
        if request.method != "GET" || route != "/api/v1/notifications" {
            return answer(&request.method, &request.path).map(|value| (200, value.to_string()));
        }
        let number = |name: &str| {
            let pairs = query.split('&').filter_map(|pair| pair.split_once('='));
            let mut values = pairs.filter(|(key, _)| *key == name);
            values.find_map(|(_, value)| value.parse::<usize>().ok())
        };
        let from = number("cursor").unwrap_or(0);
        let to = (from + number("limit").unwrap_or(25).min(10)).min(30);
        let grace = ("user-grace", "human");
        let items: Vec<Value> = (from..to)
            .map(|index| {
                let id = format!("p-{index:02}");
                let minutes = i64::try_from(index).unwrap_or(0) + 1;
                notification(
                    &id,
                    "mentioned",
                    grace,
                    minutes,
                    json!({"issueId": "issue-1"}),
                )
            })
            .collect();
        let next = (to < 30).then(|| to.to_string());
        reply(&json!({"items": items, "nextCursor": next}))
    })
}

#[gpui_kit::test]
fn a_refresh_keeps_every_loaded_page_and_the_selection_in_them(cx: &mut TestAppContext) {
    let offline = paged();
    let (board, cx) = board_with_hub(&offline, cx);
    let before = all_loaded_and_p28_selected(&offline, &board, cx);
    board.update(cx, |board, cx| board.follow_inbox(cx));
    settle_board(&board, cx, |board| !board.inbox.loading);
    assert_eq!(
        listed(&offline) - before,
        3,
        "three pages through the cursors"
    );
    assert_kept(&board, cx);
}

/// On NETT the update stream moves the scope epoch whenever it ends, as on
/// a network blip or a sleep; the Inbox reads its rows again in place.
#[gpui_kit::test]
fn a_scope_epoch_that_moved_alone_reads_the_rows_again_in_place(cx: &mut TestAppContext) {
    let offline = paged();
    let (board, cx) = board_with_hub(&offline, cx);
    cx.executor().allow_parking();
    let before = all_loaded_and_p28_selected(&offline, &board, cx);
    let era = cx.update(|_, cx| board.read(cx).inbox.era());
    let hub = cx.update(|_, cx| board.read(cx).inbox.hub());
    hub.expect("the Inbox's hub").announce_scope_for_test();
    settle_watch(&board, cx, |board| {
        listed(&offline) - before == 3 && !board.inbox.loading
    });
    assert_eq!(
        cx.update(|_, cx| board.read(cx).inbox.era()),
        era,
        "no reset"
    );
    assert_kept(&board, cx);
}

/// Opens the Inbox, loads all 30 rows and selects p-28. Returns how many
/// list reads that took.
fn all_loaded_and_p28_selected(
    offline: &Offline,
    board: &Entity<Issues>,
    cx: &mut VisualTestContext,
) -> usize {
    settle_board(board, cx, |board| board.inbox.counts.is_some());
    press(cx, "i");
    settle_board(board, cx, |board| board.inbox.rows.items().len() == 25);
    board.update(cx, |board, cx| board.show_more_inbox(cx));
    settle_board(board, cx, |board| board.inbox.rows.items().len() == 30);
    board.update(cx, |board, cx| board.context_select_inbox_row("p-28", cx));
    listed(offline)
}

fn assert_kept(board: &Entity<Issues>, cx: &mut VisualTestContext) {
    cx.update(|_, cx| {
        let inbox = &board.read(cx).inbox;
        assert_eq!(inbox.rows.items().len(), 30);
        assert_eq!(inbox.selection.focus(), Some("p-28"));
    });
}

#[gpui_kit::test]
fn a_right_click_selects_a_row_without_reading_it(cx: &mut TestAppContext) {
    let offline = fixture();
    let (board, cx) = opened(&offline, cx);
    cx.update(|window, cx| window.right_click(DECISION_COMMENT, cx));
    cx.run_until_parked();
    cx.update(|_, cx| {
        let inbox = &board.read(cx).inbox;
        assert_eq!(inbox.selection.focus(), Some("n-3"));
        assert!(inbox.notification("n-3").is_some_and(|item| !item.is_read));
    });
    assert_eq!(posted(&offline, "n-3/read"), 0);
}

/// The fixture, but after Mark read for every match Unread lists nothing
/// until a notification is unread again.
fn marking() -> Offline {
    let marked = Arc::new(AtomicBool::new(false));
    offline_with(move |request| {
        let route = request.path.split('?').next().unwrap_or(&request.path);
        match (request.method.as_str(), route) {
            ("POST", "/api/v1/notifications/read-all") => marked.store(true, Ordering::SeqCst),
            ("POST", route) if route.ends_with("/unread") => marked.store(false, Ordering::SeqCst),
            ("GET", "/api/v1/notifications") if marked.load(Ordering::SeqCst) => {
                return reply(&json!({"items": [], "nextCursor": null}));
            }
            _ => {}
        }
        answer(&request.method, &request.path).map(|value| (200, value.to_string()))
    })
}

/// Opens the Inbox and runs Mark N read until Unread is empty; the toast is
/// the mark's.
fn marked_all<'a>(
    offline: &Offline,
    cx: &'a mut TestAppContext,
) -> (Entity<Issues>, &'a mut VisualTestContext, Toast) {
    let (board, cx) = opened(offline, cx);
    let (seen, _subscription) = toasts(&board, cx);
    cx.update(|window, cx| window.click("issues-inbox-mark", cx));
    settle_board(&board, cx, |board| board.inbox.rows.is_empty());
    let toast = seen.borrow().last().cloned().unwrap();
    (board, cx, toast)
}

#[gpui_kit::test]
fn mark_n_read_covers_what_the_filters_match_and_undo_restores_it(cx: &mut TestAppContext) {
    let offline = fixture();
    let (board, cx, toast) = marked_all(&offline, cx);
    assert_eq!(posted(&offline, "read-all"), 1);
    assert_eq!(toast.text.as_ref(), "Marked 3 read.");
    let undo = toast.action.unwrap();
    assert_eq!(undo.label.as_ref(), "Undo");
    cx.update(|window, cx| (undo.run)(window, cx));
    settle_board(&board, cx, |_| posted(&offline, "n-3/unread") == 1);
    cx.update(|_, cx| assert_eq!(board.read(cx).inbox.rows.items().len(), 3));
}

#[gpui_kit::test]
fn undo_after_the_filters_change_writes_and_reads_the_list_again(cx: &mut TestAppContext) {
    let offline = marking();
    let (board, cx, toast) = marked_all(&offline, cx);
    let undo = toast.action.unwrap();
    cx.update(|window, cx| window.click("issues-inbox-chip:Comments", cx));
    settle_board(&board, cx, |board| !board.inbox.loading);
    cx.update(|window, cx| (undo.run)(window, cx));
    cx.update(|_, cx| assert!(board.read(cx).inbox.rows.is_empty(), "not put back here"));
    settle_board(&board, cx, |board| board.inbox.rows.items().len() == 3);
    assert_eq!(posted(&offline, "n-3/unread"), 1);
    cx.update(|_, cx| assert_eq!(board.read(cx).inbox.filter.chips.len(), 1));
}

#[gpui_kit::test]
fn mark_n_read_says_when_more_matched_than_it_found(cx: &mut TestAppContext) {
    let offline = offline_with(|request| {
        let read_all = request.path == "/api/v1/notifications/read-all";
        let answered = answer(&request.method, &request.path);
        let value = if read_all {
            Some(json!({"count": 5}))
        } else {
            answered
        };
        value.map(|value| (200, value.to_string()))
    });
    let (board, cx) = opened(&offline, cx);
    let (seen, _subscription) = toasts(&board, cx);
    let before = listed(&offline);
    cx.update(|window, cx| window.click("issues-inbox-mark", cx));
    settle_board(&board, cx, |_| listed(&offline) > before + 1);
    let text = seen.borrow().last().map(|toast| toast.text.to_string());
    assert_eq!(
        text.as_deref(),
        Some("Marked 5 read. 2 arrived as it ran, and Undo leaves them read.")
    );
}

#[gpui_kit::test]
fn a_decision_that_failed_to_read_is_read_again_and_opening_it_says_so(cx: &mut TestAppContext) {
    let reads = Arc::new(AtomicUsize::new(0));
    let offline = offline_with(move |request| {
        let decision = request.path == "/api/v1/decisions/decision-1";
        if decision && reads.fetch_add(1, Ordering::SeqCst) == 0 {
            return Some((500, "{}".into()));
        }
        answer(&request.method, &request.path).map(|value| (200, value.to_string()))
    });
    let (board, cx) = board_with_hub(&offline, cx);
    settle_board(&board, cx, |board| board.inbox.counts.is_some());
    press(cx, "i");
    let decision = Target::Decision("decision-1".into());
    settle_board(&board, cx, |board| board.inbox.records.failed(&decision));
    render(cx);
    let (seen, _subscription) = toasts(&board, cx);
    cx.update(|window, cx| window.double_click(DECISION_COMMENT, cx));
    let text = seen.borrow().last().map(|toast| toast.text.to_string());
    assert_eq!(
        text.as_deref(),
        Some("Reading the decision. Open it again in a moment.")
    );
    settle_board(&board, cx, |board| {
        board.inbox.records.get(&decision).is_some()
    });
}
