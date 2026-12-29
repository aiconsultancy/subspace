//! Only a single selected notification reads its comment. Posting a
//! reply to another reply addresses the root on either service route.
use super::*;

pub(super) fn comments() -> Offline {
    offline_with(|req| {
        let path = req.path.split('?').next().unwrap();
        let data = match (req.method.as_str(), path) {
            ("GET", "/api/v1/notifications") => {
                let mut value = notifications();
                value["items"][0]["commentId"] = json!("comment-6");
                value["items"][2]["commentId"] = json!("q");
                value["items"][2]["issueId"] = json!("issue-1");
                value
            }
            ("GET", "/api/v1/issues/issue-1/comments/comment-6")
            | ("POST", "/api/v1/issues/issue-1/comments") => {
                let mut item = timeline()["head"]["items"][0]["comment"].clone();
                item["issueId"] = json!("issue-1");
                item["parentCommentId"] = json!("root");
                item
            }
            ("GET", "/api/v1/decisions/decision-1/comments/q")
            | ("POST", "/api/v1/decisions/decision-1/comments") => json!({
                "id": "q", "decisionId": "decision-1", "body": "Which team?",
                "version": 1, "author": decision()["recordedBy"], "createdAt": "2026-12-01T10:00:00Z"
            }),
            ("GET", "/api/v1/issues/SUB-1/activity") => timeline()["head"].clone(),
            _ => answer(&req.method, &req.path)?,
        };
        Some((
            if req.method == "POST" { 201 } else { 200 },
            data.to_string(),
        ))
    })
}

fn timeline() -> Value {
    serde_json::from_str(include_str!("../../../fixtures/issue-timeline.json")).unwrap()
}

fn select(board: &Entity<Issues>, cx: &mut VisualTestContext, id: &'static str) {
    cx.update(|window, cx| crate::tests::click_id(window, id, cx));
    settle_board(board, cx, |board| {
        board
            .inbox
            .preview
            .as_ref()
            .is_some_and(|p| p.result.is_some())
    });
    render(cx);
    assert!(has(cx, "issues-inbox-reply"));
}

#[gpui_kit::test]
fn reply_uses_the_selected_thread_and_drafts_do_not_cross_records(cx: &mut TestAppContext) {
    let offline = comments();
    let (board, cx) = opened(&offline, cx);
    assert!(
        !offline
            .mock
            .requests()
            .iter()
            .any(|r| r.path.contains("/comments/"))
    );
    select(&board, cx, MENTION);
    cx.update(|window, cx| crate::tests::click_id(window, "issues-inbox-reply", cx));
    render(cx);
    cx.update(|window, cx| crate::tests::commit_text(window, "Ready", cx));
    select(&board, cx, DECISION_COMMENT);
    cx.update(|window, cx| crate::tests::click_id_current(window, "issues-inbox-reply", cx));
    render(cx);
    cx.update(|window, cx| {
        crate::tests::commit_text(window, "Design", cx);
        crate::tests::press_key(window, "secondary-enter", cx);
    });
    settle_board(&board, cx, |board| board.inbox.replies.len() == 1);
    cx.update(|_, cx| assert!(!board.read(cx).quit_warnings(cx).is_empty()));
    cx.update(|window, cx| crate::tests::click_id(window, MENTION, cx));
    settle_board(&board, cx, |b| {
        b.inbox.preview.as_ref().is_some_and(|p| p.result.is_some())
    });
    render(cx);
    cx.update(|window, cx| {
        let editor = board
            .read(cx)
            .inbox
            .replies
            .values()
            .next()
            .unwrap()
            .editor
            .clone();
        editor.update(cx, |editor, cx| editor.focus(window, cx));
        crate::tests::press_key(window, "secondary-enter", cx);
    });
    settle_board(&board, cx, |b| b.inbox.replies.is_empty());
    let requests = offline.mock.requests();
    let mut replies = requests
        .iter()
        .filter(|r| r.method == "POST" && r.path.ends_with("/comments"));
    for (path, body, root) in [
        ("decisions/decision-1", "Design", "q"),
        ("issues/issue-1", "Ready", "root"),
    ] {
        let reply = replies.next().unwrap();
        assert_eq!(reply.path, format!("/api/v1/{path}/comments"));
        assert_eq!(
            serde_json::from_str::<Value>(&reply.body).unwrap(),
            json!({"body":body, "parentCommentId":root})
        );
    }
    assert!(replies.next().is_none());
}

#[gpui_kit::test]
fn opening_a_mention_reveals_its_activity_and_back_keeps_the_inbox(cx: &mut TestAppContext) {
    let offline = comments();
    let (board, cx) = opened(&offline, cx);
    select(&board, cx, MENTION);
    cx.update(|window, cx| crate::tests::click_id(window, "issues-inbox-open", cx));
    settle_board(&board, cx, |b| {
        b.issue_view
            .snapshot
            .as_ref()
            .and_then(|i| i.timeline().page())
            .is_some()
    });
    super::super::settle_frames(cx);
    assert!(has(cx, "timeline-comment:comment-event-6"));
    cx.update(|_, cx| assert!(board.read(cx).issue_view.scroll.offset().y < px(0.)));
    press(cx, "escape");
    render(cx);
    assert!(has(cx, MENTION));
}

#[gpui_kit::test]
fn a_mismatched_comment_does_not_expose_text_or_enable_a_reply(cx: &mut TestAppContext) {
    let offline = offline_with(|req| {
        let path = req.path.split('?').next().unwrap();
        let data = match path {
            "/api/v1/notifications" => {
                let mut value = notifications();
                value["items"][0]["commentId"] = json!("comment-6");
                value
            }
            "/api/v1/issues/issue-1/comments/comment-6" => {
                let mut item = timeline()["head"]["items"][0]["comment"].clone();
                item["issueId"] = json!("another-issue");
                item
            }
            _ => answer(&req.method, &req.path)?,
        };
        Some((200, data.to_string()))
    });
    let (board, cx) = opened(&offline, cx);
    cx.update(|window, cx| crate::tests::click_id(window, MENTION, cx));
    settle_board(&board, cx, |board| {
        board
            .inbox
            .preview
            .as_ref()
            .is_some_and(|p| matches!(p.result, Some(Err(subspace_api_client::Error::NotFound))))
    });
    render(cx);
    assert!(!has(cx, "issues-inbox-reply"));
    assert!(has(cx, "issues-inbox-open"));
}
