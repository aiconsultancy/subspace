//! Documents open in the tab strip.

mod new_document;
mod room;

use gpui_kit::{
    Context, Entity, TestAppContext, VisualTestContext, Window, point, px, test::TestWindowExt as _,
};
use subspace_framework::dashboard::{Dashboard as _, icon_button::IconButtonSize};

use super::{Page, click_and_draw, click_at_and_draw, fast_click, settle, writable_record};
use crate::view::tests::narrow_no_frame;
use crate::view::tests::wide_no_frame;
use crate::{
    ProjectSection, Projects,
    documents::tests::{content, row},
    milestone_page::Detail,
    view::scroll_state,
};

const TABS: &str = "projects-open-tabs";
const TITLES: [(&str, &str); 4] = [
    ("notes", "Fixture notes"),
    (
        "plan",
        "Fixture plan with a long title that a tab has to cut",
    ),
    (
        "guide",
        "Fixture guide with a long title that a tab has to cut",
    ),
    ("report", "Fixture report"),
];

/// The project's documents on show: [`TITLES`], then enough to scroll.
fn list(board: &Entity<Projects>, view: &mut VisualTestContext) {
    board.update(view, |board, cx| {
        board.projects = Some(Ok(vec![writable_record().project]));
        board.section = ProjectSection::Documents;
        let more = (0..40).map(|index| row(&format!("more-{index}"), "Further notes"));
        let named = TITLES.map(|(id, title)| row(id, title));
        board
            .documents
            .seed_list(named.into_iter().chain(more).collect());
        cx.notify();
    });
    settle(view);
}

/// Opens a document from the list, and stands in for the service's reply.
fn open(id: &'static str, board: &Entity<Projects>, view: &mut VisualTestContext) {
    view.update(|window, cx| click_and_draw(window, format!("project-document:{id}"), cx));
    settle(view);
    reply(id, board, view);
}

/// The service's reply for the open document `id`.
fn reply(id: &'static str, board: &Entity<Projects>, view: &mut VisualTestContext) {
    let title = TITLES.iter().find(|(key, _)| *key == id).unwrap().1;
    board.update(view, |board, cx| {
        let open = &mut board.documents.open;
        assert_eq!(open.active().unwrap().title(), title);
        open.open_for_test(row(id, title), content(title));
        cx.notify();
    });
    settle(view);
}

/// All of [`TITLES`] in tabs, as they are once the service has replied.
fn open_all(board: &Entity<Projects>, view: &mut VisualTestContext) {
    list(board, view);
    board.update(view, |board, cx| {
        for (id, title) in TITLES {
            let open = &mut board.documents.open;
            open.open_for_test(row(id, title), content(title));
        }
        cx.notify();
    });
    settle(view);
}

fn click(id: &'static str, view: &mut VisualTestContext) {
    fast_click(view, id);
}

fn click_tab(index: usize, view: &mut VisualTestContext) {
    view.update(|window, cx| {
        let bounds = window.within(TABS).find(index).bounds();
        super::pointer_click_at(window, bounds.center(), cx);
    });
    settle(view);
}

fn close_tab(index: usize, view: &mut VisualTestContext) {
    view.update(|window, cx| {
        window.within(TABS).hover(index, cx);
        let bounds = window.within(TABS).within(index).find("close-tab").bounds();
        click_at_and_draw(window, bounds.center(), cx);
    });
    settle(view);
}

/// The IDs of the open documents, and of the one that shows.
fn opened(board: &Entity<Projects>, view: &mut VisualTestContext) -> (Vec<String>, String) {
    board.read_with(view, |board, _| {
        let open = &board.documents.open;
        let ids = open.iter().map(|document| document.row.id.clone());
        let active = open.active().map(|document| document.row.id.clone());
        (ids.collect(), active.unwrap_or_default())
    })
}

