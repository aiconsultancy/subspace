//! A person with limited access keeps it, and with it what they are writing,
//! while the service fails for a moment.
use super::{Server, api, ready_and_caught_up, route};
use crate::tests::{page, wait};
use serde_json::json;
use std::sync::{
    Arc,
    atomic::{AtomicBool, AtomicI64, Ordering},
};

const PROJECTS: &str = "/api/v1/projects";

#[test]
fn a_project_list_that_fails_for_a_moment_is_read_again_and_nothing_is_retired() {
    let fails = Arc::new(AtomicBool::new(false));
    let once = fails.clone();
    let rest = api(Arc::new(AtomicI64::new(1)));
    let server = Server::new(move |seen| match route(&seen.path) {
        "/api/v1/me" => {
            let me = json!({"userId":"fixture","displayName":"Fixture","kind":"human",
                "initiativeAccessMode":"scoped","accessStatus":"available"});
            (200, me.to_string())
        }
        "/api/v1/me/initiatives" => (200, page(vec![], None)),
        // The answer that fails is the last one to.
        PROJECTS if once.swap(false, Ordering::SeqCst) => (503, "{}".into()),
        _ => rest(seen),
    });
    let hub = super::hub(&server);
    let mut stream = server.peer();
    ready_and_caught_up(&hub, &mut stream);
    let held = (hub.issue_write_scope().unwrap(), hub.scope_epoch());
    let before = server.count("GET", PROJECTS);
    fails.store(true, Ordering::SeqCst);
    hub.recheck_access_for_test();
    wait(&hub, |_| {
        server.count("GET", PROJECTS) >= before + 2 && hub.idle()
    });
    assert!(!fails.load(Ordering::SeqCst), "the first read failed");
    assert_eq!(server.count("GET", PROJECTS), before + 2);
    assert!(!hub.owes_access(), "the second did not");
    assert!((hub.issue_write_scope().unwrap(), hub.scope_epoch()) == held);
    hub.stop();
}
