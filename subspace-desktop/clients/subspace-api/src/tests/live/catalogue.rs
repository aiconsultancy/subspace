//! The live subscription recovers when its project catalogue becomes stale.
use super::{DETAIL, UPDATES, api, client, gate::Gate, server::route};
use crate::{
    ListQuery,
    hub::{Hub, HubStatus, LiveStatus},
    tests::{page, wait},
};
use serde_json::json;
use std::sync::{
    Arc,
    atomic::{AtomicBool, AtomicI64, Ordering},
};

const STATES: &str = "/api/v1/projects/SUB/workflow-states";
const PROJECTS: &str = "/api/v1/projects";

fn projects(archived: bool) -> (u16, String) {
    let archived_at = archived.then_some("2026-11-18T12:00:00Z");
    (
        200,
        page(
            vec![
                json!({"id":"project-1","key":"SUB","name":"Active","defaultStateId":"state-1"}),
                json!({"id":"project-2","key":"OLD","name":"Old","defaultStateId":"state-2",
                    "archivedAt":archived_at}),
            ],
            None,
        ),
    )
}

#[test]
fn an_sse_404_refreshes_an_archived_project_and_recovers_the_remaining_stream() {
    let archived = Arc::new(AtomicBool::new(false));
    let serving = archived.clone();
    let rest = api(Arc::new(AtomicI64::new(1)));
    let server = super::Server::new(move |seen| {
        let archived = serving.load(Ordering::SeqCst);
        match route(&seen.path) {
            PROJECTS => projects(archived),
            UPDATES if archived && seen.path.contains("project=OLD") => (404, "{}".into()),
            _ => rest(seen),
        }
    });
    let hub = Hub::from_client(client(&server), "Subspace API");
    hub.activate(ListQuery::default()).unwrap();
    hub.open_issue("SUB-1", crate::PROFILE_ID).unwrap();
    let initial = wait(&hub, |snapshot| {
        snapshot.list().is_some()
            && snapshot
                .issue()
                .is_some_and(|issue| issue.detail().is_some())
    });
    let mut first = server.peer();
    assert_eq!(
        first.seen.path,
        "/api/v1/updates?project=OLD&project=SUB&badges=true"
    );
    super::ready_and_caught_up(&hub, &mut first);
    let live = hub.snapshot();
    assert_ne!(live.list_id(), initial.list_id(), "read again when ready");
    // So was the access, by the stream that opened.
    assert_eq!(server.count("GET", PROJECTS), 2);

    archived.store(true, Ordering::SeqCst);
    first.close();
    let mut corrected = server.peer();
    assert_eq!(
        corrected.seen.path,
        "/api/v1/updates?project=SUB&badges=true"
    );
    let refreshed = hub.snapshot();
    let projects = refreshed.projects();
    assert_eq!(
        projects[0].states[0].id, "state-1",
        "cached states retained"
    );
    assert!(projects[1].archived_at.is_some());
    assert_eq!(refreshed.list_id(), live.list_id(), "no list replacement");
    assert!(refreshed.issue().unwrap().detail().is_some());
    assert_eq!(server.count("GET", "/api/v1/me"), 2, "no identity reload");
    assert_eq!(server.count("GET", PROJECTS), 3, "one catalogue refresh");
    assert!(server.count("GET", DETAIL) >= 1);
    corrected.ready();
    wait(&hub, |snapshot| snapshot.live() == LiveStatus::Live);
    hub.stop();
}