#[gpui_kit::test]
fn closing_a_document_returns_to_the_list_where_it_was(cx: &mut TestAppContext) {
    let (board, view) = wide_no_frame(IconButtonSize::Small, Page::Overview, cx);
    list(&board, view);
    let offset = point(px(0.), px(-40.));
    board.update(view, |board, cx| {
        scroll_state(board).1.set_offset(offset);
        cx.notify();
    });
    settle(view);
    open("notes", &board, view);
    view.update(|window, _| {
        assert!(window.try_find("project-document").is_some());
        assert!(window.try_find("project-documents").is_none());
        let tabs = window.within(TABS);
        assert_eq!(tabs.find(0usize).label(), Some("Documents"));
        assert_eq!(tabs.find(1usize).label(), Some("Fixture notes"));
        assert_eq!(tabs.find(1usize).selected(), Some(true));
        let section = window.find("project-section:documents");
        assert_eq!(section.selected(), Some(true));
    });
    close_tab(1, view);
    view.update(|window, cx| {
        assert!(window.try_find("project-documents").is_some());
        assert!(window.within(TABS).try_find(1usize).is_none());
        let (id, scroll) = scroll_state(board.read(cx));
        assert_eq!(id, "project-documents-scroll");
        assert_eq!(scroll.offset(), offset);
    });
}

#[gpui_kit::test]
fn several_documents_stay_open_and_opening_one_again_goes_to_its_tab(cx: &mut TestAppContext) {
    let (board, view) = wide_no_frame(IconButtonSize::Small, Page::Overview, cx);
    list(&board, view);
    open("notes", &board, view);
    click("project-document-back", view);
    assert_eq!(opened(&board, view), (vec!["notes".into()], String::new()));
    open("report", &board, view);
    let both = || vec!["notes".to_owned(), "report".to_owned()];
    assert_eq!(opened(&board, view), (both(), "report".into()));
    click_tab(0, view);
    click("project-document:notes", view);
    assert_eq!(opened(&board, view), (both(), "notes".into()));
    click_tab(2, view);
    close_tab(1, view);
    assert_eq!(
        opened(&board, view),
        (vec!["report".into()], "report".into()),
        "closing another tab leaves this one open"
    );
}

#[gpui_kit::test]
fn each_way_to_a_tab_reads_its_document_and_keeps_its_text_meanwhile(cx: &mut TestAppContext) {
    type Way = fn(&mut Projects, &mut Window, &mut Context<Projects>);
    let ways: [(&str, Way); 4] = [
        ("its tab", |board, _, cx| {
            board.documents.open.leave();
            board.show_document("notes", cx);
        }),
        ("its row", |board, _, cx| {
            board.documents.open.leave();
            board.open_project_document(row("notes", "Fixture notes"), cx);
        }),
        ("Back from a milestone over it", |board, window, cx| {
            board.milestone_pages.detail = Some(Detail {
                milestone: "milestone-first".into(),
            });
            board.go_back(window, cx);
        }),
        ("the Space itself", |board, window, cx| {
            board.deactivate(window, cx);
            board.activate(window, cx);
        }),
    ];
    let (board, view) = wide_no_frame(IconButtonSize::Small, Page::Overview, cx);
    list(&board, view);
    open("notes", &board, view);
    for (name, way) in ways {
        view.update(|window, cx| {
            board.update(cx, |board, cx| {
                let title = "Fixture notes";
                let open = &mut board.documents.open;
                open.open_for_test(row("notes", title), content(title));
                assert!(!board.documents.reading());
                way(board, window, cx);
                let document = board.documents.open.active().unwrap();
                assert!(document.content.is_some(), "{name} keeps the text");
                assert!(board.documents.reading(), "{name} reads it again");
            });
        });
    }
}

