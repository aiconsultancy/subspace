//! Until Issues follows a project the hub waits to be told that access
//! changed, and asks on a clock only where the API cannot tell.
use super::{UPDATES, client, server::Server, server::route, sse};
use crate::{
    hub::{Hub, LiveStatus},
    tests::wait,
};
use serde_json::json;
use std::time::Duration;

const ME: &str = "/api/v1/me";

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
    let hints = hub.hints();
    peer.announcing();
    wait(&hub, |snapshot| snapshot.live() == LiveStatus::Live);
    let before = server.count("GET", ME);
    // The clock of the tests would ask five times in this time.
    std::thread::sleep(Duration::from_millis(1500));
    let settled = server.count("GET", ME);
    assert!(settled <= before + 1, "only what changed before the stream");
    assert_eq!(server.count("GET", UPDATES), 1);
    assert_eq!(hub.hints(), hints, "nothing that others follow has changed");

    peer.chunk(b"event: accessChanged\ndata: null\n\n");
    wait(&hub, |_| server.count("GET", ME) > settled);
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
