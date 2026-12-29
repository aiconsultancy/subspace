//! The person's favourites, with their changes on the way.

use gpui_kit::{TestAppContext, VisualTestContext, test::TestWindowExt as _};
use serde_json::json;

use crate::documents::pages::tests::{Board, choose, click, handbook, list, menu_of, shows};
use crate::documents::tests::service::{Kind, SHARED, Service, ServicePage};
use crate::documents::tests::{row, toasts};
use crate::view::tests::settle;
use crate::{PAGES_WATCH, ProjectSection};

fn favourites(kind: Kind) -> Service {
    let service = handbook(kind);
    {
        let mut record = service.record();
        record.features = vec!["documentNesting", "documentFavourites"];
        record.favourites = vec!["checklist".into(), "signing".into(), "handbook".into()];
    }
    service
}

/// The Documents list, once the favourites are read.
fn opened(cx: &mut TestAppContext) -> (Board, &mut VisualTestContext) {
    let (board, view) = list(cx);
    board.update(view, |board, cx| board.read_favourites(cx));
    settle(view);
    (board, view)
}

fn titles(board: &Board, view: &VisualTestContext) -> Vec<String> {
    board.read_with(view, |board, _| {
        let shown = board.favourites.shown().unwrap_or_default();
        shown.into_iter().map(|row| row.title).collect()
    })
}

#[gpui_kit::test]
fn favourites_lead_the_navigator_in_every_project(cx: &mut TestAppContext) {
    for kind in SHARED {
        let _service = favourites(kind);
        let (board, view) = opened(cx);
        let all = ["Checklist", "Signing", "Handbook"];
        assert_eq!(titles(&board, view), all, "{kind:?}");
        view.update(|window, _| {
            let top = |id: &'static str| window.find(id).bounds().top();
            assert!(top("nav-section:Favourites") < top("favourite:checklist"));
            assert!(top("favourite:handbook") < top("nav-section:Projects"));
        });
        board.update(view, |board, cx| board.select("project-nav", cx));
        settle(view);
        click("favourite:signing", view);
        board.read_with(view, |board, _| {
            assert_eq!(board.selected.as_deref(), Some("project-sub"));
            assert_eq!(board.documents.open.active().unwrap().row.id, "signing");
        });
        view.update(|window, _| {
            assert_eq!(window.find("favourite:signing").selected(), Some(true));
            let section = format!("project-section:{}", ProjectSection::Documents.key());
            assert_eq!(window.find(section).selected(), Some(false));
        });
    }
}

#[gpui_kit::test]
fn a_service_without_favourites_shows_no_trace_of_them(cx: &mut TestAppContext) {
    for kind in SHARED {
        let service = favourites(kind);
        service.record().features = vec!["documentNesting"];
        let (_board, view) = opened(cx);
        assert!(!shows("nav-section:Favourites", view), "{kind:?}");
        assert!(!shows("favourite-star:handbook", view));
        click("project-document:handbook", view);
        assert!(!shows("document-favourite", view));
    }
}

#[gpui_kit::test]
fn the_star_adds_a_document_and_takes_it_out_again(cx: &mut TestAppContext) {
    for kind in SHARED {
        let service = favourites(kind);
        service.record().favourites.clear();
        let (board, view) = opened(cx);
        assert!(!shows("nav-section:Favourites", view), "there are none yet");
        view.update(|window, cx| window.click("favourite-star:handbook", cx));
        assert_eq!(titles(&board, view), ["Handbook"], "it shows at once");
        settle(view);
        assert_eq!(service.record().favourites, ["handbook"], "{kind:?}");
        assert!(shows("favourite:handbook", view));
        click("project-document:handbook", view);
        click("document-favourite", view);
        assert!(service.record().favourites.is_empty());
        assert!(!shows("nav-section:Favourites", view));
    }
}

#[gpui_kit::test]
fn a_refused_change_goes_back_and_says_why(cx: &mut TestAppContext) {
    for (status, detail) in [
        (403, "You may not read this document."),
        (404, "The document was not found."),
        (409, "Choose another document in your favourites."),
    ] {
        let service = favourites(Kind::Subspace);
        let (board, view) = opened(cx);
        let said = toasts(&board, view);
        service.record().refusal = Some((status, json!({"detail": detail})));
        view.update(|window, cx| window.click("favourite-star:checklist", cx));
        assert_eq!(titles(&board, view), ["Signing", "Handbook"]);
        settle(view);
        assert_eq!(titles(&board, view), ["Checklist", "Signing", "Handbook"]);
        let words = format!("“Checklist” was not removed from your favourites. {detail}");
        assert_eq!(said.take(), [words]);
    }
}

