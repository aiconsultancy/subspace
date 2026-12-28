//! How the editor of a draft opens, whatever else goes on.

use gpui_kit::TestAppContext;

use super::{
    Board, Kind, Service, VisualTestContext, click, editing, editor, open_served, opened, rest,
    settle, shows, status, text, write,
};
use crate::documents::tests::service::DOCUMENT;

/// The document with the offer to go on with a draft that the person left.
fn left(cx: &mut TestAppContext) -> (Board, &mut VisualTestContext) {
    let (board, view) = editing(cx);
    write(&board, "Rest first. ", view);
    rest(1, view);
    board.update(view, |board, cx| board.close_document(DOCUMENT, cx));
    open_served(&board, view);
    assert!(shows("document-draft-offer", view));
    (board, view)
}

#[gpui_kit::test]
fn looking_for_a_draft_does_not_stop_an_editor_that_is_opening(cx: &mut TestAppContext) {
    for searches_first in [true, false] {
        let _service = Service::start(Kind::Subspace);
        let (board, view) = opened(cx);
        board.update_in(view, |board, window, cx| {
            if searches_first {
                board.follow_draft(DOCUMENT, cx);
            }
            board.edit_document(window, cx);
            board.follow_draft(DOCUMENT, cx);
        });
        settle(view);
        assert!(shows("document-draft", view), "{searches_first}");
    }
}

#[gpui_kit::test]
fn an_editor_that_cannot_open_any_more_leaves_nothing_waiting(cx: &mut TestAppContext) {
    let _service = Service::start(Kind::Subspace);
    let (board, view) = opened(cx);
    board.update_in(view, |board, window, cx| {
        board.edit_document(window, cx);
        assert!(board.documents.open.busy());
        // As another project opens.
        let open = std::mem::take(&mut board.documents.open).set_aside();
        assert!(!open.busy());
        board.documents.open = open;
        board.show_document(DOCUMENT, cx);
    });
    settle(view);
    assert!(!shows("document-draft", view));
    click("document-edit", view);
    assert!(shows("document-draft", view));
}

#[gpui_kit::test]
fn a_document_archived_meanwhile_says_so_in_place_of_an_editor(cx: &mut TestAppContext) {
    let service = Service::start(Kind::Subspace);
    let (board, view) = opened(cx);
    service.record().archived = true;
    click("document-edit", view);
    assert!(!shows("document-draft", view));
    board.read_with(view, |board, _| {
        let tab = board.documents.open.active().unwrap();
        assert_eq!(tab.error.as_deref(), Some("This document is archived."));
    });
}

#[gpui_kit::test]
fn a_draft_that_was_left_opens_without_a_connection(cx: &mut TestAppContext) {
    let service = Service::start(Kind::Subspace);
    let (board, view) = left(cx);
    service.record().offline = true;
    click("document-draft-resume", view);
    assert!(text(&board, view).contains("Rest first. "));
    write(&board, "Then go. ", view);
    rest(1, view);
    assert!(status(&board, view).contains("Draft kept on this computer only"));
    service.record().offline = false;
    rest(10, view);
    assert!(status(&board, view).contains("Draft saved privately"));
    let draft = service.record().draft.take().unwrap();
    assert!(draft.content.contains("Then go. "));
}

#[gpui_kit::test]
fn a_draft_opens_although_its_document_is_now_refused(cx: &mut TestAppContext) {
    let service = Service::start(Kind::Subspace);
    let (board, view) = left(cx);
    service.record().gone = true;
    board.update(view, |board, cx| board.read_open_document(cx));
    settle(view);
    board.read_with(view, |board, _| {
        assert!(board.documents.open.active().unwrap().content.is_none());
    });
    click("document-draft-resume", view);
    assert!(text(&board, view).contains("Rest first. "));
}

#[gpui_kit::test]
fn what_became_of_a_draft_elsewhere_shows_once_it_opens(cx: &mut TestAppContext) {
    let service = Service::start(Kind::Subspace);
    let (board, view) = left(cx);
    service.record().draft_elsewhere("From the phone.");
    service
        .record()
        .publish("Runbook", "Rewritten meanwhile.", "Mira Fenwick");
    click("document-draft-resume", view);
    board.update(view, |board, cx| board.read_open_document(cx));
    settle(view);
    assert!(shows("document-draft-clash", view));
    // The phone's draft is what the newer revision is compared with.
    let compared = editor(&board, view).read_with(view, |editor, _| editor.draft.text());
    assert_eq!(compared.content, "From the phone.");
}
