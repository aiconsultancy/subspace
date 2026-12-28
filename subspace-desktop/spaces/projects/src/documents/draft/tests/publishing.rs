//! What becomes of a draft when a publication does not go through.

use gpui_kit::{TestAppContext, test::TestWindowExt as _};

use super::{
    Board, Kind, SHARED, Service, VisualTestContext, click, editing, editor, open_served,
    published, rest, settle, shows, status, text, toasts, write,
};
use crate::documents::tests::service::DOCUMENT;

fn error(board: &Board, view: &VisualTestContext) -> Option<String> {
    editor(board, view).read_with(view, |editor, _| editor.error.clone())
}

/// The draft was published as revision 3, but the reply was lost.
fn unconfirmed<'a>(
    service: &Service,
    cx: &'a mut TestAppContext,
) -> (Board, &'a mut VisualTestContext) {
    let (board, view) = editing(cx);
    write(&board, "Rest first. ", view);
    service.record().loses_reply = true;
    click("document-draft-publish", view);
    assert!(error(&board, view).is_some());
    assert_eq!(service.record().revisions.len(), 3);
    rest(1, view);
    rest(10, view);
    assert!(text(&board, view).contains("Rest first. "));
    assert!(!shows("document-draft-clash", view));
    (board, view)
}

#[gpui_kit::test]
fn publishing_again_after_a_lost_reply_ends_the_draft(cx: &mut TestAppContext) {
    for kind in SHARED {
        let service = Service::start(kind);
        let (board, view) = unconfirmed(&service, cx);
        let said = toasts(&board, view);
        click("document-draft-publish", view);
        assert!(!shows("document-draft", view), "{kind:?}");
        assert_eq!(*said.borrow(), ["Revision 3 published."]);
        assert!(published(&service).contains("Rest first. "));
        assert_eq!(service.record().revisions.len(), 3);
    }
}

#[gpui_kit::test]
fn a_refresh_after_a_lost_reply_ends_the_draft_too(cx: &mut TestAppContext) {
    for kind in SHARED {
        let service = Service::start(kind);
        let (board, view) = unconfirmed(&service, cx);
        let said = toasts(&board, view);
        board.update(view, |board, cx| board.read_open_document(cx));
        settle(view);
        assert!(!shows("document-draft-clash", view), "{kind:?}");
        assert!(!shows("document-draft", view));
        assert_eq!(*said.borrow(), ["Revision 3 published."]);
        assert_eq!(service.record().revisions.len(), 3);
        view.update(|window, _| assert!(window.try_find("document-edit").is_some()));
    }
}

#[gpui_kit::test]
fn a_lost_reply_is_known_after_the_app_starts_again(cx: &mut TestAppContext) {
    for kind in SHARED {
        let service = Service::start(kind);
        let (board, view) = unconfirmed(&service, cx);
        board.update(view, |board, cx| board.close_document(DOCUMENT, cx));
        open_served(&board, view);
        // A service that keeps drafts has said that this one ended.
        let here = shows("document-draft-offer", view);
        assert_eq!(here, kind == Kind::Nett);
        if here {
            let said = toasts(&board, view);
            click("document-draft-resume", view);
            assert_eq!(*said.borrow(), ["Revision 3 published."]);
        }
        assert!(!shows("document-draft", view) && shows("document-edit", view));
        assert_eq!(service.record().revisions.len(), 3);
    }
}

#[gpui_kit::test]
fn why_a_draft_was_not_published_stays_until_the_person_goes_on(cx: &mut TestAppContext) {
    let service = Service::start(Kind::Subspace);
    let (board, view) = editing(cx);
    write(&board, "Rest first. ", view);
    service.record().offline = true;
    click("document-draft-publish", view);
    let refused = error(&board, view);
    assert!(refused.is_some());
    rest(1, view);
    assert!(status(&board, view).contains("Draft kept on this computer only"));
    assert_eq!(error(&board, view), refused);
    service.record().offline = false;
    rest(10, view);
    assert!(status(&board, view).contains("Draft saved privately"));
    assert_eq!(error(&board, view), refused);
    write(&board, "Then go. ", view);
    assert_eq!(error(&board, view), None);
}

#[gpui_kit::test]
fn an_unarchived_document_no_longer_says_that_it_is_archived(cx: &mut TestAppContext) {
    let service = Service::start(Kind::Subspace);
    let (board, view) = editing(cx);
    write(&board, "Rest first. ", view);
    service.record().archived = true;
    click("document-draft-publish", view);
    assert!(error(&board, view).unwrap().contains("archived"));
    service.record().archived = false;
    board.update(view, |board, cx| board.read_open_document(cx));
    settle(view);
    assert_eq!(error(&board, view), None);
}

#[gpui_kit::test]
fn a_draft_outlasts_the_archiving_of_its_document(cx: &mut TestAppContext) {
    let service = Service::start(Kind::Subspace);
    let (board, view) = editing(cx);
    write(&board, "Rest first. ", view);
    rest(1, view);
    board.update(view, |board, cx| board.close_document(DOCUMENT, cx));
    service.record().archived = true;

    open_served(&board, view);
    let refused = board.read_with(view, |board, _| {
        let tab = board.documents.open.active().unwrap();
        tab.error.clone()
    });
    assert_eq!(refused, None, "nothing is wrong");
    click("document-draft-resume", view);
    let archived = Some("This document is archived. Your draft is kept.".to_owned());
    assert_eq!(error(&board, view), archived);
    assert!(status(&board, view).contains("Draft saved privately"));
    write(&board, "Then go. ", view);
    rest(1, view);
    assert_eq!(error(&board, view), archived);
    assert!(status(&board, view).contains("Draft kept on this computer only"));

    let said = toasts(&board, view);
    click("document-draft-discard", view);
    click("confirm-action", view);
    assert_eq!(error(&board, view), archived);
    assert!(said.borrow().is_empty());
    assert!(text(&board, view).contains("Then go. "));
    assert!(service.record().draft.is_some(), "on neither side");

    service.record().archived = false;
    board.update(view, |board, cx| board.read_open_document(cx));
    settle(view);
    assert_eq!(error(&board, view), None);
    click("document-draft-publish", view);
    assert!(published(&service).contains("Then go. "));
    assert!(service.record().draft.is_none());
    board.update(view, |board, cx| board.close_document(DOCUMENT, cx));
    open_served(&board, view);
    assert!(!shows("document-draft-offer", view));
}
