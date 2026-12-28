//! What becomes of a draft when a publication does not go through.

use gpui_kit::{TestAppContext, test::TestWindowExt as _};

use super::{
    Board, Kind, SHARED, Service, VisualTestContext, click, editing, editor, published, rest,
    settle, shows, status, text, toasts, write,
};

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