#[gpui_kit::test]
fn an_open_document_shows_its_place_and_its_properties(cx: &mut TestAppContext) {
    let (board, view) = wide_no_frame(IconButtonSize::Small, Page::Overview, cx);
    list(&board, view);
    let mut document = row("notes", "Fixture notes");
    document.document_type = Some(
        serde_json::from_value(serde_json::json!({
            "id": "guide", "name": "Guide", "isActive": true
        }))
        .unwrap(),
    );
    document.last_edited_at = Some("2026-11-28T12:00:00Z".parse().unwrap());
    board.update(view, |board, cx| {
        let open = &mut board.documents.open;
        open.open_for_test(document, content("Fixture notes"));
        cx.notify();
    });
    settle(view);
    view.update(|window, _| {
        let back = window.find("project-document-back");
        assert_eq!(back.label(), Some("Back to documents"));
        assert!(window.try_find("projects-initiative-button").is_none());
        for fact in ["Type", "Revision", "Updated"] {
            let fact = format!("inspector-fact:{fact}");
            assert!(window.try_find(fact.clone()).is_some(), "{fact}");
        }
        assert!(window.try_find("inspector-fact:Health").is_none());
    });
    click("project-document-back", view);
    view.update(|window, _| {
        assert!(window.try_find("inspector-fact:Health").is_some());
        assert!(window.try_find("project-documents").is_some());
    });
}

#[gpui_kit::test]
fn a_document_the_service_now_refuses_says_so_in_its_tab(cx: &mut TestAppContext) {
    let (board, view) = wide_no_frame(IconButtonSize::Small, Page::Overview, cx);
    list(&board, view);
    open("notes", &board, view);
    click("project-document-back", view);
    // No account is signed in, so the read is refused.
    click_tab(1, view);
    view.update(|window, cx| {
        let document = board.read(cx).documents.open.active().unwrap();
        assert!(document.error.is_some() && document.content.is_none());
        assert!(window.try_find("projects-retry").is_some());
        assert!(window.try_find("project-document-loading").is_none());
    });
}

#[gpui_kit::test]
fn back_from_another_space_opens_the_document_while_it_has_its_tab(cx: &mut TestAppContext) {
    let (board, view) = wide_no_frame(IconButtonSize::Small, Page::Overview, cx);
    list(&board, view);
    open("notes", &board, view);
    let place = view.update(|_, cx| board.read(cx).return_location(cx).unwrap());
    assert_eq!(place.label.as_ref(), "Fixture notes");
    click("project-section:milestones", view);
    assert_eq!(opened(&board, view).1, "");
    let go_back = |view: &mut VisualTestContext| {
        view.update(|window, cx| {
            board.update(cx, |board, cx| board.return_to(&place.key, window, cx))
        })
    };
    assert!(go_back(view));
    assert_eq!(opened(&board, view).1, "notes");
    board.update(view, |board, cx| {
        let mut other = writable_record().project;
        other.id = "project-nav".into();
        let first = writable_record().project;
        board.projects = Some(Ok(vec![first, other]));
        board.select("project-nav", cx);
        assert_eq!(board.documents.open.iter().count(), 0);
    });
    assert!(go_back(view), "the project it is in keeps its tabs");
    assert_eq!(opened(&board, view).1, "notes");
    board.update(view, |board, cx| board.close_document("notes", cx));
    assert!(!go_back(view), "a closed document is no longer a place");
}

#[gpui_kit::test]
fn a_change_of_access_closes_the_documents_menu(cx: &mut TestAppContext) {
    let (board, view) = narrow_no_frame(IconButtonSize::Small, Page::Overview, cx);
    open_all(&board, view);
    click("projects-more-documents-button", view);
    view.update(|window, _| assert!(window.try_find("menu").is_some()));
    board.update(view, |board, cx| {
        board.access_revision = board.access_revision.wrapping_add(1);
        board.follow_account(cx);
    });
    view.update(|window, cx| {
        window.render_frame(cx);
        assert!(window.try_find("menu").is_none(), "its titles are gone");
        assert!(board.read(cx).modal(cx).is_none());
    });
}
