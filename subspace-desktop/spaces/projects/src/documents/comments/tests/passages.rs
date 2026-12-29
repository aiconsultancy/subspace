//! Comments on a passage: selecting it, where it is marked, and what is said
//! once it is gone.

use gpui_kit::{TestAppContext, VisualTestContext, point, px, test::TestWindowExt as _};
use serde_json::{Value, json};

use super::{Board, Slot, has, opened, pane, press, send, serving, show_tab, write};
use crate::{
    documents::tests::{click, service::SHARED, toasts},
    view::tests::settle,
};

fn passage(revision: u32, before: &str, quote: &str, after: &str) -> Value {
    json!({"revisionNumber": revision, "quote": quote, "before": before, "after": after})
}

/// The roots of the threads whose passages are marked, in the order of the text.
fn marked(board: &Board, view: &VisualTestContext) -> Vec<String> {
    pane(board, view).read_with(view, |pane, cx| {
        let marks = pane.marks(cx).into_iter();
        marks.map(|(root, _)| root).collect()
    })
}

/// Selects the first line of the text with the pointer.
fn select_first_line(view: &mut VisualTestContext) {
    view.update(|window, cx| {
        let text = window.find("published-document-text").bounds();
        let start = text.origin + point(px(1.), px(8.));
        let end = point(text.right() - px(2.), text.top() + px(8.));
        window.drag(start, end, cx);
    });
    settle(view);
}

#[gpui_kit::test]
fn a_selected_passage_is_quoted_exactly(cx: &mut TestAppContext) {
    for kind in SHARED {
        let service = serving(kind, |_| {});
        let (board, view) = opened(cx);
        select_first_line(view);
        click("document-comment-offer", view);
        assert!(!has("document-comment-offer", view), "{kind:?}");
        assert!(has("document-comment-new-quote", view), "{kind:?}");
        view.simulate_input("Why twice?");
        settle(view);
        send(&board, &Slot::New, view);
        let mut record = service.record();
        let posted = record.comments.as_mut().unwrap().get("comment-1");
        assert_eq!(posted.body, "Why twice?", "{kind:?}");
        assert_eq!(
            posted.passage,
            passage(2, "", "Check the build twice.", "\n\nThen ship it."),
            "{kind:?}"
        );
        drop(record);
        assert_eq!(marked(&board, view), ["comment-1"], "{kind:?}");
    }
}

#[gpui_kit::test]
fn a_quote_can_be_taken_off_a_comment_that_is_being_written(cx: &mut TestAppContext) {
    let service = serving(SHARED[0], |_| {});
    let (board, view) = opened(cx);
    write(&board, &Slot::New, "Typed first", view);
    select_first_line(view);
    click("document-comment-offer", view);
    press(&board, "document-comment-remove-quote", view);
    assert!(!has("document-comment-new-quote", view));
    send(&board, &Slot::New, view);
    let mut record = service.record();
    let posted = record.comments.as_mut().unwrap().get("comment-1");
    assert_eq!(posted.body, "Typed first");
    assert!(posted.passage.is_null());
}

#[gpui_kit::test]
fn threads_follow_the_text_and_only_open_ones_are_marked(cx: &mut TestAppContext) {
    for kind in SHARED {
        let _service = serving(kind, |comments| {
            comments.root("whole", "Mira", "On all of it.");
            comments.root("gone", "Mira", "On what went.").passage =
                passage(1, "Check the ", "old", " build.");
            comments.root("late", "Mira", "On the end.").passage =
                passage(2, "Then ", "ship", " it.");
            comments.root("early", "Mira", "On the start.").passage =
                passage(1, "", "Check", " the build.");
            let done = comments.root("done", "Mira", "Sorted out.");
            done.passage = passage(2, "Then ship ", "it", ".");
            done.resolved = true;
        });
        let (board, view) = opened(cx);
        assert_eq!(marked(&board, view), ["early", "late"], "{kind:?}");
        view.update(|window, _| {
            let tops = ["early", "late", "done", "gone", "whole"]
                .map(|id| window.find(format!("document-thread:{id}")).bounds().top());
            assert!(tops.is_sorted(), "{kind:?}: {tops:?}");
        });
        assert!(has("document-comment-quote:early", view), "{kind:?}");
        assert!(!has("document-comment-quote:gone", view), "{kind:?}");
    }
}

