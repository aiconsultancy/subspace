//! References that wait share one call, and a server whose cards say too
//! little is asked for each record.
use super::{client, common, detail, wait};
use crate::hub::{Hub, HubStatus, IrcSnapshot, ReadError};
use serde_json::{Value, json};
use std::sync::{
    Arc,
    atomic::{AtomicU16, Ordering},
};
use subspace_framework::client_test_support::{Mock, Request};

const RESOLVE: &str = "/api/v1/resolve";

fn me() -> (u16, String) {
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
        "identifier":key,"type":"issue","title":format!("About {key}"),
        "summary":"Keep context","state":{"type":"started","name":"Started"},
        "archivedAt":null,"lastActivityAt":"2026-11-16T12:00:00Z","parent":null,
        "progress":null,"assignee":null,"owner":null,"priority":2,"dueDate":null,
        "readyForAgents":true,"pullRequestSummary":null,"lastActivity":null}})
}

fn missing() -> Value {
    json!({"kind":"issue","status":"missing","issue":null})
}

fn identifiers(count: usize) -> Vec<String> {
    (1..=count).map(|number| format!("SUB-{number}")).collect()
}

fn resolve(hub: &Hub, identifiers: &[String]) -> IrcSnapshot {
    let identifiers: Vec<_> = identifiers.iter().map(String::as_str).collect();
    hub.resolve_references(&identifiers, crate::PROFILE_ID);
    wait(hub, |_| {
        hub.irc_snapshot().cards().len() == identifiers.len()
    });
    hub.irc_snapshot()
}

/// The calls for cards and the issues read so far.
fn sent(mock: &Mock) -> [usize; 2] {
    [RESOLVE, "/api/v1/issues/SUB-"].map(|path| {
        let asked = |request: &&Request| request.path.starts_with(path);
        mock.requests().iter().filter(asked).count()
    })
}

fn connected(mock: &Mock) -> Hub {
    let hub = Hub::from_client(client(mock), crate::PROFILE_NAME);
    wait(&hub, |snapshot| snapshot.status() == &HubStatus::Ready);
    hub
}

#[test]
fn references_that_wait_share_a_call_of_up_to_fifty() {
    let mock = Mock::new(|request| match request.path.as_str() {
        "/api/v1/me" => me(),
        RESOLVE => cards(request, |key| match key {
            "SUB-20" => missing(),
            key => issue_card(key),
        }),
        _ => common(request),
    });
    let hub = connected(&mock);
    let snapshot = resolve(&hub, &identifiers(20));
    assert_eq!(sent(&mock), [1, 0]);
    let known = snapshot.cards().iter().filter_map(|card| card.card());
    assert_eq!(known.count(), 19);

    // An open thread asks again for all that it shows.
    let (version, all) = (hub.reference_version(), identifiers(20));
    let all: Vec<_> = all.iter().map(String::as_str).collect();
    hub.refresh_references(&all, crate::PROFILE_ID);
    wait(&hub, |_| hub.reference_version() != version);
    assert_eq!(sent(&mock), [2, 0]);
    resolve(&hub, &identifiers(120));
    assert_eq!(sent(&mock), [4, 0]);
    hub.stop();
}

/// Resolves twenty references on a server that answers them with `card`.
fn read_each(promised: bool, card: fn(&str) -> Value, calls: usize) {
    let mock = Mock::new(move |request| match request.path.as_str() {
        "/api/v1/me" if promised => me(),
        RESOLVE => cards(request, card),
        path => match path.strip_prefix("/api/v1/issues/SUB-") {
            Some("20") => (404, String::new()),
            Some(number) => (200, detail(number).to_string()),
            None => common(request),
        },
    });
    let hub = connected(&mock);
    let snapshot = resolve(&hub, &identifiers(20));
    let known = snapshot.cards().iter().filter_map(|card| card.card());
    let titles: Vec<_> = known.map(|card| card.title().to_owned()).collect();
    assert_eq!(titles, ["A fixture issue"; 19]);
    assert_eq!(sent(&mock), [calls, 20]);
    hub.stop();
}

#[test]
fn a_server_without_cards_is_asked_for_each_record() {
    read_each(false, issue_card, 0);
}

#[test]
fn a_server_whose_cards_say_too_little_is_asked_for_each_record() {
    // One built before cards had every fact of a hover card.
    let short = |key: &str| {
        let mut card = issue_card(key);
        card["issue"].as_object_mut().unwrap().remove("priority");
        card
    };
    read_each(true, short, 1);
    // An older one still answers in the middle of an upgrade.
    let other = |_: &str| json!({"kind":"chatUpload","status":"missing","upload":null});
    read_each(true, other, 1);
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
    resolve(&hub, &identifiers(20));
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
    assert_eq!(sent(&mock), [3, 0]);
    hub.stop();
}