#[test]
fn a_changed_directory_reads_the_projects_and_keeps_what_the_person_is_writing() {
    let added = Arc::new(AtomicBool::new(false));
    let serving = added.clone();
    let rest = api(Arc::new(AtomicI64::new(1)));
    let server = super::Server::new(move |seen| match route(&seen.path) {
        "/api/v1/me" => {
            let me = json!({"userId":"fixture","displayName":"Fixture","kind":"human",
                "features":["initiativeMembershipRoles"]});
            (200, me.to_string())
        }
        PROJECTS if serving.load(Ordering::SeqCst) => projects(false),
        _ => rest(seen),
    });
    let hub = super::hub(&server);
    let mut peer = server.peer();
    super::ready_and_caught_up(&hub, &mut peer);
    let held = (hub.issue_write_scope().unwrap(), hub.scope_epoch());
    let before = (server.count("GET", PROJECTS), server.sent("GET"));
    let told = hub.reference_version();

    added.store(true, Ordering::SeqCst);
    peer.chunk(b"event: directoryChanged\ndata: null\n\n");
    wait(&hub, |snapshot| snapshot.projects().len() == 2);
    wait(&hub, |_| hub.idle());
    let after = (server.count("GET", PROJECTS), server.sent("GET"));
    assert_eq!(after, (before.0 + 1, before.1 + 2), "and who they are");
    assert!((hub.issue_write_scope().unwrap(), hub.scope_epoch()) == held);
    assert_eq!(hub.directory_changes(), 1);
    assert!(hub.reference_version() > told, "others know its key now");
    // The same change found by a stream that reads everything.
    added.store(false, Ordering::SeqCst);
    hub.recheck_access_for_test();
    wait(&hub, |snapshot| snapshot.projects().len() == 1);
    assert!((hub.issue_write_scope().unwrap(), hub.scope_epoch()) == held);
    hub.stop();
}

#[test]
fn a_new_default_state_leaves_the_choices_until_the_list_read_that_brings_it() {
    let default = Arc::new(AtomicI64::new(1));
    let serving = default.clone();
    let rest = api(Arc::new(AtomicI64::new(1)));
    let server = super::Server::new(move |seen| {
        let now = serving.load(Ordering::SeqCst);
        match route(&seen.path) {
            PROJECTS => {
                let project = json!({"id":"project-1","key":"SUB","name":"Fixture project",
                    "defaultStateId":format!("state-{now}")});
                (200, page(vec![project], None))
            }
            STATES => {
                let state = |id: i64| {
                    json!({"id":format!("state-{id}"),"projectId":"project-1","name":"State",
                        "type":"started","position":id,"isDefault":id == now})
                };
                (200, page((1..=now).map(state).collect(), None))
            }
            _ => rest(seen),
        }
    });
    let hub = super::hub(&server);
    let mut peer = server.peer();
    super::ready_and_caught_up(&hub, &mut peer);
    let choices = || hub.snapshot().projects()[0].states.len();
    // The default, and then the choices and the reads of them until the list
    // was read again. The list and the open issue both asked for them at first.
    let asked = server.count("GET", STATES);
    for (now, held, read, reads) in [(2, 1, 2, 1), (1, 2, 2, 1)] {
        default.store(now, Ordering::SeqCst);
        hub.recheck_access_for_test();
        let id = format!("state-{now}");
        wait(&hub, |now| now.projects()[0].default_state_id == id);
        assert_eq!(choices(), held);
        let lists = server.count("GET", super::GROUPS);
        peer.changed("SUB-1", 2);
        wait(&hub, |_| server.count("GET", super::GROUPS) >= lists + 3);
        wait(&hub, |_| hub.idle());
        let asked = server.count("GET", STATES) - asked;
        assert_eq!((choices(), asked), (read, reads));
    }
    hub.stop();
}

