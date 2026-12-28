//! A draft that meets other text asks which to go on with, and loses neither.

use gpui_kit::{TestAppContext, test::TestWindowExt as _};
use subspace_api_client::documents::DraftText;

use super::{
    Board, Kind, SHARED, Service, VisualTestContext, click, document, editing, editor, elsewhere,
    open_served, published, rest, settle, shows, status, text, toasts, write,
};
use crate::documents::tests::service::DOCUMENT;

/// The draft as its tab shows it after somebody published revision 3.
fn overtaken<'a>(
    service: &Service,
    cx: &'a mut TestAppContext,
) -> (Board, &'a mut VisualTestContext) {
    let (board, view) = editing(cx);
    write(&board, "Rest first. ", view);
    rest(1, view);
    service
        .record()
        .publish("Runbook", "Rewritten meanwhile.", "Mira Fenwick");
    board.update(view, |board, cx| board.read_open_document(cx));
    settle(view);
    assert!(shows("document-draft-clash", view));
    assert!(shows("document-comparison-legend", view));
    assert!(
        !shows("document-draft-publish", view),
        "the choice comes first"
    );
    assert!(!shows("document-draft-mode", view), "and the editor waits");
    (board, view)
}

fn base(board: &Board, view: &VisualTestContext) -> u32 {
    editor(board, view).read_with(view, |editor, _| editor.draft.base_revision)
}

fn aside(board: &Board, view: &VisualTestContext) -> Vec<DraftText> {
    editor(board, view).read_with(view, |editor, _| editor.draft.set_aside.clone())
}

#[gpui_kit::test]
fn edits_can_be_kept_over_a_newer_revision(cx: &mut TestAppContext) {
    for kind in SHARED {
        let service = Service::start(kind);
        let (board, view) = overtaken(&service, cx);
        click("document-draft-keep", view);
        assert!(text(&board, view).contains("Rest first. "), "{kind:?}");
        assert_eq!(base(&board, view), 3);
        assert_eq!(service.record().revisions.len(), 3, "not published yet");
        click("document-draft-publish", view);
        assert!(published(&service).contains("Rest first. "));
        assert_eq!(service.record().revisions.len(), 4);
    }
}

#[gpui_kit::test]
fn a_newer_revision_can_be_used_and_the_edits_brought_back(cx: &mut TestAppContext) {
    for kind in SHARED {
        let service = Service::start(kind);
        let (board, view) = overtaken(&service, cx);
        click("document-draft-take", view);
        assert_eq!(text(&board, view), "Rewritten meanwhile.", "{kind:?}");
        assert_eq!(base(&board, view), 3);
        assert!(aside(&board, view)[0].content.contains("Rest first. "));
        click("document-draft-back", view);
        assert!(text(&board, view).contains("Rest first. "));
        assert_eq!(aside(&board, view)[0].content, "Rewritten meanwhile.");
        click("document-draft-publish", view);
        assert!(published(&service).contains("Rest first. "));
    }
}

#[gpui_kit::test]
fn the_status_has_the_time_of_going_back_to_other_text(cx: &mut TestAppContext) {
    let service = Service::start(Kind::Nett);
    let (board, view) = overtaken(&service, cx);
    click("document-draft-take", view);
    board.update(view, |board, cx| board.close_document(DOCUMENT, cx));
    open_served(&board, view);
    click("document-draft-resume", view);
    let kept = "Draft kept on this computer only";
    assert!(status(&board, view).ends_with(kept), "not since it opened");
    click("document-draft-back", view);
    assert!(status(&board, view).contains(&format!("{kept}, ")));
}

#[gpui_kit::test]
fn a_revision_with_the_same_text_leaves_the_draft_and_the_text_set_aside(cx: &mut TestAppContext) {
    for kind in SHARED {
        let service = Service::start(kind);
        let (board, view) = overtaken(&service, cx);
        click("document-draft-take", view);
        write(&board, "Rest first. ", view);
        rest(1, view);
        let (same, own) = (text(&board, view), aside(&board, view));
        let said = toasts(&board, view);
        service.record().publish("Runbook", &same, "Rui Barros");
        board.update(view, |board, cx| board.read_open_document(cx));
        settle(view);
        assert!(shows("document-draft", view), "{kind:?}");
        assert!(!shows("document-draft-clash", view), "nothing to ask");
        assert!(said.borrow().is_empty());
        assert_eq!((base(&board, view), text(&board, view)), (4, same));
        assert!(shows("document-draft-aside", view) && aside(&board, view) == own);
        rest(1, view);
        let stored = elsewhere(&document(&board, view)).draft();
        assert!(stored.base_revision == 4 && stored.set_aside == own);
        click("document-draft-publish", view);
        assert_eq!(service.record().revisions.len(), 4);
        assert!(!shows("document-draft", view), "now they chose to");
    }
}

