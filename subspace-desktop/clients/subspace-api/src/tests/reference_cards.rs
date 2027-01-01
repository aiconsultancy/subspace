//! The references of one request share one call, and a server without cards, or
//! whose cards say too little, is asked for each record.
use super::{client, common, detail, live::gate::Gate, wait};
use crate::Client;
use crate::hub::{Hub, HubStatus, IrcSnapshot, ReadError};
use serde_json::{Value, json};
use std::sync::{
    Arc,
    atomic::{AtomicU16, AtomicUsize, Ordering},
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
    let card = |reference: &Value| {
        let mut card = card(reference.as_str().unwrap());
        card["reference"] = reference.clone();
        card
    };
    let items: Vec<_> = references.iter().map(card).collect();
    (200, json!({ "items": items }).to_string())
}

fn issue_card(key: &str) -> Value {
    json!({"kind":"issue","status":"available","issue":{
        "identifier":key,"type":"issue","title":format!("About {key}"),
        "summary":"Keep context","state":{"type":"started","name":"Started"},
        "archivedAt":null,"lastActivityAt":"2026-11-16T12:00:00Z","parent":null,
        "progress":null,"assignee":null,"owner":null,"priority":2,"dueDate":null,
        "readyForAgents":true,"pullRequestSummary":null,"lastActivity":null}})
}

