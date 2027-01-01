//! What answers late, or changes elsewhere meanwhile.

use gpui_kit::TestAppContext;
use subspace_api_client::documents::DocumentUpdate;

use super::{Slot, discussion, has, opened, press, reload, serving, typed, write};
use crate::{
    documents::{
        comments::discussions::Discussions,
        tests::{
            open_served,
            service::{DOCUMENT, Kind, SHARED},
        },
    },
    view::tests::settle,
};

#[gpui_kit::test]
fn a_comment_lands_after_its_tab_was_closed(cx: &mut TestAppContext) {
    for kind in SHARED {
        let service = serving(kind, |_| {});
        let (board, view) = opened(cx);
        write(&board, &Slot::New, "Which build?", view);
        let discussion = discussion(&board, view);
        view.update(|_, cx| {
            discussion.update(cx, |discussion, cx| discussion.send(&Slot::New, cx));
            board.update(cx, |board, cx| board.close_document(DOCUMENT, cx));
        });
        drop(discussion);
        settle(view);
        assert_eq!(service.record().comments.as_ref().unwrap().all.len(), 1);
        open_served(&board, view);
        assert!(has("document-comment-body:comment-1", view), "{kind:?}");
        let left = typed(&board, &Slot::New, view);
        assert_eq!(left.as_deref(), Some(""), "{kind:?}");
    }
}

#[gpui_kit::test]
fn a_read_that_began_before_a_write_does_not_undo_it(cx: &mut TestAppContext) {
    for kind in SHARED {
        let _service = serving(kind, |comments| {
            comments.root("first", "Mira", "Which build?");
        });
        let (board, view) = opened(cx);
        write(&board, &Slot::New, "Another", view);
        let discussion = discussion(&board, view);
        view.update(|_, cx| {
            discussion.update(cx, |discussion, cx| {
                discussion.read(cx);
                discussion.send(&Slot::New, cx);
            });
        });
        settle(view);
        assert!(has("document-comment-body:comment-2", view), "{kind:?}");
        let sending = discussion.read_with(view, |discussion, _| discussion.sending.is_some());
        assert!(!sending, "{kind:?}");
    }
}

#[gpui_kit::test]
fn one_write_at_a_time_so_none_is_sent_twice(cx: &mut TestAppContext) {
    for kind in SHARED {
        let service = serving(kind, |_| {});
        let (board, view) = opened(cx);
        write(&board, &Slot::New, "Once", view);
        let discussion = discussion(&board, view);
        view.update(|_, cx| {
            discussion.update(cx, |discussion, cx| {
                discussion.send(&Slot::New, cx);
                discussion.send(&Slot::New, cx);
            });
        });
        settle(view);
        assert_eq!(service.writes().len(), 1, "{kind:?}");
    }
}

#[gpui_kit::test]
fn a_live_change_shows_without_closing_what_is_written(cx: &mut TestAppContext) {
    for kind in SHARED {
        let service = serving(kind, |comments| {
            comments.root("first", "Mira", "Which build?");
        });
        let (board, view) = opened(cx);
        let reply = Slot::Reply("first".into());
        press(&board, "document-comment-reply:first", view);
        write(&board, &reply, "Today's", view);
        {
            let mut record = service.record();
            let comments = record.comments.as_mut().unwrap();
            comments.reply("elsewhere", "first", "Engineer", "Build 42.");
        }
        let update = |update: DocumentUpdate, view: &mut gpui_kit::VisualTestContext| {
            view.update(|_, cx| {
                let shared = Discussions::shared(cx);
                shared.update(cx, |discussions, cx| discussions.apply(&update, cx));
            });
            settle(view);
        };
        let hint = |document: &str| {
            let hint = serde_json::json!({
                "documentId": document, "action": "comment.created", "commentId": "elsewhere"
            });
            DocumentUpdate::Changed(serde_json::from_value(hint).unwrap())
        };
        update(hint("another-document"), view);
        assert!(!has("document-comment-body:elsewhere", view), "{kind:?}");
        update(hint(DOCUMENT), view);
        assert!(has("document-comment-body:elsewhere", view), "{kind:?}");
        service
            .record()
            .publish("Revised", "Published elsewhere", "Mira");
        let revision = serde_json::json!({"documentId": DOCUMENT, "action": "revision.created"});
        update(
            DocumentUpdate::Changed(serde_json::from_value(revision).unwrap()),
            view,
        );
        board.read_with(view, |board, _| {
            assert_eq!(board.documents.open.active().unwrap().title(), "Revised");
        });
        service
            .record()
            .publish("While offline", "Missed a change", "Mira");
        update(DocumentUpdate::Opened, view);
        board.read_with(view, |board, _| {
            assert_eq!(
                board.documents.open.active().unwrap().title(),
                "While offline"
            );
        });
        let kept = typed(&board, &reply, view);
        assert_eq!(kept.as_deref(), Some("Today's"), "{kind:?}");
    }
}

#[gpui_kit::test]
fn a_revision_from_between_the_first_read_and_the_stream_shows(cx: &mut TestAppContext) {
    use std::time::{Duration, Instant};

    cx.executor().allow_parking();
    let service = serving(Kind::Subspace, |_| {});
    let (open, opens) = std::sync::mpsc::channel();
    service.record().updates = Some(opens);
    let _features = service.follow_updates();
    let (board, view) = opened(cx);
    let mut title = || {
        settle(view);
        board.read_with(view, |board, _| {
            board.documents.open.active().unwrap().title().to_owned()
        })
    };
    assert_eq!(title(), "Runbook");
    service
        .record()
        .publish("Revised", "Published meanwhile", "Mira");
    assert_eq!(title(), "Runbook", "nothing tells of it");
    open.send(()).unwrap();
    let deadline = Instant::now() + Duration::from_secs(10);
    while title() != "Revised" {
        assert!(Instant::now() < deadline, "it was not read again");
        std::thread::sleep(Duration::from_millis(10));
    }
}

