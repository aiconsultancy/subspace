//! A stream that is opened again goes on from the last event. Nothing is read
//! then, and everything as before when the API cannot say what was missed.
use super::{
    Client, Hub, ListQuery, LiveStatus, Peer, Server, client,
    refresh::Shown,
    server::{after, payload, route},
    wait,
};
use crate::tests::{common_path, page};
use serde_json::{Value, json};
use std::{
    sync::{
        Arc, Mutex,
        atomic::{AtomicU16, Ordering},
    },
    time::Duration,
};

const ME: &str = "/api/v1/me";
const PROJECTS: &str = "/api/v1/projects";
const GROUPS: &str = "/api/v1/issues/groups";
const ACCESS: &str = "event: accessChanged\ndata: null\n";
const DIRECTORY: &str = "event: directoryChanged\ndata: null\n";
const NOTIFICATIONS: &str = "event: notificationsChanged\ndata: {\"total\":1,\"groups\":[]}\n";
const QUARTER: Duration = Duration::from_secs(900);

/// What the API says of the projects, and the status of the list.
struct Api {
    shown: Arc<Shown>,
    projects: Mutex<Vec<Value>>,
    list: AtomicU16,
}

fn project(key: &str, archived: bool) -> Value {
    json!({"id":key,"key":key,"name":key,"defaultStateId":"state-1",
        "archivedAt":archived.then_some("2026-11-18T12:00:00Z")})
}

struct Fixture {
    api: Arc<Api>,
    server: Server,
    client: Client,
    hub: Hub,
}

/// How often the person, the projects and the list were read, and anything.
type Reads = [usize; 4];

impl Fixture {
    /// A hub that shows an issue and its project's list, on a stream that is
    /// ready at the position `a.1`.
    fn live() -> (Self, Peer) {
        let api = Arc::new(Api {
            shown: Shown::new(),
            projects: Mutex::new(vec![project("SUB", false), project("OPS", false)]),
            list: AtomicU16::new(200),
        });
        let serving = api.clone();
        let server = Server::new(move |seen| match route(&seen.path) {
            ME => {
                let me = json!({"userId": "ada", "kind": "human", "displayName": "Ada Fixture"});
                (200, me.to_string())
            }
            PROJECTS => (200, page(serving.projects.lock().unwrap().clone(), None)),
            GROUPS => match serving.list.load(Ordering::SeqCst) {
                200 => serving.shown.answer(seen),
                failed => (failed, "{}".into()),
            },
            path if path.contains("/workflow-states") => {
                common_path("/api/v1/projects/SUB/workflow-states")
            }
            _ => serving.shown.answer(seen),
        });
        let client = client(&server);
        let hub = super::hub_of(client.clone());
        let fixture = Self {
            api,
            server,
            client,
            hub,
        };
        let mut peer = fixture.server.peer();
        assert_eq!(after(&peer), None);
        fixture.ready(&mut peer, "a.1", false);
        (fixture, peer)
    }

    /// Waits until what the stream asked for has been read.
    fn ready(&self, peer: &mut Peer, id: &str, resumed: bool) {
        peer.ready_at(id, resumed);
        wait(&self.hub, |now| now.live() == LiveStatus::Live);
        wait(&self.hub, |_| self.hub.caught_up_after_ready());
    }

    fn reads(&self) -> Reads {
        let of = |path| self.server.count("GET", path);
        [of(ME), of(PROJECTS), of(GROUPS), self.server.sent("GET")]
    }

    /// Ends the stream `peer` and opens the next one at `id`. Returns it, the
    /// position that it was asked to go on from, and what was read for it.
    /// The open issue is also read on the clock until the stream is ready.
    fn renew(&self, peer: Peer, id: &str, resumed: bool) -> (Peer, String, [usize; 3]) {
        peer.close();
        let mut next = self.server.peer();
        let after = after(&next).unwrap_or_default().to_owned();
        let before = self.reads();
        self.ready(&mut next, id, resumed);
        let now = self.reads();
        (next, after, [0, 1, 2].map(|part| now[part] - before[part]))
    }

    /// Waits until the hub has taken in everything that `peer` has sent.
    fn settle(&self, peer: &mut Peer, id: &str) {
        let heard = self.hub.inbox_hints();
        peer.at(id, NOTIFICATIONS);
        wait(&self.hub, |_| self.hub.inbox_hints() > heard);
        wait(&self.hub, |_| self.hub.idle());
    }
}

/// The person and the projects once, and the list with its two counts.
const ALL: [usize; 3] = [1, 1, 3];
const NOTHING: [usize; 3] = [0, 0, 0];

#[test]
fn a_renewal_that_resumes_reads_nothing_and_any_other_reads_everything() {
    let (fixture, mut peer) = Fixture::live();
    // What the person may not see moves the position too.
    peer.at("a.2", "");
    let hints = (fixture.hub.hints(), fixture.hub.inbox_hints());
    let read = fixture.hub.snapshot().updated_at();
    let (peer, after, reads) = fixture.renew(peer, "a.2", true);
    assert_eq!((after.as_str(), reads), ("a.2", NOTHING));
    // Once the stream is ready the clock reads nothing either.
    wait(&fixture.hub, |_| fixture.hub.idle());
    let quiet = fixture.reads();
    std::thread::sleep(Duration::from_millis(700));
    assert_eq!(fixture.reads(), quiet);
    assert_eq!((fixture.hub.hints(), fixture.hub.inbox_hints()), hints);
    let snapshot = fixture.hub.snapshot();
    assert!(
        snapshot.updated_at() > read,
        "the API has just confirmed it"
    );
    let issue = snapshot.issue().unwrap();
    assert!(issue.current_at() > issue.updated_at());

    // Another process of the API, or one that has started again.
    let (_, after, reads) = fixture.renew(peer, "b.1", false);
    assert_eq!((after.as_str(), reads), ("a.2", ALL));
    assert_eq!(fixture.hub.hints(), hints.0 + 1);
    fixture.hub.stop();
}

