//! Reading a document beside what the service keeps of it: its uses, its
//! revisions, and an older one with what has changed since.

use gpui_kit::{Entity, TestAppContext, VisualTestContext, test::TestWindowExt as _};
use subspace_framework::dashboard::icon_button::IconButtonSize;

use super::service::{DOCUMENT, Kind, SHARED, Service, used_by_issue, used_by_project};
use super::{click, open_served, shows};
use crate::view::tests::click_and_draw;
use crate::view::tests::narrow_no_frame;
use crate::view::tests::wide_no_frame;
use crate::{
    Projects,
    view::tests::{Page, settle},
};

/// The text on show, whichever version that is.
fn shown_text(board: &Entity<Projects>, view: &mut VisualTestContext) -> String {
    board.read_with(view, |board, _| {
        let tab = board.documents.open.active().unwrap();
        tab.content.as_ref().unwrap().content().to_owned()
    })
}

#[gpui_kit::test]
fn opening_a_document_asks_once_for_the_servers_features(cx: &mut TestAppContext) {
    let service = Service::start(Kind::Subspace);
    service.record().comments = Some(Default::default());
    service.record().features = vec!["documentNesting", "documentReviews", "documentFavourites"];
    let _stream = service.follow_updates();
    let (board, view) = wide_no_frame(IconButtonSize::Small, Page::Overview, cx);
    open_served(&board, view);
    assert!(shown_text(&board, view).starts_with("Check the build twice."));
    // The other two find out whose draft and whose comments these are.
    assert_eq!(service.asked_who(), 1 + 2);
    // The comments are still there, and the draft is checked each time.
    open_served(&board, view);
    assert_eq!(service.asked_who(), 1 + 2 + 1);
}

#[gpui_kit::test]
fn the_inspector_lists_uses_and_revisions_on_both_services(cx: &mut TestAppContext) {
    for kind in SHARED {
        let service = Service::start(kind);
        service.record().uses = vec![
            used_by_issue("SUB-1", "Check the release"),
            used_by_issue("SUB-2", "Write the runbook"),
            used_by_project("project-sub", "Subspace fixture"),
            used_by_project("project-other", "Other fixture"),
        ];
        let (board, view) = wide_no_frame(IconButtonSize::Small, Page::Overview, cx);
        open_served(&board, view);
        view.update(|window, _| {
            let top = |id: &str| window.find(id.to_owned()).bounds().top();
            let rows = [
                "document-use:project-sub",
                "document-use:project-other",
                "document-use:SUB-1",
                "document-use:SUB-2",
                "document-revision:2",
                "document-revision:1",
            ]
            .map(top);
            assert!(rows.is_sorted(), "{kind:?}: {rows:?}");
            for (id, label) in [
                ("project-sub", "Open project SUB · Subspace fixture"),
                ("project-other", "Open project Other fixture"),
                ("SUB-1", "Open issue SUB-1: Check the release, In progress"),
            ] {
                let row = window.find(format!("document-use:{id}"));
                assert_eq!(row.label(), Some(label), "{kind:?}");
            }
            assert!(window.try_find("document-uses-more").is_none());
            assert!(window.try_find("document-archive").is_some());
        });
    }
}

#[gpui_kit::test]
fn an_older_service_shows_the_text_and_no_trace_of_the_rest(cx: &mut TestAppContext) {
    let _service = Service::start(Kind::Older);
    let (board, view) = wide_no_frame(IconButtonSize::Small, Page::Overview, cx);
    open_served(&board, view);
    assert!(shown_text(&board, view).starts_with("Check the build twice."));
    for id in [
        "inspector-section:Used in",
        "inspector-section:Revisions",
        "document-archive",
        "document-edit",
    ] {
        assert!(!shows(id, view), "{id}");
    }
    assert!(shows("inspector-fact:Revision", view));
}