#[gpui_kit::test]
fn a_revision_with_the_same_text_makes_no_draft_of_text_that_is_none(cx: &mut TestAppContext) {
    for kind in SHARED {
        let service = Service::start(kind);
        let (board, view) = editing(cx);
        let same = text(&board, view);
        for content in ["Rewritten meanwhile.", &same] {
            service.record().publish("Runbook", content, "Mira Fenwick");
        }
        board.update(view, |board, cx| board.read_open_document(cx));
        settle(view);
        assert!(shows("document-draft", view), "{kind:?}");
        assert_eq!(base(&board, view), 4);
        let editor = editor(&board, view);
        assert!(!editor.read_with(view, |editor, _| editor.draft.is_stored()));
    }
}

#[gpui_kit::test]
fn publishing_over_a_revision_nobody_has_seen_asks_too(cx: &mut TestAppContext) {
    for kind in SHARED {
        let service = Service::start(kind);
        let (board, view) = editing(cx);
        write(&board, "Rest first. ", view);
        service
            .record()
            .publish("Runbook", "Rewritten meanwhile.", "Mira Fenwick");
        click("document-draft-publish", view);
        assert!(shows("document-draft-clash", view), "{kind:?}");
        assert_eq!(service.record().revisions.len(), 3);
        board.read_with(view, |board, _| {
            let tab = board.documents.open.active().unwrap();
            assert_eq!(tab.revision(), 3, "the tab knows of it as well");
        });
    }
}

#[gpui_kit::test]
fn two_drafts_of_one_person_ask_and_neither_is_lost(cx: &mut TestAppContext) {
    let choices = [
        ("document-draft-keep", "Rest first.", "From the phone."),
        ("document-draft-take", "From the phone.", "Rest first."),
    ];
    for (choice, goes_on, kept) in choices {
        let service = Service::start(Kind::Subspace);
        let (board, view) = editing(cx);
        write(&board, "Rest first. ", view);
        service.record().draft_elsewhere("From the phone.");
        rest(1, view);
        assert!(shows("document-draft-clash", view));
        click(choice, view);
        assert!(!shows("document-draft-clash", view), "{choice}");
        assert!(text(&board, view).contains(goes_on));
        assert!(aside(&board, view)[0].content.contains(kept));
        let saved = service
            .record()
            .draft
            .as_ref()
            .map(|draft| draft.content.clone());
        assert!(saved.unwrap().contains(goes_on));
    }
}

#[gpui_kit::test]
fn the_other_draft_is_used_as_far_as_the_other_device_has_come(cx: &mut TestAppContext) {
    let service = Service::start(Kind::Subspace);
    let (board, view) = editing(cx);
    write(&board, "Rest first. ", view);
    service.record().draft_elsewhere("From the phone.");
    rest(1, view);
    service.record().draft_elsewhere("From the phone, later.");
    click("document-draft-take", view);
    assert!(!shows("document-draft-clash", view), "the choice is made");
    assert_eq!(text(&board, view), "From the phone, later.");
    let aside = aside(&board, view);
    assert!(aside.len() == 1 && aside[0].content.contains("Rest first. "));
}

#[gpui_kit::test]
fn text_from_another_window_shows_and_the_text_here_is_set_aside(cx: &mut TestAppContext) {
    let _service = Service::start(Kind::Nett);
    let (board, view) = editing(cx);
    write(&board, "First. ", view);
    let window = elsewhere(&document(&board, view));
    let mut other = window.draft().text();
    other.content = "From the other window.".into();
    assert!(window.typed(other));
    window.keep().unwrap();
    write(&board, "Second. ", view);
    assert_eq!(text(&board, view), "From the other window.");
    let own = &aside(&board, view)[0].content;
    assert!(own.contains("First. ") && own.contains("Second. "));
    write(&board, "Third. ", view);
    assert!(text(&board, view).contains("Third. "));
    assert!(text(&board, view).contains("From the other window."));
}

/// Another window of the app publishes or discards the draft, before this one
/// has delivered it.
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

#[gpui_kit::test]
fn an_archived_document_keeps_the_draft_and_offers_no_publishing(cx: &mut TestAppContext) {
    for kind in SHARED {
        let service = Service::start(kind);
        let (board, view) = editing(cx);
        write(&board, "Rest first. ", view);
        service.record().archived = true;
        click("document-draft-publish", view);
        let error = editor(&board, view).read_with(view, |editor, _| editor.error.clone());
        assert!(
            error.unwrap().starts_with("This document is archived."),
            "{kind:?}"
        );
        assert!(text(&board, view).contains("Rest first. "));
        view.update(|window, _| {
            assert!(window.try_find("document-draft-publish").is_none());
            assert!(window.try_find("document-draft-discard").is_some());
        });
    }
}
