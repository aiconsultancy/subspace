//! A stream that is opened again goes on from the last event. Nothing that it
//! tells of is read then, and everything as before when something may have been
//! missed.
mod beside;
mod reads;

use super::{
    Client, Hub, ListQuery, LiveStatus, Peer, Server, client,
    gate::Hold,
    refresh::Shown,
    server::{Seen, after, payload, route},
    wait,
};
use crate::tests::{common_path, page};
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};

const ME: &str = "/api/v1/me";
const PROJECTS: &str = "/api/v1/projects";
const GROUPS: &str = "/api/v1/issues/groups";
const ACCESS: &str = "event: accessChanged\ndata: null\n";
const DIRECTORY: &str = "event: directoryChanged\ndata: null\n";
const NOTIFICATIONS: &str = "event: notificationsChanged\ndata: {\"total\":1,\"groups\":[]}\n";

/// What the API says of the person and the projects, and the route that it
/// fails to answer.
struct Api {
    shown: Arc<Shown>,
    me: Mutex<Value>,
    projects: Mutex<Vec<Value>>,
    decisions: Mutex<Vec<Value>>,
    failing: Mutex<Option<(&'static str, u16, &'static str)>>,
    /// Keeps the next answer on its way to a request with this in it.
    hold: Mutex<Option<(&'static str, Hold)>>,
}

impl Api {
    fn answer(&self, seen: &Seen) -> (u16, String) {
        let path = route(&seen.path);
        match *self.failing.lock().unwrap() {
            Some((failing, status, body)) if failing == path => return (status, body.into()),
            _ => {}
        }
        match path {
            ME => (200, self.me.lock().unwrap().to_string()),
            "/api/v1/me/initiatives" => (200, page(vec![], None)),
            PROJECTS => (200, page(self.projects.lock().unwrap().clone(), None)),
            "/api/v1/decisions" => (200, page(self.decisions.lock().unwrap().clone(), None)),
            path if path.contains("/workflow-states") => {
                common_path("/api/v1/projects/SUB/workflow-states")
            }
            _ => self.shown.answer(seen),
        }
    }
}

fn project(key: &str, archived: bool) -> Value {
    json!({"id":key,"key":key,"name":key,"defaultStateId":"state-1",
        "archivedAt":archived.then_some("2026-11-18T12:00:00Z")})
}

fn person(id: &str, access: &str) -> Value {
    json!({"userId":id,"kind":"human","displayName":"Ada Fixture",
        "initiativeAccessMode":access,"accessStatus":"available"})
}

struct Fixture {
    api: Arc<Api>,
    server: Server,
    client: Client,
    hub: Hub,
}

/// How often the person, the projects and lists were read, and anything else.
type Reads = [usize; 4];

/// The person and the projects once, the list with its two counts, and the
/// three requests of the open issue.
const ALL: Reads = [1, 1, 3, 3];
/// What no stream tells of: the person's issues, which are in other projects
/// too, and what the open issue shows of others.
const RESUMED: Reads = [0, 0, 1, 1];

fn since(before: Reads, now: Reads) -> Reads {
    std::array::from_fn(|part| now[part] - before[part])
}

impl Fixture {
    /// A hub that shows an issue and its project's list to somebody with this
    /// `access`, on a stream that is ready at the position `a.1`.
    fn live(access: &str) -> (Self, Peer) {
        let api = Arc::new(Api {
            shown: Shown::new(),
            me: Mutex::new(person("ada", access)),
            projects: Mutex::new(vec![project("SUB", false), project("OPS", false)]),
            decisions: Mutex::default(),
            failing: Mutex::default(),
            hold: Mutex::default(),
        });
        let serving = api.clone();
        let server = Server::new(move |seen| {
            let answer = serving.answer(seen);
            // In one statement, so that other requests are answered meanwhile.
            let held = serving
                .hold
                .lock()
                .unwrap()
                .take_if(|(part, _)| seen.path.contains(*part));
            if let Some((_, hold)) = held {
                hold.pass();
            }
            answer
        });
        let client = client(&server);
        let hub = super::hub_of(client.clone());
        let fixture = Self {
            api,
            server,
            client,
            hub,
        };
        fixture.hub.stop_clock();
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
        let parts = [of(ME), of(PROJECTS), of(GROUPS)];
        let streams = of(super::UPDATES);
        let rest = self.server.sent("GET") - streams - parts.iter().sum::<usize>();
        [parts[0], parts[1], parts[2], rest]
    }

