use gpui_kit::test::TestWindowExt as _;
use gpui_kit::{Role, TestAppContext, px};

use super::mount_selected_with_side;
use super::{
    VIEWS, draw, mount, mount_at, mount_content_overflow, mount_resizable, mount_selected,
};

#[gpui_kit::test]
fn a_side_only_navigator_keeps_inactive_rows_in_the_tree_and_tab_order(cx: &mut TestAppContext) {
    let (_, _, cx) = mount_selected_with_side(cx, 1000., true, 0, true);
    cx.update(|window, cx| {
        assert_eq!(window.find("view-a").role(), Some(Role::TreeItem));
        assert_eq!(window.find("view-b").role(), Some(Role::TreeItem));
        let reached_inactive_row = (0..6).any(|_| {
            window.focus_next(cx);
            window.render_frame(cx);
            window.find("view-b").focused() == Some(true)
        });
        assert!(reached_inactive_row, "Tab reaches an inactive side row");
    });
}

#[gpui_kit::test]
fn a_nested_row_is_a_lozenge_in_the_same_row(cx: &mut TestAppContext) {
    let (_, _, cx) = mount(cx);
    cx.update(|window, _| {
        let beta = window.find("view-b").bounds();
        let gamma = window.find("view-c").bounds();
        assert_eq!(gamma.top(), beta.top(), "the strip is flat");
        assert!(gamma.left() > beta.right());
        let strip = window.find("workspace-navigator").bounds();
        let first = window.find("view-a").bounds();
        assert!(
            first.left() - strip.left() > px(40.),
            "the section shows as a caption before the first lozenge"
        );
        let action = window.find("top-action").bounds();
        assert!(action.left() > gamma.right(), "actions trail the lozenges");
    });
}

#[gpui_kit::test]
fn a_click_on_a_lozenge_switches_the_view(cx: &mut TestAppContext) {
    let (chosen, _, cx) = mount(cx);
    cx.update(|window, cx| window.click("view-b", cx));
    draw(cx);
    assert_eq!(chosen.get(), 1);
    cx.update(|window, _| {
        assert_eq!(window.find("view-b").checked(), Some(true));
        assert_eq!(window.find("view-a").checked(), Some(false));
    });
}

#[gpui_kit::test]
fn tab_reaches_the_chosen_lozenge_and_the_arrows_and_enter_choose(cx: &mut TestAppContext) {
    let (chosen, _, cx) = mount(cx);
    cx.update(|window, cx| {
        window.focus_next(cx);
        window.render_frame(cx);
        assert_eq!(window.find("view-a").focused(), Some(true));
        window.press("right", cx);
        assert_eq!(window.find("view-b").focused(), Some(true));
        assert_eq!(chosen.get(), 0, "moving the focus does not load a view");
        window.press("enter", cx);
        assert_eq!(chosen.get(), 1);
        window.press("left", cx);
        assert_eq!(window.find("view-a").focused(), Some(true));
        window.press("left", cx);
        assert_eq!(
            window.find("view-a").focused(),
            Some(true),
            "it stops at the first"
        );
    });
}

#[gpui_kit::test]
fn a_narrow_strip_projects_destinations_and_the_plus_action_into_its_menu(cx: &mut TestAppContext) {
    let (chosen, added, cx) = mount_at(cx, 410.);
    cx.update(|window, cx| {
        window.focus_next(cx);
        window.render_frame(cx);
        assert_eq!(window.find("view-a").focused(), Some(true));
        assert!(window.try_find("view-c").is_none());
        window.click("overflow-toolbar-button", cx);
    });
    draw(cx);
    cx.update(|window, cx| {
        let gamma = (0..8)
            .find(|index| {
                window
                    .within("popup-menu")
                    .try_find(*index)
                    .is_some_and(|item| item.label() == Some("Gamma"))
            })
            .expect("the hidden destination is in the native menu");
        assert!(
            (0..8).any(|index| {
                window
                    .within("popup-menu")
                    .try_find(index)
                    .is_some_and(|item| item.label() == Some("New view"))
            }),
            "the plus action is in the native menu"
        );
        window.within("popup-menu").click(gamma, cx);
    });
    draw(cx);
    assert_eq!(chosen.get(), 2);
    cx.update(|window, cx| window.click("overflow-toolbar-button", cx));
    draw(cx);
    cx.update(|window, cx| {
        let new_view = (0..8)
            .find(|index| {
                window
                    .within("popup-menu")
                    .try_find(*index)
                    .is_some_and(|item| item.label() == Some("New view"))
            })
            .expect("the plus action stays available after selection");
        window.within("popup-menu").click(new_view, cx);
    });
    assert_eq!(added.get(), 1);
}

