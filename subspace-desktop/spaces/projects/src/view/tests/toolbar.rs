//! The toolbar's controls in a pane at its least width.

use gpui_kit::{TestAppContext, test::TestWindowExt as _};
use subspace_framework::dashboard::{Dashboard, icon_button::IconButtonSize};

use super::{
    LEADING, LEADING_SIDE, Page, ProjectSection, TRAILING_SIDE, choose, choose_view, narrow,
    reachable, settle,
};
use crate::view::tests::{click_and_draw, click_at_and_draw};

#[gpui_kit::test]
fn a_narrow_pane_keeps_every_leading_control_reachable(cx: &mut TestAppContext) {
    let (board, view) = narrow(IconButtonSize::Small, Page::Milestone, cx);
    view.update(|window, cx| click_and_draw(window, "milestone-back", cx));
    view.update(|_, cx| {
        assert!(
            board.read(cx).milestone_pages.detail.is_none(),
            "the toolbar Back left the milestone"
        );
    });
    choose_view(ProjectSection::Evidence, view);
    let hidden = reachable(LEADING_SIDE, &LEADING, view);
    assert!(
        !hidden.is_empty(),
        "the other leading controls can overflow"
    );
}

#[gpui_kit::test]
fn the_largest_icon_buttons_keep_every_leading_control_reachable(cx: &mut TestAppContext) {
    let (board, view) = narrow(IconButtonSize::ExtraLarge, Page::Milestone, cx);
    let hidden = reachable(LEADING_SIDE, &LEADING[..1], view);
    let initiative = LEADING[0].1;
    assert!(hidden.contains(&initiative), "{hidden:?}");
    choose(initiative, view);
    view.update(|_, cx| {
        assert!(
            board.read(cx).menu.is_some(),
            "the initiative entry opened the picker"
        );
    });
}

#[gpui_kit::test]
fn the_largest_icon_buttons_keep_edit_project_and_refresh_reachable(cx: &mut TestAppContext) {
    let (_board, view) = narrow(IconButtonSize::ExtraLarge, Page::Overview, cx);
    reachable(LEADING_SIDE, &LEADING[..1], view);
    let actions = [
        ("projects-edit", "Edit project"),
        ("projects-refresh", "Refresh"),
    ];
    let hidden = reachable(TRAILING_SIDE, &actions, view);
    assert!(!hidden.is_empty(), "the actions yield the line: {hidden:?}");
}

#[gpui_kit::test]
fn the_largest_icon_buttons_keep_new_milestone_and_refresh_reachable(cx: &mut TestAppContext) {
    let (_board, view) = narrow(IconButtonSize::ExtraLarge, Page::Milestones, cx);
    let actions = [
        ("projects-refresh", "Refresh"),
        ("projects-new-milestone", "New milestone"),
    ];
    let hidden = reachable(TRAILING_SIDE, &actions, view);
    assert!(!hidden.is_empty(), "the actions yield the line: {hidden:?}");
}

#[gpui_kit::test]
fn leaving_projects_closes_the_trailing_overflow_menu(cx: &mut TestAppContext) {
    let (board, view) = narrow(IconButtonSize::ExtraLarge, Page::Overview, cx);
    view.update(|window, cx| {
        let bounds = window
            .within(TRAILING_SIDE)
            .find("overflow-toolbar-button")
            .bounds();
        click_at_and_draw(window, bounds.center(), cx);
    });
    settle(view);
    view.update(|window, _| assert!(window.try_find("popup-menu").is_some(), "the menu opened"));
    view.update(|window, cx| {
        board.update(cx, |board, cx| {
            Dashboard::deactivate(board, window, cx);
        });
    });
    settle(view);
    view.update(|window, _| {
        assert!(
            window.try_find("popup-menu").is_none(),
            "no menu left open behind another Space"
        );
    });
}
