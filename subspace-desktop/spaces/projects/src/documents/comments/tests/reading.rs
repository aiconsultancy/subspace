//! Reading the threads: their order, who wrote them, and what shows where the
//! service has none or the person may not write.

use gpui_kit::{TestAppContext, test::TestWindowExt as _};
use subspace_framework::dashboard::icon_button::IconButtonSize;

use super::{Slot, discussion, has, opened, pane, press, serving, show_tab, write};
use crate::{
    documents::tests::{
        open_served,
        service::{Kind, SHARED, Service},
    },
    view::tests::{Page, narrow, settle, wide},
};

#[gpui_kit::test]
fn threads_show_with_their_replies_oldest_first_on_both_services(cx: &mut TestAppContext) {
    for kind in SHARED {
        let _service = serving(kind, |comments| {
            comments.root("first", "Mira", "Which build is **this**?");
            comments.reply("answer", "first", "Engineer", "The one of today.");
            comments.root("second", "Ada", "Thanks.");
        });
        let (board, view) = opened(cx);
        view.update(|window, _| {
            let top = |id: &str| window.find(id.to_owned()).bounds().top();
            let shown =
                ["first", "answer", "second"].map(|id| top(&format!("document-comment-body:{id}")));
            assert!(shown.is_sorted(), "{kind:?}: {shown:?}");
            let comment = window.find("document-comment:answer");
            let label = comment.label().unwrap();
            assert!(
                label.starts_with("Comment by Engineer"),
                "{kind:?}: {label}"
            );
        });
        let count = discussion(&board, view).read_with(view, |discussion, _| discussion.count());
        assert_eq!(count, 3, "{kind:?}");
    }
}

#[gpui_kit::test]
fn the_two_tabs_hold_the_comments_and_what_the_inspector_showed(cx: &mut TestAppContext) {
    for kind in SHARED {
        let _service = serving(kind, |comments| {
            comments.root("first", "Mira", "Which build?");
        });
        let (_, view) = opened(cx);
        assert!(has("document-comments", view), "{kind:?}");
        assert!(!has("document-follow", view), "{kind:?}");
        show_tab(1, view);
        assert!(!has("document-comments", view), "{kind:?}");
        assert!(has("document-follow", view), "{kind:?}");
        assert!(has("inspector-section:Revisions", view), "{kind:?}");
        show_tab(0, view);
        assert!(has("document-comments", view), "{kind:?}");
    }
}

#[gpui_kit::test]
fn a_service_without_document_comments_leaves_no_trace(cx: &mut TestAppContext) {
    for kind in [Kind::Subspace, Kind::Nett, Kind::Older] {
        let _service = Service::start(kind);
        for wide_pane in [true, false] {
            let (board, view) = if wide_pane {
                wide(IconButtonSize::Small, Page::Overview, cx)
            } else {
                narrow(IconButtonSize::Small, Page::Overview, cx)
            };
            open_served(&board, view);
            for id in [
                "document-comments",
                "document-comments-error",
                "workspace-inspector-tabs",
                "document-follow",
            ] {
                assert!(!has(id, view), "{kind:?}, wide {wide_pane}: {id}");
            }
        }
    }
}

#[gpui_kit::test]
fn a_narrow_pane_has_the_comments_after_the_text(cx: &mut TestAppContext) {
    for kind in SHARED {
        let _service = serving(kind, |comments| {
            comments.root("first", "Mira", "Which build?");
        });
        let (board, view) = narrow(IconButtonSize::Small, Page::Overview, cx);
        open_served(&board, view);
        view.update(|window, _| {
            let comments = window.find("document-comments").bounds();
            let revisions = window.find("inspector-section:Revisions").bounds();
            let pane = window.find("workspace-pane").bounds();
            assert!(comments.bottom() <= revisions.top(), "{kind:?}");
            assert!(comments.right() <= pane.right(), "{kind:?}");
        });
    }
}

