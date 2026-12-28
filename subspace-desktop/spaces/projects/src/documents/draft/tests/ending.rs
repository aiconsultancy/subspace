//! A draft that is published or discarded elsewhere ends here too, and one
//! that ends here alone says so.

use gpui_kit::TestAppContext;
use serde_json::json;

use super::{
    Board, Kind, SHARED, Service, VisualTestContext, click, document, editing, editor, elsewhere,
    open_served, rest, settle, shows, text, write,
};
use crate::documents::tests::service::DOCUMENT;

/// Another window of the app publishes or discards the draft.
fn end_elsewhere(publish: bool, board: &Board, view: &VisualTestContext) {
    let window = elsewhere(&document(board, view));
    let ended = window.with_session(|session, draft| {
        if publish {
            session.publish(draft).map(drop)
        } else {
            session.discard(draft)
        }
    });
    ended.unwrap();
}

#[gpui_kit::test]
fn a_draft_that_ends_in_another_window_ends_here_too(cx: &mut TestAppContext) {
    for publish in [true, false] {
        let service = Service::start(Kind::Subspace);
        let (board, view) = editing(cx);
        write(&board, "Rest first. ", view);
        end_elsewhere(publish, &board, view);
        rest(1, view);
        assert!(text(&board, view).contains("Rest first. "));
        let editor = editor(&board, view);
        editor.read_with(view, |editor, _| {
            assert!(!editor.draft.is_stored(), "published: {publish}");
        });
        let requests = service.requests();
        rest(10, view);
        rest(10, view);
        assert_eq!(service.requests(), requests, "there is nothing to ask");

        board.update(view, |board, cx| board.read_open_document(cx));
        settle(view);
        board.update(view, |board, cx| board.close_document(DOCUMENT, cx));
        open_served(&board, view);
        assert!(!shows("document-draft-offer", view), "nothing is left");
    }
}

#[gpui_kit::test]
fn a_draft_published_on_another_device_does_not_come_back(cx: &mut TestAppContext) {
    let service = Service::start(Kind::Subspace);
    let (board, view) = editing(cx);
    write(&board, "Rest first. ", view);
    rest(1, view);
    let draft = service.record().draft.take().expect("delivered");
    service
        .record()
        .publish(&draft.title, &draft.content, "Ada Kim");
    board.update(view, |board, cx| board.read_open_document(cx));
    settle(view);
    rest(1, view);
    assert!(!shows("document-draft", view));
    assert!(service.record().draft.is_none(), "it came back");
    board.update(view, |board, cx| board.close_document(DOCUMENT, cx));
    open_served(&board, view);
    assert!(!shows("document-draft-offer", view));
}

#[gpui_kit::test]
fn a_draft_published_in_another_window_does_not_come_back(cx: &mut TestAppContext) {
    for kind in SHARED {
        let service = Service::start(kind);
        let (board, view) = editing(cx);
        write(&board, "Rest first. ", view);
        rest(1, view);
        end_elsewhere(true, &board, view);
        for _ in 0..2 {
            board.update(view, |board, cx| board.read_open_document(cx));
            settle(view);
            rest(1, view);
        }
        assert!(!shows("document-draft", view), "{kind:?}");
        assert!(service.record().draft.is_none(), "it came back");
        board.update(view, |board, cx| board.close_document(DOCUMENT, cx));
        open_served(&board, view);
        assert!(!shows("document-draft-offer", view), "{kind:?}");
    }
}

#[gpui_kit::test]
fn typing_on_after_the_draft_ended_elsewhere_starts_another(cx: &mut TestAppContext) {
    let service = Service::start(Kind::Subspace);
    let (board, view) = editing(cx);
    write(&board, "Rest first. ", view);
    end_elsewhere(false, &board, view);
    rest(1, view);
    assert!(service.record().draft.is_none());
    write(&board, "Then go. ", view);
    rest(1, view);
    let draft = service.record().draft.take().unwrap();
    assert!(draft.content.contains("Rest first. ") && draft.content.contains("Then go. "));
}

/// The service fails once, at the discard, and can be read right after.
#[gpui_kit::test]
fn a_discard_that_did_not_reach_the_service_says_so(cx: &mut TestAppContext) {
    let service = Service::start(Kind::Subspace);
    let (board, view) = editing(cx);
    write(&board, "Rest first. ", view);
    rest(1, view);
    service.record().refusal = Some((503, json!({})));
    click("document-draft-discard", view);
    click("confirm-action", view);
    assert!(!shows("document-draft", view), "gone from here");
    assert!(service.record().draft.is_some(), "but not from the service");
    let error = board.read_with(view, |board, _| {
        board.documents.open.active().unwrap().error.clone()
    });
    assert!(error.is_some(), "nobody said so");
}
