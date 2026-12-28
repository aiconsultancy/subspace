//! The tree of pages in the Documents list.

mod below;
mod moving;
mod refusals;

use gpui_kit::{Entity, SharedString, TestAppContext, VisualTestContext, test::TestWindowExt as _};
use subspace_framework::dashboard::{self, icon_button::IconButtonSize};

use super::Line;
use crate::documents::tests::service::{DOCUMENT, Kind, SHARED, Service, ServicePage};
use crate::view::tests::{Page, settle, wide, writable_record};
use crate::{PAGES_WATCH, ProjectSection, Projects};

pub(crate) type Board = Entity<Projects>;

/// A handbook with pages below it, beside the runbook and a checklist.
pub(crate) fn handbook(kind: Kind) -> Service {
    let service = Service::start(kind);
    service.record().pages = vec![
        ServicePage::new("handbook", "Handbook", None),
        ServicePage::new("releases", "Releases", Some("handbook")),
        ServicePage::new("signing", "Signing", Some("releases")),
        ServicePage::new("rollback", "Rollback", Some("handbook")),
        ServicePage::new("checklist", "Checklist", None),
    ];
    service
}

/// The Documents list of the fixture project.
pub(crate) fn list(cx: &mut TestAppContext) -> (Board, &mut VisualTestContext) {
    let (board, view) = wide(IconButtonSize::Small, Page::Overview, cx);
    view.update(|_, cx| dashboard::bind_keys(cx));
    board.update(view, |board, cx| {
        let first = writable_record().project;
        let mut second = first.clone();
        second.id = "project-nav".into();
        board.projects = Some(Ok(vec![first, second]));
        board.active = true;
        board.section = ProjectSection::Documents;
        board.show_documents(cx);
    });
    settle(view);
    (board, view)
}

pub(crate) fn click(id: impl Into<SharedString>, view: &mut VisualTestContext) {
    view.update(|window, cx| window.click(id.into(), cx));
    settle(view);
}

pub(crate) fn shows(id: impl Into<SharedString>, view: &mut VisualTestContext) -> bool {
    view.update(|window, _| window.try_find(id.into()).is_some())
}

fn press(key: &str, view: &mut VisualTestContext) {
    view.update(|window, cx| window.press(key, cx));
    settle(view);
}

/// The rows of the tree, a dash for each level.
fn tree(board: &Board, view: &VisualTestContext) -> Vec<String> {
    board.read_with(view, |board, _| {
        let lines = board.documents.pages.lines(&board.open_pages).into_iter();
        let line = |line| match line {
            Line::Page(placed) => format!("{} {}", "-".repeat(placed.level), placed.page.title),
            Line::Unread { level } => format!("{} …", "-".repeat(level)),
        };
        lines.map(line).collect()
    })
}

/// The entries of the menu that the row's button opens.
pub(crate) fn menu(page: &str, view: &mut VisualTestContext) -> Vec<String> {
    click(format!("document-actions:{page}"), view);
    menu_of(view)
}
pub(crate) fn menu_of(view: &mut VisualTestContext) -> Vec<String> {
    view.update(|window, _| {
        let menu = window.within("popup-menu");
        (0usize..12)
            .filter_map(|index| menu.try_find(index))
            .filter_map(|item| item.label().map(str::to_owned))
            .collect()
    })
}

pub(crate) fn choose(label: &str, view: &mut VisualTestContext) {
    view.update(|window, cx| {
        let mut menu = window.within("popup-menu");
        let index = (0usize..12).find(|index| {
            let item = menu.try_find(*index);
            item.is_some_and(|item| item.label() == Some(label))
        });
        menu.click(index.unwrap_or_else(|| panic!("no {label}")), cx);
    });
    settle(view);
}

fn focused(id: &str, view: &mut VisualTestContext) -> bool {
    let id: SharedString = format!("project-document:{id}").into();
    view.update(|window, _| window.find(id).focused() == Some(true))
}

#[gpui_kit::test]
fn child_pages_show_under_their_parent_once_it_is_opened(cx: &mut TestAppContext) {
    for kind in SHARED {
        let service = handbook(kind);
        let (board, view) = list(cx);
        assert_eq!(
            tree(&board, view),
            ["- Runbook", "- Handbook", "- Checklist"]
        );
        assert!(
            !shows("project-page-fold:checklist", view),
            "it has no pages"
        );
        let before = service.requests();
        click("project-page-fold:handbook", view);
        let open = [
            "- Runbook",
            "- Handbook",
            "-- Releases",
            "-- Rollback",
            "- Checklist",
        ];
        assert_eq!(tree(&board, view), open, "{kind:?}");
        assert!(service.requests() > before);
        view.update(|window, _| {
            assert_eq!(window.find("project-page:handbook").expanded(), Some(true));
            assert_eq!(window.find("project-page:releases").expanded(), Some(false));
            assert_eq!(window.find("project-page:rollback").expanded(), None);
            let left = |id: &'static str| window.find(id).bounds().left();
            assert!(left("project-document:releases") > left("project-document:handbook"));
        });
        click("project-page-fold:handbook", view);
        assert_eq!(
            tree(&board, view),
            ["- Runbook", "- Handbook", "- Checklist"]
        );
    }
}

