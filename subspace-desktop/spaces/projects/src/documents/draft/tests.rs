//! Editing a document as a private draft, on each kind of service.

mod choices;
mod ending;
mod keeping;
mod opening;
mod publishing;

use std::{sync::Arc, time::Duration};

use gpui_kit::{Entity, TestAppContext, VisualTestContext, test::TestWindowExt as _};
use serde_json::json;
use subspace_api_client::documents::{CoreDocument, DocumentDraftLocation};
use subspace_framework::dashboard::{Dashboard as _, icon_button::IconButtonSize};

use super::{DraftEditor, keeper::Keeper};
use crate::{
    Projects,
    documents::tests::{
        click, open_served,
        service::{Kind, SHARED, Service},
        shows, toasts,
    },
    requests::STAND_IN,
    view::tests::{Page, narrow, settle, wide},
};

type Board = Entity<Projects>;

/// The document open in a wide window.
fn opened(cx: &mut TestAppContext) -> (Board, &mut VisualTestContext) {
    let (board, view) = wide(IconButtonSize::Small, Page::Overview, cx);
    open_served(&board, view);
    (board, view)
}

/// The document open with its editor.
fn editing(cx: &mut TestAppContext) -> (Board, &mut VisualTestContext) {
    let (board, view) = opened(cx);
    click("document-edit", view);
    assert!(shows("document-draft", view));
    (board, view)
}

/// The document's draft as another window of the app has it.
fn elsewhere(document: &CoreDocument) -> Arc<Keeper> {
    let client = STAND_IN.with_borrow(Clone::clone).unwrap();
    Keeper::open(&client, document, "project-sub", &[]).unwrap()
}

fn document(board: &Board, view: &VisualTestContext) -> CoreDocument {
    board.read_with(view, |board, _| {
        let tab = board.documents.open.active().unwrap();
        tab.record().unwrap().clone()
    })
}

fn editor(board: &Board, view: &VisualTestContext) -> Entity<DraftEditor> {
    board.read_with(view, |board, _| {
        let tab = board.documents.open.active().unwrap();
        tab.editing().unwrap().editor.clone()
    })
}

/// Types in the text.
fn write(board: &Board, text: &str, view: &mut VisualTestContext) {
    let editor = editor(board, view);
    let content = editor.read_with(view, |editor, _| editor.content.clone());
    view.update(|window, cx| content.update(cx, |content, cx| content.focus(window, cx)));
    view.simulate_input(text);
    settle(view);
}

/// Lets typing rest for long enough to deliver, or to try again.
fn rest(seconds: u64, view: &mut VisualTestContext) {
    view.executor().advance_clock(Duration::from_secs(seconds));
    settle(view);
}

fn text(board: &Board, view: &VisualTestContext) -> String {
    let editor = editor(board, view);
    editor.read_with(view, |editor, cx| {
        editor.content.read(cx).value(cx).to_string()
    })
}

fn status(board: &Board, view: &VisualTestContext) -> String {
    board.read_with(view, |board, cx| board.status(cx).unwrap().to_string())
}

fn published(service: &Service) -> String {
    let record = service.record();
    record.revisions.last().unwrap().1.clone()
}

#[gpui_kit::test]
fn a_draft_is_kept_and_published_on_both_services(cx: &mut TestAppContext) {
    for kind in SHARED {
        let service = Service::start(kind);
        let (board, view) = editing(cx);
        assert_eq!(status(&board, view), "Subspace API · 1 project");
        write(&board, "Rest first. ", view);
        assert!(service.writes().is_empty(), "typing is on its way");
        rest(1, view);
        let kept = match kind {
            Kind::Nett => "Draft kept on this computer only, ",
            _ => "Draft saved privately, ",
        };
        assert!(status(&board, view).contains(kept), "{kind:?}");
        assert_eq!(service.record().revisions.len(), 2, "nobody else sees it");

        click("document-draft-publish", view);
        assert!(!shows("document-draft", view));
        assert!(published(&service).contains("Rest first. "));
        assert!(shows("document-revision:3", view), "{kind:?}");
        assert!(shows("document-edit", view), "and it can be edited again");
        assert!(service.record().draft.is_none());
    }
}

#[gpui_kit::test]
fn keys_go_to_the_text_as_soon_as_the_editor_opens(cx: &mut TestAppContext) {
    let _service = Service::start(Kind::Subspace);
    let (board, view) = editing(cx);
    view.simulate_input("Typed");
    settle(view);
    assert!(text(&board, view).contains("Typed"));
}

#[gpui_kit::test]
fn a_service_without_drafts_has_them_kept_on_this_computer(cx: &mut TestAppContext) {
    let service = Service::start(Kind::Subspace);
    service.record().drafts = false;
    let (board, view) = editing(cx);
    write(&board, "Rest first. ", view);
    rest(1, view);
    assert!(status(&board, view).contains("Draft kept on this computer only, "));
    click("document-draft-publish", view);
    assert!(published(&service).contains("Rest first. "));
}

