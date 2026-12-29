//! The navigator's projects and sections, and the view menu that stands in for
//! them.

use gpui_kit::{Entity, TestAppContext, VisualTestContext, test::TestWindowExt as _};
use subspace_framework::dashboard::{
    Dashboard as _,
    icon_button::IconButtonSize,
    prefs,
    workspace::{SpaceDock, navigator_position},
};

use super::{Page, choose_view, narrow, settle, wide, writable_record};
use crate::view::tests::click_and_draw;
use crate::{ProjectSection, Projects};

/// The open project and another beside it, in a window with both docks.
fn two_projects(cx: &mut TestAppContext) -> (Entity<Projects>, &mut VisualTestContext) {
    let (board, view) = wide(IconButtonSize::Small, Page::Overview, cx);
    board.update(view, |board, cx| {
        let first = writable_record().project;
        let mut second = first.clone();
        second.id = "project-nav".into();
        second.key = Some("NAV".into());
        second.name = "Navigation fixture".into();
        board.projects = Some(Ok(vec![first, second]));
        cx.notify();
    });
    settle(view);
    (board, view)
}

fn click(id: &'static str, view: &mut VisualTestContext) {
    crate::view::tests::fast_click(view, id);
}

fn section(board: &Entity<Projects>, view: &mut VisualTestContext) -> ProjectSection {
    board.read_with(view, |board, _| board.section)
}

#[gpui_kit::test]
fn the_open_project_lists_its_sections_and_a_click_folds_them(cx: &mut TestAppContext) {
    let (board, view) = two_projects(cx);
    view.update(|window, _| {
        assert_eq!(window.find("project:project-sub").expanded(), Some(true));
        assert_eq!(window.find("project:project-nav").expanded(), Some(false));
        let rows = [
            "project:project-sub",
            "project-section:overview",
            "project-section:milestones",
            "project-section:documents",
            "project-section:evidence",
            "project:project-nav",
        ];
        let tops = rows.map(|row| window.find(row).bounds().top());
        assert!(tops.is_sorted(), "{tops:?}");
        assert!(window.try_find("projects-view-button").is_none());
    });
    click("project-section:milestones", view);
    assert_eq!(section(&board, view), ProjectSection::Milestones);
    view.update(|window, _| {
        let row = window.find("project-section:milestones");
        assert_eq!(row.selected(), Some(true));
        assert_eq!(window.find("project:project-sub").selected(), Some(false));
    });
    click("project:project-sub", view);
    view.update(|window, _| {
        let row = window.find("project:project-sub");
        assert_eq!(row.expanded(), Some(false));
        assert_eq!(row.selected(), Some(true), "it stands for its section");
        assert!(window.try_find("project-section:milestones").is_none());
    });
    assert_eq!(section(&board, view), ProjectSection::Milestones);
    click("project:project-sub", view);
    view.update(|window, _| assert!(window.try_find("project-section:milestones").is_some()));
}

#[gpui_kit::test]
fn a_project_opens_at_its_last_section(cx: &mut TestAppContext) {
    let (board, view) = two_projects(cx);
    click("project-section:documents", view);
    click("project:project-nav", view);
    assert_eq!(
        section(&board, view),
        ProjectSection::Overview,
        "a first visit"
    );
    click("project-section:milestones", view);
    click("project:project-sub", view);
    assert_eq!(section(&board, view), ProjectSection::Documents);
    click("project:project-nav", view);
    assert_eq!(section(&board, view), ProjectSection::Milestones);
    board.update(view, |board, cx| {
        board.access_revision = board.access_revision.wrapping_add(1);
        board.follow_account(cx);
        assert!(board.resumes.is_empty(), "another account starts afresh");
    });
}

