//! Keeping your place in the Inbox: coming back reads every loaded page
//! again and keeps the selection, while new filters start from their first
//! page with nothing of the old ones.

use gpui_kit::TestAppContext;
use gpui_kit::test::TestWindowExt as _;
use serde_json::json;
use subspace_api_client::model::NotificationFrom;
use subspace_issues_core::inbox::Shown;

use super::inbox::{MENTION, answer, notification, opened};
use super::inbox_sync::{all_loaded_and_p28_selected, assert_kept, listed, paged};
use super::offline::{Offline, board_with_hub, offline_with, settle_board};
use super::press;
use crate::model::Tab;
use crate::navigator::Pane;

#[gpui_kit::test]
fn coming_back_reads_every_loaded_page_and_keeps_the_selection(cx: &mut TestAppContext) {
    let offline = paged();
    let (board, cx) = board_with_hub(&offline, cx);
    let before = all_loaded_and_p28_selected(&offline, &board, cx);
    press(cx, "1");
    cx.update(|_, cx| assert_eq!(board.read(cx).pane, Pane::List));
    press(cx, "i");
    settle_board(&board, cx, |board| {
        listed(&offline) - before == 3 && !board.inbox.loading
    });
    assert_kept(&board, cx);
}

#[gpui_kit::test]
fn coming_back_after_the_filters_change_reads_their_first_page(cx: &mut TestAppContext) {
    let offline = paged();
    let (board, cx) = board_with_hub(&offline, cx);
    all_loaded_and_p28_selected(&offline, &board, cx);
    // Back before the new filters' first page lands.
    board.update_in(cx, |board, window, cx| {
        board.set_inbox_shown(Shown::All, cx);
        board.set_tab(Tab::MyIssues, cx);
        board.open_inbox(window, cx);
    });
    settle_board(&board, cx, |board| !board.inbox.loading);
    cx.update(|_, cx| assert_eq!(board.read(cx).inbox.rows.items().len(), 25));
}

/// The Inbox's notifications, with only Orbit's comment from agents.
fn agents_listed_apart() -> Offline {
    offline_with(|request| {
        let route = request.path.split('?').next();
        if request.method == "GET"
            && route == Some("/api/v1/notifications")
            && request.path.contains("from=agents")
        {
            let orbit = ("user-orbit", "agent");
            let comment = notification("n-2", "issueCommentAdded", orbit, 10, json!({}));
            let page = json!({"items": [comment], "nextCursor": null});
            return Some((200, page.to_string()));
        }
        answer(&request.method, &request.path).map(|value| (200, value.to_string()))
    })
}

#[gpui_kit::test]
fn new_filters_list_no_row_read_under_the_old_ones(cx: &mut TestAppContext) {
    let offline = agents_listed_apart();
    let (board, cx) = opened(&offline, cx);
    // Grace's mention, read in Unread, stays put there.
    cx.update(|window, cx| window.click(MENTION, cx));
    cx.update(|_, cx| {
        assert!(
            board
                .read(cx)
                .inbox
                .rows
                .get("n-1")
                .is_some_and(|row| row.is_read)
        )
    });
    // Agents, with a hint's read asked for after it, which lands alone.
    board.update(cx, |board, cx| {
        board.set_inbox_from(Some(NotificationFrom::Agents), cx);
        board.follow_inbox(cx);
    });
    settle_board(&board, cx, |board| !board.inbox.loading);
    cx.update(|_, cx| {
        let inbox = &board.read(cx).inbox;
        assert_eq!(inbox.rows.ids(), ["n-2"]);
        assert!(inbox.selection.is_empty());
        assert_eq!(inbox.next, None);
    });
}
