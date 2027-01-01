//! A person with limited access keeps it, and with it what they are writing,
//! while the service fails for a moment.
use super::{Peer, Server, api, ready_and_caught_up, route};
use crate::{
    hub::{Hub, IssueWriteScope},
    tests::{page, wait},
};
use serde_json::json;
use std::sync::{
    Arc,
    atomic::{AtomicI64, AtomicU16, Ordering},
};

const PROJECTS: &str = "/api/v1/projects";

/// An API that answers for the projects with the status that the test sets.
fn served() -> (Arc<AtomicU16>, Server) {
    let status = Arc::new(AtomicU16::new(200));
    let serving = status.clone();
    let rest = api(Arc::new(AtomicI64::new(1)));
    let server = Server::new(move |seen| match route(&seen.path) {
        "/api/v1/me" => {
            let me = json!({"userId":"fixture","displayName":"Fixture","kind":"human",
                "initiativeAccessMode":"scoped","accessStatus":"available"});
            (200, me.to_string())
        }
        "/api/v1/me/initiatives" => (200, page(vec![], None)),
        PROJECTS => match serving.load(Ordering::SeqCst) {
            200 => rest(seen),
            refused => (refused, "{}".into()),
        },
        _ => rest(seen),
    });
    (status, server)
}

/// A hub that follows a project, its stream, and what the person may write.
fn following(server: &Server) -> (Hub, Peer, IssueWriteScope) {
    let hub = super::hub(server);
    let mut stream = server.peer();
    ready_and_caught_up(&hub, &mut stream);
    let scope = hub.issue_write_scope().unwrap();
    (hub, stream, scope)
}

#[test]
fn a_project_list_that_fails_for_a_moment_is_read_again_and_nothing_is_retired() {
    let (status, server) = served();
    let (hub, stream, scope) = following(&server);
    let epoch = hub.scope_epoch();
    status.store(503, Ordering::SeqCst);
    // The server ends each stream after three minutes, and one that opens
    // reads the access.
    stream.close();
    let mut stream = server.peer();
    ready_and_caught_up(&hub, &mut stream);
    let failed = server.count("GET", PROJECTS);
    wait(&hub, |_| server.count("GET", PROJECTS) > failed);
    assert!(hub.issue_write_scope().as_ref() == Some(&scope));
    status.store(200, Ordering::SeqCst);
    let failed = server.count("GET", PROJECTS);
    wait(&hub, |_| server.count("GET", PROJECTS) > failed);
    wait(&hub, |_| hub.idle());
    // Once it is read there is nothing left to ask.
    let read = server.count("GET", PROJECTS);
    std::thread::sleep(std::time::Duration::from_millis(2500));
    assert_eq!(server.count("GET", PROJECTS), read);
    assert!(hub.issue_write_scope().as_ref() == Some(&scope));
    assert_eq!(hub.scope_epoch(), epoch);
    hub.stop();
}

#[test]
fn a_refused_project_list_retires_the_access_at_once() {
    for refusal in [401, 403] {
        let (status, server) = served();
        let (hub, stream, scope) = following(&server);
        status.store(refusal, Ordering::SeqCst);
        stream.close();
        wait(&hub, |_| hub.issue_write_scope().as_ref() != Some(&scope));
        hub.stop();
    }
}
