//! What the tab strip, the docks and the documents list do with their room.

use gpui_kit::{TestAppContext, VisualTestContext, px, size, test::TestWindowExt as _};
use subspace_framework::dashboard::icon_button::IconButtonSize;

use super::super::{NO_PANEL, Page, choose_view, narrow_no_frame, open_no_frame, settle};
use super::{TABS, TITLES, click, click_tab, list, open_all, opened, reply};
use crate::view::tests::click_and_draw;
use crate::{ProjectSection, documents::tests::row};

#[gpui_kit::test]
fn the_narrowest_pane_keeps_every_document_reachable(cx: &mut TestAppContext) {
    every_document_is_reachable(IconButtonSize::Small, cx);
}

#[gpui_kit::test]
fn the_largest_icon_buttons_keep_every_document_reachable(cx: &mut TestAppContext) {
    every_document_is_reachable(IconButtonSize::ExtraLarge, cx);
}

fn every_document_is_reachable(buttons: IconButtonSize, cx: &mut TestAppContext) {
    let (board, view) = narrow_no_frame(buttons, Page::Overview, cx);
    list(&board, view);
    for (id, title) in TITLES {
        board.update(view, |board, cx| {
            board.open_project_document(row(id, title), cx);
        });
        reply(id, &board, view);
        choose_view(ProjectSection::Documents, view);
    }
    click_tab(1, view);
    view.update(|window, _| {
        let pane = window.find("workspace-pane").bounds();
        let tabs = window.within(TABS);
        let shown = tabs.find(1usize).bounds();
        assert!(tabs.try_find(2usize).is_none(), "one has room");
        let more = window.find("projects-more-documents-button").bounds();
        assert!(shown.right() <= more.left(), "{shown:?} then {more:?}");
        assert!(more.right() <= pane.right(), "{more:?} in {pane:?}");
        for control in [
            "project-document-back",
            "projects-view-button",
            "projects-refresh",
        ] {
            let bounds = window.find(control).bounds();
            assert!(
                bounds.left() >= pane.left() && bounds.right() <= pane.right(),
                "{control} at {bounds:?} in {pane:?}"
            );
        }
    });
    assert_eq!(opened(&board, view).1, "notes");
    click("projects-more-documents-button", view);
    view.update(|window, cx| click_and_draw(window, ("menu-option", 2usize), cx));
    settle(view);
    assert_eq!(opened(&board, view).1, "report");
    view.update(|window, _| {
        let tab = window.within(TABS).find(1usize);
        assert_eq!(tab.label(), Some("Fixture report"), "it takes the tab");
        assert_eq!(tab.selected(), Some(true));
    });
}

/// Whether the pane has the documents menu. Every tab ends before it, and
/// inside the pane.
fn strip_overflows(view: &mut VisualTestContext) -> bool {
    view.update(|window, _| {
        let pane = window.find("workspace-pane").bounds();
        let menu = window.try_find("projects-more-documents-button");
        let end = menu.map_or(pane.right(), |menu| menu.bounds().left());
        let tabs = window.within(TABS);
        for index in 0..=TITLES.len() {
            if let Some(tab) = tabs.try_find(index) {
                let tab = tab.bounds();
                assert!(tab.right() <= end, "tab {index} at {tab:?} before {end:?}");
            }
        }
        window.try_find("projects-more-documents-button").is_some()
    })
}

#[gpui_kit::test]
fn a_panel_beside_the_space_takes_its_width_from_the_tabs_and_the_docks(cx: &mut TestAppContext) {
    const WINDOW: f32 = 1440.;
    const CHAT: f32 = 420.;
    let (shell, (board, view)) =
        open_no_frame(WINDOW, CHAT, IconButtonSize::Small, Page::Overview, cx);
    open_all(&board, view);
    let docks = |view: &mut VisualTestContext| {
        let docks = board.read_with(view, |board, cx| board.shown_docks(cx));
        (docks.navigator, docks.inspector)
    };
    assert!(strip_overflows(view));
    assert_eq!(docks(view), (true, true));
    // A narrower window is right in its first frame.
    view.simulate_resize(size(px(WINDOW - 40.), px(600.)));
    view.update(|window, cx| window.render_frame(cx));
    assert_eq!(docks(view), (true, false), "the pane keeps its room");
    view.simulate_resize(size(px(WINDOW), px(600.)));
    shell.update(view, |shell, cx| {
        shell.beside = NO_PANEL;
        cx.notify();
    });
    settle(view);
    assert!(!strip_overflows(view), "each document has a tab again");
    assert_eq!(docks(view), (true, true));
}

/// Every control in `ids` ends inside the documents list.
fn inside_the_list(ids: &[&'static str], view: &mut VisualTestContext) {
    view.update(|window, _| {
        let pane = window.find("project-documents").bounds();
        for &id in ids {
            let control = window.find(id).bounds();
            assert!(control.right() <= pane.right(), "{id}: {control:?}");
        }
    });
}

#[gpui_kit::test]
fn the_documents_list_stays_inside_the_narrowest_pane(cx: &mut TestAppContext) {
    let (board, view) = narrow_no_frame(IconButtonSize::Small, Page::Overview, cx);
    list(&board, view);
    inside_the_list(
        &[
            "project-documents-refresh",
            "project-document-add",
            "project-document-attach",
            "project-document:notes",
            "project-document:plan",
        ],
        view,
    );
    board.update(view, |board, cx| {
        let title = "Fixture guide with a long title that a narrow row has to cut";
        board.documents.seed_issue_document("SUB-DOC-1", title);
        cx.notify();
    });
    settle(view);
    inside_the_list(
        &[
            "reload-issue-documents",
            "catalogue-SUB-DOC-1",
            "catalogue-source-SUB-DOC-1",
        ],
        view,
    );
}