#[gpui_kit::test]
fn project_evidence_is_listed_only_where_the_service_keeps_it(cx: &mut TestAppContext) {
    let (board, view) = two_projects(cx);
    board.update(view, |board, cx| {
        board.evidence.reset(cx);
        cx.notify();
    });
    settle(view);
    view.update(|window, _| {
        assert!(window.try_find("project-section:documents").is_some());
        assert!(window.try_find("project-section:evidence").is_none());
    });
}

#[gpui_kit::test]
fn a_view_menu_stands_in_for_a_hidden_navigator(cx: &mut TestAppContext) {
    let (board, view) = two_projects(cx);
    view.update(|window, cx| {
        prefs::init_file(None, cx);
        board.update(cx, |board, cx| {
            board.toggle_dock(SpaceDock::Navigator, window, cx);
        });
    });
    settle(view);
    view.update(|window, cx| {
        assert!(window.try_find("project:project-sub").is_none());
        let menu = window.find("projects-view-button");
        assert_eq!(menu.label(), Some("View: Overview"));
        let docks = board.read(cx).docks(cx);
        assert_eq!(docks.get(SpaceDock::Navigator), Some(false));
        let saved = prefs::get(cx, "projects.navigator");
        assert_eq!(saved.as_deref(), Some("hidden"));
    });
    choose_view(ProjectSection::Documents, view);
    assert_eq!(section(&board, view), ProjectSection::Documents);
    view.update(|window, _| {
        let menu = window.find("projects-view-button");
        assert_eq!(menu.label(), Some("View: Documents"));
    });
    // After the sections come the projects, the open one first.
    let other_project = ("menu-option", ProjectSection::ALL.len() + 1);
    click("projects-view-button", view);
    view.update(|window, cx| click_and_draw(window, other_project, cx));
    settle(view);
    board.read_with(view, |board, _| {
        assert_eq!(board.selected.as_deref(), Some("project-nav"));
    });
}

#[gpui_kit::test]
fn a_navigator_at_the_top_holds_the_projects_and_the_view_menu_the_sections(
    cx: &mut TestAppContext,
) {
    let (board, view) = two_projects(cx);
    view.update(|_, cx| {
        prefs::init_file(None, cx);
        navigator_position::set_top(true, cx);
    });
    settle(view);
    click("projects-view-button", view);
    view.update(|window, _| {
        assert!(window.try_find("project:project-nav").is_some());
        assert!(window.try_find("project-section:documents").is_none());
        let sections = ProjectSection::ALL.len();
        assert!(window.try_find(("menu-option", sections - 1)).is_some());
        assert!(
            window.try_find(("menu-option", sections)).is_none(),
            "the strip lists the projects"
        );
    });
    click("projects-view-button", view);
    choose_view(ProjectSection::Milestones, view);
    assert_eq!(section(&board, view), ProjectSection::Milestones);
}

#[gpui_kit::test]
fn a_narrow_window_holds_the_navigator_back_and_says_so(cx: &mut TestAppContext) {
    let (board, view) = narrow(IconButtonSize::Small, Page::Overview, cx);
    view.update(|window, cx| {
        prefs::init_file(None, cx);
        assert!(window.try_find("workspace-navigator-header").is_none());
        assert!(window.try_find("projects-view-button").is_some());
        board.update(cx, |board, cx| {
            board.toggle_dock(SpaceDock::Navigator, window, cx);
            assert!(board.docks.navigator, "the choice stands");
        });
        assert_eq!(prefs::get(cx, "projects.navigator"), None);
    });
}

#[gpui_kit::test]
fn an_initiative_without_projects_names_no_section(cx: &mut TestAppContext) {
    let (board, view) = two_projects(cx);
    board.update(view, |board, cx| {
        board.projects = Some(Ok(Vec::new()));
        board.reconcile_selection(cx);
    });
    settle(view);
    view.update(|window, _| {
        let tab = window.within("projects-open-tabs").find(0usize);
        assert_eq!(tab.label(), Some("Projects"));
        assert!(window.try_find("project-section:overview").is_none());
        assert!(window.try_find("projects-view-button").is_none());
    });
}
