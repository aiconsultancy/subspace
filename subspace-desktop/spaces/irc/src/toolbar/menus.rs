//! Manage picker and overflow menu lifetimes as the workspace changes.

use gpui_kit::{App, Context, Window};
use subspace_framework::dashboard::overflow_toolbar::OverflowUnit;

use crate::Irc;

pub(crate) fn dismiss_changed_crew_diff(
    board: &mut Irc,
    unit: Option<&OverflowUnit>,
    window: &mut Window,
    cx: &mut App,
) {
    let key = unit.map(|unit| unit.key.clone());
    if board.crew_diff_key != key {
        // An open overflow menu can have a mouse press pending on a row
        // that is about to represent a different action.
        if let Some(toolbar) = &board.toolbar {
            toolbar.update(cx, |toolbar, cx| toolbar.dismiss(window, cx));
        }
        board.crew_diff_key = key;
    }
}

/// Close the initiative, crew and draft pickers along with both overflow menus.
pub(crate) fn close_menus(board: &mut Irc, window: &mut Window, cx: &mut Context<Irc>) {
    board.initiative_menu.dismiss(window, cx);
    if let Some(menu) = &board.crew_diff_menu {
        _ = menu.update(cx, |anchor, cx| anchor.dismiss(window, cx));
    }
    board.drafts.dismiss(window, cx);
    for toolbar in [&board.toolbar, &board.leading].into_iter().flatten() {
        toolbar.update(cx, |toolbar, cx| toolbar.dismiss(window, cx));
    }
}

pub(crate) fn crew_menu_open(board: &Irc, cx: &App) -> bool {
    board
        .crew_diff_menu
        .as_ref()
        .and_then(|menu| menu.upgrade())
        .is_some_and(|menu| menu.read(cx).is_open())
}

/// Whether a toolbar menu is open.
pub(crate) fn any_menu_open(board: &Irc, cx: &App) -> bool {
    board.initiative_menu.is_open()
        || crew_menu_open(board, cx)
        || board.drafts.menu.is_some()
        || [&board.toolbar, &board.leading]
            .into_iter()
            .flatten()
            .any(|toolbar| toolbar.read(cx).is_open(cx))
}
