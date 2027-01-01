use std::time::Duration;

use serde_json::json;

use super::{JWT, Seen, Server, UPDATES, client, route, sse};
use crate::{
    Client,
    documents::{DocumentUpdate, DocumentUpdates},
};

const ORG: &str = "00000000-0000-4000-8000-000000000001";
const DOCUMENT: &str = "00000000-0000-4000-8000-000000000003";
const COMMENT: &str = "00000000-0000-4000-8000-000000000011";

fn api(features: &[&str]) -> impl Fn(&Seen) -> (u16, String) + Send + Sync + 'static {
    let identity = json!({"userId":"reader","kind":"human","displayName":"Example Reader","features":features}).to_string();
    let capabilities = json!({"features":features}).to_string();
    move |seen| match route(&seen.path) {
        UPDATES if seen.path.contains("?project=") => sse(seen),
        UPDATES => (
            400,
            json!({"message":"Supply at least one project."}).to_string(),
        ),
        "/api/v1/me" => (200, identity.clone()),
        path if path == format!("/api/v1/orgs/{ORG}/desktop/capabilities") => {
            (200, capabilities.clone())
        }
        _ => (404, "{}".into()),
    }
}

fn nett(server: &Server) -> Client {
    Client::nett_loopback(
        &format!("{}/api", server.base),
        Some(ORG),
        Some(subspace_framework::core::Secret::new(JWT)),
    )
    .unwrap()
}

fn hint(peer: &mut super::Peer, action: &str, comment: Option<&str>) {
    let data =
        json!({"documentId":DOCUMENT, "commentId":comment, "action":action, "actorType":"human"});
    peer.chunk(format!("event: documentChanged\ndata: {data}\n\n").as_bytes());
}

async fn next(updates: &mut DocumentUpdates) -> DocumentUpdate {
    tokio::time::timeout(Duration::from_secs(15), updates.next())
        .await
        .expect("no document update arrived")
        .expect("document stream closed")
}

#[tokio::test(flavor = "multi_thread")]
async fn comments_and_revisions_invalidate_the_right_reads_on_both_services() {
    for make in [client, nett] {
        let server = Server::new(api(&["documentComments", "documentNesting", "updates"]));
        let mut updates = make(&server)
            .follow_document_updates("SUB")
            .unwrap()
            .unwrap();
        let mut peer = server.peer();
        assert_eq!(peer.seen.path, "/api/v1/updates?project=SUB");
        peer.ready();
        // It was first read before the stream opened, and may have changed since.
        assert_eq!(next(&mut updates).await, DocumentUpdate::Opened);
        peer.changed("SUB-1", 2);
        for action in [
            "comment.created",
            "comment.edited",
            "comment.deleted",
            "comment.resolved",
        ] {
            hint(&mut peer, action, Some(COMMENT));
            let DocumentUpdate::Changed(event) = next(&mut updates).await else {
                panic!("expected a comment invalidation");
            };
            assert_eq!(event.document_id, DOCUMENT);
            assert!(event.touches_comments());
            assert!(!event.touches_document_and_pages());
        }
        hint(&mut peer, "revision.created", None);
        let DocumentUpdate::Changed(event) = next(&mut updates).await else {
            panic!("expected a revision invalidation");
        };
        assert_eq!(event.document_id, DOCUMENT);
        assert!(event.touches_document_and_pages());
        assert!(!event.touches_comments());
        peer.chunk(b"event: accessChanged\ndata: null\n\n");
        assert_eq!(next(&mut updates).await, DocumentUpdate::AccessChanged);
        peer.close();
        server.peer().ready();
        assert_eq!(next(&mut updates).await, DocumentUpdate::Opened);
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn any_readable_project_opens_the_stream_for_document_changes() {
    let server = Server::new(api(&["documentNesting"]));
    let mut updates = client(&server)
        .follow_document_updates("OPS")
        .unwrap()
        .unwrap();
    let mut peer = server.peer();
    assert_eq!(peer.seen.path, "/api/v1/updates?project=OPS");
    peer.ready();
    assert_eq!(next(&mut updates).await, DocumentUpdate::Opened);
    hint(&mut peer, "page.moved", None);
    let DocumentUpdate::Changed(event) = next(&mut updates).await else {
        panic!("expected a document invalidation");
    };
    assert!(event.touches_document_and_pages());
}

#[test]
fn older_servers_and_a_disabled_stream_leave_the_follower_off() {
    for make in [client, nett] {
        let server = Server::new(api(&["updates"]));
        assert!(
            make(&server)
                .follow_document_updates("SUB")
                .unwrap()
                .is_none()
        );
        assert_eq!(server.count("GET", UPDATES), 0);
        let server = Server::new(api(&["documentComments", "updates"]));
        assert!(
            make(&server)
                .without_live()
                .follow_document_updates("SUB")
                .unwrap()
                .is_none()
        );
        assert_eq!(server.count("GET", UPDATES), 0);
    }
}
