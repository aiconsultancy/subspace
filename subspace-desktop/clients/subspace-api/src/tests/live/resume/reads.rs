//! Reads that overtake each other, and one that fails between two streams.
use super::{ALL, DIRECTORY, Fixture, PROJECTS, after, payload, project, since, wait};
use crate::tests::live::gate::Gate;
use std::sync::atomic::Ordering;

#[test]
fn an_older_count_of_the_persons_issues_never_replaces_a_newer_one() {
    let (fixture, peer) = Fixture::live("organisation");
    let mine = |count| fixture.api.shown.mine.store(count, Ordering::SeqCst);
    let (gate, hold) = Gate::new();
    *fixture.api.hold.lock().unwrap() = Some(hold);
    mine(1);
    peer.close();
    let mut next = fixture.server.peer();
    next.ready_at("a.1", true);
    gate.holds(1);
    mine(2);
    let hint = payload("SUB-1", 2, "issue.changed");
    next.at("a.2", &format!("event: issueChanged\ndata: {hint}\n"));
    wait(&fixture.hub, |now| now.my_issues_count() == Some(2));
    drop(gate);
    wait(&fixture.hub, |_| fixture.hub.idle());
    assert_eq!(fixture.hub.snapshot().my_issues_count(), Some(2));
    fixture.hub.stop();
}

#[test]
fn a_directory_that_could_not_be_read_is_there_after_the_next_stream() {
    let (fixture, mut peer) = Fixture::live("organisation");
    let (before, told) = (fixture.reads(), fixture.told());
    fixture
        .api
        .projects
        .lock()
        .unwrap()
        .push(project("NEW", false));
    *fixture.api.failing.lock().unwrap() = Some((PROJECTS, 503, "{}"));
    peer.at("a.2", DIRECTORY);
    wait(&fixture.hub, |_| fixture.reads()[1] > before[1]);
    peer.close();
    let mut next = fixture.server.peer();
    assert_eq!(after(&next), Some("a.2"));
    *fixture.api.failing.lock().unwrap() = None;
    let before = fixture.reads();
    fixture.ready(&mut next, "a.2", true);
    wait(&fixture.hub, |now| now.projects().len() == 3);
    let [_, _, lists, issue] = since(before, fixture.reads());
    assert_eq!([lists, issue], ALL[2..], "it read everything");
    let now = fixture.told();
    assert!(now[0] > told[0], "the other Spaces know the new key");
    assert_eq!(now[2], told[2] + 2, "and ask for the fleets again");
    fixture.hub.stop();
}
