//! Decision hints: the typed record, and the follower that forwards them,
//! opens the stream again after a drop and stops when refused.
use std::time::Duration;

use super::server::Server;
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
async fn the_follower_forwards_hints_and_resumes_after_a_drop() {
    let server = Server::new(sse);
    let projects = ["OPS", "SUB"].map(String::from);
    let mut updates = client(&server).follow_decisions(projects.into()).unwrap();
    let mut peer = server.peer();
    assert_eq!(peer.seen.path, "/api/v1/updates?project=OPS&project=SUB");
    peer.ready();
    assert_eq!(next(&mut updates).await, Some(DecisionUpdate::Opened));
    peer.changed("SUB-1", 2);
    peer.decision_hint(HINT);
    let Some(DecisionUpdate::Changed(hint)) = next(&mut updates).await else {
        panic!("expected the hint");
    };
    assert_eq!(hint.identifier, "D-0042");
    peer.chunk(b"event: accessChanged\ndata: null\n\n");
    assert_eq!(
        next(&mut updates).await,
        Some(DecisionUpdate::AccessChanged)
    );
    peer.close();
    assert_eq!(next(&mut updates).await, Some(DecisionUpdate::Lost));
    let mut again = server.peer();
    again.ready();
    assert_eq!(next(&mut updates).await, Some(DecisionUpdate::Resumed));
}

#[tokio::test(flavor = "multi_thread")]
async fn the_follower_stops_when_the_stream_is_refused() {
    let server = Server::new(|_| (404, "{}".into()));
    let projects = || ["SUB".to_owned()].into();
    let mut updates = client(&server).follow_decisions(projects()).unwrap();
    assert_eq!(next(&mut updates).await, None);
    let off = client(&server).without_live();
    assert!(off.follow_decisions(projects()).is_none());
}