    /// The next stream ready at `id`, the position that it was asked to go on
    /// from, and every read that was made for it.
    fn next(&self, id: &str, resumed: bool) -> (Peer, Option<String>, Reads) {
        let mut next = self.server.own_or_any_peer();
        let before = self.reads();
        self.ready(&mut next, id, resumed);
        let reads = since(before, self.reads());
        let after = after(&next).map(str::to_owned);
        (next, after, reads)
    }

    /// The same after the end of the stream `peer`.
    fn renew(&self, peer: Peer, id: &str, resumed: bool) -> (Peer, Option<String>, Reads) {
        peer.close();
        self.next(id, resumed)
    }

    /// Waits until the hub has taken in everything that `peer` has sent.
    fn settle(&self, peer: &mut Peer, id: &str) {
        let heard = self.hub.inbox_hints();
        peer.at(id, NOTIFICATIONS);
        wait(&self.hub, |_| self.hub.inbox_hints() > heard);
        wait(&self.hub, |_| self.hub.idle());
    }

    /// What the responder to other Spaces follows. They ask again, and Channels
    /// for every fleet, when it moves.
    fn told(&self) -> [u64; 3] {
        let hub = &self.hub;
        [
            hub.reference_version(),
            hub.hints(),
            hub.directory_changes(),
        ]
    }
}

#[test]
fn a_renewal_that_resumes_reads_what_nothing_tells_and_any_other_reads_everything() {
    let (fixture, mut peer) = Fixture::live("organisation");
    // What the person may not see moves the position too.
    peer.at("a.2", "");
    let (told, inbox) = (fixture.told(), fixture.hub.inbox_hints());
    let read = fixture.hub.snapshot().updated_at();
    let (peer, after, reads) = fixture.renew(peer, "a.2", true);
    assert_eq!((after.as_deref(), reads), (Some("a.2"), RESUMED));
    assert_eq!((fixture.told(), fixture.hub.inbox_hints()), (told, inbox));
    assert!(
        fixture.hub.snapshot().updated_at() > read,
        "the API has just confirmed the list"
    );

    // Another process of the API, or one that has started again.
    let (_, after, reads) = fixture.renew(peer, "b.1", false);
    assert_eq!((after.as_deref(), reads), (Some("a.2"), ALL));
    assert_eq!(fixture.told(), [told[0], told[1] + 1, told[2] + 1]);
    fixture.hub.stop();
}

#[test]
fn a_hint_that_came_just_before_the_end_is_read_on_the_next_stream() {
    let (fixture, mut peer) = Fixture::live("organisation");
    fixture.hub.hold_hints(true);
    let (before, heard) = (fixture.reads(), fixture.hub.hints());
    let hint = payload("SUB-1", 2, "issue.changed");
    peer.at("a.2", &format!("event: issueChanged\ndata: {hint}\n"));
    wait(&fixture.hub, |_| fixture.hub.hints() > heard);
    peer.close();
    let mut next = fixture.server.peer();
    assert_eq!(after(&next), Some("a.2"), "it was taken in");
    assert_eq!(since(before, fixture.reads()), [0; 4]);
    next.ready_at("a.2", true);
    wait(&fixture.hub, |now| now.live() == LiveStatus::Live);
    fixture.hub.hold_hints(false);
    wait(&fixture.hub, |_| fixture.hub.caught_up_after_ready());
    let both = [0, 0, ALL[2] + RESUMED[2], ALL[3] + RESUMED[3]];
    assert_eq!(since(before, fixture.reads()), both);
    fixture.hub.stop();
}

#[test]
fn a_read_that_failed_or_broke_off_is_made_up_for_by_the_next_stream() {
    for failure in [(GROUPS, 503, "{}"), (GROUPS, 200, "{\"groupBy\":")] {
        let (fixture, mut peer) = Fixture::live("organisation");
        *fixture.api.failing.lock().unwrap() = Some(failure);
        let before = fixture.reads()[2];
        let hint = payload("SUB-1", 2, "issue.changed");
        peer.at("a.2", &format!("event: issueChanged\ndata: {hint}\n"));
        wait(&fixture.hub, |_| fixture.reads()[2] > before);
        wait(&fixture.hub, |_| fixture.hub.idle());
        *fixture.api.failing.lock().unwrap() = None;
        let (peer, _, reads) = fixture.renew(peer, "a.2", true);
        assert_eq!(reads, ALL, "{failure:?}");
        assert_eq!(fixture.renew(peer, "a.2", true).2, RESUMED);
        fixture.hub.stop();
    }
}

#[test]
fn a_project_that_is_added_is_read_however_far_the_last_stream_was() {
    let (fixture, mut peer) = Fixture::live("organisation");
    fixture.settle(&mut peer, "a.5");
    let show = |project| {
        let query = ListQuery::default().project(project);
        fixture.hub.activate(query).unwrap();
        wait(&fixture.hub, |now| !now.list_loading());
        wait(&fixture.hub, |_| fixture.hub.idle());
    };
    show(None);
    // The access that is known is compared all the same.
    let (both, after, reads) = fixture.next("a.5", false);
    assert!(both.seen.path.contains("project=OPS&project=SUB"));
    assert_eq!((after.as_deref(), reads), (Some(",a.5"), ALL));
    let (both, after, reads) = fixture.renew(both, "a.6", true);
    // All projects are followed, so that the person's issues are told.
    assert_eq!((after.as_deref(), reads), (Some("a.5"), [0, 0, 0, 1]));

    // Fewer projects need no more than the last one, which then says nothing
    // of the others.
    show(Some("SUB"));
    let (one, after, reads) = fixture.next("a.6", true);
    assert!(!one.seen.path.contains("OPS"));
    assert_eq!((after.as_deref(), reads), (Some("a.6"), RESUMED));
    show(None);
    let (_, after, _) = fixture.next("a.6", false);
    assert_eq!(after.as_deref(), Some(",a.6"));
    drop((both, one));
    fixture.hub.stop();
}

#[test]
fn after_a_change_of_access_or_account_the_stream_starts_afresh() {
    let (fixture, mut peer) = Fixture::live("organisation");
    let before = fixture.reads();
    peer.at("a.2", ACCESS);
    let mut peer = fixture.server.peer();
    assert_eq!(after(&peer), None);
    fixture.ready(&mut peer, "a.2", false);
    assert!(fixture.reads()[0] > before[0], "the change was read");

    *fixture.api.me.lock().unwrap() = person("grace", "organisation");
    fixture.hub.reload_projects().unwrap();
    let next = fixture.server.peer();
    assert_eq!(after(&next), None, "these events were another person's");
    fixture.hub.stop();
}

#[test]
fn access_that_was_taken_and_given_back_while_no_stream_was_open_is_read() {
    let (fixture, peer) = Fixture::live("scoped");
    let projects = std::mem::take(&mut *fixture.api.projects.lock().unwrap());
    peer.close();
    let waiting = fixture.server.peer();
    fixture.hub.recheck_access_for_test();
    wait(&fixture.hub, |now| {
        now.projects().is_empty() && now.issue().is_some_and(|issue| issue.detail().is_some())
    });
    *fixture.api.projects.lock().unwrap() = projects;
    // To the API, which sees the same access as at `a.1`, nothing happened.
    let mut next = fixture.server.peer();
    assert_eq!((after(&waiting), after(&next)), (Some("a.1"), None));
    next.ready_at("a.1", false);
    wait(&fixture.hub, |now| now.projects().len() == 2);
    fixture.hub.stop();
}

#[test]
fn what_the_stream_does_not_cover_is_read_with_each_one() {
    let (fixture, mut peer) = Fixture::live("organisation");
    *fixture.api.projects.lock().unwrap() = vec![project("SUB", true), project("OPS", false)];
    peer.at("a.2", DIRECTORY);
    // The open issue's project is archived, so that no stream can follow it.
    let (own, after, reads) = fixture.next("a.2", true);
    assert!(!own.seen.path.contains("project="));
    assert_eq!((after.as_deref(), reads), (Some("a.2"), ALL));
    assert_eq!(fixture.renew(own, "a.2", true).2, ALL);
    fixture.hub.stop();
}

#[test]
fn the_features_are_asked_for_again_only_after_a_gap() {
    let (fixture, peer) = Fixture::live("organisation");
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
