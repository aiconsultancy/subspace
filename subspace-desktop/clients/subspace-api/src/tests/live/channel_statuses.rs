//! Channel status announcements: the person's own stream, what it says of
//! itself on each API, and what a follower hears of a fleet and of a drop.
use serde_json::json;
use std::{
    sync::atomic::{AtomicBool, Ordering},
    time::Duration,
};

use super::server::{Server, after};
use super::{client, sse};
use crate::channel_status::{ChannelUpdate, ChannelUpdates};

pub(super) async fn next(updates: &mut ChannelUpdates) -> Option<ChannelUpdate> {
    tokio::time::timeout(Duration::from_secs(15), updates.next())
        .await
        .expect("no channel update arrived")
}

#[tokio::test(flavor = "multi_thread")]
async fn a_follower_hears_each_fleet_a_drop_and_the_stream_opening_again() {
    let server = Server::new(sse);
    let mut updates = client(&server).follow_channel_statuses().unwrap();
    let mut peer = server.own_peer();
    assert_eq!(peer.seen.path, "/api/v1/updates?badges=true");
    peer.announcing();
    assert_eq!(next(&mut updates).await, Some(ChannelUpdate::Announcing));
    peer.chunk(b"event: notificationsChanged\ndata: {\"total\":1,\"groups\":[]}\n\n");
    peer.chunk(b"event: channelStatusChanged\ndata: {\"fleetId\":\"aurora\",\"count\":2}\n\n");
    let changed = ChannelUpdate::Changed("aurora".into());
    assert_eq!(next(&mut updates).await, Some(changed));
    peer.chunk(b"event: accessChanged\ndata: null\n\n");
    assert_eq!(next(&mut updates).await, Some(ChannelUpdate::AccessChanged));
    peer.close();
    assert_eq!(next(&mut updates).await, Some(ChannelUpdate::Lost));
    server.own_peer().announcing();
    assert_eq!(next(&mut updates).await, Some(ChannelUpdate::Announcing));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_follower_that_goes_on_from_its_last_event_says_that_nothing_was_missed() {
    let server = Server::new(sse);
    let client = client(&server);
    let mut updates = client.follow_channel_statuses().unwrap();
    let mut peer = server.own_peer();
    peer.ready_at("a.1", false);
    assert_eq!(next(&mut updates).await, Some(ChannelUpdate::Announcing));
    let changed = "event: channelStatusChanged\ndata: {\"fleetId\":\"aurora\"}\n";
    peer.at("a.2", changed);
    let aurora = Some(ChannelUpdate::Changed("aurora".into()));
    assert_eq!(next(&mut updates).await, aurora);
    // The third one comes a quarter of an hour after the first.
    let quarter = Duration::from_secs(900);
    for (later, said) in [
        (Duration::ZERO, ChannelUpdate::Resumed),
        (quarter, ChannelUpdate::Announcing),
    ] {
        peer.close();
        assert_eq!(next(&mut updates).await, Some(ChannelUpdate::Lost));
        client.features.wait(later);
        peer = server.own_peer();
        assert_eq!(after(&peer), Some("a.2"));
        peer.ready_at("a.2", true);
        assert_eq!(next(&mut updates).await, Some(said));
    }
    peer.close();
    assert_eq!(next(&mut updates).await, Some(ChannelUpdate::Lost));
    server.own_peer().ready_at("b.1", false);
    assert_eq!(next(&mut updates).await, Some(ChannelUpdate::Announcing));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_refused_follower_asks_again_once_the_sign_in_may_be_renewed() {
    for refusal in [401, 403] {
        let refused = AtomicBool::new(false);
        let server = Server::new(move |seen| {
            if refused.swap(true, Ordering::SeqCst) {
                sse(seen)
            } else {
                (refusal, "{}".into())
            }
        });
        let mut updates = client(&server).follow_channel_statuses().unwrap();
        // The listener would wait five minutes after a follower that ended.
        let renewed = async { server.own_peer().announcing() };
        let (first, ()) = tokio::join!(next(&mut updates), renewed);
        assert_eq!(first, Some(ChannelUpdate::Announcing), "after {refusal}");
    }
}

#[test]
fn a_fleet_the_person_only_observes_is_not_announced() {
    let fleets = |role: &str| {
        json!({"items":[
            {"id":"aurora","name":"Aurora","role":"admiral","canMessage":true},
            {"id":"borealis","name":"Borealis","role":role,"canMessage":false},
        ]})
        .to_string()
    };
    let reply = fleets("observer");
    let server = Server::new(move |_| (200, reply.clone()));
    let announced = client(&server).announced_fleets().unwrap();
    assert_eq!(announced, ["aurora".to_owned()].into());
    assert_eq!(server.count("GET", "/api/v1/me/fleets"), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn an_api_without_announcements_never_claims_them() {
    let server = Server::new(sse);
    let mut updates = client(&server).follow_channel_statuses().unwrap();
    let mut peer = server.own_peer();
    peer.ready();
    peer.close();
    assert_eq!(next(&mut updates).await, Some(ChannelUpdate::Lost));

    // Outside scoped access such an API wants a project and refuses.
    let refusing = Server::new(|_| (400, "{}".into()));
    let mut updates = client(&refusing).follow_channel_statuses().unwrap();
    assert_eq!(next(&mut updates).await, None);
    let off = client(&refusing).without_live();
    assert!(off.follow_channel_statuses().is_none());
}
