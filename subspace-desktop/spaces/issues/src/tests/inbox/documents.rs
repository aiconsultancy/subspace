//! Notifications about documents, which open in Projects. A service that does
//! not have comments on documents leaves no trace of them.
use subspace_framework::contracts::documents::{OpenDocument, from_link};

use super::*;

const DOCUMENT: &str = "document-1";
const DOCUMENTS: BoardContracts = BoardContracts::new(&[Declaration::responds::<OpenDocument>()]);
const CHIP: &str = "issues-inbox-chip:Documents";

fn about_documents() -> Value {
    let grace = ("user-grace", "human");
    let about = |comment: Value| json!({"documentId": DOCUMENT, "commentId": comment});
    json!({"items": [
        notification("n-1", "mentioned", grace, 5, about(json!("reply"))),
        notification("n-2", "documentCommentAdded", grace, 10, about(json!("root"))),
        notification("n-3", "documentRevisionAdded", grace, 15, about(Value::Null)),
    ], "nextCursor": null})
}

fn comment(id: &str, parent: Option<&str>) -> Value {
    json!({
        "id": id, "documentId": DOCUMENT, "parentCommentId": parent, "passage": null,
        "body": "Which **build** is this?", "version": 1,
        "actualAuthor": {"userId": "user-grace", "displayName": "Grace Fixture",
            "isFormerMember": false, "kind": "human"},
        "createdAt": "2026-12-01T10:00:00Z", "editedAt": null, "deletedAt": null,
        "resolved": false, "resolvedBy": null, "resolvedAt": null,
        "replyCount": 0, "hasReplies": false, "mentions": []
    })
}

fn documents() -> Offline {
    with_home("project", false, || false)
}

fn with_home(
    kind: &'static str,
    deleted: bool,
    resolved: impl Fn() -> bool + Send + Sync + 'static,
) -> Offline {
    offline_with(move |request| {
        let path = request.path.split('?').next().unwrap();
        let data = match (request.method.as_str(), path) {
            ("GET", "/api/v1/me") => json!({"userId": "fixture-me", "kind": "human",
                "displayName": "Ada Fixture", "features": ["documents", "documentComments"]}),
            ("GET", "/api/v1/notifications") => about_documents(),
            ("GET", "/api/v1/documents/document-1") => json!({
                "id": DOCUMENT, "orgId": "org-1", "title": "Runbook", "content": "Ship it.",
                "version": 2, "revisionNumber": 2, "archivedAt": null, "documentType": null,
                "lastSavedAt": "2026-12-18T10:00:00Z", "lastSavedBy": null,
                "home": {"kind": kind, "id": if kind == "project" { "project-SUB" } else { "example" }, "name": "Subspace fixture"}
            }),
            ("GET", "/api/v1/documents/document-1/comments/reply") => {
                comment("reply", Some("root"))
            }
            ("GET", "/api/v1/initiatives/example") => json!({"access": {"canEditWork":true}}),
            ("GET", "/api/v1/documents/document-1/comments/root") => {
                let mut root = comment("root", None);
                if deleted {
                    root["deletedAt"] = json!("2026-12-01T10:01:00Z");
                }
                root["resolved"] = json!(resolved());
                root
            }
            ("POST", "/api/v1/documents/document-1/comments") => {
                return Some((201, comment("new", Some("root")).to_string()));
            }
            _ => answer(&request.method, &request.path)?,
        };
        Some((200, data.to_string()))
    })
}

#[gpui_kit::test]
fn a_document_notification_opens_the_document_at_its_comment(cx: &mut TestAppContext) {
    for (row, comment) in [
        (MENTION, Some("reply")),
        (AGENT_COMMENT, Some("root")),
        (DECISION_COMMENT, None),
    ] {
        let opened = opening::opens(&documents(), row, ("fixture-projects", DOCUMENTS), cx);
        assert_eq!(
            opened.as_deref().and_then(from_link),
            Some((DOCUMENT, comment))
        );
    }
}

#[gpui_kit::test]
fn a_document_without_projects_says_so_and_stays_unread(cx: &mut TestAppContext) {
    let offline = documents();
    let (board, cx) = opened(&offline, cx);
    cx.update(|_, cx| contracts::install(vec![(crate::ID, Issues::contracts())], cx));
    let (seen, _subscription) = toasts(&board, cx);
    board.update(cx, |board, cx| board.open_inbox_item("n-2", cx));
    render(cx);
    assert_eq!(seen.borrow()[0].text, "Projects is unavailable.");
    assert_eq!(posted(&offline, "n-2/read"), 0);
}