#[gpui_kit::test]
fn a_thread_resolved_elsewhere_keeps_the_reply_that_is_being_written(cx: &mut TestAppContext) {
    for kind in SHARED {
        let service = serving(kind, |comments| {
            comments.root("first", "Mira", "Which build?");
        });
        let (board, view) = opened(cx);
        let reply = Slot::Reply("first".into());
        press(&board, "document-comment-reply:first", view);
        write(&board, &reply, "Today's", view);
        {
            let mut record = service.record();
            let root = record.comments.as_mut().unwrap().get("first");
            root.resolved = true;
            root.version = 2;
        }
        reload(&board, view);
        assert!(has("document-thread-resolved:first", view), "{kind:?}");
        super::send(&board, &reply, view);
        assert!(service.writes().is_empty());
        let kept = typed(&board, &reply, view);
        assert_eq!(kept.as_deref(), Some("Today's"), "{kind:?}");
    }
}

#[gpui_kit::test]
fn a_comment_deleted_elsewhere_while_it_is_asked_about_goes(cx: &mut TestAppContext) {
    for kind in SHARED {
        let service = serving(kind, |comments| {
            comments.root("other", "Mira", "Which build?");
        });
        let (board, view) = opened(cx);
        press(&board, "document-comment-delete:other", view);
        {
            let mut record = service.record();
            let root = record.comments.as_mut().unwrap().get("other");
            root.deleted = true;
            root.version = 2;
        }
        press(&board, "document-comment-delete-confirm:other", view);
        assert!(!has("document-comment-body:other", view), "{kind:?}");
        assert!(!has("document-comment-delete-ask:other", view), "{kind:?}");
    }
}

#[gpui_kit::test]
fn the_text_in_a_second_window_is_not_sent_or_lost_by_the_first(cx: &mut TestAppContext) {
    for kind in SHARED {
        let service = serving(kind, |_| {});
        let (board, view) = opened(cx);
        write(&board, &Slot::New, "First", view);
        let discussion = discussion(&board, view);
        discussion.update(view, |discussion, cx| {
            discussion.submit(&Slot::New, "Stale", cx);
            assert!(discussion.sending.is_none());
            discussion.submit(&Slot::New, "First", cx);
            discussion.type_text(&Slot::New, "Next".into(), cx);
        });
        settle(view);
        assert_eq!(typed(&board, &Slot::New, view).as_deref(), Some("Next"));
        let record = service.record();
        let comments = &record.comments.as_ref().unwrap().all;
        assert_eq!(comments.len(), 1);
        assert_eq!(comments[0].body, "First");
    }
}

#[gpui_kit::test]
fn an_edit_while_the_delete_question_is_open_needs_fresh_confirmation(cx: &mut TestAppContext) {
    for kind in SHARED {
        let service = serving(kind, |comments| {
            comments.root("other", "Mira", "Before");
        });
        let (board, view) = opened(cx);
        press(&board, "document-comment-delete:other", view);
        assert!(has("document-comment-delete-confirm:other", view));
        {
            let mut record = service.record();
            let comment = record.comments.as_mut().unwrap().get("other");
            comment.version += 1;
            comment.body = "After".into();
        }
        reload(&board, view);
        assert!(!has("document-comment-delete-confirm:other", view));
        assert!(has("document-comment-delete:other", view));
        assert!(service.writes().is_empty());
    }
}

#[gpui_kit::test]
fn an_edit_deleted_elsewhere_can_be_copied_but_not_submitted(cx: &mut TestAppContext) {
    for kind in SHARED {
        let service = serving(kind, |comments| {
            comments.root("own", "Ada", "Original");
        });
        let (board, view) = opened(cx);
        press(&board, "document-comment-edit:own", view);
        let edit = Slot::Edit("own".into());
        write(&board, &edit, "My changes", view);
        let before = typed(&board, &edit, view);
        {
            let mut record = service.record();
            let own = record.comments.as_mut().unwrap().get("own");
            own.deleted = true;
            own.version = 2;
        }
        reload(&board, view);
        super::send(&board, &edit, view);
        assert!(service.writes().is_empty());
        assert_eq!(typed(&board, &edit, view), before);
    }
}

#[gpui_kit::test]
fn the_next_live_hint_recovers_comments_missed_during_an_outage(cx: &mut TestAppContext) {
    for kind in SHARED {
        let service = serving(kind, |comments| {
            comments.root("first", "Mira", "Which build?");
        });
        let (board, view) = opened(cx);
        let discussion = discussion(&board, view);
        service.record().comments.as_mut().unwrap().unavailable = true;
        discussion.update(view, |discussion, cx| discussion.read(cx));
        settle(view);
        assert!(discussion.read_with(view, |discussion, _| discussion.error.is_some()));
        assert!(has("document-comment-body:first", view));
        {
            let mut record = service.record();
            let comments = record.comments.as_mut().unwrap();
            comments.unavailable = false;
            comments.root("missed", "Mira", "The earlier build.");
            comments.root("latest", "Mira", "Check the notes.");
        }
        discussion.update(view, |discussion, cx| {
            discussion.changed(Some("latest"), cx)
        });
        settle(view);
        assert!(discussion.read_with(view, |discussion, _| discussion.error.is_none()));
        assert!(has("document-comment-body:missed", view));
        assert!(has("document-comment-body:latest", view));
    }
}
