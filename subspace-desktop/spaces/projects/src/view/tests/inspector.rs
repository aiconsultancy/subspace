use gpui_kit::test::TestWindowExt as _;
use gpui_kit::{TestAppContext, px};
use subspace_framework::dashboard::icon_button::IconButtonSize;
use subspace_framework::dashboard::{Dashboard as _, prefs, workspace::SpaceDock};

use super::{Page, settle, writable_record};
use crate::Record;
use crate::view::tests::click_and_draw;
use crate::view::tests::wide_no_frame;

const INSPECTOR_KEY: &str = "projects.inspector";

#[gpui_kit::test]
fn the_tab_strip_lines_up_with_both_dock_headers(cx: &mut TestAppContext) {
    let (_board, view) = crate::test_workspace::mount(cx);
    view.update(|window, cx| {
        window.render_frame(cx);
        let header = window.find("workspace-navigator-header").bounds();
        let strip = window.find("workspace-tab-strip").bounds();
        let inspector = window.find("workspace-inspector-header").bounds();
        assert!((strip.bottom() - inspector.bottom()).abs() < px(0.5));
        assert!(
            (strip.bottom() - header.bottom()).abs() < px(0.5),
            "the hairlines under {strip:?} and {header:?} are one line"
        );
    });
}

#[gpui_kit::test]
fn the_inspector_follows_the_open_milestone_and_back(cx: &mut TestAppContext) {
    let (board, view) = wide_no_frame(IconButtonSize::Small, Page::Milestones, cx);
    let milestone = serde_json::from_value(serde_json::json!({
        "id": "milestone-first", "name": "Prepare the fixture", "status": "next",
        "targetDate": "2026-12-04", "issueProgress": {"done": 2, "total": 4},
        "version": 1
    }))
    .unwrap();
    board.update(view, |board, cx| {
        board.record = Some(Ok(Record {
            milestones: Ok(vec![milestone]),
            ..writable_record()
        }));
        cx.notify();
    });
    settle(view);
    view.update(|window, cx| {
        assert!(window.try_find("inspector-fact:Health").is_some());
        click_and_draw(window, "milestone-open:milestone-first", cx);
    });
    settle(view);
    view.update(|window, cx| {
        assert!(window.try_find("inspector-fact:Project").is_some());
        assert!(window.try_find("inspector-fact:Health").is_none());
        click_and_draw(window, "milestone-back", cx);
    });
    settle(view);
    view.update(|window, _| assert!(window.try_find("inspector-fact:Health").is_some()));
}

#[gpui_kit::test]
fn closing_and_reopening_the_inspector_saves_its_visibility(cx: &mut TestAppContext) {
    let (board, view) = wide_no_frame(IconButtonSize::Small, Page::Overview, cx);
    view.update(|window, cx| {
        prefs::init_file(None, cx);
        click_and_draw(window, "workspace-inspector-close", cx);
    });
    settle(view);
    view.update(|window, cx| {
        assert!(window.try_find("projects-inspector").is_none());
        assert_eq!(prefs::get(cx, INSPECTOR_KEY).as_deref(), Some("hidden"));
        board.update(cx, |board, cx| {
            assert_eq!(board.docks(cx).get(SpaceDock::Inspector), Some(false));
            board.toggle_dock(SpaceDock::Inspector, window, cx);
        });
    });
    settle(view);
    view.update(|window, cx| {
        assert!(window.try_find("inspector-fact:Health").is_some());
        assert_eq!(prefs::get(cx, INSPECTOR_KEY).as_deref(), Some("shown"));
    });
}
