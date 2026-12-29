//! Dismiss picker and overflow menus together when the workspace changes focus.

use crate::Irc;
use gpui_kit::{App, Context, Window};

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
