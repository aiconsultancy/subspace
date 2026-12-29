//! Writes that the service refuses, or whose reply is lost. Nothing typed is
//! lost, and none is taken for done.

use gpui_kit::TestAppContext;
use serde_json::json;

use super::{Slot, discussion, has, opened, press, refused, reload, send, serving, typed, write};
use crate::documents::tests::service::SHARED;

#[gpui_kit::test]
fn a_refused_comment_keeps_its_text_and_says_why(cx: &mut TestAppContext) {
    for kind in SHARED {
        for (status, detail) in [
            (401, "Sign in again."),
            (403, "You can't comment here."),
            (404, "Not found."),
            (409, "This document is archived."),
        ] {
            let service = serving(kind, |_| {});
            let (board, view) = opened(cx);
            write(&board, &Slot::New, "Which build?", view);
            service.record().refusal = Some((status, json!({"detail": detail})));
            send(&board, &Slot::New, view);
            let kept = typed(&board, &Slot::New, view);
            assert_eq!(kept.as_deref(), Some("Which build?"), "{kind:?} {status}");
            assert!(refused(&board, view).is_some(), "{kind:?} {status}");
            assert!(has("document-comment-refused", view), "{kind:?} {status}");
            let record = service.record();
            let comments = &record.comments.as_ref().unwrap().all;
            assert!(comments.is_empty(), "{kind:?} {status}");
        }
    }
}

#[gpui_kit::test]
fn a_comment_that_is_too_long_is_refused_in_the_services_words(cx: &mut TestAppContext) {
    for kind in SHARED {
        let service = serving(kind, |_| {});
        let (board, view) = opened(cx);
        let long = "a".repeat(50_001);
        let discussion = discussion(&board, view);
        view.update(|_, cx| {
            discussion.update(cx, |discussion, cx| {
                discussion.type_text(&Slot::New, long.clone(), cx);
                discussion.send(&Slot::New, cx);
            });
        });
        crate::view::tests::settle(view);
        let words = refused(&board, view).unwrap();
        assert!(words.contains("50,000"), "{kind:?}: {words}");
        assert!(service.writes().is_empty(), "{kind:?}");
        assert_eq!(typed(&board, &Slot::New, view), Some(long), "{kind:?}");
    }
}

#[gpui_kit::test]
fn a_comment_whose_reply_is_lost_is_kept_and_called_uncertain(cx: &mut TestAppContext) {
    for kind in SHARED {
        let service = serving(kind, |comments| {
            comments.root("other", "Ada", "Other thread");
        });
        let (board, view) = opened(cx);
        write(&board, &Slot::New, "Which build?", view);
        service.record().loses_reply = true;
        send(&board, &Slot::New, view);
        let words = refused(&board, view).unwrap();
        assert!(
            words.starts_with("The comment may have been posted."),
            "{kind:?}: {words}"
        );
        let kept = typed(&board, &Slot::New, view);
        assert_eq!(kept.as_deref(), Some("Which build?"), "{kind:?}");
        service.record().loses_reply = false;
        press(&board, "document-comment-resolve:other", view);
        assert_eq!(refused(&board, view).as_deref(), Some(words.as_str()));
        // The threads are read again, so that the person can see it.
        assert!(has("document-comment-body:comment-2", view), "{kind:?}");
    }
}

#[gpui_kit::test]
fn an_edit_of_a_comment_that_changed_elsewhere_shows_both(cx: &mut TestAppContext) {
    for kind in SHARED {
        let service = serving(kind, |comments| {
            comments.root("own", "Ada", "Which build?");
        });
        let (board, view) = opened(cx);
        press(&board, "document-comment-edit:own", view);
        let edit = Slot::Edit("own".into());
        write(&board, &edit, "Mine: ", view);
        {
            let mut record = service.record();
            let own = record.comments.as_mut().unwrap().get("own");
            own.body = "From the phone.".into();
            own.version = 2;
        }
        send(&board, &edit, view);
        let mine = typed(&board, &edit, view).unwrap();
        assert!(mine.contains("Mine: "), "{kind:?}: {mine}");
        let words = refused(&board, view).unwrap();
        assert!(
            words.starts_with("Someone changed this comment"),
            "{kind:?}: {words}"
        );
        assert!(has("document-comment-body:own", view), "{kind:?}");
        // Saved again, it goes over what the person now sees.
        send(&board, &edit, view);
        assert!(typed(&board, &edit, view).is_none(), "{kind:?}");
        let mut record = service.record();
        assert_eq!(record.comments.as_mut().unwrap().get("own").body, mine);
    }
}

#[gpui_kit::test]
fn a_refused_deletion_stays_open_with_the_reason(cx: &mut TestAppContext) {
    for kind in SHARED {
        let service = serving(kind, |comments| {
            comments.root("other", "Mira", "Which build?");
        });
        let (board, view) = opened(cx);
        press(&board, "document-comment-delete:other", view);
        service.record().refusal = Some((403, json!({"detail": "Only an editor can."})));
        press(&board, "document-comment-delete-confirm:other", view);
        assert!(
            has("document-comment-delete-notice:other", view),
            "{kind:?}"
        );
        assert!(has("document-comment-body:other", view), "{kind:?}");
    }
}

#[gpui_kit::test]
fn a_lost_connection_keeps_the_threads_and_the_text(cx: &mut TestAppContext) {
    for kind in SHARED {
        let service = serving(kind, |comments| {
            comments.root("first", "Mira", "Which build?");
        });
        let (board, view) = opened(cx);
        write(&board, &Slot::New, "Half a thought", view);
        service.record().offline = true;
        reload(&board, view);
        assert!(has("document-comment-body:first", view), "{kind:?}");
        assert!(has("document-comments-error", view), "{kind:?}");
        let kept = typed(&board, &Slot::New, view);
        assert_eq!(kept.as_deref(), Some("Half a thought"), "{kind:?}");
        service.record().offline = false;
        press(&board, "document-comments-retry", view);
        assert!(!has("document-comments-error", view), "{kind:?}");
    }
}
