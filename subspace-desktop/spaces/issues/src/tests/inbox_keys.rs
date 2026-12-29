//! The Inbox's keys around its day headings: a click on a heading folds the
//! day and leaves the keys with the rows, and a heading the keyboard reached
//! folds on Enter or Space until a list key gives the keys back.

use gpui_kit::test::TestWindowExt as _;
use gpui_kit::{Entity, TestAppContext, VisualTestContext};

use super::inbox::{fixture, opened};
use super::offline::settle_board;
use super::{press, render};
use crate::Issues;

const TODAY: &str = "issues-inbox-day:Today";

fn folded(board: &Entity<Issues>, cx: &mut VisualTestContext) -> bool {
    cx.update(|_, cx| !board.read(cx).inbox.folded.is_empty())
}

/// Enter on the selected row opens its issue, and the days stay unfolded.
fn enter_opens_the_row(board: &Entity<Issues>, cx: &mut VisualTestContext) {
    press(cx, "enter");
    settle_board(board, cx, |board| {
        board
            .issue_view
            .snapshot
            .as_ref()
            .is_some_and(|issue| issue.identifier() == "SUB-1")
    });
    assert!(!folded(board, cx), "Enter opened the row, not the day");
}

#[gpui_kit::test]
fn a_click_on_a_day_heading_leaves_the_keys_with_the_rows(cx: &mut TestAppContext) {
    let offline = fixture();
    let (board, cx) = opened(&offline, cx);
    cx.update(|window, cx| crate::tests::click_id(window, TODAY, cx));
    render(cx);
    assert!(folded(&board, cx), "the click folds the day");
    cx.update(|window, cx| crate::tests::click_id_current(window, TODAY, cx));
    render(cx);
    assert!(!folded(&board, cx), "and the next unfolds it");
    cx.update(|window, _| assert_eq!(window.find(TODAY).focused(), Some(false)));
    press(cx, "j");
    cx.update(|_, cx| assert_eq!(board.read(cx).inbox.selection.focus(), Some("n-1")));
    enter_opens_the_row(&board, cx);
}

#[gpui_kit::test]
fn a_focused_day_heading_folds_on_its_keys_until_a_list_key_moves_on(cx: &mut TestAppContext) {
    let offline = fixture();
    let (board, cx) = opened(&offline, cx);
    // Tab from the list reaches the first day's heading.
    cx.update(|window, cx| window.focus_next(cx));
    render(cx);
    cx.update(|window, _| assert_eq!(window.find(TODAY).focused(), Some(true)));
    press(cx, "enter");
    assert!(folded(&board, cx), "Enter folds it");
    press(cx, "space");
    assert!(!folded(&board, cx), "Space unfolds it");
    press(cx, "j");
    cx.update(|window, cx| {
        let board = board.read(cx);
        assert!(board.focus.is_focused(window), "j gives the keys back");
        assert_eq!(board.inbox.selection.focus(), Some("n-1"));
    });
    enter_opens_the_row(&board, cx);
}
