//! Archiving and unarchiving the open document.

use std::{cell::RefCell, rc::Rc};

use gpui_kit::{TestAppContext, test::TestWindowExt as _};
use serde_json::json;
use subspace_framework::dashboard::{DashboardEvent, icon_button::IconButtonSize};

use super::service::{Kind, SHARED, Service};
use super::{click, open_served, shows};
use crate::view::tests::{Page, settle, wide};

#[gpui_kit::test]
fn archiving_asks_first_and_leaves_only_unarchive(cx: &mut TestAppContext) {
    for kind in SHARED {
        let service = Service::start(kind);
        let (board, view) = wide(IconButtonSize::Small, Page::Overview, cx);
        open_served(&board, view);
        click("document-archive", view);
        click("confirm-cancel", view);
        assert!(!shows("confirm-dialog", view) && service.writes().is_empty());
        click("document-archive", view);
        click("confirm-action", view);
        assert!(!shows("confirm-dialog", view));
        assert!(service.record().archived, "{kind:?}");
        assert!(shows("inspector-fact:Archived", view) && !shows("document-archive", view));
        click("document-revision:1", view);
        assert!(
            !shows("document-restore", view),
            "an archived one keeps its text"
        );
        click("document-unarchive", view);
        assert!(!service.record().archived);
        assert!(shows("document-archive", view), "{kind:?}");
    }
}

#[gpui_kit::test]
fn a_refused_archive_says_why_in_the_dialog(cx: &mut TestAppContext) {
    let service = Service::start(Kind::Subspace);
    let words = "Unarchive the project before changing documents.";
    service.record().refusal = Some((409, json!({"detail": words})));
    let (board, view) = wide(IconButtonSize::Small, Page::Overview, cx);
    open_served(&board, view);
    click("document-archive", view);
    click("confirm-action", view);
    assert!(shows("confirm-dialog", view));
    board.read_with(view, |board, _| {
        assert_eq!(board.error.as_deref(), Some(words));
    });
}

#[gpui_kit::test]
fn a_document_with_pages_below_it_asks_what_happens_to_them(cx: &mut TestAppContext) {
    let service = Service::start(Kind::Subspace);
    service.record().refusal = Some((
        409,
        json!({"detail": "Choose what happens to the pages below.", "errors": {"children": []}}),
    ));
    let (board, view) = wide(IconButtonSize::Small, Page::Overview, cx);
    open_served(&board, view);
    click("document-archive", view);
    assert!(!shows("document-archive-pages", view));
    click("confirm-action", view);
    click("confirm-action", view);
    assert!(!service.record().archived, "no choice, no archive");
    view.update(|window, cx| window.click(("document-archive-pages", 0usize), cx));
    settle(view);
    click("confirm-action", view);
    assert!(service.record().archived);
}

#[gpui_kit::test]
fn the_dialog_archives_only_the_version_it_asked_about(cx: &mut TestAppContext) {
    let service = Service::start(Kind::Subspace);
    let (board, view) = wide(IconButtonSize::Small, Page::Overview, cx);
    open_served(&board, view);
    click("document-archive", view);
    service
        .record()
        .publish("Launch runbook", "Rewritten meanwhile.", "Mira Fenwick");
    board.update(view, |board, cx| board.read_open_document(cx));
    settle(view);
    click("confirm-action", view);
    assert!(!service.record().archived);
    board.read_with(view, |board, _| {
        let error = board.error.as_deref().unwrap();
        assert!(
            error.starts_with("The document changed meanwhile."),
            "{error}"
        );
    });
    view.update(|window, _| {
        let dialog = window.find("confirm-dialog");
        assert_eq!(dialog.label(), Some("Archive “Launch runbook”?"));
    });
    click("confirm-action", view);
    assert!(service.record().archived, "now that the person has read it");
}

#[gpui_kit::test]
fn a_finished_archive_leaves_the_focus_in_another_space(cx: &mut TestAppContext) {
    let service = Service::start(Kind::Subspace);
    let (board, view) = wide(IconButtonSize::Small, Page::Overview, cx);
    open_served(&board, view);
    click("document-archive", view);
    let elsewhere = view.update(|window, cx| {
        window.click("confirm-action", cx);
        let elsewhere = cx.focus_handle();
        elsewhere.focus(window, cx);
        elsewhere
    });
    board.update(view, |board, _| {
        assert!(board.write_task.is_some(), "it is still running");
        board.active = false;
    });
    settle(view);
    assert!(service.record().archived && !shows("confirm-dialog", view));
    view.update(|window, _| assert!(elsewhere.is_focused(window)));
}

#[gpui_kit::test]
fn a_write_the_service_does_not_allow_reads_the_document_again(cx: &mut TestAppContext) {
    let service = Service::start(Kind::Subspace);
    let (board, view) = wide(IconButtonSize::Small, Page::Overview, cx);
    open_served(&board, view);
    click("document-revision:1", view);
    let words = "Only its editors may change this document.";
    service.record().refusal = Some((403, json!({"detail": words})));
    service
        .record()
        .publish("Runbook", "Rewritten meanwhile.", "Mira Fenwick");
    click("document-restore", view);
    board.read_with(view, |board, _| {
        let tab = board.documents.open.active().unwrap();
        assert_eq!(tab.revision(), 3, "it can still be read");
        assert_eq!(tab.error.as_deref(), Some(words));
    });
    service.record().gone = true;
    click("document-restore", view);
    board.read_with(view, |board, _| {
        let tab = board.documents.open.active().unwrap();
        assert!(tab.content.is_none() && tab.older.is_none() && tab.error.is_some());
    });
    assert!(!shows("document-archive", view));
}

#[gpui_kit::test]
fn a_refusal_after_back_is_said_and_reads_its_document_again(cx: &mut TestAppContext) {
    let service = Service::start(Kind::Subspace);
    let (board, view) = wide(IconButtonSize::Small, Page::Overview, cx);
    let said = Rc::new(RefCell::new(Vec::new()));
    let heard = said.clone();
    let _toasts = view.update(|_, cx| {
        cx.subscribe(&board, move |_, event, _| {
            if let DashboardEvent::Toast(toast) = event {
                heard.borrow_mut().push(toast.text.to_string());
            }
        })
    });
    open_served(&board, view);
    click("document-revision:1", view);
    let words = "Only its editors may change this document.";
    service.record().refusal = Some((403, json!({"detail": words})));
    service
        .record()
        .publish("Runbook", "Rewritten meanwhile.", "Mira Fenwick");
    view.update(|window, cx| {
        window.click("document-restore", cx);
        window.click("project-document-back", cx);
    });
    settle(view);
    board.read_with(view, |board, _| {
        assert!(board.documents.open.active().is_none());
        let tab = board.documents.open.iter().next().unwrap();
        assert_eq!(tab.revision(), 3);
    });
    assert_eq!(*said.borrow(), [words]);
}
