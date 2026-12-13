//! The Inbox's own schedule follows automatic refresh: with it off, the
//! watch reads nothing on its own, while Reload still reads.

use std::time::Duration;

use gpui_kit::{Entity, TestAppContext, VisualTestContext};
use subspace_framework::dashboard::Dashboard as _;
use subspace_framework::dashboard::refresh::Preferences;

use super::inbox::{fixture, opened};
use super::inbox_sync::requested;
use super::offline::{Offline, settle_board};
use crate::Issues;

/// How often the counts and the list have been read.
fn reads(offline: &Offline) -> (usize, usize) {
    (
        requested(offline, "GET", "/api/v1/notifications/unread-counts"),
        requested(offline, "GET", "/api/v1/notifications"),
    )
}

/// Load and refresh Spaces automatically, for Issues.
fn automatic(enabled: bool, cx: &mut VisualTestContext) {
    let preferences = Preferences {
        enabled,
        interval_seconds: None,
    };
    cx.update(|_, cx| preferences.save(crate::ID, cx));
}

/// One look of the watch with its schedule due, then time for any read it
/// started to reach the service.
fn look_when_due(board: &Entity<Issues>, cx: &mut VisualTestContext) {
    board.update(cx, |board, cx| {
        board.overdue_inbox_reconcile();
        board.watch_inbox(cx);
    });
    for _ in 0..20 {
        cx.run_until_parked();
        std::thread::sleep(Duration::from_millis(10));
    }
}

#[gpui_kit::test]
fn the_inbox_reads_on_its_own_only_while_automatic_refresh_is_on(cx: &mut TestAppContext) {
    let offline = fixture();
    let (board, cx) = opened(&offline, cx);
    automatic(false, cx);
    let before = reads(&offline);
    look_when_due(&board, cx);
    assert_eq!(reads(&offline), before, "no timed read with it off");

    cx.update(|window, cx| board.update(cx, |board, cx| board.reload(window, cx)));
    settle_board(&board, cx, |_| reads(&offline).0 > before.0);
    assert!(
        reads(&offline).1 > before.1,
        "Reload reads the list as well"
    );

    automatic(true, cx);
    let before = reads(&offline);
    look_when_due(&board, cx);
    settle_board(&board, cx, |_| reads(&offline).0 > before.0);
    assert!(
        reads(&offline).1 > before.1,
        "the schedule reads the list too"
    );
}
