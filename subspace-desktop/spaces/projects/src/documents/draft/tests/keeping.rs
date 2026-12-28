//! What a person typed survives whatever happens to its editor.

use std::{
    path::PathBuf,
    sync::mpsc,
    time::{Duration, Instant},
};

use gpui_kit::TestAppContext;
use serde_json::json;
use subspace_api_client::documents::CoreDocument;
use subspace_framework::dashboard::Dashboard as _;

use super::{
    Board, Kind, SHARED, Service, VisualTestContext, click, document, editing, editor, elsewhere,
    open_served, opened, published, rest, settle, shows, status, text, write,
};
use crate::documents::{draft::DIRECTORY, tests::service::DOCUMENT};

/// Opens the document again, and goes on with the draft it offers.
fn resume(board: &Board, view: &mut VisualTestContext) -> String {
    open_served(board, view);
    assert!(shows("document-draft-offer", view), "the draft is offered");
    assert!(!shows("document-edit", view), "in one place");
    click("document-draft-resume", view);
    text(board, view)
}

fn close(board: &Board, view: &mut VisualTestContext) {
    board.update(view, |board, cx| board.close_document(DOCUMENT, cx));
}

/// Types without the time to have it written in the background.
fn type_a_title(board: &Board, view: &VisualTestContext) {
    editor(board, view).read_with(view, |editor, _| {
        let mut last = editor.draft.text();
        last.title = "Runbook for a release".into();
        assert!(editor.keeper.typed(last));
    });
}

#[gpui_kit::test]
fn a_closed_tab_keeps_the_last_word_typed(cx: &mut TestAppContext) {
    for kind in SHARED {
        let _service = Service::start(kind);
        let (board, view) = editing(cx);
        write(&board, "Rest first. ", view);
        type_a_title(&board, view);
        close(&board, view);
        assert!(resume(&board, view).contains("Rest first. "), "{kind:?}");
        let title = editor(&board, view)
            .read_with(view, |editor, cx| editor.title.read(cx).value().to_string());
        assert_eq!(title, "Runbook for a release");
    }
}

/// Types up to the last moment, and says for which document.
fn type_until_the_end(cx: &mut TestAppContext) -> CoreDocument {
    let (board, view) = editing(cx);
    write(&board, "Rest first. ", view);
    type_a_title(&board, view);
    document(&board, view)
}

fn assert_kept(document: &CoreDocument) {
    let kept = elsewhere(document).draft();
    assert_eq!(kept.title, "Runbook for a release");
    assert!(kept.content.contains("Rest first. "));
}

#[gpui_kit::test]
fn quitting_keeps_the_last_word_typed(cx: &mut TestAppContext) {
    let _service = Service::start(Kind::Nett);
    let document = type_until_the_end(cx);
    cx.quit();
    assert_kept(&document);
}

#[gpui_kit::test]
fn a_closed_window_keeps_the_last_word_typed(cx: &mut TestAppContext) {
    let _service = Service::start(Kind::Nett);
    let document = type_until_the_end(cx);
    for window in cx.windows() {
        window
            .update(cx, |_, window, _| window.remove_window())
            .unwrap();
    }
    cx.run_until_parked();
    assert_kept(&document);
}

#[gpui_kit::test]
fn a_change_of_access_closes_the_tab_and_offers_the_draft_again(cx: &mut TestAppContext) {
    let _service = Service::start(Kind::Subspace);
    let (board, view) = editing(cx);
    write(&board, "Rest first. ", view);
    board.update(view, |board, cx| {
        board.access_revision = board.access_revision.wrapping_add(1);
        board.follow_account(cx);
        assert_eq!(board.documents.open.iter().count(), 0);
        assert!(board.unkept_drafts.0.is_empty(), "all of it is on disk");
    });
    assert!(resume(&board, view).contains("Rest first. "));
}

