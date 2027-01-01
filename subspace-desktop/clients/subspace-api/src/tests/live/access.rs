//! Until Issues follows a project the hub waits to be told that access
//! changed, and asks on a clock only where the API cannot tell.
use super::{UPDATES, client, gate::Gate, server::Server, server::route, sse};
use crate::{
    hub::{Hub, LiveStatus},
    tests::wait,
};
use serde_json::json;
use std::{
    sync::atomic::{AtomicUsize, Ordering},
    time::Duration,
};

const ME: &str = "/api/v1/me";
const NOTIFICATIONS: &[u8] = b"event: notificationsChanged\ndata: {\"total\":1,\"groups\":[]}\n\n";
const DOCUMENT: &str = "event: documentChanged\ndata: {\"documentId\":\"document\",\"action\":\"revision.created\"}\n\n";

/// An API whose access can be asked for again, with `updates` as the status
/// of its stream.
fn served(updates: u16) -> Server {
    Server::new(move |seen| match route(&seen.path) {
        ME => {
            let me = json!({"userId":"fixture","displayName":"Fixture","kind":"human",
                "features":["initiativeMembershipRoles"]});
            (200, me.to_string())
        }
        UPDATES if updates != 200 => (updates, "{}".into()),
        UPDATES => sse(seen),
        _ => crate::tests::common_path(&seen.path),
    })
}

#[test]
fn before_issues_opens_access_is_read_when_it_changes_and_not_on_a_clock() {
    let server = served(200);
    let hub = Hub::from_client(client(&server), "Subspace API");
    let mut peer = server.own_peer();
    peer.announcing();
    // The stream that opened has read the access again.
    wait(&hub, |_| hub.caught_up_after_ready());
    let before = server.count("GET", ME);
    // The clock of the tests would ask five times in this time.
    std::thread::sleep(Duration::from_millis(1500));
    assert_eq!(server.count("GET", ME), before);
    assert_eq!(server.count("GET", UPDATES), 1);

    peer.chunk(b"event: accessChanged\ndata: null\n\n");
    wait(&hub, |_| server.count("GET", ME) > before);
    hub.stop();
}

#[test]
fn the_persons_own_stream_tells_the_inbox_alone() {
    let server = served(200);
    let hub = Hub::from_client(client(&server), "Subspace API");
    let mut peer = server.own_peer();
    let before = (hub.inbox_hints(), hub.hints());
    peer.announcing();
    // A notification may have come while no stream was open.
    wait(&hub, |_| hub.inbox_hints() == before.0 + 1);
    peer.chunk(NOTIFICATIONS);
    wait(&hub, |_| hub.inbox_hints() == before.0 + 2);
    // Every document that the person may read changes here. What brings a
    // notification says so itself.
    let epoch = hub.scope_epoch();
    peer.chunk(DOCUMENT.as_bytes());
    peer.chunk(b"event: accessChanged\ndata: null\n\n");
    wait(&hub, |_| hub.scope_epoch() != epoch);
    assert_eq!(hub.inbox_hints(), before.0 + 2);
    assert_eq!(hub.hints(), before.1, "nothing that others follow changed");
    hub.stop();
}

#[test]
fn an_older_api_tells_the_inbox_by_the_documents_that_change() {
    let server = served(200);
    let hub = Hub::from_client(client(&server), "Subspace API");
    let mut peer = server.own_peer();
    let before = hub.inbox_hints();
    peer.ready();
    peer.chunk(DOCUMENT.as_bytes());
    wait(&hub, |_| hub.inbox_hints() == before + 2);
    hub.stop();
}

#[test]
fn each_stream_that_opens_reads_the_access_whatever_the_profile_held_names() {
    // This profile is from a server too old to name roles.
    let server = Server::new(|seen| match route(&seen.path) {
        UPDATES => sse(seen),
        _ => crate::tests::common_path(&seen.path),
    });
    let hub = Hub::from_client(client(&server), "Subspace API");
    let read = |times: usize| {
        wait(&hub, |_| server.count("GET", ME) == times);
        wait(&hub, |_| server.count("GET", "/api/v1/projects") == times);
    };
    let mut first = server.own_peer();
    read(1);
    first.ready();
    read(2);
    first.close();
    let mut second = server.own_peer();
    second.ready();
    read(3);
    hub.stop();
}

#[test]
fn a_gateway_that_fails_for_a_moment_does_not_turn_live_updates_off() {
    let asked = AtomicUsize::new(0);
    let server = Server::new(move |seen| match route(&seen.path) {
        UPDATES if asked.fetch_add(1, Ordering::SeqCst) == 0 => (502, String::new()),
        UPDATES => sse(seen),
        _ => crate::tests::common_path(&seen.path),
    });
    let hub = Hub::from_client(client(&server), "Subspace API");
    let mut peer = server.own_peer();
    peer.announcing();
    wait(&hub, |snapshot| snapshot.live() == LiveStatus::Live);
    hub.stop();
}

#[test]
fn a_stream_that_opens_during_a_read_of_the_access_has_it_read_once_more() {
    let (gate, hold) = Gate::new();
    let asked = AtomicUsize::new(0);
    let server = Server::new(move |seen| match route(&seen.path) {
        UPDATES => sse(seen),
        ME => {
            // Start-up asks first, and the first stream after it.
            let old = asked.fetch_add(1, Ordering::SeqCst) == 1;
            if old {
                hold.pass();
            }
            crate::tests::common_path(&seen.path)
        }
        _ => crate::tests::common_path(&seen.path),
    });
    let hub = Hub::from_client(client(&server), "Subspace API");
    let mut first = server.own_peer();
    first.ready();
    gate.holds(1);
    // The access changes now, while no stream is open to tell of it.
    first.close();
    let mut second = server.own_peer();
    let opened = hub.inbox_hints();
    second.ready();
    // The stream asks for the access before it takes in what it is told next.
    second.chunk(NOTIFICATIONS);
    wait(&hub, |_| hub.inbox_hints() == opened + 2);
    assert_eq!(server.count("GET", ME), 2);
    drop(gate);
    wait(&hub, |_| server.count("GET", ME) == 3);
    hub.stop();
}

#[test]
fn an_api_that_cannot_tell_is_asked_on_the_clock_and_for_its_stream_once() {
    for refusal in [400, 404] {
        let server = served(refusal);
        let hub = Hub::from_client(client(&server), "Subspace API");
        wait(&hub, |_| {
            server.count("GET", UPDATES) == 1 && server.count("GET", ME) >= 5
        });
        assert_eq!(server.count("GET", UPDATES), 1);
        hub.stop();
    }
}