#[gpui_kit::test]
fn an_older_revision_and_a_draft_show_the_threads_without_marks(cx: &mut TestAppContext) {
    for kind in SHARED {
        let service = serving(kind, |comments| {
            comments.root("early", "Mira", "On the start.").passage =
                passage(1, "", "Check", " the build.");
        });
        service.record().drafts = true;
        let (board, view) = opened(cx);
        show_tab(1, view);
        click("document-revision:1", view);
        show_tab(0, view);
        assert!(has("document-thread:early", view), "{kind:?}");
        assert!(!has("document-comment-quote:early", view), "{kind:?}");
        let latest = |view: &VisualTestContext| {
            pane(&board, view).read_with(view, |pane, _| pane.reading.latest)
        };
        assert!(!latest(view), "{kind:?}: an older revision shows");
        click("document-latest", view);
        assert!(latest(view), "{kind:?}");
        click("document-edit", view);
        assert!(!latest(view), "{kind:?}: a draft shows");
        assert!(has("document-thread:early", view), "{kind:?}");
        assert!(!has("document-comment-quote:early", view), "{kind:?}");
    }
}

#[gpui_kit::test]
fn a_link_leads_to_its_comment_or_says_that_it_is_gone(cx: &mut TestAppContext) {
    for kind in SHARED {
        let _service = serving(kind, |comments| {
            comments.root("first", "Mira", "Which build?");
            comments.reply("answer", "first", "Ada", "Today's.");
        });
        let (board, view) = opened(cx);
        let said = toasts(&board, view);
        let pane = pane(&board, view);
        view.update(|_, cx| {
            pane.update(cx, |pane, cx| pane.show_comment("answer".into(), cx));
        });
        settle(view);
        let active = pane.read_with(view, |pane, _| pane.is_active("first"));
        assert!(active && said.borrow().is_empty(), "{kind:?}");
        view.update(|_, cx| {
            pane.update(cx, |pane, cx| pane.show_comment("never".into(), cx));
        });
        settle(view);
        let missing = ["Couldn’t find the comment in this document."];
        assert_eq!(*said.borrow(), missing, "{kind:?}");
    }
}

#[gpui_kit::test]
fn a_link_to_a_shared_page_without_a_home_leaves_the_old_revision(cx: &mut TestAppContext) {
    use crate::documents::tests::service::{DOCUMENT, used_by_project};
    for kind in SHARED {
        let service = serving(kind, |comments| {
            comments.root("first", "Mira", "Which build?");
        });
        {
            let mut record = service.record();
            record.without_home = true;
            record.uses = vec![
                used_by_project("outside", "Unassigned"),
                used_by_project("project-sub", "Subspace fixture"),
            ];
        }
        let (board, view) = opened(cx);
        show_tab(1, view);
        click("document-revision:1", view);
        board.update(view, |board, cx| {
            assert!(board.documents.open.active().unwrap().older.is_some());
            let projects = board.projects.as_mut().unwrap().as_mut().unwrap();
            let mut outside = projects[0].clone();
            board.initiative_id.clone_from(&outside.initiative_id);
            assert!(!outside.directly_accessible());
            outside.initiative_id = None;
            outside.id = "outside".into();
            projects.insert(0, outside);
            board.read_document_link(DOCUMENT.into(), Some("first".into()), cx);
        });
        settle(view);
        pane(&board, view).read_with(view, |pane, _| {
            assert!(pane.reading.latest, "{kind:?}");
            assert!(pane.is_active("first"), "{kind:?}");
        });
    }
}