/// The document with text that did not get to the disk, as something is where
/// the folder of drafts was.
fn unkept(cx: &mut TestAppContext) -> (Board, &mut VisualTestContext, PathBuf) {
    let (board, view) = editing(cx);
    let blocker = DIRECTORY.with_borrow(Clone::clone).unwrap();
    std::fs::remove_dir_all(&blocker).unwrap();
    std::fs::write(&blocker, "").unwrap();
    write(&board, "Rest first. ", view);
    (board, view, blocker)
}

fn warns(board: &Board, view: &VisualTestContext) -> bool {
    board.read_with(view, |board, cx| !board.quit_warnings(cx).is_empty())
}

#[gpui_kit::test]
fn quitting_warns_of_text_that_is_not_on_disk(cx: &mut TestAppContext) {
    let _service = Service::start(Kind::Subspace);
    let (board, view, blocker) = unkept(cx);
    assert!(warns(&board, view));
    board.update(view, |board, cx| {
        board.select("another-project", cx);
        assert_eq!(
            (board.documents.open.iter().count(), board.resumes.len()),
            (0, 1)
        );
        assert!(!board.quit_warnings(cx).is_empty(), "in the project before");
        board.access_revision = board.access_revision.wrapping_add(1);
        board.follow_account(cx);
        assert_eq!(board.resumes.len(), 0);
        assert!(!board.quit_warnings(cx).is_empty(), "after the sign-in");
    });
    std::fs::remove_file(&blocker).unwrap();
    assert!(!warns(&board, view), "it is on disk now");
}

#[gpui_kit::test]
fn text_stays_when_its_project_goes(cx: &mut TestAppContext) {
    let _service = Service::start(Kind::Subspace);
    let (board, view, _) = unkept(cx);
    board.update(view, |board, cx| {
        board.projects = Some(Ok(Vec::new()));
        board.reconcile_selection(cx);
        assert_eq!(board.selected, None);
        assert_eq!(board.documents.open.iter().count(), 0);
        assert!(!board.unkept_drafts.0.is_empty());
    });
    assert!(warns(&board, view));
}

#[gpui_kit::test]
fn text_that_cannot_be_stored_holds_its_tab_and_waits_for_the_account(cx: &mut TestAppContext) {
    let _service = Service::start(Kind::Subspace);
    let (board, view, blocker) = unkept(cx);
    let error = editor(&board, view).read_with(view, |editor, _| editor.error.clone());
    assert!(error.is_some());
    close(&board, view);
    settle(view);
    assert!(
        text(&board, view).contains("Rest first. "),
        "it is still open"
    );

    board.update(view, |board, cx| {
        board.access_revision = board.access_revision.wrapping_add(1);
        board.follow_account(cx);
        assert!(!board.unkept_drafts.0.is_empty());
    });
    std::fs::remove_file(&blocker).unwrap();
    assert!(resume(&board, view).contains("Rest first. "));
    board.read_with(view, |board, _| assert!(board.unkept_drafts.0.is_empty()));
}

#[gpui_kit::test]
fn a_lost_connection_keeps_the_draft_here_until_it_is_back(cx: &mut TestAppContext) {
    let service = Service::start(Kind::Subspace);
    let (board, view) = editing(cx);
    service.record().offline = true;
    write(&board, "Rest first. ", view);
    assert!(status(&board, view).ends_with("Saving draft…"));
    rest(1, view);
    assert!(status(&board, view).contains("Draft kept on this computer only, "));
    service.record().offline = false;
    rest(10, view);
    assert!(status(&board, view).contains("Draft saved privately, "));
    let draft = service
        .record()
        .draft
        .as_ref()
        .map(|draft| draft.content.clone());
    assert!(draft.unwrap().contains("Rest first. "));
}