#[gpui_kit::test]
fn a_lost_reply_does_not_say_that_nothing_happened(cx: &mut TestAppContext) {
    let service = favourites(Kind::Subspace);
    let (board, view) = opened(cx);
    let said = toasts(&board, view);
    service.record().loses_reply = true;
    click("favourite-star:checklist", view);
    let said = said.take();
    assert!(said[0].contains("could not be confirmed"), "{said:?}");
    assert_eq!(titles(&board, view), ["Signing", "Handbook"]);
}

#[gpui_kit::test]
fn changes_go_one_after_another_and_a_late_read_does_not_undo_them(cx: &mut TestAppContext) {
    let service = favourites(Kind::Subspace);
    let (board, view) = opened(cx);
    board.update(view, |board, cx| {
        board.read_favourites(cx);
        board.switch_favourite(row("checklist", "Checklist"), cx);
        board.switch_favourite(row("rollback", "Rollback"), cx);
        board.switch_favourite(row("checklist", "Checklist"), cx);
        board.read_favourites(cx);
    });
    let last = ["Signing", "Handbook", "Rollback", "Checklist"];
    assert_eq!(titles(&board, view), last);
    settle(view);
    assert_eq!(titles(&board, view), last);
    let kept = ["signing", "handbook", "rollback", "checklist"];
    assert_eq!(service.record().favourites, kept);
}

#[gpui_kit::test]
fn the_menu_and_dragging_change_the_order(cx: &mut TestAppContext) {
    for kind in SHARED {
        let service = favourites(kind);
        let (board, view) = opened(cx);
        view.update(|window, cx| window.right_click("favourite:signing", cx));
        settle(view);
        let all = ["Move up", "Move down", "Remove from favourites"];
        assert_eq!(menu_of(view), all);
        choose("Move up", view);
        assert_eq!(titles(&board, view), ["Signing", "Checklist", "Handbook"]);
        view.update(|window, cx| window.drag_to("favourite:signing", "favourite:handbook", cx));
        settle(view);
        assert_eq!(titles(&board, view), ["Checklist", "Handbook", "Signing"]);
        view.update(|window, cx| window.drag_to("favourite:signing", "favourite:checklist", cx));
        settle(view);
        let kept = ["signing", "checklist", "handbook"];
        assert_eq!(service.record().favourites, kept, "{kind:?}");
    }
}

#[gpui_kit::test]
fn the_only_favourite_has_no_place_to_move_to(cx: &mut TestAppContext) {
    let service = favourites(Kind::Subspace);
    service.record().favourites.truncate(1);
    let (_board, view) = opened(cx);
    view.update(|window, cx| window.right_click("favourite:checklist", cx));
    settle(view);
    assert_eq!(menu_of(view), ["Remove from favourites"]);
}

#[gpui_kit::test]
fn an_archived_favourite_stays_and_one_out_of_reach_is_gone(cx: &mut TestAppContext) {
    let service = favourites(Kind::Subspace);
    let (board, view) = opened(cx);
    view.update(|window, _| window.activate_window());
    {
        let mut record = service.record();
        record.pages[4].archived = true;
        record.pages.retain(|page| page.id != "signing");
        record.pages.push(ServicePage::new("notes", "Notes", None));
    }
    view.executor().advance_clock(PAGES_WATCH);
    settle(view);
    assert_eq!(titles(&board, view), ["Checklist", "Handbook"]);
    board.read_with(view, |board, _| {
        assert!(board.favourites.shown().unwrap()[0].archived_at.is_some());
    });
    service.record().offline = true;
    view.executor().advance_clock(PAGES_WATCH);
    settle(view);
    assert_eq!(titles(&board, view), ["Checklist", "Handbook"]);
}

#[gpui_kit::test]
fn another_account_starts_without_them(cx: &mut TestAppContext) {
    let _service = favourites(Kind::Subspace);
    let (board, view) = opened(cx);
    board.update(view, |board, cx| {
        board.switch_favourite(row("rollback", "Rollback"), cx);
        board.access_revision = board.access_revision.wrapping_add(1);
        board.follow_account(cx);
    });
    let account = board.read_with(view, |board, _| board.favourites.pending.len());
    assert_eq!(account, 0);
}