#[gpui_kit::test]
fn a_narrow_page_has_the_inspectors_sections_under_the_text(cx: &mut TestAppContext) {
    let service = Service::start(Kind::Subspace);
    service.record().uses = vec![used_by_issue("SUB-1", "Check the release")];
    let (board, view) = narrow_no_frame(IconButtonSize::Small, Page::Overview, cx);
    open_served(&board, view);
    view.update(|window, _| {
        let page = window.find("project-document").bounds();
        let uses = window.find("inspector-section:Used in").bounds();
        let revisions = window.find("inspector-section:Revisions").bounds();
        let archive = window.find("document-archive").bounds();
        assert!(uses.bottom() <= revisions.top() && revisions.bottom() <= archive.top());
        for part in [uses, revisions, archive] {
            assert!(part.left() >= page.left() && part.right() <= page.right());
        }
    });
}

#[gpui_kit::test]
fn an_older_revision_has_the_properties_above_it_without_the_inspector(cx: &mut TestAppContext) {
    let _service = Service::start(Kind::Subspace);
    let (board, view) = narrow_no_frame(IconButtonSize::Small, Page::Overview, cx);
    open_served(&board, view);
    click("document-revision:1", view);
    view.update(|window, _| {
        let facts = window.find("page-facts").bounds();
        let text = window.find("document-comparison-page").bounds();
        assert!(facts.bottom() <= text.top());
    });
}

#[gpui_kit::test]
fn an_older_revision_shows_what_changed_and_can_be_restored(cx: &mut TestAppContext) {
    for kind in SHARED {
        let service = Service::start(kind);
        let (board, view) = wide_no_frame(IconButtonSize::Small, Page::Overview, cx);
        open_served(&board, view);
        click("document-revision:1", view);
        view.update(|window, _| {
            let notice = window.find("document-revision").bounds();
            let text = window.find("document-comparison-page").bounds();
            assert!(notice.bottom() <= text.top());
            assert!(window.try_find("document-comparison-legend").is_some());
        });
        click("document-latest", view);
        assert!(!shows("document-revision", view));
        click("document-revision:1", view);
        click("document-restore", view);
        assert!(!shows("document-revision", view), "{kind:?}");
        assert!(shown_text(&board, view).starts_with("Check the build.\n"));
        assert!(
            shows("document-revision:3", view),
            "the list has the new one"
        );
        assert_eq!(service.record().revisions.len(), 3);
    }
}

#[gpui_kit::test]
fn a_restore_that_comes_too_late_shows_what_is_new(cx: &mut TestAppContext) {
    let service = Service::start(Kind::Subspace);
    let (board, view) = wide_no_frame(IconButtonSize::Small, Page::Overview, cx);
    open_served(&board, view);
    click("document-revision:1", view);
    service
        .record()
        .publish("Runbook", "Rewritten meanwhile.", "Mira Fenwick");
    click("document-restore", view);
    assert_eq!(service.record().revisions.len(), 3, "nothing was restored");
    board.read_with(view, |board, _| {
        let tab = board.documents.open.active().unwrap();
        assert_eq!(tab.revision(), 3);
        assert!(tab.older.is_some(), "the revision stays on show");
        let error = tab.error.as_ref().unwrap();
        assert!(
            error.starts_with("The document changed meanwhile."),
            "{error}"
        );
    });
    click("document-restore", view);
    assert_eq!(service.record().revisions.len(), 4);
}

#[gpui_kit::test]
fn a_longer_list_of_uses_shows_the_rest_when_asked(cx: &mut TestAppContext) {
    let service = Service::start(Kind::Subspace);
    service.record().uses = (1..=12)
        .map(|number| used_by_issue(&format!("SUB-{number}"), "Fixture issue"))
        .collect();
    let (board, view) = wide_no_frame(IconButtonSize::Small, Page::Overview, cx);
    open_served(&board, view);
    assert!(shows("document-use:SUB-10", view) && !shows("document-use:SUB-11", view));
    click("document-uses-more", view);
    assert!(shows("document-use:SUB-12", view) && !shows("document-uses-more", view));
}