#[gpui_kit::test]
fn the_inspector_shows_the_comment_and_takes_a_reply(cx: &mut TestAppContext) {
    let offline = documents();
    let (board, cx) = opened(&offline, cx);
    cx.update(|window, cx| window.click(MENTION, cx));
    settle_board(&board, cx, |board| {
        let preview = board.inbox.preview.as_ref();
        preview.is_some_and(|preview| preview.result.is_some())
    });
    render(cx);
    assert!(has(cx, "inspector-fact:Project"));
    assert!(has(cx, "inspector-fact:Revision"));
    cx.update(|window, cx| window.click("issues-inbox-reply", cx));
    render(cx);
    cx.update(|window, cx| {
        window.input("Today's.", cx);
        window.press("secondary-enter", cx);
    });
    settle_board(&board, cx, |board| board.inbox.replies.is_empty());
    let requests = offline.mock.requests();
    let reply = requests
        .iter()
        .find(|request| request.method == "POST" && request.path.ends_with("/comments"));
    assert_eq!(
        serde_json::from_str::<Value>(&reply.unwrap().body).unwrap(),
        json!({"body": "Today's.", "parentCommentId": "root"})
    );
}

#[gpui_kit::test]
fn documents_have_a_filter_only_where_the_service_has_their_comments(cx: &mut TestAppContext) {
    let offline = documents();
    let (board, view) = opened(&offline, cx);
    view.update(|window, cx| window.click(CHIP, cx));
    settle_board(&board, view, |board| !board.inbox.loading);
    let asked = offline.mock.requests();
    let types = "types=documentCommentAdded%2CdocumentRevisionAdded";
    let plain = types.replace("%2C", ",");
    assert!(
        asked
            .iter()
            .any(|request| request.path.contains(types) || request.path.contains(&plain))
    );
    let without = fixture();
    let (_, view) = opened(&without, cx);
    assert!(has(view, "issues-inbox-chip:Decisions"));
    assert!(!has(view, CHIP));
}

#[gpui_kit::test]
fn the_initiative_and_the_thread_root_decide_whether_to_offer_reply(cx: &mut TestAppContext) {
    for (deleted, resolved) in [(false, false), (true, false), (false, true)] {
        let offline = with_home("initiative", deleted, move || resolved);
        let (board, view) = opened(&offline, cx);
        view.update(|window, cx| window.click(MENTION, cx));
        settle_board(&board, view, |board| {
            board
                .inbox
                .preview
                .as_ref()
                .is_some_and(|p| p.result.is_some())
                && board
                    .inbox
                    .records
                    .get(&crate::inbox::Target::Document(DOCUMENT.into()))
                    .is_some()
        });
        render(view);
        assert_eq!(has(view, "issues-inbox-reply"), !deleted && !resolved);
    }
}

#[gpui_kit::test]
fn a_quick_reply_stays_unsent_if_the_thread_closed_while_typing(cx: &mut TestAppContext) {
    use std::sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    };
    let closed = Arc::new(AtomicBool::new(false));
    let state = closed.clone();
    let offline = with_home("project", false, move || state.load(Ordering::Acquire));
    let (board, cx) = opened(&offline, cx);
    cx.update(|window, cx| window.click(MENTION, cx));
    settle_board(&board, cx, |board| {
        board
            .inbox
            .preview
            .as_ref()
            .is_some_and(|p| p.result.is_some())
    });
    render(cx);
    cx.update(|window, cx| window.click("issues-inbox-reply", cx));
    render(cx);
    cx.update(|window, cx| {
        window.input("Still needed?", cx);
        closed.store(true, Ordering::Release);
        window.press("secondary-enter", cx);
    });
    settle_board(&board, cx, |board| {
        board.inbox.replies.values().all(|draft| !draft.sending())
    });
    let requests = offline.mock.requests();
    assert!(
        requests
            .iter()
            .filter(|r| r.path.ends_with("/comments/root"))
            .count()
            >= 2
    );
    render(cx);
    cx.update(|_, cx| {
        let draft = board.read(cx).inbox.replies.values().next().unwrap();
        assert_eq!(draft.editor.read(cx).text(cx), "Still needed?");
    });
    assert!(
        !requests
            .iter()
            .any(|r| r.method == "POST" && r.path.ends_with("/comments"))
    );
}
