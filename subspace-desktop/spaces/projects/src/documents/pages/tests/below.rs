//! The pages above and below an open document, and making one below it.

use gpui_kit::component::input::InputState;
use serde_json::json;

use super::*;
use crate::documents::{form::Form, tests::toasts};

fn open(page: &str, view: &mut VisualTestContext) {
    click(format!("project-document:{page}"), view);
}

fn on_show(board: &Board, view: &VisualTestContext) -> String {
    board.read_with(view, |board, _| {
        let open = board.documents.open.active();
        open.map_or("the list", |open| open.title()).to_owned()
    })
}

/// Types the title of the document that is being made.
fn name(board: &Board, title: &str, view: &mut VisualTestContext) {
    board.update_in(view, |board, window, cx| {
        let form = board.documents.form.as_ref().expect("the form is open");
        let title = title.to_owned();
        form.title.update(cx, |input: &mut InputState, cx| {
            input.set_value(title, window, cx);
        });
    });
    settle(view);
}

#[gpui_kit::test]
fn a_page_shows_the_way_to_those_above_and_below_it(cx: &mut TestAppContext) {
    for kind in SHARED {
        let _service = handbook(kind);
        let (board, view) = list(cx);
        click("project-page-fold:handbook", view);
        open("releases", view);
        assert_eq!(on_show(&board, view), "Releases", "{kind:?}");
        assert!(shows("document-path:handbook", view) && shows("document-children", view));
        click("project-child-page:signing", view);
        assert_eq!(on_show(&board, view), "Signing");
        assert!(!shows("document-children", view), "it has none");
        assert!(shows("document-new-child", view));
        click("document-path:handbook", view);
        assert_eq!(on_show(&board, view), "Handbook");
        assert!(!shows("document-path:handbook", view), "it is at the top");
        assert!(shows("project-child-page:rollback", view));
    }
}

#[gpui_kit::test]
fn nothing_of_the_tree_shows_without_nested_pages_or_the_right(cx: &mut TestAppContext) {
    for kind in SHARED {
        let service = handbook(kind);
        service.record().features.clear();
        let (_board, view) = list(cx);
        open("handbook", view);
        assert!(shows("project-document", view));
        for id in ["document-children", "document-new-child"] {
            assert!(!shows(id, view), "{kind:?}: {id}");
        }
    }
    let _service = handbook(Kind::Subspace);
    let (board, view) = list(cx);
    super::refusals::as_person_with(&board, json!({"canEditWork": true}), view);
    open("handbook", view);
    assert!(shows("document-children", view) && !shows("document-new-child", view));
}

#[gpui_kit::test]
fn a_new_child_page_goes_under_the_page_it_was_made_from(cx: &mut TestAppContext) {
    for kind in SHARED {
        let service = handbook(kind);
        let (board, view) = list(cx);
        let said = toasts(&board, view);
        open("checklist", view);
        click("document-new-child", view);
        board.read_with(view, |board, _| {
            let parent = board.documents.form.as_ref().and_then(Form::parent);
            assert_eq!(parent.unwrap().title, "Checklist");
        });
        name(&board, "Before the release", view);
        click("project-document-save", view);
        assert_eq!(said.take(), ["Document created."]);
        let made = service.record().created.pop().unwrap();
        assert_eq!(made["home"]["projectId"], "project-sub");
        assert_eq!(made["parentId"], "checklist", "{kind:?}");
        assert_eq!(on_show(&board, view), "Checklist");
        assert!(shows("project-child-page:new-Before the release", view));
        board.update(view, |board, cx| {
            // This fixture serves documents only. Supply the refreshed project
            // that a real project read returns after creation.
            board.record = Some(Ok(writable_record()));
            let list = crate::navigation::Destination::Page(ProjectSection::Documents);
            board.show_page(list, cx);
        });
        settle(view);
        menu("handbook", view);
        choose("New child page", view);
        name(&board, "Roll-out", view);
        click("project-document-save", view);
        let tree = tree(&board, view);
        assert!(tree.contains(&"-- Roll-out".to_owned()), "{tree:?}");
        assert!(
            tree.contains(&"-- Before the release".to_owned()),
            "{tree:?}"
        );
    }
}

#[gpui_kit::test]
fn back_never_strands_a_child_form_over_the_overview(cx: &mut TestAppContext) {
    let _service = handbook(Kind::Subspace);
    let (board, view) = list(cx);
    open("checklist", view);
    board.update(view, |board, _| board.section = ProjectSection::Overview);
    click("document-new-child", view);
    name(&board, "Notes", view);
    board.update_in(view, |board, window, cx| board.go_back(window, cx));
    settle(view);
    assert!(shows("project-document-cancel", view));
    click("project-document-cancel", view);
    assert_eq!(on_show(&board, view), "Checklist");
}

#[gpui_kit::test]
fn an_open_page_follows_children_added_elsewhere(cx: &mut TestAppContext) {
    let service = handbook(Kind::Subspace);
    let (_board, view) = list(cx);
    open("checklist", view);
    view.update(|window, _| window.activate_window());
    service
        .record()
        .pages
        .push(ServicePage::new("notes", "Notes", Some("checklist")));
    view.executor().advance_clock(PAGES_WATCH);
    settle(view);
    assert!(shows("project-child-page:notes", view));
}

#[gpui_kit::test]
fn a_refused_child_page_keeps_what_was_typed(cx: &mut TestAppContext) {
    let service = handbook(Kind::Subspace);
    let (board, view) = list(cx);
    open("checklist", view);
    click("document-new-child", view);
    name(&board, "Before the release", view);
    let words = "Unarchive the parent before adding a page.";
    service.record().refusal = Some((409, json!({"detail": words})));
    click("project-document-save", view);
    board.read_with(view, |board, cx| {
        assert_eq!(board.documents.error.as_deref(), Some(words));
        let form = board.documents.form.as_ref().unwrap();
        assert_eq!(form.title.read(cx).value(), "Before the release");
    });
    click("project-document-save", view);
    assert_eq!(service.record().created.len(), 1, "it can be sent again");
}

#[gpui_kit::test]
fn the_fifth_level_takes_no_page_below_it(cx: &mut TestAppContext) {
    let service = handbook(Kind::Subspace);
    {
        let mut record = service.record();
        record
            .pages
            .push(ServicePage::new("four", "Four", Some("signing")));
        record
            .pages
            .push(ServicePage::new("five", "Five", Some("four")));
    }
    let (board, view) = list(cx);
    for page in ["handbook", "releases", "signing", "four"] {
        click(format!("project-page-fold:{page}"), view);
    }
    menu("five", view);
    choose("New child page", view);
    board.read_with(view, |board, _| assert!(board.documents.form.is_none()));
    press("escape", view);
    open("five", view);
    click("document-new-child", view);
    board.read_with(view, |board, _| assert!(board.documents.form.is_none()));
}