#[test]
fn what_has_no_event_is_read_a_quarter_of_an_hour_after_the_last_full_read() {
    let (fixture, peer) = Fixture::live();
    fixture
        .client
        .features
        .wait(QUARTER - Duration::from_secs(60));
    let (peer, _, reads) = fixture.renew(peer, "a.1", true);
    assert_eq!(reads, NOTHING);
    fixture.client.features.wait(Duration::from_secs(60));
    let (peer, _, reads) = fixture.renew(peer, "a.1", true);
    assert_eq!(reads, ALL);
    let (_, _, reads) = fixture.renew(peer, "a.1", true);
    assert_eq!(reads, NOTHING);
    fixture.hub.stop();
}

#[test]
fn a_hint_that_came_just_before_the_end_is_read_on_the_next_stream() {
    let (fixture, mut peer) = Fixture::live();
    let hint = payload("SUB-1", 2, "issue.changed");
    peer.at("a.2", &format!("event: issueChanged\ndata: {hint}\n"));
    let (_, after, [me, projects, list]) = fixture.renew(peer, "a.2", true);
    assert_eq!(after, "a.2", "it was taken in");
    assert_eq!([me, projects, list], [0, 0, 3]);
    fixture.hub.stop();
}

#[test]
fn a_read_that_failed_is_made_up_for_by_the_next_stream() {
    let (fixture, mut peer) = Fixture::live();
    fixture.api.list.store(503, Ordering::SeqCst);
    let before = fixture.reads()[2];
    let hint = payload("SUB-1", 2, "issue.changed");
    peer.at("a.2", &format!("event: issueChanged\ndata: {hint}\n"));
    wait(&fixture.hub, |_| fixture.reads()[2] > before);
    wait(&fixture.hub, |_| fixture.hub.idle());
    fixture.api.list.store(200, Ordering::SeqCst);
    let (peer, _, reads) = fixture.renew(peer, "a.2", true);
    assert_eq!(reads, ALL);
    assert_eq!(fixture.renew(peer, "a.2", true).2, NOTHING);
    fixture.hub.stop();
}

#[test]
fn a_project_that_is_added_starts_from_before_it_was_read() {
    let (fixture, mut peer) = Fixture::live();
    fixture.settle(&mut peer, "a.5");
    let before = fixture.reads();
    let query = ListQuery::default().project(Some("OPS"));
    fixture.hub.activate(query).unwrap();
    let mut both = fixture.server.peer();
    assert!(both.seen.path.contains("project=OPS&project=SUB"));
    assert_eq!(after(&both), Some("a.1,a.5"));
    fixture.ready(&mut both, "a.1", true);
    let now = fixture.reads();
    let read = [0, 1, 2].map(|part| now[part] - before[part]);
    assert_eq!(read, [0, 0, 3], "the list that was chosen, once");

    // The stream had only begun to send again what came after `a.1`.
    let (peer, from, _) = fixture.renew(both, "a.5", true);
    assert_eq!(from, "a.1");
    // Fewer projects need no more than the last one.
    fixture.hub.close_issue();
    let mut one = fixture.server.peer();
    assert!(!one.seen.path.contains("SUB"));
    assert_eq!(after(&one), Some("a.5"));
    drop(peer);
    fixture.ready(&mut one, "a.5", true);
    fixture.hub.stop();
}

#[test]
fn after_a_change_of_access_the_position_is_that_of_the_event() {
    let (fixture, mut peer) = Fixture::live();
    let before = fixture.reads();
    peer.at("a.2", ACCESS);
    // This comes while everything is read again, and may be missed by that.
    peer.at("a.3", NOTIFICATIONS);
    let mut next = fixture.server.own_or_any_peer();
    assert!(after(&next).unwrap().split(',').all(|id| id == "a.2"));
    fixture.ready(&mut next, "a.2", true);
    assert!(fixture.reads()[0] > before[0], "the change was read");
    fixture.hub.stop();
}

#[test]
fn what_the_stream_does_not_cover_is_read_with_each_one() {
    let (fixture, mut peer) = Fixture::live();
    *fixture.api.projects.lock().unwrap() = vec![project("SUB", true), project("OPS", false)];
    peer.at("a.2", DIRECTORY);
    // The open issue's project is archived, so that no stream can follow it.
    let mut own = fixture.server.own_peer();
    assert_eq!(after(&own), Some("a.2"));
    fixture.ready(&mut own, "a.2", true);
    own.close();
    let mut next = fixture.server.own_peer();
    let before = fixture.reads();
    fixture.ready(&mut next, "a.2", true);
    assert_eq!(fixture.reads()[0], before[0] + 1);
    fixture.hub.stop();
}

#[test]
fn the_features_are_asked_for_again_only_after_a_gap() {
    let (fixture, peer) = Fixture::live();
    let asks = || {
        let before = fixture.reads()[0];
        fixture.client.supports_document_comments().unwrap();
        fixture.reads()[0] - before
    };
    assert_eq!([asks(), asks()], [1, 0]);
    let (peer, _, _) = fixture.renew(peer, "a.1", true);
    assert_eq!(asks(), 0);
    peer.close();
    let mut next = fixture.server.peer();
    assert_eq!(asks(), 1, "nothing would tell of a change");
    fixture.ready(&mut next, "b.1", false);
    assert_eq!([asks(), asks()], [1, 0]);
    fixture.hub.stop();
}
