//! Decision hints: the typed record, and the follower that forwards them,
//! opens the stream again after a drop and stops when refused.
use std::time::Duration;

use super::server::{Server, after};
use super::{client, connect, sse};
use crate::decision_updates::{DecisionAction, DecisionUpdate, DecisionUpdates};
use crate::live::{LiveError, Record};

pub(super) const HINT: &str = r#"{"decisionId":"00000000-0000-0000-0000-0000000000d1","projectId":"00000000-0000-0000-0000-0000000000f1","identifier":"D-0042","action":"comment.created","actorType":"agent"}"#;

async fn next(updates: &mut DecisionUpdates) -> Option<DecisionUpdate> {
    tokio::time::timeout(Duration::from_secs(15), updates.next())
        .await
        .expect("no decision update arrived")
}

#[tokio::test]
async fn a_decision_hint_reads_as_a_typed_record() {
    let server = Server::new(sse);
    let mut stream = connect(&server).await.unwrap();
    let mut peer = server.peer();
    peer.ready();
    peer.decision_hint(HINT);
    peer.decision_hint(&HINT.replace("comment.created", "decision.archived"));
    peer.decision_hint(r#"{"identifier":"D-0042"}"#);
    assert!(matches!(stream.next().await, Ok(Record::Ready { .. })));
    let Ok(Record::DecisionChanged(hint)) = stream.next().await else {
        panic!("expected a decision hint");
    };
    assert_eq!(hint.identifier, "D-0042");
    assert_eq!(hint.action, DecisionAction::CommentCreated);
    assert!(hint.touches_comments());
    assert_eq!(hint.actor_type.as_deref(), Some("agent"));
    let Ok(Record::DecisionChanged(unknown)) = stream.next().await else {
        panic!("expected a decision hint");
    };
    assert_eq!(unknown.action, DecisionAction::Other);
    assert!(!unknown.touches_comments());
    assert_eq!(stream.next().await.err(), Some(LiveError::Protocol));
}

#[tokio::test(flavor = "multi_thread")]
async fn the_follower_forwards_hints_and_has_the_decision_read_with_each_stream() {
    let server = Server::new(sse);
    let mut updates = client(&server).follow_decisions("SUB").unwrap();
    let mut peer = server.peer();
    assert_eq!(peer.seen.path, "/api/v1/updates?project=SUB");
    peer.ready();
    peer.changed("SUB-1", 2);
    peer.decision_hint(HINT);
    // It was first read before the stream opened, and may have changed since.
    assert_eq!(next(&mut updates).await, Some(DecisionUpdate::Opened));
    let Some(DecisionUpdate::Changed(hint)) = next(&mut updates).await else {
        panic!("expected the hint");
    };
    assert_eq!(hint.identifier, "D-0042");
    peer.close();
    let mut again = server.peer();
    again.ready();
    assert_eq!(next(&mut updates).await, Some(DecisionUpdate::Opened));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_follower_that_missed_nothing_reads_again_only_when_the_access_changes() {
    let server = Server::new(sse);
    let mut updates = client(&server).follow_decisions("SUB").unwrap();
    let mut peer = server.peer();
    peer.ready_at("a.1", false);
    assert_eq!(next(&mut updates).await, Some(DecisionUpdate::Opened));
    peer.close();
    let mut again = server.peer();
    assert_eq!(after(&again), Some("a.1"));
    again.ready_at("a.1", true);
    again.at("a.2", &format!("event: decisionChanged\ndata: {HINT}\n"));
    let first = next(&mut updates).await;
    assert!(matches!(first, Some(DecisionUpdate::Changed(_))));
    again.at("a.3", "event: accessChanged\ndata: null\n");
    assert_eq!(next(&mut updates).await, Some(DecisionUpdate::Opened));
}

#[tokio::test(flavor = "multi_thread")]
async fn the_follower_stops_when_the_stream_is_refused() {
    let server = Server::new(|_| (404, "{}".into()));
    let mut updates = client(&server).follow_decisions("SUB").unwrap();
    assert_eq!(next(&mut updates).await, None);
    assert!(
        client(&server)
            .without_live()
            .follow_decisions("SUB")
            .is_none()
    );
}