#[test]
fn the_rows_do_not_wait_for_the_choices_of_a_workflow_that_cannot_be_read() {
    let (gate, hold) = Gate::new();
    let failing = Arc::new(AtomicBool::new(false));
    let serving = failing.clone();
    let version = Arc::new(AtomicI64::new(1));
    let rest = api(version.clone());
    let server = super::Server::new(move |seen| match route(&seen.path) {
        STATES if serving.load(Ordering::SeqCst) => {
            hold.pass();
            (503, "{}".into())
        }
        PROJECTS if serving.load(Ordering::SeqCst) => {
            let project = json!({"id":"project-1","key":"SUB","name":"Fixture project",
                "defaultStateId":"state-9"});
            (200, page(vec![project], None))
        }
        _ => rest(seen),
    });
    let hub = super::hub(&server);
    let mut peer = server.peer();
    super::ready_and_caught_up(&hub, &mut peer);
    failing.store(true, Ordering::SeqCst);
    hub.recheck_access_for_test();
    wait(&hub, |now| now.projects()[0].default_state_id == "state-9");
    version.store(2, Ordering::SeqCst);
    peer.changed("SUB-1", 2);
    let row = |now: &crate::hub::HubSnapshot| now.list().unwrap().groups[0].items[0].fields.version;
    wait(&hub, |now| row(now) == 2);
    gate.holds(1);
    drop(gate);
    wait(&hub, |_| hub.idle());
    assert_eq!(hub.snapshot().projects()[0].states.len(), 1, "as they were");
    hub.stop();
}

#[test]
fn scoped_catalogue_recovers_after_a_transient_identity_failure() {
    let unavailable = Arc::new(AtomicBool::new(false));
    let serving = unavailable.clone();
    let rest = api(Arc::new(AtomicI64::new(1)));
    let server = super::Server::new(move |seen| match route(&seen.path) {
        "/api/v1/me" if serving.load(Ordering::SeqCst) => (503, "{}".into()),
        "/api/v1/me" => (
            200,
            json!({
                "userId":"fixture","displayName":"Fixture","kind":"human",
                "initiativeAccessMode":"scoped","accessStatus":"available"
            })
            .to_string(),
        ),
        "/api/v1/me/initiatives" => (200, page(vec![], None)),
        _ => rest(seen),
    });
    let hub = Hub::from_client(client(&server), "Subspace API");
    let mut first = server.own_peer();
    super::ready_and_caught_up(&hub, &mut first);

    unavailable.store(true, Ordering::SeqCst);
    first.chunk(b"event: accessChanged\ndata: null\n\n");
    wait(&hub, |snapshot| {
        snapshot.me().is_none() && matches!(snapshot.status(), HubStatus::Error(_))
    });
    unavailable.store(false, Ordering::SeqCst);

    let mut recovered = server.own_peer();
    recovered.ready();
    wait(&hub, |snapshot| {
        snapshot.me().is_some()
            && snapshot.status() == &HubStatus::Ready
            && snapshot.live() == LiveStatus::Live
    });
    hub.stop();
}

#[test]
fn a_verified_switch_to_scoped_access_retires_an_unavailable_catalogue() {
    let scoped = Arc::new(AtomicBool::new(false));
    let serving = scoped.clone();
    let rest = api(Arc::new(AtomicI64::new(1)));
    let server = super::Server::new(move |seen| {
        let scoped = serving.load(Ordering::SeqCst);
        match route(&seen.path) {
            "/api/v1/me" => (
                200,
                json!({
                    "userId":"fixture","displayName":"Fixture","kind":"human",
                    "features":["initiativeMembershipRoles"],
                    "initiativeAccessMode":if scoped { "scoped" } else { "organisation" },
                    "accessStatus":"available"
                })
                .to_string(),
            ),
            PROJECTS if scoped => (503, "{}".into()),
            PROJECTS => projects(false),
            _ => rest(seen),
        }
    });
    let hub = super::hub(&server);
    let mut first = server.peer();
    super::ready_and_caught_up(&hub, &mut first);
    assert!(!hub.snapshot().projects().is_empty());

    scoped.store(true, Ordering::SeqCst);
    first.close();
    let retired = wait(&hub, |snapshot| {
        snapshot.me().is_none() && matches!(snapshot.status(), HubStatus::Error(_))
    });
    assert!(retired.projects().is_empty());
    hub.stop();
}