#[gpui_kit::test]
fn typing_without_a_pause_sends_nothing(cx: &mut TestAppContext) {
    let service = Service::start(Kind::Subspace);
    let (board, view) = editing(cx);
    let before = service.requests();
    for word in ["Rest ", "first, ", "then ", "go ", "on. "] {
        write(&board, word, view);
        view.executor().advance_clock(Duration::from_millis(900));
        settle(view);
    }
    assert_eq!(service.requests(), before);
    rest(1, view);
    assert!(status(&board, view).contains("Draft saved privately, "));
}

#[gpui_kit::test]
fn a_closed_tab_leaves_its_draft_to_the_background(cx: &mut TestAppContext) {
    let service = Service::start(Kind::Subspace);
    let (board, view) = editing(cx);
    write(&board, "Rest first. ", view);
    assert!(service.record().draft.is_none(), "it is yet to be sent");
    close(&board, view);
    settle(view);
    let sent = || service.record().draft.is_some();
    for _ in 0..500 {
        if sent() {
            break;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(sent());
}

#[gpui_kit::test]
fn a_key_never_waits_for_a_write_that_is_running(cx: &mut TestAppContext) {
    let _service = Service::start(Kind::Subspace);
    let (board, view) = editing(cx);
    write(&board, "Rest first. ", view);
    let editor = editor(&board, view);
    let keeper = editor.read_with(view, |editor, _| editor.keeper.clone());
    let (writing, held) = mpsc::channel();
    let (answered, answers) = mpsc::channel();
    let write = std::thread::spawn(move || {
        let draft = keeper.hold();
        writing.send(draft.clone()).unwrap();
        // A write this slow, unless both answers come first.
        _ = answers.recv_timeout(Duration::from_secs(2));
    });
    let draft = held.recv().unwrap();
    let began = Instant::now();
    view.update(|window, cx| {
        editor.update(cx, |editor, cx| {
            editor.kept(Ok(draft), window, cx);
            assert!(!editor.delivered(Ok(()), window, cx));
        });
    });
    assert!(began.elapsed() < Duration::from_secs(1));
    answered.send(()).unwrap();
    write.join().unwrap();
    rest(1, view);
    assert!(status(&board, view).contains("Draft saved privately, "));
}

#[gpui_kit::test]
fn a_refused_save_shows_why_and_keeps_the_text(cx: &mut TestAppContext) {
    for kind in SHARED {
        let service = Service::start(kind);
        let (board, view) = editing(cx);
        write(&board, "Rest first. ", view);
        rest(1, view);
        let words = "The title is already in use.";
        service.record().refusal = Some((422, json!({"detail": words})));
        click("document-draft-publish", view);
        let error = editor(&board, view).read_with(view, |editor, _| editor.error.clone());
        assert_eq!(error.as_deref(), Some(words), "{kind:?}");
        assert!(text(&board, view).contains("Rest first. "));
        click("document-draft-publish", view);
        assert!(published(&service).contains("Rest first. "));
    }
}

#[gpui_kit::test]
fn a_document_the_service_refuses_to_show_leaves_its_draft_open(cx: &mut TestAppContext) {
    let service = Service::start(Kind::Subspace);
    let (board, view) = editing(cx);
    write(&board, "Rest first. ", view);
    service.record().gone = true;
    board.update(view, |board, cx| board.read_open_document(cx));
    settle(view);
    board.read_with(view, |board, _| {
        let tab = board.documents.open.active().unwrap();
        assert!(tab.content.is_none() && tab.error.is_some());
    });
    assert!(shows("document-draft", view));
    assert!(text(&board, view).contains("Rest first. "));
}

#[gpui_kit::test]
fn a_draft_from_another_device_is_offered(cx: &mut TestAppContext) {
    let service = Service::start(Kind::Subspace);
    service.record().draft_elsewhere("Begun on the train.");
    let (board, view) = opened(cx);
    assert!(shows("document-draft-offer", view));
    click("document-draft-resume", view);
    assert_eq!(text(&board, view), "Begun on the train.");
}
