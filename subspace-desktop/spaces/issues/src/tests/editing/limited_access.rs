//! The unsaved draft of a person with limited access while their access is
//! read again, as it is each time an update stream opens.
use super::{issue_edit_route, open_editor, patch_bodies};
use crate::Issues;
use crate::tests::inbox_sync::requested;
use crate::tests::offline::{Offline, offline_with, settle_board, settle_with};
use gpui_kit::{Context, Entity, TestAppContext, VisualTestContext};
use serde_json::json;
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicU16, Ordering},
};

const PROJECTS: &str = "/api/v1/projects";

/// What the API says of the person, and the status of their projects.
struct Access {
    user: Mutex<&'static str>,
    projects: AtomicU16,
}

fn limited() -> (Arc<Access>, Offline) {
    let access = Arc::new(Access {
        user: Mutex::new("fixture-me"),
        projects: AtomicU16::new(200),
    });
    let serving = access.clone();
    let fixture = offline_with(move |request| {
        let route = request.path.split('?').next().unwrap_or_default();
        match (route, serving.projects.load(Ordering::SeqCst)) {
            ("/api/v1/me", _) => {
                let me = json!({"userId": *serving.user.lock().unwrap(), "kind": "human",
                    "displayName": "Ada Fixture", "initiativeAccessMode": "scoped",
                    "accessStatus": "available"});
                Some((200, me.to_string()))
            }
            ("/api/v1/me/initiatives", _) => {
                Some((200, json!({"items": [], "nextCursor": null}).to_string()))
            }
            (PROJECTS, status) if status != 200 => Some((status, "{}".into())),
            _ => issue_edit_route(request),
        }
    });
    (access, fixture)
}

/// The full editor with a title typed and not saved.
fn writing<'a>(
    fixture: &Offline,
    cx: &'a mut TestAppContext,
) -> (Entity<Issues>, &'a mut VisualTestContext) {
    let (board, cx) = open_editor(fixture, cx);
    cx.update(|w, cx| {
        crate::tests::press_key(w, subspace_framework::dashboard::secondary!("a"), cx);
        crate::tests::commit_text(w, "My edit", cx);
    });
    assert!(cx.update(|_, cx| board.read(cx).issue_editor_dirty(cx)));
    (board, cx)
}

/// Has the hub read the access until a second read starts, which it does once
/// the first has been acted on. One asked for while another is out joins it.
fn recheck(fixture: &Offline, board: &Entity<Issues>, cx: &mut VisualTestContext) {
    let hub = cx.update(|_, cx| board.read(cx).inbox.hub()).unwrap();
    let before = requested(fixture, "GET", PROJECTS);
    let ask = |board: &mut Issues, cx: &mut Context<Issues>| {
        hub.recheck_access_for_test();
        board.poll_hub(cx);
    };
    settle_with(board, cx, ask, |_| {
        requested(fixture, "GET", PROJECTS) >= before + 2
    });
}

#[gpui_kit::test]
fn a_service_that_fails_for_a_moment_leaves_an_unsaved_draft_alone(cx: &mut TestAppContext) {
    let (access, fixture) = limited();
    let (board, cx) = writing(&fixture, cx);
    for status in [503, 429, 0] {
        access.projects.store(status, Ordering::SeqCst);
        recheck(&fixture, &board, cx);
        let dirty = cx.update(|_, cx| board.read(cx).issue_editor_dirty(cx));
        assert!(dirty, "the draft is gone after {status}");
    }
    access.projects.store(200, Ordering::SeqCst);
    recheck(&fixture, &board, cx);
    cx.update(|w, cx| crate::tests::click_id(w, "issue-editor-save", cx));
    settle_board(&board, cx, |board| board.editor.is_none());
    assert_eq!(
        patch_bodies(&fixture),
        [json!({"version": 1, "title": "My edit"})]
    );
}

#[gpui_kit::test]
fn lost_access_or_another_person_closes_the_editor_at_once(cx: &mut TestAppContext) {
    for (status, user) in [(401, "fixture-me"), (403, "fixture-me"), (503, "another")] {
        let (access, fixture) = limited();
        let (board, cx) = writing(&fixture, cx);
        *access.user.lock().unwrap() = user;
        access.projects.store(status, Ordering::SeqCst);
        let hub = cx.update(|_, cx| board.read(cx).inbox.hub()).unwrap();
        hub.recheck_access_for_test();
        settle_board(&board, cx, |board| board.editor.is_none());
        assert!(patch_bodies(&fixture).is_empty());
    }
}