pub(crate) fn missing() -> Value {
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
fn the_references_of_one_request_take_one_call() {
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
    hub.stop();
}

#[test]
fn more_references_than_one_call_takes_are_answered_in_order() {
    let mock = Mock::new(|request| match request.path.as_str() {
        "/api/v1/me" => me(),
        _ => cards(request, |key| {
            json!({"kind":"decision","decision":{
                "identifier":key,"title":"Ship it?","status":"accepted"}})
        }),
    });
    let asked: Vec<_> = (1..=120)
        .map(|number| format!("D-{number:05}-SUB"))
        .collect();
    let answers = client(&mock).decision_cards(&asked);
    let answered = answers
        .into_iter()
        .map(|card| card.unwrap().unwrap().identifier);
    assert_eq!(answered.collect::<Vec<_>>(), asked);
    assert_eq!(sent(&mock), [3, 0]);
}

/// Resolves twenty references on a server that answers them with `reply`.
fn read_each(reply: impl Fn(&Request) -> (u16, String) + Send + Sync + 'static, calls: usize) {
    let mock = Mock::new(move |request| match request.path.as_str() {
        "/api/v1/me" if calls > 0 => me(),
        RESOLVE => reply(request),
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
    read_each(|request| cards(request, issue_card), 0);
}

#[test]
fn other_spaces_are_told_of_a_reference_when_it_is_there_and_not_before() {
    let (gate, hold) = Gate::new();
    let mock = Mock::new(move |request| {
        if request.path == "/api/v1/issues/SUB-1" {
            hold.pass();
        }
        common(request)
    });
    let hub = connected(&mock);
    let told = hub.reference_version();
    hub.resolve_references(&["SUB-1"], crate::PROFILE_ID);
    // It has found out that there are no cards, and reads the record.
    gate.holds(1);
    assert_eq!(hub.reference_version(), told);
    drop(gate);
    wait(&hub, |_| hub.reference_version() != told);
    assert_eq!(hub.irc_snapshot().cards().len(), 1);
    hub.stop();
}

#[test]
fn a_server_of_an_earlier_build_is_asked_for_each_record() {
    // One whose cards lacked what a hover card shows.
    let short = |key: &str| {
        let mut card = issue_card(key);
        card["issue"].as_object_mut().unwrap().remove("priority");
        card
    };
    read_each(move |request| cards(request, short), 1);
    // In the middle of an upgrade one without issue cards can answer, or one
    // that has no such call at all.
    let other = |_: &str| json!({"kind":"chatUpload","status":"missing","upload":null});
    read_each(move |request| cards(request, other), 1);
    read_each(|_| (404, String::new()), 1);
}

#[test]
fn a_reference_that_changes_during_its_read_is_read_once_more_and_no_oftener() {
    for promised in [true, false] {
        let (gate, hold) = Gate::new();
        let first = AtomicUsize::new(0);
        let mock = Mock::new(move |request| {
            let read = request.path == RESOLVE || request.path == "/api/v1/issues/SUB-1";
            if read && first.fetch_add(1, Ordering::SeqCst) == 0 {
                hold.pass();
            }
            match request.path.as_str() {
                "/api/v1/me" if promised => me(),
                RESOLVE => cards(request, issue_card),
                path => match path.strip_prefix("/api/v1/issues/SUB-") {
                    Some(number) => (200, detail(number).to_string()),
                    None => common(request),
                },
            }
        });
        let hub = connected(&mock);
        hub.resolve_references(&["SUB-1", "SUB-2"], crate::PROFILE_ID);
        gate.holds(1);
        // A command changed one, and another message names a third.
        hub.refresh_references(&["SUB-2"], crate::PROFILE_ID);
        hub.resolve_references(&["SUB-3"], crate::PROFILE_ID);
        drop(gate);
        wait(&hub, |_| hub.irc_snapshot().cards().len() == 3);
        assert_eq!(sent(&mock), if promised { [3, 0] } else { [0, 3] });
        hub.stop();
    }
}

#[test]
fn a_slice_of_another_account_lands_nothing_and_the_next_one_does() {
    let (gate, hold) = Gate::new();
    let account = Arc::new(AtomicUsize::new(0));
    let current = account.clone();
    let mock = Mock::new(move |request| match request.path.as_str() {
        "/api/v1/me" => {
            let (status, me) = me();
            let user = format!("\"user-{}\"", current.load(Ordering::SeqCst));
            (status, me.replace("\"me\"", &user))
        }
        RESOLVE => {
            let reader = current.load(Ordering::SeqCst);
            if reader == 0 {
                hold.pass();
            }
            cards(request, |key| {
                let mut card = issue_card(key);
                card["issue"]["title"] = format!("{key} for {reader}").into();
                card
            })
        }
        _ => common(request),
    });
    let hub = connected(&mock);
    hub.resolve_references(&["SUB-1", "SUB-2"], crate::PROFILE_ID);
    gate.holds(1);
    let before = hub.snapshot().generation();
    account.store(1, Ordering::SeqCst);
    hub.reload_projects().unwrap();
    wait(&hub, |snapshot| {
        snapshot.generation() != before && snapshot.status() == &HubStatus::Ready
    });
    hub.resolve_references(&["SUB-2", "SUB-3"], crate::PROFILE_ID);
    drop(gate);
    wait(&hub, |_| hub.irc_snapshot().cards().len() == 2);
    let snapshot = hub.irc_snapshot();
    let held = snapshot.cards().iter().filter_map(|it| it.card());
    let held: Vec<_> = held.map(|card| card.title().to_owned()).collect();
    assert_eq!(held, ["SUB-2 for 1", "SUB-3 for 1"]);
    assert_eq!(sent(&mock), [2, 0]);
    hub.stop();
}

#[test]
fn features_that_cannot_be_told_give_no_cards_and_a_refusal_is_one() {
    for (status, refused) in [(503, false), (401, true), (403, true)] {
        let mock = Mock::new(move |_| (status, String::new()));
        let answer = client(&mock).issue_cards(&["SUB-1"]).remove(0);
        assert_eq!(answer.is_some_and(|it| it.is_err()), refused, "{status}");
    }
}

#[test]
fn a_nett_server_is_not_asked_who_is_signed_in_before_its_records_are_read() {
    let mock = Mock::new(|_| (401, String::new()));
    let url = format!("{}/api", mock.base_url());
    let nett = Client::nett_loopback(&url, None, None).unwrap();
    assert!(nett.issue_cards(&["SUB-1"]).remove(0).is_none());
    assert!(mock.requests().is_empty());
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
