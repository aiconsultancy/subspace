//! A NETT build renews a token NETT refuses before it expires, once, and
//! carries on with the new one: the list and the open issue come back and
//! the stream opens again. Its own process, because the backend, the
//! account and the renewal are chosen once.

use serde_json::{Value, json};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};
use subspace_api_client::hub::{Hub, HubStatus, LiveStatus};
use subspace_api_client::{Client, ListQuery, ListTab, nett};
use subspace_framework::core::Secret;

#[path = "../src/tests/nett/process.rs"]
mod process;
use process::NettProcess as Mock;

/// Fixture traffic stays on loopback: no proxy from the environment sees it.
fn direct() -> ureq::Agent {
    ureq::Agent::config_builder().proxy(None).build().into()
}

impl Mock {
    /// Update streams opened so far.
    fn streams(&self) -> usize {
        let mut response = direct()
            .get(&format!("{}/__fixture/requests", self.origin))
            .call()
            .unwrap();
        let log: Vec<Value> =
            serde_json::from_str(&response.body_mut().read_to_string().unwrap()).unwrap();
        log.iter()
            .filter(|r| r["method"] == "GET" && r["path"] == "/api/v1/updates")
            .count()
    }

    fn hook(&self, path: &str, body: &Value) {
        direct()
            .post(&format!("{}/__fixture/{path}", self.origin))
            .header("Content-Type", "application/json")
            .send(body.to_string())
            .unwrap();
    }
}

fn wait(what: &str, done: &dyn Fn() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(15);
    while !done() {
        assert!(Instant::now() < deadline, "timed out waiting for {what}");
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[test]
fn a_refused_token_is_renewed_once_and_the_stream_carries_on() {
    let mock = Mock::start(&["updates"], &[]);
    let renewals = install_renewing_account(&mock);
    let hub = open_issue_on_live_hub();
    let recovered = assert_first_renewal_keeps_content(&mock, &hub, &renewals);
    assert_second_renewal_recovers_content(&mock, &hub, &renewals, recovered);
    hub.stop();
}

fn install_renewing_account(mock: &Mock) -> Arc<AtomicUsize> {
    mock.hook(
        "tokens",
        &json!({"token": "nett-fixture-first", "user": "ada"}),
    );
    for renewed in ["nett-fixture-renewed", "nett-fixture-third"] {
        mock.hook("tokens", &json!({"token": renewed, "user": "ada"}));
    }
    let token = Arc::new(Mutex::new("nett-fixture-first".to_owned()));
    let renewals = Arc::new(AtomicUsize::new(0));
    subspace_api_client::configure_nett_origin(&format!("{}/api", mock.origin)).unwrap();
    {
        let token = token.clone();
        subspace_api_client::use_native_account(
            || 1,
            |_| None,
            move || Ok(Secret::new(token.lock().unwrap().clone())),
        );
    }
    {
        let renewals = renewals.clone();
        // The provider's renewal: a fresh token from now on.
        subspace_api_client::use_token_renewal(move || {
            let n = renewals.fetch_add(1, Ordering::SeqCst);
            *token.lock().unwrap() =
                ["nett-fixture-renewed", "nett-fixture-third"][n.min(1)].to_owned();
            true
        });
    }
    renewals
}

fn open_issue_on_live_hub() -> Hub {
    Client::new().unwrap().me().unwrap();
    let works = nett::snapshot()
        .organisations
        .into_iter()
        .find(|org| org.name == "Fixture Works")
        .unwrap()
        .id;
    assert!(nett::select_organisation(&works));
    let hub = Hub::from_client(Client::new().unwrap(), "NETT");
    hub.activate(ListQuery::new(ListTab::All).project(Some("OPS")))
        .unwrap();
    hub.open_issue("OPS-1", subspace_api_client::PROFILE_ID)
        .unwrap();
    wait("a live stream, the list and the issue", &|| shown(&hub));
    hub
}

fn shown(hub: &Hub) -> bool {
    let snapshot = hub.snapshot();
    snapshot.live() == LiveStatus::Live
        && snapshot.status() == &HubStatus::Ready
        && snapshot.list().is_some()
        && snapshot
            .issue()
            .is_some_and(|issue| issue.detail().is_some())
}

fn assert_first_renewal_keeps_content(mock: &Mock, hub: &Hub, renewals: &AtomicUsize) -> Instant {
    // NETT revokes the token before it expires: the stream closes, and the
    // reads that catch up are refused. The token is renewed once, the list
    // and the issue are read again with it, and the stream opens again.
    // Nothing asks the person to sign in.
    let cleared = Arc::new(AtomicUsize::new(0));
    let watching = Arc::new(AtomicBool::new(true));
    let watcher = watch_for_cleared_issue(hub, &cleared, &watching);
    mock.hook("tokens/revoke", &json!({"token": "nett-fixture-first"}));
    wait("the renewal", &|| renewals.load(Ordering::SeqCst) == 1);
    wait("the stream opened again", &|| mock.streams() >= 2);
    wait("everything back", &|| shown(hub));
    let recovered = Instant::now();
    std::thread::sleep(Duration::from_millis(500));
    watching.store(false, Ordering::SeqCst);
    watcher.join().unwrap();
    assert_eq!(renewals.load(Ordering::SeqCst), 1, "renewed once");
    assert!(shown(hub), "the list, the issue and the stream stay");
    assert_eq!(
        cleared.load(Ordering::SeqCst),
        0,
        "nothing was cleared and no sign-in was asked for"
    );
    recovered
}

fn watch_for_cleared_issue(
    hub: &Hub,
    cleared: &Arc<AtomicUsize>,
    watching: &Arc<AtomicBool>,
) -> JoinHandle<()> {
    let (hub, cleared, watching) = (hub.clone(), cleared.clone(), watching.clone());
    std::thread::spawn(move || {
        while watching.load(Ordering::SeqCst) {
            let snapshot = hub.snapshot();
            let issue = snapshot
                .issue()
                .is_some_and(|issue| issue.detail().is_some());
            if snapshot.list().is_none()
                || !issue
                || matches!(snapshot.status(), HubStatus::Error(_))
            {
                cleared.fetch_add(1, Ordering::SeqCst);
            }
            std::thread::sleep(Duration::from_millis(2));
        }
    })
}

fn assert_second_renewal_recovers_content(
    mock: &Mock,
    hub: &Hub,
    renewals: &AtomicUsize,
    recovered: Instant,
) {
    // The renewed token is refused too, soon after: the reads that catch
    // up count that as a failed renewal and clear what is shown. The
    // stream's own renewal then succeeds, and the list and the issue are
    // read again with the new token. Past the window in which one renewal
    // stands for the next, so the provider is asked again.
    std::thread::sleep(Duration::from_secs(6).saturating_sub(recovered.elapsed()));
    mock.hook("tokens/revoke", &json!({"token": "nett-fixture-renewed"}));
    wait("the second renewal", &|| {
        renewals.load(Ordering::SeqCst) == 2
    });
    wait("the stream opened a third time", &|| mock.streams() >= 3);
    wait("everything back again", &|| shown(hub));
}