#[gpui_kit::test]
fn a_service_without_nested_pages_lists_the_documents_as_before(cx: &mut TestAppContext) {
    for kind in SHARED {
        let service = handbook(kind);
        service.record().features.clear();
        let (board, view) = list(cx);
        assert_eq!(tree(&board, view), Vec::<String>::new());
        for page in ["handbook", "releases", "checklist"] {
            assert!(shows(format!("project-document:{page}"), view));
            assert!(!shows(format!("project-page-fold:{page}"), view));
            assert!(!shows(format!("document-actions:{page}"), view));
        }
    }
}

#[gpui_kit::test]
fn the_open_pages_stay_open_in_every_project_until_the_account_changes(cx: &mut TestAppContext) {
    let _service = handbook(Kind::Subspace);
    let (board, view) = list(cx);
    click("project-page-fold:handbook", view);
    click("project-page-fold:releases", view);
    let open = tree(&board, view);
    assert!(open.contains(&"--- Signing".to_owned()), "{open:?}");
    board.update(view, |board, cx| board.select("project-nav", cx));
    settle(view);
    board.update(view, |board, cx| board.select("project-sub", cx));
    settle(view);
    assert_eq!(tree(&board, view), open);
    board.update(view, |board, cx| {
        board.access_revision = board.access_revision.wrapping_add(1);
        board.follow_account(cx);
        assert!(board.open_pages.is_empty());
    });
}

#[gpui_kit::test]
fn a_branch_opened_while_the_list_is_read_is_read_after_it(cx: &mut TestAppContext) {
    let _service = handbook(Kind::Subspace);
    let (board, view) = list(cx);
    board.update(view, |board, cx| {
        board.show_documents(cx);
        board.fold_page("handbook", cx);
    });
    assert!(tree(&board, view).contains(&"-- …".to_owned()));
    settle(view);
    assert!(tree(&board, view).contains(&"-- Releases".to_owned()));
}

#[gpui_kit::test]
fn a_branch_that_does_not_load_says_so_and_can_be_read_again(cx: &mut TestAppContext) {
    let service = handbook(Kind::Subspace);
    let (board, view) = list(cx);
    service.record().offline = true;
    click("project-page-fold:handbook", view);
    assert!(shows("project-pages-retry", view) && shows("project-document:checklist", view));
    service.record().offline = false;
    click("project-pages-retry", view);
    assert!(!shows("project-pages-retry", view));
    assert!(tree(&board, view).contains(&"-- Releases".to_owned()));
}

#[gpui_kit::test]
fn what_is_archived_or_lives_elsewhere_is_listed_apart(cx: &mut TestAppContext) {
    let service = handbook(Kind::Subspace);
    {
        let mut record = service.record();
        record.pages[4].archived = true;
        let mut elsewhere = ServicePage::new("elsewhere", "Style guide", None);
        elsewhere.home = "project-nav";
        record.pages.push(elsewhere);
    }
    let (board, view) = list(cx);
    assert_eq!(tree(&board, view), ["- Runbook", "- Handbook"]);
    assert!(!shows("project-page:checklist", view) && !shows("project-page:elsewhere", view));
    assert!(shows("project-document:checklist", view) && shows("project-document:elsewhere", view));
    assert!(!shows("document-actions:elsewhere", view));
    assert_eq!(menu("checklist", view), ["Unarchive"]);
    choose("Unarchive", view);
    assert_eq!(
        tree(&board, view),
        ["- Runbook", "- Handbook", "- Checklist"]
    );
}

#[gpui_kit::test]
fn the_list_keys_go_from_page_to_page(cx: &mut TestAppContext) {
    let _service = handbook(Kind::Subspace);
    let (board, view) = list(cx);
    click("project-page-fold:handbook", view);
    board.update_in(view, |board, window, cx| board.focus_page(1, window, cx));
    settle(view);
    assert!(focused("handbook", view));
    press("down", view);
    assert!(focused("releases", view));
    press("end", view);
    assert!(focused("checklist", view));
    press("down", view);
    assert!(focused("checklist", view), "it is the last");
    press("up", view);
    assert!(focused("rollback", view));
    press("home", view);
    assert!(focused(DOCUMENT, view));
    press("down", view);
    press("enter", view);
    board.read_with(view, |board, _| {
        assert_eq!(board.documents.open.active().unwrap().row.id, "handbook");
    });
}

#[gpui_kit::test]
fn the_window_in_front_reads_the_pages_again_each_minute(cx: &mut TestAppContext) {
    let service = handbook(Kind::Subspace);
    let (board, view) = list(cx);
    view.update(|window, _| window.activate_window());
    service.record().pages.swap(0, 4);
    view.executor().advance_clock(PAGES_WATCH);
    settle(view);
    assert_eq!(
        tree(&board, view),
        ["- Runbook", "- Checklist", "- Handbook"]
    );
    service.record().offline = true;
    view.executor().advance_clock(PAGES_WATCH);
    settle(view);
    assert_eq!(tree(&board, view).len(), 3);
    board.read_with(view, |board, _| {
        assert_eq!(board.documents.error, None, "it is tried again");
    });
    service.record().offline = false;
    view.deactivate_window();
    let before = service.requests();
    view.executor().advance_clock(PAGES_WATCH);
    settle(view);
    assert_eq!(service.requests(), before, "nobody is looking");
}
