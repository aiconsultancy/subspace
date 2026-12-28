//! Archiving and unarchiving the open document.

use gpui_kit::{TestAppContext, test::TestWindowExt as _};
use serde_json::json;
use subspace_framework::dashboard::icon_button::IconButtonSize;

use super::service::{Kind, SHARED, Service};
use super::{click, open_served, shows};
use crate::view::tests::{Page, wide};

#[gpui_kit::test]
fn archiving_asks_first_and_leaves_only_unarchive(cx: &mut TestAppContext) {
    for kind in SHARED {
        let service = Service::start(kind);
        let (board, view) = wide(IconButtonSize::Small, Page::Overview, cx);
        open_served(&board, view);
        click("document-archive", view);
        click("document-cancel", view);
        assert!(!shows("document-dialog", view) && service.writes().is_empty());
        click("document-archive", view);
        click("document-confirm", view);
        assert!(!shows("document-dialog", view));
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
    click("document-confirm", view);
    assert!(shows("document-dialog", view));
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
    click("document-confirm", view);
    click("document-confirm", view);
    assert!(!service.record().archived, "no choice, no archive");
    view.update(|window, cx| window.click(("document-archive-pages", 0usize), cx));
    crate::view::tests::settle(view);
    click("document-confirm", view);
    assert!(service.record().archived);
}