#[gpui_kit::test]
fn no_selection_keeps_a_visible_tab_stop(cx: &mut TestAppContext) {
    let (_, _, cx) = mount_selected(cx, 410., true, VIEWS.len());
    cx.update(|window, cx| {
        window.focus_next(cx);
        window.render_frame(cx);
        assert_eq!(window.find("view-a").focused(), Some(true));
        assert!(window.try_find("view-c").is_none());
    });
}

#[gpui_kit::test]
fn a_selected_overflow_row_keeps_a_visible_tab_stop(cx: &mut TestAppContext) {
    let (_, _, cx) = mount_selected(cx, 410., true, 2);
    cx.update(|window, cx| {
        window.focus_next(cx);
        window.render_frame(cx);
        assert_eq!(window.find("view-a").focused(), Some(true));
        assert!(window.try_find("view-c").is_none());
    });
}

#[gpui_kit::test]
fn resize_hands_focus_to_the_visible_fallback_when_the_focused_row_overflows(
    cx: &mut TestAppContext,
) {
    let (root, cx) = mount_resizable(cx);
    cx.update(|window, cx| {
        window.focus_next(cx);
        window.render_frame(cx);
        assert_eq!(window.find("view-c").focused(), Some(true));
    });
    root.update(cx, |shell, cx| {
        shell.width.set(410.);
        cx.notify();
    });
    draw(cx);
    cx.update(|window, _cx| {
        assert!(window.try_find("view-c").is_none());
        assert_eq!(window.find("view-a").focused(), Some(true));
    });
}

#[gpui_kit::test]
fn resize_does_not_steal_focus_from_another_control(cx: &mut TestAppContext) {
    let (root, cx) = mount_resizable(cx);
    let action_focus = cx.update(|_, cx| root.read(cx).action_focus.clone().unwrap());
    cx.update(|window, cx| window.focus(&action_focus, cx));
    root.update(cx, |shell, cx| {
        shell.width.set(410.);
        cx.notify();
    });
    draw(cx);
    cx.update(|window, _cx| {
        assert!(window.try_find("view-c").is_none());
        assert_eq!(window.find("top-action").focused(), Some(true));
    });
}

#[gpui_kit::test]
fn content_driven_overflow_hands_focus_to_the_chevron_when_no_destination_fits(
    cx: &mut TestAppContext,
) {
    let (root, wide_first, cx) = mount_content_overflow(cx);
    cx.update(|window, cx| {
        window.focus_next(cx);
        window.render_frame(cx);
        assert_eq!(window.find("view-a").focused(), Some(true));
        assert!(window.try_find("view-c").is_none());
    });
    let width = cx.update(|window, _| window.find("overflow-toolbar-row").bounds().size.width);
    wide_first.set(true);
    root.update(cx, |_, cx| cx.notify());
    draw(cx);
    cx.update(|window, _| {
        assert_eq!(
            window.find("overflow-toolbar-row").bounds().size.width,
            width
        );
        assert!(window.try_find("view-a").is_none());
        assert!(window.try_find("view-b").is_none());
        assert!(window.try_find("view-c").is_none());
        assert_eq!(
            window.find("overflow-toolbar-button").focused(),
            Some(true),
            "the visible overflow chevron is the only actionable fallback"
        );
    });
}
