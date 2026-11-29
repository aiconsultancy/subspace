//! The product mark's slot: the configured square, the default size, and the
//! narrow and short windows at which the mark gives way to the controls and
//! the workspace.

use gpui_kit::test::TestWindowExt as _;
use gpui_kit::{AppContext as _, TestAppContext, px, size};
use subspace_dashboard::icon_button::IconButtonSize;

use super::{open_fixture, settle};

#[gpui_kit::test]
fn the_default_mark_keeps_its_fourteen_pixel_slot(cx: &mut TestAppContext) {
    for width in [600., 260.] {
        let root = tempfile::tempdir().unwrap();
        let window = open_fixture(cx, root.path(), "horizontal", width, true);
        settle(&window, cx);
        cx.update_window(*window, |_, window, _| {
            let logo = window.find("toolbar-logo").bounds();
            assert_eq!(
                logo.size,
                size(px(14.), px(14.)),
                "the default mark has no inset of its own at {width}"
            );
        })
        .unwrap();
    }
}

#[gpui_kit::test]
fn a_large_mark_gives_way_to_the_switcher_and_overflow_at_a_narrow_width(cx: &mut TestAppContext) {
    let root = tempfile::tempdir().unwrap();
    cx.update(|cx| {
        cx.set_global(crate::ProductLogo {
            style: crate::LogoStyle::Image,
            size: 400.,
        });
    });
    let window = open_fixture(cx, root.path(), "horizontal", 260., true);
    settle(&window, cx);
    cx.update_window(*window, |_, window, _| {
        let logo = window.find("toolbar-logo").bounds();
        let row = window.find("app-toolbar-first-row").bounds();
        let globals = window.find("global-toolbar").bounds();
        assert!(logo.size.width > px(0.));
        assert!(
            logo.size.width < px(400.),
            "a 400 px mark must give way at 260 px: {logo:?}"
        );
        assert_eq!(logo.size.width, logo.size.height);
        assert!(logo.top() >= row.top() - px(1.));
        assert!(logo.bottom() <= row.bottom() + px(1.));
        assert!(globals.left() >= logo.right() - px(1.));
        assert!(globals.right() <= window.bounds().right());
    })
    .unwrap();
    cx.update_window(*window, |_, window, cx| {
        assert!(
            window
                .within("global-toolbar")
                .try_find("overflow-toolbar-button")
                .is_some(),
            "the global overflow button must keep its room"
        );
        window
            .within("dashboard-toolbar")
            .click("overflow-toolbar-button", cx);
        assert!(window.try_find("popup-menu").is_some());
    })
    .unwrap();
}

#[gpui_kit::test]
fn an_extra_large_switcher_keeps_its_chevron_when_the_mark_is_capped(cx: &mut TestAppContext) {
    let root = tempfile::tempdir().unwrap();
    let window = open_fixture(cx, root.path(), "horizontal", 400., true);
    cx.update(|cx| {
        IconButtonSize::from_key(Some("extra-large")).apply(cx);
        cx.set_global(crate::ProductLogo {
            style: crate::LogoStyle::Image,
            size: 400.,
        });
    });
    settle(&window, cx);
    cx.update_window(*window, |_, window, _| {
        let middle = window.find("app-toolbar-row").bounds();
        let tabs = window
            .within("dashboard-tabs")
            .find("overflow-toolbar-button")
            .bounds();
        let globals = window
            .within("global-toolbar")
            .find("overflow-toolbar-button")
            .bounds();
        let logo = window.find("toolbar-logo").bounds();
        assert!(
            logo.size.width < px(400.),
            "the mark must give way at 400 px: {logo:?}"
        );
        assert!(
            tabs.left() >= middle.left() - px(1.) && tabs.right() <= middle.right() + px(1.),
            "the tabs' extra-large chevron was clipped: {tabs:?} in {middle:?}"
        );
        assert!(
            globals.right() <= window.bounds().right(),
            "the global extra-large chevron was clipped: {globals:?}"
        );
    })
    .unwrap();
}

#[gpui_kit::test]
fn a_large_mark_leaves_room_in_a_short_window(cx: &mut TestAppContext) {
    let root = tempfile::tempdir().unwrap();
    let window = open_fixture(cx, root.path(), "horizontal", 400., true);
    cx.update(|cx| {
        cx.set_global(crate::ProductLogo {
            style: crate::LogoStyle::Image,
            size: 400.,
        });
    });
    settle(&window, cx);
    cx.simulate_window_resize(*window, size(px(400.), px(300.)));
    settle(&window, cx);
    cx.update_window(*window, |_, window, _| {
        let logo = window.find("toolbar-logo").bounds();
        assert_eq!(
            logo.size,
            size(px(75.), px(75.)),
            "a short window caps the mark at a quarter of its height"
        );
        assert!(
            window.find("app-toolbar").bounds().size.height < window.bounds().size.height,
            "the toolbar must leave the workspace room"
        );
    })
    .unwrap();
}
