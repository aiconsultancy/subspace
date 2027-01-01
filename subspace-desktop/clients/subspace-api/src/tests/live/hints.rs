//! Update-stream hints that notification readers follow: every issue or
//! decision change on the stream moves the hub's count, and so does each
//! `ready`, since changes made while the stream was away send no hint.
use std::time::{Duration, Instant};

use super::decisions::HINT;
use super::refresh::{Shown, live};
use super::wait;

#[test]
fn issue_and_decision_hints_move_the_count_that_notification_readers_follow() {
    let shown = Shown::new();
    let (_server, hub, mut peer) = live(&shown);
    let (before, inbox) = (hub.hints(), hub.inbox_hints());
    peer.hint("SUB-1", 1, "comment.created");
    peer.decision_hint(HINT);
    let deadline = Instant::now() + Duration::from_secs(5);
    while hub.hints() < before + 2 && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(hub.hints(), before + 2);
    assert_eq!(hub.inbox_hints(), inbox + 2);
    hub.stop();
}

#[test]
fn a_reconnected_stream_moves_the_count_once_it_is_ready() {
    let shown = Shown::new();
    let (server, hub, peer) = live(&shown);
    let before = hub.hints();
    peer.close();
    let mut next = server.peer();
    assert_eq!(hub.hints(), before, "no hint before ready");
    next.ready();
    let deadline = Instant::now() + Duration::from_secs(5);
    while hub.hints() == before && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(hub.hints(), before + 1);
    hub.stop();
}

#[test]
fn a_notification_moves_the_count_of_the_inbox_alone() {
    let shown = Shown::new();
    let (_server, hub, mut peer) = live(&shown);
    assert!(peer.seen.path.contains("project=SUB&badges=true"));
    let (followed, inbox) = (hub.hints(), hub.inbox_hints());
    peer.chunk(b"event: notificationsChanged\ndata: {\"total\":1,\"groups\":[]}\n\n");
    wait(&hub, |_| hub.inbox_hints() == inbox + 1);
    assert_eq!(hub.hints(), followed);
    hub.stop();
}
