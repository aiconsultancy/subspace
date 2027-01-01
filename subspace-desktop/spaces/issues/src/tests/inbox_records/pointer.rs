//! The row under the pointer: its record is read before its menu opens.

use gpui_kit::TestAppContext;
use gpui_kit::test::TestWindowExt as _;
use serde_json::json;

use super::{SEVENTH, SUBSCRIPTION, is_read, listed, named, refresh};
use crate::Issues;
use crate::inbox::Target;
use crate::tests::inbox::{AGENT_COMMENT, DECISION_COMMENT, MENTION, answer, toasts};
use crate::tests::inbox_sync::requested;
use crate::tests::offline::{board_with_hub, offline_with, settle_board};
use crate::tests::{press, render};

#[gpui_kit::test]
fn a_hover_reads_only_the_row_it_reaches(cx: &mut TestAppContext) {
    // This API sends no identifiers, so every row waits for its record.
    let offline = offline_with(|request| {
        if request.path == "/api/v1/decisions/decision-1" {
            return Some((500, "{}".into()));
        }
        answer(&request.method, &request.path).map(|value| (200, value.to_string()))
    });
    let (board, cx) = board_with_hub(&offline, cx);
    settle_board(&board, cx, |board| {
        board.is_ready() && board.inbox.counts.is_some()
    });
    press(cx, "i");
    let failed = |board: &Issues| {
        let decision = Target::Decision("decision-1".into());
        board.inbox.records.failed(&decision)
    };
    settle_board(&board, cx, failed);
    render(cx);
    for row in [MENTION, AGENT_COMMENT, MENTION] {
        cx.update(|window, cx| window.hover(row, cx));
        assert!(cx.update(|_, cx| failed(board.read(cx))), "asked at {row}");
    }
    cx.update(|window, cx| window.hover(DECISION_COMMENT, cx));
    assert!(!cx.update(|_, cx| failed(board.read(cx))), "its own row");
}

#[gpui_kit::test]
fn a_refresh_reads_the_row_under_a_resting_pointer_again(cx: &mut TestAppContext) {
    let offline = named();
    let (board, cx) = listed(&offline, cx);
    let reads = || requested(&offline, "GET", "/api/v1/issues/issue-7");
    cx.update(|window, cx| window.hover(SEVENTH, cx));
    settle_board(&board, cx, is_read(7));
    assert_eq!(reads(), 1);
    refresh(&offline, &board, cx);
    settle_board(&board, cx, |_| reads() == 2);
    // Once it has left there is no need.
    cx.update(|window, cx| window.hover("issues-inbox-row:n-0", cx));
    refresh(&offline, &board, cx);
    assert_eq!(reads(), 2);
}

#[gpui_kit::test]
fn the_first_right_click_offers_to_unfollow_before_the_record_is_read(cx: &mut TestAppContext) {
    let offline = named();
    let (board, cx) = listed(&offline, cx);
    let (said, _subscription) = toasts(&board, cx);
    cx.update(|window, cx| window.right_click(SEVENTH, cx));
    cx.update(|_, cx| assert!(!is_read(7)(board.read(cx)), "the menu came first"));
    render(cx);
    cx.update(|window, cx| {
        let menu = window.within("popup-menu");
        let offers = |item: &usize| {
            let found = menu.try_find(*item);
            found.is_some_and(|item| item.label() == Some("Follow or unfollow SUB-7"))
        };
        let item = (0..12).find(offers).expect("the menu offers it");
        window.within("popup-menu").click(item, cx);
    });
    settle_board(&board, cx, |_| !said.borrow().is_empty());
    let requests = offline.mock.requests();
    let written = requests.iter().find(|seen| seen.method == "PUT").unwrap();
    assert_eq!(written.path, SUBSCRIPTION);
    assert_eq!(written.body, json!({"subscribed": false}).to_string());
    let text = said.borrow()[0].text.to_string();
    assert!(text.starts_with("Unfollowed SUB-"), "{text}");
}