#[gpui_kit::test]
fn a_longer_history_reads_the_next_page_when_asked(cx: &mut TestAppContext) {
    let service = Service::start(Kind::Subspace);
    for _ in 0..3 {
        service.record().publish("Runbook", "Again.", "Ada Kim");
    }
    let (board, view) = wide_no_frame(IconButtonSize::Small, Page::Overview, cx);
    open_served(&board, view);
    assert!(shows("document-revision:3", view) && !shows("document-revision:2", view));
    click("document-revisions-more", view);
    assert!(shows("document-revision:1", view) && !shows("document-revisions-more", view));
}

/// The numbers of the revisions listed.
fn listed(board: &Entity<Projects>, view: &mut VisualTestContext) -> Vec<u32> {
    board.read_with(view, |board, _| {
        let tab = board.documents.open.active().unwrap();
        tab.details.revision_numbers()
    })
}

#[gpui_kit::test]
fn a_document_read_again_keeps_the_revisions_that_show_more_brought(cx: &mut TestAppContext) {
    let service = Service::start(Kind::Subspace);
    let publish = |times| {
        for _ in 0..times {
            service.record().publish("Runbook", "Again.", "Ada Kim");
        }
    };
    publish(3);
    let (board, view) = wide_no_frame(IconButtonSize::Small, Page::Overview, cx);
    open_served(&board, view);
    click("document-revisions-more", view);
    let read_again = |view: &mut VisualTestContext| {
        board.update(view, |board, cx| board.read_open_document(cx));
        settle(view);
    };
    publish(1);
    read_again(view);
    assert_eq!(listed(&board, view), [6, 5, 4, 3, 2, 1]);
    assert!(
        !shows("document-revisions-more", view),
        "there are no others"
    );
    publish(4);
    read_again(view);
    assert_eq!(listed(&board, view), [10, 9, 8], "7 would be missing");
    assert!(shows("document-revisions-more", view));
}

#[gpui_kit::test]
fn a_new_revision_is_listed_while_show_more_still_reads(cx: &mut TestAppContext) {
    let service = Service::start(Kind::Subspace);
    for _ in 0..3 {
        service.record().publish("Runbook", "Again.", "Ada Kim");
    }
    let (board, view) = wide_no_frame(IconButtonSize::Small, Page::Overview, cx);
    open_served(&board, view);
    view.update(|window, cx| click_and_draw(window, "document-revisions-more", cx));
    service.record().publish("Runbook", "Newest.", "Ada Kim");
    board.update(view, |board, cx| {
        let tab = board.documents.open.active().unwrap();
        assert!(tab.details.reading(), "Show more is still running");
        board.read_details(DOCUMENT, cx);
    });
    settle(view);
    assert_eq!(listed(&board, view), [6, 5, 4, 3]);
}

#[gpui_kit::test]
fn a_revision_newer_than_the_text_on_show_opens_as_the_latest(cx: &mut TestAppContext) {
    let service = Service::start(Kind::Subspace);
    let (board, view) = wide_no_frame(IconButtonSize::Small, Page::Overview, cx);
    open_served(&board, view);
    service
        .record()
        .publish("Runbook", "Rewritten meanwhile.", "Mira Fenwick");
    board.update(view, |board, cx| board.read_details(DOCUMENT, cx));
    settle(view);
    assert!(shown_text(&board, view).starts_with("Check the build twice."));
    click("document-revision:3", view);
    assert_eq!(shown_text(&board, view), "Rewritten meanwhile.");
    assert!(!shows("document-revision", view) && !shows("document-restore", view));
}

#[gpui_kit::test]
fn a_reader_gets_no_way_to_change_the_document(cx: &mut TestAppContext) {
    let _service = Service::start(Kind::Subspace);
    let (board, view) = wide_no_frame(IconButtonSize::Small, Page::Overview, cx);
    open_served(&board, view);
    board.update(view, |board, cx| {
        let record = board.record.as_mut().unwrap().as_mut().ok().unwrap();
        record.project.access = Some(
            serde_json::from_value(serde_json::json!({
                "sources": [], "canEditWork": false, "canManageSettings": false
            }))
            .unwrap(),
        );
        cx.notify();
    });
    settle(view);
    assert!(!shows("document-archive", view));
    click("document-revision:1", view);
    assert!(shows("document-latest", view) && !shows("document-restore", view));
}
