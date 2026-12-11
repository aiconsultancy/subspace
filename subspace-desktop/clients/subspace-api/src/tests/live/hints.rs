//! Update-stream hints that notification readers follow: every issue or
//! decision change on the stream moves the hub's count.
use std::time::{Duration, Instant};

use super::decisions::HINT;
use super::refresh::{Shown, live};

#[test]
fn issue_and_decision_hints_move_the_count_that_notification_readers_follow() {
    let shown = Shown::new();
    let (_server, hub, mut peer) = live(&shown);
    let before = hub.hints();
    peer.hint("SUB-1", 1, "comment.created");
    peer.decision_hint(HINT);
    let deadline = Instant::now() + Duration::from_secs(5);
    while hub.hints() < before + 2 && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(hub.hints(), before + 2);
    hub.stop();
}