#[gpui_kit::test]
fn an_unchanged_text_makes_no_draft_and_cannot_be_published(cx: &mut TestAppContext) {
    let service = Service::start(Kind::Subspace);
    let (board, view) = editing(cx);
    rest(1, view);
    let draft = editor(&board, view).read_with(view, |editor, _| editor.draft.clone());
    assert!(!draft.is_stored() && draft.location() == DocumentDraftLocation::Device);
    click("document-draft-publish", view);
    assert!(service.writes().is_empty() && shows("document-draft", view));
}

#[gpui_kit::test]
fn the_editor_opens_only_where_the_person_still_looks(cx: &mut TestAppContext) {
    // A dialog that opened meanwhile keeps the keyboard, too.
    let ways: [(
        &str,
        fn(&mut Projects, &mut gpui_kit::Window, &mut gpui_kit::Context<Projects>),
    ); 3] = [
        ("another Space", |board, window, cx| {
            board.deactivate(window, cx)
        }),
        ("a dialog", |board, window, cx| {
            board.open_project_editor(window, cx)
        }),
        ("the section", |board, _, cx| {
            board.show_page(
                crate::navigation::Destination::Page(crate::ProjectSection::Overview),
                cx,
            );
        }),
    ];
    for (place, leave) in ways {
        let _service = Service::start(Kind::Subspace);
        let (board, view) = opened(cx);
        view.update(|window, cx| {
            window.click("document-edit", cx);
            board.update(cx, |board, cx| leave(board, window, cx));
        });
        settle(view);
        board.read_with(view, |board, _| {
            let mut tabs = board.documents.open.iter();
            assert!(tabs.next().unwrap().editing().is_none(), "{place}");
        });
    }
}

#[gpui_kit::test]
fn discarding_asks_first_and_deletes_the_draft_everywhere(cx: &mut TestAppContext) {
    let service = Service::start(Kind::Subspace);
    let (board, view) = editing(cx);
    write(&board, "Rest first. ", view);
    rest(1, view);
    assert!(service.record().draft.is_some());
    click("document-draft-discard", view);
    click("confirm-cancel", view);
    assert!(text(&board, view).contains("Rest first. "));
    click("document-draft-discard", view);
    click("confirm-action", view);
    assert!(!shows("document-draft", view) && !shows("document-draft-offer", view));
    assert!(service.record().draft.is_none());
    assert_eq!(service.record().revisions.len(), 2);
}

#[gpui_kit::test]
fn a_discard_that_needs_a_sign_in_leaves_the_editor_open(cx: &mut TestAppContext) {
    let service = Service::start(Kind::Subspace);
    let (board, view) = editing(cx);
    write(&board, "Rest first. ", view);
    rest(1, view);
    let said = toasts(&board, view);
    service.record().refusal = Some((401, json!({"detail": "Sign in again."})));
    click("document-draft-discard", view);
    click("confirm-action", view);
    assert!(text(&board, view).contains("Rest first. "));
    let refused = editor(&board, view).read_with(view, |editor, _| editor.error.is_some());
    assert!(refused && said.borrow().is_empty());
    assert!(elsewhere(&document(&board, view)).draft().is_stored());

    // Out of reach, the draft ends here alone, and the person hears of it.
    service.record().offline = true;
    click("document-draft-discard", view);
    click("confirm-action", view);
    assert!(!shows("document-draft", view));
    assert!(service.record().draft.is_some());
}

#[gpui_kit::test]
fn the_type_changes_at_once_and_leaves_the_draft_alone(cx: &mut TestAppContext) {
    for kind in SHARED {
        let service = Service::start(kind);
        let (board, view) = editing(cx);
        write(&board, "Rest first. ", view);
        click("document-type-button", view);
        view.update(|window, cx| window.click(("menu-option", 1usize), cx));
        settle(view);
        assert_eq!(service.record().kind_id.as_deref(), Some("guide"));
        assert_eq!(service.record().revisions.len(), 2, "{kind:?}");
        assert!(text(&board, view).contains("Rest first. "));
        assert!(!shows("document-draft-clash", view));
        view.update(|window, _| {
            let picker = window.find("document-type-button");
            assert_eq!(picker.label(), Some("Type: Type guide"));
        });
    }
}

#[gpui_kit::test]
fn a_narrow_page_has_the_draft_above_what_the_inspector_says(cx: &mut TestAppContext) {
    let _service = Service::start(Kind::Subspace);
    let (board, view) = narrow(IconButtonSize::Small, Page::Overview, cx);
    open_served(&board, view);
    board.update_in(view, |board, window, cx| board.edit_document(window, cx));
    settle(view);
    view.update(|window, _| {
        let page = window.find("project-document").bounds();
        let draft = window.find("document-draft").bounds();
        let kind = window.find("document-type-button").bounds();
        assert!(draft.bottom() <= kind.top());
        assert!(draft.left() >= page.left() && draft.right() <= page.right());
    });
}
