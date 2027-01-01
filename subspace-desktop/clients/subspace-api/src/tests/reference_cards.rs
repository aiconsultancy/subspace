//! Labels of references: one call for all that wait, the whole record only
//! for one that a person looks at, and an API that serves no cards.
use super::{client, common, detail, wait};
use crate::hub::{Hub, HubStatus, IrcSnapshot, ReadError, ReferenceCard};
use serde_json::{Value, json};
use std::sync::{
    Arc,
    atomic::{AtomicU16, Ordering},
};
use subspace_framework::client_test_support::{Mock, Request};

const RESOLVE: &str = "/api/v1/resolve";

pub(crate) fn me() -> (u16, String) {
    let me = json!({"userId":"me","kind":"human","displayName":"Ada Fixture",
        "features":["referenceCards"]});
    (200, me.to_string())
}

/// The reply to a call for cards: `card` gives each reference its own.
pub(crate) fn cards(request: &Request, card: impl Fn(&str) -> Value) -> (u16, String) {
    let body: Value = serde_json::from_str(&request.body).unwrap();
    let references = body["references"].as_array().unwrap();
    assert!(references.len() <= crate::reference_cards::MAX_REFERENCES);
    let card = |reference: &Value| {
        let mut card = card(reference.as_str().unwrap());
        card["reference"] = reference.clone();
        card
    };
    let items: Vec<_> = references.iter().map(card).collect();
    (200, json!({ "items": items }).to_string())
}

pub(crate) fn issue_card(key: &str) -> Value {
    json!({"kind":"issue","status":"available","issue":{
        "identifier":key,"type":"tracker","title":format!("About {key}"),
        "summary":"Keep context","state":{"type":"started","name":"Started"},
        "archivedAt":null,"lastActivityAt":"2026-11-16T12:00:00Z","parent":null,
        "progress":{"total":7,"done":3},
        "assignee":{"displayName":"andromeda","kind":"agent"},"owner":null}})
}

fn identifiers() -> Vec<String> {
    (1..=20).map(|number| format!("SUB-{number}")).collect()
}

fn resolve(hub: &Hub, identifiers: &[String]) -> IrcSnapshot {
    let identifiers: Vec<_> = identifiers.iter().map(String::as_str).collect();
    hub.resolve_references(&identifiers, crate::PROFILE_ID);
    wait(hub, |_| {
        hub.irc_snapshot().cards().len() == identifiers.len()
    });
    hub.irc_snapshot()
}

fn count(mock: &Mock, path: &str) -> usize {
    let asked = |request: &&Request| request.path.starts_with(path);
    mock.requests().iter().filter(asked).count()
}

fn connected(mock: &Mock) -> Hub {
    let hub = Hub::from_client(client(mock), crate::PROFILE_NAME);
    wait(&hub, |snapshot| snapshot.status() == &HubStatus::Ready);
    hub
}

fn held(hub: &Hub, key: &str) -> Option<ReferenceCard> {
    let snapshot = hub.irc_snapshot();
    let mut cards = snapshot.cards().iter();
    let card = cards.find(|card| card.identifier() == key).unwrap();
    card.card().cloned()
}

#[test]
fn twenty_references_take_one_call_and_the_one_looked_at_a_read_of_its_own() {
    let mock = Mock::new(|request| match request.path.as_str() {
        "/api/v1/me" => me(),
        RESOLVE => cards(request, |key| match key {
            "SUB-20" => json!({"kind":"issue","status":"missing","issue":null}),
            key => issue_card(key),
        }),
        _ => common(request),
    });
    let hub = connected(&mock);
    resolve(&hub, &identifiers());
    let sent = || [RESOLVE, "/api/v1/issues/"].map(|path| count(&mock, path));
    assert_eq!(sent(), [1, 0]);
    assert!(held(&hub, "SUB-20").is_none());
    assert_label(&held(&hub, "SUB-1").unwrap());

    for _ in 0..2 {
        hub.resolve_reference_in_full("SUB-1", crate::PROFILE_ID);
        hub.resolve_reference_in_full("SUB-20", crate::PROFILE_ID);
        wait(&hub, |_| !held(&hub, "SUB-1").unwrap().partial());
    }
    assert_eq!(held(&hub, "SUB-1").unwrap().facts().priority, 2);
    assert_eq!(sent(), [1, 1]);

    // An open thread asks again for all that it shows.
    let (version, all) = (hub.reference_version(), identifiers());
    let all: Vec<_> = all.iter().map(String::as_str).collect();
    hub.refresh_references(&all, crate::PROFILE_ID);
    wait(&hub, |_| hub.reference_version() != version);
    assert_eq!(sent(), [2, 1]);
    hub.stop();
}

fn assert_label(card: &ReferenceCard) {
    assert!(card.partial());
    assert_eq!((card.title(), card.kind()), ("About SUB-1", "tracker"));
    let state = (card.state().name.as_str(), card.state().kind.as_str());
    assert_eq!(state, ("Started", "started"));
    assert_eq!(card.assignee(), Some("andromeda"));
    assert_eq!(card.summary(), Some("Keep context"));
    let progress = card.facts().progress.as_ref().unwrap();
    assert_eq!((progress.done, progress.total), (3, 7));
}

#[test]
fn a_server_without_cards_is_asked_for_each_record() {
    // The second says that it has cards, but another that is still older
    // answers the call.
    for (promised, calls) in [(false, 0), (true, 1)] {
        let mock = Mock::new(move |request| match request.path.as_str() {
            "/api/v1/me" if promised => me(),
            RESOLVE => cards(
                request,
                |_| json!({"kind":"chatUpload","status":"missing","upload":null}),
            ),
            path => match path.strip_prefix("/api/v1/issues/SUB-") {
                Some("20") => (404, String::new()),
                Some(number) => (200, detail(number).to_string()),
                None => common(request),
            },
        });
        let hub = connected(&mock);
        let snapshot = resolve(&hub, &identifiers());
        let held: Vec<_> = snapshot
            .cards()
            .iter()
            .filter_map(|card| card.card())
            .collect();
        assert_eq!(held.len(), 19);
        assert!(held.iter().all(|card| !card.partial()));
        assert_eq!(
            (count(&mock, RESOLVE), count(&mock, "/api/v1/issues/")),
            (calls, 20)
        );
        hub.stop();
    }
}

#[test]
fn a_call_that_fails_keeps_the_cards_and_a_refused_one_drops_them() {
    let status = Arc::new(AtomicU16::new(200));
    let answer = status.clone();
    let mock = Mock::new(move |request| match request.path.as_str() {
        "/api/v1/me" => me(),
        RESOLVE => match answer.load(Ordering::SeqCst) {
            200 => cards(request, issue_card),
            status => (status, String::new()),
        },
        _ => common(request),
    });
    let hub = connected(&mock);
    resolve(&hub, &identifiers());
    for (code, error, held) in [
        (503, ReadError::Response { status: Some(503) }, 20),
        (401, ReadError::SignInNeeded, 18),
    ] {
        status.store(code, Ordering::SeqCst);
        hub.refresh_references(&["SUB-1", "SUB-2"], crate::PROFILE_ID);
        wait(&hub, |_| {
            let snapshot = hub.irc_snapshot();
            ["SUB-1", "SUB-2"].map(|key| snapshot.reference_error(key).cloned())
                == [Some(error.clone()), Some(error.clone())]
        });
        assert_eq!(hub.irc_snapshot().cards().len(), held, "after {code}");
    }
    hub.stop();
}
