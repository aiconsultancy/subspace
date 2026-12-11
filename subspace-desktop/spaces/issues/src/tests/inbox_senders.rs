//! Who sent each notification: the directory is read again when a listed
//! row names a sender it does not, as after they joined, and on Reload, but
//! a list read does not ask again for a sender the last read did not name.

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use gpui_kit::{TestAppContext, VisualTestContext};
use serde_json::json;
use subspace_framework::dashboard::Dashboard as _;

use super::inbox::{answer, notification};
use super::inbox_sync::requested;
use super::offline::{Offline, board_with_hub, offline_with, settle_board};
use super::press;

const USERS: &str = "/api/v1/users";

/// At phase 0 Grace alone sends notifications and the directory names her.
/// From phase 1 Orbit, who joined, has commented and the directory names
/// Orbit too. From phase 2 a removed account's mention is listed, which the
/// directory never names.
fn joining(phase: Arc<AtomicUsize>) -> Offline {
    offline_with(move |request| {
        let phase = phase.load(Ordering::SeqCst);
        let issue = json!({"issueId": "issue-1"});
        let senders = [
            ("n-1", "mentioned", ("user-grace", "human"), "Grace Fixture"),
            (
                "n-2",
                "issueCommentAdded",
                ("user-orbit", "agent"),
                "Orbit Fixture",
            ),
            ("n-4", "mentioned", ("user-gone", "human"), ""),
        ];
        let shown = &senders[..=phase.min(2)];
        let page = match (request.method.as_str(), request.path.split('?').next()) {
            ("GET", Some("/api/v1/notifications")) => shown
                .iter()
                .zip([5, 10, 20])
                .map(|((id, kind, actor, _), minutes)| {
                    notification(id, kind, *actor, minutes, issue.clone())
                })
                .collect::<Vec<_>>(),
            ("GET", Some(USERS)) => shown
                .iter()
                .filter(|(.., name)| !name.is_empty())
                .map(
                    |(_, _, (id, kind), name)| json!({"id": id, "displayName": name, "kind": kind}),
                )
                .collect(),
            _ => {
                return answer(&request.method, &request.path)
                    .map(|value| (200, value.to_string()));
            }
        };
        Some((200, json!({"items": page, "nextCursor": null}).to_string()))
    })
}

#[gpui_kit::test]
fn a_sender_who_joined_later_is_named_and_reload_reads_the_directory(cx: &mut TestAppContext) {
    let phase = Arc::new(AtomicUsize::new(0));
    let offline = joining(phase.clone());
    let (board, cx) = board_with_hub(&offline, cx);
    settle_board(&board, cx, |board| {
        board.is_ready() && board.inbox.counts.is_some()
    });
    press(cx, "i");
    let settled = |cx: &mut VisualTestContext| {
        settle_board(&board, cx, |board| {
            !board.inbox.loading && !board.inbox.actors_reading && !board.inbox.actors.is_empty()
        });
    };
    let read = |cx: &mut VisualTestContext| {
        board.update(cx, |board, cx| board.follow_inbox(cx));
        settled(cx);
    };
    settled(cx);
    let users = || requested(&offline, "GET", USERS);
    assert_eq!(users(), 1);
    phase.store(1, Ordering::SeqCst);
    read(cx);
    let orbit = cx.update(|_, cx| {
        let inbox = &board.read(cx).inbox;
        inbox
            .notification("n-2")
            .map(|item| crate::inbox::sender_name(item, &inbox.actors))
    });
    assert_eq!(orbit.as_deref(), Some("Orbit Fixture"));
    assert_eq!(users(), 2, "once for the sender who joined");
    read(cx);
    assert_eq!(users(), 2, "everyone listed is named");
    phase.store(2, Ordering::SeqCst);
    read(cx);
    read(cx);
    assert_eq!(users(), 3, "once for a sender the directory does not name");
    board.update_in(cx, |board, window, cx| board.reload(window, cx));
    settled(cx);
    assert_eq!(users(), 4, "Reload reads the directory again");
}
