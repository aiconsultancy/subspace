//! Writing: a comment, a reply, an edit, a deletion and a resolution.

use gpui_kit::{TestAppContext, component::input::MoveToEnd};

use super::{Slot, has, opened, press, send, serving, show_tab, typed, write};
use crate::documents::tests::{click, service::SHARED, toasts};

#[gpui_kit::test]
fn a_comment_is_posted_and_follows_the_document(cx: &mut TestAppContext) {
    for kind in SHARED {
        let service = serving(kind, |_| {});
        let (board, view) = opened(cx);
        assert!(has("document-comments-empty", view), "{kind:?}");
        write(&board, &Slot::New, "Which *build*?", view);
        send(&board, &Slot::New, view);
        assert!(has("document-comment-body:comment-1", view), "{kind:?}");
        assert_eq!(typed(&board, &Slot::New, view).as_deref(), Some(""));
        {
            let mut record = service.record();
            let comments = record.comments.as_mut().unwrap();
            let posted = comments.get("comment-1");
            assert_eq!(posted.body, "Which *build*?", "{kind:?}");
            assert!(posted.passage.is_null(), "{kind:?}");
        }
        show_tab(1, view);
        let label = view.update(|window, _| {
            use gpui_kit::test::TestWindowExt as _;
            window.find("document-follow").label().map(str::to_owned)
        });
        assert_eq!(label.as_deref(), Some("Unfollow"), "{kind:?}");
    }
}

#[gpui_kit::test]
fn a_reply_joins_its_thread(cx: &mut TestAppContext) {
    for kind in SHARED {
        let service = serving(kind, |comments| {
            comments.root("first", "Mira", "Which build?");
        });
        let (board, view) = opened(cx);
        let reply = Slot::Reply("first".into());
        press(&board, "document-comment-reply:first", view);
        write(&board, &reply, "Today's.", view);
        send(&board, &reply, view);
        assert!(has("document-comment-body:comment-2", view), "{kind:?}");
        assert!(typed(&board, &reply, view).is_none(), "the form closes");
        let mut record = service.record();
        let posted = record.comments.as_mut().unwrap().get("comment-2");
        assert_eq!(posted.parent.as_deref(), Some("first"), "{kind:?}");
    }
}

#[gpui_kit::test]
fn a_person_edits_their_own_comments_only(cx: &mut TestAppContext) {
    for kind in SHARED {
        let service = serving(kind, |comments| {
            comments.root("other", "Mira", "Not mine.");
            comments.root("own", "Ada", "Which build");
        });
        let (board, view) = opened(cx);
        assert!(!has("document-comment-edit:other", view), "{kind:?}");
        press(&board, "document-comment-edit:own", view);
        let edit = Slot::Edit("own".into());
        assert_eq!(typed(&board, &edit, view).as_deref(), Some("Which build"));
        // To its end, as Cmd-Down on macOS and Ctrl-End elsewhere take it.
        view.dispatch_action(MoveToEnd);
        write(&board, &edit, " is this?", view);
        send(&board, &edit, view);
        assert!(typed(&board, &edit, view).is_none(), "{kind:?}");
        let mut record = service.record();
        let own = record.comments.as_mut().unwrap().get("own");
        assert_eq!(own.body, "Which build is this?", "{kind:?}");
    }
}

#[gpui_kit::test]
fn a_comment_is_deleted_only_once_the_person_has_said_so(cx: &mut TestAppContext) {
    for kind in SHARED {
        let service = serving(kind, |comments| {
            comments.root("other", "Mira", "Which build?");
        });
        let (board, view) = opened(cx);
        press(&board, "document-comment-delete:other", view);
        press(&board, "document-comment-delete-cancel:other", view);
        assert!(service.writes().is_empty(), "{kind:?}");
        press(&board, "document-comment-delete:other", view);
        press(&board, "document-comment-delete-confirm:other", view);
        assert!(!has("document-comment-body:other", view), "{kind:?}");
        let mut record = service.record();
        let deleted = record.comments.as_mut().unwrap().get("other").deleted;
        assert!(deleted, "{kind:?}");
    }
}

#[gpui_kit::test]
fn a_thread_is_resolved_and_opened_again(cx: &mut TestAppContext) {
    for kind in SHARED {
        let service = serving(kind, |comments| {
            comments.root("first", "Mira", "Which build?");
        });
        let (board, view) = opened(cx);
        press(&board, "document-comment-resolve:first", view);
        assert!(has("document-thread-resolved:first", view), "{kind:?}");
        assert!(!has("document-comment-reply:first", view), "{kind:?}");
        press(&board, "document-comment-resolve:first", view);
        assert!(!has("document-thread-resolved:first", view), "{kind:?}");
        assert!(has("document-comment-reply:first", view), "{kind:?}");
        assert_eq!(service.writes().len(), 2, "{kind:?}");
    }
}

#[gpui_kit::test]
fn a_person_follows_and_stops_following(cx: &mut TestAppContext) {
    for kind in SHARED {
        let service = serving(kind, |_| {});
        let (board, view) = opened(cx);
        let said = toasts(&board, view);
        show_tab(1, view);
        click("document-follow", view);
        let followed = |service: &crate::documents::tests::service::Service| {
            service.record().comments.as_ref().unwrap().followed
        };
        assert!(followed(&service), "{kind:?}");
        click("document-follow", view);
        assert!(!followed(&service), "{kind:?}");
        assert_eq!(
            *said.borrow(),
            [
                "Following “Runbook”.",
                "Unfollowed “Runbook”. Mentions still reach you."
            ],
            "{kind:?}"
        );
    }
}
