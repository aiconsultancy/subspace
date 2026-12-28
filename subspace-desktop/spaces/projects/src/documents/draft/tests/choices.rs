//! A draft that meets other text asks which to go on with, and loses neither.

use gpui_kit::{TestAppContext, test::TestWindowExt as _};
use subspace_api_client::documents::DraftText;

use super::{
    Board, Kind, SHARED, Service, VisualTestContext, click, document, editing, editor, elsewhere,
    published, rest, settle, shows, text, write,
};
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
