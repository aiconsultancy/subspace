//! Keeping your place in the Inbox: coming back reads every loaded page
//! again and keeps the selection, while new filters start from their first
//! page.

use gpui_kit::TestAppContext;
use subspace_issues_core::inbox::Shown;

use super::inbox_sync::{all_loaded_and_p28_selected, assert_kept, listed, paged};
use super::offline::{board_with_hub, settle_board};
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