#[gpui_kit::test]
fn a_viewer_reads_and_follows_but_does_not_write(cx: &mut TestAppContext) {
    for kind in SHARED {
        let _service = serving(kind, |comments| {
            comments.root("own", "Ada", "Which build?");
        });
        let (board, view) = wide(IconButtonSize::Small, Page::Overview, cx);
        open_served(&board, view);
        view.update(|_, cx| {
            board.update(cx, |board, cx| {
                let Some(Ok(projects)) = &mut board.projects else {
                    panic!("the projects are read");
                };
                let viewer = serde_json::json!({"canEditWork": false});
                projects[0].access = Some(serde_json::from_value(viewer).unwrap());
                board
                    .record
                    .as_mut()
                    .unwrap()
                    .as_mut()
                    .unwrap()
                    .project
                    .access = projects[0].access.clone();
                cx.notify();
            });
        });
        settle(view);
        assert!(has("document-comment-body:own", view), "{kind:?}");
        assert!(has("document-comments-read-only", view), "{kind:?}");
        for action in ["edit", "delete", "reply", "resolve"] {
            let id = format!("document-comment-{action}:own");
            assert!(!has(id, view), "{kind:?}: {action}");
        }
        let forms = pane(&board, view).read_with(view, |pane, _| pane.forms.len());
        assert_eq!(forms, 0, "{kind:?}");
        show_tab(1, view);
        assert!(has("document-follow", view), "{kind:?}");
    }
}

#[gpui_kit::test]
fn an_archived_document_keeps_its_comments_and_typed_text_but_takes_none(cx: &mut TestAppContext) {
    for kind in SHARED {
        let service = serving(kind, |comments| {
            comments.root("own", "Ada", "Which build?");
        });
        let (board, view) = opened(cx);
        write(&board, &Slot::New, "Half a thought", view);
        service.record().archived = true;
        super::reload(&board, view);
        assert!(has("document-comments-read-only", view), "{kind:?}");
        assert!(!has("document-comment-reply:own", view), "{kind:?}");
        let typed = super::typed(&board, &Slot::New, view);
        assert_eq!(typed.as_deref(), Some("Half a thought"), "{kind:?}");
        service.record().archived = false;
        super::reload(&board, view);
        assert!(!has("document-comments-read-only", view), "{kind:?}");
        press(&board, "document-comment-reply:own", view);
        let reply = Slot::Reply("own".into());
        assert!(super::typed(&board, &reply, view).is_some(), "{kind:?}");
    }
}

#[gpui_kit::test]
fn a_deleted_comment_keeps_its_replies_and_says_so(cx: &mut TestAppContext) {
    for kind in SHARED {
        let _service = serving(kind, |comments| {
            comments.root("first", "Ada", "").deleted = true;
            comments.reply("answer", "first", "Mira", "Still here.");
        });
        let (board, view) = opened(cx);
        assert!(!has("document-comment-body:first", view), "{kind:?}");
        assert!(has("document-comment-body:answer", view), "{kind:?}");
        for action in ["edit", "delete", "reply", "resolve"] {
            let id = format!("document-comment-{action}:first");
            assert!(!has(id, view), "{kind:?}: {action}");
        }
        let count = discussion(&board, view).read_with(view, |discussion, _| discussion.count());
        assert_eq!(count, 1, "{kind:?}");
    }
}

#[gpui_kit::test]
fn an_inbox_link_returns_from_details_to_the_thread_of_the_reply(cx: &mut TestAppContext) {
    use crate::documents::tests::service::DOCUMENT;
    use subspace_framework::{contracts::documents::link, dashboard::Dashboard as _};

    for kind in SHARED {
        let service = serving(kind, |comments| {
            comments.root("first", "Mira", "Which build?");
        });
        let (board, view) = opened(cx);
        show_tab(1, view);
        service.record().comments.as_mut().unwrap().reply(
            "answer",
            "first",
            "Engineer",
            "The current one.",
        );
        let url = link(DOCUMENT, Some("answer")).unwrap();
        board.update(view, |board, cx| assert!(board.open_link(&url, cx)));
        settle(view);
        assert!(has("document-comment:answer", view), "{kind:?}");
        assert!(pane(&board, view).read_with(view, |pane, _| pane.is_active("first")));
    }
}
