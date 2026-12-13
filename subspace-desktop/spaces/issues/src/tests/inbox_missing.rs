//! A service without an inbox: a 404 from the notification routes hides
//! the Inbox for that origin and account, through access changes and
//! reconnects, until another account.

use gpui_kit::{Entity, TestAppContext, VisualTestContext};
use subspace_framework::core::Secret;
use subspace_framework::dashboard::Dashboard as _;

use super::inbox_sync::requested;
use super::offline::{Offline, board_with_hub, offline_with, settle_board};
use super::{has, press, render};
use crate::Issues;

/// The board on a service whose notification routes answer 404, once the
/// Inbox has gone.
fn without_inbox(cx: &mut TestAppContext) -> (Offline, Entity<Issues>, &mut VisualTestContext) {
    let offline = offline_with(|request| {
        request
            .path
            .starts_with("/api/v1/notifications")
            .then(|| (404, "{}".into()))
    });
    let (board, cx) = board_with_hub(&offline, cx);
    settle_board(&board, cx, |board| {
        board.is_ready() && !board.inbox.available()
    });
    (offline, board, cx)
}

#[gpui_kit::test]
fn a_service_without_an_inbox_shows_no_trace_of_it(cx: &mut TestAppContext) {
    let (_offline, board, cx) = without_inbox(cx);
    press(cx, "i");
    render(cx);
    assert!(!has(cx, "issues-nav-view:inbox"));
    assert!(!has(cx, "issues-inbox"));
    assert_eq!(cx.update(|_, cx| board.read(cx).badge(cx)), None);
}

#[gpui_kit::test]
fn a_service_without_an_inbox_stays_without_one_until_another_account(cx: &mut TestAppContext) {
    let (offline, board, cx) = without_inbox(cx);
    let counted = || requested(&offline, "GET", "/api/v1/notifications/unread-counts");
    let before = counted();
    let api = format!("{}/api", offline.mock.base_url());
    let install = |cx: &mut VisualTestContext, jwt: Option<&str>| {
        let (hub, address) = crate::fixture::hub_for(Some(&api), jwt.map(Secret::new)).unwrap();
        cx.update(|_, cx| crate::link::install(cx, hub, Some(address)));
        board.update(cx, |board, cx| board.watch_inbox(cx));
    };
    // Access changes, then the same account comes back on a new hub.
    board.update(cx, |board, cx| board.reset_inbox(cx));
    install(cx, None);
    cx.run_until_parked();
    cx.update(|_, cx| assert!(!board.read(cx).inbox.available()));
    assert_eq!(counted(), before, "the same account asks no more");
    install(cx, Some("another-account"));
    cx.update(|_, cx| assert!(board.read(cx).inbox.available(), "another account asks"));
    settle_board(&board, cx, |board| !board.inbox.available());
    assert!(counted() > before);
}
